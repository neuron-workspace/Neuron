import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { validBoardPng } from './board-export-validation';
import { mkdirSafeSync, openSafe } from '../safe-fs';
import { resolveInside, realpathInside } from '../repoPath';
import { MEDIA_MIME } from '../file-protocol';
import { extensionOf, fileKind, isBoardImagePath } from '../../shared/file-kinds';

export const BOARD_IMAGE_LIMIT = 25 * 1024 * 1024;

/** Both drop and paste supply a rasterized image. Only main chooses the destination. */
export async function importBoardImage(repo: string, png: unknown): Promise<string | null> {
  if (!validBoardPng(png)) return null;
  const bytes = Buffer.from(png.slice(22), 'base64');
  if (bytes.length > BOARD_IMAGE_LIMIT || !bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) return null;
  const path = 'assets/' + randomUUID() + '.png';
  const fullPath = resolveInside(repo, path);
  if (!fullPath || !realpathInside(repo, fullPath)) return null;
  try {
    mkdirSafeSync(repo, join(repo, 'assets'));
    const handle = await openSafe(repo, fullPath, 'create');
    try { await handle.writeFile(bytes); } finally { await handle.close(); }
    return path;
  } catch { return null; }
}

export async function boardImageData(repo: string, path: unknown): Promise<string | null> {
  if (!isBoardImagePath(path) || fileKind(path) !== 'image') return null;
  const fullPath = resolveInside(repo, path);
  if (!fullPath || !realpathInside(repo, fullPath)) return null;
  try {
    const handle = await openSafe(repo, fullPath);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > BOARD_IMAGE_LIMIT) return null;
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > stat.size) return null;
      return `data:${MEDIA_MIME[extensionOf(path)]};base64,${bytes.subarray(0, length).toString('base64')}`;
    } finally { await handle.close(); }
  } catch { return null; }
}
