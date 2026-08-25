import { describe, expect, it } from 'vitest';
import { aggregateGaps, canonicalSkill, normaliseSkill, scoreMatch } from '../src/server/domain/match.js';
import { buildInsights, MIN_SAMPLE } from '../src/server/domain/insights.js';
import type { Application, Draft, JobAnalysis, JobPosting, UserProfile } from '../src/shared/types.js';

const NOW = new Date('2026-08-25T09:00:00.000Z');

function daysAgo(n: number): string {
  return new Date(NOW.getTime() - n * 86_400_000).toISOString();
}

function analysis(skills: string[], overrides: Partial<JobAnalysis> = {}): JobAnalysis {
  return {
    role: 'Senior Backend Engineer',
    company: 'Acme',
    location: 'Bengaluru',
    seniority: 'senior',
    skills,
    domain: 'fintech',
    summary: 'Backend work.',
    model: 'gemini-2.5-flash',
    analyzedAt: daysAgo(1),
    ...overrides,
  };
}

function profile(skills: string[]): UserProfile {
  return {
    ownerId: 'user_1',
    email: 'a@b.c',
    fullName: 'Arpan Patra',
    headline: 'Full Stack Software Engineer',
    yearsExperience: 4,
    skills,
    background: 'Shipped things.',
    updatedAt: daysAgo(1),
  };
}

function job(overrides: Partial<JobPosting> = {}): JobPosting {
  return {
    id: 'job_1',
    ownerId: 'user_1',
    sourceId: '1',
    openFrom: '2026-06-01',
    openTo: '2026-06-30',
    type: 'full-time',
    description: 'Senior Backend Engineer - Python, Bengaluru',
    contentHash: 'h',
    createdAt: daysAgo(30),
    updatedAt: daysAgo(30),
    ...overrides,
  };
}

function application(overrides: Partial<Application> = {}): Application {
  return {
    id: 'app_1',
    ownerId: 'user_1',
    jobId: 'job_1',
    company: 'Acme',
    role: 'Senior Backend Engineer',
    appliedAt: daysAgo(10),
    status: 'Applied',
    transitions: [{ from: null, to: 'Applied', at: daysAgo(10), by: 'user' }],
    lastContactAt: null,
    notes: null,
    createdAt: daysAgo(10),
    updatedAt: daysAgo(10),
    ...overrides,
  };
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: 'draft_1',
    ownerId: 'user_1',
    sourceId: null,
    jobId: 'job_1',
    applicationId: 'app_1',
    type: 'cover_letter',
    contents: 'Dear team,',
    status: 'draft',
    contentHash: 'h',
    createdAt: daysAgo(5),
    updatedAt: daysAgo(5),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

describe('skill normalisation', () => {
  it('lowercases and turns punctuation into separators', () => {
    expect(normaliseSkill('Node.js')).toBe('node js');
    expect(normaliseSkill('  CI/CD  ')).toBe('ci cd');
    expect(normaliseSkill('React.JS')).toBe('react js');
  });

  it('resolves written variants to one canonical form', () => {
    expect(canonicalSkill('Node.js')).toBe('nodejs');
    expect(canonicalSkill('NodeJS')).toBe('nodejs');
    expect(canonicalSkill('node')).toBe('nodejs');
    expect(canonicalSkill('Postgres')).toBe('postgresql');
    expect(canonicalSkill('GCP')).toBe('google cloud');
  });

  it('keeps unknown skills as themselves', () => {
    expect(canonicalSkill('Rust')).toBe('rust');
  });
});

// ---------------------------------------------------------------------------
// Match scoring
// ---------------------------------------------------------------------------

describe('scoreMatch', () => {
  it('scores a full match at 100 with nothing missing', () => {
    const result = scoreMatch(analysis(['Python', 'PostgreSQL']), profile(['Python', 'Postgres']));
    expect(result.score).toBe(100);
    expect(result.missing).toEqual([]);
    expect(result.matched).toEqual(['Python', 'PostgreSQL']);
  });

  it('reports the gap in the spelling the posting used', () => {
    const result = scoreMatch(analysis(['Python', 'Kubernetes']), profile(['Python']));
    expect(result.score).toBe(50);
    expect(result.missing).toEqual(['Kubernetes']);
  });

  it('matches across written variants', () => {
    const result = scoreMatch(analysis(['Node.js', 'TypeScript']), profile(['NodeJS', 'TS']));
    expect(result.score).toBe(100);
  });

  it('lets a broader held skill cover a narrower required one', () => {
    // Someone who listed "AWS" can work with "AWS Lambda".
    const result = scoreMatch(analysis(['AWS Lambda']), profile(['AWS']));
    expect(result.matched).toEqual(['AWS Lambda']);
  });

  it('does NOT match Java against JavaScript', () => {
    // The whole point of token-wise containment: substring matching would
    // score this 100 and be confidently wrong.
    const result = scoreMatch(analysis(['JavaScript']), profile(['Java']));
    expect(result.score).toBe(0);
    expect(result.missing).toEqual(['JavaScript']);
  });

  it('returns a null score - not zero - when the posting is unanalysed', () => {
    const result = scoreMatch(undefined, profile(['Python']));
    expect(result.score).toBeNull();
    expect(result.reason).toMatch(/not analysed/);
  });

  it('returns a null score when the analysis named no skills', () => {
    const result = scoreMatch(analysis([]), profile(['Python']));
    expect(result.score).toBeNull();
    expect(result.reason).toMatch(/no specific skills/);
  });

  it('scores zero with a reason when the profile has no skills', () => {
    const result = scoreMatch(analysis(['Python']), profile([]));
    expect(result.score).toBe(0);
    expect(result.reason).toMatch(/profile lists no skills/);
    expect(result.missing).toEqual(['Python']);
  });

  it('treats a missing profile as an empty one rather than throwing', () => {
    expect(scoreMatch(analysis(['Python']), null).score).toBe(0);
  });

  it('rounds rather than emitting a long float', () => {
    const result = scoreMatch(analysis(['a', 'b', 'c']), profile(['a']));
    expect(result.score).toBe(33);
  });

  it('counts a skill the model listed twice only once', () => {
    // Gemini can return "Python" and "python" from the same description.
    // Counting both would report "2 of 2 skills" for one requirement.
    const result = scoreMatch(analysis(['Python', 'python', 'PYTHON']), profile(['Python']));
    expect(result.requiredCount).toBe(1);
    expect(result.matched).toEqual(['Python']);
    expect(result.score).toBe(100);
  });

  it('de-duplicates across written variants, keeping the first spelling', () => {
    const result = scoreMatch(analysis(['Node.js', 'NodeJS']), profile([]));
    expect(result.requiredCount).toBe(1);
    expect(result.missing).toEqual(['Node.js']);
  });

  it('ignores blank skill entries', () => {
    const result = scoreMatch(analysis(['Python', '   ', '']), profile(['Python']));
    expect(result.requiredCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Gap aggregation
// ---------------------------------------------------------------------------

describe('aggregateGaps', () => {
  it('ranks a recurring gap above a one-off', () => {
    const gaps = aggregateGaps([
      scoreMatch(analysis(['Kubernetes', 'Rust']), profile(['Python'])),
      scoreMatch(analysis(['Kubernetes']), profile(['Python'])),
      scoreMatch(analysis(['Kubernetes']), profile(['Python'])),
    ]);
    expect(gaps[0]).toEqual({ skill: 'Kubernetes', count: 3 });
    expect(gaps[1]).toEqual({ skill: 'Rust', count: 1 });
  });

  it('counts written variants of one skill together', () => {
    const gaps = aggregateGaps([
      scoreMatch(analysis(['Node.js']), profile(['Python'])),
      scoreMatch(analysis(['NodeJS']), profile(['Python'])),
    ]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].count).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Insights
// ---------------------------------------------------------------------------

describe('buildInsights', () => {
  it('refuses to claim a pattern below the sample floor', () => {
    const report = buildInsights({
      applications: [application()],
      jobs: [job()],
      drafts: [],
      matches: [],
      now: NOW,
    });

    expect(report.sampleSize).toBe(1);
    expect(report.segments).toEqual([]);
    expect(report.insights[0].kind).toBe('caution');
    expect(report.insights[0].evidence).toContain(`${MIN_SAMPLE} needed`);
  });

  it('still surfaces skill gaps before there is outcome history', () => {
    const report = buildInsights({
      applications: [application()],
      jobs: [job()],
      drafts: [],
      matches: [scoreMatch(analysis(['Kubernetes']), profile(['Python']))],
      now: NOW,
    });

    expect(report.insights.some((i) => i.headline.includes('Kubernetes'))).toBe(true);
  });

  it('counts the funnel from transition history, not just current status', () => {
    const apps = [
      application({ id: 'a1', status: 'Reject', transitions: [{ from: 'Interview', to: 'Reject', at: daysAgo(1), by: 'user' }] }),
      application({ id: 'a2', status: 'Offer' }),
      ...Array.from({ length: 4 }, (_, i) => application({ id: `f${i}` })),
    ];

    const report = buildInsights({ applications: apps, jobs: [job()], drafts: [], matches: [], now: NOW });

    // a1 reached Interview before being rejected - that still happened.
    expect(report.funnel.interview).toBe(1);
    expect(report.funnel.offer).toBe(1);
    expect(report.funnel.reject).toBe(1);
    expect(report.funnel.total).toBe(6);
  });

  it('recommends the segment that outperforms the baseline', () => {
    const contractJob = job({ id: 'job_c', type: 'contract' });
    const fullTimeJob = job({ id: 'job_f', type: 'full-time' });

    const apps = [
      ...Array.from({ length: 3 }, (_, i) => application({ id: `c${i}`, jobId: 'job_c', status: 'Interview' })),
      ...Array.from({ length: 4 }, (_, i) => application({ id: `f${i}`, jobId: 'job_f', status: 'Applied' })),
    ];

    const report = buildInsights({ applications: apps, jobs: [contractJob, fullTimeJob], drafts: [], matches: [], now: NOW });
    const rec = report.insights.find((i) => i.kind === 'recommendation' && i.headline.includes('contract'));

    expect(rec).toBeDefined();
    expect(rec?.evidence).toContain('3/3');
  });

  it('drops segments that are too small to compare', () => {
    const apps = [
      application({ id: 'c0', jobId: 'job_c', status: 'Interview' }),
      ...Array.from({ length: 5 }, (_, i) => application({ id: `f${i}`, jobId: 'job_f' })),
    ];

    const report = buildInsights({
      applications: apps,
      jobs: [job({ id: 'job_c', type: 'contract' }), job({ id: 'job_f', type: 'full-time' })],
      drafts: [],
      matches: [],
      now: NOW,
    });

    expect(report.segments.some((s) => s.label === 'contract')).toBe(false);
  });

  it('flags drafts that were written and never sent', () => {
    const apps = Array.from({ length: 5 }, (_, i) => application({ id: `a${i}` }));
    const report = buildInsights({
      applications: apps,
      jobs: [job()],
      drafts: [draft({ status: 'draft' }), draft({ id: 'd2', status: 'sent' })],
      matches: [],
      now: NOW,
    });

    const unsent = report.insights.find((i) => i.headline.includes('never sent'));
    expect(unsent).toBeDefined();
    expect(unsent?.headline).toContain('1 draft ');
  });

  it('scales confidence with sample size rather than asserting it', () => {
    // Needs two segments: a segment is compared against the overall baseline,
    // so a single segment containing everything can never differ from it.
    const many = [
      ...Array.from({ length: 12 }, (_, i) => application({ id: `c${i}`, jobId: 'job_c', status: 'Interview' })),
      ...Array.from({ length: 8 }, (_, i) => application({ id: `f${i}`, jobId: 'job_f', status: 'Applied' })),
    ];
    const report = buildInsights({
      applications: many,
      jobs: [job({ id: 'job_c', type: 'contract' }), job({ id: 'job_f', type: 'full-time' })],
      drafts: [],
      matches: [],
      now: NOW,
    });

    const rec = report.insights.find((i) => i.kind === 'recommendation');
    expect(rec?.confidence).toBe('high');
  });

  it('is deterministic - same input, same report', () => {
    const apps = Array.from({ length: 6 }, (_, i) => application({ id: `a${i}` }));
    const args = { applications: apps, jobs: [job()], drafts: [], matches: [], now: NOW };
    expect(JSON.stringify(buildInsights(args))).toBe(JSON.stringify(buildInsights(args)));
  });
});
