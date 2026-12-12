import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { z } from 'zod';
import { openSafe } from '../safe-fs';
import { IGNORE_FILE, parseIgnore } from './ignore';
import { openPlainCloudClient, type PlainCloudAuth } from './plain-cloud-auth';
import type { PlainCloudConfig } from './plain-cloud-target';
import { mirrorPlainFiles, strongMirrorTag } from './plain-mirror';
import { createWebDavWorkspace, pinMirrorRoot, type WorkspaceIODeps } from './workspace-io';
import { unsafePath } from './path-policy';
import { StateStore } from './state-store';

const stateSchema = z.object({
  connection: z.string().uuid(),
  files: z.record(z.string().refine((p) => !!p && !unsafePath(p)),
    z.object({ hash: z.string().regex(/^[\da-f]{64}$/), etag: z.string().refine(strongMirrorTag) }).strict()),
}).strict();

async function cloudIgnore(pin: ReturnType<typeof pinMirrorRoot>) {
  const { root } = pin;
  const handle = await openSafe(root, path.join(root, IGNORE_FILE), 'read', pin.identity).catch((error: NodeJS.ErrnoException) => {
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
  private readonly state: StateStore;
  private readonly pin: ReturnType<typeof pinMirrorRoot>;
  private readonly workspace: ReturnType<typeof createWebDavWorkspace>;
  constructor(private readonly auth: PlainCloudAuth, private readonly config: PlainCloudConfig, workspaceKey: string, deps: WorkspaceIODeps) {
    this.pin = pinMirrorRoot(deps.root, workspaceKey);
    this.workspace = createWebDavWorkspace(deps, config.label, this.pin);
    this.state = new StateStore(path.join(auth.userData, 'sync', 'plain-cloud', createHash('sha256').update(workspaceKey).digest('hex')));
  }

  list() { return this.workspace.list(); }

  async run(signal?: AbortSignal): Promise<void> {
    const check = () => { signal?.throwIfAborted(); this.pin.check(); };
    check();
    const previous = await this.state.read(stateSchema);
    check();
    let ignore: Awaited<ReturnType<typeof cloudIgnore>>;
    try { ignore = await cloudIgnore(this.pin); } finally { check(); }
    const client = openPlainCloudClient(this.auth, this.config);
    try {
      if (await client.open() !== this.config.folderId) throw Object.assign(new Error('The cloud folder changed. Disconnect and choose the folder again.'), { hardStop: true });
      const base = previous?.connection === this.config.connection ? previous.files : {};
      const files = await mirrorPlainFiles(client, this.workspace, base, this.config.label, { ignore, signal, check: this.pin.check });
      check();
      await this.state.write({ connection: this.config.connection, files }, stateSchema);
    } finally { client.close(); }
  }
}
