import { test as base, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
// Plain JS so the screenshot script can share it. e2e/ is outside both
// tsconfigs, so there is nothing to type here.
// @ts-expect-error -- untyped .mjs helper, covered by tools/procs.test.mjs
import { shutdown, sweepStrandedApps } from '../tools/scripts/procs.mjs';

const repoRoot = resolve(__dirname, '..');

/** The stale-workspace sweep is a once-per-run job, not a per-test one. */
let sweptThisRun = false;

/**
 * Every test gets its own throwaway workspace and userData directory.
 *
 * This is not tidiness. The app writes to its workspace as you use it -- a
 * canvas records node positions, a .db records rows, views persist variables --
 * so a suite pointed at examples/demo-repo would rewrite the committed demo
 * content as a side effect of running, and the diff would show up as unrelated
 * churn in someone's next commit. Point tests at a copy, always.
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
 * Software WebGL, but only where there is no hardware to use.
 *
 * The graph renders through Sigma, which needs a WebGL context. CI's Linux
 * runner has a display (xvfb) but no GPU, and the macOS runner is a VM with no
 * GPU either, so `new Sigma(...)` threw there and the app showed its "needs
 * WebGL" message -- the graph tests failed on both while passing on the Windows
 * machine they were written on.
 *
 * Not forced on a developer machine, and not on Windows CI either -- that runner
 * already has a working GL path, which is why the graph tests passed there while
 * both others failed. Turning it on anyway bought nothing and cost four minutes
 * a run, and the palette race in T-012 started losing inside the wider window.
 *
 * SwiftShader draws the same pixels on a different schedule, so it goes only
 * where there is no alternative. Supplying a GPU that a runner lacks is a
 * different thing from changing how the app renders for everyone who works on
 * it, and none of this reaches the shipped app: these are test-launch switches.
 *
 * Two SwiftShader modes. `swiftshader` stands SwiftShader in for the whole GPU,
 * which is what Linux has always used. On the macOS runner that stopped giving
 * WebGL with Electron 45 (Chromium 156) though the same three switches worked on
 * Electron 42, so macOS uses `swiftshader-webgl`: Chromium's documented opt-in
 * for software WebGL alone, the replacement for the automatic fallback it
 * removed (docs/gpu/swiftshader.md). Both need `--enable-unsafe-swiftshader`.
 *
 * `NEURON_SOFTWARE_GL=1` forces the platform's mode anywhere, and
 * `NEURON_SOFTWARE_GL=webgl` forces `swiftshader-webgl`, which is how a runner's
 * failure is reproduced on a Windows desktop in a minute rather than a
 * ten-minute push and wait.
 */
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
    // Sweep ONCE per run, not per test. Teardown deletes nothing (below), so
    // leftovers accumulate; sweeping the whole pile before each of 23 tests is
    // slow enough to blow Playwright's worker-teardown budget by itself -- the
    // same failure the sweep was introduced to fix, reintroduced from the other
    // end. 166 stale directories had built up before this was noticed.
    //
    // Cleanup happens HERE, not in teardown:
    // Electron holds file handles on Windows after close -- the main process
    // watches this directory with chokidar and HTML views add webview partitions
    // and loopback sessions on top -- so deleting on the way out raced those
    // handles and blew Playwright's 60s worker-teardown budget. That surfaced as
    // a different test failing every run, because the timeout attaches to
    // whichever test the worker happened to be on. Deleting on the way IN has no
    // race: nothing holds those directories any more.
    if (!sweptThisRun) {
      sweptThisRun = true;
      // Bounded on purpose. Each leftover holds an Electron userData directory
      // -- tens of megabytes of GPU and code cache, not the 144K workspace --
      // so deleting a full backlog costs minutes and lands entirely inside the
      // first test's fixture, which is how it blew the worker-teardown budget.
      // A few per run drains the backlog across runs without any single run
      // paying for it.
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

      // And the processes, not just their directories. Teardown covers the
      // normal path; this covers Ctrl-C and crashed workers, which leave a full
      // tree running with nothing left to clean it up. Scoped to command lines
      // naming one of our throwaway user-data directories and to processes over
      // ten minutes old, so a developer's own `npm run dev` and a suite running
      // in a second terminal are both out of reach.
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

    // Hand the delete to a detached OS process and return immediately.
    //
    // Three earlier attempts each failed differently: deleting synchronously
    // blocked on Electron's file handles and blew the 60s worker-teardown
    // budget; deleting nothing let the backlog grow to 299 directories, each
    // holding tens of megabytes of Electron cache; and a bounded sweep removed
    // 5 per run while every run created 23, which is a losing race.
    //
    // Detached costs teardown nothing and the OS finishes after the handles
    // drop. If it fails there is no consequence: the bounded sweep is still
    // there as a backstop.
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
        // A real keychain on the Linux runner, which has no desktop session and
        // so no Secret Service of its own: Chromium would fall back to its
        // plain-text store there, and Neuron (by design) refuses to keep a key
        // in that. ci.yml starts an unlocked gnome-keyring on a session bus
        // before the e2e steps, and this preload points Electron at it.
        //
        // Not `--password-store=gnome-libsecret` on the command line: Playwright's
        // own preload appends `--password-store=basic` after the command line is
        // read, and the later value wins, so the app never saw the keychain and
        // the key tests skipped. linux-keychain.cjs runs after that preload and
        // sets the switch back. It selects a real backend -- nothing here fakes
        // encryption -- and is off everywhere else, where Chromium's own choice
        // is the one users get. Preload flags go before the app's script.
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

    // Stub shell.openExternal for EVERY test, before a single line runs.
    //
    // This is not optional hygiene. main.ts hands any blocked navigation to the
    // OS browser (`shell.openExternal`), so a test that drives the app frame at
    // an external URL opens a real tab in the developer's real browser -- once
    // per hostile URL, per run, forever. It leaks out of the test process
    // entirely, which no assertion can catch and no teardown can undo.
    // Stubbing here rather than per-test means a future spec cannot forget.
    await app.evaluate(({ shell }) => {
      const store = globalThis as unknown as { __openExternal?: string[] };
      store.__openExternal = [];
      shell.openExternal = async (url: string) => { store.__openExternal!.push(url); };
    });

    // Say once which GL this run has, where it chose software GL: a runner
    // without WebGL fails every graph test with the same "needs WebGL" message,
    // and this line says whether the switches arrived and what Chromium did
    // with them, without another push to find out.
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

    // Close, then verify -- do not trust the promise.
    //
    // The previous version escalated to a kill only when `close()` failed to
    // resolve inside five seconds. It is entirely possible for close to resolve
    // while the process keeps running, and when that happened nothing killed
    // anything: eighteen Electron trees accumulated over two hours of runs and
    // were only noticed when one of them held a file lock that broke a build.
    //
    // `shutdown` asks the operating system whether the pid is still there and
    // kills the whole tree if it is. The tree matters -- renderer, GPU and
    // utility children inherit the worker's stdio, and orphans holding those
    // pipes are why a green run of 40 tests once failed on worker teardown.
    const outcome = await shutdown(app);
    if (outcome === 'survived') {
      // Never silent. A process that outlives SIGKILL means something changed,
      // and the next symptom would be an unrelated file lock hours later.
      console.warn('[fixtures] Electron survived shutdown; a stray process is still running.');
    }
  },

  page: async ({ app }, use) => {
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
    await page.evaluate(watchCsp);
    await use(page);
  },
});

export const expect = test.expect;

/**
 * Open a note through the command palette.
 *
 * Not by clicking its `.note-row`: a note inside a collapsed folder has no row
 * in the DOM at all, so a row click is a test that silently depends on where
 * the note happens to live. The palette searches the whole workspace, so this
 * keeps working when notes are reorganised -- which is exactly what broke the
 * specs that used to click rows for `markdown-basics`.
 *
 * The title-bar trigger rather than Ctrl+K: the shortcut runs through a global
 * keydown handler attached on mount, so a press issued while the renderer is
 * still hydrating lands nowhere. Retrying is worse, not better -- the binding
 * TOGGLES, so a second press closes what the first opened.
 */
export async function openNote(page: Page, path: string) {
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
}

/**
 * Open the Settings window at a section and return its page.
 *
 * Settings, Plugins and Workspaces are sections of one separate window. When it
 * is not open yet, asking opens it; when it is, the same window is told which
 * section to show. `trigger` is the click to test, if any; by default the
 * workspace window asks through the bridge, as its sidebar does.
 */
export async function openSettings(app: ElectronApplication, page: Page, section: string, trigger?: () => Promise<unknown>): Promise<Page> {
  const ask = () => (trigger ? trigger() : page.evaluate((s) => (window as unknown as { electronAPI: any }).electronAPI.windowControls.openPage(s), section));
  let settings = app.windows().find((w) => w.url().includes('window=settings'));
  if (settings) await ask();
  else [settings] = await Promise.all([app.waitForEvent('window'), ask()]);
  await settings.waitForLoadState('domcontentloaded');
  await expect(settings.locator(`[data-settings-section="${section}"]`)).toBeVisible();
  return settings;
}

/**
 * Open this workspace window's Workspace settings dialog and return it.
 * Plugins opens through the palette, which is there whatever the sidebar
 * shows; General through the workspace switcher.
 */
export async function openWorkspaceSettings(page: Page, section: 'plugins' | 'general' = 'plugins') {
  if (section === 'plugins') {
    await page.getByRole('button', { name: /Search & commands/ }).click();
    const palette = page.locator('[role="dialog"]');
    await palette.locator('input').first().fill('Plugins');
    await palette.getByRole('option', { name: /Plugins & integrations/ }).click();
  } else {
    await page.locator('.titlebar').getByRole('button').first().click();
    await page.getByRole('menuitem', { name: 'Workspace settings…' }).click();
  }
  const dialog = page.locator('[data-workspace-settings]');
  await expect(dialog).toHaveAttribute('data-workspace-settings', section);
  return dialog;
}

/**
 * Switch a built-in plugin on or off for this window's workspace, in its
 * Workspace settings dialog, then close the dialog. `app` is unused now that
 * this happens in the workspace window; it stays so callers need not change.
 */
export async function setPluginEnabled(_app: ElectronApplication, page: Page, name: string, on = true) {
  const dialog = await openWorkspaceSettings(page, 'plugins');
  await dialog.getByPlaceholder('Search plugins').fill(name);
  const toggle = dialog.getByRole('switch', { name: `Enable ${name}` });
  await expect(toggle).toBeVisible();
  await toggle.setChecked(on);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/**
 * Close the open menu the way a press outside it does.
 *
 * Every attempt to do this through the window's input has been flaky somewhere:
 * Escape does not close menus under xvfb on Linux or on the macOS runner,
 * clicking (1, 1) lands in the macOS title-bar drag region, and a mouse click
 * inside the focused editor group still left the menu open on the macOS runner
 * now and then. Each of those depends on where the OS puts an off-screen window
 * and on what is under one pixel at that moment.
 *
 * A Radix menu closes on a `pointerdown` that reaches `document` from outside
 * its own React tree (DismissableLayer listens there). So dispatch exactly
 * that, on `document.body`: outside the menu, outside the React root, and
 * independent of hit-testing and window placement, followed by the matching
 * `pointerup` so nothing listening for a press (react-resizable-panels starts
 * tracking one on any pointerdown at the body) is left mid-press.
 *
 * Pressed again until the menu reports it has closed. One press was not always
 * enough on the Linux runner: two right-click menus stayed open after it while
 * the same press closed the same kind of menu in editor-groups.spec.ts, and
 * Windows never reproduced it. DismissableLayer can swallow exactly one outside
 * press in two ways: it starts listening a tick after the menu mounts, and it
 * counts the first document pointerdown after any press that went through the
 * menu's own React tree as "inside" (that is how it learns such a press ended).
 * A second press is still an outside press, so this closes only a menu that a
 * user's second click would close, and a menu that never closes still fails
 * here, saying the dismiss did not happen rather than surfacing later.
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
