/** A1-style cell addresses. Rows and columns are 0-based, as in the rest of the app. */

export interface CellAddress { r: number; c: number }
export interface Range { s: CellAddress; e: CellAddress }

export const MAX_ROWS = 1_048_576;
export const MAX_COLS = 16_384;

/** 0 → "A", 25 → "Z", 26 → "AA". */
export function encodeCol(c: number): string {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** "A" → 0, "AA" → 26. */
export function decodeCol(col: string): number {
  let n = 0;
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export const encodeCell = ({ r, c }: CellAddress) => `${encodeCol(c)}${r + 1}`;

export function decodeCell(ref: string): CellAddress | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref);
  if (!m) return null;
  const c = decodeCol(m[1]), r = Number(m[2]) - 1;
  return r >= 0 && r < MAX_ROWS && c >= 0 && c < MAX_COLS ? { r, c } : null;
}

export const encodeRange = ({ s, e }: Range) => `${encodeCell(s)}:${encodeCell(e)}`;
