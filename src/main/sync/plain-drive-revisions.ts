import { createHash } from 'node:crypto';
import { portableFoldKey } from '../portable-path';
import { childOf } from './plain-cloud-client';
import { unsafePath } from './path-policy';

export const driveDigest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digestPattern = /^[a-f0-9]{64}$/;
export const driveFolderMime = 'application/vnd.google-apps.folder';
export const driveIdPattern = /^[\w-]{1,160}$/;

type DriveProperties = { neuronDriveBase?: string; neuronDriveSha256?: string };
export type DriveItem = {
  id: string; name: string; version: string; parent: string; mime: string;
  digest?: string; tag: string; base?: string;
  replaced?: { tag: string; base?: string };
};

export function driveItem(raw: Record<string, unknown>, parent: string): DriveItem {
  const { id, name, mimeType, version, headRevisionId, sha256Checksum } = raw ?? {};
  if (typeof id !== 'string' || !driveIdPattern.test(id) || typeof name !== 'string' ||
      typeof mimeType !== 'string' || typeof version !== 'string' || !/^\d{1,32}$/.test(version)) {
    throw new Error('Invalid Google Drive listing.');
  }
  const digest = typeof sha256Checksum === 'string' && digestPattern.test(sha256Checksum) ? sha256Checksum : undefined;
  const props = raw.properties as DriveProperties | undefined;
  const predecessor = props?.neuronDriveBase ?? '';
  const recorded = props?.neuronDriveSha256;
  if (typeof recorded === 'string' && digestPattern.test(recorded) &&
      (predecessor === '' || (typeof predecessor === 'string' && digestPattern.test(predecessor)))) {
    const original = { tag: driveDigest(JSON.stringify([name, predecessor, recorded])), base: predecessor || undefined };
    if (recorded === digest) return { id, name, version, parent, mime: mimeType, digest, ...original };
    // A direct edit to the Drive object retains its place in the tree even
    // though that object's original bytes are no longer visible.
    return { id, name, version, parent, mime: mimeType, digest, tag: driveDigest(JSON.stringify([id, headRevisionId ?? version])),
      base: original.tag, replaced: original };
  }
  return { id, name, version, parent, mime: mimeType, digest, tag: driveDigest(JSON.stringify([id, headRevisionId ?? version])) };
}

function conflictPath(dir: string, name: string, key: string, used: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const stem = Array.from(dot > 0 ? name.slice(0, dot) : name).slice(0, 24).join('');
  const ext = dot > 0 ? Array.from(name.slice(dot)).slice(0, 16).join('') : '';
  const names = [`${stem} (conflict, Drive, ${key.slice(0, 12)})${ext}`, `Drive conflict ${key}${ext}`, key.slice(0, 24)];
  for (const candidate of names) {
    const path = childOf(dir, candidate);
    if (!unsafePath(path) && !used.has(portableFoldKey(path))) return path;
  }
  throw new Error('A Google Drive conflict needs a shorter or distinct file name.');
}

/**
 * Each upload extends the revision it observed. When two writers start at the
 * same revision both branches stay visible. Pick at the fork so that extending
 * a branch keeps its path even if the new revision sorts after its siblings.
 */
export function projectDriveFiles(dir: string, groups: Map<string, DriveItem[]>, occupied: Iterable<string>): Map<string, DriveItem> {
  type Revision = { tag: string; base?: string; file?: DriveItem };
  const used = new Set([...occupied, ...groups.keys()].map(portableFoldKey));
  const out = new Map<string, DriveItem>();
  for (const [path, items] of [...groups].sort(([a], [b]) => a < b ? -1 : 1)) {
    if (unsafePath(path)) continue;
    const revisions = new Map<string, Revision>();
    for (const item of items.sort((a, b) => a.id < b.id ? -1 : 1)) {
      if (!revisions.get(item.tag)?.file) revisions.set(item.tag, { tag: item.tag, base: item.base, file: item });
      if (item.replaced && !revisions.has(item.replaced.tag)) revisions.set(item.replaced.tag, item.replaced);
    }
    const roots: Revision[] = [];
    const children = new Map<string, Revision[]>();
    for (const item of [...revisions.values()].sort((a, b) => a.tag < b.tag ? -1 : 1)) {
      if (!item.base || !revisions.has(item.base)) {
        roots.push(item);
        continue;
      }
      const siblings = children.get(item.base) ?? [];
      siblings.push(item);
      children.set(item.base, siblings);
    }
    const pending = roots.map(item => ({ item, key: item.tag })).reverse();
    let visited = 0;
    let primary = true;
    while (pending.length) {
      const { item, key } = pending.pop()!;
      visited++;
      const descendants = children.get(item.tag);
      if (descendants) {
        for (let i = descendants.length - 1; i >= 0; i--) {
          const next = descendants[i];
          pending.push({ item: next, key: i === 0 ? key : next.tag });
        }
        continue;
      }
      if (!item.file) continue;
      const selected = primary ? path : conflictPath(dir, item.file.name, key, used);
      primary = false;
      used.add(portableFoldKey(selected));
      out.set(selected, item.file);
    }
    if (visited !== revisions.size) throw new Error('Invalid Google Drive revision history.');
  }
  return out;
}
