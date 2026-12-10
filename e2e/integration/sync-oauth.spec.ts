import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { test, expect, keychain, openSettings, openedExternally } from '../fixtures';

// Integration: sync to OneDrive (fake OAuth provider + fake Graph) and to a real
// Neuron Server, all on loopback, from the Settings window. Servers only listen in
// this process; every outbound request is made by the app (fixed-node.mjs).

const helper = async (file: string) => import(pathToFileURL(join(__dirname, '..', '..', 'tools', 'unit', 'helpers', file)).href);
const CLIENT = '11111111-2222-3333-4444-555555555555';
const fileCount = (dir: string) => existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).length : 0;

/** Set up with the store chosen, type back the recovery key, then one edit synced. */
async function setUpAndSync(row: Locator, workspace: string, store: string, count: () => number) {
  await row.getByRole('button', { name: 'Set up sync…' }).click();
  const key = row.getByLabel('Recovery key', { exact: true });
  await expect(key).toBeVisible({ timeout: 30_000 });
  const groups = (await key.innerText()).trim().split('-');
  await row.getByLabel('Last three groups of the recovery key').fill(groups.slice(-3).join('-'));
  await row.getByRole('button', { name: 'Confirm and start syncing' }).click();
  await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
  await expect(row).toContainText(store);
  const before = count();
  writeFileSync(join(workspace, 'synced-note.md'), '# A note for the remote store\n');
  await row.getByRole('button', { name: 'Sync now' }).click();
  await expect.poll(count, { timeout: 30_000 }).toBeGreaterThan(before);
  await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
}

const listed = (settings: Page) => settings.evaluate(() => (window as unknown as { electronAPI: any }).electronAPI.sync.list());

test('OneDrive from Settings: sign in through the browser, test, set up, a synced pass, sign out; no token reaches a page', async ({ app, page, workspace }) => {
  const oauth = await (await helper('fake-oauth.mjs')).startFakeOAuth();
  const graph = await (await helper('fake-graph.mjs')).startFakeGraph();
  const drive = join(workspace, '..', 'graph-drive');
  graph.drive('access-secret', drive);
  try {
    // Dev builds only: the token endpoint and the Graph API are the loopback fakes.
    await app.evaluate((_electron, value) => { process.env.NEURON_SYNC_TEST_OAUTH = value; },
      JSON.stringify({ tokenUrl: oauth.provider.tokenUrl, revokeUrl: oauth.provider.revokeUrl, apiOrigin: graph.origin }));
    const settings = await openSettings(app, page, 'sync');
    const row = settings.locator('[data-sync-row]').first();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
    await row.getByRole('radio', { name: 'OneDrive', exact: true }).check();
    const form = row.locator('[data-sync-oauth="graph"]');
    await expect(form.getByLabel('OneDrive client ID')).toHaveValue('');
    await expect(form.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    await form.getByLabel('OneDrive client ID').fill(CLIENT);
    if (!(await keychain(app)).usable) {
      await form.getByRole('button', { name: 'Sign in' }).click();
      await expect(form.getByRole('alert')).toContainText(/keychain/i);
      return;
    }
    await form.getByRole('button', { name: 'Sign in' }).click();
    // The system browser (stubbed) gets the provider's https page; the provider sends it back with a code.
    let url = '';
    await expect.poll(async () => (url = (await openedExternally(app)).find((u) => u.startsWith('https://login.microsoftonline.com/')) ?? ''), { timeout: 30_000 }).not.toBe('');
    const params: URLSearchParams = oauth.capture(url);
    expect(params.get('client_id')).toBe(CLIENT);
    const callback = `${params.get('redirect_uri')}?state=${params.get('state')}&code=code-secret`;
    expect(await app.evaluate(async (_electron, target) => (await fetch(target)).status, callback)).toBe(200);
    await expect(form.locator('[data-sync-oauth-state]')).toHaveAttribute('data-sync-oauth-state', 'signed-in', { timeout: 30_000 });
    await form.getByRole('button', { name: 'Test connection' }).click();
    await expect(form.getByRole('status')).toContainText('Connection works', { timeout: 30_000 });

    await setUpAndSync(row, workspace, 'OneDrive (app folder)', () => fileCount(join(drive, 'log')));
    const shown = [JSON.stringify(await listed(settings)), await settings.content(), await page.content()].join('\n');
    for (const secret of ['access-secret', 'refresh-secret', 'code-secret']) expect(shown).not.toContain(secret);

    // Sign out: revoked at the provider and forgotten here.
    await row.getByRole('button', { name: 'Sign out' }).click();
    await expect(row.locator('[data-sync-oauth-state]')).toHaveAttribute('data-sync-oauth-state', 'none');
    expect(oauth.revoked).toBe(true);
    await row.getByRole('button', { name: 'Turn off' }).click();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
  } finally {
    await graph.close();
    await oauth.close();
  }
});

test('Neuron Server from Settings: refused until enrolled, enrol with a one-time token, set up, a synced pass', async ({ app, page, workspace }) => {
  const { startTestServer } = await helper('neuron-server.mjs');
  const dataDir = join(workspace, '..', 'neuron-server');
  const server = await startTestServer({ dataDir });
  try {
    const settings = await openSettings(app, page, 'sync');
    const row = settings.locator('[data-sync-row]').first();
    await row.getByRole('radio', { name: 'Neuron Server' }).check();
    const form = row.locator('[data-sync-neuron]');
    await expect(form.getByLabel('Server address')).toHaveValue('');
    await form.getByLabel('Server address').fill(server.origin);
    await form.getByRole('button', { name: 'Test connection' }).click();
    if (!(await keychain(app)).usable) {
      await expect(form.getByRole('alert')).toContainText(/keychain/i, { timeout: 30_000 });
      return;
    }
    // Not enrolled yet: the server's refusal, in its exact words.
    await expect(form.getByRole('alert')).toContainText('The Neuron server did not accept this device: it is not enrolled', { timeout: 30_000 });
    await form.getByLabel('Enrolment token').fill(server.token());
    await form.getByRole('button', { name: 'Enrol this device' }).click();
    await expect(form.getByRole('status')).toContainText('This device is enrolled', { timeout: 30_000 });
    await expect(form.getByLabel('Enrolment token')).toHaveValue('');
    await form.getByRole('button', { name: 'Test connection' }).click();
    await expect(form.getByRole('status')).toContainText('Connection works', { timeout: 30_000 });

    await setUpAndSync(row, workspace, 'Neuron Server · 127.0.0.1', () => fileCount(join(dataDir, 'objects')));
    await row.getByRole('button', { name: 'Turn off' }).click();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
  } finally {
    await server.close();
  }
});
