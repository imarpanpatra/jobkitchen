/**
 * Picks which of the user's past drafts should inform a new one.
 *
 * The brief asks for "using the historical content to inform newly generated
 * letters and follow-ups". The cheap reading of that is to staple every old
 * letter onto the prompt. That is wrong twice over: it costs tokens linearly in
 * corpus size — the opposite of the scaling claim — and it feeds the model the
 * user's *rejected* letters with the same weight as the ones that got an
 * interview.
 *
 * So exemplars are scored, and the score is dominated by outcome. A letter
 * attached to an application that reached Offer is the strongest signal in the
 * corpus; one attached to a rejection is a mild negative, kept in the pool only
 * because a small corpus with nothing else is still better than nothing.
 *
 * The whole module is pure, so the ranking is testable without a model, and
 * every returned exemplar carries the reason it was chosen — which is what the
 * dashboard shows under a generated letter.
 */

import type { Application, ApplicationStatus, Draft, DraftType, ExemplarRef, JobPosting } from '../../shared/types.js';

export interface RetrievalInput {
  /** The posting the new draft is for. May be null for a free-form letter. */
  target: JobPosting | null;
  wanted: DraftType;
  drafts: Draft[];
  applications: Application[];
  jobs: JobPosting[];
  limit?: number;
  now?: Date;
}

export interface RetrievedExemplar extends ExemplarRef {
  draft: Draft;
}

const OUTCOME_WEIGHT: Record<ApplicationStatus, number> = {
  Offer: 3,
  Interview: 2,
  Applied: 0.5,
  Reject: -1,
};

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or',
  'the', 'to', 'with', 'we', 'you', 'your', 'our', 'this', 'that', 'will', 'have', 'has', 'role',
  'job', 'work', 'team', 'years', 'experience',
]);

function terms(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9+#.]+/)
      .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
  );
}

/** Jaccard overlap, 0..1. Cheap, deterministic, and good enough at this size. */
export function similarity(a: string, b: string): number {
  const left = terms(a);
  const right = terms(b);
  if (left.size === 0 || right.size === 0) return 0;

  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;

  return shared / (left.size + right.size - shared);
}

/** Days old, clamped so a very old corpus does not go infinitely negative. */
function recencyBonus(iso: string, now: Date): number {
  const age = (now.getTime() - Date.parse(iso)) / 86_400_000;
  if (!Number.isFinite(age)) return 0;
  if (age <= 7) return 1;
  if (age <= 30) return 0.6;
  if (age <= 90) return 0.3;
  return 0;
}

export function retrieveExemplars(input: RetrievalInput): RetrievedExemplar[] {
  const now = input.now ?? new Date();
  const limit = input.limit ?? 3;

  const jobById = new Map(input.jobs.map((j) => [j.id, j]));
  const appByJobId = new Map<string, Application>();
  const appById = new Map(input.applications.map((a) => [a.id, a]));
  for (const app of input.applications) {
    if (app.jobId) appByJobId.set(app.jobId, app);
  }

  const scored: RetrievedExemplar[] = [];

  for (const draft of input.drafts) {
    // Never let the posting's own drafts seed its replacement — that produces a
    // paraphrase of the letter the user already has, not a new one.
    if (input.target && draft.jobId === input.target.id) continue;

    const reasons: string[] = [];
    let score = 0;

    if (draft.type === input.wanted) {
      score += 1.5;
      reasons.push(`same type (${input.wanted.replace('_', ' ')})`);
    } else {
      score += 0.2;
    }

    if (draft.status === 'sent') {
      score += 0.5;
      reasons.push('actually sent');
    }

    const app = draft.applicationId ? appById.get(draft.applicationId) : draft.jobId ? appByJobId.get(draft.jobId) : undefined;
    const outcome: ApplicationStatus | null = app?.status ?? null;

    if (outcome) {
      score += OUTCOME_WEIGHT[outcome];
      if (outcome === 'Offer') reasons.push('this application reached Offer');
      else if (outcome === 'Interview') reasons.push('this application reached Interview');
      else if (outcome === 'Reject') reasons.push('this application was rejected (down-weighted)');
    }

    if (input.target) {
      const sourceJob = draft.jobId ? jobById.get(draft.jobId) : undefined;
      if (sourceJob) {
        const overlap = similarity(sourceJob.description, input.target.description);
        score += overlap * 2.5;
        if (overlap > 0.12) reasons.push(`${Math.round(overlap * 100)}% wording overlap with this posting`);
        if (sourceJob.type === input.target.type && sourceJob.type !== 'unknown') {
          score += 0.3;
          reasons.push(`same employment type (${sourceJob.type})`);
        }
      }
    }

    score += recencyBonus(draft.updatedAt, now);

    scored.push({
      draft,
      draftId: draft.id,
      sourceId: draft.sourceId,
      score: Math.round(score * 100) / 100,
      outcome,
      reason: reasons.length > 0 ? reasons.join('; ') : 'nearest available prior draft',
    });
  }

  scored.sort((a, b) => b.score - a.score || Date.parse(b.draft.updatedAt) - Date.parse(a.draft.updatedAt));

  // Rejections survive the cut when something else recommends them — the
  // generator prompts them as explicit counter-examples, so a letter that
  // failed still carries information. What gets pruned is the draft that is
  // rejected *and* off-type *and* unrelated *and* stale: paying tokens for it
  // would teach the model nothing.
  return scored.filter((s) => s.score > 0).slice(0, limit);
}
