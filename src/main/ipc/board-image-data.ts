import { openSafe } from '../safe-fs';
import { resolveInside, realpathInside } from '../repoPath';
import { MEDIA_MIME } from '../file-protocol';
import { extensionOf, fileKind, isBoardImagePath } from '../../shared/file-kinds';

export const BOARD_IMAGE_LIMIT = 25 * 1024 * 1024;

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
