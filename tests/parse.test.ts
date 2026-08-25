/**
 * Parser tests, anchored on the track brief's own worked examples.
 *
 * The two `EXACT SAMPLE` cases below are copied character-for-character out of
 * the Code Kitchen problem statement. They are the reason this parser is not
 * `csv-parse`: the brief's own job-posting row has six comma-separated tokens
 * for a five-column schema.
 */

import { describe, expect, it } from 'vitest';
import { detectFormat, parseDrafts, parseJobPostings } from '../src/server/ingest/parse.js';
import { detectDelimiter, looksLikeHeader, tokenize } from '../src/server/ingest/tokenize.js';
import { JOB_POSTING_COLUMNS } from '../src/server/ingest/schemas.js';

describe('job postings - the exact sample from the brief', () => {
  // EXACT SAMPLE from the track brief.
  const SAMPLE = [
    '1, 2026-06-01, 2026-06-30, full-time, Senior Backend Engineer - Python, Bengaluru',
    '2, 2026-06-10, 2026-07-10, contract, Data Platform Engineer - streaming pipelines',
  ].join('\n');

  it('keeps the location that follows the unquoted comma', () => {
    const { records } = parseJobPostings(SAMPLE);
    expect(records).toHaveLength(2);

    const first = records[0];
    expect(first.record).not.toBeNull();
    expect(first.record!.sourceId).toBe('1');
    expect(first.record!.openFrom).toBe('2026-06-01');
    expect(first.record!.openTo).toBe('2026-06-30');
    expect(first.record!.type).toBe('full-time');
    // The whole point: "Bengaluru" survives.
    expect(first.record!.description).toBe('Senior Backend Engineer - Python, Bengaluru');
  });

  it('records the reconciliation instead of hiding it', () => {
    const { records } = parseJobPostings(SAMPLE);
    expect(records[0].repairs.join(' ')).toMatch(/re-joined into "description"/);
    // Row two is well-formed, so it needs no repair at all.
    expect(records[1].repairs).toEqual([]);
  });

  it('reads a five-token row with no repair', () => {
    const { records } = parseJobPostings(SAMPLE);
    expect(records[1].record!.description).toBe('Data Platform Engineer - streaming pipelines');
    expect(records[1].record!.type).toBe('contract');
  });
});

describe('drafts - the exact sample from the brief', () => {
  // EXACT SAMPLE from the track brief.
  const SAMPLE = [
    '1, 1, cover_letter, "Dear Hiring Manager - I\'m applying for...", draft',
    '2, 1, follow_up_email, "Following up on my application from June 12...", sent',
  ].join('\n');

  it('parses quoted contents containing commas, and the status after them', () => {
    const { records } = parseDrafts(SAMPLE);
    expect(records).toHaveLength(2);

    expect(records[0].record).toMatchObject({
      sourceId: '1',
      jobSourceId: '1',
      type: 'cover_letter',
      contents: "Dear Hiring Manager - I'm applying for...",
      status: 'draft',
    });

    expect(records[1].record).toMatchObject({
      sourceId: '2',
      jobSourceId: '1',
      type: 'follow_up_email',
      contents: 'Following up on my application from June 12...',
      status: 'sent',
    });
  });

  it('keeps <status> intact when unquoted contents overflow into it', () => {
    // Same row, quotes stripped. <contents> is the greedy column but it is NOT
    // the last column, so the overflow must stop before <status>.
    const unquoted = '3, 1, follow_up_email, Following up on my application from June 12, and again on the 20th, sent';
    const { records } = parseDrafts(unquoted);

    expect(records[0].record!.status).toBe('sent');
    expect(records[0].record!.contents).toBe('Following up on my application from June 12, and again on the 20th');
    expect(records[0].repairs.join(' ')).toMatch(/re-joined into "contents"/);
  });

  it('does not strip a trailing status word out of quoted contents', () => {
    // "sent" here is the last word of the letter, not the status column.
    const tricky = '4, 1, follow_up_email, "Confirming the portfolio link I sent", draft';
    const { records } = parseDrafts(tricky);
    expect(records[0].record!.contents).toBe('Confirming the portfolio link I sent');
    expect(records[0].record!.status).toBe('draft');
  });
});

describe('robustness', () => {
  it('skips a header row', () => {
    const withHeader = ['<id>, <from>, <to>, <type>, <description>', '1, 2026-06-01, 2026-06-30, full-time, Backend Engineer'].join('\n');
    const { records } = parseJobPostings(withHeader);
    expect(records).toHaveLength(1);
    expect(records[0].record!.sourceId).toBe('1');
  });

  it('accepts a plain-word header too', () => {
    const withHeader = ['id,from,to,type,description', '1,2026-06-01,2026-06-30,full-time,Backend Engineer'].join('\n');
    const { records } = parseJobPostings(withHeader);
    expect(records).toHaveLength(1);
  });

  it('still finds the header when comment lines come first', () => {
    // The header check must key off "no data row yet", not "first record" -
    // leading comments shift the index and would let the header through as a
    // posting whose id is literally "<id>".
    const commented = [
      '# a fixture that explains itself',
      '# second comment line',
      '<id>, <from>, <to>, <type>, <description>',
      '1, 2026-06-01, 2026-06-30, full-time, Backend Engineer',
    ].join('\n');

    const { records } = parseJobPostings(commented);
    expect(records).toHaveLength(1);
    expect(records[0].record!.sourceId).toBe('1');
  });

  it('does not mistake a data row for a header', () => {
    expect(looksLikeHeader(['1', '2026-06-01', '2026-06-30', 'full-time', 'Backend'], JOB_POSTING_COLUMNS)).toBe(false);
  });

  it('reports a bad date without discarding the posting', () => {
    const bad = '4, not-a-date, 2026-07-10, contract, Data Engineer';
    const { records } = parseJobPostings(bad);
    expect(records[0].record).not.toBeNull();
    expect(records[0].record!.openFrom).toBeNull();
    expect(records[0].repairs.join(' ')).toMatch(/not a recognised date format/);
  });

  it('rejects a real-looking but impossible date', () => {
    const bad = '5, 2026-02-30, 2026-07-10, contract, Data Engineer';
    const { records } = parseJobPostings(bad);
    expect(records[0].repairs.join(' ')).toMatch(/not a real calendar date/);
  });

  it('swaps <to> and <from> when they are inverted', () => {
    const inverted = '6, 2026-07-10, 2026-06-10, contract, Data Engineer';
    const { records } = parseJobPostings(inverted);
    expect(records[0].record!.openFrom).toBe('2026-06-10');
    expect(records[0].record!.openTo).toBe('2026-07-10');
    expect(records[0].repairs.join(' ')).toMatch(/dates swapped/);
  });

  it('normalises employment-type spellings', () => {
    const messy = ['7, 2026-06-01, 2026-06-30, Full Time, A', '8, 2026-06-01, 2026-06-30, FULLTIME, B', '9, 2026-06-01, 2026-06-30, Contractor, C'].join('\n');
    const { records } = parseJobPostings(messy);
    expect(records.map((r) => r.record!.type)).toEqual(['full-time', 'full-time', 'contract']);
  });

  it('records an unrecognised type as unknown rather than guessing', () => {
    const odd = '10, 2026-06-01, 2026-06-30, gig-ish, Some role';
    const { records } = parseJobPostings(odd);
    expect(records[0].record!.type).toBe('unknown');
    expect(records[0].repairs.join(' ')).toMatch(/recorded as "unknown"/);
  });

  it('rejects a row with no id, and says why', () => {
    const noId = ', 2026-06-01, 2026-06-30, full-time, Backend Engineer';
    const { records } = parseJobPostings(noId);
    expect(records[0].record).toBeNull();
    expect(records[0].reason).toBe('missing_id');
  });

  it('rejects a posting with no description', () => {
    const noDesc = '11, 2026-06-01, 2026-06-30, full-time, ';
    const { records } = parseJobPostings(noDesc);
    expect(records[0].reason).toBe('missing_description');
  });

  it('pads a short row and keeps going', () => {
    const short = '12, 2026-06-01, full-time';
    const { rows } = tokenize(short, { columns: JOB_POSTING_COLUMNS });
    expect(rows[0].values).toHaveLength(5);
    expect(rows[0].repairs.join(' ')).toMatch(/padded as empty/);
  });

  it('survives contents that span multiple lines inside quotes', () => {
    const multiline = ['1, 1, cover_letter, "Dear Hiring Manager,', '', 'I am applying for the role.", draft'].join('\n');
    const { records } = parseDrafts(multiline);
    expect(records).toHaveLength(1);
    expect(records[0].record!.contents).toContain('I am applying for the role.');
    expect(records[0].record!.status).toBe('draft');
  });

  it('handles CRLF line endings without emitting blank rows', () => {
    const crlf = '1, 2026-06-01, 2026-06-30, full-time, A\r\n2, 2026-06-02, 2026-06-30, contract, B\r\n';
    const { records } = parseJobPostings(crlf);
    expect(records).toHaveLength(2);
  });

  it('defaults a missing draft status to draft, and says so', () => {
    const { records } = parseDrafts('1, 1, cover_letter, "Body text", ');
    expect(records[0].record!.status).toBe('draft');
    expect(records[0].repairs.join(' ')).toMatch(/defaulted to "draft"/);
  });

  it('rejects a draft whose type is neither of the two', () => {
    const { records } = parseDrafts('1, 1, thank_you_note, "Body", draft');
    expect(records[0].record).toBeNull();
    expect(records[0].reason).toBe('unknown_draft_type');
  });
});

describe('format detection', () => {
  it('detects csv, tsv, json and jsonl', () => {
    expect(detectFormat('1, 2026-06-01, 2026-06-30, full-time, A')).toBe('csv');
    expect(detectFormat('1\t2026-06-01\t2026-06-30\tfull-time\tA')).toBe('tsv');
    expect(detectFormat('[{"id":"1"}]')).toBe('json');
    expect(detectFormat('{"id":"1"}\n{"id":"2"}')).toBe('jsonl');
  });

  it('reads JSON postings with either key spelling', () => {
    const json = JSON.stringify([{ id: 1, from: '2026-06-01', to: '2026-06-30', type: 'full-time', description: 'Backend Engineer, Pune' }]);
    const { records, format } = parseJobPostings(json);
    expect(format).toBe('json');
    expect(records[0].record!.description).toBe('Backend Engineer, Pune');
  });

  it('unwraps a { items: [...] } envelope', () => {
    const json = JSON.stringify({ items: [{ id: 1, from: '2026-06-01', to: '2026-06-30', type: 'contract', description: 'Data Engineer' }] });
    const { records } = parseJobPostings(json);
    expect(records).toHaveLength(1);
  });

  it('reports malformed JSON as one rejected row rather than throwing', () => {
    const { records } = parseJobPostings('[{"id": 1,]');
    expect(records[0].reason).toBe('malformed_json');
  });
});

describe('physical line numbers', () => {
  const DRAFT_COLUMNS = [
    { name: '<id>' },
    { name: '<jobId>' },
    { name: '<type>' },
    { name: '<contents>', greedy: true },
    { name: '<status>' },
  ];

  it('counts newlines inside a quoted field, so later rows point at the right line', () => {
    // <contents> is quoted and may span lines. Rows after one of those must
    // still report where they physically are: the line number is how a user
    // finds the row the report is describing.
    const text = ['1, 2, cover_letter, "line one', 'line two', 'line three", sent', '2, 3, cover_letter, plain, draft', ''].join('\n');
    const { rows } = tokenize(text, { columns: DRAFT_COLUMNS });

    expect(rows).toHaveLength(2);
    expect(rows[0].line).toBe(1);
    expect(rows[1].line).toBe(4);
  });

  it('keeps counting correctly across CRLF inside quotes', () => {
    const text = ['1, 2, cover_letter, "a', 'b", sent', '2, 3, cover_letter, plain, draft', ''].join('\r\n');
    const { rows } = tokenize(text, { columns: DRAFT_COLUMNS });
    expect(rows[1].line).toBe(3);
  });
});

describe('delimiter detection', () => {
  // Every shipped dataset opens with a '#' line describing the schema in prose
  // full of commas. Sampling that line would read a tab-separated file as CSV.
  const COMMENT_LED_TSV = [
    '# columns are <id>, <from>, <to>, <type>, <description>',
    '1\t2026-06-01\t2026-06-30\tfull-time\tBackend, Pune',
    '',
  ].join('\n');

  it('ignores comment prose when sniffing the delimiter', () => {
    expect(detectDelimiter(COMMENT_LED_TSV)).toBe('\t');
  });

  it('still detects commas in an ordinary CSV', () => {
    expect(detectDelimiter('1, 2026-06-01, 2026-06-30, full-time, Backend\n')).toBe(',');
  });

  it('detects the format the same way, since that is what reaches the tokenizer', () => {
    // parseJobPostings passes the delimiter in explicitly off detectFormat, so
    // this is the check that actually decides how the row is split.
    expect(detectFormat(COMMENT_LED_TSV)).toBe('tsv');
  });

  it('splits a comment-led TSV on tabs, keeping the comma inside the description', () => {
    const { records, format } = parseJobPostings(COMMENT_LED_TSV);
    expect(format).toBe('tsv');
    expect(records[0].record!.description).toBe('Backend, Pune');
  });
});
