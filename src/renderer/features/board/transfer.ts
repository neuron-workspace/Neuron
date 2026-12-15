import { isBoardFilePath, isBoardImagePath, isBoardVideoPath } from '../../../shared/file-kinds';
import { tooLargeToOpen } from '../../../shared/file-limits';
import type { BoardObject } from './model';

type Point = Pick<BoardObject, 'x' | 'y'>;

export function workspaceObject(path: string, position: Point): BoardObject | null {
  const base = { id: crypto.randomUUID(), ...position, path, width: 180, height: 120 };
  const name = path.split('/').pop()!;
  if (isBoardImagePath(path)) return { ...base, type: 'image', alt: name };
  if (isBoardVideoPath(path)) return { ...base, type: 'video', width: 320, height: 216 };
  if (isBoardFilePath(path)) return { ...base, type: 'file', title: name, height: 72 };
  return null;
}

export function explorerDrop(payload: string, paths: ReadonlySet<string>, position: Point) {
  try {
    const row = JSON.parse(payload);
    return row?.folder === false && paths.has(row.path) ? workspaceObject(row.path, position) : null;
  } catch { return null; }
}

export async function importImage(file: File, position: Point): Promise<BoardObject | null> {
  if (tooLargeToOpen(file.size) || !isBoardImagePath(file.name)) return null;
  // Decode as an inert image in Chromium. Never forward source markup or an OS path.
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height), Math.sqrt(16_000_000 / (bitmap.width * bitmap.height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(bitmap.width * scale));
    canvas.height = Math.max(1, Math.floor(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const path = await window.electronAPI.importBoardImage(canvas.toDataURL('image/png'));
    return path ? workspaceObject(path, position) : null;
  } finally { bitmap.close(); }
}
