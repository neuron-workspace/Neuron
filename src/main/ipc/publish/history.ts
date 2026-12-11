import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { folderKey } from '../../recentRepos';
import { readPrivate, writePrivate } from '../../sync/state-store';
import type { PublishTarget } from './targets';

export const kinds = ['cloudflare', 'netlify', 'vercel', 's3'] as const;
export type Kind = PublishTarget['kind'];
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const logName = (parts: string[]) => `log-${digest(parts)}.json`;
const isLog = /^log-[a-f0-9]{64}\.json$/;
type Legacy = { key: string; kind: Kind };
type Index = { aliases: Record<string, string>; legacy: Record<string, Legacy> };
const indexLimit = 16 * 1024 * 1024;
const indexSchema = z.object({
  aliases: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.string().min(1)),
  legacy: z.record(z.string().regex(isLog), z.object({ key: z.string().min(1), kind: z.enum(kinds) })),
});
const lexicalKey = (dir: string) => folderKey(dir, process.platform, p => p);

export class PublishHistory {
  constructor(private directory: string) {}

  allFiles(): string[] {
    try { return fs.readdirSync(this.directory).filter(name => isLog.test(name)).map(name => path.join(this.directory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }

  workspace(workspace: string) {
    const indexFile = path.join(this.directory, 'history-index.json');
    const saved = readPrivate(indexFile, indexLimit);
    const stored = saved === null && !fs.existsSync(indexFile) ? null : indexSchema.parse(saved);
    const aliases = new Map(Object.entries(stored?.aliases ?? {}));
    const legacy = new Map(Object.entries(stored?.legacy ?? {}));
    const lexical = lexicalKey(workspace);
    const spelling = digest(lexical);
    let resolved: string | undefined;
    try { resolved = fs.realpathSync.native(workspace); } catch { /* use the last known identity while offline */ }
    const key = resolved ? lexicalKey(resolved) : aliases.get(spelling) ?? lexical;
    let changed = false;
    if (resolved && (aliases.get(spelling) ?? lexical) !== key) {
      if (key === lexical) aliases.delete(spelling);
      else aliases.set(spelling, key);
      changed = true;
    }
    for (const candidate of new Set([workspace, resolved, key])) {
      if (!candidate) continue;
      for (const kind of kinds) {
        const name = logName([candidate, kind]);
        if (legacy.has(name) || !fs.existsSync(path.join(this.directory, name))) continue;
        legacy.set(name, { key, kind });
        changed = true;
      }
    }
    if (changed) {
      const index: Index = { aliases: Object.fromEntries(aliases), legacy: Object.fromEntries(legacy) };
      if (Buffer.byteLength(JSON.stringify(index)) > indexLimit) throw new Error('The publish history index is full.');
      writePrivate(indexFile, index);
    }
    const primary = (kind: Kind) => path.join(this.directory, logName(['workspace', key, kind]));
    const files = (kind: Kind) => [
      primary(kind),
      ...[...legacy].filter(([, entry]) => entry.key === key && entry.kind === kind)
        .map(([name]) => path.join(this.directory, name)),
    ];
    return { key, root: resolved ?? workspace, primary, files };
  }
}
