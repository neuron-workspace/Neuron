import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, keychain, openSettings } from '../fixtures';

test.use({ prepareWorkspace: async ({}, use) => use((workspace: string) => {
  writeFileSync(join(workspace, 'index.md'), '# A public note\n\n<script>alert(1)</script>\n');
  writeFileSync(join(workspace, 'private.md'), '---\npublish: true\nprivate: true\n---\nPrivate text');
}) });

test('Publish from the note menu, review the files, and unpublish one deployment', async ({ app, page, workspace }) => {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const key = new URL(req.url!, 'http://localhost').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => { requests.push(key); objects.set(key, Buffer.concat(chunks)); res.end(); });
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.statusCode = 204;
      res.end();
    } else {
      const object = objects.get(key);
      if (!object) res.statusCode = 404;
      res.end(object);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    await page.locator('[data-tree-file="index.md"]').click({ button: 'right' });
    const settings = await openSettings(app, page, 'publish', () => page.getByRole('menuitem', { name: 'Publish…' }).click());
    await expect(settings.locator('[data-publish-selection]')).toContainText('index.md');
    expect(readFileSync(join(workspace, 'index.md'), 'utf8')).toContain('publish: true');
    if (!(await keychain(app)).usable) test.skip(true, 'Publish credentials require an OS keychain');

    await settings.getByRole('button', { name: 'Add target' }).click();
    await settings.getByLabel('Provider').selectOption('s3');
    await settings.getByLabel('S3 API endpoint').fill(`http://127.0.0.1:${address.port}`);
    await settings.getByLabel('Region').fill('auto');
    await settings.getByLabel('Bucket', { exact: true }).fill('public-bucket');
    await settings.getByLabel(/^Credentials JSON/).fill('{ "accessKeyId": "PUBLISHKEY", "secretAccessKey": "fake" }');
    await settings.getByRole('button', { name: 'Save target' }).click();
    await expect(settings.getByText('Target added.')).toBeVisible();

    const preview = settings.getByRole('dialog', { name: 'Publish to S3 / R2 public bucket' });
    const previewButton = settings.getByRole('button', { name: 'Preview…' });
    await previewButton.click();
    await expect(preview.getByText('This will be public.')).toBeVisible();
    await expect(preview.locator('[data-highlighted]')).toContainText('index.html');
    await expect(preview.getByText('private.md', { exact: true })).toBeVisible();
    await preview.getByRole('button', { name: 'Cancel' }).click();
    expect(requests).toEqual([]);

    const publish = async () => {
      await previewButton.click();
      await preview.getByRole('button', { name: 'Publish', exact: true }).click();
      await expect(preview).toBeHidden();
      return settings.locator('[data-published-url]').innerText();
    };
    const first = await publish();
    const html = await (await fetch(first)).text();
    expect(html).toContain('<h1>A public note</h1>');
    expect(html).toContain('&lt;script&gt;');
    const prefix = new URL(first).pathname.replace(/index\.html$/, '');
    expect(requests.sort()).toEqual(['_headers', 'index.html', 'vercel.json'].map(file => prefix + file).sort());
    const second = await publish();
    expect(second).not.toBe(first);
    await expect(settings.locator('[data-deployment]')).toHaveCount(2);
    settings.once('dialog', dialog => { void dialog.accept(); });
    await settings.locator('[data-deployment]').filter({ hasText: first }).getByRole('button', { name: 'Unpublish' }).click();
    await expect(settings.locator('[data-deployment]')).toHaveCount(1);
    expect((await fetch(first)).status).toBe(404);
    expect((await fetch(second)).status).toBe(200);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
