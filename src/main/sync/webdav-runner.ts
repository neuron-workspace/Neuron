import { folderKey } from '../recentRepos';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { SecretCodec } from '../secret-storage';
import { unsafePath } from './planner';
import { StateStore } from './state-store';
import { WebDavClient, probeWebDav } from './webdav-client';
import { mirrorWebDav } from './webdav-mirror';
import { parseWebDavTarget, WebDavCredentialStore, type WebDavTarget } from './webdav-setup';
import { createWebDavWorkspace, pinMirrorRoot, type WorkspaceIODeps } from './workspace-io';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const stateSchema = z.object({
  version: z.literal(1),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.record(z.string().refine(p => !!p && !unsafePath(p)), z.object({
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    etag: z.string().regex(/^"[\x21\x23-\x7e\x80-\xff]*"$/),
  }).strict()),
}).strict();
const running = new Set<string>();

export interface WebDavRunnerDeps extends WorkspaceIODeps {
  userData: string;
  codec: SecretCodec;
  target: WebDavTarget;
  label: string;
  /** Override the transport in tests; production uses the pinned network client. */
  createClient?: (target: WebDavTarget, username: string, password: string) => WebDavClient;
}

const stateDirOf = (userData: string, key: string) => path.join(userData, 'sync', 'webdav', digest(key));

/**
 * A new setup (another server, account or confirmed pin) starts with no shared base, so files
 * that differ become conflict copies rather than overwrites. Refused while an old pass still runs.
 */
export function forgetWebDavState(userData: string, root: string): void {
  const key = folderKey(fs.realpathSync(root));
  if (running.has(key)) throw new Error('A WebDAV pass is still finishing for this workspace. Try again in a moment.');
  fs.rmSync(stateDirOf(userData, key), { recursive: true, force: true });
}

/** One configured workspace. Credentials are stored under its canonical root path. */
export class WebDavRunner {
  private readonly pin: ReturnType<typeof pinMirrorRoot>;
  private readonly workspace: ReturnType<typeof createWebDavWorkspace>;

  constructor(private readonly deps: WebDavRunnerDeps, private readonly key = folderKey(deps.root)) {
    this.pin = pinMirrorRoot(deps.root, key);
    this.workspace = createWebDavWorkspace(deps, deps.label, this.pin);
  }

  list() { return this.workspace.list(); }

  async run(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.pin.check();
    const { key } = this;
    if (running.has(key)) throw new Error('A WebDAV pass is already running for this workspace.');
    running.add(key);
    try {
      const target = parseWebDavTarget(this.deps.target);
      const credentials = new WebDavCredentialStore(this.deps.userData, this.deps.codec).get(key, target);
      if (!credentials) throw new Error('The WebDAV credentials are missing.');
      const binding = digest(JSON.stringify([target.url, target.spkiPin ?? '', credentials.username]));
      const store = new StateStore(stateDirOf(this.deps.userData, key));
      const previous = await store.read(stateSchema);
      if (previous && previous.binding !== binding) throw new Error('WebDAV state belongs to a different server or account.');
      const client = this.deps.createClient
        ? this.deps.createClient(target, credentials.username, credentials.password)
        : new WebDavClient(target.url, credentials.username, credentials.password, { spkiPin: target.spkiPin });
      const files = await mirrorWebDav(client, this.workspace, previous?.files ?? {}, this.deps.label, { signal, beforeTransfer: () => probeWebDav(client, signal) });
      signal?.throwIfAborted();
      this.pin.check();
      await store.write({ version: 1, binding, files }, stateSchema);
    } finally {
      running.delete(key);
    }
  }
}
