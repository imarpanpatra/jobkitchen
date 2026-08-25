/**
 * A delimited-text tokenizer built for the evaluation datasets, which are not
 * valid CSV.
 *
 * The track's own worked example is:
 *
 *     <id>, <from>, <to>, <type>, <description>
 *     1, 2026-06-01, 2026-06-30, full-time, Senior Backend Engineer - Python, Bengaluru
 *
 * Five declared columns, six commas' worth of fields. The comma inside
 * "Senior Backend Engineer - Python, Bengaluru" is unquoted, so every RFC 4180
 * parser on npm returns six tokens and either throws on the column-count
 * mismatch or silently drops "Bengaluru". Both are wrong: the location is the
 * single most useful token in the row.
 *
 * So the last column of each schema is declared `greedy`. Overflow tokens are
 * re-joined into it with their original delimiter, and the repair is recorded
 * on the row report rather than hidden.
 *
 * Quoted fields still parse by the RFC rules - the drafts dataset quotes its
 * `<contents>` column, which contains both commas and newlines - so quoting
 * wins wherever it is present and the greedy rule only ever fires on rows that
 * would otherwise be discarded.
 */

export interface ColumnSpec {
  name: string;
  /** Absorbs any overflow tokens. Only meaningful on the final column. */
  greedy?: boolean;
}

export interface TokenizedRow {
  /** 1-based line number of the row's first physical line. */
  line: number;
  values: string[];
  /** Description of any reconciliation applied, for the row report. */
  repairs: string[];
  raw: string;
}

export type Delimiter = ',' | '\t';

/**
 * Split a whole document into physical records, honouring quoted fields that
 * span newlines. Returns the record text plus the line it started on.
 */
function splitRecords(text: string): Array<{ line: number; text: string }> {
  const records: Array<{ line: number; text: string }> = [];
  let current = '';
  let line = 1;
  let startLine = 1;
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (ch === '"') {
      // A doubled quote inside a quoted field is a literal quote, not a close.
      if (inQuotes && text[i + 1] === '"') {
        current += '""';
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }

    if (ch === '\n' || ch === '\r') {
      // Consume CRLF as one break so Windows-authored files do not double-count.
      const crlf = ch === '\r' && text[i + 1] === '\n';

      if (!inQuotes) {
        if (crlf) i += 1;
        if (current.trim() !== '') records.push({ line: startLine, text: current });
        current = '';
        line += 1;
        startLine = line;
        continue;
      }

      // Inside quotes the newline is data, not a record break - but it is still
      // a physical line. Not counting it here made every row after a multi-line
      // quoted field report a line number too low, which points the user at the
      // wrong row in their own file. The drafts schema quotes <contents>, so
      // this is the common case, not an exotic one.
      current += crlf ? '\r\n' : ch;
      if (crlf) i += 1;
      line += 1;
      continue;
    }

    current += ch;
  }

  if (current.trim() !== '') records.push({ line: startLine, text: current });
  return records;
}

/** Tokenize one record into raw fields, RFC 4180 quoting rules. */
function tokenizeRecord(record: string, delimiter: Delimiter): string[] {
  const out: string[] = [];
  let field = '';
  let inQuotes = false;
  let quotedField = false;

  for (let i = 0; i < record.length; i += 1) {
    const ch = record[i];

    if (ch === '"') {
      if (inQuotes && record[i + 1] === '"') {
        field += '"';
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      if (inQuotes) quotedField = true;
      continue;
    }

    if (ch === delimiter && !inQuotes) {
      out.push(quotedField ? field : field.trim());
      field = '';
      quotedField = false;
      continue;
    }

    field += ch;
  }

  out.push(quotedField ? field : field.trim());
  return out;
}

/** True when a token list looks like a header rather than data. */
export function looksLikeHeader(values: string[], columns: ColumnSpec[]): boolean {
  const normalise = (s: string) => s.replace(/[<>_\s-]/g, '').toLowerCase();
  const declared = columns.map((c) => normalise(c.name));
  let hits = 0;
  for (const value of values) {
    if (declared.includes(normalise(value))) hits += 1;
  }
  // Two matching column names is decisive; one is a coincidence.
  return hits >= Math.min(2, columns.length);
}

/**
 * Sniff the delimiter from the first line that carries data.
 *
 * Comment lines are skipped: every dataset here opens with `#` prose that
 * describes the schema in prose full of commas, so sampling the first non-empty
 * line would read a tab-separated file as comma-separated.
 */
export function detectDelimiter(text: string): Delimiter {
  const sample =
    text.split(/\r?\n/).find((l) => {
      const t = l.trim();
      return t !== '' && !t.startsWith('#') && !t.startsWith('//');
    }) ?? '';

  const tabs = (sample.match(/\t/g) ?? []).length;
  const commas = (sample.match(/,/g) ?? []).length;
  return tabs > commas ? '\t' : ',';
}

export interface TokenizeOptions {
  columns: ColumnSpec[];
  delimiter?: Delimiter;
}

export interface TokenizeResult {
  rows: TokenizedRow[];
  delimiter: Delimiter;
  headerSkipped: boolean;
}

/**
 * Tokenize a delimited document against a column schema.
 *
 * Rows are returned even when they are malformed - a row with too few columns
 * comes back padded and flagged - because the caller owes the evaluator a
 * per-row verdict, and a parser that throws on line 7 of a 200-line file
 * destroys the other 199 verdicts.
 */
export function tokenize(text: string, options: TokenizeOptions): TokenizeResult {
  const columns = options.columns;
  const delimiter = options.delimiter ?? detectDelimiter(text);
  const width = columns.length;
  const greedyIndex = columns.findIndex((c) => c.greedy);

  const records = splitRecords(text);
  const rows: TokenizedRow[] = [];
  let headerSkipped = false;

  for (const record of records) {
    const trimmed = record.text.trim();

    // Comment lines let a fixture explain itself without breaking ingestion.
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    let values = tokenizeRecord(record.text, delimiter);

    // The header check keys off "no data row seen yet", not "record index 0".
    // Leading comment lines shift the index, and an index-based check would let
    // the header through as data - producing a posting whose id is literally
    // "<id>".
    if (!headerSkipped && rows.length === 0 && looksLikeHeader(values, columns)) {
      headerSkipped = true;
      continue;
    }

    const repairs: string[] = [];

    if (values.length > width) {
      if (greedyIndex >= 0) {
        // Absorb exactly the overflow into the greedy column and leave the
        // columns that follow it intact. The drafts schema puts its greedy
        // <contents> column *before* <status>, so a merge that ran to the end
        // of the row would eat the status token - which is precisely the bug
        // this arithmetic exists to avoid.
        const overflow = values.length - width;
        const absorbed = values.slice(greedyIndex, greedyIndex + 1 + overflow);
        const merged = absorbed.join(delimiter === ',' ? ', ' : '\t');
        values = [...values.slice(0, greedyIndex), merged, ...values.slice(greedyIndex + 1 + overflow)];
        repairs.push(
          `${absorbed.length} tokens re-joined into "${columns[greedyIndex].name}" ` +
            `(unquoted ${delimiter === ',' ? 'comma' : 'tab'} inside the field)`,
        );
      } else {
        const dropped = values.length - width;
        values = values.slice(0, width);
        repairs.push(`${dropped} trailing token(s) beyond the declared schema ignored`);
      }
    } else if (values.length < width) {
      const missing = width - values.length;
      values = [...values, ...Array<string>(missing).fill('')];
      repairs.push(`${missing} missing column(s) padded as empty`);
    }

    rows.push({ line: record.line, values, repairs, raw: record.text });
  }

  return { rows, delimiter, headerSkipped };
}
