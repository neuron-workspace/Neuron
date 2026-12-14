import { WebContentsView, dialog, ipcMain } from 'electron';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entryOf } from './context';
import { validPdfExport } from './board-export-validation';
import { boardImageData, importBoardImage } from './board-image-data';

export function registerBoardExportIpc(): void {
  ipcMain.handle('board:import-image', (event, png: unknown) => {
    const entry = entryOf(event);
    return entry?.kind === 'workspace' && entry.repo ? importBoardImage(entry.repo, png) : null;
  });
  ipcMain.handle('board:image-data', (event, path: unknown) => {
    const entry = entryOf(event);
    return entry?.kind === 'workspace' && entry.repo ? boardImageData(entry.repo, path) : null;
  });
  ipcMain.handle('board:export-pdf', async (event, name: unknown, pages: unknown) => {
    const entry = entryOf(event);
    if (!entry || entry.kind !== 'workspace' || !entry.repo || !validPdfExport(name, pages)) return { success: false, error: 'Invalid PDF export.' };
    try {
      const result = await dialog.showSaveDialog(entry.window, { defaultPath: String(name).replace(/\.pdf$/i, '') + '.pdf', filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (result.canceled || !result.filePath) return { success: true };
      // Chromium caps navigation URLs at 2 MB. Stage the PNG-only document in
      // a private temporary directory so the accepted images fit.
      const scratch = await mkdtemp(join(tmpdir(), 'neuron-board-print-'));
      const document = join(scratch, 'print.html');
      try {
        const images = pages.map(page => '<section><img src="' + page + '"></section>').join('');
        const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>@page{size:A4 landscape;margin:0}body{margin:0}section{width:297mm;height:210mm;break-after:page;display:flex;align-items:center;justify-content:center}section:last-child{break-after:auto}img{max-width:100%;max-height:100%;object-fit:contain}</style>` + images;
        await writeFile(document, html, { mode: 0o600, flag: 'wx' });
        // A detached view keeps the print document out of the app's windows.
        const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
        try {
          await view.webContents.loadFile(document);
          const pdf = await view.webContents.printToPDF({ printBackground: true, landscape: true, pageSize: 'A4', margins: { top: 0, bottom: 0, left: 0, right: 0 } });
          await writeFile(result.filePath, pdf);
        } finally {
          if (!view.webContents.isDestroyed()) view.webContents.close();
        }
      } finally {
        await unlink(document).catch(() => undefined);
        await rmdir(scratch).catch(() => undefined);
      }
      return { success: true };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : 'PDF export failed.' }; }
  });
}
