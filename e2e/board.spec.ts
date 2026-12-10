import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, openNote } from './fixtures';

const board = { format: 'neuron-board', version: 1, extra: 'keep', objects: [
  { id: 'frame', type: 'frame', x: 0, y: 0, width: 500, height: 400, title: 'Ideas', childIds: ['sticky'] },
  { id: 'sticky', type: 'sticky', x: 40, y: 50, width: 120, height: 100, text: 'Hello board', fill: '#fff0a6' },
  { id: 'text', type: 'text', x: 200, y: 40, width: 100, height: 60, text: 'Text object', fontSize: 20, color: '#222222' },
  { id: 'shape', type: 'shape', shape: 'diamond', x: 300, y: 120, width: 100, height: 100, text: 'Decision', fill: '#ffffff', stroke: '#333333' },
  { id: 'image', type: 'image', x: 200, y: 250, width: 100, height: 80, path: 'missing.png', alt: 'Missing' },
], connectors: [{ id: 'edge', from: { objectId: 'sticky', side: 'right' }, to: { objectId: 'shape', side: 'left' }, start: 'none', end: 'arrow', label: 'then', color: '#333333' }], frameOrder: ['frame'] };

test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  writeFileSync(join(dir, 'ideas.board'), JSON.stringify(board));
  writeFileSync(join(dir, 'future.board'), JSON.stringify({ ...board, version: 3 }));
}) });

test('renders, navigates, saves moves and protects future versions', async ({ page, workspace }) => {
  await openNote(page, 'ideas.board');
  const surface = page.locator('[data-board-surface]');
  await expect(surface.getByText('Hello board')).toBeVisible();
  await expect(surface.getByText('Ideas')).toBeVisible();
  await expect(surface.getByText('Decision')).toBeVisible();
  await expect(surface.getByText('Text object')).toBeVisible();
  await expect(surface.locator('svg[aria-label=Connectors] text').getByText('then')).toBeVisible();
  await expect(surface.getByText('Image unavailable: missing.png')).toBeVisible();
  await surface.getByRole('button', { name: 'Fit board' }).click();
  const sticky = surface.locator('[data-board-object="sticky"]');
  const box = (await sticky.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 2 + 20); await page.mouse.up();
  await expect.poll(() => JSON.parse(readFileSync(join(workspace, 'ideas.board'), 'utf8')).objects[1].x).not.toBe(40);
  expect(JSON.parse(readFileSync(join(workspace, 'ideas.board'), 'utf8')).extra).toBe('keep');
  await openNote(page, 'future.board');
  await expect(page.getByRole('alert').filter({ hasText: 'Unsupported board version' })).toBeVisible();
  expect(JSON.parse(readFileSync(join(workspace, 'future.board'), 'utf8')).version).toBe(3);
});

test('wheel pans and modifier wheel zooms around the cursor', async ({ page }) => {
  await openNote(page, 'ideas.board');
  const canvas = page.getByLabel('Board canvas');
  const layer = canvas.locator('div[style*="transform-origin"]').first();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 220, box.y + 180);
  const matrix = () => layer.evaluate(el => { const m = new DOMMatrix(getComputedStyle(el).transform); return { x: m.e, y: m.f, scale: m.a }; });
  const before = await matrix();
  await page.mouse.wheel(20, 40);
  await expect.poll(async () => (await matrix()).y).toBeLessThan(before.y);
  const panned = await matrix();
  await page.keyboard.down('Control'); await page.mouse.wheel(0, -100); await page.keyboard.up('Control');
  await expect.poll(async () => (await matrix()).scale).toBeGreaterThan(panned.scale);
  const zoomed = await matrix();
  expect((220 - zoomed.x) / zoomed.scale).toBeCloseTo((220 - panned.x) / panned.scale, 0);
  expect((180 - zoomed.y) / zoomed.scale).toBeCloseTo((180 - panned.y) / panned.scale, 0);
});

test('New board creates an empty board', async ({ page, workspace }) => {
  await page.getByRole('button', { name: /Search & commands/ }).click();
  await page.getByRole('dialog').getByRole('combobox').fill('New board');
  await page.getByRole('option', { name: 'New board', exact: true }).click();
  await expect.poll(() => existsSync(join(workspace, 'Untitled.board'))).toBe(true);
  expect(JSON.parse(readFileSync(join(workspace, 'Untitled.board'), 'utf8'))).toEqual({ format: 'neuron-board', version: 2, objects: [], connectors: [], frameOrder: [] });
  await expect(page.locator('[data-board-surface]')).toBeVisible();
});

test('edits objects, membership, connectors and history', async ({ page, workspace }) => {
  await openNote(page, 'ideas.board');
  const surface = page.locator('[data-board-surface]');
  const read = () => JSON.parse(readFileSync(join(workspace, 'ideas.board'), 'utf8'));
  await surface.getByRole('button', { name: 'Add sticky' }).click();
  await expect.poll(() => read().objects.length).toBe(6);
  const added = surface.locator('[data-board-object]').last();
  await added.dblclick();
  const title = surface.getByLabel('Text', { exact: true });
  await title.fill('New idea'); await title.blur();
  await expect.poll(() => read().objects.at(-1).text).toBe('New idea');
  await surface.getByLabel('Frame membership').selectOption('frame');
  await expect.poll(() => read().objects[0].childIds.length).toBe(2);
  const handle = added.getByRole('button', { name: 'Connect from right' });
  const from = (await handle.boundingBox())!;
  const target = (await surface.locator('[data-board-object="shape"]').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down(); await page.mouse.move(target.x + 2, target.y + target.height / 2, { steps: 5 }); await page.mouse.up();
  await expect.poll(() => read().connectors.length).toBe(2);
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => read().connectors.length).toBe(1);
  await surface.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect.poll(() => read().connectors.length).toBe(2);
  await surface.getByLabel('Search', { exact: true }).fill('New idea');
  await expect(surface.getByRole('status').filter({ hasText: '1 matching objects' })).toBeVisible();
  await openNote(page, 'future.board');
  await openNote(page, 'ideas.board');
  await expect(surface.getByText('New idea')).toBeVisible();
  expect(read().extra).toBe('keep');
});


test('deleting a connected object is undoable', async ({ page, workspace }) => {
  await openNote(page, 'ideas.board');
  const surface = page.locator('[data-board-surface]');
  const read = () => JSON.parse(readFileSync(join(workspace, 'ideas.board'), 'utf8'));
  await surface.locator('[data-board-object="sticky"]').focus();
  await page.keyboard.press('Enter');
  await surface.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(() => read().connectors.length).toBe(0);
  expect(read().objects[0].childIds).toEqual([]);
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => read().connectors.length).toBe(1);
  expect(read().objects[0].childIds).toEqual(['sticky']);
});

test('draws and erases strokes with undo and minimap navigation', async ({ page, workspace }) => {
  await openNote(page, 'ideas.board');
  const surface = page.locator('[data-board-surface]');
  const canvas = surface.getByLabel('Board canvas');
  const read = () => JSON.parse(readFileSync(join(workspace, 'ideas.board'), 'utf8'));
  const box = (await canvas.boundingBox())!;
  await surface.getByRole('button', { name: 'Pen', exact: true }).click();
  await page.mouse.move(box.x + 150, box.y + 300); await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 340, { steps: 8 }); await page.mouse.up();
  await expect.poll(() => read().objects.filter((o: { type: string }) => o.type === 'stroke').length).toBe(1);
  expect(read().version).toBe(2);
  await surface.getByRole('button', { name: 'Object eraser' }).click();
  await page.mouse.click(box.x + 180, box.y + 317);
  await expect.poll(() => read().objects.filter((o: { type: string }) => o.type === 'stroke').length).toBe(0);
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => read().objects.filter((o: { type: string }) => o.type === 'stroke').length).toBe(1);
  await surface.getByRole('button', { name: 'Highlighter', exact: true }).click();
  await page.mouse.move(box.x + 150, box.y + 250); await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 270, { steps: 8 }); await page.mouse.up();
  await expect.poll(() => read().objects.at(-1)).toMatchObject({ type: 'stroke', tool: 'highlighter' });
  const highlightId = read().objects.at(-1).id;
  await expect(surface.locator(`[data-board-object="${highlightId}"] polyline[opacity="0.35"]`)).toBeVisible();
  const layer = canvas.locator('div[style*="transform-origin"]').first();
  const before = await layer.getAttribute('style');
  await surface.getByLabel('Board minimap').click({ position: { x: 10, y: 10 } });
  await expect(layer).not.toHaveAttribute('style', before!);
});

test('posts, replies to, resolves and reopens local comment threads', async ({ page, workspace }) => {
  await openNote(page, 'ideas.board');
  const surface = page.locator('[data-board-surface]');
  const read = () => JSON.parse(readFileSync(join(workspace, 'ideas.board'), 'utf8')).commentThreads;
  const sticky = surface.locator('[data-board-object="sticky"]');
  await sticky.press('Enter');
  await surface.getByRole('button', { name: 'Comments', exact: true }).click();
  const comments = page.getByRole('dialog', { name: 'Board comments' });
  await expect(comments.getByText('On Hello board')).toBeVisible();
  const message = '<b>Review this idea</b>';
  await comments.getByLabel('New comment').fill(message);
  await comments.getByRole('button', { name: 'Post comment' }).click();
  await expect.poll(() => read()?.[0]).toMatchObject({ resolved: false, objectId: 'sticky', comments: [{ text: message }] });
  await expect(comments.locator('b')).toHaveCount(0);
  await comments.getByLabel('Reply', { exact: true }).fill('Ready for the next step.');
  await comments.getByRole('button', { name: 'Post reply' }).click();
  await comments.getByRole('button', { name: 'Resolve thread' }).click();
  await expect.poll(() => read()?.[0].resolved).toBe(true);
  await expect(comments.getByLabel('Reply', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(comments).toBeHidden();

  await openNote(page, 'future.board');
  await openNote(page, 'ideas.board');
  await surface.getByRole('button', { name: 'Comments', exact: true }).click();
  await comments.getByRole('button', { name: 'Review this idea', exact: false }).click();
  await expect(comments.getByText('Ready for the next step.')).toBeVisible();
  await comments.getByRole('button', { name: 'Reopen thread' }).click();
  await expect.poll(() => read()?.[0].resolved).toBe(false);
  await comments.getByRole('button', { name: 'Delete…', exact: true }).click();
  await comments.getByRole('button', { name: 'Delete thread' }).click();
  await expect.poll(() => read()).toEqual([]);
  await page.keyboard.press('Escape');
  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => read()?.length).toBe(1);
});

test('pauses and resumes the local countdown through presentation', async ({ page, workspace }) => {
  await openNote(page, 'ideas.board');
  await page.clock.install();
  const surface = page.locator('[data-board-surface]');
  const boardFile = join(workspace, 'ideas.board');
  const before = readFileSync(boardFile, 'utf8');
  const timerButton = surface.getByRole('button', { name: /^Timer/ });
  const timer = page.getByRole('dialog', { name: 'Board timer' });
  await timerButton.click();
  await timer.getByLabel('Minutes').fill('0');
  await timer.getByLabel('Seconds').fill('0');
  await expect(timer.getByRole('button', { name: 'Start' })).toBeDisabled();
  await timer.getByLabel('Seconds').fill('30');
  await timer.getByRole('button', { name: 'Start' }).click();
  await page.clock.fastForward(5_000);
  await timer.getByRole('button', { name: 'Pause' }).click();
  const paused = await timer.getByRole('timer').textContent();
  expect(paused).toMatch(/^0:[12]\d$/);
  await page.clock.fastForward(60_000);
  await expect(timer.getByRole('timer')).toHaveText(paused!);
  await timer.getByRole('button', { name: 'Resume' }).click();
  await page.keyboard.press('Escape');
  await surface.getByRole('button', { name: 'Present', exact: true }).click();
  await page.clock.fastForward(30_000);
  await expect(timerButton).toHaveText('Timer finished');
  await expect(surface.getByText('Board timer finished.')).toHaveAttribute('role', 'status');
  await timerButton.click();
  await expect(timer.getByRole('timer')).toHaveText('0:00');
  await timer.getByRole('button', { name: 'Reset' }).click();
  await expect(timer.getByRole('button', { name: 'Start' })).toBeEnabled();
  expect(readFileSync(boardFile, 'utf8')).toBe(before);
});
