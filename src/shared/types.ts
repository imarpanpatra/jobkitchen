/**
 * Domain types shared by the API and the web client.
 *
 * The `sourceId` fields exist because the evaluation datasets carry their own
 * `<id>` column. That id is only unique *within a dataset*, so it can never be
 * the Firestore document id on its own - it is namespaced by owner instead.
 * See src/server/ingest/ingest-service.ts for the id derivation.
 */

export type EmploymentType = 'full-time' | 'part-time' | 'contract' | 'internship' | 'temporary' | 'unknown';

export type ApplicationStatus = 'Applied' | 'Interview' | 'Offer' | 'Reject';

export type DraftType = 'cover_letter' | 'follow_up_email';

export type DraftStatus = 'draft' | 'sent';

/** A job posting, as ingested from the evaluation dataset. */
export interface JobPosting {
  id: string;
  ownerId: string;
  /** The `<id>` column from the source dataset. */
  sourceId: string;
  /** `<from>` - the date the posting opened (ISO yyyy-mm-dd). */
  openFrom: string | null;
  /** `<to>` - the date the posting closes (ISO yyyy-mm-dd). */
  openTo: string | null;
  type: EmploymentType;
  description: string;
  /** Populated by the Gemini analysis pass; absent until it runs. */
  analysis?: JobAnalysis;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

/** Structured fields Gemini extracts from the free-text `<description>`. */
export interface JobAnalysis {
  role: string;
  company: string | null;
  location: string | null;
  seniority: 'intern' | 'junior' | 'mid' | 'senior' | 'staff' | 'principal' | 'lead' | 'unknown';
  skills: string[];
  domain: string | null;
  summary: string;
  model: string;
  analyzedAt: string;
}

export interface StatusTransition {
  from: ApplicationStatus | null;
  to: ApplicationStatus;
  at: string;
  note?: string;
  /** 'user' for a dashboard action, 'ingest' when the dataset implied it. */
  by: 'user' | 'ingest' | 'system';
}

/** A tracked application. One per (owner, posting) the user is pursuing. */
export interface Application {
  id: string;
  ownerId: string;
  jobId: string | null;
  company: string;
  role: string;
  appliedAt: string;
  status: ApplicationStatus;
  /** Full audit trail. Append-only. */
  transitions: StatusTransition[];
  /** Last outbound contact - drives the follow-up nudge rules. */
  lastContactAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A cover letter or follow-up email, generated or ingested. */
export interface Draft {
  id: string;
  ownerId: string;
  sourceId: string | null;
  jobId: string | null;
  applicationId: string | null;
  type: DraftType;
  contents: string;
  status: DraftStatus;
  /** Absent on ingested drafts; present on generated ones. */
  generation?: GenerationMeta;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

/** Provenance for a generated draft: what informed it, and what it cost. */
export interface GenerationMeta {
  model: string;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  latencyMs: number;
  /** Draft ids retrieved as style exemplars, with why each was picked. */
  exemplars: ExemplarRef[];
  generatedAt: string;
}

export interface ExemplarRef {
  draftId: string;
  sourceId: string | null;
  reason: string;
  score: number;
  outcome: ApplicationStatus | null;
}

export type NudgeState = 'pending' | 'done' | 'dismissed';

export interface Nudge {
  id: string;
  ownerId: string;
  applicationId: string | null;
  jobId: string | null;
  ruleId: string;
  title: string;
  body: string;
  /** The action the dashboard offers, e.g. 'generate_follow_up'. */
  action: string | null;
  dueAt: string;
  state: NudgeState;
  createdAt: string;
  updatedAt: string;
}

export interface UserProfile {
  ownerId: string;
  email: string;
  fullName: string;
  headline: string;
  yearsExperience: number | null;
  skills: string[];
  /** Free-text resume summary used to ground generated letters. */
  background: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Matching and outcome analysis
// ---------------------------------------------------------------------------

/**
 * One posting's required skills compared against the profile.
 *
 * `score` is null rather than 0 when there is nothing to score against - an
 * unanalysed posting is not a 0% match, it is an unknown one, and the two must
 * not render the same way.
 */
export interface SkillMatch {
  score: number | null;
  /** Required skills the profile covers, in the posting's own spelling. */
  matched: string[];
  /** Required skills the profile does not cover - the skill gaps. */
  missing: string[];
  requiredCount: number;
  /** Why `score` is null, or why it is zero. Null when the score stands alone. */
  reason: string | null;
}

/**
 * A posting as served to the browser: the stored fields plus the computed
 * match. Kept separate from `JobPosting` because the match is derived from the
 * profile at request time and is never written to Firestore - storing it would
 * mean every profile edit silently invalidated every posting document.
 */
export interface JobPostingView extends JobPosting {
  match: SkillMatch;
}

// ---------------------------------------------------------------------------
// Asynchronous work
// ---------------------------------------------------------------------------

export type TaskState = 'queued' | 'running' | 'done' | 'failed';

/**
 * One unit of deferred work, fanned out over Pub/Sub.
 *
 * A model call takes seconds, and twenty of them behind one HTTP request is a
 * request that times out. Each posting becomes its own message, so the browser
 * gets an immediate batch id and Pub/Sub handles the retries.
 */
export interface Task {
  id: string;
  ownerId: string;
  /** Groups the tasks published by a single user action. */
  batchId: string;
  kind: 'analyse_job';
  targetId: string;
  state: TaskState;
  /** Populated only when `state` is 'failed'. */
  error: string | null;
  /** Pub/Sub delivers at least once; this counts actual attempts. */
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

/** Rolled-up state of one batch, for the progress poller. */
export interface BatchProgress {
  batchId: string;
  total: number;
  queued: number;
  running: number;
  done: number;
  failed: number;
  complete: boolean;
}

export interface FunnelStats {
  total: number;
  applied: number;
  interview: number;
  offer: number;
  reject: number;
  advancedRate: number;
  offerRate: number;
}

export interface SegmentStats {
  dimension: string;
  label: string;
  total: number;
  advanced: number;
  rate: number;
}

export interface Insight {
  kind: 'pattern' | 'recommendation' | 'caution';
  headline: string;
  detail: string;
  /** The numbers behind the claim, so the user can disagree with it. */
  evidence: string;
  confidence: 'low' | 'medium' | 'high';
}

export interface InsightsReport {
  sampleSize: number;
  funnel: FunnelStats;
  segments: SegmentStats[];
  topGaps: Array<{ skill: string; count: number }>;
  insights: Insight[];
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Ingest reporting
// ---------------------------------------------------------------------------

export type RowOutcome = 'created' | 'updated' | 'unchanged' | 'quarantined' | 'rejected';

export interface RowReport {
  /** 1-based line number in the uploaded file, for a human to go look at. */
  line: number;
  /** The `<id>` column value, when it could be read at all. */
  sourceId: string | null;
  outcome: RowOutcome;
  /** Machine-readable reason code; null when the row was accepted cleanly. */
  reason: string | null;
  /** Human sentence explaining the reason. */
  detail: string | null;
  /** Anything the parser had to repair to accept the row. */
  repairs: string[];
}

export interface IngestReport {
  datasetKind: DatasetKind;
  format: 'csv' | 'tsv' | 'json' | 'jsonl';
  dryRun: boolean;
  totals: Record<RowOutcome, number> & { rows: number };
  rows: RowReport[];
  writes: number;
  durationMs: number;
  startedAt: string;
}

export type DatasetKind = 'job_postings' | 'drafts';

export interface CombinedIngestReport {
  reports: IngestReport[];
  dryRun: boolean;
  durationMs: number;
  /** Applications inferred from postings that carry drafts. See DerivationReport. */
  derived: DerivationReport;
}

/**
 * The datasets describe postings and letters, never applications - but a letter
 * addressed to a posting is evidence the candidate pursued it. Rather than
 * leaving the pipeline half-connected (drafts stored, funnel empty, nudge
 * engine with nothing to evaluate), ingest closes the loop and reports every
 * inference it made.
 */
export interface DerivationReport {
  created: number;
  skipped: number;
  /** One line per application created, naming the evidence behind it. */
  details: string[];
}
