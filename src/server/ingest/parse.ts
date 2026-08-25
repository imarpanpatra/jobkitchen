/**
 * Turns raw documents into validated records plus a per-row verdict.
 *
 * Nothing in here touches Firestore. Parsing is pure so it can be exercised
 * against the track's literal sample rows in tests/ without a project, a
 * credential, or a network - which is also why `dryRun` on the ingest endpoint
 * is honest rather than approximate.
 */

import {
  DRAFT_COLUMNS,
  JOB_POSTING_COLUMNS,
  normaliseDate,
  normaliseDraftStatus,
  normaliseDraftType,
  normaliseEmploymentType,
  normaliseSourceId,
  type ParsedDraftRow,
  type ParsedJobPostingRow,
} from './schemas.js';
import { tokenize, type TokenizedRow } from './tokenize.js';

export interface ParsedRecord<T> {
  line: number;
  sourceId: string | null;
  record: T | null;
  reason: string | null;
  detail: string | null;
  repairs: string[];
}

export interface ParseOutput<T> {
  format: 'csv' | 'tsv' | 'json' | 'jsonl';
  records: Array<ParsedRecord<T>>;
}

export type DocumentFormat = 'csv' | 'tsv' | 'json' | 'jsonl';

/**
 * Sniff the document format. Order matters: a JSON array can begin with
 * whitespace, and JSONL is only JSONL if *every* non-empty line parses.
 */
export function detectFormat(text: string): DocumentFormat {
  const trimmed = text.trim();
  if (trimmed === '') return 'csv';

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== '');

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Not a single JSON value. It may still be a stream of objects.
      if (lines.length > 1 && lines.every((l) => l.trim().startsWith('{'))) {
        const allParse = lines.every((l) => {
          try {
            JSON.parse(l);
            return true;
          } catch {
            return false;
          }
        });
        if (allParse) return 'jsonl';
      }
      // A document that opens with a JSON delimiter and does not parse is
      // broken JSON, not CSV. Saying so beats tokenizing the wreckage into
      // plausible-looking rows and reporting a misleading field error.
      return 'json';
    }
  }

  // Sniff tabs vs commas on the first line that carries data. Every dataset
  // here opens with '#' prose describing the schema in a sentence full of
  // commas, so sampling lines[0] would read a tab-separated file as CSV. This
  // is the delimiter that actually reaches the tokenizer, since parseJobPostings
  // and parseDrafts pass it explicitly rather than letting it be sniffed again.
  const sample = lines.find((l) => {
    const t = l.trim();
    return !t.startsWith('#') && !t.startsWith('//');
  }) ?? '';

  const tabs = (sample.match(/\t/g) ?? []).length;
  const commas = (sample.match(/,/g) ?? []).length;
  return tabs > commas ? 'tsv' : 'csv';
}

function jsonRowsOf(text: string, format: DocumentFormat): Array<Record<string, unknown>> {
  if (format === 'jsonl') {
    return text
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>;
  if (parsed && typeof parsed === 'object') {
    // Tolerate { items: [...] } / { data: [...] } / { rows: [...] } wrappers.
    for (const key of ['items', 'data', 'rows', 'records', 'postings', 'drafts']) {
      const inner = (parsed as Record<string, unknown>)[key];
      if (Array.isArray(inner)) return inner as Array<Record<string, unknown>>;
    }
    return [parsed as Record<string, unknown>];
  }
  return [];
}

/** Read a field by any of several accepted key spellings. */
function pick(row: Record<string, unknown>, keys: string[]): string {
  for (const key of Object.keys(row)) {
    const normal = key.replace(/[<>_\s-]/g, '').toLowerCase();
    if (keys.some((k) => k.replace(/[<>_\s-]/g, '').toLowerCase() === normal)) {
      const value = row[key];
      if (value === null || value === undefined) return '';
      return String(value);
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// Job postings
// ---------------------------------------------------------------------------

function buildJobPosting(
  line: number,
  values: { id: string; from: string; to: string; type: string; description: string },
  repairs: string[],
): ParsedRecord<ParsedJobPostingRow> {
  const id = normaliseSourceId(values.id);
  if (!id.value) {
    return { line, sourceId: null, record: null, reason: id.issue!.reason, detail: id.issue!.detail, repairs };
  }

  const from = normaliseDate(values.from);
  const to = normaliseDate(values.to);
  const allRepairs = [...repairs, ...from.repairs, ...to.repairs];

  // A bad date is reported but never fatal: the posting still tracks, it just
  // cannot drive a deadline nudge. Losing the row entirely would be worse.
  if (from.issue) allRepairs.push(`<from> ${from.issue.detail}; stored without an open date`);
  if (to.issue) allRepairs.push(`<to> ${to.issue.detail}; stored without a closing date`);

  if (from.value && to.value && to.value < from.value) {
    allRepairs.push(`<to> (${to.value}) precedes <from> (${from.value}); dates swapped`);
    const swapped = from.value;
    from.value = to.value;
    to.value = swapped;
  }

  const type = normaliseEmploymentType(values.type);
  if (type.repair) allRepairs.push(type.repair);

  const description = values.description.trim();
  if (description === '') {
    return {
      line,
      sourceId: id.value,
      record: null,
      reason: 'missing_description',
      detail: '<description> is empty; there is nothing to analyse or write a letter about',
      repairs: allRepairs,
    };
  }

  return {
    line,
    sourceId: id.value,
    record: { sourceId: id.value, openFrom: from.value, openTo: to.value, type: type.value, description },
    reason: null,
    detail: null,
    repairs: allRepairs,
  };
}

export function parseJobPostings(text: string): ParseOutput<ParsedJobPostingRow> {
  const format = detectFormat(text);

  if (format === 'json' || format === 'jsonl') {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = jsonRowsOf(text, format);
    } catch (error) {
      return {
        format,
        records: [
          {
            line: 1,
            sourceId: null,
            record: null,
            reason: 'malformed_json',
            detail: error instanceof Error ? error.message : 'document is not valid JSON',
            repairs: [],
          },
        ],
      };
    }
    return {
      format,
      records: rows.map((row, index) =>
        buildJobPosting(
          index + 1,
          {
            id: pick(row, ['id']),
            from: pick(row, ['from', 'openFrom', 'postedOn', 'startDate']),
            to: pick(row, ['to', 'openTo', 'closesOn', 'endDate']),
            type: pick(row, ['type', 'employmentType']),
            description: pick(row, ['description', 'desc', 'title']),
          },
          [],
        ),
      ),
    };
  }

  const { rows } = tokenize(text, { columns: JOB_POSTING_COLUMNS, delimiter: format === 'tsv' ? '\t' : ',' });
  return {
    format,
    records: rows.map((row: TokenizedRow) =>
      buildJobPosting(
        row.line,
        { id: row.values[0], from: row.values[1], to: row.values[2], type: row.values[3], description: row.values[4] },
        row.repairs,
      ),
    ),
  };
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

function buildDraft(
  line: number,
  values: { id: string; jobId: string; type: string; contents: string; status: string },
  repairs: string[],
): ParsedRecord<ParsedDraftRow> {
  const id = normaliseSourceId(values.id);
  if (!id.value) {
    return { line, sourceId: null, record: null, reason: id.issue!.reason, detail: id.issue!.detail, repairs };
  }

  const allRepairs = [...repairs];

  const type = normaliseDraftType(values.type);
  allRepairs.push(...type.repairs);
  if (!type.value) {
    return { line, sourceId: id.value, record: null, reason: type.issue!.reason, detail: type.issue!.detail, repairs: allRepairs };
  }

  const status = normaliseDraftStatus(values.status);
  allRepairs.push(...status.repairs);

  const contents = values.contents.trim();
  if (contents === '') {
    return {
      line,
      sourceId: id.value,
      record: null,
      reason: 'missing_contents',
      detail: '<contents> is empty; an empty draft cannot inform a future letter',
      repairs: allRepairs,
    };
  }

  const jobSourceId = values.jobId.trim() === '' ? null : values.jobId.trim();
  if (!jobSourceId) {
    allRepairs.push('<jobId> is empty; draft stored unlinked and will not inform job-specific generation');
  }

  return {
    line,
    sourceId: id.value,
    record: { sourceId: id.value, jobSourceId, type: type.value, contents, status: status.value! },
    reason: null,
    detail: null,
    repairs: allRepairs,
  };
}

export function parseDrafts(text: string): ParseOutput<ParsedDraftRow> {
  const format = detectFormat(text);

  if (format === 'json' || format === 'jsonl') {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = jsonRowsOf(text, format);
    } catch (error) {
      return {
        format,
        records: [
          {
            line: 1,
            sourceId: null,
            record: null,
            reason: 'malformed_json',
            detail: error instanceof Error ? error.message : 'document is not valid JSON',
            repairs: [],
          },
        ],
      };
    }
    return {
      format,
      records: rows.map((row, index) =>
        buildDraft(
          index + 1,
          {
            id: pick(row, ['id']),
            jobId: pick(row, ['jobId', 'jobid', 'postingId']),
            type: pick(row, ['type']),
            contents: pick(row, ['contents', 'content', 'body', 'text']),
            status: pick(row, ['status', 'state']),
          },
          [],
        ),
      ),
    };
  }

  const delimiter = format === 'tsv' ? '\t' : ',';
  const { rows } = tokenize(text, { columns: DRAFT_COLUMNS, delimiter });

  return {
    format,
    records: rows.map((row: TokenizedRow) =>
      buildDraft(
        row.line,
        { id: row.values[0], jobId: row.values[1], type: row.values[2], contents: row.values[3], status: row.values[4] },
        row.repairs,
      ),
    ),
  };
}

