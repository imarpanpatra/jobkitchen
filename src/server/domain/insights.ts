/**
 * Historical outcome analysis - patterns, and where to focus next.
 *
 * The approach note promised that "over time, historical outcomes are analyzed
 * to identify patterns and recommend where the user should focus". This is that
 * module, and like the rest of the decision-making code it is pure: it takes the
 * corpus and returns a report, so every claim it makes can be reproduced in a
 * test rather than being whatever the model said that morning.
 *
 * The governing rule here is that **a confident pattern drawn from three
 * applications is a lie with a percentage sign on it.** So:
 *
 * - Nothing is reported at all below `MIN_SAMPLE` applications; the report says
 *   how many more are needed instead of inventing a trend.
 * - A segment (contract roles, senior roles, fintech) is only compared against
 *   the baseline once it has `MIN_SEGMENT` applications of its own.
 * - Every insight carries its own sample size in `evidence`, and a confidence
 *   that is derived from that size rather than asserted.
 *
 * This is the same posture as the ingest reporter and the cost meter: say what
 * the data supports, show the working, and stay quiet when it supports nothing.
 */

import type {
  Application,
  ApplicationStatus,
  Draft,
  FunnelStats,
  Insight,
  InsightsReport,
  JobPosting,
  SegmentStats,
  SkillMatch,
} from '../../shared/types.js';
import { aggregateGaps } from './match.js';

/** Below this many applications, no pattern is claimed at all. */
export const MIN_SAMPLE = 5;
/** A segment needs at least this many of its own before it is compared. */
export const MIN_SEGMENT = 3;
/** Percentage points a segment must differ from baseline to be worth saying. */
const NOTABLE_DELTA = 15;

/** Interview and Offer both count as "the application moved". */
function advanced(app: Application): boolean {
  return app.status === 'Interview' || app.status === 'Offer';
}

/**
 * Reached a state at any point, even if it later moved on.
 *
 * Checks both ends of every recorded transition, not just `to`. An application
 * sitting at Reject whose last transition reads `Interview -> Reject` did reach
 * Interview, and a funnel that counts only current status would erase every
 * interview that ended in a rejection - which is most of them.
 */
function everReached(app: Application, status: ApplicationStatus): boolean {
  return (
    app.status === status || app.transitions.some((t) => t.to === status || t.from === status)
  );
}

function confidenceFor(n: number): Insight['confidence'] {
  if (n >= 12) return 'high';
  if (n >= 6) return 'medium';
  return 'low';
}

function pct(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 100);
}

function buildFunnel(applications: Application[]): FunnelStats {
  const total = applications.length;
  const interview = applications.filter((a) => everReached(a, 'Interview')).length;
  const offer = applications.filter((a) => everReached(a, 'Offer')).length;
  const reject = applications.filter((a) => a.status === 'Reject').length;
  const applied = applications.filter((a) => a.status === 'Applied').length;

  return {
    total,
    applied,
    interview,
    offer,
    reject,
    advancedRate: pct(applications.filter(advanced).length, total),
    offerRate: pct(offer, total),
  };
}

/**
 * Group applications by some property of their posting and score each group.
 *
 * Groups below MIN_SEGMENT are dropped rather than reported with a wide error
 * bar, because the dashboard has no way to render "40%, give or take 40".
 */
function segmentBy(
  applications: Application[],
  jobs: Map<string, JobPosting>,
  dimension: string,
  label: (job: JobPosting | undefined) => string | null,
): SegmentStats[] {
  const groups = new Map<string, Application[]>();

  for (const app of applications) {
    const key = label(app.jobId ? jobs.get(app.jobId) : undefined);
    if (!key) continue;
    const bucket = groups.get(key);
    if (bucket) bucket.push(app);
    else groups.set(key, [app]);
  }

  return [...groups.entries()]
    .filter(([, apps]) => apps.length >= MIN_SEGMENT)
    .map(([labelText, apps]) => ({
      dimension,
      label: labelText,
      total: apps.length,
      advanced: apps.filter(advanced).length,
      rate: pct(apps.filter(advanced).length, apps.length),
    }))
    .sort((a, b) => b.rate - a.rate || b.total - a.total || a.label.localeCompare(b.label));
}

/**
 * Build the full report.
 *
 * `matches` are the per-posting skill comparisons already computed by the
 * caller - passed in rather than recomputed here so this stays a pure function
 * over data it was handed, with no opinion about where the profile came from.
 */
export function buildInsights(input: {
  applications: Application[];
  jobs: JobPosting[];
  drafts: Draft[];
  matches: SkillMatch[];
  now?: Date;
}): InsightsReport {
  const { applications, jobs, drafts, matches } = input;
  const now = input.now ?? new Date();

  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const funnel = buildFunnel(applications);
  const topGaps = aggregateGaps(matches);
  const insights: Insight[] = [];

  // -------------------------------------------------------------------------
  // Not enough data - say so, precisely, and stop.
  // -------------------------------------------------------------------------
  if (applications.length < MIN_SAMPLE) {
    const short = MIN_SAMPLE - applications.length;
    insights.push({
      kind: 'caution',
      headline: 'Not enough history to find patterns yet',
      detail:
        `Outcome analysis needs at least ${MIN_SAMPLE} tracked applications before it will claim a trend. ` +
        `Track ${short} more and this panel starts reporting which kinds of role actually move for you.`,
      evidence: `${applications.length} tracked, ${MIN_SAMPLE} needed`,
      confidence: 'low',
    });

    // Skill gaps do not need outcome history - they only need analysed
    // postings - so they are still worth surfacing this early.
    if (topGaps.length > 0) {
      insights.push(gapInsight(topGaps, matches.length));
    }

    return { sampleSize: applications.length, funnel, segments: [], topGaps, insights, generatedAt: now.toISOString() };
  }

  // -------------------------------------------------------------------------
  // Segments: which kinds of role actually move
  // -------------------------------------------------------------------------
  const segments = [
    ...segmentBy(applications, jobsById, 'employment type', (job) =>
      job && job.type !== 'unknown' ? job.type : null,
    ),
    ...segmentBy(applications, jobsById, 'seniority', (job) =>
      job?.analysis && job.analysis.seniority !== 'unknown' ? job.analysis.seniority : null,
    ),
    ...segmentBy(applications, jobsById, 'domain', (job) => job?.analysis?.domain ?? null),
  ];

  const baseline = funnel.advancedRate;

  const best = segments.filter((s) => s.rate - baseline >= NOTABLE_DELTA)[0];
  if (best) {
    insights.push({
      kind: 'recommendation',
      headline: `Focus on ${best.label} roles`,
      detail:
        `${best.label} applications move past Applied at ${best.rate}%, against ${baseline}% across everything ` +
        `you track. On this evidence it is where more of your applications should go.`,
      evidence: `${best.advanced}/${best.total} advanced in ${best.dimension} "${best.label}" · baseline ${baseline}%`,
      confidence: confidenceFor(best.total),
    });
  }

  // Compared on dimension *and* label: "contract" as an employment type and
  // "contract" as a domain are different segments that happen to share a word,
  // and matching on the label alone would silently drop one of them.
  const worst = [...segments].reverse().filter((s) => baseline - s.rate >= NOTABLE_DELTA)[0];
  const sameAsBest = best && worst && worst.dimension === best.dimension && worst.label === best.label;
  if (worst && !sameAsBest) {
    insights.push({
      kind: 'pattern',
      headline: `${worst.label} roles are not converting`,
      detail:
        `Only ${worst.rate}% of your ${worst.label} applications moved past Applied, against ${baseline}% overall. ` +
        `Either the targeting or the pitch is off for this segment.`,
      evidence: `${worst.advanced}/${worst.total} advanced in ${worst.dimension} "${worst.label}" · baseline ${baseline}%`,
      confidence: confidenceFor(worst.total),
    });
  }

  // -------------------------------------------------------------------------
  // Behaviour: does sending a follow-up correlate with movement?
  // -------------------------------------------------------------------------
  const sentByApp = new Set(
    drafts.filter((d) => d.status === 'sent' && d.applicationId).map((d) => d.applicationId as string),
  );
  const withFollowUp = applications.filter((a) => sentByApp.has(a.id));
  const withoutFollowUp = applications.filter((a) => !sentByApp.has(a.id));

  if (withFollowUp.length >= MIN_SEGMENT && withoutFollowUp.length >= MIN_SEGMENT) {
    const withRate = pct(withFollowUp.filter(advanced).length, withFollowUp.length);
    const withoutRate = pct(withoutFollowUp.filter(advanced).length, withoutFollowUp.length);
    if (withRate - withoutRate >= NOTABLE_DELTA) {
      insights.push({
        kind: 'pattern',
        headline: 'Following up is working',
        detail:
          `Applications where you sent something advance at ${withRate}%, against ${withoutRate}% where you did not. ` +
          `The nudge inbox exists to make that difference systematic rather than accidental.`,
        evidence: `${withFollowUp.length} with contact vs ${withoutFollowUp.length} without`,
        confidence: confidenceFor(Math.min(withFollowUp.length, withoutFollowUp.length)),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Stalled work: drafts written and never sent
  // -------------------------------------------------------------------------
  const unsent = drafts.filter((d) => d.status === 'draft').length;
  if (unsent > 0) {
    insights.push({
      kind: 'recommendation',
      headline: `${unsent} draft${unsent === 1 ? '' : 's'} written but never sent`,
      detail: 'An unsent letter has exactly the same effect as no letter. This is the cheapest thing on the list to fix.',
      evidence: `${unsent} of ${drafts.length} drafts still unsent`,
      confidence: 'high',
    });
  }

  if (topGaps.length > 0) {
    insights.push(gapInsight(topGaps, matches.length));
  }

  return { sampleSize: applications.length, funnel, segments, topGaps, insights, generatedAt: now.toISOString() };
}

/** The recurring-skill-gap recommendation, shared by both paths above. */
function gapInsight(topGaps: Array<{ skill: string; count: number }>, postingCount: number): Insight {
  const named = topGaps.slice(0, 3).map((g) => g.skill);
  const leader = topGaps[0];

  return {
    kind: 'recommendation',
    headline: `Recurring skill gap: ${named.join(', ')}`,
    detail:
      `${leader.skill} is asked for in ${leader.count} of the postings you are tracking and is not on your profile. ` +
      'A gap that keeps reappearing is a better use of study time than one that showed up once.',
    evidence: `across ${postingCount} analysed posting${postingCount === 1 ? '' : 's'}`,
    confidence: confidenceFor(postingCount),
  };
}
