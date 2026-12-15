import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, openNote } from './fixtures';

const name = 'Metrics.board';
const csvName = 'sales.csv';
const mdName = 'Brief.md';

const board = {
  format: 'neuron-board',
  version: 4,
  connectors: [],
  frameOrder: [],
  objects: [
    {
      id: 'chart-1', type: 'chart', path: csvName, chart: 'bar', xColumn: 'month', yColumn: 'revenue',
      x: 40, y: 40, width: 280, height: 180,
    },
    {
      id: 'card-1', type: 'card', path: csvName, rowKey: 'Feb', fields: ['month', 'revenue', 'region'],
      x: 360, y: 40, width: 200, height: 160,
    },
    {
      id: 'file-1', type: 'file', path: mdName, title: mdName,
      x: 40, y: 260, width: 240, height: 120,
    },
  ],
};

const csv = 'month,revenue,region\nJan,10,West\nFeb,20,East\nMar,30,West\n';

test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  writeFileSync(join(dir, name), JSON.stringify(board));
  writeFileSync(join(dir, csvName), csv);
  writeFileSync(join(dir, mdName), '# Brief\nLine two\nLine three\nLine four\nLine five\nLine six\nLine seven\n');
}) });

test('chart from a CSV renders bars and updates after the CSV changes', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const chart = surface.locator('[data-board-chart-view]');
  await expect(chart.locator('[data-bar]')).toHaveCount(3);
  writeFileSync(join(workspace, csvName), 'month,revenue,region\nJan,10,West\nFeb,20,East\nMar,30,West\nApr,40,East\n');
  await expect(chart.locator('[data-bar]')).toHaveCount(4, { timeout: 10_000 });
});

test('card shows row fields and Row not found after the row is deleted', async ({ page, workspace }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const card = surface.locator('[data-board-card-view]');
  await expect(card.getByText('Feb', { exact: true })).toBeVisible();
  await expect(card.getByText('20', { exact: true })).toBeVisible();
  await expect(card.getByText('East', { exact: true })).toBeVisible();
  writeFileSync(join(workspace, csvName), 'month,revenue,region\nJan,10,West\nMar,30,West\n');
  await expect(surface.getByText('Row not found')).toBeVisible({ timeout: 10_000 });
});

test('markdown file preview shows the first lines as plain text', async ({ page }) => {
  await openNote(page, name);
  const surface = page.locator('[data-board-surface]');
  const preview = surface.locator('[data-board-file-preview="md"]');
  await expect(preview).toContainText('# Brief');
  await expect(preview).toContainText('Line six');
  await expect(preview).not.toContainText('Line seven');
  await expect(preview.locator('h1, strong, em')).toHaveCount(0);
});
