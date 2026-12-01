import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { test, expect, keychain, openSettings } from '../fixtures';

// Integration: sync Phase 1 from the Settings window, against a folder. One
// device only (two app instances per test would double the run); the engine's
// two- and three-device behaviour is in tools/sync-engine.test.mjs and
// tools/sync-wiring.test.mjs.

/** The next native folder dialog answers with `dir`, from inside main. */
async function answerFolderDialog(app: ElectronApplication, dir: string) {
  await app.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, dir);
}

/** Every byte the store holds, as text, to look for plaintext. */
function storeText(store: string): string {
  return (readdirSync(store, { recursive: true }) as string[])
    .filter((p) => statSync(join(store, p)).isFile())
    .map((p) => readFileSync(join(store, p)).toString('latin1')).join('\n');
}

test('set up sync: the recovery key must be typed back, then notes reach the folder encrypted', async ({ app, page, workspace }) => {
  const store = join(workspace, '..', 'sync-store');
  mkdirSync(store, { recursive: true });
  const settings = await openSettings(app, page, 'sync');
  const row = settings.locator('[data-sync-row]').filter({ hasText: /./ }).first();
  await expect(row).toHaveAttribute('data-sync-state', 'off');

  await answerFolderDialog(app, store);
  await row.getByRole('button', { name: 'Set up sync…' }).click();

  if (!(await keychain(app)).usable) {
    // No keychain to keep the keys: refused with the existing message, nothing set up.
    await expect(row.getByRole('alert')).toContainText(/keychain/i);
    return;
  }
  const key = row.getByLabel('Recovery key', { exact: true });
  await expect(key).toBeVisible();
  const groups = (await key.innerText()).trim().split('-');
  expect(groups.length).toBe(14);

  const confirm = row.getByLabel('Last three groups of the recovery key');
  await confirm.fill('AAAA-BBBB-CC');
  await row.getByRole('button', { name: 'Confirm and start syncing' }).click();
  await expect(row.getByRole('alert')).toContainText('does not match');
  await expect(row).toHaveAttribute('data-sync-state', 'pending');

  await confirm.fill(groups.slice(-3).join(' ').toLowerCase());
  await row.getByRole('button', { name: 'Confirm and start syncing' }).click();
  await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
  await expect(row.getByLabel('Recovery key', { exact: true })).toHaveCount(0);

  writeFileSync(join(workspace, 'sync-secret-note.md'), '# A phrase only this note has\n');
  await row.getByRole('button', { name: 'Sync now' }).click();
  await expect.poll(() => readdirSync(join(store, 'log'), { recursive: true }).length, { timeout: 30_000 }).toBeGreaterThan(1);
  await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
  const text = storeText(store);
  expect(text).not.toContain('A phrase only this note has');
  expect(text).not.toContain('sync-secret-note');
  expect(readFileSync(join(store, 'neuron-sync.json'), 'utf8')).toMatch(/"workspaceId":"[0-9a-f]{32}"/);

  // The device list: this device, which cannot remove itself here.
  await row.getByRole('button', { name: 'Devices…' }).click();
  const devices = row.locator('[data-sync-devices]');
  await expect(devices).toContainText('(this device)');
  await expect(devices.getByRole('button', { name: 'Remove…' })).toHaveCount(0);
  await devices.getByRole('button', { name: 'Close' }).click();

  // Pairing through the screens: a second known folder asks to join, both rows show the same
  // code, both confirm -- and the second folder is refused, because on one computer a workspace
  // syncs to one folder only (they would share a device log and local state).
  const second = join(workspace, '..', 'second-workspace');
  mkdirSync(second, { recursive: true });
  await app.evaluate(({ app: electronApp }, dir) => {
    const fs = process.mainModule!.require('node:fs') as typeof import('node:fs');
    const file = `${electronApp.getPath('userData')}/neuron-settings.json`;
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    s.repositories.recent = [...s.repositories.recent, dir];
    fs.writeFileSync(file, JSON.stringify(s, null, 2));
  }, second);
  await settings.getByRole('button', { name: 'Workspaces', exact: true }).click();
  await settings.getByRole('button', { name: 'Sync', exact: true }).click();
  const other = settings.locator(`[data-sync-row="${second.replace(/\\/g, '\\\\')}"]`);
  await expect(other).toHaveAttribute('data-sync-state', 'off');
  await answerFolderDialog(app, store);
  await other.getByRole('button', { name: 'Join…' }).click();
  await other.getByRole('button', { name: 'Pair with a device that already syncs' }).click();
  await expect(other.locator('[data-sync-pair-new="waiting"]')).toBeVisible();
  await row.getByRole('button', { name: 'Devices…' }).click();
  await row.locator('[data-sync-devices]').getByRole('button', { name: 'Add a device…' }).click();
  await row.locator('[data-sync-add-device]').getByRole('button', { name: 'Pair' }).click();
  // Both rows are this computer, one device identity: the joining side refuses as soon as the
  // other answers. (The real add between two devices is in tools/sync-wiring.test.mjs.)
  await expect(other.getByRole('alert')).toContainText('comes from this computer', { timeout: 15_000 });
  await other.getByRole('button', { name: 'Cancel' }).click();
  await row.locator('[data-sync-add-device]').getByRole('button', { name: 'Close' }).click();
  await row.locator('[data-sync-devices]').getByRole('button', { name: 'Close' }).click();
  // Joining it with the recovery key is refused too: a workspace syncs to one folder per computer.
  await answerFolderDialog(app, store);
  await other.getByRole('button', { name: 'Join…' }).click();
  await other.getByLabel('Recovery key to join with').fill(groups.join('-'));
  await other.getByRole('button', { name: 'Choose the sync folder and join' }).click();
  await expect(other.getByRole('alert')).toContainText('one folder per computer', { timeout: 15_000 });
  await other.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(other).toHaveAttribute('data-sync-state', 'off');

  // A pass that cannot go on says so in the workspace window too, and clears when it recovers.
  // (An ignore file that cannot be read pauses sync rather than syncing what was meant to stay.)
  mkdirSync(join(workspace, '.neuron', 'sync-ignore'), { recursive: true });
  await row.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.locator('[data-sync-notice="paused"]')).toBeVisible({ timeout: 30_000 });
  await expect(row.locator('[data-sync-status]')).toContainText('Sync paused');
  rmSync(join(workspace, '.neuron', 'sync-ignore'), { recursive: true });
  await row.getByRole('button', { name: 'Sync now' }).click();
  await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
  await expect(page.locator('[data-sync-notice]')).toHaveCount(0);

  // Turned off, the same folder can be joined again with the same key: this device resumes its log.
  await row.getByRole('button', { name: 'Turn off' }).click();
  await expect(row).toHaveAttribute('data-sync-state', 'off');
  await answerFolderDialog(app, store);
  await row.getByRole('button', { name: 'Join…' }).click();
  await row.getByLabel('Recovery key to join with').fill(groups.join('-'));
  await row.getByRole('button', { name: 'Choose the sync folder and join' }).click();
  await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
  await row.getByRole('button', { name: 'Turn off' }).click();
  await expect(row).toHaveAttribute('data-sync-state', 'off');
});

test('sync cannot be set up from a workspace window, where plugins run', async ({ page, workspace }) => {
  const results = await page.evaluate(async (dir) => {
    const sync = (window as unknown as { electronAPI: any }).electronAPI.sync;
    return [await sync.list(), await sync.setup(dir), await sync.join(dir, 'key')];
  }, workspace);
  expect(results[0]).toEqual([]);
  expect(results[1].success).toBe(false);
  expect(results[2].success).toBe(false);
});
