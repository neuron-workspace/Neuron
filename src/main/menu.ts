// The macOS application menu.
//
// Windows and Linux have no menu bar (the custom title bar hides Electron's).
// On macOS the menu bar belongs to the screen, an app without one shows the
// previous app's, and Cmd+Q, Cmd+W, Cmd+, are menu items first (Cmd+Q did
// nothing without this). Items with a `role` are handled by Electron; only the
// two app-specific commands are wired by hand.
import { app, Menu, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';

/** Ask the renderer to run one of the app's own commands. */
function send(window: BrowserWindow | null, command: string): void {
  if (!window || window.isDestroyed()) return;
  window.webContents.send('menu:command', command);
}

/**
 * Show the shortcut, do not claim it. A menu accelerator is consumed before the
 * page sees the key, which would break CodeMirror's own Cmd+F and the
 * renderer's Cmd+K chord dispatcher. `registerAccelerator: false` shows it in
 * the menu and leaves the keystroke to the page; clicking still works through
 * the command channel above.
 */
const shows = (accelerator: string) => ({ accelerator, registerAccelerator: false });

export function buildMacApplicationMenu(getWindow: () => BrowserWindow | null): Menu {
  const name = app.name;

  const template: MenuItemConstructorOptions[] = [
    {
      label: name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          // Cmd+, is the system-wide convention for preferences, and macOS
          // users reach for it before they look for a settings button. Nothing
          // in the renderer binds it, so this one is safe to register.
          label: 'Settings…',
          accelerator: 'Command+,',
          click: () => send(getWindow(), 'settings'),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find…', ...shows('Command+F'), click: () => send(getWindow(), 'find') },
        { label: 'Search & Commands…', ...shows('Command+K'), click: () => send(getWindow(), 'palette') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        // The reason this task existed: with a frameless window there was no
        // native full screen at all, so neither Ctrl+Cmd+F nor the green
        // button behaved the way every other Mac app does.
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'close' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'Open Logs Folder',
          click: () => { void shell.openPath(app.getPath('logs')); },
        },
        { type: 'separator' },
        {
          label: 'Neuron on GitHub',
          click: () => { void shell.openExternal('https://github.com/neuron-workspace/Neuron'); },
        },
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}

/**
 * Install the menu this platform should have.
 *
 * Windows and Linux get none, which is what they had before: the in-app title
 * bar is the menu there, and an Electron default menu would only add a second
 * one nobody asked for.
 */
export function installApplicationMenu(getWindow: () => BrowserWindow | null): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(buildMacApplicationMenu(getWindow));
}
