import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { buildXlsx, columnName } from '../src/routes/xlsx';

const sheetXml = (file: Buffer) => strFromU8(unzipSync(new Uint8Array(file))['xl/worksheets/sheet1.xml']);

describe('buildXlsx', () => {
  it('names columns like Excel', () => {
    assert.deepEqual([0, 25, 26, 27, 701, 702].map(columnName), ['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA']);
  });

  it('writes the five parts of a workbook', () => {
    const files = Object.keys(unzipSync(new Uint8Array(buildXlsx([['a']])))).sort();
    assert.deepEqual(files, [
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ]);
  });

  it('keeps numbers and booleans typed and escapes text', () => {
    const xml = sheetXml(buildXlsx([['José & <Ana>', 3.5, true, null, '\u0001x']]));
    assert.match(xml, /<c r="A1" t="inlineStr"><is><t xml:space="preserve">José &amp; &lt;Ana&gt;<\/t>/);
    assert.match(xml, /<c r="B1"><v>3.5<\/v><\/c>/);
    assert.match(xml, /<c r="C1" t="b"><v>1<\/v><\/c>/);
    assert.doesNotMatch(xml, /r="D1"/, 'empty cells are omitted');
    assert.match(
      xml,
      /<c r="E1" t="inlineStr"><is><t xml:space="preserve">x<\/t>/,
      'invalid XML characters removed',
    );
  });
});
