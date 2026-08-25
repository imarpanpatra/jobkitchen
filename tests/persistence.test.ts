/**
 * The write path, against an in-memory Firestore double.
 *
 * These are the tests that hold the README's strongest claims honest:
 * idempotent re-ingestion, application derivation, and a nudge sweep that can
 * run twice without duplicating anything.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ingest } from '../src/server/ingest/ingest-service.js';
import { sweepOwner } from '../src/server/nudges/runner.js';
import { setDb } from '../src/server/store/firestore.js';
import { COLLECTIONS } from '../src/server/store/collections.js';
import type { Application, Draft, JobPosting } from '../src/shared/types.js';
import { FakeFirestore } from './fake-firestore.js';

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
const read = (name: string) => readFileSync(path.join(dataDir, name), 'utf8');

const OWNER = 'owner-1';

let db: FakeFirestore;

beforeEach(() => {
  db = new FakeFirestore();
  setDb(db.asFirestore());
});

afterEach(() => {
  setDb(null);
});

async function importDataset() {
  return ingest(
    [
      { kind: 'job_postings', text: read('job-postings.csv') },
      { kind: 'drafts', text: read('drafts.csv') },
    ],
    { ownerId: OWNER, dryRun: false },
  );
}

describe('idempotent ingestion', () => {
  it('writes the corpus once', async () => {
    const first = await importDataset();

    expect(first.reports[0].totals.created).toBe(12);
    expect(first.reports[1].totals.created).toBe(15);
    expect(db.countIn(COLLECTIONS.jobs)).toBe(12);
    expect(db.countIn(COLLECTIONS.drafts)).toBe(15);
  });

  it('reports every row unchanged on a second identical import, and writes nothing', async () => {
    await importDataset();
    db.resetWrites();

    const second = await importDataset();

    expect(second.reports[0].totals.unchanged).toBe(12);
    expect(second.reports[0].totals.created).toBe(0);
    expect(second.reports[1].totals.unchanged).toBe(15);
    expect(second.reports[1].totals.created).toBe(0);

    // The corpus did not grow…
    expect(db.countIn(COLLECTIONS.jobs)).toBe(12);
    expect(db.countIn(COLLECTIONS.drafts)).toBe(15);

    // …and no posting or draft document was rewritten at all.
    const rewrites = db.writes.filter((w) => w.collection === COLLECTIONS.jobs || w.collection === COLLECTIONS.drafts);
    expect(rewrites).toEqual([]);
  });

  it('updates rather than duplicates when the content of a row changes', async () => {
    await importDataset();

    const edited = read('job-postings.csv').replace(
      '1, 2026-06-01, 2026-06-30, full-time, Senior Backend Engineer - Python, Bengaluru',
      '1, 2026-06-01, 2026-07-31, full-time, Senior Backend Engineer - Python, Hyderabad',
    );

    const again = await ingest([{ kind: 'job_postings', text: edited }], { ownerId: OWNER, dryRun: false });

    expect(again.reports[0].totals.updated).toBe(1);
    expect(again.reports[0].totals.unchanged).toBe(11);
    expect(db.countIn(COLLECTIONS.jobs)).toBe(12);

    const posting = db.all(COLLECTIONS.jobs).map((r) => r.value as unknown as JobPosting).find((j) => j.sourceId === '1');
    expect(posting?.description).toBe('Senior Backend Engineer - Python, Hyderabad');
    expect(posting?.openTo).toBe('2026-07-31');
  });

  it('scopes every document to its owner', async () => {
    await importDataset();
    await ingest([{ kind: 'job_postings', text: read('job-postings.csv') }], { ownerId: 'owner-2', dryRun: false });

    // Same source ids, different owners, no collision.
    expect(db.countIn(COLLECTIONS.jobs)).toBe(24);

    const owners = new Set(db.all(COLLECTIONS.jobs).map((r) => (r.value as unknown as JobPosting).ownerId));
    expect([...owners].sort()).toEqual(['owner-1', 'owner-2']);
  });

  it('links every draft to the posting its <jobId> named', async () => {
    await importDataset();

    const jobsBySource = new Map(db.all(COLLECTIONS.jobs).map((r) => [(r.value as unknown as JobPosting).sourceId, r.id]));
    const drafts = db.all(COLLECTIONS.drafts).map((r) => r.value as unknown as Draft);

    const draft3 = drafts.find((d) => d.sourceId === '3');
    expect(draft3?.jobId).toBe(jobsBySource.get('2'));

    // Every shipped draft carries a jobId, so none should be unlinked.
    expect(drafts.filter((d) => d.jobId === null)).toEqual([]);
  });
});

describe('derived applications', () => {
  it('creates one application per posting that carries drafts', async () => {
    const result = await importDataset();

    // drafts.csv references postings 1,2,3,4,5,6,8,9,10,11 - ten distinct.
    expect(result.derived.created).toBe(10);
    expect(db.countIn(COLLECTIONS.applications)).toBe(10);
  });

  it('dates the application from the <from> on the posting, not the import time', async () => {
    await importDataset();

    const apps = db.all(COLLECTIONS.applications).map((r) => r.value as unknown as Application);
    const jobs = new Map(db.all(COLLECTIONS.jobs).map((r) => [r.id, r.value as unknown as JobPosting]));

    for (const app of apps) {
      const job = jobs.get(app.jobId!);
      expect(app.appliedAt.slice(0, 10)).toBe(job!.openFrom);
    }
  });

  it('marks the inferred opening transition as coming from ingest', async () => {
    await importDataset();
    const app = db.all(COLLECTIONS.applications).map((r) => r.value as unknown as Application)[0];

    expect(app.transitions).toHaveLength(1);
    expect(app.transitions[0].by).toBe('ingest');
    expect(app.transitions[0].note).toMatch(/derived on import/);
  });

  it('does not re-derive on a second import', async () => {
    await importDataset();
    const second = await importDataset();

    expect(second.derived.created).toBe(0);
    expect(second.derived.skipped).toBe(10);
    expect(db.countIn(COLLECTIONS.applications)).toBe(10);
  });

  it('derives nothing on a dry run', async () => {
    const result = await ingest(
      [
        { kind: 'job_postings', text: read('job-postings.csv') },
        { kind: 'drafts', text: read('drafts.csv') },
      ],
      { ownerId: OWNER, dryRun: true },
    );

    expect(result.derived.created).toBe(0);
    expect(db.countIn(COLLECTIONS.applications)).toBe(0);
  });
});

describe('the nudge sweep', () => {
  it('raises nudges for the imported corpus', async () => {
    await importDataset();

    // The postings open in June/July 2026, so by this date the follow-up rule
    // is long overdue on every derived application.
    const result = await sweepOwner(OWNER, new Date('2026-08-23T09:00:00.000Z'));

    expect(result.scanned).toBe(10);
    expect(result.raised.length).toBeGreaterThan(0);
    expect(result.raised.map((n) => n.ruleId)).toContain('follow_up_due');
  });

  it('raises nothing new when it runs a second time', async () => {
    await importDataset();
    const now = new Date('2026-08-23T09:00:00.000Z');

    const first = await sweepOwner(OWNER, now);
    const second = await sweepOwner(OWNER, now);

    expect(second.raised).toEqual([]);
    expect(second.unchanged).toBe(first.raised.length);
    expect(db.countIn(COLLECTIONS.nudges)).toBe(first.raised.length);
  });

  it('still collapses to one nudge when the sweep runs on a later day', async () => {
    await importDataset();

    const day1 = await sweepOwner(OWNER, new Date('2026-08-23T09:00:00.000Z'));
    const total = db.countIn(COLLECTIONS.nudges);
    expect(day1.raised.length).toBe(total);

    // A deadline nudge is keyed to the deadline, so it must not reappear.
    const closing = day1.raised.filter((n) => n.ruleId === 'closing_soon');
    await sweepOwner(OWNER, new Date('2026-08-24T09:00:00.000Z'));

    const nudges = db.all(COLLECTIONS.nudges);
    const closingAfter = nudges.filter((n) => (n.value as { ruleId: string }).ruleId === 'closing_soon');
    expect(closingAfter).toHaveLength(closing.length);
  });

  it('resolves a draft to its application through the posting', async () => {
    await importDataset();

    // drafts.csv has unsent drafts (ids 6, 9, 12, 15) that reference postings,
    // not applications. The sweep has to walk draft -> job -> application or the
    // unsent-draft rule can never fire on imported data.
    const result = await sweepOwner(OWNER, new Date('2026-08-23T09:00:00.000Z'));
    expect(result.raised.map((n) => n.ruleId)).toContain('unsent_draft');
  });
});
