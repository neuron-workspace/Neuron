export interface ObjectStore {
  putOnce(name: string, bytes: Uint8Array): Promise<'created' | 'exists'>;
  get(name: string, maxBytes: number): Promise<Uint8Array | null>;
  list(prefix: string, startAfter?: string): Promise<string[]>;
  /** Only mailbox objects may be removed. */
  remove(name: string): Promise<void>;
  /** Optional: why a join finds no neuron-sync.json (Drive: a folder whose files this sign-in cannot see), or null. */
  missingManifest?(): Promise<string | null>;
}

export interface WorkspaceFile {
  path: string;
  size: number;
  mtimeMs: number;
  /** The B2 walk must report/skip links, never follow them. */
  symlink?: boolean;
}

/** Main implements these operations inside its save queue, with guarded paths.
 * Writes require a journal pre-image; failed capture creates a conflict copy.
 * Removes require capture and OS trash. Reads refuse links and oversized files.
 */
export interface WorkspaceIO {
  list(): Promise<WorkspaceFile[]>;
  read(path: string, maxBytes: number): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array, deviceLabel: string): Promise<{ path: string; conflict: boolean }>;
  remove(path: string): Promise<{ success: boolean }>;
}

/** Where an S3-compatible store lives. Nothing secret: safe to keep in settings. */
export interface S3StoreConfig {
  kind: 's3';
  /** Origin only, for example https://<account>.r2.cloudflarestorage.com. */
  endpoint: string;
  /** Explicit; R2 uses "auto". */
  region: string;
  bucket: string;
  /** Optional key prefix inside the bucket, ending in "/". */
  prefix?: string;
  /** Optional base64 SHA-256 of the server's SubjectPublicKeyInfo (self-hosted). */
  spkiPin?: string;
  certificatePem?: string;
}

/** Static keys only. Passed in memory to the sync process; never logged or saved here. */
export interface S3Credentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

/** A OneDrive (Graph) or Dropbox app folder. Origin overrides: loopback http only (tests). Nothing secret. */
export interface OAuthStoreConfig {
  kind: 'graph' | 'dropbox' | 'drive';
  /** The app registration's public client id the person entered (no default). Main signs in with it. */
  clientId?: string;
  apiOrigin?: string; contentOrigin?: string;
}

/** A self-hosted Neuron Server (server/). Nothing secret: the device's own key signs requests. */
export interface NeuronServerStoreConfig {
  kind: 'neuron';
  /** Origin only: https, or http to loopback. */
  endpoint: string;
  /** Optional base64 SHA-256 of the server's SubjectPublicKeyInfo. */
  spkiPin?: string;
}

/** Another device on the LAN, with its certificate and SPKI pin from pairing. */
export interface PeerConfig { host: string; port: number; deviceId: string; spki: string; certificatePem: string }

/** Peer-to-peer (P4a): the engine syncs against a local replica folder that devices copy between them. */
export interface PeerStoreConfig {
  kind: 'peer';
  /** Absolute path of this device's replica folder. */
  replica: string;
  peers: PeerConfig[];
}

/**
 * A folder path, an S3 store with its keys, an OAuth store (tokens come from main
 * on demand), a Neuron Server (signed with the device key), or a peer replica.
 */
export type StoreSpec = string | { kind: 's3'; config: S3StoreConfig; credentials: S3Credentials }
  | { kind: 'graph' | 'dropbox' | 'drive'; config: OAuthStoreConfig } | { kind: 'neuron'; config: NeuronServerStoreConfig }
  | { kind: 'peer'; config: PeerStoreConfig };

export class SyncError extends Error {
  constructor(public readonly code: 'name' | 'symlink' | 'size' | 'no-hard-links' | 'no-conditional-writes' | 'state' | 'alarm' | 'workspace' | 'wait' | 'busy', message: string) {
    super(message);
    this.name = 'SyncError';
  }
}

// One anchored expression per object kind. Numeric bounds are checked below.
export const OBJECT_NAMES = {
  manifest: /^neuron-sync\.json$/,
  device: /^devices\/[0-9a-f]{32}\.json$/,
  key: /^keys\/[1-9][0-9]{0,9}\/(?:[0-9a-f]{32}|recovery|passphrase)\.env$/,
  commit: /^log\/[0-9a-f]{32}\/[1-9][0-9]{0,15}\.c$/,
  checkpoint: /^checkpoints\/[0-9a-f]{64}\.k$/,
  blob: /^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/,
  mailbox: /^mailbox\/[0-9a-f]{32}\.m$/,
} as const;

/** The directories of the object grammar: the only ones a store listing descends into. */
export const STORE_DIRS = /^(?:devices|keys|log|checkpoints|blobs|mailbox|keys\/[1-9][0-9]{0,9}|log\/[0-9a-f]{32}|blobs\/[0-9a-f]{2})$/;

export function validObjectName(name: string): boolean {
  if (!Object.values(OBJECT_NAMES).some((re) => re.test(name))) return false;
  const parts = name.split('/');
  if (parts[0] === 'keys' && Number(parts[1]) > 2 ** 31) return false;
  if (parts[0] === 'log' && !Number.isSafeInteger(Number(parts[2].slice(0, -2)))) return false;
  return parts[0] !== 'blobs' || parts[1] === parts[2].slice(0, 2);
}

export function checkObjectName(name: string): void {
  if (!validObjectName(name)) throw new SyncError('name', 'Invalid sync object name');
}

export function checkListPrefix(prefix: string, startAfter?: string): void {
  if (!/^(?:|devices\/|keys\/(?:[1-9][0-9]{0,9}\/)?|log\/(?:[0-9a-f]{32}\/)?|checkpoints\/|blobs\/(?:[0-9a-f]{2}\/)?|mailbox\/)$/.test(prefix)
    || (prefix.startsWith('keys/') && prefix !== 'keys/' && Number(prefix.split('/')[1]) > 2 ** 31)) {
    throw new SyncError('name', 'Invalid sync listing prefix');
  }
  if (startAfter !== undefined) checkObjectName(startAfter);
}
