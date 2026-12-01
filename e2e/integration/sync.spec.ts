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
