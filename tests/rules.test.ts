import { describe, expect, it } from 'vitest';
import {
  CLOSING_SOON_DAYS,
  FOLLOW_UP_AFTER_DAYS,
  INTERVIEW_SILENCE_DAYS,
  evaluateAll,
  nudgeIdFor,
} from '../src/server/nudges/rules.js';
import { applyTransition, canTransition, IllegalTransitionError } from '../src/server/domain/status.js';
import { retrieveExemplars, similarity } from '../src/server/ai/retriever.js';
import type { Application, Draft, JobPosting } from '../src/shared/types.js';

const NOW = new Date('2026-08-23T09:00:00.000Z');

function daysAgo(n: number): string {
  return new Date(NOW.getTime() - n * 86_400_000).toISOString();
}

function application(overrides: Partial<Application> = {}): Application {
  return {
    id: 'app_1',
    ownerId: 'user_1',
    jobId: 'job_1',
    company: 'Acme',
    role: 'Senior Backend Engineer',
    appliedAt: daysAgo(1),
    status: 'Applied',
    transitions: [{ from: null, to: 'Applied', at: daysAgo(1), by: 'user' }],
    lastContactAt: null,
    notes: null,
    createdAt: daysAgo(1),
    updatedAt: daysAgo(1),
    ...overrides,
  };
}

function posting(overrides: Partial<JobPosting> = {}): JobPosting {
  return {
    id: 'job_1',
    ownerId: 'user_1',
    sourceId: '1',
    openFrom: '2026-06-01',
    openTo: '2026-09-30',
    type: 'full-time',
    description: 'Senior Backend Engineer - Python, Bengaluru',
    contentHash: 'h',
    createdAt: daysAgo(30),
    updatedAt: daysAgo(30),
    ...overrides,
  };
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: 'draft_1',
    ownerId: 'user_1',
    sourceId: '1',
    jobId: 'job_1',
    applicationId: 'app_1',
    type: 'cover_letter',
    contents: 'Dear Hiring Manager...',
    status: 'draft',
    contentHash: 'h',
    createdAt: daysAgo(1),
    updatedAt: daysAgo(1),
    ...overrides,
  };
}

function evaluate(apps: Application[], drafts: Draft[] = [], postings: JobPosting[] = [posting()]) {
  const byApp = new Map<string, Draft[]>();
  for (const d of drafts) {
    const key = d.applicationId ?? '';
    byApp.set(key, [...(byApp.get(key) ?? []), d]);
  }
  return evaluateAll({
    applications: apps,
    draftsByApplication: byApp,
    postingsById: new Map(postings.map((p) => [p.id, p])),
    now: NOW,
  });
}

describe('nudge rules', () => {
  it('stays quiet on a fresh application', () => {
    expect(evaluate([application()])).toEqual([]);
  });

  it('fires a follow-up once the silence threshold passes', () => {
    const stale = application({ appliedAt: daysAgo(FOLLOW_UP_AFTER_DAYS + 1) });
    const nudges = evaluate([stale]);
    expect(nudges.map((n) => n.ruleId)).toContain('follow_up_due');
  });

  it('does not fire a follow-up one day early', () => {
    const almost = application({ appliedAt: daysAgo(FOLLOW_UP_AFTER_DAYS - 1) });
    expect(evaluate([almost]).map((n) => n.ruleId)).not.toContain('follow_up_due');
  });

  it('counts from the last contact, not the application date', () => {
    const contacted = application({ appliedAt: daysAgo(30), lastContactAt: daysAgo(1) });
    expect(evaluate([contacted]).map((n) => n.ruleId)).not.toContain('follow_up_due');
  });

  it('flags a draft left unsent', () => {
    // sourceId null: generated here four days ago, so updatedAt is its real age.
    const nudges = evaluate([application()], [draft({ sourceId: null, updatedAt: daysAgo(4) })]);
    expect(nudges.map((n) => n.ruleId)).toContain('unsent_draft');
  });

  it('says nothing about a sent draft', () => {
    const nudges = evaluate([application()], [draft({ status: 'sent', updatedAt: daysAgo(4) })]);
    expect(nudges.map((n) => n.ruleId)).not.toContain('unsent_draft');
  });

  it('dates an imported draft from the application, not from when it was imported', () => {
    // sourceId set means this row came from a dataset, so updatedAt is the
    // import time - seconds ago. The application is 40 days old, and that is
    // the age that matters.
    const old = application({ appliedAt: daysAgo(40) });
    const justImported = draft({ sourceId: '7', status: 'draft', updatedAt: NOW.toISOString() });

    expect(evaluate([old], [justImported]).map((n) => n.ruleId)).toContain('unsent_draft');
  });

  it('still dates a generated draft from when it was generated', () => {
    // sourceId null means this app wrote it. A letter generated moments ago is
    // not "sitting unsent", however old the application is.
    const old = application({ appliedAt: daysAgo(40) });
    const justGenerated = draft({ sourceId: null, status: 'draft', updatedAt: NOW.toISOString() });

    expect(evaluate([old], [justGenerated]).map((n) => n.ruleId)).not.toContain('unsent_draft');
  });

  it('flags a stalled interview', () => {
    const stalled = application({
      status: 'Interview',
      transitions: [
        { from: null, to: 'Applied', at: daysAgo(40), by: 'user' },
        { from: 'Applied', to: 'Interview', at: daysAgo(INTERVIEW_SILENCE_DAYS + 2), by: 'user' },
      ],
    });
    expect(evaluate([stalled]).map((n) => n.ruleId)).toContain('interview_silence');
  });

  it('warns when a posting is about to close with nothing sent', () => {
    const closing = posting({ openTo: new Date(NOW.getTime() + (CLOSING_SOON_DAYS - 1) * 86_400_000).toISOString().slice(0, 10) });
    const nudges = evaluate([application()], [], [closing]);
    expect(nudges.map((n) => n.ruleId)).toContain('closing_soon');
  });

  it('stays quiet about a closing posting once something has been sent', () => {
    const closing = posting({ openTo: new Date(NOW.getTime() + 86_400_000).toISOString().slice(0, 10) });
    const nudges = evaluate([application()], [draft({ status: 'sent' })], [closing]);
    expect(nudges.map((n) => n.ruleId)).not.toContain('closing_soon');
  });

  it('never nudges a rejected application', () => {
    const rejected = application({ status: 'Reject', appliedAt: daysAgo(60) });
    expect(evaluate([rejected], [draft({ updatedAt: daysAgo(30) })])).toEqual([]);
  });
});

describe('nudge idempotency', () => {
  it('produces the same id for the same rule on the same day', () => {
    const stale = application({ appliedAt: daysAgo(FOLLOW_UP_AFTER_DAYS + 1) });
    const first = evaluate([stale]).find((n) => n.ruleId === 'follow_up_due')!;
    const second = evaluate([stale]).find((n) => n.ruleId === 'follow_up_due')!;
    expect(nudgeIdFor('user_1', first)).toBe(nudgeIdFor('user_1', second));
  });

  it('pins a deadline nudge to the deadline, so repeated runs collapse', () => {
    const closesOn = new Date(NOW.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
    const closing = posting({ openTo: closesOn });

    const today = evaluate([application()], [], [closing]).find((n) => n.ruleId === 'closing_soon')!;

    const tomorrow = evaluateAll({
      applications: [application()],
      draftsByApplication: new Map(),
      postingsById: new Map([[closing.id, closing]]),
      now: new Date(NOW.getTime() + 86_400_000),
    }).find((n) => n.ruleId === 'closing_soon')!;

    // Different run days, same due date - one nudge, not two.
    expect(nudgeIdFor('user_1', today)).toBe(nudgeIdFor('user_1', tomorrow));
  });

  it('yields an id safe to use as a Firestore document id', () => {
    const stale = application({ appliedAt: daysAgo(FOLLOW_UP_AFTER_DAYS + 1) });
    const pending = evaluate([stale])[0];
    expect(nudgeIdFor('user_1', pending)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('status machine', () => {
  it('allows the ordinary progression', () => {
    expect(canTransition('Applied', 'Interview').allowed).toBe(true);
    expect(canTransition('Interview', 'Offer').allowed).toBe(true);
    expect(canTransition('Applied', 'Reject').allowed).toBe(true);
  });

  it('treats Reject as terminal', () => {
    expect(canTransition('Reject', 'Interview').allowed).toBe(false);
    expect(canTransition('Reject', 'Applied').reason).toMatch(/terminal/);
  });

  it('refuses to walk an offer backwards to interview', () => {
    expect(canTransition('Offer', 'Interview').allowed).toBe(false);
  });

  it('permits a second interview round and records it', () => {
    const first = applyTransition(application({ status: 'Interview' }), 'Interview', { at: NOW.toISOString() });
    expect(first.application.status).toBe('Interview');
    expect(first.application.transitions.at(-1)).toMatchObject({ from: 'Interview', to: 'Interview' });
  });

  it('appends to history rather than replacing it', () => {
    const app = application();
    const moved = applyTransition(app, 'Interview', { at: NOW.toISOString(), note: 'phone screen' });
    expect(moved.application.transitions).toHaveLength(2);
    expect(moved.application.transitions[0].to).toBe('Applied');
    expect(moved.application.transitions[1]).toMatchObject({ from: 'Applied', to: 'Interview', note: 'phone screen' });
  });

  it('throws with an explanation on an illegal move', () => {
    expect(() => applyTransition(application({ status: 'Reject' }), 'Offer')).toThrow(IllegalTransitionError);
  });
});

describe('exemplar retrieval', () => {
  const jobs = [
    posting({ id: 'job_win', description: 'Senior Backend Engineer - Python, Pune' }),
    posting({ id: 'job_loss', description: 'Frontend Designer - Figma, Remote' }),
  ];

  const apps = [
    application({ id: 'app_win', jobId: 'job_win', status: 'Offer' }),
    application({ id: 'app_loss', jobId: 'job_loss', status: 'Reject' }),
  ];

  const drafts = [
    draft({ id: 'd_win', jobId: 'job_win', applicationId: 'app_win', contents: 'the winning letter', status: 'sent' }),
    draft({ id: 'd_loss', jobId: 'job_loss', applicationId: 'app_loss', contents: 'the losing letter' }),
  ];

  it('ranks the letter that won an offer above the one that was rejected', () => {
    const target = posting({ id: 'job_target', description: 'Senior Backend Engineer - Python, Bengaluru' });
    const found = retrieveExemplars({ target, wanted: 'cover_letter', drafts, applications: apps, jobs, now: NOW });

    expect(found[0].draftId).toBe('d_win');
    expect(found[0].reason).toMatch(/reached Offer/);
  });

  it('never feeds a posting its own draft back to itself', () => {
    const target = jobs[0];
    const found = retrieveExemplars({ target, wanted: 'cover_letter', drafts, applications: apps, jobs, now: NOW });
    expect(found.map((f) => f.draftId)).not.toContain('d_win');
  });

  it('keeps a rejected letter as a labelled counter-example rather than dropping it', () => {
    // generate.ts prompts differently on a Reject outcome - "do not reproduce
    // its structure" - so the retriever must pass rejections through with the
    // outcome attached, not silently withhold the only history there is.
    const target = posting({ id: 'job_target', description: 'Data Platform Engineer' });
    const found = retrieveExemplars({
      target,
      wanted: 'cover_letter',
      drafts: [drafts[1]],
      applications: [apps[1]],
      jobs,
      now: NOW,
    });

    expect(found).toHaveLength(1);
    expect(found[0].outcome).toBe('Reject');
    expect(found[0].reason).toMatch(/down-weighted/);
  });

  it('prunes a rejected letter that has nothing else recommending it', () => {
    // Wrong type, no wording overlap, stale, and rejected: including it would
    // spend tokens to teach the model nothing.
    const target = posting({ id: 'job_target', description: 'Data Platform Engineer' });
    const worthless = draft({
      id: 'd_worthless',
      jobId: 'job_loss',
      applicationId: 'app_loss',
      type: 'follow_up_email',
      updatedAt: daysAgo(400),
    });

    const found = retrieveExemplars({
      target,
      wanted: 'cover_letter',
      drafts: [worthless],
      applications: [apps[1]],
      jobs: [posting({ id: 'job_loss', type: 'contract', description: 'Frontend Designer - Figma, Remote' })],
      now: NOW,
    });

    expect(found).toEqual([]);
  });

  it('scores wording overlap sensibly', () => {
    expect(similarity('Senior Backend Engineer Python', 'Backend Engineer Python Bengaluru')).toBeGreaterThan(0.4);
    expect(similarity('Senior Backend Engineer Python', 'Graphic Designer Illustrator')).toBe(0);
  });
});
