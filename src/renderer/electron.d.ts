export type PublishTarget =
  | { kind: 'cloudflare'; account: string; project: string }
  | { kind: 'netlify'; site: string }
  | { kind: 'vercel'; project: string; team?: string }
  | { kind: 's3'; endpoint: string; region: string; bucket: string; prefix?: string; publicBase?: string };
export interface PublishFile { path: string; size: number; sha256: string }
export interface PublishPreview {
  hash: string; files: PublishFile[]; strippedLinks: string[]; blocked: string[];
  /** Secret-scan hits and other problems; any one blocks publishing. */
  errors: string[];
  added: string[]; changed: string[]; removed: string[];
}
export interface PublishDeployment {
  kind: PublishTarget['kind']; ref: string; target: PublishTarget; url: string;
  status: 'partial' | 'complete'; publishedAt: number; fileCount: number; removable: boolean; unresolved?: boolean;
}

import type { SettingsSection } from '../shared/workspace-windows';
import type { WorkspaceEntries } from '../shared/workspace-walk';

export type { WorkspaceEntries };

export interface RepositoryInfo {
  path: string;
  name: string;
  cloud: boolean;
}

/** A workspace in a window's list: Recent in a workspace window, every known one in Settings. */
export interface RecentWorkspace extends RepositoryInfo {
  /** Its folder is not there now (moved, deleted, or on a drive that is not connected). */
  missing: boolean;
  /** Settings only: the workspace whose window opened Settings, while that window shows it. */
  isOpener: boolean;
}

/** A known workspace as the Settings window's Sync section shows it. */
export interface SyncWorkspace extends RepositoryInfo {
  missing: boolean;
  /** A window shows it now: sync runs only then. */
  open: boolean;
  /** The sync folder, or a description of the S3 store, once set up. */
  store: string | null;
  storeKind: 'folder' | 's3' | 'graph' | 'dropbox' | 'drive' | 'neuron' | 'peer' | 'webdav' | `plain-${import('../shared/plain-cloud').PlainCloudKind}` | null;
  /** An S3 access key is saved for this workspace. The key itself never comes back. */
  s3Key: boolean;
  /** The OneDrive, Dropbox or Google Drive app this workspace is signed in to. No token ever comes back. */
  oauth: { kind: OAuthTarget['kind']; clientId: string } | null;
  /** Setup made a recovery key that has not been confirmed yet. */
  pending: string | null;
  status: import('../shared/sync-status').SyncStatus | null;
  providerConflicts: string[];
}
export type SyncResult = { success: boolean; error?: string };
/** Where an S3-compatible store is. A blank endpoint means AWS, for the region typed. */
export interface S3Target { kind: 's3'; endpoint: string; region: string; bucket: string; prefix?: string; spkiPin?: string }
/** A OneDrive or Dropbox app folder or a Google Drive folder, signed in with the app's public client id (never defaulted). */
export interface OAuthTarget { kind: 'graph' | 'dropbox' | 'drive'; clientId: string }
/** A self-hosted Neuron Server: https (http only on this computer), optional certificate pin. */
export interface NeuronTarget { kind: 'neuron'; endpoint: string; spkiPin?: string }
export type StoreTarget = S3Target | OAuthTarget | NeuronTarget;

/**
 * A workspace template: a folder that gets copied into wherever the user picks.
 * Adding one means dropping a directory into `examples/` — there is no registry
 * to keep in step.
 */
export interface WorkspaceTemplate {
  id: string;
  name: string;
  description: string;
  source: string;
  noteCount: number;
}

export interface AiMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiCompleteRequest {
  /** A connector id. Main answers with that connector's stored settings; the key itself never crosses IPC. */
  provider: string;
  model?: string;
  system?: string;
  messages: AiMessage[];
}

export interface AiCompleteResult {
  success: boolean;
  text?: string;
  error?: string;
}

export interface NetRequestResult {
  success: boolean;
  status?: number;
  body?: string;
  error?: string;
}

/** Result of opening an HTMX view: ready to render, awaiting approval, or failed. */
export interface JournalEntry {
  id: string;
  relativePath: string;
  operation: 'overwrite' | 'delete';
  createdAt: number;
  originalBytes: number;
  state: 'captured' | 'skipped';
  skipReason?: 'file-too-large';
}

export type HtmxViewOpenResult =
  | { status: 'ready'; sessionId: string; url: string; partition: string; name: string }
  | {
    status: 'needs-approval'; path: string; name: string; permissions: string[]; description?: string;
    readPaths: string[]; writePaths: string[];
    /** The version this prompt shows; approve() trusts exactly this one. */
    contentHash: string;
    /** It was trusted before, and has changed since. */
    changed: boolean;
  }
  | { status: 'error'; message: string };

/** An HTML view trusted in this workspace (Workspace settings). */
export interface TrustedHtmlView {
  path: string;
  name: string;
  /** ISO time it was trusted. */
  grantedAt: string;
}

/** Whether the toolbar should be hidden for native full screen. */
export interface WindowChromeState {
  fullScreen: boolean;
}

export interface ElectronAPI {
  exportBoardPdf: (name: string, pages: string[]) => Promise<{ success: boolean; error?: string }>;
  importBoardImage: (png: string) => Promise<string | null>;
  boardImageData: (path: string) => Promise<string | null>;
  /** The host main is running on, straight from `process.platform`. */
  platform: NodeJS.Platform;
  diagnostics: {
    openLogs(): Promise<{ success: boolean; error?: string }>;
  };

  // Notes
  listNotes: () => Promise<string[]>;
  /** Every file and folder in the workspace, notes or not. */
  listEntries: () => Promise<WorkspaceEntries>;
  /** Show a workspace file in the system file manager. Never opens it. */
  revealInFolder: (relativePath: string) => Promise<{ success: boolean }>;
  /** A neuron-file:// URL for a workspace image, video or audio file ('' without a workspace). */
  fileUrl: (relativePath: string) => string;
  /** A file or folder appeared or went away. */
  onWorkspaceChanged: (callback: () => void) => () => void;
  /** The workspace watcher stopped: the system ran out of folder watches or file handles. */
  onWatchLimit: (callback: () => void) => () => void;
  /** A file's text, or a message starting "Error:" (TOO_LARGE_TO_OPEN past 25 MB for a note or document). */
  readNote: (relativePath: string) => Promise<string>;
  /**
   * Write a file. With `base` (contentHash of the version the edit was based
   * on), a file changed outside Neuron since is not written over: the answer
   * is `conflict: true` and the caller shows ExternalChangeBar.
   */
  writeNote: (relativePath: string, content: string, base?: string) => Promise<{ success: boolean; error?: string; conflict?: boolean; permissionDenied?: boolean }>;
  deleteNote: (relativePath: string) => Promise<{ success: boolean; error?: string }>;
  createSection: (relativePath: string) => Promise<{ success: boolean; error?: string }>;
  /** Rename or move a file or folder. Refuses to overwrite; moves a managed CSV's settings with it. */
  renamePath: (from: string, to: string) => Promise<{ success: boolean; error?: string }>;
  /** Write notes whose links were rewritten, each journalled on its own. */
  writeLinks: (edits: { path: string; content: string }[]) => Promise<{ success: boolean; error?: string; written?: number }>;
  getNotesDirectory: () => Promise<string | null>;
  logError: (errorData: {
    phase: 'COMPILATION' | 'RUNTIME' | 'IPC';
    error_message: string;
    stack_trace: string;
    remediation_step: string;
  }) => Promise<{ success: boolean; error?: string }>;
  /** A note or Neuron document changed on disk, or a text file (JSON, YAML, ...), which is not a note; or anything went away. */
  onNotesChanged: (callback: (event: 'add' | 'change' | 'unlink', path: string) => void) => () => void;

  publish: {
    targets(): Promise<{ success: boolean; targets?: PublishTarget[]; error?: string }>;
    saveTarget(target: PublishTarget): Promise<{ success: boolean; error?: string }>;
    deleteTarget(kind: PublishTarget['kind']): Promise<{ success: boolean; error?: string }>;
    saveToken(kind: PublishTarget['kind'], token: string, target?: Extract<PublishTarget, { kind: 's3' }>): Promise<{ success: boolean; error?: string }>;
    clearToken(kind: PublishTarget['kind']): Promise<{ success: boolean; error?: string }>;
    test(kind: PublishTarget['kind']): Promise<{ success: boolean; error?: string }>;
    /** Stages every note marked `publish: true` outside the workspace; nothing is sent. */
    preview(dir: string, kind: PublishTarget['kind'], noindex: boolean): Promise<{ success: boolean; preview?: PublishPreview; error?: string }>;
    /** Uploads exactly the confirmed preview; resolves once the publish log holds the deployment. */
    publish(dir: string, kind: PublishTarget['kind'], hash: string): Promise<{ success: boolean; url?: string; ref?: string; error?: string }>;
    unpublish(dir: string | null, kind: PublishTarget['kind'], ref: string, credential?: string): Promise<{ success: boolean; error?: string; needsCredentials?: boolean }>;
    deployments(dir: string | null): Promise<{ success: boolean; deployments?: PublishDeployment[]; damaged?: PublishTarget['kind'][]; damagedHistory?: boolean; error?: string }>;
    /** Settings: the notes a workspace window's "Publish…" named, handed over once. */
    takeSelection(): Promise<{ success: boolean; workspace?: string | null; paths?: string[] }>;
    /** Workspace windows: the notes to highlight in Settings' preview. */
    select(paths: string[]): Promise<{ success: boolean }>;
  };

  /** Setup is restricted to Settings; workspace actions use the sender's workspace. */
  sync: {
    connectPlainCloud: (dir: string, target: import('../shared/plain-cloud').PlainCloudForm) => Promise<SyncResult>;
    webDavFingerprint: (dir: string, target: { url: string }) => Promise<SyncResult & { fingerprint?: string | null }>;
    webDavSetup: (dir: string, target: { url: string; spkiPin?: string }, credentials: { username: string; password: string }) => Promise<SyncResult>;
    webDavNow: () => Promise<SyncResult>;
    onWebDavStatus: (callback: (status: import('../shared/sync-status').SyncStatus) => void) => () => void;
    /** False in a packaged build until sync's security gates pass (D39). */
    available: () => Promise<boolean>;
    /** A workspace window's own sync state, schedule interval, and disk-derived conflict count. */
    status: () => Promise<import('../shared/sync-status').SyncNoticePayload | null>;
    conflictsList: () => Promise<{ success: boolean; groups: import('../shared/sync-status').ConflictGroup[]; error?: string }>;
    conflictsCompare: (copy: string) => Promise<SyncResult & { comparison?: import('../shared/sync-status').ConflictComparison }>;
    conflictsKeepCopy: (copy: string) => Promise<SyncResult & { original?: string; copy?: string }>;
    conflictsKeepOriginal: (copy: string) => Promise<SyncResult & { original?: string | null; copy?: string }>;
    list: () => Promise<SyncWorkspace[]>;
    providerList: () => Promise<SyncWorkspace[]>;
    providerCompare: (dir: string, copy: string) => Promise<SyncResult & { comparison?: { original: string; copy: string; mine: string; theirs: string; mineHash: string; theirsHash: string } }>;
    providerResolve: (dir: string, copy: string, original: string, choice: 'mine' | 'theirs' | 'both', mineHash: string, theirsHash: string) => Promise<SyncResult>;
    /** Main asks for the folder; the recovery key comes back once, to be typed back. */
    setup: (dir: string, store?: StoreTarget) => Promise<SyncResult & { recoveryKey?: string }>;
    confirm: (dir: string, typed: string) => Promise<SyncResult>;
    cancel: (dir: string) => Promise<SyncResult>;
    join: (dir: string, recoveryKey: string, store?: StoreTarget) => Promise<SyncResult>;
    /** Write-only: main keeps the key in the keychain-wrapped credentials file. */
    s3SaveKey: (dir: string, credentials: { accessKeyId: string; secretAccessKey: string }) => Promise<SyncResult>;
    s3ClearKey: (dir: string) => Promise<SyncResult>;
    /** The setup check with the saved key; the exact refusal comes back as the error. */
    s3Test: (dir: string, s3: S3Target) => Promise<SyncResult>;
    /** Sign in through the system browser; main keeps the tokens. */
    oauthSignIn: (dir: string, oauth: OAuthTarget) => Promise<SyncResult>;
    /** Revoke (when the provider can) and forget the tokens. An `error` with success: the provider was not told. */
    oauthSignOut: (dir: string) => Promise<SyncResult>;
    /** Enrol this device with a one-time token from the server. */
    neuronEnroll: (dir: string, server: NeuronTarget, token: string) => Promise<SyncResult & { enrolled?: 'enrolled' | 'already' }>;
    /** One listing of a OneDrive, Dropbox or Neuron Server store; the exact refusal comes back as the error. */
    storeTest: (dir: string, store: OAuthTarget | NeuronTarget) => Promise<SyncResult>;
    now: (dir: string) => Promise<SyncResult>;
    approve: (dir: string, token: string) => Promise<SyncResult>;
    clearAlarm: (dir: string) => Promise<SyncResult>;
    disable: (dir: string) => Promise<SyncResult>;
    /** This device joins by comparing a code with a device that already syncs. */
    pairNew: (dir: string, action: 'start' | 'poll' | 'confirm' | 'cancel', store?: StoreTarget) => Promise<SyncResult & { state?: 'waiting' | 'cancelled' | 'compare' | 'added'; code?: string }>;
    /** The workspace's devices, from the verified registry. */
    devices: (dir: string) => Promise<SyncResult & { epoch?: number; devices?: Array<{ deviceId: string; label: string; active: boolean; self: boolean }> }>;
    /** Remove a device; every other device moves to a new key. The recovery key is checked first. */
    removeDevice: (dir: string, deviceId: string, recoveryKey: string) => Promise<SyncResult>;
    /** A device that already syncs adds a new one. */
    pairAdd: (dir: string, action: 'list' | 'accept' | 'poll' | 'approve' | 'cancel', sid?: string) => Promise<SyncResult & { requests?: Array<{ sid: string; label: string }>; state?: 'waiting' | 'compare'; code?: string; label?: string }>;
    onChanged: (callback: () => void) => () => void;
  };

  // Repository
  repository: {
    getCurrent: () => Promise<RepositoryInfo | null>;
    activity: () => Promise<{ enabled: boolean; entries: { time: string; device: string; path: string }[] }>;
    setActivity: (enabled: boolean) => Promise<{ success: boolean }>;
    writable: (relativeFile?: string) => Promise<boolean>;
    listRecent: () => Promise<RecentWorkspace[]>;
    create: () => Promise<RepositoryInfo | null>;
    open: () => Promise<RepositoryInfo | null>;
    switch: (dir: string) => Promise<{ success: boolean; error?: string; repository?: RepositoryInfo }>;
    setName: (dir: string, name: string) => Promise<{ success: boolean; repository: RepositoryInfo }>;
    remove: (dir: string) => Promise<{ success: boolean; clearedActive: boolean }>;
    reveal: (dir: string) => Promise<{ success: boolean }>;
    onChanged: (callback: (repo: RepositoryInfo | null) => void) => () => void;
  };

  templates: {
    list: () => Promise<WorkspaceTemplate[]>;
    /** null if the user cancelled the folder picker. */
    create: (templateId: string) => Promise<{ repository?: RepositoryInfo; error?: string } | null>;
  };

  // Window controls
  windowControls: {
    setOverlayColors: (colors: { color: string; symbolColor: string }) => Promise<void>;
    openPage: (section: SettingsSection) => Promise<{ success: boolean }>;
    /** Settings is already open and another window asked for this section. Validate before use. */
    onShowSection: (callback: (section: string) => void) => () => void;
    openerWorkspace: () => Promise<RepositoryInfo | null>;
    onMenuCommand: (callback: (command: string) => void) => () => void;
    chromeState: () => Promise<WindowChromeState>;
    toggleFullScreen: () => Promise<void>;
    onChromeStateChanged: (callback: (state: WindowChromeState) => void) => () => void;
  };

  // Settings
  settings: {
    get: <T = unknown>(key: string) => Promise<T | null>;
    /** `success: false` with a plain `error` when the value is refused or the settings file could not be written. */
    set: (key: string, value: unknown) => Promise<{ success: boolean; error?: string }>;
    onChanged: (callback: (key: string) => void) => () => void;
    /** Store a secret in the main process. There is no getter, deliberately. */
    setSecret: (scope: string, field: string, value: string) => Promise<{ success: boolean; error?: string }>;
    hasSecret: (scope: string, field: string) => Promise<boolean>;
  };

  // Privileged plugin capabilities
  ai: {
    complete: (request: AiCompleteRequest) => Promise<AiCompleteResult>;
  };
  net: {
    request: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => Promise<NetRequestResult>;
  };
  terminal: {
    /**
     * Attach to the terminal named by `key`, starting a shell if it has none.
     * The same key returns the same shell; a new key is a new terminal.
     */
    spawn: (opts: { cols?: number; rows?: number; key?: string }) => Promise<number>;
    history: (id: number) => Promise<string>;
    write: (id: number, data: string) => Promise<void>;
    resize: (id: number, cols: number, rows: number) => Promise<void>;
    /** ConPTY details on Windows, for xterm's `windowsPty` option; null elsewhere. */
    windowsPty: () => Promise<{ backend: 'conpty'; buildNumber: number } | null>;
    kill: (id: number) => Promise<void>;
    onData: (callback: (id: number, data: string) => void) => () => void;
    onExit: (callback: (id: number, exitCode: number) => void) => () => void;
  };
  htmxViews: {
    open: (relativePath: string, theme?: 'light' | 'dark') => Promise<HtmxViewOpenResult>;
    /** Trust the version the prompt showed. `changed` when it changed in between. */
    approve: (relativePath: string, contentHash: string) => Promise<{ success: boolean; error?: string; changed?: boolean }>;
    close: (sessionId: string) => Promise<{ success: boolean }>;
    /** Stop trusting a view: forgets it and stops a running session. */
    resetApproval: (relativePath: string) => Promise<{ success: boolean }>;
    listTrusted: () => Promise<{ success: boolean; views: TrustedHtmlView[] }>;
    onTrustChanged: (callback: (relativePath: string) => void) => () => void;
  };
  journal: {
    list: (relativePath?: string) => Promise<JournalEntry[]>;
    restore: (entryId: string) => Promise<{ success: boolean; error?: string }>;
  };
  cookies: {
    importChrome: (domain: string) => Promise<{ success: boolean; imported?: number; skipped?: number; error?: string }>;
  };
}


declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
