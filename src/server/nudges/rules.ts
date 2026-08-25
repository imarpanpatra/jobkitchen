/**
 * The nudge rules.
 *
 * Every rule is a pure function of (application, context, now). That matters
 * for one reason above all: **idempotency**. The nudge id is derived from
 * (applicationId, ruleId, the day it is due), so Cloud Scheduler can fire the
 * runner twice at 09:00 - retries, overlapping executions, a manual run during
 * a demo - and the user still sees one nudge. A scheduler that produces
 * duplicate reminders trains the user to ignore all of them.
 *
 * Thresholds are deliberately conservative. A follow-up at day 7 is a
 * professional nudge; at day 2 it is harassment, and the product's whole claim
 * is that it keeps the candidate proactive rather than annoying.
 */

import type { Application, Draft, JobPosting, Nudge } from '../../shared/types.js';
import { daysSince, daysUntil } from '../domain/status.js';

export const FOLLOW_UP_AFTER_DAYS = 7;
export const INTERVIEW_SILENCE_DAYS = 10;
export const CLOSING_SOON_DAYS = 3;
export const STALE_OFFER_DAYS = 5;

export interface RuleContext {
  posting: JobPosting | null;
  drafts: Draft[];
}

export interface PendingNudge {
  ruleId: string;
  applicationId: string | null;
  jobId: string | null;
  title: string;
  body: string;
  action: string | null;
  dueAt: string;
}

export interface Rule {
  id: string;
  /** One line, shown on the Nudges screen so the rule is not a black box. */
  describe: string;
  evaluate(application: Application, context: RuleContext, now: Date): PendingNudge | null;
}

function roleLabel(application: Application): string {
  const role = application.role?.trim();
  const company = application.company?.trim();
  if (role && company && company.toLowerCase() !== 'unknown') return `${role} at ${company}`;
  return role || company || 'this application';
}

export const RULES: Rule[] = [
  {
    id: 'follow_up_due',
    describe: `Applied ${FOLLOW_UP_AFTER_DAYS}+ days ago with no contact since - draft a follow-up.`,
    evaluate(application, context, now) {
      if (application.status !== 'Applied') return null;

      const reference = application.lastContactAt ?? application.appliedAt;
      const idle = daysSince(reference, now);
      if (idle === null || idle < FOLLOW_UP_AFTER_DAYS) return null;

      const alreadySent = context.drafts.some((d) => d.type === 'follow_up_email' && d.status === 'sent');
      if (alreadySent && application.lastContactAt) return null;

      return {
        ruleId: 'follow_up_due',
        applicationId: application.id,
        jobId: application.jobId,
        title: `Follow up on ${roleLabel(application)}`,
        body: `${idle} days since ${application.lastContactAt ? 'your last contact' : 'you applied'} and no reply. A short, specific follow-up is the highest-yield thing you can send today.`,
        action: 'generate_follow_up',
        dueAt: now.toISOString(),
      };
    },
  },

  {
    id: 'unsent_draft',
    describe: 'A draft has been sitting unsent - send it or bin it.',
    evaluate(application, context, now) {
      if (application.status === 'Reject') return null;

      const unsent = context.drafts.filter((d) => d.status === 'draft');
      if (unsent.length === 0) return null;

      /*
       * How old is an unsent draft?
       *
       * For one this app generated, `updatedAt` is the answer. For one that
       * arrived through ingest it is not - it records when the row was
       * imported, which for a historical dataset is "seconds ago". Keying off
       * it would mean this rule could never fire on the evaluation data at all:
       * a letter written months ago and never sent would read as brand new.
       *
       * So an imported draft is dated from the application it belongs to. We do
       * not know when the candidate wrote it, but we do know when they started
       * pursuing the role, and a letter still unsent since then is exactly the
       * thing worth raising.
       */
      const ageAnchor = (draft: Draft): string => (draft.sourceId ? application.appliedAt : draft.updatedAt);

      const oldest = unsent.reduce((a, b) => (Date.parse(ageAnchor(a)) <= Date.parse(ageAnchor(b)) ? a : b));
      const age = daysSince(ageAnchor(oldest), now);
      if (age === null || age < 2) return null;

      return {
        ruleId: 'unsent_draft',
        applicationId: application.id,
        jobId: application.jobId,
        title: `Unsent draft for ${roleLabel(application)}`,
        body: `A ${oldest.type.replace('_', ' ')} has been sitting in drafts for ${age} days. An unsent letter has exactly the same effect as no letter.`,
        action: 'open_draft',
        dueAt: now.toISOString(),
      };
    },
  },

  {
    id: 'interview_silence',
    describe: `No movement for ${INTERVIEW_SILENCE_DAYS}+ days while at Interview - check in.`,
    evaluate(application, _context, now) {
      if (application.status !== 'Interview') return null;

      const lastMove = application.transitions.at(-1)?.at ?? application.updatedAt;
      const idle = daysSince(application.lastContactAt ?? lastMove, now);
      if (idle === null || idle < INTERVIEW_SILENCE_DAYS) return null;

      return {
        ruleId: 'interview_silence',
        applicationId: application.id,
        jobId: application.jobId,
        title: `${roleLabel(application)} has gone quiet`,
        body: `${idle} days at the Interview stage with no movement. A brief check-in keeps you in the pipeline without pressuring anyone.`,
        action: 'generate_follow_up',
        dueAt: now.toISOString(),
      };
    },
  },

  {
    id: 'closing_soon',
    describe: `The posting closes within ${CLOSING_SOON_DAYS} days and nothing has been sent.`,
    evaluate(application, context, now) {
      if (!context.posting?.openTo) return null;
      if (application.status !== 'Applied') return null;

      const left = daysUntil(context.posting.openTo, now);
      if (left === null || left < 0 || left > CLOSING_SOON_DAYS) return null;

      const hasSent = context.drafts.some((d) => d.status === 'sent');
      if (hasSent) return null;

      return {
        ruleId: 'closing_soon',
        applicationId: application.id,
        jobId: application.jobId,
        title: `${roleLabel(application)} closes in ${left} day(s)`,
        body: `The posting closes on ${context.posting.openTo} and nothing has gone out yet. After it closes, the follow-up window closes with it.`,
        action: 'generate_cover_letter',
        // Due at the deadline, not now - so the id is stable across every run
        // between today and the close date.
        dueAt: `${context.posting.openTo}T09:00:00.000Z`,
      };
    },
  },

  {
    id: 'offer_pending',
    describe: `An offer has been open ${STALE_OFFER_DAYS}+ days without a decision.`,
    evaluate(application, _context, now) {
      if (application.status !== 'Offer') return null;

      const since = daysSince(application.transitions.at(-1)?.at ?? application.updatedAt, now);
      if (since === null || since < STALE_OFFER_DAYS) return null;

      return {
        ruleId: 'offer_pending',
        applicationId: application.id,
        jobId: application.jobId,
        title: `Offer open ${since} days - ${roleLabel(application)}`,
        body: 'Offers expire. Either respond, or ask for a written extension in writing today.',
        action: null,
        dueAt: now.toISOString(),
      };
    },
  },
];

/**
 * Deterministic nudge id.
 *
 * The date component is the *due day*, not the run time, so two runs on the
 * same day for the same rule collapse onto one document. A rule whose dueAt is
 * a fixed deadline (closing_soon) therefore produces exactly one nudge no
 * matter how many times the scheduler fires before that date.
 *
 * Application and job ids are UUIDs, so an id built on either is already unique
 * across accounts. The fallback is not: an owner-less "global" scope would be
 * one document shared by every user, and the last sweep to run would overwrite
 * the rest. Only that branch needs the owner, so scoping it there keeps every
 * existing nudge id byte-identical.
 */
export function nudgeIdFor(ownerId: string, pending: PendingNudge): string {
  const day = pending.dueAt.slice(0, 10);
  const scope = pending.applicationId ?? pending.jobId ?? `global_${ownerId}`;
  return `${scope}__${pending.ruleId}__${day}`.replace(/[^A-Za-z0-9_-]/g, '_');
}

export interface EvaluationInput {
  applications: Application[];
  draftsByApplication: Map<string, Draft[]>;
  postingsById: Map<string, JobPosting>;
  now?: Date;
}

export function evaluateAll(input: EvaluationInput): PendingNudge[] {
  const now = input.now ?? new Date();
  const out: PendingNudge[] = [];

  for (const application of input.applications) {
    const context: RuleContext = {
      posting: application.jobId ? (input.postingsById.get(application.jobId) ?? null) : null,
      drafts: input.draftsByApplication.get(application.id) ?? [],
    };

    for (const rule of RULES) {
      const pending = rule.evaluate(application, context, now);
      if (pending) out.push(pending);
    }
  }

  return out;
}

export function toNudge(ownerId: string, pending: PendingNudge, now: Date): Nudge {
  const iso = now.toISOString();
  return {
    id: nudgeIdFor(ownerId, pending),
    ownerId,
    applicationId: pending.applicationId,
    jobId: pending.jobId,
    ruleId: pending.ruleId,
    title: pending.title,
    body: pending.body,
    action: pending.action,
    dueAt: pending.dueAt,
    state: 'pending',
    createdAt: iso,
    updatedAt: iso,
  };
}
