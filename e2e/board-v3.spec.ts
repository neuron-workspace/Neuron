import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, openNote } from './fixtures';

const name = 'Workshop.board';
const initial = {
  format: 'neuron-board', version: 2, connectors: [], frameOrder: [],
  objects: ['Alpha idea', 'Beta idea', 'Gamma idea'].map((text, i) => ({
    id: String(i), type: 'sticky', text, fill: '#fff0a6', x: 100 + i * 135, y: 50 + i * 30, width: 110, height: 80,
  })),
};
const raw = (dir: string) => readFileSync(join(dir, name), 'utf8');
const read = (dir: string) => JSON.parse(raw(dir));

test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  writeFileSync(join(dir, name), JSON.stringify(initial));
  writeFileSync(join(dir, 'Brief.md'), '# Workshop brief');
  // An unsupported stream exercises the fallback without needing a system codec.
  writeFileSync(join(dir, 'clip.webm'), 'unplayable');
}) });

test('drops a workspace note and opens it in a tab', async ({ page, workspace }) => {
  await openNote(page, name);
  const canvas = page.getByLabel('Board canvas');
  await expect(canvas.getByText('Alpha idea')).toBeVisible();
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  const box = (await canvas.boundingBox())!;
  await page.locator('[data-tree-file="Brief.md"]').dispatchEvent('dragstart', { dataTransfer });
  await canvas.dispatchEvent('dragover', { dataTransfer });
  await canvas.dispatchEvent('drop', { dataTransfer, clientX: box.x + 220, clientY: box.y + 290 });
  const link = canvas.getByRole('button', { name: 'file: Brief.md', exact: true });
  await expect(link).toBeVisible();
  await expect.poll(() => read(workspace).objects.at(-1)).toMatchObject({ type: 'file', path: 'Brief.md', title: 'Brief.md' });
  expect(read(workspace).version).toBe(3);
  await link.dblclick();
  await expect(page.locator('[data-editor-group]').getByText('Workshop brief', { exact: false }).first()).toBeVisible();
});

test('grid and stack commands use the focused selection and undo in one step', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const canvas = surface.getByLabel('Board canvas');
  await expect(canvas.getByText('Alpha idea')).toBeVisible();
  await canvas.press('ControlOrMeta+a');
  await surface.getByRole('button', { name: 'Grid', exact: true }).click();
  const positions = () => read(workspace).objects.map(({ x, y }: { x: number; y: number }) => [x, y]);
  await expect.poll(positions).toEqual([[100, 50], [226, 50], [100, 146]]);
  await page.getByRole('button', { name: /Search & commands/ }).click();
  await page.getByRole('dialog').getByRole('combobox').fill('Stack vertical');
  await page.getByRole('option', { name: 'Stack vertical', exact: true }).click();
  await expect.poll(positions).toEqual([[100, 50], [100, 146], [100, 242]]);
  const undo = surface.getByRole('button', { name: 'Undo', exact: true });
  await undo.click();
  await expect.poll(positions).toEqual([[100, 50], [226, 50], [100, 146]]);
  await undo.click();
  await expect.poll(() => read(workspace)).toEqual(initial);
});

test('private mode masks text through search and reveal without a write', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  await expect(surface.getByText('Alpha idea')).toBeVisible();
  const before = raw(workspace);
  await surface.getByRole('button', { name: 'Private mode' }).click();
  await expect(surface.getByText('Hidden', { exact: true })).toHaveCount(3);
  await expect(surface.getByLabel('sticky: Alpha idea')).toHaveCount(0);
  await surface.getByLabel('Search', { exact: true }).fill('Alpha');
  await expect(surface.getByText(/0 matching objects/)).toBeVisible();
  expect(raw(workspace)).toEqual(before);
  await surface.getByRole('button', { name: 'Reveal', exact: true }).click();
  await expect(surface.getByText('Alpha idea')).toBeVisible();
  await expect(surface.getByText(/1 matching objects/)).toBeVisible();
  expect(raw(workspace)).toEqual(before);
});

test('local votes can be removed, cleared together and restored', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  await surface.getByRole('button', { name: 'Local voting' }).click();
  const first = surface.getByText('Alpha idea');
  await first.click();
  await first.click();
  await first.click({ modifiers: ['Shift'] });
  await surface.getByText('Beta idea').click();
  const counts = () => read(workspace).objects.map((o: { votes?: number }) => o.votes ?? 0);
  await expect.poll(counts).toEqual([1, 1, 0]);
  expect(read(workspace).version).toBe(3);
  await surface.getByRole('button', { name: 'Clear votes' }).click();
  await expect.poll(counts).toEqual([0, 0, 0]);
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(counts).toEqual([1, 1, 0]);
});

test('code stays literal and workspace video references survive reopening', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const code = '<b>literal</b>\n<script>throw 1</script>';
  await surface.getByRole('button', { name: 'Add code' }).click();
  const language = surface.getByLabel('Language');
  await language.fill('html');
  await language.blur();
  await surface.locator('[data-board-object] pre').dblclick();
  const editor = surface.getByRole('textbox', { name: 'Code', exact: true });
  await editor.fill(code);
  await editor.blur();
  await expect.poll(() => read(workspace).objects.at(-1)).toMatchObject({ type: 'code', language: 'html', code });
  await surface.getByRole('button', { name: 'Add video' }).click();
  await surface.getByLabel('Workspace video').selectOption('clip.webm');
  await expect.poll(() => read(workspace).objects.at(-1)).toMatchObject({ type: 'video', path: 'clip.webm' });
  expect(raw(workspace)).not.toContain('neuron-file:');
  await openNote(page, 'Brief.md');
  await expect(surface).toHaveCount(0);
  await openNote(page, name);
  await expect(surface.locator('pre')).toHaveText(code);
  await expect(surface.locator('pre b, pre script')).toHaveCount(0);
  await expect(surface.getByRole('button', { name: 'Copy code' })).toBeVisible();
  await expect(surface.getByText('Video unavailable')).toBeVisible();
  expect(read(workspace).version).toBe(3);
});

test('bulk insertion and inspector apply each create one history entry', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  await surface.getByRole('button', { name: 'Stickies from text' }).click();
  await page.getByLabel('One sticky per line').fill('One\n\nTwo');
  await page.getByRole('button', { name: 'Add stickies' }).click();
  await expect.poll(() => read(workspace).objects.length).toBe(5);
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => read(workspace)).toEqual(initial);
  await surface.getByText('Alpha idea').click();
  await surface.getByRole('button', { name: 'Inspector' }).click();
  const inspector = page.getByRole('dialog', { name: 'Inspector' });
  await inspector.getByLabel('X', { exact: true }).fill('-24');
  await inspector.getByLabel('Width').fill('1');
  await inspector.getByRole('button', { name: 'Apply' }).click();
  await expect.poll(() => read(workspace).objects[0]).toMatchObject({ x: -24, width: 1 });
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => read(workspace)).toEqual(initial);
});

test('OS drop and clipboard paste create separate workspace PNGs', async ({ page, workspace }) => {
  await openNote(page, name);
  const canvas = page.getByLabel('Board canvas');
  await expect(canvas.getByText('Alpha idea')).toBeVisible();
  for (const action of ['drop', 'paste'] as const) {
    await canvas.evaluate((element, kind) => {
      const data = new DataTransfer();
      const png = document.createElement('canvas').toDataURL('image/png');
      const bytes = Uint8Array.from(atob(png.split(',')[1]), c => c.charCodeAt(0));
      data.items.add(new File([bytes], 'snapshot.png', { type: 'image/png' }));
      const rect = element.getBoundingClientRect();
      element.dispatchEvent(kind === 'drop'
        ? new DragEvent('drop', { bubbles: true, dataTransfer: data, clientX: rect.left + 140, clientY: rect.top + 270 })
        : new ClipboardEvent('paste', { bubbles: true, clipboardData: data }));
    }, action);
    await expect.poll(() => read(workspace).objects.length).toBe(action === 'drop' ? 4 : 5);
  }
  const doc = read(workspace);
  expect(doc.version).toBe(2);
  const images = doc.objects.slice(-2);
  expect(images[0].path).not.toEqual(images[1].path);
  for (const image of images) {
    expect(image.type).toBe('image');
    expect(image.path).toMatch(/^assets\/[a-f0-9-]+\.png$/);
    expect(readFileSync(join(workspace, image.path)).subarray(1, 4).toString()).toBe('PNG');
  }
});
