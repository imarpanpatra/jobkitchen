/**
 * The three Gemini-backed operations: analyse a posting, write a cover letter,
 * write a follow-up email.
 *
 * Prompts live here as data rather than being assembled inline at the call
 * site, so the exact instruction that produced a stored draft is one file to
 * read — and the token budget of each is visible in one place.
 */

import type {
  Application,
  Draft,
  DraftType,
  JobAnalysis,
  JobPosting,
  UserProfile,
} from '../../shared/types.js';
import { daysSince, daysUntil } from '../domain/status.js';
import { retrieveExemplars, type RetrievedExemplar } from './retriever.js';
import { generate, generateJson, type UsageCost } from './vertex.js';

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    role: { type: 'string' },
    company: { type: 'string', nullable: true },
    location: { type: 'string', nullable: true },
    seniority: { type: 'string', enum: ['intern', 'junior', 'mid', 'senior', 'staff', 'principal', 'lead', 'unknown'] },
    skills: { type: 'array', items: { type: 'string' } },
    domain: { type: 'string', nullable: true },
    summary: { type: 'string' },
  },
  required: ['role', 'seniority', 'skills', 'summary'],
} as const;

const ANALYSIS_SYSTEM = [
  'You extract structured fields from a terse job posting line.',
  'The input is often a single line such as "Senior Backend Engineer - Python, Bengaluru".',
  'Report only what the text supports. If the company is not named, return null for company —',
  'do not infer an employer from the role or the city. Same for location.',
  'skills must be concrete technologies or disciplines named or strongly implied by the text.',
  'summary is one sentence, under 25 words.',
].join(' ');

export interface AnalysisResult {
  analysis: JobAnalysis;
  usage: UsageCost;
}

export async function analyseJobPosting(posting: JobPosting): Promise<AnalysisResult> {
  const prompt = [
    'Job posting record:',
    `- id: ${posting.sourceId}`,
    `- employment type: ${posting.type}`,
    `- open from: ${posting.openFrom ?? 'unspecified'}`,
    `- closes: ${posting.openTo ?? 'unspecified'}`,
    `- description: ${posting.description}`,
    '',
    'Extract the structured fields.',
  ].join('\n');

  const { value, usage } = await generateJson<Omit<JobAnalysis, 'model' | 'analyzedAt'>>({
    prompt,
    system: ANALYSIS_SYSTEM,
    responseSchema: ANALYSIS_SCHEMA as unknown as Record<string, unknown>,
    temperature: 0.1,
    maxOutputTokens: 512,
  });

  return {
    analysis: {
      role: value.role,
      company: value.company ?? null,
      location: value.location ?? null,
      seniority: value.seniority ?? 'unknown',
      skills: Array.isArray(value.skills) ? value.skills.slice(0, 12) : [],
      domain: value.domain ?? null,
      summary: value.summary,
      model: usage.model,
      analyzedAt: new Date().toISOString(),
    },
    usage,
  };
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export interface DraftGenerationInput {
  type: DraftType;
  posting: JobPosting | null;
  application: Application | null;
  profile: UserProfile;
  corpus: { drafts: Draft[]; applications: Application[]; jobs: JobPosting[] };
  now?: Date;
}

export interface DraftGenerationResult {
  contents: string;
  exemplars: RetrievedExemplar[];
  usage: UsageCost;
}

function profileBlock(profile: UserProfile): string {
  return [
    'Candidate:',
    `- name: ${profile.fullName || 'the candidate'}`,
    `- headline: ${profile.headline || 'not provided'}`,
    `- years of experience: ${profile.yearsExperience ?? 'not provided'}`,
    `- skills: ${profile.skills.length > 0 ? profile.skills.join(', ') : 'not provided'}`,
    `- background: ${profile.background || 'not provided'}`,
  ].join('\n');
}

function postingBlock(posting: JobPosting | null): string {
  if (!posting) return 'Target role: not linked to a stored posting.';
  const analysis = posting.analysis;
  return [
    'Target posting:',
    `- description: ${posting.description}`,
    `- employment type: ${posting.type}`,
    analysis ? `- role: ${analysis.role}` : null,
    analysis?.company ? `- company: ${analysis.company}` : null,
    analysis?.location ? `- location: ${analysis.location}` : null,
    analysis && analysis.skills.length > 0 ? `- required skills: ${analysis.skills.join(', ')}` : null,
    posting.openTo ? `- closes: ${posting.openTo}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Exemplars are labelled with their outcome in the prompt itself. The model is
 * told to imitate the voice of the successful ones and to treat the rejected
 * one as a counter-example — which is only possible because the retriever
 * carries the outcome through instead of flattening everything into "context".
 */
function exemplarBlock(exemplars: RetrievedExemplar[]): string {
  if (exemplars.length === 0) {
    return 'No prior drafts are on file for this candidate. Write from the profile alone and keep the voice plain.';
  }

  const parts = exemplars.map((exemplar, index) => {
    const outcome = exemplar.outcome ?? 'no recorded outcome';
    const guidance =
      exemplar.outcome === 'Offer' || exemplar.outcome === 'Interview'
        ? 'This one worked — match its voice, structure and level of specificity.'
        : exemplar.outcome === 'Reject'
          ? 'This one did not work — do not reproduce its structure or its generic phrasing.'
          : 'Outcome unknown — use it only for voice, not for structure.';

    return [
      `--- prior draft ${index + 1} (outcome: ${outcome}) ---`,
      guidance,
      exemplar.draft.contents.slice(0, 1200),
    ].join('\n');
  });

  return ['The candidate has written before. Their own past drafts:', ...parts].join('\n\n');
}

const COVER_LETTER_SYSTEM = [
  'You write cover letters in the candidate\'s own voice, not in the voice of a template.',
  'Rules: no "I am writing to express my interest". No adjectives the candidate has not earned.',
  'Cite concrete overlap between their background and the posting; if the overlap is thin, say',
  'what they would bring instead rather than inventing experience they do not have.',
  'Never invent an employer name, a metric, or a project. 200-300 words. Plain text, no markdown.',
].join(' ');

const FOLLOW_UP_SYSTEM = [
  'You write short follow-up emails after a job application. Six sentences at most.',
  'Open with the specific role and when they applied. Add one line of new value — a relevant',
  'shipped thing, a question about the team — then a single clear ask. No guilt, no chasing,',
  'no "just circling back". Include a subject line as the first line, prefixed "Subject: ".',
  'Never invent an interviewer\'s name or a conversation that did not happen. Plain text.',
].join(' ');

export async function generateDraft(input: DraftGenerationInput): Promise<DraftGenerationResult> {
  const now = input.now ?? new Date();

  const exemplars = retrieveExemplars({
    target: input.posting,
    wanted: input.type,
    drafts: input.corpus.drafts,
    applications: input.corpus.applications,
    jobs: input.corpus.jobs,
    now,
  });

  const timing: string[] = [];
  if (input.application) {
    const since = daysSince(input.application.appliedAt, now);
    if (since !== null) timing.push(`- applied ${since} day(s) ago on ${input.application.appliedAt.slice(0, 10)}`);
    timing.push(`- current stage: ${input.application.status}`);
    const lastContact = daysSince(input.application.lastContactAt, now);
    if (lastContact !== null) timing.push(`- last contact ${lastContact} day(s) ago`);
    else timing.push('- no contact recorded since applying');
  }
  if (input.posting?.openTo) {
    const until = daysUntil(input.posting.openTo, now);
    if (until !== null && until >= 0) timing.push(`- the posting closes in ${until} day(s)`);
    else if (until !== null) timing.push(`- the posting closed ${Math.abs(until)} day(s) ago`);
  }

  const prompt = [
    profileBlock(input.profile),
    '',
    postingBlock(input.posting),
    ...(timing.length > 0 ? ['', 'Timing:', ...timing] : []),
    '',
    exemplarBlock(exemplars),
    '',
    input.type === 'cover_letter'
      ? 'Write the cover letter now. Output only the letter.'
      : 'Write the follow-up email now. Output only the subject line and the email body.',
  ].join('\n');

  const { value, usage } = await generate({
    prompt,
    system: input.type === 'cover_letter' ? COVER_LETTER_SYSTEM : FOLLOW_UP_SYSTEM,
    temperature: 0.7,
    maxOutputTokens: input.type === 'cover_letter' ? 900 : 500,
  });

  return { contents: value.trim(), exemplars, usage };
}
