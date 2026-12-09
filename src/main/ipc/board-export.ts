import { BrowserWindow, dialog, ipcMain } from 'electron';
import { writeFile } from 'node:fs/promises';
import { entryOf } from './context';
import { validPdfExport } from './board-export-validation';
import { boardImageData } from './board-image-data';

export function registerBoardExportIpc(): void {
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
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
      try {
        const images = pages.map(page => '<section><img src="' + page + '"></section>').join('');
        const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>@page{size:A4 landscape;margin:0}body{margin:0}section{width:297mm;height:210mm;break-after:page;display:flex;align-items:center;justify-content:center}section:last-child{break-after:auto}img{max-width:100%;max-height:100%;object-fit:contain}</style>` + images;
        await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
        const pdf = await win.webContents.printToPDF({ printBackground: true, landscape: true, pageSize: 'A4', margins: { top: 0, bottom: 0, left: 0, right: 0 } });
        await writeFile(result.filePath, pdf);
      } finally { if (!win.isDestroyed()) win.destroy(); }
      return { success: true };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : 'PDF export failed.' }; }
  });
}


