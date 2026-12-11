import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, keychain, openSettings } from '../fixtures';
// @ts-expect-error The shared fake is JavaScript.
import { startFakeWebDav } from '../../tools/unit/helpers/fake-webdav.mjs';

test('sets up WebDAV and shows mirror conflicts', async ({ app, page, workspace }) => {
  const fake = await startFakeWebDav();
  try {
    const file = join(workspace, 'webdav-note.md');
    writeFileSync(file, 'base');
    const settings = await openSettings(app, page, 'sync');
    const row = settings.locator('[data-sync-row]').first();
    await row.getByLabel('WebDAV', { exact: true }).check();
    await row.getByLabel('WebDAV URL').fill(fake.url);
    await row.getByLabel('WebDAV username').fill('user');
    await row.getByLabel('WebDAV app password').fill('password');
    await row.getByRole('button', { name: 'Connect WebDAV' }).click();
    if (!(await keychain(app)).usable) {
      await expect(row.getByRole('alert')).toContainText(/keychain/i);
      return;
    }
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
    await expect.poll(() => fake.requests.some((r: { method: string; path: string }) => r.method === 'PUT' && r.path === '/dav/webdav-note.md')).toBe(true);
    const remote = await fetch(`${fake.url}webdav-note.md`);
    const etag = remote.headers.get('etag')!;
    expect((await fetch(`${fake.url}webdav-note.md`, { method: 'PUT', headers: { 'If-Match': etag }, body: 'remote change' })).ok).toBe(true);
    writeFileSync(file, 'local change');
    await row.getByRole('button', { name: 'Sync now' }).click();
    const conflicts = row.locator('[data-sync-conflict-list]');
    await expect(conflicts).toContainText('webdav-note (conflict,', { timeout: 30_000 });
    expect(readFileSync(file, 'utf8')).toBe('local change');
    const copy = readdirSync(workspace).find(name => name.startsWith('webdav-note (conflict,') && name.includes('incoming'));
    expect(copy).toBeTruthy();
    expect(readFileSync(join(workspace, copy!), 'utf8')).toBe('remote change');
  } finally { await fake.close(); }
});
