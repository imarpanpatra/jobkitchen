/**
 * Owner-scoped Firestore reads and writes.
 *
 * Every function here takes an ownerId as its first argument and every query
 * filters on it. Routes never build a query themselves, which is what stops a
 * missing `where('ownerId', ...)` from becoming a data leak in a hurry.
 */

import type {
  Application,
  BatchProgress,
  Draft,
  JobPosting,
  Nudge,
  Task,
  TaskState,
  UserProfile,
} from '../../shared/types.js';
import { COLLECTIONS } from './collections.js';
import { getDb } from './firestore.js';

async function listOwned<T>(collection: string, ownerId: string, limit?: number): Promise<T[]> {
  let query = getDb().collection(collection).where('ownerId', '==', ownerId);
  if (limit) query = query.limit(limit);
  const snap = await query.get();
  return snap.docs.map((d) => d.data() as T);
}

export const listJobs = (ownerId: string) => listOwned<JobPosting>(COLLECTIONS.jobs, ownerId);
export const listApplications = (ownerId: string) => listOwned<Application>(COLLECTIONS.applications, ownerId);
export const listDrafts = (ownerId: string) => listOwned<Draft>(COLLECTIONS.drafts, ownerId);

export async function listNudges(ownerId: string, state?: Nudge['state']): Promise<Nudge[]> {
  let query = getDb().collection(COLLECTIONS.nudges).where('ownerId', '==', ownerId);
  if (state) query = query.where('state', '==', state);
  const snap = await query.get();
  return snap.docs
    .map((d) => d.data() as Nudge)
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

/** Reads scoped by owner: a wrong-owner hit is reported as absent, not denied. */
async function getOwned<T extends { ownerId: string }>(collection: string, ownerId: string, id: string): Promise<T | null> {
  const snap = await getDb().collection(collection).doc(id).get();
  if (!snap.exists) return null;
  const data = snap.data() as T;
  return data.ownerId === ownerId ? data : null;
}

export const getJob = (ownerId: string, id: string) => getOwned<JobPosting>(COLLECTIONS.jobs, ownerId, id);
export const getApplication = (ownerId: string, id: string) => getOwned<Application>(COLLECTIONS.applications, ownerId, id);
export const getDraft = (ownerId: string, id: string) => getOwned<Draft>(COLLECTIONS.drafts, ownerId, id);
export const getNudge = (ownerId: string, id: string) => getOwned<Nudge>(COLLECTIONS.nudges, ownerId, id);

export async function putApplication(application: Application): Promise<void> {
  await getDb().collection(COLLECTIONS.applications).doc(application.id).set(application);
}

export async function putDraft(draft: Draft): Promise<void> {
  await getDb().collection(COLLECTIONS.drafts).doc(draft.id).set(draft);
}

export async function putJob(job: JobPosting): Promise<void> {
  await getDb().collection(COLLECTIONS.jobs).doc(job.id).set(job);
}

export async function putNudge(nudge: Nudge): Promise<void> {
  await getDb().collection(COLLECTIONS.nudges).doc(nudge.id).set(nudge);
}

export async function deleteApplication(ownerId: string, id: string): Promise<boolean> {
  const existing = await getApplication(ownerId, id);
  if (!existing) return false;
  await getDb().collection(COLLECTIONS.applications).doc(id).delete();
  return true;
}

const DEFAULT_PROFILE = (ownerId: string, email: string): UserProfile => ({
  ownerId,
  email,
  fullName: '',
  headline: '',
  yearsExperience: null,
  skills: [],
  background: '',
  updatedAt: new Date().toISOString(),
});

export async function getProfile(ownerId: string, email = ''): Promise<UserProfile> {
  const snap = await getDb().collection(COLLECTIONS.profiles).doc(ownerId).get();
  if (!snap.exists) return DEFAULT_PROFILE(ownerId, email);
  return snap.data() as UserProfile;
}

export async function putProfile(profile: UserProfile): Promise<void> {
  await getDb().collection(COLLECTIONS.profiles).doc(profile.ownerId).set(profile);
}

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------

export interface UsageRecord {
  ownerId: string;
  operation: string;
  model: string;
  promptTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  at: string;
}

export async function recordUsage(record: UsageRecord): Promise<void> {
  await getDb().collection(COLLECTIONS.usage).add(record);
}

export interface UsageSummary {
  calls: number;
  promptTokens: number;
  outputTokens: number;
  costUsd: number;
  avgLatencyMs: number;
  byOperation: Record<string, { calls: number; costUsd: number }>;
  /** What 1,000 more generations would cost at the rate observed so far. */
  projectedCostPer1000Usd: number;
}

export async function usageSummary(ownerId: string): Promise<UsageSummary> {
  const snap = await getDb().collection(COLLECTIONS.usage).where('ownerId', '==', ownerId).get();
  const records = snap.docs.map((d) => d.data() as UsageRecord);

  const summary: UsageSummary = {
    calls: records.length,
    promptTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    avgLatencyMs: 0,
    byOperation: {},
    projectedCostPer1000Usd: 0,
  };

  let latencyTotal = 0;
  for (const record of records) {
    summary.promptTokens += record.promptTokens;
    summary.outputTokens += record.outputTokens;
    summary.costUsd += record.costUsd;
    latencyTotal += record.latencyMs;

    const bucket = summary.byOperation[record.operation] ?? { calls: 0, costUsd: 0 };
    bucket.calls += 1;
    bucket.costUsd += record.costUsd;
    summary.byOperation[record.operation] = bucket;
  }

  if (records.length > 0) {
    summary.avgLatencyMs = Math.round(latencyTotal / records.length);
    summary.projectedCostPer1000Usd = (summary.costUsd / records.length) * 1000;
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Deferred work
// ---------------------------------------------------------------------------

/**
 * Tasks are keyed by a caller-supplied deterministic id, so a Pub/Sub redelivery
 * updates the same document rather than creating a second one. At-least-once
 * delivery is the normal case, not the exceptional one.
 */
export async function putTask(task: Task): Promise<void> {
  await getDb().collection(COLLECTIONS.tasks).doc(task.id).set(task);
}

export const getTask = (ownerId: string, id: string) => getOwned<Task>(COLLECTIONS.tasks, ownerId, id);

export async function listTasksInBatch(ownerId: string, batchId: string): Promise<Task[]> {
  const snap = await getDb()
    .collection(COLLECTIONS.tasks)
    .where('ownerId', '==', ownerId)
    .where('batchId', '==', batchId)
    .get();
  return snap.docs.map((doc) => doc.data() as Task);
}

/** Roll a batch up into the counts the progress poller renders. */
export function summariseBatch(batchId: string, tasks: Task[]): BatchProgress {
  const count = (state: TaskState) => tasks.filter((t) => t.state === state).length;
  const queued = count('queued');
  const running = count('running');

  return {
    batchId,
    total: tasks.length,
    queued,
    running,
    done: count('done'),
    failed: count('failed'),
    complete: tasks.length > 0 && queued === 0 && running === 0,
  };
}
