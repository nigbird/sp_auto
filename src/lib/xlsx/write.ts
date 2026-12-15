import { strToU8, zipSync } from 'fflate';
import { encodeCell, encodeCol, MAX_COLS, type Range } from './cell-ref';
import { escapeXml } from './xml';

/**
 * Writes .xlsx workbooks: values, formulas (with cached results, recalculated
 * by Excel on open), number formats, column widths, row heights, merged cells
 * and an autofilter. Styling and images are layered on afterwards by
 * lib/dashboard-export/xlsx-styling.ts, which edits the parts returned by
 * workbookParts().
 */

export interface OutCell {
  t: 'n' | 's';
  v: number | string;
  /** Formula without the leading "=". */
  f?: string;
  /** Number format code, e.g. "0%" or "mmm-yy". */
  z?: string;
}

export class OutSheet {
  private readonly cells = new Map<number, OutCell>();
  /** Column widths in characters. */
  cols: number[] = [];
  merges: Range[] = [];
  /** An A1 range such as "A4:X120". */
  autoFilter: string | null = null;
  /** Row heights in points, by 0-based row. */
  rowHeights = new Map<number, number>();

  constructor(readonly name: string) {}

  set(r: number, c: number, cell: OutCell | undefined) {
    if (cell) this.cells.set(r * MAX_COLS + c, cell);
  }

  get(r: number, c: number) {
    return this.cells.get(r * MAX_COLS + c);
  }

  /** Cells in row-major order. */
  entries(): { r: number; c: number; cell: OutCell }[] {
    return Array.from(this.cells.keys()).sort((a, b) => a - b).map(k => ({ r: Math.floor(k / MAX_COLS), c: k % MAX_COLS, cell: this.cells.get(k)! }));
  }
}

/** A sheet from rows of plain values: text and numbers become cells, null/undefined are left empty. */
export function sheetFromRows(name: string, rows: (string | number | null | undefined)[][]): OutSheet {
  const sheet = new OutSheet(name);
  rows.forEach((row, r) => row.forEach((v, c) => {
    if (typeof v === 'number') sheet.set(r, c, { t: 'n', v });
    else if (typeof v === 'string') sheet.set(r, c, { t: 's', v });
  }));
  return sheet;
}

// ---------------------------------------------------------------------------

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const BUILTIN_FORMAT_IDS: Record<string, number> = {
  General: 0, '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10, 'm/d/yy': 14, 'd-mmm-yy': 15, 'd-mmm': 16, 'mmm-yy': 17, '@': 49,
};

/** Excel's rules for sheet names: 1–31 characters, none of []:*?/\, unique ignoring case. */
function sheetNames(sheets: OutSheet[]): string[] {
  const used = new Set<string>();
  return sheets.map((s, i) => {
    const base = s.name.replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || `Sheet${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** Character width → Excel column width (Calibri 11, 7px maximum digit width). */
const colWidth = (wch: number) => Math.round(((wch * 7 + 5) / 7) * 256) / 256;

const formatNumber = (v: number) => (Number.isFinite(v) ? String(v) : '');

function cellXml(ref: string, cell: OutCell, style: number): string {
  const s = style ? ` s="${style}"` : '';
  const f = cell.f ? `<f>${escapeXml(cell.f)}</f>` : '';
  if (cell.t === 'n') {
    const v = typeof cell.v === 'number' ? formatNumber(cell.v) : '';
    return `<c r="${ref}"${s}>${f}${v !== '' ? `<v>${v}</v>` : ''}</c>`;
  }
  const text = String(cell.v ?? '');
  if (cell.f) return `<c r="${ref}"${s} t="str">${f}<v>${escapeXml(text)}</v></c>`;
  if (!text) return `<c r="${ref}"${s}/>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function worksheetXml(sheet: OutSheet, styleOf: (z: string | undefined) => number): string {
  const entries = sheet.entries();
  let maxR = 0, maxC = 0;
  for (const { r, c } of entries) { if (r > maxR) maxR = r; if (c > maxC) maxC = c; }
  for (const r of sheet.rowHeights.keys()) if (r > maxR) maxR = r;

  const rows = new Map<number, string[]>();
  for (const { r, c, cell } of entries) {
    const list = rows.get(r) ?? [];
    list.push(cellXml(encodeCell({ r, c }), cell, styleOf(cell.z)));
    rows.set(r, list);
  }
  for (const r of sheet.rowHeights.keys()) if (!rows.has(r)) rows.set(r, []);
  const rowXml = Array.from(rows.keys()).sort((a, b) => a - b).map(r => {
    const ht = sheet.rowHeights.get(r);
    const attrs = ht ? ` ht="${ht}" customHeight="1"` : '';
    const cells = rows.get(r)!;
    return cells.length ? `<row r="${r + 1}"${attrs}>${cells.join('')}</row>` : `<row r="${r + 1}"${attrs}/>`;
  }).join('');

  const cols = sheet.cols.length
    ? `<cols>${sheet.cols.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${colWidth(w)}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const dimension = entries.length ? `A1:${encodeCell({ r: maxR, c: maxC })}` : 'A1';
  const autoFilter = sheet.autoFilter ? `<autoFilter ref="${escapeXml(sheet.autoFilter)}"/>` : '';
  const merges = sheet.merges.length
    ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map(m => `<mergeCell ref="${encodeCell(m.s)}:${encodeCell(m.e)}"/>`).join('')}</mergeCells>`
    : '';

  return `${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><dimension ref="${dimension}"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rowXml}</sheetData>${autoFilter}${merges}<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}

const absoluteRange = (ref: string) => ref.split(':').map(p => p.replace(/^([A-Z]+)(\d+)$/, '$$$1$$$2')).join(':');

/** The workbook's parts (path → bytes), ready to zip. */
export function workbookParts(sheets: OutSheet[]): Record<string, Uint8Array> {
  if (sheets.length === 0) throw new Error('A workbook needs at least one sheet.');
  const names = sheetNames(sheets);

  // One cell format per distinct number format.
  const customFormats = new Map<string, number>();
  const xfByFormat = new Map<string, number>();
  const xfs: string[] = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const styleOf = (z: string | undefined) => {
    if (!z || z === 'General') return 0;
    let xf = xfByFormat.get(z);
    if (xf == null) {
      let id = BUILTIN_FORMAT_IDS[z];
      if (id == null) {
        id = customFormats.get(z) ?? 164 + customFormats.size;
        customFormats.set(z, id);
      }
      xf = xfs.length;
      xfs.push(`<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`);
      xfByFormat.set(z, xf);
    }
    return xf;
  };

  const files: Record<string, Uint8Array> = {};
  sheets.forEach((sheet, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(worksheetXml(sheet, styleOf)); });

  const numFmts = customFormats.size
    ? `<numFmts count="${customFormats.size}">${Array.from(customFormats).map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`).join('')}</numFmts>`
    : '';
  files['xl/styles.xml'] = strToU8(`${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">${numFmts}<fonts count="1"><font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="0"/><tableStyles count="0"/></styleSheet>`);

  const quoted = (name: string) => `'${name.replace(/'/g, "''")}'`;
  const definedNames = sheets
    .map((s, i) => (s.autoFilter ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${escapeXml(`${quoted(names[i])}!${absoluteRange(s.autoFilter)}`)}</definedName>` : ''))
    .join('');
  files['xl/workbook.xml'] = strToU8(`${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><workbookPr/><bookViews><workbookView/></bookViews><sheets>${names.map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${definedNames ? `<definedNames>${definedNames}</definedNames>` : ''}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`);

  files['xl/_rels/workbook.xml.rels'] = strToU8(`${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`);
  files['_rels/.rels'] = strToU8(`${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files['[Content_Types].xml'] = strToU8(`${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`);
  return files;
}

export function zipWorkbook(files: Record<string, Uint8Array>): Buffer {
  return Buffer.from(zipSync(files, { level: 6 }));
}

export function writeWorkbook(sheets: OutSheet[]): Buffer {
  return zipWorkbook(workbookParts(sheets));
}
