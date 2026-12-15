import { test as base, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
// Plain JS so the screenshot script can share it. e2e/ is outside both
// tsconfigs, so there is nothing to type here.
// @ts-expect-error -- untyped .mjs helper, covered by tools/procs.test.mjs
import { shutdown, sweepStrandedApps } from '../tools/scripts/procs.mjs';
import { recordTiming, timeStep } from './timing';

const repoRoot = resolve(__dirname, '..');

/** The stale-workspace sweep is a once-per-run job, not a per-test one. */
let sweptThisRun = false;

/**
 * Every test gets its own throwaway workspace and userData directory: the app
 * writes to its workspace as you use it, so pointing at examples/demo-repo
 * would rewrite the committed demo content.
 */
export interface AppFixture {
  app: ElectronApplication;
  page: Page;
  workspace: string;
  prepareWorkspace: ((directory: string) => void | Promise<void>) | null;
  /** Extra Chromium switches for this test's app, e.g. `--disable-gpu` to see the app without WebGL. */
  launchArgs: string[];
  launchTiming: { startedAt: number };
}

/** The GPU state is logged once per worker, not once per test. */
let gpuLogged = false;

/**
 * Software WebGL, but only where there is no GPU (Linux and macOS CI).
 * Sigma needs WebGL; without it the graph tests failed there. Not forced on dev
 * machines or Windows CI: it cost four minutes a run and broke the T-012 race.
 * `swiftshader` replaces the whole GPU (Linux); macOS uses `swiftshader-webgl`
 * because the full mode stopped giving WebGL on Electron 45 (docs/gpu/swiftshader.md).
 * `NEURON_SOFTWARE_GL=1` forces the platform mode, `=webgl` forces the macOS one.
 * Test-launch only. */
function softwareGlArgs(): string[] {
  const forced = process.env.NEURON_SOFTWARE_GL;
  if (!forced && !(process.env.CI && process.platform !== 'win32')) return [];
  const angle = forced === 'webgl' || process.platform === 'darwin' ? 'swiftshader-webgl' : 'swiftshader';
  return ['--use-gl=angle', `--use-angle=${angle}`, '--enable-unsafe-swiftshader'];
}

export const test = base.extend<AppFixture>({
  prepareWorkspace: [null, { option: true }],
  launchArgs: [[], { option: true }],
  launchTiming: async ({}, use) => { await use({ startedAt: 0 }); },
  workspace: async ({ prepareWorkspace }, use) => {
    // Sweep once per run, and on the way IN: Electron holds file handles on
    // Windows after close, so deleting on the way out raced them and blew
    // Playwright's 60s worker-teardown budget (as a different test each run).
    if (!sweptThisRun) {
      sweptThisRun = true;
      // Bounded: each leftover is tens of MB of Electron cache, so a full
      // backlog inside the first fixture also blew the teardown budget.
      const stale = Date.now() - 60 * 60 * 1000;
      let budget = 5;
      for (const name of readdirSync(tmpdir())) {
        if (budget <= 0) break;
        if (!name.startsWith('neuron-e2e-')) continue;
        const dir = join(tmpdir(), name);
        try {
          if (statSync(dir).mtimeMs < stale) { rmSync(dir, { recursive: true, force: true }); budget--; }
        } catch { /* another run owns it, or the OS already reaped it */ }
      }

      // Also the processes: covers Ctrl-C and crashed workers. Scoped to our
      // throwaway user-data dirs and processes over ten minutes old, so a
      // developer's `npm run dev` or a second suite is out of reach.
      const strays = sweepStrandedApps();
      if (strays > 0) console.warn(`[fixtures] killed ${strays} Electron process(es) stranded by an earlier run.`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'neuron-e2e-'));
    const workspace = join(dir, 'workspace');
    if (prepareWorkspace) {
      mkdirSync(workspace, { recursive: true });
      await prepareWorkspace(workspace);
    } else {
      cpSync(join(repoRoot, 'examples', 'demo-repo'), workspace, { recursive: true });
    }
    await use(workspace);

    // Detached delete: synchronous deletes blocked on Electron's handles, doing
    // nothing let the backlog grow, and the bounded sweep alone loses the race.
    // If it fails, the sweep above is the backstop.
    try {
      spawn(process.platform === 'win32' ? 'cmd' : 'rm',
        process.platform === 'win32' ? ['/c', 'rmdir', '/s', '/q', dir] : ['-rf', dir],
        { detached: true, stdio: 'ignore' }).unref();
    } catch { /* the sweep collects it */ }
  },

  app: async ({ workspace, launchTiming, launchArgs }, use) => {
    // Pre-seed settings so the app opens our copy instead of running its
    // first-launch demo-repo discovery, which would reach the real one.
    const userData = join(workspace, '..', 'userData');
    mkdirSync(userData, { recursive: true });
    writeFileSync(
      join(userData, 'neuron-settings.json'),
      JSON.stringify({ repositories: { current: workspace, recent: [workspace] }, seededDemo: true }, null, 2),
    );

    const background = process.env.NEURON_E2E_VISIBLE !== '1';
    const linuxCi = !!process.env.CI && process.platform === 'linux';
    // A test that takes the GPU away is testing the app without WebGL; giving
    // it SwiftShader back would test nothing.
    const softwareGl = launchArgs.includes('--disable-gpu') ? [] : softwareGlArgs();
    launchTiming.startedAt = performance.now();
    const app = await electron.launch({
      args: [
        // A real keychain on the Linux runner (ci.yml starts gnome-keyring);
        // Neuron refuses Chromium's plain-text store. Not a command-line
        // `--password-store`: Playwright's preload appends `=basic` later and
        // wins, so linux-keychain.cjs sets it back. Preload flags go before the
        // app's script.
        ...(linuxCi ? ['-r', join(repoRoot, 'e2e', 'linux-keychain.cjs')] : []),
        join(repoRoot, 'dist', 'main', 'main.js'),
        `--user-data-dir=${userData}`,
        // Software WebGL where a runner has no GPU; see softwareGlArgs. GPU
        // switches are not among those Playwright's preload appends, so these
        // reach Chromium as given (the GPU log below says what it made of them).
        ...softwareGl,
        ...launchArgs,
        // Windows marks an off-screen window as occluded and Chromium then stops
        // painting it, which would stall every test waiting on a frame.
        ...(background ? ['--disable-features=CalculateNativeWinOcclusion'] : []),
      ],
      cwd: repoRoot,
      // Off-screen and unfocused, so a run does not take over the screen. Set
      // NEURON_E2E_VISIBLE=1 to watch the windows instead.
      env: { ...process.env, ...(background ? { NEURON_E2E_BACKGROUND: '1' } : {}) },
    });

    // Stub shell.openExternal for every test: main.ts hands blocked navigations
    // to the OS browser, which would open real tabs for each hostile URL. Doing
    // it here means a future spec cannot forget.
    await app.evaluate(({ shell }) => {
      const store = globalThis as unknown as { __openExternal?: string[] };
      store.__openExternal = [];
      shell.openExternal = async (url: string) => { store.__openExternal!.push(url); };
    });

    // Log once which GL this run got, so a "needs WebGL" failure says whether
    // the switches arrived.
    if (!gpuLogged && softwareGl.length) {
      gpuLogged = true;
      const switches = await app.evaluate(({ app: electronApp }) => ({
        useGl: electronApp.commandLine.getSwitchValue('use-gl'),
        useAngle: electronApp.commandLine.getSwitchValue('use-angle'),
        unsafeSwiftShader: electronApp.commandLine.hasSwitch('enable-unsafe-swiftshader'),
      }));
      // Asked of the page, not of getGPUFeatureStatus(): with swiftshader-webgl
      // that reports webgl "disabled_off" while the page draws WebGL fine.
      const first = await app.firstWindow();
      await first.waitForLoadState('domcontentloaded', { timeout: 90_000 });
      const webgl = await first.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl2');
        const info = gl?.getExtension('WEBGL_debug_renderer_info');
        return gl ? (info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'available') : 'unavailable';
      }).catch((error: unknown) => `not checked: ${String(error)}`);
      console.log(`[gpu] ${JSON.stringify({ ...switches, webgl })}`);
    }

    await use(app);

    // Close, then verify: close() can resolve while the process keeps running.
    // `shutdown` asks the OS whether the pid is still there and kills the whole
    // tree (orphaned children holding the worker's stdio fail worker teardown).
    const outcome = await shutdown(app);
    if (outcome === 'survived') {
      // Never silent. A process that outlives SIGKILL means something changed,
      // and the next symptom would be an unrelated file lock hours later.
      console.warn('[fixtures] Electron survived shutdown; a stray process is still running.');
    }
  },

  page: async ({ app, launchTiming }, use) => {
    const page = await app.firstWindow();
    page.on('console', (message) => {
      if (/Content Security Policy|\[CSP\]/i.test(message.text())) console.warn(message.text());
    });
    const watchCsp = () => document.addEventListener('securitypolicyviolation', (event) => {
      console.error(`[CSP] ${event.effectiveDirective}: ${event.blockedURI}`);
    });
    await page.addInitScript(watchCsp);
    // Generous, because this is Electron cold-starting against a Vite dev server
    // that compiles on first request. On a loaded CI runner individual tests were
    // taking 15-20s just to reach this point, and the 30s default tipped two of
    // them over -- a slow machine, not a broken app.
    await page.waitForLoadState('domcontentloaded', { timeout: 90_000 });
    // The app itself is a lazy chunk (src/renderer/main.tsx) that the dev server
    // compiles on first request; wait for it to render, not just for the page.
    await page.locator('#root > *').first().waitFor({ state: 'attached', timeout: 90_000 });
    await page.evaluate(watchCsp);
    if (launchTiming.startedAt > 0) recordTiming('open-workspace', 'first-window-ready', performance.now() - launchTiming.startedAt);
    await use(page);
  },
});

export const expect = test.expect;

/**
 * Open a note through the command palette, not its `.note-row`: a note in a
 * collapsed folder has no row in the DOM. The title-bar trigger rather than
 * Ctrl+K: the shortcut is attached on mount, and it toggles, so a retry would
 * close the palette.
 */
export async function openNote(page: Page, path: string) {
  return timeStep('open-note', path, async () => {
    const trigger = page.getByRole('button', { name: /Search & commands/ });
    await expect(trigger).toBeVisible();
    await trigger.click();

    const dialog = page.locator('[role="dialog"]');
    await expect(dialog).toBeVisible();

    // Filter first. The unfiltered list is long enough that the wanted entry may
    // be scrolled out of view, and a click on an off-screen item never lands.
    await dialog.getByRole('combobox').or(dialog.locator('input')).first().fill(path);
    await dialog.getByText(path, { exact: false }).first().click();
    await expect(dialog).toBeHidden();
  });
}

/** Add a folder to Recent, as opening it once would: repository.switch only opens known folders. */
export async function rememberWorkspace(app: ElectronApplication, dir: string) {
  await app.evaluate(({ app: electronApp }, folder) => {
    const fs = process.mainModule!.require('node:fs') as typeof import('node:fs');
    const file = `${electronApp.getPath('userData')}/neuron-settings.json`;
    const settings = JSON.parse(fs.readFileSync(file, 'utf-8'));
    settings.repositories = { ...settings.repositories, recent: [...(settings.repositories?.recent ?? []), folder] };
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  }, dir);
}

/**
 * Open the Settings window (one window, many sections) at a section and return
 * its page. `trigger` is the click to test; by default the bridge is asked, as
 * the sidebar does.
 */
export async function openSettings(app: ElectronApplication, page: Page, section: string, trigger?: () => Promise<unknown>): Promise<Page> {
  return timeStep('open-settings', section, async () => {
    const ask = () => (trigger ? trigger() : page.evaluate((s) => (window as unknown as { electronAPI: any }).electronAPI.windowControls.openPage(s), section));
    // Find it by URL: the next 'window' event is not always Settings (CI once handed back the workspace window).
    const find = () => app.windows().find((w) => w.url().includes('window=settings'));
    await ask();
    await expect.poll(() => find() !== undefined, { timeout: 30_000 }).toBe(true);
    const settings = find()!;
    await settings.waitForLoadState('domcontentloaded');
    await expect(settings.locator(`[data-settings-section="${section}"]`)).toBeVisible();
    return settings;
  });
}

/**
 * Open the workspace section in the shared Settings window and return it.
 */
export async function openWorkspaceSettings(app: ElectronApplication, page: Page, section: 'plugins' | 'general' = 'plugins') {
  const settings = await openSettings(app, page, section);
  return settings.locator(`[data-settings-section="${section}"]`);
}

export async function setPluginEnabled(app: ElectronApplication, page: Page, name: string, on = true) {
  const section = await openWorkspaceSettings(app, page, 'plugins');
  await section.getByPlaceholder('Search plugins').fill(name);
  await section.getByRole('switch', { name: `Enable ${name}` }).setChecked(on);
}

/**
 * Close the open menu the way a press outside it does. Escape and clicks are
 * flaky across xvfb and macOS window placement, so dispatch the `pointerdown`
 * (plus `pointerup`, for react-resizable-panels) that Radix's DismissableLayer
 * listens for on `document.body`. Repeated until closed: the layer can swallow
 * one outside press (it listens a tick late and counts the first press after
 * an in-tree one as inside). A menu that never closes still fails here.
 */
export async function closeMenuByClickingOutside(page: Page) {
  const open = page.locator('[role="menu"][data-state="open"]');
  await expect(open).toHaveCount(1);
  await expect(async () => {
    await page.evaluate(() => {
      const press = { bubbles: true, cancelable: true, composed: true, pointerType: 'mouse', isPrimary: true, button: 0 };
      document.body.dispatchEvent(new PointerEvent('pointerdown', { ...press, buttons: 1 }));
      document.body.dispatchEvent(new PointerEvent('pointerup', { ...press, buttons: 0 }));
    });
    await expect(open).toHaveCount(0, { timeout: 1_000 });
  }, 'the open menu should close on a press outside it').toPass({ timeout: 10_000 });
}

/**
 * Whether this app instance can keep a key, by the same rule as secretCodec()
 * in src/main/ipc/settings.ts: encryption available, and on Linux not Chromium's
 * plain-text fallback. Logged, so a CI run says which keychain it had.
 */
export async function keychain(app: ElectronApplication) {
  const state = await app.evaluate(({ safeStorage }) => ({
    available: safeStorage.isEncryptionAvailable(),
    backend: process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : process.platform,
  }));
  const usable = state.available && state.backend !== 'basic_text';
  console.log(`[keychain] ${JSON.stringify({ ...state, usable })}`);
  return { ...state, usable };
}

/** URLs the app handed to the OS browser, recorded by the stub above. */
export function openedExternally(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { __openExternal?: string[] }).__openExternal ?? []);
}
