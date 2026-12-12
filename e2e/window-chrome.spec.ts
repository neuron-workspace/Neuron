import { test, expect, openNote, setPluginEnabled } from './fixtures';
import type { ElectronApplication, Page } from '@playwright/test';

const paletteShortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';

async function setFullScreen(app: ElectronApplication, page: Page, fullScreen: boolean) {
  // Enabling a plugin leaves Settings open alongside the workspace.
  const window = await app.browserWindow(page);
  try {
    await window.evaluate((win, enabled) => new Promise<void>((resolve) => {
      if (win.isFullScreen() === enabled) { resolve(); return; }
      win.once(enabled ? 'enter-full-screen' : 'leave-full-screen', () => resolve());
      win.setFullScreen(enabled);
    }), fullScreen);
  } finally {
    await window.dispose();
  }
}

// Shortcuts run through a keydown handler attached on mount; a press while the
// renderer is still hydrating lands nowhere (see openNote in fixtures). Opening
// the palette by its button proves the app is ready for keys.
async function waitForShortcuts(page: Page) {
  await page.getByRole('button', { name: /Search & commands/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  // Close it with the shortcut, which toggles: once that works, the keydown
  // handler is attached, which is the thing being waited for. (Escape did not
  // close the dialog under Linux's xvfb, so it proves nothing there.)
  await expect.poll(async () => {
    if (await dialog.isVisible()) await page.keyboard.press(paletteShortcut);
    await page.waitForTimeout(200);
    return dialog.isVisible();
  }, { timeout: 15_000 }).toBe(false);
}

async function paletteCommand(page: Page, command: string) {
  await page.keyboard.press(paletteShortcut);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox').fill(command);
  await expect(dialog.getByRole('option', { name: command })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
}

test('tab strip stays 32px on workspace home and when opening a note', async ({ page }) => {
  const tabs = page.getByRole('navigation', { name: 'Open notes' });
  const row = tabs.locator('..');
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole('button', { name: /^Close / })).toHaveCount(0);
  await expect(tabs.getByRole('button', { name: 'New tab', exact: true })).toBeVisible();
  await expect(tabs.getByRole('button', { name: 'Open website tab' })).toBeVisible();
  await expect.poll(() => row.evaluate((node) => node.getBoundingClientRect().height)).toBe(32);
  const homeHeight = await tabs.evaluate((node) => node.getBoundingClientRect().height);
  expect(homeHeight).toBeGreaterThan(0);
  expect(homeHeight).toBeLessThanOrEqual(32);

  await openNote(page, 'getting-started.mdx');
  await expect(tabs.getByRole('button', { name: 'Close getting-started' })).toBeVisible();
  await expect.poll(() => row.evaluate((node) => node.getBoundingClientRect().height)).toBe(32);
  await expect.poll(() => tabs.evaluate((node) => node.getBoundingClientRect().height)).toBe(homeHeight);

  await tabs.getByRole('button', { name: 'Close getting-started' }).click();
  await expect(tabs.getByRole('button', { name: /^Close / })).toHaveCount(0);
  await expect.poll(() => row.evaluate((node) => node.getBoundingClientRect().height)).toBe(32);
});

test('the palette shows focus on its search row, not an outline that the dialog clips', async ({ page }) => {
  await expect(page.locator('.note-row').first()).toBeVisible();
  await waitForShortcuts(page);
  await page.keyboard.press(paletteShortcut);
  const dialog = page.getByRole('dialog');
  const input = dialog.getByRole('combobox');
  await expect(input).toBeFocused();
  // The dialog zooms in as it opens; measure once it has settled.
  await page.waitForTimeout(500);
  const state = await dialog.locator('[cmdk-input-wrapper]').evaluate((row) => {
    const probe = document.createElement('div');
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--accent');
    document.body.appendChild(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(row);
    const field = getComputedStyle(row.querySelector('input')!);
    return { accent, color: style.borderBottomColor, width: style.borderBottomWidth, outline: field.outlineStyle, height: row.getBoundingClientRect().height };
  });
  expect(state.color).toBe(state.accent);
  expect(parseFloat(state.width)).toBeGreaterThan(1);
  expect(state.outline).toBe('none');
  // The row is the same height with and without focus.
  await input.evaluate((node) => (node as HTMLInputElement).blur());
  expect(state.height).toBe(await dialog.locator('[cmdk-input-wrapper]').evaluate((row) => row.getBoundingClientRect().height));
});

test('native overlay keeps toolbar actions clear of window controls', async ({ page }) => {
  await expect(page.locator('body')).toHaveClass(new RegExp('platform-' + process.platform));
  const bar = page.locator('.titlebar');
  await expect(bar).toBeVisible();
  await expect(bar.locator('.window-control, .neuron-logo, .neuron-logo-bg')).toHaveCount(0);
  await expect(bar.getByRole('button', { name: /^(Minimize|Maximize window|Restore window|Close)$/ })).toHaveCount(0);

  if (process.platform !== 'win32' && process.platform !== 'linux') return;
  await expect.poll(() => page.evaluate(() =>
    (navigator as Navigator & { windowControlsOverlay?: { visible: boolean } }).windowControlsOverlay?.visible,
  )).toBe(true);

  const geometry = await bar.evaluate((header) => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;left:env(titlebar-area-x,0px);width:env(titlebar-area-width,calc(100% - 140px));height:1px;pointer-events:none';
    document.body.appendChild(probe);
    const safe = probe.getBoundingClientRect();
    const buttons = [...header.querySelectorAll('button')].map((button) => {
      const rect = button.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    });
    probe.remove();
    return { left: safe.left, right: safe.right, height: header.getBoundingClientRect().height, buttons };
  });
  expect(geometry.height).toBe(40);
  for (const button of geometry.buttons) {
    expect(button.left).toBeGreaterThanOrEqual(geometry.left);
    expect(button.right).toBeLessThanOrEqual(geometry.right);
  }
});

for (const maximized of [false, true]) {
  test(`full screen removes the top row from a ${maximized ? 'maximized' : 'restored'} window`, async ({ app, page }) => {
    await expect(page.locator('.note-row').first()).toBeVisible();
    await expect(page.locator('body')).toHaveClass(new RegExp('platform-' + process.platform));
    const bar = page.locator('.titlebar');
    const content = page.locator('.workspace-grid > :nth-child(2)');
    await expect(bar).toBeVisible();
    await waitForShortcuts(page);

    // Exercise both grid variants: with and without a status bar.
    if (maximized) {
      await paletteCommand(page, 'Hide status bar');
      await expect(page.locator('.workspace-grid')).toHaveClass(/no-status/);
      await app.evaluate(({ BrowserWindow }) => new Promise<void>((resolve) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (win.isMaximized()) { resolve(); return; }
        win.once('maximize', () => resolve());
        win.maximize();
        // Linux CI's xvfb has no window manager, so nothing ever maximises and
        // no event comes; the full-screen checks below still apply there.
        setTimeout(resolve, 3000);
      }));
    }

    try {
      await setFullScreen(app, page, true);
      await expect(page.locator('body')).toHaveClass(/window-fullscreen/);
      await expect(bar).toBeHidden();
      await expect(content).toBeVisible();
      await expect.poll(() => content.evaluate((node) => node.getBoundingClientRect().top)).toBe(0);
      await expect.poll(() => page.locator('main').evaluate((node) => node.getBoundingClientRect().top)).toBe(8);

      // All toolbar actions, including the former menu-only ones, remain searchable.
      await page.keyboard.press(paletteShortcut);
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      for (const command of [
        'Open folder…', 'Create workspace…', 'Plugins & integrations',
        'Hide sidebar', 'Show left dock', 'Show right dock', 'Show bottom dock', 'Show workspace graph',
        'Collapse sidebar to icons', maximized ? 'Show status bar' : 'Hide status bar', 'Zen mode',
        'Move sidebar to the right', 'Reset layout',
      ]) {
        await dialog.getByRole('combobox').fill(command);
        await expect(dialog.getByRole('option', { name: command })).toBeVisible();
      }
      await page.keyboard.press('Escape');
      await paletteCommand(page, 'Collapse sidebar to icons');
      await paletteCommand(page, 'Expand sidebar');
      await expect.poll(() => content.evaluate((node) => node.getBoundingClientRect().top)).toBe(0);
    } finally {
      await setFullScreen(app, page, false);
    }

    await expect(page.locator('body')).not.toHaveClass(/window-fullscreen/);
    await expect(bar).toBeVisible();
    await expect.poll(() => content.evaluate((node) => node.getBoundingClientRect().top)).toBe(40);
  });
}

test('the full-screen palette works while the terminal has focus', async ({ app, page }) => {
  await setPluginEnabled(app, page, 'Workspace Terminal');
  await page.getByRole('button', { name: 'Show bottom peek', exact: true }).click();
  const terminal = page.locator('.xterm-helper-textarea');
  await expect(terminal).toBeVisible();
  await expect(terminal).toBeFocused();

  try {
    await setFullScreen(app, page, true);
    await expect(page.locator('.titlebar')).toBeHidden();
    await terminal.focus();
    await expect(terminal).toBeFocused();
    await paletteCommand(page, 'Hide bottom dock');
    await expect(terminal).toBeHidden();
  } finally {
    await setFullScreen(app, page, false);
  }
});

test('F11 enters and leaves full screen', async ({ app, page }) => {
  // Windows and Linux have no application menu, so this is their only way in.
  const isFullScreen = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen());
  await expect(page.locator('.note-row').first()).toBeVisible();
  await waitForShortcuts(page);
  try {
    await page.keyboard.press('F11');
    await expect.poll(isFullScreen).toBe(true);
    // The title bar follows the window's state through the body class.
    await expect(page.locator('body')).toHaveClass(/window-fullscreen/);
    await expect(page.locator('.titlebar')).toBeHidden();
    await page.keyboard.press('F11');
    await expect.poll(isFullScreen).toBe(false);
    await expect(page.locator('body')).not.toHaveClass(/window-fullscreen/);
    await expect(page.locator('.titlebar')).toBeVisible();
  } finally {
    await setFullScreen(app, page, false);
  }
});

test('theme changes reach the native overlay and invalid colors are ignored', async ({ app, page }) => {
  test.skip(process.platform !== 'win32' && process.platform !== 'linux', 'Only Windows and Linux use an overlay');
  await expect(page.locator('.note-row').first()).toBeVisible();
  await waitForShortcuts(page);
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const original = win.setTitleBarOverlay.bind(win);
    const state = globalThis as unknown as { overlayCalls: { color?: string; symbolColor?: string }[] };
    state.overlayCalls = [];
    win.setTitleBarOverlay = (options) => {
      state.overlayCalls.push(options);
      original(options);
    };
  });

  // Settings is its own window; the theme chosen there has to reach this
  // window's page and, through it, this window's native buttons.
  const [settings] = await Promise.all([app.waitForEvent('window'), paletteCommand(page, 'Open settings')]);
  await settings.waitForLoadState('domcontentloaded');
  const read = () => {
    const style = getComputedStyle(document.documentElement);
    return { color: style.getPropertyValue('--nav').trim(), symbolColor: style.getPropertyValue('--ink').trim() };
  };
  // Dark, light, dark again: each switch recolours the native buttons.
  const overlayFor: Record<string, unknown> = {};
  for (const [name, scheme] of [['Nord', 'dark'], ['Light', 'light'], ['Graphite', 'dark']] as const) {
    const button = settings.getByRole('group', { name: 'Application theme' }).getByRole('button', { name: new RegExp('^' + name) });
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    const chosen = await settings.evaluate(read);
    await expect.poll(() => page.evaluate(read)).toEqual(chosen);
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    const colors = await page.evaluate(read);
    await expect.poll(() => app.evaluate(() =>
      (globalThis as unknown as { overlayCalls: unknown[] }).overlayCalls.at(-1),
    )).toEqual(colors);
    overlayFor[name] = colors;
  }
  expect(overlayFor.Light).not.toEqual(overlayFor.Nord);
  expect(overlayFor.Light).not.toEqual(overlayFor.Graphite);

  const calls = await app.evaluate(() => (globalThis as unknown as { overlayCalls: unknown[] }).overlayCalls.length);
  await page.evaluate(async () => {
    const api = (window as unknown as { electronAPI: any }).electronAPI;
    await api.windowControls.setOverlayColors({ color: 'invalid', symbolColor: '#ffffff' });
    await api.windowControls.setOverlayColors({ color: '#ffffff', symbolColor: null });
  });
  expect(await app.evaluate(() => (globalThis as unknown as { overlayCalls: unknown[] }).overlayCalls.length)).toBe(calls);
});
