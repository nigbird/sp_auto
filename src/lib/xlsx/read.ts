import { unzipSync, strFromU8 } from 'fflate';
import { decodeCell, encodeCol, decodeCol, MAX_COLS, MAX_ROWS, type Range } from './cell-ref';
import { tokenize, type XmlAttrs } from './xml';

/**
 * Reads an .xlsx / .xlsm workbook (Office Open XML) into plain cell values,
 * with each cell's formula and number format, which is what the plan and
 * report importers need. Built on fflate only, with limits suited to an
 * untrusted upload: only XML parts are inflated, their declared sizes are
 * capped before anything is decompressed, and no DTDs are accepted.
 */

export interface Cell {
  /** n number · s text · b boolean · e error */
  t: 'n' | 's' | 'b' | 'e';
  /** Cached value; undefined for a formula cell that has no saved result. */
  v?: number | string | boolean;
  /** Formula without the leading "=", shared formulas expanded for this cell. */
  f?: string;
  /** Number format code, e.g. "0%" or "mmm-yy". */
  z?: string;
  /** The value as Excel displays it, where that's simple to tell (numbers in General / 0.00 / % formats, text, errors). */
  w?: string;
}

export interface Sheet {
  name: string;
  /** Smallest range holding every cell that has a value or formula; null for an empty sheet. */
  range: Range | null;
  cell(r: number, c: number): Cell | undefined;
}

export interface Workbook {
  sheetNames: string[];
  sheet(name: string): Sheet | undefined;
}

export class WorkbookReadError extends Error {}

const MAX_PART_BYTES = 64 * 1024 * 1024;   // one XML part, uncompressed
const MAX_TOTAL_BYTES = 160 * 1024 * 1024; // all parts read, uncompressed
const MAX_PARTS = 4000;

const BUILTIN_FORMATS: Record<number, string> = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??',
  14: 'm/d/yy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yy h:mm',
  37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
};

// ---------------------------------------------------------------------------
// Package parts
// ---------------------------------------------------------------------------

function unzipParts(data: Uint8Array): Map<string, string> {
  let total = 0;
  let parts = 0;
  let tooLarge = false;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data, {
      filter: (file) => {
        if (!/\.(xml|rels)$/i.test(file.name)) return false;
        if (file.compression !== 0 && file.compression !== 8) return false;
        parts++;
        total += file.originalSize;
        if (file.originalSize > MAX_PART_BYTES || total > MAX_TOTAL_BYTES || parts > MAX_PARTS) { tooLarge = true; return false; }
        return true;
      },
    });
  } catch {
    throw new WorkbookReadError('The file is not a valid .xlsx workbook.');
  }
  if (tooLarge) throw new WorkbookReadError('The workbook is too large to read.');
  const out = new Map<string, string>();
  for (const [name, bytes] of Object.entries(files)) out.set(name.replace(/^\/+/, ''), strFromU8(bytes));
  return out;
}

/** Resolves a relationship target against the folder of the part that owns it. */
function resolvePart(fromDir: string, target: string): string {
  const segments = (target.startsWith('/') ? target.slice(1) : `${fromDir}/${target}`).split('/');
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const relsPathOf = (path: string) => `${dirOf(path) ? `${dirOf(path)}/` : ''}_rels/${path.slice(path.lastIndexOf('/') + 1)}.rels`;

function readRels(parts: Map<string, string>, ownerPath: string): Map<string, { type: string; target: string }> {
  const rels = new Map<string, { type: string; target: string }>();
  const xml = parts.get(relsPathOf(ownerPath));
  if (!xml) return rels;
  for (const tok of tokenize(xml)) {
    if (tok.type === 'open' && tok.name === 'Relationship' && tok.attrs.Id && tok.attrs.Target && tok.attrs.TargetMode !== 'External') {
      rels.set(tok.attrs.Id, { type: tok.attrs.Type ?? '', target: resolvePart(dirOf(ownerPath), tok.attrs.Target) });
    }
  }
  return rels;
}

// ---------------------------------------------------------------------------
// Shared strings and styles
// ---------------------------------------------------------------------------

/** OOXML escapes characters XML can't hold as _xHHHH_; line breaks are normalised to \n. */
const unescapeOoxml = (s: string) =>
  (s.indexOf('_x') < 0 ? s : s.replace(/_x([0-9A-Fa-f]{4})_/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))).replace(/\r\n/g, '\n');

function readSharedStrings(xml: string | undefined): string[] {
  const strings: string[] = [];
  if (!xml) return strings;
  let current: string[] | null = null;
  let inPhonetic = 0;
  let inText = false;
  for (const tok of tokenize(xml)) {
    if (tok.type === 'open') {
      if (tok.name === 'si') { current = []; if (tok.selfClosing) { strings.push(''); current = null; } }
      else if (tok.name === 'rPh') { if (!tok.selfClosing) inPhonetic++; }
      else if (tok.name === 't' && !tok.selfClosing) inText = true;
    } else if (tok.type === 'close') {
      if (tok.name === 'si' && current) { strings.push(unescapeOoxml(current.join(''))); current = null; }
      else if (tok.name === 'rPh') inPhonetic = Math.max(0, inPhonetic - 1);
      else if (tok.name === 't') inText = false;
    } else if (inText && current && !inPhonetic) {
      current.push(tok.text);
    }
  }
  return strings;
}

/** Number format code for each cellXfs index (a cell's "s" attribute). */
function readCellFormats(xml: string | undefined): string[] {
  const formats: string[] = [];
  if (!xml) return formats;
  const custom = new Map<number, string>();
  let inNumFmts = false;
  let inCellXfs = false;
  for (const tok of tokenize(xml)) {
    if (tok.type === 'open') {
      if (tok.name === 'numFmts' && !tok.selfClosing) inNumFmts = true;
      else if (tok.name === 'numFmt' && inNumFmts && tok.attrs.numFmtId != null && tok.attrs.formatCode != null) custom.set(Number(tok.attrs.numFmtId), tok.attrs.formatCode);
      else if (tok.name === 'cellXfs' && !tok.selfClosing) inCellXfs = true;
      else if (tok.name === 'xf' && inCellXfs) {
        const id = Number(tok.attrs.numFmtId ?? 0);
        formats.push(custom.get(id) ?? BUILTIN_FORMATS[id] ?? 'General');
      }
    } else if (tok.type === 'close') {
      if (tok.name === 'cellXfs') inCellXfs = false;
      else if (tok.name === 'numFmts') inNumFmts = false;
    }
  }
  return formats;
}

// ---------------------------------------------------------------------------
// Display text
// ---------------------------------------------------------------------------

/** Rounds as Excel displays numbers: on the decimal value, halves away from zero (4.35 → 4.4, not 4.3). */
function roundHalfAway(v: number, decimals: number): number {
  const scaled = Math.abs(Number(`${Number(Math.abs(v).toPrecision(15))}e${decimals}`));
  return Math.sign(v) * Number(`${Math.round(scaled)}e-${decimals}`);
}

/** Excel's General format: up to 11 characters, so fewer decimals as the integer part grows. */
function generalText(v: number): string {
  if (Number.isInteger(v) || !Number.isFinite(v)) return String(v);
  const intDigits = String(Math.trunc(Math.abs(v))).length;
  const decimals = Math.max(0, 11 - intDigits - 1 - (v < 0 ? 1 : 0));
  if (Math.abs(v) >= 1e11 || Math.abs(v) < 1e-9) return String(Number(v.toPrecision(6)));
  return String(Number(roundHalfAway(v, decimals).toFixed(decimals)));
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DATE_TOKEN = /yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|"[^"]*"|\\./gi;

/** A date format (d, m, y parts only — no times) applied to an Excel serial number. */
function formatDate(v: number, fmt: string): string | undefined {
  if (/[hs0#?@]/i.test(fmt.replace(/"[^"]*"/g, '')) || !/[dmy]/i.test(fmt)) return undefined;
  const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
  if (Number.isNaN(date.getTime())) return undefined;
  const y = date.getUTCFullYear(), mo = date.getUTCMonth(), d = date.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  return fmt.replace(DATE_TOKEN, (t) => {
    switch (t.toLowerCase()) {
      case 'yyyy': return String(y);
      case 'yy': return pad(y % 100);
      case 'mmmm': return MONTH_NAMES[mo];
      case 'mmm': return MONTH_NAMES[mo].slice(0, 3);
      case 'mm': return pad(mo + 1);
      case 'm': return String(mo + 1);
      case 'dddd': return DAY_NAMES[date.getUTCDay()];
      case 'ddd': return DAY_NAMES[date.getUTCDay()].slice(0, 3);
      case 'dd': return pad(d);
      case 'd': return String(d);
      default: return t.startsWith('"') ? t.slice(1, -1) : t.slice(1);
    }
  });
}

/** The displayed text for simple number and date formats; undefined for formats this doesn't render (times, fractions …). */
export function formatNumber(v: number, z: string | undefined): string | undefined {
  const fmt = (z ?? 'General').split(';')[0].replace(/\[[^\]]*\]/g, '').trim();
  if (fmt === 'General' || fmt === '@' || fmt === '') return generalText(v);
  const date = formatDate(v, fmt);
  if (date !== undefined) return date;
  if (/[^#,0.%]/.test(fmt.replace(/["\\]/g, ''))) return undefined;
  return formatPlainNumber(v, fmt.replace(/["\\]/g, ''));
}

function formatPlainNumber(v: number, fmt: string): string | undefined {
  const m = /^(#,##)?0(?:\.(0+))?(%)?$/.exec(fmt);
  if (!m) return undefined;
  const decimals = m[2]?.length ?? 0;
  const value = m[3] ? v * 100 : v;
  let text = roundHalfAway(value, decimals).toFixed(decimals);
  if (m[1]) {
    const [int, frac] = text.split('.');
    text = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac != null ? `.${frac}` : '');
  }
  return m[3] ? `${text}%` : text;
}

// ---------------------------------------------------------------------------
// Formulas
// ---------------------------------------------------------------------------

const STRING_OR_SHEET_LITERAL = /("(?:[^"]|"")*"|'(?:[^']|'')*')/;
const CELL_REF = /(^|[^A-Za-z0-9_.$])(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(!])/g;

/** Moves the relative references of a shared formula from its anchor cell to another cell (as Excel does when filling down). */
export function shiftFormula(formula: string, dr: number, dc: number): string {
  if (!dr && !dc) return formula;
  return formula.split(STRING_OR_SHEET_LITERAL).map((part, i) => {
    if (i % 2 === 1) return part; // a string or quoted sheet name: leave as is
    return part.replace(CELL_REF, (_m, pre: string, colAbs: string, col: string, rowAbs: string, row: string) => {
      const c = colAbs ? decodeCol(col) : decodeCol(col) + dc;
      const r = rowAbs ? Number(row) : Number(row) + dr;
      if (c < 0 || c >= MAX_COLS || r < 1 || r > MAX_ROWS) return `${pre}#REF!`;
      return `${pre}${colAbs}${encodeCol(c)}${rowAbs}${r}`;
    });
  }).join('');
}

// ---------------------------------------------------------------------------
// Worksheets
// ---------------------------------------------------------------------------

const key = (r: number, c: number) => r * MAX_COLS + c;

function readSheet(name: string, xml: string | undefined, strings: string[], formats: string[]): Sheet {
  const cells = new Map<number, Cell>();
  let minR = Infinity, minC = Infinity, maxR = -1, maxC = -1;
  if (xml) {
    const shared = new Map<string, { formula: string; r: number; c: number }>();
    let row = -1;
    let col = -1;
    let cur: { r: number; c: number; type: string; style: number; v?: string; f?: string; fAttrs?: XmlAttrs; inline?: string[] } | null = null;
    let capture: 'v' | 'f' | 't' | null = null;
    let buf: string[] = [];
    let inInline = false;
    let inPhonetic = 0;

    const finish = () => {
      const c0 = cur;
      cur = null;
      if (!c0) return;
      let formula: string | undefined;
      if (c0.fAttrs) {
        if (c0.fAttrs.t === 'shared' && c0.fAttrs.si != null) {
          if (c0.f) shared.set(c0.fAttrs.si, { formula: c0.f, r: c0.r, c: c0.c });
          else {
            const anchor = shared.get(c0.fAttrs.si);
            if (anchor) formula = shiftFormula(anchor.formula, c0.r - anchor.r, c0.c - anchor.c);
          }
        }
        formula ??= c0.f || undefined;
        // Newer functions are stored as _xlfn.XLOOKUP etc.; show them as written in Excel.
        if (formula) formula = formula.replace(/_xlfn\./g, '');
      }
      const z = formats[c0.style] ?? 'General';
      let cell: Cell | null = null;
      switch (c0.type) {
        case 's': {
          const s = c0.v != null ? strings[Number(c0.v)] : undefined;
          if (s != null) cell = { t: 's', v: s, w: s };
          break;
        }
        case 'inlineStr': {
          const s = unescapeOoxml((c0.inline ?? []).join(''));
          cell = { t: 's', v: s, w: s };
          break;
        }
        case 'str': {
          const s = unescapeOoxml(c0.v ?? '');
          cell = { t: 's', v: s, w: s };
          break;
        }
        case 'b':
          if (c0.v != null) cell = { t: 'b', v: c0.v.trim() === '1', w: c0.v.trim() === '1' ? 'TRUE' : 'FALSE' };
          break;
        case 'e':
          if (c0.v != null) cell = { t: 'e', v: c0.v, w: c0.v };
          break;
        case 'd': {
          // ISO date: stored as the Excel serial number, like every other date.
          const ms = c0.v != null ? Date.parse(c0.v) : NaN;
          if (Number.isFinite(ms)) {
            const v = (ms - Date.UTC(1899, 11, 30)) / 86400000;
            cell = { t: 'n', v, z, w: formatNumber(v, z) };
          }
          break;
        }
        default: {
          if (c0.v != null && c0.v.trim() !== '') {
            const v = Number(c0.v);
            cell = Number.isNaN(v) ? { t: 's', v: c0.v, w: c0.v } : { t: 'n', v, z, w: formatNumber(v, z) };
          }
        }
      }
      if (!cell && formula) cell = { t: 'n' };
      if (!cell) return;
      if (formula) cell.f = formula;
      if (cell.t === 'n' && cell.z == null) cell.z = z;
      cells.set(key(c0.r, c0.c), cell);
      if (c0.r < minR) minR = c0.r;
      if (c0.r > maxR) maxR = c0.r;
      if (c0.c < minC) minC = c0.c;
      if (c0.c > maxC) maxC = c0.c;
    };

    for (const tok of tokenize(xml)) {
      if (tok.type === 'text') {
        if (capture && !(capture === 't' && inPhonetic)) buf.push(tok.text);
        continue;
      }
      if (tok.type === 'open') {
        switch (tok.name) {
          case 'dimension': {
            const [a, b] = (tok.attrs.ref ?? '').split(':');
            const s = decodeCell(a ?? ''), e = decodeCell(b ?? a ?? '');
            if (s && e) { minR = Math.min(minR, s.r); minC = Math.min(minC, s.c); maxR = Math.max(maxR, e.r); maxC = Math.max(maxC, e.c); }
            break;
          }
          case 'row': {
            const r = Number(tok.attrs.r);
            row = Number.isInteger(r) && r >= 1 && r <= MAX_ROWS ? r - 1 : row + 1;
            col = -1;
            break;
          }
          case 'c': {
            const at = tok.attrs.r ? decodeCell(tok.attrs.r) : null;
            const r = at ? at.r : Math.max(row, 0);
            const c = at ? at.c : col + 1;
            if (r >= MAX_ROWS || c >= MAX_COLS) { cur = null; break; }
            col = c;
            row = r;
            cur = { r, c, type: tok.attrs.t ?? 'n', style: Number(tok.attrs.s ?? 0) || 0 };
            if (tok.selfClosing) finish();
            break;
          }
          case 'v':
            if (cur && !tok.selfClosing) { capture = 'v'; buf = []; }
            break;
          case 'f':
            if (cur) { cur.fAttrs = tok.attrs; cur.f = ''; if (!tok.selfClosing) { capture = 'f'; buf = []; } }
            break;
          case 'is':
            if (cur && !tok.selfClosing) { inInline = true; cur.inline = []; }
            break;
          case 'rPh':
            if (!tok.selfClosing) inPhonetic++;
            break;
          case 't':
            if (inInline && !tok.selfClosing) { capture = 't'; buf = []; }
            break;
        }
        continue;
      }
      // close
      switch (tok.name) {
        case 'v': if (cur && capture === 'v') cur.v = buf.join(''); capture = null; break;
        case 'f': if (cur && capture === 'f') cur.f = buf.join(''); capture = null; break;
        case 't': if (cur?.inline && capture === 't') cur.inline.push(buf.join('')); capture = null; break;
        case 'rPh': inPhonetic = Math.max(0, inPhonetic - 1); break;
        case 'is': inInline = false; break;
        case 'c': finish(); break;
      }
    }
  }
  const range = maxR >= 0 ? { s: { r: minR, c: minC }, e: { r: maxR, c: maxC } } : null;
  return { name, range, cell: (r, c) => cells.get(key(r, c)) };
}

// ---------------------------------------------------------------------------
// Workbook
// ---------------------------------------------------------------------------

const REL_OFFICE_DOCUMENT = /\/officeDocument$/;

export function readWorkbook(data: Uint8Array): Workbook {
  const parts = unzipParts(data);

  const rootRels = readRels(parts, '');
  const workbookPath = Array.from(rootRels.values()).find(r => REL_OFFICE_DOCUMENT.test(r.type))?.target ?? 'xl/workbook.xml';
  const workbookXml = parts.get(workbookPath);
  if (!workbookXml) throw new WorkbookReadError('The file is not a valid .xlsx workbook.');
  const wbRels = readRels(parts, workbookPath);

  const sheetEntries: { name: string; path?: string }[] = [];
  for (const tok of tokenize(workbookXml)) {
    if (tok.type === 'open' && tok.name === 'sheet' && tok.attrs.name != null) {
      const relId = tok.attrs['r:id'] ?? tok.attrs.id;
      const rel = relId ? wbRels.get(relId) : undefined;
      sheetEntries.push({ name: tok.attrs.name, path: rel && /\/worksheet$/.test(rel.type) ? rel.target : undefined });
    }
  }

  const relOfType = (suffix: string) => Array.from(wbRels.values()).find(r => r.type.endsWith(suffix))?.target;
  const strings = readSharedStrings(parts.get(relOfType('/sharedStrings') ?? ''));
  const formats = readCellFormats(parts.get(relOfType('/styles') ?? ''));

  const cache = new Map<string, Sheet>();
  return {
    sheetNames: sheetEntries.map(s => s.name),
    sheet(name) {
      if (cache.has(name)) return cache.get(name);
      const entry = sheetEntries.find(s => s.name === name);
      if (!entry) return undefined;
      const sheet = readSheet(name, entry.path ? parts.get(entry.path) : undefined, strings, formats);
      cache.set(name, sheet);
      return sheet;
    },
  };
}
