/**
 * Match scoring and skill-gap detection.
 *
 * The approach note promised a match score and a skill-gap list. Both inputs
 * already exist as structured data - `JobAnalysis.skills` is what Gemini pulled
 * out of the posting, `UserProfile.skills` is what the user says they have - so
 * this is a comparison, not another model call. Doing it in code rather than
 * asking Gemini "how good a fit is this?" means the number is reproducible,
 * costs nothing, and can be explained to the user token by token.
 *
 * The hard part is not the arithmetic, it is that skill names are written
 * differently everywhere: "Node.js", "NodeJS", "node js" and "Node" are one
 * skill, and a posting asking for "AWS Lambda" is satisfied by someone who
 * listed "AWS". So the comparison normalises, then resolves aliases, then falls
 * back to whole-token containment.
 *
 * Containment is deliberately token-wise rather than substring-wise. Plain
 * `includes()` would match "Java" inside "JavaScript" and hand the user a
 * confident, wrong result - the same class of silent-corruption bug the ingest
 * parser exists to avoid.
 *
 * A score with nothing behind it is worse than no score, so when the posting
 * has not been analysed - or its analysis named no skills - this returns a null
 * score carrying the reason, exactly like `canTransition` returns a refusal
 * with a reason rather than a bare false.
 */

import type { JobAnalysis, SkillMatch, UserProfile } from '../../shared/types.js';

/**
 * Written form -> canonical form. Both sides of the comparison are pushed
 * through this, so only the canonical spelling needs to appear once.
 *
 * Kept deliberately small and hand-checked. A large scraped synonym list would
 * introduce false equivalences that are invisible until they mis-score someone.
 */
const ALIASES: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  node: 'nodejs',
  'node js': 'nodejs',
  'react js': 'react',
  'next js': 'nextjs',
  'nextjs': 'nextjs',
  'express js': 'express',
  postgres: 'postgresql',
  psql: 'postgresql',
  mongo: 'mongodb',
  k8s: 'kubernetes',
  gcp: 'google cloud',
  'google cloud platform': 'google cloud',
  // Contract to the short form, never expand it: "AWS Lambda" normalises to
  // "aws lambda", which contains the token "aws" but not "amazon web services".
  // Expanding here would break containment for every "AWS <service>" skill.
  'amazon web services': 'aws',
  golang: 'go',
  'c sharp': 'csharp',
  'rest api': 'rest',
  'restful api': 'rest',
  'ci cd': 'cicd',
};

/**
 * Lowercase, strip punctuation to spaces, collapse whitespace.
 *
 * "Node.js" -> "node js", "CI/CD" -> "ci cd", "C#" -> "c". Punctuation becomes
 * a separator rather than being deleted, so "React.js" cannot silently fuse
 * into a single token that matches nothing.
 */
export function normaliseSkill(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9+#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalise, then resolve through the alias table. */
export function canonicalSkill(raw: string): string {
  const normalised = normaliseSkill(raw);
  return ALIASES[normalised] ?? normalised;
}

/**
 * Whole-token containment: is every token of `needle` present, in order and on
 * token boundaries, inside `haystack`?
 *
 * Padding both sides with spaces is what makes " java " fail against
 * " javascript " while " aws " still succeeds against " aws lambda ".
 */
function containsTokens(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

/** Does anything the user listed satisfy this one required skill? */
function isCovered(required: string, held: string[]): boolean {
  return held.some((candidate) => {
    if (candidate === required) return true;
    // "AWS" held covers "AWS Lambda" required, and the reverse: someone who
    // listed "AWS Lambda" can do "AWS".
    return containsTokens(required, candidate) || containsTokens(candidate, required);
  });
}

/**
 * Compare one posting's analysed skill list against a profile.
 *
 * Returns the original (un-normalised) spelling of each required skill, so the
 * UI shows the user what the posting actually said rather than the internal
 * canonical form.
 */
export function scoreMatch(analysis: JobAnalysis | undefined | null, profile: UserProfile | null): SkillMatch {
  // De-duplicate by canonical form, keeping the posting's first spelling.
  // A model that returns both "Python" and "python" would otherwise inflate the
  // denominator and report "2 of 2 skills" for what is one requirement.
  const required: string[] = [];
  const seenRequired = new Set<string>();
  for (const raw of analysis?.skills ?? []) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = canonicalSkill(trimmed);
    if (seenRequired.has(key)) continue;
    seenRequired.add(key);
    required.push(trimmed);
  }

  if (!analysis) {
    return { score: null, matched: [], missing: [], requiredCount: 0, reason: 'posting not analysed yet' };
  }
  if (required.length === 0) {
    return { score: null, matched: [], missing: [], requiredCount: 0, reason: 'the analysis named no specific skills' };
  }

  const held = (profile?.skills ?? []).map(canonicalSkill).filter((s) => s.length > 0);
  if (held.length === 0) {
    return {
      score: 0,
      matched: [],
      missing: required,
      requiredCount: required.length,
      reason: 'your profile lists no skills yet - add them to get a real score',
    };
  }

  const matched: string[] = [];
  const missing: string[] = [];

  for (const skill of required) {
    if (isCovered(canonicalSkill(skill), held)) matched.push(skill);
    else missing.push(skill);
  }

  return {
    score: Math.round((matched.length / required.length) * 100),
    matched,
    missing,
    requiredCount: required.length,
    reason: null,
  };
}

/**
 * The skills most often missing across a set of postings.
 *
 * This is what turns a per-posting gap list into something actionable: one
 * posting wanting Kubernetes is noise, nine of them wanting it is the next
 * thing worth learning. Ordered by frequency, then alphabetically so the
 * output is stable across runs rather than dependent on object iteration order.
 */
export function aggregateGaps(matches: SkillMatch[], limit = 8): Array<{ skill: string; count: number }> {
  const counts = new Map<string, { skill: string; count: number }>();

  for (const match of matches) {
    for (const skill of match.missing) {
      const key = canonicalSkill(skill);
      const existing = counts.get(key);
      if (existing) existing.count += 1;
      else counts.set(key, { skill, count: 1 });
    }
  }

  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.skill.localeCompare(b.skill))
    .slice(0, limit);
}
