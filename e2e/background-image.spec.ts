import { test, expect, openNote } from './fixtures';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const localBackground = /^url\("neuron-file:\/\/[^"]+"\)$/;

test('image backgrounds preserve theme colors and stay hidden in properties', async ({ page, workspace }) => {
  mkdirSync(join(workspace, 'scenes'), { recursive: true });
  writeFileSync(join(workspace, 'scenes', 'view.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64'));
  writeFileSync(join(workspace, 'scenes', 'background.mdx'), ['---', 'background: https://example.com/view.png', 'status: Draft', '---', '# Image page', '', '<Card image="view.png" title="Cover">', 'Card text', '</Card>', '', '<Callout background="view.png">', 'Callout text', '</Callout>'].join('\n'));
  await page.getByRole('button', { name: 'Refresh explorer' }).click();
  await openNote(page, 'background.mdx');
  const backdrop = page.locator('[data-background]');
  await expect(backdrop).toHaveCSS('background-image', 'url("https://example.com/view.png")');
  await expect(page.locator('.mdx-card[data-image]')).toHaveCSS('background-image', localBackground);
  await expect(page.locator('.callout[data-image]')).toHaveCSS('background-image', localBackground);
  const article = backdrop.locator('article');
  await expect(article).toHaveCSS('backdrop-filter', 'none');
  const column = backdrop.locator('.reading-column');
  await expect(backdrop).toHaveCSS('background-attachment', 'fixed');
  await expect(backdrop).toHaveCSS('background-size', 'cover');
  await expect(column).toHaveCSS('padding', '24px');
  await expect(column).toHaveCSS('border-top-style', 'solid');
  expect(parseFloat(await column.evaluate((el) => getComputedStyle(el).borderTopWidth))).toBeCloseTo(1, 0);
  expect(await column.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  await page.getByLabel('View mode').first().click(); await page.getByRole('menuitemcheckbox', { name: ('live').charAt(0).toUpperCase() + ('live').slice(1), exact: true }).click();
  const props = page.getByRole('region', { name: 'Document properties', exact: true });
  await expect(props.getByText('background', { exact: true })).toHaveCount(0);
  await props.getByRole('button', { name: 'Status', exact: true }).filter({ hasText: 'Draft' }).click();
  await props.getByRole('textbox', { name: 'Status' }).fill('Done');
  await props.getByRole('textbox', { name: 'Status' }).press('Enter');
  await expect.poll(() => readFileSync(join(workspace, 'scenes', 'background.mdx'), 'utf8')).toContain('status: Done');
  expect(readFileSync(join(workspace, 'scenes', 'background.mdx'), 'utf8')).toContain('background: https://example.com/view.png');
});

test('layout-only frontmatter leaves no empty properties wrapper', async ({ page, workspace }) => {
  writeFileSync(join(workspace, 'layout-only.mdx'), '---\nbackground: image.png\nfullWidth: true\n---\n# Getting started\n');
  await page.getByRole('button', { name: 'Refresh explorer' }).click();
  await openNote(page, 'layout-only.mdx');
  const wrapper = page.locator('.preview-prose.mx-auto.mb-2');
  await expect(wrapper).toHaveCount(0);
  await page.getByLabel('View mode').first().click(); await page.getByRole('menuitemcheckbox', { name: ('live').charAt(0).toUpperCase() + ('live').slice(1), exact: true }).click();
  await expect(wrapper).toHaveCount(0);
});

test('page menu sets background image from workspace picker and toggles full width', async ({ page, workspace }) => {
  mkdirSync(join(workspace, 'assets'), { recursive: true });
  writeFileSync(join(workspace, 'assets', 'hero.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64'));
  writeFileSync(join(workspace, 'page-menu-note.mdx'), '# Page Menu\n\nBody text.\n');
  await page.getByRole('button', { name: 'Refresh explorer' }).click();
  await openNote(page, 'page-menu-note.mdx');

  const [fwBox, vmBox, pmBox] = await Promise.all([
    page.getByLabel('Full width').first().boundingBox(),
    page.getByLabel('View mode').first().boundingBox(),
    page.getByLabel('Page menu').first().boundingBox(),
  ]);
  expect(fwBox!.x).toBeLessThan(vmBox!.x);
  expect(vmBox!.x).toBeLessThan(pmBox!.x);
  expect(Math.abs(fwBox!.height - pmBox!.height)).toBeLessThanOrEqual(1);

  await page.getByLabel('Page menu').first().click();
  await page.getByRole('menuitemcheckbox', { name: 'Full width' }).click();
  await expect.poll(() => readFileSync(join(workspace, 'page-menu-note.mdx'), 'utf8')).toContain('fullWidth: true');

  await page.getByLabel('Page menu').first().click();
  await page.getByRole('menuitem', { name: 'Background image…' }).click();
  await page.getByLabel('Choose background image').selectOption('assets/hero.png');
  await expect(page.getByLabel('Background image path or URL')).toHaveValue('assets/hero.png');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => readFileSync(join(workspace, 'page-menu-note.mdx'), 'utf8')).toContain('background: assets/hero.png');
  await expect(page.locator('[data-background]')).toHaveCSS('background-image', localBackground);
});
