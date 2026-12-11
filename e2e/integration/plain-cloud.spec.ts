import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, expect, keychain, openedExternally, openSettings } from '../fixtures';

const FOLDER = '/Shared/Notes';
const APP_KEY = 'neuronabc123';
const LOCAL = '# Written on this computer\n';
const REMOTE = '# Written in the shared folder\n';
const UPDATED = '# Updated on this computer\n';
type Mode = 'add' | { '.tag': 'update'; update: string };

/** Only the selected Dropbox folder exists, and updates must match its revision. */
async function fakeDropbox(token: string) {
  const files = new Map([['Remote.md', { content: REMOTE, rev: '000000000001' }]]);
  const uploads: Array<{ name: string; mode: Mode }> = [];
  let version = 1;
  const server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) return json(401, {});
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    let arg: { path: string; mode: Mode; autorename: boolean; strict_conflict: boolean };
    try { arg = JSON.parse(String(req.headers['dropbox-api-arg'] ?? (body || '{}'))); }
    catch { return json(400, { error_summary: 'invalid_arguments' }); }
    const missing = () => json(409, { error_summary: 'path/not_found' });
    if (req.url === '/2/files/get_metadata') {
      return arg.path === FOLDER ? json(200, { '.tag': 'folder', id: 'id:e2e-shared-notes' }) : missing();
    }
    if (req.url === '/2/files/list_folder') {
      return arg.path === FOLDER
        ? json(200, { entries: [...files.keys()].map(name => ({ '.tag': 'file', name })), has_more: false })
        : missing();
    }
    const name = arg.path?.startsWith(FOLDER + '/') ? arg.path.slice(FOLDER.length + 1) : '';
    if (!name || name.includes('/')) return missing();
    const old = files.get(name);
    if (req.url === '/2/files/download') {
      return old ? res.writeHead(200, { 'Dropbox-API-Result': JSON.stringify({ rev: old.rev }) }).end(old.content) : missing();
    }
    if (req.url === '/2/files/upload') {
      if (arg.autorename !== false || arg.strict_conflict !== true) return json(400, { error_summary: 'invalid_arguments' });
      const allowed = arg.mode === 'add' ? !old : arg.mode?.['.tag'] === 'update' && !!old && old.rev === arg.mode.update;
      if (!allowed) return json(409, { error_summary: 'path/conflict/file' });
      uploads.push({ name, mode: arg.mode });
      const rev = (++version).toString(16).padStart(12, '0');
      files.set(name, { rev, content: body });
      return json(200, { rev });
    }
    return json(404, {});
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Dropbox test server could not start.');
  const close = () => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return { close, files, uploads, origin: `http://127.0.0.1:${address.port}` };
}

test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  writeFileSync(join(dir, 'Local.md'), LOCAL);
}) });

test('mirrors readable files through a Dropbox folder connected from Settings', async ({ app, page, workspace }) => {
  const { startFakeOAuth } = await import(pathToFileURL(join(__dirname, '..', '..', 'tools', 'unit', 'helpers', 'fake-oauth.mjs')).href);
  const oauth = await startFakeOAuth();
  const dropbox = await fakeDropbox(oauth.accessToken);
  try {
    await app.evaluate((_electron, value) => { process.env.NEURON_SYNC_TEST_OAUTH = value; }, JSON.stringify({
      tokenUrl: oauth.provider.tokenUrl, revokeUrl: oauth.provider.revokeUrl, apiOrigin: dropbox.origin, contentOrigin: dropbox.origin,
    }));
    const settings = await openSettings(app, page, 'sync');
    const row = settings.locator('[data-sync-row]').first();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
    await row.getByRole('radio', { name: 'Dropbox folder', exact: true }).check();
    await row.getByLabel('Dropbox app key', { exact: true }).fill(APP_KEY);
    await row.getByLabel('Dropbox folder path', { exact: true }).fill(FOLDER);
    await row.getByRole('button', { name: 'Connect Dropbox', exact: true }).click();
    if (!(await keychain(app)).usable) {
      await expect(row.getByRole('alert')).toContainText(/keychain/i);
      return;
    }

    let authUrl = '';
    await expect.poll(async () => {
      authUrl = (await openedExternally(app)).find(url => url.startsWith('https://www.dropbox.com/oauth2/authorize?')) ?? '';
      return authUrl;
    }, { timeout: 30_000 }).not.toBe('');
    const params: URLSearchParams = oauth.capture(authUrl);
    expect(params.get('client_id')).toBe(APP_KEY);
    expect(params.get('code_challenge_method')).toBe('S256');
    const callback = new URL(params.get('redirect_uri')!);
    callback.searchParams.set('state', params.get('state')!);
    callback.searchParams.set('code', 'code-secret');
    expect(await app.evaluate(async (_electron, url) => (await fetch(url)).status, callback.href)).toBe(200);

    const remotePath = join(workspace, 'Remote.md');
    await expect.poll(() => existsSync(remotePath) && readFileSync(remotePath, 'utf8'), { timeout: 30_000 }).toBe(REMOTE);
    await expect.poll(() => dropbox.files.get('Local.md')?.content).toBe(LOCAL);
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date');
    expect(dropbox.uploads).toContainEqual({ name: 'Local.md', mode: 'add' });
    const before = dropbox.files.get('Local.md')!;
    writeFileSync(join(workspace, 'Local.md'), UPDATED);
    await row.getByRole('button', { name: 'Sync now', exact: true }).click();
    await expect.poll(() => dropbox.files.get('Local.md')?.content, { timeout: 30_000 }).toBe(UPDATED);
    expect(dropbox.uploads).toContainEqual({ name: 'Local.md', mode: { '.tag': 'update', update: before.rev } });
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date');

    const listed = await settings.evaluate(() => (window as unknown as { electronAPI: { sync: { list(): Promise<unknown> } } }).electronAPI.sync.list());
    const visible = [JSON.stringify(listed), await settings.content(), await page.content()].join('\n');
    for (const secret of [oauth.accessToken, oauth.refreshToken, 'code-secret']) expect(visible).not.toContain(secret);
    await row.getByRole('button', { name: 'Turn off', exact: true }).click();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
    await expect.poll(() => oauth.revoked).toBe(true);
    expect(readFileSync(remotePath, 'utf8')).toBe(REMOTE);
    expect(dropbox.files.get('Local.md')?.content).toBe(UPDATED);
  } finally {
    await dropbox.close();
    await oauth.close();
  }
});

test('syncs a Google Drive folder through Settings and keeps both versions of a concurrent edit', async ({ app, page, workspace }) => {
  const helper = (name: string) => pathToFileURL(join(__dirname, '..', '..', 'tools', 'unit', 'helpers', name)).href;
  const { startFakeOAuth } = await import(helper('fake-oauth.mjs'));
  const { startFakePlainDrive } = await import(helper('fake-plain-drive.mjs'));
  const oauth = await startFakeOAuth();
  oauth.clientId = '1234-neurone2e.apps.googleusercontent.com';
  oauth.clientSecret = randomUUID();
  const drive = await startFakePlainDrive({ token: oauth.accessToken });
  const original = drive.add('Remote.md', REMOTE);
  const external = '# A simultaneous edit in Drive\n';
  const remotePath = join(workspace, 'Remote.md');
  const localPath = join(workspace, 'Local.md');
  try {
    await app.evaluate((_electron, value) => { process.env.NEURON_SYNC_TEST_OAUTH = value; }, JSON.stringify({
      tokenUrl: oauth.provider.tokenUrl, revokeUrl: oauth.provider.revokeUrl, apiOrigin: drive.origin,
    }));
    const settings = await openSettings(app, page, 'sync');
    const row = settings.locator('[data-sync-row]').first();
    await row.getByRole('radio', { name: 'Google Drive folder', exact: true }).check();
    await row.getByLabel('Google Drive client ID', { exact: true }).fill(oauth.clientId);
    await row.getByLabel('Google Drive folder link or ID', { exact: true }).fill(drive.root);
    await row.getByLabel('Google Drive Desktop app client secret (if required)', { exact: true }).fill(oauth.clientSecret);
    await row.getByRole('button', { name: 'Connect Google Drive', exact: true }).click();
    if (!(await keychain(app)).usable) {
      await expect(row.getByRole('alert')).toContainText(/keychain/i);
      return;
    }
    let authUrl = '';
    await expect.poll(async () => {
      authUrl = (await openedExternally(app)).find(url => url.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')) ?? '';
      return authUrl;
    }, { timeout: 30_000 }).not.toBe('');
    const params: URLSearchParams = oauth.capture(authUrl);
    expect(params.get('scope')).toBe('https://www.googleapis.com/auth/drive');
    expect(params.get('client_secret')).toBeNull();
    expect(params.get('code_challenge_method')).toBe('S256');
    const callback = new URL(params.get('redirect_uri')!);
    callback.searchParams.set('state', params.get('state')!);
    callback.searchParams.set('code', 'code-secret');
    expect(await app.evaluate(async (_electron, url) => (await fetch(url)).status, callback.href)).toBe(200);

    await expect.poll(() => existsSync(remotePath) && readFileSync(remotePath, 'utf8'), { timeout: 30_000 }).toBe(REMOTE);
    await expect.poll(() => [...drive.files.values()].some(file => file.name === 'Local.md' && file.data.toString() === LOCAL)).toBe(true);
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date');
    drive.beforeCreate = (meta: { name: string }) => {
      if (meta.name === 'Remote.md') { drive.edit(original, external); drive.beforeCreate = null; }
    };
    writeFileSync(remotePath, UPDATED);
    await row.getByRole('button', { name: 'Sync now', exact: true }).click();
    await expect.poll(() => [...drive.files.values()].some(file => file.name === 'Remote.md' && file.data.toString() === UPDATED), { timeout: 30_000 }).toBe(true);
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date');
    await row.getByRole('button', { name: 'Sync now', exact: true }).click();
    await expect.poll(() => readdirSync(workspace).filter(name => name === 'Remote.md' || name.startsWith('Remote (conflict, Drive,')).map(name => readFileSync(join(workspace, name), 'utf8')).sort(), { timeout: 30_000 })
      .toEqual([external, UPDATED].sort());
    expect(drive.files.get(original).data.toString()).toBe(external);
    expect(readFileSync(localPath, 'utf8')).toBe(LOCAL);
    expect(drive.requests.every(({ method }: { method: string }) => method === 'GET' || method === 'POST')).toBe(true);
    const listed = await settings.evaluate(() => (window as unknown as { electronAPI: { sync: { list(): Promise<unknown> } } }).electronAPI.sync.list());
    const visible = [JSON.stringify(listed), await settings.content(), await page.content(), authUrl].join('\n');
    for (const credential of [oauth.accessToken, oauth.refreshToken, oauth.clientSecret]) expect(visible).not.toContain(credential);
    await row.getByRole('button', { name: 'Turn off', exact: true }).click();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
    await expect.poll(() => oauth.revoked).toBe(true);
    expect(drive.files.size).toBe(3);
  } finally {
    await drive.close();
    await oauth.close();
  }
});

test('opens provider-specific sharing steps and reveals the active folder', async ({ app, page, workspace }) => {
  await app.evaluate(({ shell }) => {
    const state = globalThis as { __revealedWorkspace?: string };
    shell.showItemInFolder = (path: string) => { state.__revealedWorkspace = path; };
  });
  await page.getByRole('button', { name: 'Workspace menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Share…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /^Share / });
  await expect(dialog).toBeVisible();
  const provider = dialog.getByRole('combobox', { name: 'Folder provider' });
  await provider.selectOption({ label: 'Dropbox' });
  await expect(dialog.getByText(/Open the workspace folder in Dropbox/)).toContainText('Can edit or Can view');
  await dialog.getByRole('button', { name: 'Show local folder', exact: true }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __revealedWorkspace?: string }).__revealedWorkspace)).toBe(workspace);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toBeHidden();
});
