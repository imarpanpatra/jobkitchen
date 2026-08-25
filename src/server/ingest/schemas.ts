/**
 * Column schemas for the two evaluation datasets, plus the coercions that turn
 * a row of strings into a validated record.
 *
 * Every coercion here exists because the same value can legitimately arrive in
 * several shapes ("full-time", "Full Time", "FULLTIME") and rejecting a row
 * over casing would be a parser bug dressed up as data validation. Anything
 * genuinely unreadable becomes `unknown` and is reported, never guessed at.
 */

import type { ColumnSpec } from './tokenize.js';
import type { DatasetKind, DraftStatus, DraftType, EmploymentType } from '../../shared/types.js';

export const JOB_POSTING_COLUMNS: ColumnSpec[] = [
  { name: 'id' },
  { name: 'from' },
  { name: 'to' },
  { name: 'type' },
  { name: 'description', greedy: true },
];

export const DRAFT_COLUMNS: ColumnSpec[] = [
  { name: 'id' },
  { name: 'jobId' },
  { name: 'type' },
  { name: 'contents', greedy: true },
  { name: 'status' },
];

/**
 * The drafts schema puts `<status>` *after* the greedy `<contents>` column.
 * When contents is quoted the tokenizer handles it; when it is not, the greedy
 * rule would swallow the trailing status too. So drafts get a post-pass that
 * pulls a recognised status token back out of the merged tail.
 */
export const DRAFT_TRAILING_COLUMN = 'status';

export interface ParsedJobPostingRow {
  sourceId: string;
  openFrom: string | null;
  openTo: string | null;
  type: EmploymentType;
  description: string;
}

export interface ParsedDraftRow {
  sourceId: string;
  jobSourceId: string | null;
  type: DraftType;
  contents: string;
  status: DraftStatus;
}

export interface FieldIssue {
  reason: string;
  detail: string;
}

export interface CoerceResult<T> {
  value: T | null;
  issue: FieldIssue | null;
  repairs: string[];
}

const EMPLOYMENT_ALIASES: Record<string, EmploymentType> = {
  fulltime: 'full-time',
  full: 'full-time',
  permanent: 'full-time',
  fte: 'full-time',
  parttime: 'part-time',
  contract: 'contract',
  contractor: 'contract',
  contractual: 'contract',
  freelance: 'contract',
  c2h: 'contract',
  internship: 'internship',
  intern: 'internship',
  temporary: 'temporary',
  temp: 'temporary',
};

export function normaliseEmploymentType(raw: string): { value: EmploymentType; repair: string | null } {
  const key = raw.trim().toLowerCase().replace(/[\s_-]/g, '');
  if (key === '') return { value: 'unknown', repair: 'empty <type> recorded as "unknown"' };
  const mapped = EMPLOYMENT_ALIASES[key];
  if (mapped) {
    const canonical = raw.trim().toLowerCase();
    return { value: mapped, repair: canonical === mapped ? null : `<type> "${raw.trim()}" normalised to "${mapped}"` };
  }
  return { value: 'unknown', repair: `unrecognised <type> "${raw.trim()}" recorded as "unknown"` };
}

const DRAFT_TYPE_ALIASES: Record<string, DraftType> = {
  coverletter: 'cover_letter',
  cover: 'cover_letter',
  letter: 'cover_letter',
  followupemail: 'follow_up_email',
  followup: 'follow_up_email',
  follow: 'follow_up_email',
  email: 'follow_up_email',
  followupmail: 'follow_up_email',
};

export function normaliseDraftType(raw: string): CoerceResult<DraftType> {
  const key = raw.trim().toLowerCase().replace(/[\s_-]/g, '');
  if (key === '') {
    return { value: null, issue: { reason: 'missing_draft_type', detail: '<type> is empty; expected cover_letter or follow_up_email' }, repairs: [] };
  }
  const mapped = DRAFT_TYPE_ALIASES[key];
  if (!mapped) {
    return {
      value: null,
      issue: { reason: 'unknown_draft_type', detail: `<type> "${raw.trim()}" is neither cover_letter nor follow_up_email` },
      repairs: [],
    };
  }
  const repairs = raw.trim().toLowerCase() === mapped ? [] : [`<type> "${raw.trim()}" normalised to "${mapped}"`];
  return { value: mapped, issue: null, repairs };
}

const DRAFT_STATUS_ALIASES: Record<string, DraftStatus> = {
  draft: 'draft',
  drafted: 'draft',
  pending: 'draft',
  unsent: 'draft',
  sent: 'sent',
  delivered: 'sent',
  submitted: 'sent',
};

export function normaliseDraftStatus(raw: string): CoerceResult<DraftStatus> {
  const key = raw.trim().toLowerCase().replace(/[\s_-]/g, '');
  if (key === '') {
    // A missing status is recoverable: an unsent letter is the safe reading,
    // and saying so beats discarding a row that carries real content.
    return { value: 'draft', issue: null, repairs: ['empty <status> defaulted to "draft"'] };
  }
  const mapped = DRAFT_STATUS_ALIASES[key];
  if (!mapped) {
    return { value: 'draft', issue: null, repairs: [`unrecognised <status> "${raw.trim()}" defaulted to "draft"`] };
  }
  const repairs = raw.trim().toLowerCase() === mapped ? [] : [`<status> "${raw.trim()}" normalised to "${mapped}"`];
  return { value: mapped, issue: null, repairs };
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SLASH_DATE = /^(\d{1,2})[/](\d{1,2})[/](\d{4})$/;

/**
 * Parse a date into ISO yyyy-mm-dd.
 *
 * Deliberately narrow: `new Date(string)` accepts almost anything and invents a
 * timezone while doing it, which silently shifts a posting's closing date by a
 * day and quietly changes when a deadline nudge fires.
 */
export function normaliseDate(raw: string): CoerceResult<string> {
  const value = raw.trim();
  if (value === '') return { value: null, issue: null, repairs: [] };

  const iso = ISO_DATE.exec(value);
  if (iso) {
    const [, y, m, d] = iso;
    if (!isRealDate(+y, +m, +d)) {
      return { value: null, issue: { reason: 'invalid_date', detail: `"${value}" is not a real calendar date` }, repairs: [] };
    }
    return { value: `${y}-${m}-${d}`, issue: null, repairs: [] };
  }

  const slash = SLASH_DATE.exec(value);
  if (slash) {
    // Ambiguous by nature. Read it as dd/mm/yyyy — the datasets are Indian —
    // and say so on the row, rather than picking a hemisphere in silence.
    const [, a, b, y] = slash;
    const day = +a;
    const month = +b;
    if (isRealDate(+y, month, day)) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return {
        value: `${y}-${pad(month)}-${pad(day)}`,
        issue: null,
        repairs: [`"${value}" read as dd/mm/yyyy`],
      };
    }
    return { value: null, issue: { reason: 'invalid_date', detail: `"${value}" is not a real calendar date` }, repairs: [] };
  }

  return { value: null, issue: { reason: 'unparseable_date', detail: `"${value}" is not a recognised date format (expected yyyy-mm-dd)` }, repairs: [] };
}

function isRealDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Source ids arrive as "1" or "job-1"; both are fine, empty is not. */
export function normaliseSourceId(raw: string): CoerceResult<string> {
  const value = raw.trim().replace(/^["']|["']$/g, '');
  if (value === '') {
    return { value: null, issue: { reason: 'missing_id', detail: '<id> is empty; the row cannot be addressed or de-duplicated' }, repairs: [] };
  }
  return { value, issue: null, repairs: [] };
}

export function columnsFor(kind: DatasetKind): ColumnSpec[] {
  return kind === 'job_postings' ? JOB_POSTING_COLUMNS : DRAFT_COLUMNS;
}
