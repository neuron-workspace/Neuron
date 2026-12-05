// ==========================================================================
// IPC — interactive PTY terminals (node-pty). One pty per window;
// output is streamed back over `terminal:data`. Used by the terminal panel.
// ==========================================================================
import { ipcMain } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as pty from 'node-pty';
import { ownsPtyKey, ptyKey } from '../../shared/workspace-windows';
import { defaultShell } from '../terminal-shell';
import { appendHistory } from '../terminal-history';
import { entryOf, repoOf, isRecord, type Sender } from './context';

const ptys = new Map<number, pty.IPty>();
const ptyHistory = new Map<number, string>();

/**
 * One shell per terminal, identified by a key the renderer chooses.
 *
 * This replaces a single shell per window. That model fixed a real bug -- a
 * panel that remounted used to abandon its shell, losing any command queued
 * against it -- but it went too far: every terminal on screen then shared one
 * shell, so a workspace whose layout declares a terminal AND the terminal panel
 * showed the same session twice, echoing each other keystroke for keystroke.
 *
 * A key separates the two questions. The same key means "this is the terminal I
 * had before", so a remount reattaches and keeps its scrollback. A different key
 * means a genuinely different terminal, with its own shell. Tabs are just more
 * keys.
 */
const ptyByKey = new Map<string, number>();
/** Which window started each pty. A window may only drive its own shells. */
const ptyOwner = new Map<number, number>();
const ownsPty = (event: Sender, id: number) => !!entryOf(event) && ptyOwner.get(id) === event.sender.id;
let nextPtyId = 1;

/** The first of these that exists on PATH, or null. */
function onPath(candidates: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const candidate of candidates) {
    for (const dir of dirs) {
      try {
        const full = path.join(dir, candidate);
        if (fs.existsSync(full)) return full;
      } catch { /* unreadable PATH entry */ }
    }
  }
  return null;
}

/**
 * End every shell, so the next attach starts one in the current workspace.
 *
 * All of them, not just the focused one: a shell cannot change the directory it
 * was started in, so after opening a different workspace every existing shell is
 * pointing at the old one.
 */
export function disposeWindowPtys(ownerId: number): void {
  for (const [key, id] of [...ptyByKey]) {
    if (!ownsPtyKey(ownerId, key)) continue;
    try { ptys.get(id)?.kill(); } catch { /* already gone */ }
    ptys.delete(id);
    ptyHistory.delete(id);
    ptyOwner.delete(id);
    ptyByKey.delete(key);
  }
}

export function killAllPtys() {
  for (const p of ptys.values()) {
    try { p.kill(); } catch { /* already gone */ }
  }
  ptys.clear();
  ptyHistory.clear();
  ptyByKey.clear();
  ptyOwner.clear();
}

export function registerTerminalIpc(): void {
  ipcMain.handle('terminal:spawn', (_event, opts: { cols?: number; rows?: number; key?: string } = {}) => {
    if (!entryOf(_event)) throw new Error('terminals are only available to app windows');
    if (!isRecord(opts) || (opts.key !== undefined && typeof opts.key !== 'string')
      || (opts.cols !== undefined && !Number.isInteger(opts.cols)) || (opts.rows !== undefined && !Number.isInteger(opts.rows))) {
      throw new Error('Invalid terminal options.');
    }
    const owner = _event.sender;
    const key = ptyKey(owner.id, opts.key || 'default');
    const known = ptyByKey.get(key);
    if (known != null) {
      const existing = ptys.get(known);
      if (existing) {
        try {
          existing.resize(Math.max(1, opts.cols ?? 80), Math.max(1, opts.rows ?? 24));
          return known;
        } catch { /* pty closed; replace it below */ }
      }
      ptys.delete(known);
      ptyHistory.delete(known);
      ptyByKey.delete(key);
    }

    const id = nextPtyId++;
    // A shell that cannot start used to leave an empty black rectangle and no
    // explanation anywhere the user could see. Let the failure reach the caller
    // so the panel can print it.
    let proc: pty.IPty;
    // PowerShell on Windows; a login shell on macOS and Linux (terminal-shell.ts).
    const launch = defaultShell(process.platform, process.env, onPath);
    try {
      proc = pty.spawn(launch.shell, launch.args, {
        name: 'xterm-color',
        cols: opts.cols ?? 80,
        rows: opts.rows ?? 24,
        cwd: repoOf(_event) || process.cwd(),
        env: process.env as { [key: string]: string },
      });
    } catch (error) {
      throw new Error(`could not start ${launch.shell}: ${(error as Error).message}`);
    }
    ptys.set(id, proc);
    ptyHistory.set(id, '');
    ptyByKey.set(key, id);
    ptyOwner.set(id, owner.id);
    proc.onData((data) => {
      ptyHistory.set(id, appendHistory(ptyHistory.get(id) ?? '', data));
      if (!owner.isDestroyed()) owner.send('terminal:data', id, data);
    });
    proc.onExit(({ exitCode }) => {
      ptys.delete(id);
      ptyHistory.delete(id);
      ptyOwner.delete(id);
      if (ptyByKey.get(key) === id) ptyByKey.delete(key);
      if (!owner.isDestroyed()) owner.send('terminal:exit', id, exitCode);
    });
    return id;
  });

  ipcMain.handle('terminal:history', (_event, id: number) => (ownsPty(_event, id) ? ptyHistory.get(id) ?? '' : ''));

  ipcMain.handle('terminal:write', (_event, id: number, data: string) => {
    if (!ownsPty(_event, id) || typeof data !== 'string') return;
    try { ptys.get(id)?.write(data); } catch { /* pty closed */ }
  });

  ipcMain.handle('terminal:resize', (_event, id: number, cols: number, rows: number) => {
    if (!ownsPty(_event, id) || !Number.isInteger(cols) || !Number.isInteger(rows)) return;
    try { ptys.get(id)?.resize(Math.max(1, cols), Math.max(1, rows)); } catch { /* pty closed */ }
  });
  // ConPTY wraps long lines itself. xterm.js reflows them again on resize unless
  // told it is attached to ConPTY -- which is what split a prompt path across two
  // lines after narrowing the panel. node-pty uses ConPTY on every Windows build
  // Electron supports (Windows 10 and later), so the build number is all the renderer needs.
  ipcMain.handle('terminal:windows-pty', (event) => {
    if (!entryOf(event)) return null;
    if (process.platform !== 'win32') return null;
    const buildNumber = Number(os.release().split('.')[2]);
    return Number.isFinite(buildNumber) ? { backend: 'conpty' as const, buildNumber } : null;
  });

  ipcMain.handle('terminal:kill', (_event, id: number) => {
    const proc = ownsPty(_event, id) ? ptys.get(id) : undefined;
    if (proc) { try { proc.kill(); } catch { /* already gone */ } ptys.delete(id); }
  });
}
