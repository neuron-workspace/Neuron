# Architecture

Neuron is a two-process Electron application with a narrow preload bridge.

## Main process

The main process owns privileged operations: application windows, repository selection, filesystem reads and writes, file watching, settings persistence, shell access, terminal execution, and approved network requests. The renderer never receives direct Node.js access.

`src/main/main.ts` only boots the app, creates windows, opens a workspace and binds it to its window (with that window's file watcher), applies the security guards, and holds the single-instance lock. The IPC handlers live in `src/main/ipc/`, one module per area: `notes.ts` (workspace files, history), `workspace.ts` (repositories and templates), `settings.ts` (settings and secrets), `terminal.ts`, `ai.ts` (network and AI), `window.ts` (window controls, Settings window, browser helpers) and `sync.ts`. `ipc/context.ts` holds the state they share: the window-to-workspace map, the settings store, and the sender checks.

Installed builds load `dist/renderer/index.html`. Development builds load the local Vite server. The packaged demo repository and window icon resolve from `process.resourcesPath`; development resolves them from the project tree.

## Preload bridge

`src/main/preload.ts` exposes explicit IPC methods through `contextBridge`. `contextIsolation` remains enabled and `nodeIntegration` remains disabled. Add new privileged capabilities as small typed methods rather than exposing `ipcRenderer` or Node modules wholesale.

## Renderer

The React renderer owns workspace state, navigation, note tabs, CodeMirror editing, preview rendering, graph interactions, themes, and plugin presentation. `src/renderer/electron.d.ts` describes the bridge available to renderer code.

## Notes and repositories

A repository is an ordinary folder. Neuron scans `.md`, `.mdx`, `.html`, `.db`, `.canvas`, and `.neuron` configuration files, stores paths relative to the selected repository, and writes text without converting the document into a proprietary format. Chokidar reports external changes back to the renderer.

## File-driven surfaces

`src/renderer/shell/index.ts` holds the registry: `getSurface(path)` maps a file extension to a surface component that replaces the Markdown editor. `.db` renders a Notion-style database, `.canvas` a JSON Canvas board, and `.html` a sandboxed view — user-authored HTML rendered in an isolated webview against a token-authenticated loopback API (see [htmx-views.md](htmx-views.md)).

`neuron.config` is still supported as the internal workspace shell layout. It uses the same layout parser and panel renderers, but it is not a public surface extension.

## HTMX view server

`src/main/htmx/` implements the local view server: loopback-only, ephemeral port, per-view session tokens, capability manifests with default-deny permissions, and glob path policies. The server module is Electron-free and covered by `tools/unit/htmx-views.test.mjs`.

## Terminal and automations

The main process spawns interactive PTYs with `node-pty` in `src/main/ipc/terminal.ts` (`terminal:spawn/write/resize/kill`, streamed over `terminal:data`); the renderer renders them with xterm.js (`features/terminal/XtermTerminal.tsx`). node-pty ships ABI-stable N-API prebuilds, so packaging sets `npmRebuild: false` and unpacks it from the asar. Automations are named command sequences stored in settings and run in the visible workspace terminal through `features/terminal/terminal-bus.ts`, the same path a `<Run>` button uses; there is no hidden `child_process` runner.

## Settings

Application and plugin settings are stored as JSON in Electron's user-data directory. A migration path preserves settings created by older AutoNote builds. Credentials are not bundled into renderer assets or committed to the repository.

## Markdown and MDX

CodeMirror provides raw and live editing. The reading/split preview supports headings, lists, tasks, tables, quotes, code, wiki-links, and the built-in MDX component set. Plugin-provided MDX components are registered through the plugin host.

## Plugin boundary

Plugins are local modules activated by the host. A plugin can register commands, panels, and MDX components. Runtime access is capability-based: active note context, note creation/opening, namespaced storage, and approved AI/network bridges. Panels explicitly choose a `side` or `bottom` location.

## Packaging

Vite emits renderer assets to `dist/renderer`; TypeScript emits the main process to `dist/main`. Electron Builder packages those outputs, the canonical icon, and example repository. GitHub Actions performs platform-native release builds from version tags.
