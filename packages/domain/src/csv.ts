import { invalid } from './shared.js';

/**
 * RFC 4180 CSV: comma-separated, double-quoted fields with `""` escapes, CRLF or LF line endings,
 * quoted fields may span lines. A leading UTF-8 BOM is ignored and blank lines are skipped.
 */
export function parseCsv(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;

  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };

  while (i < input.length) {
    const char = input[i] as string;
    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += char;
      }
      i += 1;
      continue;
    }
    if (char === '"') {
      if (field !== '')
        throw invalid(
          'CSV_INVALID',
          `Unexpected quote inside an unquoted field (row ${rows.length + 1}).`,
        );
      quoted = true;
    } else if (char === ',') {
      endField();
    } else if (char === '\n' || char === '\r') {
      endRow();
      if (char === '\r' && input[i + 1] === '\n') i += 1;
    } else {
      field += char;
    }
    i += 1;
  }
  if (quoted) throw invalid('CSV_INVALID', 'Unterminated quoted field.');
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

/** A row that could not be turned into a record (e.g. wrong number of columns). */
export class RowProblem {
  readonly error: string;

  constructor(error: string) {
    this.error = error;
  }
}

/** `External Product ID`, `external_product_id` and `externalProductId` all match. */
export const normalizeHeader = (header: string): string =>
  header.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Turns CSV rows into objects keyed by the canonical field names. Unknown columns are reported so
 * a typo is not silently ignored. Rows with the wrong number of columns become row errors.
 */
export function csvToRecords(
  rows: string[][],
  fields: readonly string[],
): { records: (Record<string, string> | RowProblem)[]; unknownColumns: string[] } {
  const [header, ...data] = rows;
  if (!header) throw invalid('IMPORT_EMPTY', 'The file has no header row.');
  const byNormalized = new Map(fields.map((field) => [normalizeHeader(field), field]));
  const columns = header.map((h) => byNormalized.get(normalizeHeader(h)));
  const unknownColumns = header.filter((_, index) => columns[index] === undefined);
  const records = data.map((cells) => {
    if (cells.length !== header.length) {
      return new RowProblem(`expected ${header.length} columns, found ${cells.length}`);
    }
    const record: Record<string, string> = {};
    cells.forEach((cell, index) => {
      const field = columns[index];
      if (field !== undefined && cell.trim() !== '') record[field] = cell.trim();
    });
    return record;
  });
  return { records, unknownColumns };
}
