import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { z } from 'zod';
import { openSafe } from '../safe-fs';
import { IGNORE_FILE, parseIgnore } from './ignore';
import { openPlainCloudClient, type PlainCloudAuth } from './plain-cloud-auth';
import type { PlainCloudConfig } from './plain-cloud-target';
import { mirrorPlainFiles, strongMirrorTag, type MirrorWorkspace } from './plain-mirror';
import { unsafePath } from './path-policy';
import { StateStore } from './state-store';

const stateSchema = z.object({
  connection: z.string().uuid(),
  files: z.record(z.string().refine((p) => !!p && !unsafePath(p)),
    z.object({ hash: z.string().regex(/^[\da-f]{64}$/), etag: z.string().refine(strongMirrorTag) }).strict()),
}).strict();

async function cloudIgnore(root: string) {
  const handle = await openSafe(root, path.join(root, IGNORE_FILE)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const limit = 64 * 1024;
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (after.size !== bytesRead || bytesRead > limit) throw new Error('Check the sync-ignore file before connecting this folder.');
    const ignore = parseIgnore(buffer.subarray(0, bytesRead).toString('utf8'));
    if (ignore.dropped) throw new Error('Fix the invalid entries in .neuron/sync-ignore before connecting this folder.');
    return ignore.match;
  } finally { await handle.close(); }
}

export class PlainCloudRunner {
  private stopped = false;
  private active?: Promise<void>;
  private readonly state: StateStore;
  constructor(private readonly auth: PlainCloudAuth, private readonly config: PlainCloudConfig, private readonly root: string,
    workspaceKey: string, private readonly workspace: MirrorWorkspace) {
    this.state = new StateStore(path.join(auth.userData, 'sync', 'plain-cloud', createHash('sha256').update(workspaceKey).digest('hex')));
  }

  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.active ??= this.pass().finally(() => { this.active = undefined; });
  }

  stop(): Promise<void> {
    this.stopped = true;
    return this.active?.catch(() => {}) ?? Promise.resolve();
  }

  private async pass(): Promise<void> {
    const previous = await this.state.read(stateSchema);
    const ignore = await cloudIgnore(this.root);
    if (this.stopped) return;
    const client = openPlainCloudClient(this.auth, this.config);
    try {
      if (await client.open() !== this.config.folderId) throw Object.assign(new Error('The cloud folder changed. Disconnect and choose the folder again.'), { hardStop: true });
      const base = previous?.connection === this.config.connection ? previous.files : {};
      const files = await mirrorPlainFiles(client, this.workspace, base, this.config.label, { ignore, cancelled: () => this.stopped });
      if (!this.stopped) await this.state.write({ connection: this.config.connection, files }, stateSchema);
    } finally { client.close(); }
  }
}
