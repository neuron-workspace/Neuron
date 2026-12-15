import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, openNote } from './fixtures';

test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  writeFileSync(join(dir, 'Frames.board'), JSON.stringify({
    format: 'neuron-board',
    version: 2,
    objects: [
      { id: 'a', type: 'frame', x: 0, y: 0, width: 500, height: 400, title: 'First object', childIds: ['idea'] },
      { id: 'idea', type: 'sticky', x: 30, y: 30, width: 120, height: 100, text: '=2+2', fill: '#fff0a6' },
      { id: 'b', type: 'frame', x: 550, y: 0, width: 400, height: 200, title: 'First slide', childIds: [] },
    ],
    connectors: [],
    frameOrder: ['b', 'a'],
  }));
}) });

test('presents frames in order and saves a landscape PDF with one image per slide', async ({ app, page, workspace }) => {
  const output = join(workspace, 'Frames.pdf');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, output);
  await openNote(page, 'Frames.board');
  const board = page.locator('[data-board-surface]');
  await board.getByRole('button', { name: 'Present', exact: true }).click();
  await expect(board.getByRole('status').filter({ hasText: '1 / 2: First slide' })).toBeVisible();
  await board.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(board.getByRole('status').filter({ hasText: '2 / 2: First object' })).toBeVisible();
  await board.getByRole('button', { name: 'Exit presentation', exact: true }).click();

  const contentsCount = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().length);
  const before = await contentsCount();
  const button = board.getByRole('button', { name: 'Export PDF', exact: true });
  await button.click();
  await expect.poll(() => existsSync(output)).toBe(true);
  await expect(button).toBeEnabled();
  await expect(board.getByRole('alert')).toHaveCount(0);
  await expect.poll(contentsCount).toBe(before);

  const pdf = readFileSync(output).toString('latin1');
  expect(pdf).toMatch(/^%PDF-/);
  expect(pdf.match(/\/Type\s*\/Page\b/g)).toHaveLength(2);
  const images = [...pdf.matchAll(/\/Subtype\s*\/Image\s*\/Width\s+(\d+)\s*\/Height\s+(\d+)/g)];
  expect(images.map(([, width, height]) => [Number(width), Number(height)])).toEqual([[400, 200], [500, 400]]);
  const paper = [...pdf.matchAll(/\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/g)];
  expect(paper).toHaveLength(2);
  for (const [, width, height] of paper) expect(Number(width)).toBeGreaterThan(Number(height));
});

test('downloads a PNG of the board and escapes formula text in CSV', async ({ app, page, workspace }) => {
  await app.evaluate(({ BrowserWindow }, directory) => {
    const session = BrowserWindow.getAllWindows()[0].webContents.session;
    session.on('will-download', (_event, item) => {
      const name = item.getFilename();
      if (name === 'Frames.png' || name === 'Frames.csv') item.setSavePath(directory + '/' + name);
    });
  }, workspace);
  await openNote(page, 'Frames.board');
  const board = page.locator('[data-board-surface]');
  await board.getByRole('button', { name: 'Export board PNG', exact: true }).click();
  await expect(() => {
    const png = readFileSync(join(workspace, 'Frames.png'));
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([950, 400]);
  }).toPass({ timeout: 10_000 });
  await board.getByRole('button', { name: 'Export CSV', exact: true }).click();
  await expect(() => {
    expect(readFileSync(join(workspace, 'Frames.csv'), 'utf8')).toContain("sticky,'=2+2");
  }).toPass({ timeout: 10_000 });
});

test('prints a PNG larger than Chromium’s navigation URL limit', async ({ app, page, workspace }) => {
  const output = join(workspace, 'Large.pdf');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, output);
  await openNote(page, 'Frames.board');
  const result = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1100;
    canvas.height = 900;
    const ctx = canvas.getContext('2d')!;
    const image = ctx.createImageData(canvas.width, canvas.height);
    // Deterministic noise keeps the PNG large after compression.
    let seed = 12345;
    for (let i = 0; i < image.data.length; i += 4) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      image.data[i] = seed & 255;
      image.data[i + 1] = (seed >>> 8) & 255;
      image.data[i + 2] = (seed >>> 16) & 255;
      image.data[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    const png = canvas.toDataURL('image/png');
    const { electronAPI } = window as unknown as {
      electronAPI: { exportBoardPdf(name: string, pages: string[]): Promise<{ success: boolean; error?: string }> };
    };
    return { length: png.length, export: await electronAPI.exportBoardPdf('Large', [png]) };
  });
  expect(result.length).toBeGreaterThan(3_000_000);
  expect(result.export).toEqual({ success: true });
  const pdf = readFileSync(output).toString('latin1');
  expect(pdf.match(/\/Type\s*\/Page\b/g)).toHaveLength(1);
  expect(pdf).toMatch(/\/Subtype\s*\/Image\s*\/Width\s+1100\s*\/Height\s+900/);
});
