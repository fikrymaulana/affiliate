import { describe, expect, it } from 'vitest';
import { AppError } from '@autopilot/observability';
import { csvToRecords, IMPORT_COLUMNS, parseCsv } from '../src/index.js';

describe('parseCsv', () => {
  it('parses quoted fields, escaped quotes, embedded commas and newlines', () => {
    const text =
      'title,description\r\n"Blender, 350 ml","Says ""quiet""\nand compact"\nLamp,plain\n';
    expect(parseCsv(text)).toEqual([
      ['title', 'description'],
      ['Blender, 350 ml', 'Says "quiet"\nand compact'],
      ['Lamp', 'plain'],
    ]);
  });

  it('ignores a UTF-8 BOM and blank lines, keeps empty fields', () => {
    expect(parseCsv('﻿a,b\n\n1,\n')).toEqual([
      ['a', 'b'],
      ['1', ''],
    ]);
  });

  it('handles a final line without a newline', () => {
    expect(parseCsv('a\n1')).toEqual([['a'], ['1']]);
  });

  it.each(['a\n"unterminated', 'a\nab"c'])('rejects malformed input %j', (text) => {
    expect(() => parseCsv(text)).toThrow(AppError);
  });
});

describe('csvToRecords', () => {
  const fields = IMPORT_COLUMNS.products;

  it('matches headers regardless of case, spaces or underscores', () => {
    const { records, unknownColumns } = csvToRecords(
      [
        ['External Product ID', 'title', 'source_url', 'observedAt'],
        ['sku-1', 'Lamp', 'https://x.test', '2026-12-01T00:00:00Z'],
      ],
      fields,
    );
    expect(unknownColumns).toEqual([]);
    expect(records).toEqual([
      {
        externalProductId: 'sku-1',
        title: 'Lamp',
        sourceUrl: 'https://x.test',
        observedAt: '2026-12-01T00:00:00Z',
      },
    ]);
  });

  it('reports unknown columns instead of dropping them', () => {
    expect(
      csvToRecords(
        [
          ['title', 'comission_rate'],
          ['x', '0.1'],
        ],
        fields,
      ).unknownColumns,
    ).toEqual(['comission_rate']);
  });

  it('turns a row with the wrong column count into a row error', () => {
    expect(csvToRecords([['title', 'price'], ['x']], fields).records).toEqual([
      { error: 'expected 2 columns, found 1' },
    ]);
  });

  it('omits blank cells so they read as unknown, not as zero', () => {
    expect(
      csvToRecords(
        [
          ['title', 'price'],
          ['x', '  '],
        ],
        fields,
      ).records,
    ).toEqual([{ title: 'x' }]);
  });
});
