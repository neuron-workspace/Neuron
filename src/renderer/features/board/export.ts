import { NEW_TABLE_DIALECT, serializeCsv } from '../../../shared/csv';
import type { BoardDoc, BoardObject } from './model';

export function orderedFrames(doc: BoardDoc): BoardObject[] {
  const objects = new Map(doc.objects.map(o => [o.id, o]));
  return doc.frameOrder.map(id => objects.get(id)!).filter(Boolean);
}

// Spreadsheet programs may interpret a cell as a formula even after whitespace.
function safeCell(value: string): string {
  return /^[\t\r\n]/.test(value) || /^[\s\u0000-\u001f]*[=+\-@]/.test(value) ? "'" + value : value;
}

export function boardTextCsv(doc: BoardDoc): string {
  const rows = doc.objects.filter(o => o.type !== 'stroke').map(o => [o.type, String(o.type === 'frame' ? o.title : o.type === 'image' ? o.alt : o.text)]);
  rows.push(...doc.connectors.map(c => ['connector', c.label]));
  return serializeCsv(['type', 'text'], rows.map(row => row.map(safeCell)), NEW_TABLE_DIALECT);
}

export function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
