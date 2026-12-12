import { checkPortablePath, portableFoldKey } from '../portable-path';
import { fileKind } from '../../shared/file-kinds';
import { hasGitSegment } from '../repoPath';
import type { WorkspaceFile } from './types';

export function excluded(file: WorkspaceFile): string | null {
  const p = portableFoldKey(file.path);
  const name = p.split('/').at(-1)!;
  if (file.symlink) return 'symlink';
  if (file.size > 100 * 1024 * 1024) return 'over 100 MiB';
  if (fileKind(p) === 'blocked') return 'program or script';
  if (/^(?:\.ds_store|thumbs\.db|desktop\.ini)$/.test(name)) return 'OS metadata';
  if (name.endsWith('.tmp') || name.startsWith('~$') || name.startsWith('.~') || name.endsWith('~') || name.includes('.conflict-in-progress')) return 'temporary file';
  if (p.startsWith('.neuron/')) {
    const part = p.split('/')[1];
    // Shared with HTML views and tables; everything else under .neuron (layout.json, caches) is per device.
    if (!['styles', 'fragments', 'templates', 'views', 'manifests', 'tables', 'variables.json', 'config.json'].includes(part)) return 'per-device or unclassified .neuron state';
  }
  if (p.split('/').some((part, i) => part.startsWith('.') && !(i === 0 && part === '.neuron'))) return 'hidden path (workspace walk rule)';
  return null;
}

export function unsafePath(p: string): string | null {
  const result = checkPortablePath(p);
  if (!result.portable || result.reasons.some((r) => r.code === 'path-too-long')) return 'non-portable path';
  if (hasGitSegment(p) || p.split('/').some((s) => /^git~[0-9]+$/i.test(s))) return 'repository internals';
  return null;
}
