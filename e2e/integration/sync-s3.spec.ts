import { closeSync, fstatSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { test, expect, keychain, openSettings } from '../fixtures';

// Integration: sync to an S3-compatible store from the Settings window, against
// the in-process fake S3 (tools/unit/helpers/fake-s3.mjs) on loopback http. The
// planted secret must never come back: not to a page, not in a log or settings.

type FakeS3 = {
  endpoint: string; credentials: { accessKeyId: string }; flags: { ignoreIfNoneMatch: boolean };
  bucket(name: string, dir: string): unknown; close(): Promise<void>;
};
const loadFake = async (): Promise<FakeS3> => {
  const url = pathToFileURL(join(__dirname, '..', '..', 'tools', 'unit', 'helpers', 'fake-s3.mjs')).href;
  return (await import(url)).startFakeS3();
};

function treeEntries(dir: string): string[] {
  try { return readdirSync(dir, { recursive: true }); }
  catch (error) {
    const { code, path } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' && path === dir) return [];
    throw error;
  }
}

/** Every readable file under `dir` (skipping big caches and locked files), as text. */
function treeText(dir: string): string {
  const out: string[] = [];
  for (const p of treeEntries(dir)) {
    try {
      const fd = openSync(join(dir, p), 'r');
      try {
        const stat = fstatSync(fd);
        if (stat.isFile() && stat.size < 4 * 1024 * 1024) out.push(readFileSync(fd, 'latin1'));
      } finally { closeSync(fd); }
    } catch { /* locked by Chromium: not ours */ }
  }
  return out.join('\n');
}

test('S3 sync from Settings: key saved write-only, test connection, set up, a pass; the secret appears nowhere', async ({ app, page, workspace }) => {
  const fake = await loadFake();
  const output: string[] = [];
  app.process().stdout?.on('data', (d) => output.push(String(d)));
  app.process().stderr?.on('data', (d) => output.push(String(d)));
  const SECRET = `NEURON-SENTINEL-${randomBytes(12).toString('hex')}`;
  const bucketDir = join(workspace, '..', 's3-bucket');
  fake.bucket('e2e-notes', bucketDir);
  try {
    const settings = await openSettings(app, page, 'sync');
    // Everything main sends to a page from here on.
    await app.evaluate(({ BrowserWindow }) => {
      const g = globalThis as unknown as { __sent: string[] };
      g.__sent = [];
      for (const w of BrowserWindow.getAllWindows()) {
        const wc = w.webContents;
        const send = wc.send.bind(wc);
        wc.send = (channel: string, ...args: unknown[]) => { g.__sent.push(JSON.stringify([channel, ...args])); send(channel, ...args); };
      }
    });
    const row = settings.locator('[data-sync-row]').first();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
    await row.getByRole('radio', { name: 'S3-compatible' }).check();
    const s3 = row.locator('[data-sync-s3]');
    await expect(s3.getByLabel('Endpoint', { exact: true })).toHaveValue('');
    await expect(s3.getByLabel('Region', { exact: true })).toHaveValue('');
    await expect(s3.getByLabel('Bucket', { exact: true })).toHaveValue('');
    await s3.getByLabel('Endpoint', { exact: true }).fill(fake.endpoint);
    await s3.getByLabel('Region', { exact: true }).fill('us-east-1');
    await s3.getByLabel('Bucket', { exact: true }).fill('e2e-notes');

    const saveKey = async (id: string) => {
      await s3.getByLabel('Access key ID').fill(id);
      await s3.getByLabel('Secret access key').fill(SECRET);
      await s3.getByRole('button', { name: 'Save key' }).click();
    };
    await saveKey('AKIAWRONGKEY');
    if (!(await keychain(app)).usable) {
      // No keychain to keep the key: refused with the existing message, nothing saved.
      await expect(s3.getByRole('alert')).toContainText(/keychain/i);
      await expect(s3.locator('[data-sync-s3-key]')).toHaveAttribute('data-sync-s3-key', 'none');
      return;
    }
    await expect(s3.locator('[data-sync-s3-key]')).toHaveAttribute('data-sync-s3-key', 'saved');
    await expect(s3.getByLabel('Secret access key')).toHaveValue('');

    // A wrong key: the store's refusal, in clear words.
    await s3.getByRole('button', { name: 'Test connection' }).click();
    await expect(s3.getByRole('alert')).toContainText('refused this access key', { timeout: 30_000 });

    // A store that ignores conditional writes is refused by the test, with the exact text.
    await saveKey(fake.credentials.accessKeyId);
    fake.flags.ignoreIfNoneMatch = true;
    await s3.getByRole('button', { name: 'Test connection' }).click();
    await expect(s3.getByRole('alert')).toContainText('ignores conditional writes (If-None-Match)', { timeout: 30_000 });
    fake.flags.ignoreIfNoneMatch = false;
    await s3.getByRole('button', { name: 'Test connection' }).click();
    await expect(s3.getByRole('status')).toContainText('Connection works', { timeout: 30_000 });

    // Set up: the recovery key is typed back, then the workspace syncs to the bucket.
    await row.getByRole('button', { name: 'Set up sync…' }).click();
    const key = row.getByLabel('Recovery key', { exact: true });
    await expect(key).toBeVisible({ timeout: 30_000 });
    const groups = (await key.innerText()).trim().split('-');
    await row.getByLabel('Last three groups of the recovery key').fill(groups.slice(-3).join('-'));
    await row.getByRole('button', { name: 'Confirm and start syncing' }).click();
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
    await expect(row).toContainText('s3://e2e-notes/');

    writeFileSync(join(workspace, 's3-note.md'), '# A phrase only the S3 note has\n');
    await row.getByRole('button', { name: 'Sync now' }).click();
    await expect.poll(() => treeEntries(join(bucketDir, 'log')).length, { timeout: 30_000 }).toBeGreaterThan(1);
    await expect(row.locator('[data-sync-status]')).toContainText('Up to date', { timeout: 30_000 });
    expect(treeText(bucketDir)).not.toContain('A phrase only the S3 note has');

    // V12/V13: the secret is nowhere a page, a log or a settings file could hold it.
    const listed = await settings.evaluate(() => (window as unknown as { electronAPI: any }).electronAPI.sync.list());
    const status = await page.evaluate(() => (window as unknown as { electronAPI: any }).electronAPI.sync.status());
    const [userData, logs, sent] = await app.evaluate(({ app: electronApp }) => [
      electronApp.getPath('userData'), electronApp.getPath('logs'), (globalThis as unknown as { __sent: string[] }).__sent,
    ] as [string, string, string[]]);
    expect(sent.length).toBeGreaterThan(0);
    const everything = [JSON.stringify(listed), JSON.stringify(status), sent.join('\n'), await settings.content(), await page.content(),
      treeText(logs), treeText(userData), output.join('\n')].join('\n');
    expect(everything.includes(SECRET)).toBe(false);
    expect(JSON.stringify(listed)).not.toContain(fake.credentials.accessKeyId);

    await row.getByRole('button', { name: 'Turn off' }).click();
    await expect(row).toHaveAttribute('data-sync-state', 'off');
  } finally {
    await fake.close();
  }
});
