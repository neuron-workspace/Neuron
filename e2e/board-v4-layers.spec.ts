import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, openNote } from './fixtures';

const name = 'Layers.board';
const sticker = '.neuron/stickers/star.png';
const initial = {
  format: 'neuron-board', version: 2, frameOrder: [],
  objects: ['First', 'Second'].map((text, i) => ({
    id: text, type: 'sticky', text, fill: '#fff0a6', x: 120 + 240 * i, y: 100, width: 120, height: 80,
  })),
  connectors: [{ id: 'line', from: { objectId: 'First', side: 'right' }, to: { objectId: 'Second', side: 'left' },
    start: 'none', end: 'none', color: '#123456', dashed: true, label: '' }],
};
const read = (dir: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'));

test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  writeFileSync(join(dir, name), JSON.stringify(initial));
  writeFileSync(join(dir, 'Other.board'), JSON.stringify({ ...initial, objects: [], connectors: [] }));
  mkdirSync(join(dir, '.neuron/stickers'), { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=', 'base64');
  writeFileSync(join(dir, sticker), png);
  writeFileSync(join(dir, 'outside.png'), png);
  writeFileSync(join(dir, '.neuron/stickers/readme.txt'), 'Not an image');
}) });

test('manages layers and excludes hidden objects and their connectors from PNG bounds', async ({ page, app, workspace }) => {
  const output = join(workspace, 'Layers.png');
  await app.evaluate(({ BrowserWindow }, path) => {
    BrowserWindow.getAllWindows()[0].webContents.session.on('will-download', (_, item) => item.setSavePath(path));
  }, output);
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const layers = surface.getByRole('button', { name: 'Layers', exact: true });
  const panel = page.getByRole('dialog', { name: 'Board layers' });
  const add = panel.getByRole('button', { name: 'Add layer' });
  await layers.click();
  await add.click();
  const input = panel.getByLabel('Rename Layer 1');
  await input.fill('Draft');
  await input.press('Enter');
  await add.click();
  await panel.getByLabel('Move up Draft').click();
  await expect.poll(() => read(workspace).layers?.[0].name).toBe('Draft');
  await page.keyboard.press('Escape');
  const second = surface.locator('[data-board-object="Second"]');
  await second.click();
  await surface.getByLabel('Move selection to layer').selectOption({ label: 'Draft' });
  await expect.poll(() => read(workspace).objects[1].layerId).toBe(read(workspace).layers[0].id);
  await layers.click();
  await panel.getByLabel('Hide Draft').click();
  await page.keyboard.press('Escape');
  await expect(second).toHaveCount(0);
  await expect(surface.locator('svg[aria-label="Connectors"] path')).toHaveCount(0);
  await surface.getByRole('button', { name: 'Export board PNG' }).click();
  await expect(() => {
    const png = readFileSync(output);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([120, 80]);
  }).toPass({ timeout: 10_000 });
  await layers.click();
  await panel.getByLabel('Delete layer Draft').click();
  await page.keyboard.press('Escape');
  await expect(second).toBeVisible();
  await expect.poll(() => read(workspace).objects[1].layerId).toBeUndefined();
  await surface.getByLabel('Undo', { exact: true }).click();
  await expect(second).toHaveCount(0);
  await expect.poll(() => read(workspace).layers.length).toBe(2);
});

test('locked objects resist drag, eraser and select-all deletion', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const layers = surface.getByRole('button', { name: 'Layers', exact: true });
  await layers.click();
  await page.getByRole('button', { name: 'Add layer' }).click();
  await page.keyboard.press('Escape');
  const first = surface.locator('[data-board-object="First"]');
  await first.click();
  await surface.getByLabel('Move selection to layer').selectOption({ label: 'Layer 1' });
  await layers.click();
  await page.getByLabel('Lock Layer 1', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(first).toHaveAttribute('aria-pressed', 'false');
  const box = (await first.boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 50, { steps: 5 });
  await page.mouse.up();
  expect(await first.boundingBox()).toEqual(box);
  await surface.getByLabel('Object eraser').click();
  await page.mouse.click(box.x + 40, box.y + 40);
  await expect(first).toBeVisible();
  const canvas = surface.getByLabel('Board canvas');
  await canvas.press('ControlOrMeta+a');
  await canvas.press('Delete');
  await expect.poll(() => read(workspace).objects).toMatchObject([{ id: 'First', x: 120, y: 100 }]);
});

test('saves and reopens a dotted width-4 connector', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const line = surface.locator('svg[aria-label="Connectors"] path').last();
  await expect(line).toHaveAttribute('stroke-dasharray', '8 5');
  const first = (await surface.locator('[data-board-object="First"]').boundingBox())!;
  await page.mouse.click(first.x + first.width + 60, first.y + first.height / 2);
  const toolbar = surface.getByRole('toolbar', { name: 'Connector properties' });
  await toolbar.getByLabel('Width').selectOption('4');
  await toolbar.getByLabel('Dash').selectOption('dotted');
  await expect.poll(() => read(workspace).connectors[0]).toMatchObject({ width: 4, dash: 'dotted' });
  expect(read(workspace).version).toBe(4);
  await openNote(page, 'Other.board');
  await expect(line).toHaveCount(0);
  await openNote(page, name);
  await expect(line).toHaveAttribute('stroke-width', '4');
  await expect(line).toHaveAttribute('stroke-linecap', 'round');
  await expect(line).toHaveAttribute('stroke-dasharray', '0 10');
});

test('resizes from the left in one undo step', async ({ page, workspace }) => {
  await openNote(page, name);
  const first = page.locator('[data-board-object="First"]');
  await first.click();
  await expect(first.locator('.board-resize')).toHaveCount(8);
  const handle = (await first.getByLabel('Resize left').boundingBox())!;
  await page.mouse.move(handle.x + 6, handle.y + 6);
  await page.mouse.down();
  await page.mouse.move(handle.x - 34, handle.y + 20, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => read(workspace).objects[0]).toMatchObject({ x: 80, y: 100, width: 160, height: 80 });
  await page.locator('[data-board-surface]').getByLabel('Undo', { exact: true }).click();
  await expect.poll(() => read(workspace)).toEqual(initial);
});

test('lists only workspace stickers and inserts the selected image', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  await surface.getByRole('button', { name: 'Stickers' }).click();
  const picker = surface.getByLabel('Workspace sticker');
  await expect(picker.locator('option')).toHaveCount(2);
  await picker.selectOption(sticker);
  await expect.poll(() => read(workspace).objects.at(-1)).toMatchObject({ type: 'image', path: sticker, alt: 'star.png' });
  await expect(surface.getByRole('img', { name: 'star.png' })).toBeVisible();
});
