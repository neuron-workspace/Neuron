export type PlainCloudKind = 'graph' | 'dropbox' | 'drive';
export type PlainCloudForm = { provider: { kind: PlainCloudKind; clientId: string }; folder: string; driveClientSecret?: string };
export const DROPBOX_CALLBACK = 'http://127.0.0.1:43839/callback';
export const ONEDRIVE_CALLBACK = 'http://127.0.0.1:43840/callback';
