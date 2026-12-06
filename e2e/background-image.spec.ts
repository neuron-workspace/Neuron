import { test, expect, openNote } from './fixtures';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

test('image backgrounds render and the properties picker saves a relative path', async ({ page, workspace }) => {
  mkdirSync(join(workspace, 'scenes'), { recursive: true });
  writeFileSync(join(workspace, 'scenes', 'view.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64'));
  writeFileSync(join(workspace, 'scenes', 'background.mdx'), ['---', 'background: https://example.com/view.png', '---', '# Image page', '', '<Card image="view.png" title="Cover">', 'Card text', '</Card>', '', '<Callout background="view.png">', 'Callout text', '</Callout>'].join('\n'));
  await page.getByRole('button', { name: 'Refresh explorer' }).click();
  await openNote(page, 'background.mdx');
  const backdrop = page.locator('[data-background]');
  await expect(backdrop).toHaveCSS('background-image', /example.com/);
  await expect(page.locator('.mdx-card[data-image]')).toHaveCSS('background-image', /neuron-file/);
  await expect(page.locator('.callout[data-image]')).toHaveCSS('background-image', /neuron-file/);
  await page.getByRole('button', { name: 'Live', exact: true }).first().click();
  const picker = page.getByLabel('Choose background image');
  await expect(picker.locator('option', { hasText: 'scenes/view.png' })).toHaveCount(1);
  await picker.selectOption('scenes/view.png');
  await expect.poll(() => readFileSync(join(workspace, 'scenes', 'background.mdx'), 'utf8')).toContain('background: view.png');
});
