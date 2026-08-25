/**
 * The API client.
 *
 * Every call attaches a fresh Identity Platform ID token, and every non-2xx
 * response is turned into an ApiError carrying the server's own `message`.
 * That matters for the status machine in particular: a 409 from an illegal
 * transition explains *why* it was refused, and the UI shows that sentence
 * rather than "Something went wrong".
 */

import type {
  Application,
  ApplicationStatus,
  CombinedIngestReport,
  DatasetKind,
  Draft,
  DraftType,
  JobPosting,
  JobPostingView,
  InsightsReport,
  BatchProgress,
  Nudge,
  UserProfile,
} from '../../shared/types';
import { currentToken } from './auth';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await currentToken();

  const response = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const payload = text ? (JSON.parse(text) as unknown) : null;

  if (!response.ok) {
    const body = (payload ?? {}) as { error?: string; message?: string };
    throw new ApiError(response.status, body.error ?? 'unknown', body.message ?? `${response.status} ${response.statusText}`);
  }

  return payload as T;
}

export interface Health {
  ok: boolean;
  project: string | null;
  region: string;
  model: string | null;
  authBypass: boolean;
  /** Identity Platform client config, or null when the tenant is unset. */
  firebase: { apiKey: string; authDomain: string; projectId: string } | null;
  time: string;
}

export interface UsageSummary {
  calls: number;
  promptTokens: number;
  outputTokens: number;
  costUsd: number;
  avgLatencyMs: number;
  byOperation: Record<string, { calls: number; costUsd: number }>;
  projectedCostPer1000Usd: number;
}

export interface NudgeRule {
  id: string;
  describe: string;
}

export interface SampleListing {
  id: string;
  kind: DatasetKind;
  filename: string;
  label: string;
  description: string;
  available: boolean;
  bytes: number;
}

/**
 * The bulk analysis pass answers in one of two shapes.
 *
 * `async` is the normal path — the work went to Pub/Sub and the caller polls
 * the batch. `sync` is the fallback for a deployment with no topic configured,
 * where the work ran inline and is already finished. Discriminating on `mode`
 * means the caller cannot read `costUsd` off a response that never had one.
 */
export type AnalyseAllResult =
  | { mode: 'async'; batchId: string; queued: number; remaining: number }
  | { mode: 'sync'; analysed: number; failed: number; remaining: number; costUsd: number };

export const apiClient = {
  health: () => request<Health>('/health'),

  samples: () => request<SampleListing[]>('/samples'),
  sample: (id: string) => request<SampleListing & { text: string }>(`/samples/${id}`),

  profile: () => request<UserProfile>('/profile'),
  saveProfile: (profile: Partial<UserProfile>) => request<UserProfile>('/profile', { method: 'PUT', body: JSON.stringify(profile) }),

  ingest: (datasets: Array<{ kind: DatasetKind; text: string; filename?: string }>, dryRun: boolean) =>
    request<CombinedIngestReport>('/ingest', { method: 'POST', body: JSON.stringify({ datasets, dryRun }) }),

  jobs: () => request<JobPostingView[]>('/jobs'),
  analyseJob: (id: string) => request<{ job: JobPosting; cached: boolean }>(`/jobs/${id}/analyse`, { method: 'POST' }),
  analyseAll: () => request<AnalyseAllResult>('/jobs/analyse-all', { method: 'POST' }),
  batch: (id: string) => request<BatchProgress & { failures: Array<{ targetId: string; error: string | null }> }>(`/batches/${id}`),
  insights: () => request<InsightsReport>('/insights'),

  applications: () => request<Application[]>('/applications'),
  createApplication: (input: { jobId?: string | null; company?: string; role?: string; appliedAt?: string }) =>
    request<Application>('/applications', { method: 'POST', body: JSON.stringify(input) }),
  moveApplication: (id: string, status: ApplicationStatus, note?: string) =>
    request<Application>(`/applications/${id}`, { method: 'PATCH', body: JSON.stringify({ status, note }) }),
  deleteApplication: (id: string) => request<void>(`/applications/${id}`, { method: 'DELETE' }),

  drafts: () => request<Draft[]>('/drafts'),
  generateDraft: (input: { type: DraftType; jobId?: string | null; applicationId?: string | null }) =>
    request<Draft>('/drafts/generate', { method: 'POST', body: JSON.stringify(input) }),
  updateDraft: (id: string, patch: { status?: 'draft' | 'sent'; contents?: string }) =>
    request<Draft>(`/drafts/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  nudges: () => request<Nudge[]>('/nudges'),
  nudgeRules: () => request<NudgeRule[]>('/nudges/rules'),
  runNudges: () => request<{ raised: number; unchanged: number; scanned: number; nudges: Nudge[] }>('/nudges/run', { method: 'POST' }),
  updateNudge: (id: string, state: Nudge['state']) => request<Nudge>(`/nudges/${id}`, { method: 'PATCH', body: JSON.stringify({ state }) }),

  usage: () => request<UsageSummary>('/usage'),
};
