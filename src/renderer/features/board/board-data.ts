import { parseCsv, utf8Length } from '../../../shared/csv';
import { displayValue, parseDb, type DbTable } from '../../../shared/db';
import { isBoardImagePath } from '../../../shared/file-kinds';
import type { BoardObject } from './model';

export const BOARD_DATA_MAX_BYTES = 1024 * 1024;
export const BOARD_CHART_MAX_POINTS = 500;

export type ChartPoint = { label: string; value: number };

export type ChartDataResult =
  | { ok: true; points: ChartPoint[]; truncated: boolean }
  | { ok: false; error: string };

export type CardField = { label: string; value: string };

export type CardDataResult =
  | { ok: true; fields: CardField[] }
  | { ok: false; error: string; missing?: boolean };

export type FilePreview =
  | { kind: 'markdown'; lines: string[] }
  | { kind: 'table'; rows: number; columns: number }
  | { kind: 'image' }
  | { kind: 'plain'; title: string }
  | { kind: 'error'; message: string };

/** Reject read errors and files over the 1 MB board-data cap. */
export function boardDataTextError(text: unknown): string | null {
  if (typeof text !== 'string') return 'File not found or unreadable.';
  if (text.startsWith('Error:')) return 'File not found or unreadable.';
  if (utf8Length(text) > BOARD_DATA_MAX_BYTES) return 'File is larger than 1 MB.';
  return null;
}

/** Numbers only: finite numbers, or plain numeric strings. Everything else is skipped. */
export function parseNumericCell(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function columnIndex(headers: readonly string[], name: string): number {
  return headers.findIndex((header) => header === name);
}

function chartFromRows(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  xColumn: string,
  yColumn: string,
): ChartDataResult {
  const xi = columnIndex(headers, xColumn);
  const yi = columnIndex(headers, yColumn);
  if (xi < 0) return { ok: false, error: `Missing column "${xColumn}".` };
  if (yi < 0) return { ok: false, error: `Missing column "${yColumn}".` };
  const points: ChartPoint[] = [];
  let truncated = false;
  for (const row of rows) {
    const value = parseNumericCell(row[yi]);
    if (value === null) continue;
    if (points.length >= BOARD_CHART_MAX_POINTS) { truncated = true; break; }
    points.push({ label: String(row[xi] ?? ''), value });
  }
  return { ok: true, points, truncated };
}

function dbTable(text: string, fileName: string, table?: string): { ok: true; table: DbTable } | { ok: false; error: string } {
  const parsed = parseDb(text, fileName);
  if (!parsed.db) return { ok: false, error: parsed.error ?? 'Could not parse database.' };
  const ids = Object.keys(parsed.db.tables);
  if (!ids.length) return { ok: false, error: 'Database has no tables.' };
  if (table) {
    const named = parsed.db.tables[table];
    if (!named) return { ok: false, error: `Missing table "${table}".` };
    return { ok: true, table: named };
  }
  if (ids.length > 1) return { ok: false, error: `Database has several tables. Set table to one of: ${ids.join(', ')}.` };
  return { ok: true, table: parsed.db.tables[ids[0]] };
}

function chartFromDbTable(table: DbTable, xColumn: string, yColumn: string): ChartDataResult {
  const { order, properties } = table.schema;
  const byName = (name: string) => order.find((id) => properties[id]?.name === name || id === name);
  const xId = byName(xColumn);
  const yId = byName(yColumn);
  if (!xId) return { ok: false, error: `Missing column "${xColumn}".` };
  if (!yId) return { ok: false, error: `Missing column "${yColumn}".` };
  const points: ChartPoint[] = [];
  let truncated = false;
  for (const row of table.rows) {
    const value = parseNumericCell(row.values[yId]);
    if (value === null) continue;
    if (points.length >= BOARD_CHART_MAX_POINTS) { truncated = true; break; }
    const label = displayValue(properties[xId], row.values[xId]);
    points.push({ label, value });
  }
  return { ok: true, points, truncated };
}

export function chartFromCsv(text: string, xColumn: string, yColumn: string): ChartDataResult {
  const budget = boardDataTextError(text);
  if (budget) return { ok: false, error: budget };
  try {
    const csv = parseCsv(text);
    return chartFromRows(csv.headers, csv.rows, xColumn, yColumn);
  } catch {
    return { ok: false, error: 'Could not parse CSV.' };
  }
}

export function chartFromDb(text: string, fileName: string, xColumn: string, yColumn: string, table?: string): ChartDataResult {
  const budget = boardDataTextError(text);
  if (budget) return { ok: false, error: budget };
  const picked = dbTable(text, fileName, table);
  if (!picked.ok) return { ok: false, error: picked.error };
  return chartFromDbTable(picked.table, xColumn, yColumn);
}

export function chartFromPath(path: string, text: string, xColumn: string, yColumn: string, table?: string): ChartDataResult {
  if (/\.db$/i.test(path)) return chartFromDb(text, path, xColumn, yColumn, table);
  if (/\.csv$/i.test(path)) return chartFromCsv(text, xColumn, yColumn);
  return { ok: false, error: 'Chart source must be a .csv or .db file.' };
}

function pickFields(headers: readonly string[], wanted: readonly string[] | undefined): string[] {
  if (wanted && wanted.length) return wanted.slice(0, 20);
  return headers.slice(0, 20);
}

export function cardFromCsv(text: string, rowKey: string, fields?: string[]): CardDataResult {
  const budget = boardDataTextError(text);
  if (budget) return { ok: false, error: budget };
  try {
    const csv = parseCsv(text);
    if (!csv.headers.length) return { ok: false, error: 'CSV has no columns.' };
    const keyHeader = csv.headers[0];
    const row = csv.rows.find((cells) => String(cells[0] ?? '') === rowKey);
    if (!row) return { ok: false, error: 'Row not found', missing: true };
    const chosen = pickFields(csv.headers, fields);
    return {
      ok: true,
      fields: chosen.map((name) => {
        const i = columnIndex(csv.headers, name);
        return { label: name === keyHeader ? name : name, value: i < 0 ? '' : String(row[i] ?? '') };
      }),
    };
  } catch {
    return { ok: false, error: 'Could not parse CSV.' };
  }
}

export function cardFromDb(text: string, fileName: string, rowKey: string, fields?: string[], table?: string): CardDataResult {
  const budget = boardDataTextError(text);
  if (budget) return { ok: false, error: budget };
  const picked = dbTable(text, fileName, table);
  if (!picked.ok) return { ok: false, error: picked.error };
  const dbTableValue = picked.table;
  const row = dbTableValue.rows.find((item: { id: string }) => item.id === rowKey);
  if (!row) return { ok: false, error: 'Row not found', missing: true };
  const { order, properties } = dbTableValue.schema;
  const names = order.map((id: string) => properties[id].name);
  const byName = new Map(order.map((id: string) => [properties[id].name, id] as const));
  for (const id of order) byName.set(id, id);
  const chosen = pickFields(names, fields);
  return {
    ok: true,
    fields: chosen.map((name) => {
      const id = byName.get(name);
      if (!id) return { label: name, value: '' };
      return { label: properties[id].name, value: displayValue(properties[id], row.values[id]) };
    }),
  };
}

export function cardFromPath(path: string, text: string, rowKey: string, fields?: string[], table?: string): CardDataResult {
  if (/\.db$/i.test(path)) return cardFromDb(text, path, rowKey, fields, table);
  if (/\.csv$/i.test(path)) return cardFromCsv(text, rowKey, fields);
  return { ok: false, error: 'Card source must be a .csv or .db file.' };
}

export function filePreviewFrom(path: string, text: unknown, title: string): FilePreview {
  if (isBoardImagePath(path)) return { kind: 'image' };
  const budget = boardDataTextError(text);
  if (budget) return { kind: 'error', message: budget };
  const body = text as string;
  if (/\.(md|mdx)$/i.test(path)) {
    return { kind: 'markdown', lines: body.split(/\r?\n/, 6).slice(0, 6) };
  }
  if (/\.csv$/i.test(path)) {
    try {
      const csv = parseCsv(body);
      return { kind: 'table', rows: csv.rows.length, columns: csv.headers.length };
    } catch {
      return { kind: 'error', message: 'Could not parse CSV.' };
    }
  }
  if (/\.db$/i.test(path)) {
    const parsed = parseDb(body, path);
    if (!parsed.db) return { kind: 'error', message: parsed.error ?? 'Could not parse database.' };
    const tables = Object.values(parsed.db.tables);
    const rows = tables.reduce((n, table) => n + table.rows.length, 0);
    const columns = tables.reduce((n, table) => n + table.schema.order.length, 0);
    return { kind: 'table', rows, columns };
  }
  return { kind: 'plain', title };
}

/** Default chart/card used by the palette insert hook. */
export function newBoardDataObject(
  type: 'chart' | 'card',
  id: string,
  at: { x: number; y: number },
): BoardObject {
  if (type === 'chart') {
    return {
      id, type: 'chart', x: at.x, y: at.y, width: 320, height: 220,
      path: 'data.csv', chart: 'bar', xColumn: 'x', yColumn: 'y',
    };
  }
  return {
    id, type: 'card', x: at.x, y: at.y, width: 240, height: 180,
    path: 'data.csv', rowKey: '1', fields: [],
  };
}

export function isBoardDataPath(path: string): boolean {
  return /\.(csv|db)$/i.test(path);
}
