import { crc32, deflateRawSync } from 'node:zlib';

// Small ZIP and XLSX files made in memory: a few text files or one table, without a dependency.

const numbers = (...pairs) => {
  const buffer = Buffer.alloc(pairs.reduce((n, [size]) => n + size, 0));
  let at = 0;
  for (const [size, value] of pairs) at = buffer.writeUIntLE(value, at, size);
  return buffer;
};

/** ZIP archive of [{ name, data }] (data: text or Buffer) */
export const zip = (files, date = new Date()) => {
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5);
  const body = [];
  const directory = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const raw = Buffer.from(file.data);
    const packed = deflateRawSync(raw);
    // version 2.0, UTF-8 names, deflate, time, date, checksum, sizes, name length, no extra field
    const info = numbers([2, 20], [2, 0x0800], [2, 8], [2, time], [2, day], [4, crc32(raw)], [4, packed.length], [4, raw.length], [2, name.length], [2, 0]);
    const local = [numbers([4, 0x04034b50]), info, name, packed];
    body.push(...local);
    // no comment, first disk, no attributes, position of the file in the archive
    directory.push(numbers([4, 0x02014b50], [2, 20]), info, numbers([2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), name);
    offset += local.reduce((n, b) => n + b.length, 0);
  }
  const list = Buffer.concat(directory);
  const end = numbers([4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, list.length], [4, offset], [2, 0]);
  return Buffer.concat([...body, list, end]);
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** Excel file with one sheet of text cells (up to 26 columns). The first row holds the column names. */
export const xlsx = (rows) => {
  const cells = rows.flat();
  let n = 0;
  const sheet = rows
    .map((row, r) => `<row r="${r + 1}">${row.map((_, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s"><v>${n++}</v></c>`).join('')}</row>`)
    .join('');
  const relation = (id, type, target) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`;
  const relations = (list) => `${XML}<Relationships xmlns="${PACKAGE}/relationships">${list.join('')}</Relationships>`;
  const part = (name, type) => `<Override PartName="/xl/${name}" ContentType="${TYPE}.${type}+xml"/>`;
  return zip([
    {
      name: '[Content_Types].xml',
      data: `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${part('workbook.xml', 'sheet.main')}${part('worksheets/sheet1.xml', 'worksheet')}${part('sharedStrings.xml', 'sharedStrings')}${part('styles.xml', 'styles')}</Types>`,
    },
    { name: '_rels/.rels', data: relations([relation('rId1', 'officeDocument', 'xl/workbook.xml')]) },
    { name: 'xl/workbook.xml', data: `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: relations([relation('rId1', 'worksheet', 'worksheets/sheet1.xml'), relation('rId2', 'sharedStrings', 'sharedStrings.xml'), relation('rId3', 'styles', 'styles.xml')]),
    },
    { name: 'xl/worksheets/sheet1.xml', data: `${XML}<worksheet xmlns="${MAIN}"><sheetData>${sheet}</sheetData></worksheet>` },
    { name: 'xl/sharedStrings.xml', data: `${XML}<sst xmlns="${MAIN}" count="${cells.length}" uniqueCount="${cells.length}">${cells.map((c) => `<si><t>${esc(c)}</t></si>`).join('')}</sst>` },
    {
      name: 'xl/styles.xml',
      data: `${XML}<styleSheet xmlns="${MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="1"><xf xfId="0"/></cellXfs></styleSheet>`,
    },
  ]);
};
