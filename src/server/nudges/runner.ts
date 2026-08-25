/**
 * The scheduled nudge sweep.
 *
 * Cloud Scheduler hits this once a day. It walks every owner's live
 * applications, evaluates the rules, and upserts the results. Two properties
 * are load-bearing:
 *
 * - It is **idempotent** (see rules.ts): a re-run on the same day is a no-op.
 * - It is **bounded**: applications are read per owner and drafts are fetched
 *   in one query per owner, not one per application, so the sweep costs a
 *   constant handful of queries per user rather than scaling with their corpus.
 *
 * Delivery is in-app plus a structured Cloud Logging line. Email is not wired
 * up because every transactional mail provider is off-GCP and the track
 * requires a GCP-only build; `deliver()` is the seam where it would go.
 */

import type { Application, Draft, JobPosting, Nudge } from '../../shared/types.js';
import { getDb } from '../store/firestore.js';
import { COLLECTIONS } from '../store/collections.js';
import { evaluateAll, nudgeIdFor, toNudge, type PendingNudge } from './rules.js';

export interface SweepResult {
  owners: number;
  applicationsScanned: number;
  nudgesRaised: number;
  nudgesUnchanged: number;
  durationMs: number;
  byRule: Record<string, number>;
}

/** One owner's sweep. Exported so a user can trigger their own from the UI. */
export async function sweepOwner(ownerId: string, now: Date = new Date()): Promise<{ raised: Nudge[]; unchanged: number; scanned: number }> {
  const db = getDb();

  const [appSnap, draftSnap, jobSnap] = await Promise.all([
    db.collection(COLLECTIONS.applications).where('ownerId', '==', ownerId).get(),
    db.collection(COLLECTIONS.drafts).where('ownerId', '==', ownerId).get(),
    db.collection(COLLECTIONS.jobs).where('ownerId', '==', ownerId).get(),
  ]);

  const applications = appSnap.docs.map((d) => d.data() as Application);
  const drafts = draftSnap.docs.map((d) => d.data() as Draft);
  const jobs = jobSnap.docs.map((d) => d.data() as JobPosting);

  const draftsByApplication = new Map<string, Draft[]>();
  const applicationsByJob = new Map<string, Application>();
  for (const app of applications) {
    if (app.jobId) applicationsByJob.set(app.jobId, app);
  }
  for (const draft of drafts) {
    // A draft ingested from the dataset links to a job, not an application, so
    // resolve through the job to reach the application it belongs to.
    const key = draft.applicationId ?? (draft.jobId ? applicationsByJob.get(draft.jobId)?.id : undefined);
    if (!key) continue;
    draftsByApplication.set(key, [...(draftsByApplication.get(key) ?? []), draft]);
  }

  const pending = evaluateAll({
    applications,
    draftsByApplication,
    postingsById: new Map(jobs.map((j) => [j.id, j])),
    now,
  });

  const raised: Nudge[] = [];
  let unchanged = 0;

  if (pending.length > 0) {
    const ids = pending.map((p) => nudgeIdFor(ownerId, p));
    const refs = ids.map((id) => db.collection(COLLECTIONS.nudges).doc(id));
    const existing = await db.getAll(...refs);
    const known = new Set(existing.filter((s) => s.exists).map((s) => s.id));

    const bulk = db.bulkWriter();
    for (const item of pending) {
      const nudge = toNudge(ownerId, item, now);
      if (known.has(nudge.id)) {
        unchanged += 1;
        continue;
      }
      void bulk.set(db.collection(COLLECTIONS.nudges).doc(nudge.id), nudge);
      raised.push(nudge);
    }
    await bulk.close();
  }

  return { raised, unchanged, scanned: applications.length };
}

/**
 * Sweep every owner who has at least one application.
 *
 * Owners are discovered from the applications collection rather than from a
 * users table, so an account with nothing tracked costs nothing to skip.
 */
export async function sweepAll(now: Date = new Date()): Promise<SweepResult> {
  const started = Date.now();
  const db = getDb();

  const owners = new Set<string>();
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  const PAGE = 500;

  for (;;) {
    let query = db.collection(COLLECTIONS.applications).orderBy('ownerId').limit(PAGE);
    if (cursor) query = query.startAfter(cursor);

    const snap = await query.get();
    if (snap.empty) break;

    for (const doc of snap.docs) owners.add((doc.data() as Application).ownerId);
    if (snap.size < PAGE) break;
    cursor = snap.docs[snap.size - 1];
  }

  const byRule: Record<string, number> = {};
  let raisedTotal = 0;
  let unchangedTotal = 0;
  let scannedTotal = 0;

  for (const ownerId of owners) {
    const result = await sweepOwner(ownerId, now);
    scannedTotal += result.scanned;
    unchangedTotal += result.unchanged;
    for (const nudge of result.raised) {
      raisedTotal += 1;
      byRule[nudge.ruleId] = (byRule[nudge.ruleId] ?? 0) + 1;
      deliver(nudge);
    }
  }

  return {
    owners: owners.size,
    applicationsScanned: scannedTotal,
    nudgesRaised: raisedTotal,
    nudgesUnchanged: unchangedTotal,
    durationMs: Date.now() - started,
    byRule,
  };
}

/**
 * The delivery seam.
 *
 * A structured line here is picked up by Cloud Logging with no agent and no
 * extra service, which makes the sweep observable from the console. Swap this
 * for a mail send if the GCP-only constraint is ever lifted.
 */
function deliver(nudge: Nudge): void {
  console.log(
    JSON.stringify({
      severity: 'INFO',
      message: `nudge raised: ${nudge.title}`,
      labels: { component: 'nudges', rule: nudge.ruleId },
      nudgeId: nudge.id,
      ownerId: nudge.ownerId,
      applicationId: nudge.applicationId,
      dueAt: nudge.dueAt,
    }),
  );
}
