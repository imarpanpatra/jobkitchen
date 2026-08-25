/**
 * End-to-end pipeline tests against the real files in data/.
 *
 * These run the whole ingest service - parse, de-duplicate, resolve references,
 * report - in dry-run mode, which touches Firestore not at all. So the pipeline
 * the evaluator will exercise is the pipeline under test here, with no emulator
 * and no credentials.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ingest } from '../src/server/ingest/ingest-service.js';
import type { IngestReport } from '../src/shared/types.js';

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
const read = (name: string) => readFileSync(path.join(dataDir, name), 'utf8');

const OWNER = 'test-owner';

function sectionFor(reports: IngestReport[], kind: 'job_postings' | 'drafts'): IngestReport {
  const found = reports.find((r) => r.datasetKind === kind);
  if (!found) throw new Error(`no ${kind} section in the report`);
  return found;
}

describe('the shipped dataset', () => {
  it('imports every posting and every draft cleanly', async () => {
    const result = await ingest(
      [
        { kind: 'job_postings', text: read('job-postings.csv') },
        { kind: 'drafts', text: read('drafts.csv') },
      ],
      { ownerId: OWNER, dryRun: true },
    );

    const postings = sectionFor(result.reports, 'job_postings');
    const drafts = sectionFor(result.reports, 'drafts');

    expect(postings.totals.rows).toBe(12);
    expect(postings.totals.rejected).toBe(0);
    expect(postings.totals.quarantined).toBe(0);

    expect(drafts.totals.rows).toBe(15);
    expect(drafts.totals.rejected).toBe(0);
    expect(drafts.totals.quarantined).toBe(0);
  });

  it('resolves drafts against postings created in the same request', async () => {
    // Drafts reference <jobId> 1..11. None of those postings exist in storage -
    // this is a dry run - so every one must resolve against the payload itself.
    const result = await ingest(
      [
        { kind: 'job_postings', text: read('job-postings.csv') },
        { kind: 'drafts', text: read('drafts.csv') },
      ],
      { ownerId: OWNER, dryRun: true },
    );

    const drafts = sectionFor(result.reports, 'drafts');
    expect(drafts.rows.filter((r) => r.reason === 'unresolved_job_reference')).toEqual([]);
  });

  it('orders postings before drafts no matter how the caller ordered them', async () => {
    const result = await ingest(
      [
        { kind: 'drafts', text: read('drafts.csv') },
        { kind: 'job_postings', text: read('job-postings.csv') },
      ],
      { ownerId: OWNER, dryRun: true },
    );

    expect(result.reports[0].datasetKind).toBe('job_postings');
    expect(sectionFor(result.reports, 'drafts').totals.quarantined).toBe(0);
  });

  it('writes nothing on a dry run', async () => {
    const result = await ingest([{ kind: 'job_postings', text: read('job-postings.csv') }], { ownerId: OWNER, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.reports.every((r) => r.writes === 0)).toBe(true);
  });

  it('keeps the location from the unquoted-comma row from the brief', async () => {
    const result = await ingest([{ kind: 'job_postings', text: read('job-postings.csv') }], { ownerId: OWNER, dryRun: true });
    const row = sectionFor(result.reports, 'job_postings').rows.find((r) => r.sourceId === '1');
    expect(row?.outcome).toBe('created');
    expect(row?.repairs.join(' ')).toMatch(/re-joined into "description"/);
  });
});

describe('the hostile dataset', () => {
  it('gives every malformed row a verdict instead of throwing', async () => {
    const result = await ingest(
      [
        { kind: 'job_postings', text: read('edge-cases-postings.csv') },
        { kind: 'drafts', text: read('edge-cases-drafts.csv') },
      ],
      { ownerId: OWNER, dryRun: true },
    );

    for (const section of result.reports) {
      expect(section.totals.rows).toBeGreaterThan(0);
      // Every counted row must appear in the row list with an outcome.
      expect(section.rows).toHaveLength(section.totals.rows);
      for (const row of section.rows) {
        expect(['created', 'updated', 'unchanged', 'quarantined', 'rejected']).toContain(row.outcome);
      }
    }
  });

  it('rejects the id-less rows and quarantines the duplicated ids', async () => {
    const result = await ingest([{ kind: 'job_postings', text: read('edge-cases-postings.csv') }], { ownerId: OWNER, dryRun: true });
    const rows = sectionFor(result.reports, 'job_postings').rows;

    expect(rows.some((r) => r.reason === 'missing_id')).toBe(true);
    expect(rows.some((r) => r.reason === 'duplicate_id_in_file')).toBe(true);
    expect(rows.some((r) => r.reason === 'missing_description')).toBe(true);
  });

  // The hostile drafts reference jobIds 1, 2 and 9999. Supplying the real
  // postings (ids 1..12) means 1 and 2 resolve and only 9999 does not - which
  // is what makes the quarantine assertion below mean something. Ingesting the
  // drafts alone would quarantine every row for the same reason and prove
  // nothing about reference resolution.
  const hostileDraftsWithPostings = () =>
    ingest(
      [
        { kind: 'job_postings', text: read('job-postings.csv') },
        { kind: 'drafts', text: read('edge-cases-drafts.csv') },
      ],
      { ownerId: OWNER, dryRun: true },
    );

  it('quarantines only the draft whose jobId matches nothing, without losing it', async () => {
    const result = await hostileDraftsWithPostings();
    const rows = sectionFor(result.reports, 'drafts').rows;

    const orphan = rows.find((r) => r.sourceId === '205');
    expect(orphan?.outcome).toBe('quarantined');
    expect(orphan?.reason).toBe('unresolved_job_reference');

    const unresolved = rows.filter((r) => r.reason === 'unresolved_job_reference').map((r) => r.sourceId);
    expect(unresolved).toEqual(['205']);
  });

  it('does not mistake a letter ending in "sent" for a status column', async () => {
    const result = await hostileDraftsWithPostings();
    const row = sectionFor(result.reports, 'drafts').rows.find((r) => r.sourceId === '203');
    expect(row?.outcome).toBe('created');
  });

  it('stores a draft with no jobId at all, unlinked rather than rejected', async () => {
    const result = await hostileDraftsWithPostings();
    const row = sectionFor(result.reports, 'drafts').rows.find((r) => r.sourceId === '206');
    expect(row?.outcome).toBe('created');
    expect(row?.repairs.join(' ')).toMatch(/stored unlinked/);
  });

  it('reads dd/mm/yyyy dates and says that it did', async () => {
    const result = await ingest([{ kind: 'job_postings', text: read('edge-cases-postings.csv') }], { ownerId: OWNER, dryRun: true });
    const row = sectionFor(result.reports, 'job_postings').rows.find((r) => r.sourceId === '113');
    expect(row?.repairs.join(' ')).toMatch(/read as dd\/mm\/yyyy/);
  });
});
