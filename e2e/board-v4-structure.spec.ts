import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, openNote } from './fixtures';

const box = (id: string, text: string, x: number, y: number) => ({
  id, type: 'shape', shape: 'rectangle', text, x, y, width: 120, height: 60, fill: '#ffffff', stroke: '#333333',
});
const edge = (id: string, from: string, to: string) => ({
  id, from: { objectId: from, side: 'right' }, to: { objectId: to, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333',
});

const initial = {
  format: 'neuron-board',
  version: 2,
  frameOrder: [],
  objects: [box('ceo', 'CEO', 200, 60), box('eng', 'Engineering', 50, 50), box('des', 'Design', 60, 60)],
  connectors: [edge('e1', 'ceo', 'eng'), edge('e2', 'ceo', 'des')],
};

const readBoard = (dir: string) => JSON.parse(readFileSync(join(dir, 'Structure.board'), 'utf8'));

test.use({
  prepareWorkspace: async ({}, use) => use(dir => {
    writeFileSync(join(dir, 'Structure.board'), JSON.stringify(initial));
  }),
});

test('imports a 5-node Mermaid flowchart and undoes in one step', async ({ page, workspace }) => {
  await openNote(page, 'Structure.board');
  const surface = page.locator('[data-board-surface]');
  await surface.getByRole('button', { name: 'Import Mermaid' }).click();
  await surface.getByLabel('Mermaid input').fill([
    'flowchart TD',
    'A[Start] --> B(Step)',
    'B -->|check| C{Decision}',
    'C -.-> D((Log))',
    'C ==> E([Finish])',
  ].join('\n'));
  await surface.getByRole('button', { name: 'Import', exact: true }).click();
  await expect.poll(() => readBoard(workspace).objects.length).toBe(8);
  const imported = readBoard(workspace);
  expect(imported.version).toBe(4);
  expect(imported.connectors.length).toBe(6);
  await expect(surface.getByText('Finish')).toBeVisible();

  await surface.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => readBoard(workspace)).toEqual({ ...initial, version: 4 });
});

test('applies org chart layout and inserts Timeline template', async ({ page, workspace }) => {
  await openNote(page, 'Structure.board');
  const surface = page.locator('[data-board-surface]');
  await surface.locator('[data-board-object="ceo"]').click();
  await surface.getByRole('button', { name: 'Org chart', exact: true }).click();

  await expect.poll(() => {
    const doc = readBoard(workspace);
    const byId = new Map<string, { x: number; y: number; width: number }>(doc.objects.map((o: { id: string; x: number; y: number; width: number }) => [o.id, o]));
    return byId.get('eng')!.y > byId.get('ceo')!.y
      && byId.get('eng')!.y === byId.get('des')!.y
      && byId.get('eng')!.x + byId.get('eng')!.width < byId.get('des')!.x;
  }).toBe(true);

  await surface.getByLabel('Insert template').selectOption('timeline');
  await expect.poll(() => readBoard(workspace).objects.length).toBe(10);
  await expect(surface.getByText('Jan 2026 — Kickoff')).toBeVisible();
  await expect(surface.getByText('Jun 2026 — Launch')).toBeVisible();
});

test('recognizes shapes from pen strokes when Shape toggle is active', async ({ page, workspace }) => {
  await openNote(page, 'Structure.board');
  const surface = page.locator('[data-board-surface]');
  const canvas = surface.getByLabel('Board canvas');
  const box = (await canvas.boundingBox())!;

  await surface.getByRole('button', { name: 'Pen', exact: true }).click();
  await surface.getByRole('button', { name: 'Shape', exact: true }).click();

  // Draw a rectangle scribble
  const x0 = box.x + 250, y0 = box.y + 220, w = 140, h = 90;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x0 + w, y0, { steps: 5 });
  await page.mouse.move(x0 + w, y0 + h, { steps: 5 });
  await page.mouse.move(x0, y0 + h, { steps: 5 });
  await page.mouse.move(x0, y0, { steps: 5 });
  await page.mouse.up();

  await expect.poll(() => readBoard(workspace).objects.at(-1)).toMatchObject({ type: 'shape', shape: 'rectangle' });
});
