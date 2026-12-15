/**
 * In-house .xlsx reading and writing (replaces SheetJS). Depends only on
 * fflate for zip, so the app carries no spreadsheet library of its own.
 */
export * from './cell-ref';
export { readWorkbook, WorkbookReadError, type Cell, type Sheet, type Workbook } from './read';
export { OutSheet, sheetFromRows, workbookParts, writeWorkbook, zipWorkbook, type OutCell } from './write';
