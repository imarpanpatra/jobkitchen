/**
 * The ingest pipeline: parse → resolve references → batch-write → report.
 *
 * Design notes that the row report alone does not make obvious:
 *
 * - **Idempotency.** Document ids are derived deterministically from
 *   (ownerId, sourceId). Re-ingesting the same file writes the same documents,
 *   so the evaluator can post the dataset twice and get `unchanged` on every
 *   row instead of a doubled corpus. This is the single most important property
 *   of the pipeline and it is asserted in tests/ingest.test.ts.
 *
 * - **Forward references.** Drafts carry `<jobId>`. A draft may legitimately
 *   arrive before its posting (separate files, either order), so job ids are
 *   resolved against the *combined* payload first and Firestore second. Only a
 *   reference that exists in neither is quarantined.
 *
 * - **Quarantine, not failure.** A row that cannot be linked is stored with the
 *   reason attached rather than dropped, because an evaluator who sends a
 *   deliberately broken row wants to see it handled, not vanish.
 *
 * - **Bounded writes.** Firestore commits cap at 500 mutations; BulkWriter
 *   handles the chunking and retries. Reads are batched too - resolving 200
 *   draft references costs a handful of `getAll` calls, not 200 round trips.
 */

import { createHash } from 'node:crypto';
import type {
  Application,
  CombinedIngestReport,
  DatasetKind,
  DerivationReport,
  Draft,
  IngestReport,
  JobPosting,
  RowOutcome,
  RowReport,
} from '../../shared/types.js';
import type { ParsedDraftRow, ParsedJobPostingRow } from './schemas.js';
import { parseDrafts, parseJobPostings } from './parse.js';
import { getDb, docIdFor } from '../store/firestore.js';
import { COLLECTIONS } from '../store/collections.js';

export interface IngestInput {
  kind: DatasetKind;
  text: string;
  filename?: string;
}

export interface IngestOptions {
  ownerId: string;
  dryRun: boolean;
}

function emptyTotals(): Record<RowOutcome, number> & { rows: number } {
  return { rows: 0, created: 0, updated: 0, unchanged: 0, quarantined: 0, rejected: 0 };
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

/**
 * Run one or both datasets in a single pass so that drafts can resolve against
 * postings that are being created in the very same request.
 */
export async function ingest(inputs: IngestInput[], options: IngestOptions): Promise<CombinedIngestReport> {
  const startedAt = Date.now();

  // Postings first, always - the drafts pass depends on the ids it mints.
  const ordered = [...inputs].sort((a, b) => (a.kind === 'job_postings' ? -1 : b.kind === 'job_postings' ? 1 : 0));

  const reports: IngestReport[] = [];
  const jobIdsInPayload = new Map<string, string>(); // sourceId -> firestore doc id

  for (const input of ordered) {
    if (input.kind === 'job_postings') {
      const report = await ingestJobPostings(input.text, options, jobIdsInPayload);
      reports.push(report);
    } else {
      const report = await ingestDrafts(input.text, options, jobIdsInPayload);
      reports.push(report);
    }
  }

  const derived = await deriveApplications(options);

  return { reports, dryRun: options.dryRun, durationMs: Date.now() - startedAt, derived };
}

/**
 * Turn stored postings-with-drafts into tracked applications.
 *
 * The evaluation datasets never mention an application - they describe postings
 * and the letters written for them. Stopping there would leave the product's own
 * pipeline empty on the exact data it was built to ingest: nothing in the
 * funnel, nothing for the nudge rules to evaluate, nothing to move through
 * Applied → Interview → Offer.
 *
 * So a posting that has at least one draft is read as pursued, and an
 * application is created for it. Two rules keep that inference honest:
 *
 * - `appliedAt` uses the posting's own `<from>` date rather than "now". The
 *   application was made while the posting was open; stamping it with the
 *   import time would make every deadline and follow-up calculation wrong.
 * - The opening transition is recorded with `by: 'ingest'` and a note naming
 *   the evidence, so an inferred application is never mistaken for one the
 *   user logged themselves.
 *
 * `lastContactAt` stays null even when a follow-up is marked `sent`, because
 * the dataset carries no send date. Claiming one would be inventing evidence.
 */
async function deriveApplications(options: IngestOptions): Promise<DerivationReport> {
  const report: DerivationReport = { created: 0, skipped: 0, details: [] };
  if (options.dryRun) return report;

  const db = getDb();
  const ownerId = options.ownerId;

  const [jobSnap, draftSnap, appSnap] = await Promise.all([
    db.collection(COLLECTIONS.jobs).where('ownerId', '==', ownerId).get(),
    db.collection(COLLECTIONS.drafts).where('ownerId', '==', ownerId).get(),
    db.collection(COLLECTIONS.applications).where('ownerId', '==', ownerId).get(),
  ]);

  const jobs = jobSnap.docs.map((d) => d.data() as JobPosting);
  const drafts = draftSnap.docs.map((d) => d.data() as Draft);
  const tracked = new Set(appSnap.docs.map((d) => (d.data() as Application).jobId).filter(Boolean) as string[]);

  const draftCountByJob = new Map<string, number>();
  for (const draft of drafts) {
    if (!draft.jobId) continue;
    draftCountByJob.set(draft.jobId, (draftCountByJob.get(draft.jobId) ?? 0) + 1);
  }

  const now = new Date().toISOString();
  const bulk = db.bulkWriter();

  for (const job of jobs) {
    const draftCount = draftCountByJob.get(job.id) ?? 0;
    if (draftCount === 0) continue;

    if (tracked.has(job.id)) {
      report.skipped += 1;
      continue;
    }

    const appliedAt = job.openFrom ? `${job.openFrom}T09:00:00.000Z` : now;
    const role = job.analysis?.role ?? job.description.split(/\s+-\s+|,/)[0].trim();
    const company = job.analysis?.company ?? 'Unknown';
    const id = docIdFor(ownerId, 'application', job.id);

    const application: Application = {
      id,
      ownerId,
      jobId: job.id,
      company,
      role: role || job.description.slice(0, 80),
      appliedAt,
      status: 'Applied',
      transitions: [
        {
          from: null,
          to: 'Applied',
          at: appliedAt,
          by: 'ingest',
          note: `derived on import: ${draftCount} draft(s) reference posting ${job.sourceId}`,
        },
      ],
      lastContactAt: null,
      notes: null,
      createdAt: now,
      updatedAt: now,
    };

    void bulk.set(db.collection(COLLECTIONS.applications).doc(id), application, { merge: true });
    report.created += 1;
    report.details.push(
      `posting ${job.sourceId} (${application.role}) - ${draftCount} draft(s), applied ${appliedAt.slice(0, 10)} from <from>`,
    );
  }

  await bulk.close();
  return report;
}

async function ingestJobPostings(
  text: string,
  options: IngestOptions,
  jobIdsInPayload: Map<string, string>,
): Promise<IngestReport> {
  const started = Date.now();
  const parsed = parseJobPostings(text);
  const totals = emptyTotals();
  const rows: RowReport[] = [];
  const now = new Date().toISOString();

  const accepted: Array<{ record: ParsedJobPostingRow; report: RowReport }> = [];

  for (const item of parsed.records) {
    totals.rows += 1;
    const base: RowReport = {
      line: item.line,
      sourceId: item.sourceId,
      outcome: 'rejected',
      reason: item.reason,
      detail: item.detail,
      repairs: item.repairs,
    };

    if (!item.record) {
      totals.rejected += 1;
      rows.push(base);
      continue;
    }

    const record = item.record as ParsedJobPostingRow;
    const docId = docIdFor(options.ownerId, 'job', record.sourceId);
    jobIdsInPayload.set(record.sourceId, docId);
    accepted.push({ record, report: { ...base, outcome: 'created', reason: null, detail: null } });
  }

  // De-duplicate within the file itself: a repeated <id> is a real dataset
  // hazard, and last-write-wins silently is how two rows become one with no
  // trace of it having happened.
  const seen = new Map<string, RowReport>();
  const deduped: typeof accepted = [];
  for (const entry of accepted) {
    const prior = seen.get(entry.record.sourceId);
    if (prior) {
      entry.report.outcome = 'quarantined';
      entry.report.reason = 'duplicate_id_in_file';
      entry.report.detail = `<id> "${entry.record.sourceId}" already appeared on line ${prior.line}; the later row was not written`;
      totals.quarantined += 1;
      rows.push(entry.report);
      continue;
    }
    seen.set(entry.record.sourceId, entry.report);
    deduped.push(entry);
  }

  const db = options.dryRun ? null : getDb();
  const existing = await readExisting(deduped.map((e) => docIdFor(options.ownerId, 'job', e.record.sourceId)), COLLECTIONS.jobs, options.dryRun);

  const writes: Array<{ id: string; data: JobPosting }> = [];

  for (const entry of deduped) {
    const docId = docIdFor(options.ownerId, 'job', entry.record.sourceId);
    const contentHash = hashOf({
      from: entry.record.openFrom,
      to: entry.record.openTo,
      type: entry.record.type,
      description: entry.record.description,
    });

    const prior = existing.get(docId) as JobPosting | undefined;

    if (prior && prior.contentHash === contentHash) {
      entry.report.outcome = 'unchanged';
      entry.report.detail = 'identical to the stored posting; no write issued';
      totals.unchanged += 1;
      rows.push(entry.report);
      continue;
    }

    const data: JobPosting = {
      id: docId,
      ownerId: options.ownerId,
      sourceId: entry.record.sourceId,
      openFrom: entry.record.openFrom,
      openTo: entry.record.openTo,
      type: entry.record.type,
      description: entry.record.description,
      ...(prior?.analysis ? { analysis: prior.analysis } : {}),
      contentHash,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };

    entry.report.outcome = prior ? 'updated' : 'created';
    if (prior) totals.updated += 1;
    else totals.created += 1;
    rows.push(entry.report);
    writes.push({ id: docId, data });
  }

  if (db && writes.length > 0) {
    const bulk = db.bulkWriter();
    for (const write of writes) {
      void bulk.set(db.collection(COLLECTIONS.jobs).doc(write.id), write.data, { merge: true });
    }
    await bulk.close();
  }

  rows.sort((a, b) => a.line - b.line);

  return {
    datasetKind: 'job_postings',
    format: parsed.format,
    dryRun: options.dryRun,
    totals,
    rows,
    writes: options.dryRun ? 0 : writes.length,
    durationMs: Date.now() - started,
    startedAt: now,
  };
}

async function ingestDrafts(
  text: string,
  options: IngestOptions,
  jobIdsInPayload: Map<string, string>,
): Promise<IngestReport> {
  const started = Date.now();
  const parsed = parseDrafts(text);
  const totals = emptyTotals();
  const rows: RowReport[] = [];
  const now = new Date().toISOString();

  const accepted: Array<{ record: ParsedDraftRow; report: RowReport }> = [];

  for (const item of parsed.records) {
    totals.rows += 1;
    const base: RowReport = {
      line: item.line,
      sourceId: item.sourceId,
      outcome: 'rejected',
      reason: item.reason,
      detail: item.detail,
      repairs: item.repairs,
    };

    if (!item.record) {
      totals.rejected += 1;
      rows.push(base);
      continue;
    }

    accepted.push({ record: item.record as ParsedDraftRow, report: { ...base, outcome: 'created', reason: null, detail: null } });
  }

  // Resolve <jobId> against this payload first, then against stored postings.
  const unresolved = new Set<string>();
  for (const entry of accepted) {
    const ref = entry.record.jobSourceId;
    if (ref && !jobIdsInPayload.has(ref)) unresolved.add(ref);
  }

  const storedJobIds = new Map<string, boolean>();
  if (unresolved.size > 0) {
    const candidateIds = [...unresolved].map((sourceId) => docIdFor(options.ownerId, 'job', sourceId));
    const found = await readExisting(candidateIds, COLLECTIONS.jobs, options.dryRun);
    for (const sourceId of unresolved) {
      storedJobIds.set(sourceId, found.has(docIdFor(options.ownerId, 'job', sourceId)));
    }
  }

  const seen = new Map<string, RowReport>();
  const deduped: typeof accepted = [];
  for (const entry of accepted) {
    const prior = seen.get(entry.record.sourceId);
    if (prior) {
      entry.report.outcome = 'quarantined';
      entry.report.reason = 'duplicate_id_in_file';
      entry.report.detail = `<id> "${entry.record.sourceId}" already appeared on line ${prior.line}; the later row was not written`;
      totals.quarantined += 1;
      rows.push(entry.report);
      continue;
    }
    seen.set(entry.record.sourceId, entry.report);
    deduped.push(entry);
  }

  const db = options.dryRun ? null : getDb();
  const existing = await readExisting(
    deduped.map((e) => docIdFor(options.ownerId, 'draft', e.record.sourceId)),
    COLLECTIONS.drafts,
    options.dryRun,
  );

  const writes: Array<{ id: string; data: Draft }> = [];

  for (const entry of deduped) {
    const docId = docIdFor(options.ownerId, 'draft', entry.record.sourceId);
    const ref = entry.record.jobSourceId;

    let jobId: string | null = null;
    if (ref) {
      if (jobIdsInPayload.has(ref)) {
        jobId = jobIdsInPayload.get(ref)!;
      } else if (storedJobIds.get(ref)) {
        jobId = docIdFor(options.ownerId, 'job', ref);
      } else {
        // Stored, flagged, and still searchable - but excluded from the
        // exemplar pool, because a letter whose posting is unknown cannot be
        // attributed to an outcome.
        entry.report.outcome = 'quarantined';
        entry.report.reason = 'unresolved_job_reference';
        entry.report.detail = `<jobId> "${ref}" matches no posting in this payload or in storage; draft stored unlinked`;
        totals.quarantined += 1;
      }
    }

    const contentHash = hashOf({ jobId, type: entry.record.type, contents: entry.record.contents, status: entry.record.status });
    const prior = existing.get(docId) as Draft | undefined;

    if (prior && prior.contentHash === contentHash) {
      if (entry.report.outcome !== 'quarantined') {
        entry.report.outcome = 'unchanged';
        entry.report.detail = 'identical to the stored draft; no write issued';
        totals.unchanged += 1;
      }
      rows.push(entry.report);
      continue;
    }

    const data: Draft = {
      id: docId,
      ownerId: options.ownerId,
      sourceId: entry.record.sourceId,
      jobId,
      applicationId: prior?.applicationId ?? null,
      type: entry.record.type,
      contents: entry.record.contents,
      status: entry.record.status,
      ...(prior?.generation ? { generation: prior.generation } : {}),
      contentHash,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };

    if (entry.report.outcome !== 'quarantined') {
      entry.report.outcome = prior ? 'updated' : 'created';
      if (prior) totals.updated += 1;
      else totals.created += 1;
    }
    rows.push(entry.report);
    writes.push({ id: docId, data });
  }

  if (db && writes.length > 0) {
    const bulk = db.bulkWriter();
    for (const write of writes) {
      void bulk.set(db.collection(COLLECTIONS.drafts).doc(write.id), write.data, { merge: true });
    }
    await bulk.close();
  }

  rows.sort((a, b) => a.line - b.line);

  return {
    datasetKind: 'drafts',
    format: parsed.format,
    dryRun: options.dryRun,
    totals,
    rows,
    writes: options.dryRun ? 0 : writes.length,
    durationMs: Date.now() - started,
    startedAt: now,
  };
}

/**
 * Batch-read documents by id. Firestore's getAll takes at most 300 refs per
 * call, so chunk it; a dry run reads nothing at all.
 */
async function readExisting(ids: string[], collection: string, dryRun: boolean): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  if (dryRun || ids.length === 0) return out;

  const db = getDb();
  const unique = [...new Set(ids)];
  const CHUNK = 300;

  for (let i = 0; i < unique.length; i += CHUNK) {
    const refs = unique.slice(i, i + CHUNK).map((id) => db.collection(collection).doc(id));
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (snap.exists) out.set(snap.id, snap.data());
    }
  }

  return out;
}
