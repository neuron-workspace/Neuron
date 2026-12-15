# Neuron architecture walkthrough

Neuron is an Electron workspace over ordinary local files. The workspace is the source of note content; application settings, recovery history, and sync state live under Electron `userData`. The paths below describe the current implementation, not planned phases.

## 1. Processes and boundaries

| Part | What it does | Key files and decision |
| --- | --- | --- |
| Main | Creates workspace and Settings windows; owns filesystem access, IPC handlers, settings, secrets, journal, view server, and sync hosts. Each window is associated with its own workspace. `main.ts` only boots the app, creates windows, opens and binds a workspace and its watcher, applies the security guards, and holds the single-instance lock; the IPC handlers live in `ipc/*.ts`, with the shared window and settings state in `ipc/context.ts`. | [`main.ts`](../../src/main/main.ts), [`ipc/`](../../src/main/ipc/), [`ipc/context.ts`](../../src/main/ipc/context.ts), [`workspace-windows.ts`](../../src/shared/workspace-windows.ts). D41 keeps workspace writes here. |
| Preload | Exposes a limited `window.electronAPI` through `contextBridge`; renderer calls become IPC. Workspace windows use sandboxing, context isolation, and no Node integration. | [`preload.ts`](../../src/main/preload.ts), [`main.ts`](../../src/main/main.ts) (window options). |
| Renderer | React UI: explorer, tabs, editors, file surfaces, Settings, and built-in plugins. It holds open document text and display state, then asks main to persist changes. | [`App.tsx`](../../src/renderer/shell/App.tsx), [`shell/index.ts`](../../src/renderer/shell/index.ts) (surface registry). |
| Sync utility process | One per open, configured workspace. Runs folder-store sync, cryptography, verification, and planning. It requests workspace reads and writes from main over messages. | [`sync/host.ts`](../../src/main/sync/host.ts), [`sync/worker.ts`](../../src/main/sync/worker.ts). D41. |
| HTML view server | An HTTP server **inside main**, not another OS process. It binds an ephemeral `127.0.0.1` port and serves approved workspace HTML, assets, and capability-checked API routes to isolated webviews. | [`htmx/index.ts`](../../src/main/htmx/index.ts), [`htmx/server.ts`](../../src/main/htmx/server.ts). D31. |

## 2. Opening, editing, and saving a note

| Step | Current path |
| --- | --- |
| Open | The explorer or a link passes a workspace-relative path to `App.handleSelectNote`. A single click normally opens a replaceable preview tab; a kept tab persists. `App` reads the selected file once for all editor groups showing it through `electronAPI.readNote` → main's `notes:read`. |
| Render | `.md`/`.mdx` use reading, live, or split editing views; other extensions select registered surfaces (for example HTML, database, canvas, CSV). CodeMirror is the text editor. The renderer also reads listed notes into memory for links, tags, graph, and search, excluding workspace configuration and CSV from that knowledge data. |
| Edit | An editor change reaches `App.writeDoc`, which updates the shared in-memory document immediately and sends `writeNote(path, text, baseHash)`. All groups showing that path share this save route. |
| Save | Main resolves and guards the path, limits file size, serializes saves per file, checks the disk version against the supplied hash, captures an overwrite pre-image in the journal, then writes a synced temporary file and renames it over the target. A held Windows rename is retried; an attended save can fall back to an in-place write. |
| External change | The watcher tells the renderer to reread. If the disk changed while a local edit was pending, main returns a conflict instead of overwriting it; the UI offers the local or disk version. |

Key files: [`App.tsx`](../../src/renderer/shell/App.tsx), [`Editor.tsx`](../../src/renderer/features/editor/Editor.tsx), [`ipc/notes.ts`](../../src/main/ipc/notes.ts), [`save-file.ts`](../../src/main/save-file.ts), [`journal.ts`](../../src/main/journal.ts). D19 makes the journal cover destructive writes; D42 gives unattended sync writes stricter capture behavior.

## 3. Workspace, files, and watcher

A workspace is a chosen folder, remembered in settings and reopenable in its own window. Main's walk lists files, folders (including empty ones), sizes, and modification times without following directory symlinks; it skips dot entries except root `.neuron` and stops at the entry cap. `notes:list` is the narrower set of notes and Neuron document types; `workspace:entries` feeds the full explorer. The shared kind table routes `.html`, `.db`, `.canvas`, diagrams, CSV, media, and text, while refusing executable and shell-script types. Unknown extensions open as text only after byte sniffing. Path and symlink checks protect main's file operations; media loads through a tokenized `neuron-file://` URL rather than a text read.

Main watches each open workspace with recursive `fs.watch` where available and Chokidar otherwise. It debounces and inspects the settled disk state, sends file events to the renderer, and asks it to refresh listings for structural changes. The renderer also refreshes on focus. Watch exhaustion stops watching and shows a notice; it does not stop the workspace. Key files: [`ipc/notes.ts`](../../src/main/ipc/notes.ts) (listing and file handlers), [`workspace-walk.ts`](../../src/main/workspace-walk.ts), [`file-kinds.ts`](../../src/shared/file-kinds.ts), [`repoPath.ts`](../../src/main/repoPath.ts), [`safe-fs.ts`](../../src/main/safe-fs.ts), [`workspace-watcher.ts`](../../src/main/workspace-watcher.ts), and [`main.ts`](../../src/main/main.ts) (starts each window's watcher).

## 4. Settings and secrets

Main stores JSON at `<userData>/neuron-settings.json`, using a temporary file and rename. An unreadable or malformed file is moved aside before defaults can be saved; if that move fails, settings writes stop. Renderer settings writes are checked against a per-key schema; main-only keys include repositories, sync, view approvals, and `__secrets`. Other windows receive the changed key and reload it.

Secret values are encrypted with Electron `safeStorage` and stored under `__secrets`; the renderer may set or clear a secret and ask whether one is configured, but cannot read it back. If a usable system keychain is unavailable, new keys are refused. Legacy plaintext settings are migrated or redacted from renderer reads. Key files: [`ipc/settings.ts`](../../src/main/ipc/settings.ts), [`ipc/context.ts`](../../src/main/ipc/context.ts) (the settings store), [`settings-file.ts`](../../src/main/settings-file.ts), [`settings-schema.ts`](../../src/main/settings-schema.ts), [`secret-storage.ts`](../../src/main/secret-storage.ts). D41 reserves sync configuration to main; D43 distinguishes “Configured” from a connector that has actually succeeded.

## 5. Plugins and connectors

The shipped plugin catalog is built in. The renderer's `PluginProvider` activates enabled modules and collects their panels, commands, and MDX components; a failing module is skipped. Enablement and plugin options are per workspace (`plugins:<workspace>`), with graph, terminal, and version history enabled by default. Connectors are service configurations shared across workspaces, derived from plugin manifests. Their non-secret values use the global `connectors` setting; password fields use main's secret store. A connector becomes “Connected” only after a successful call in that window. Built-in plugins run in the renderer with its bridge; the decision to use HTML view isolation for third-party plugins (D33) is an architectural direction, not a separate third-party loader shown here.

Key files: [`plugins/builtin/index.ts`](../../src/renderer/plugins/builtin/index.ts), [`plugins/host.tsx`](../../src/renderer/plugins/host.tsx), [`plugins/activate.ts`](../../src/renderer/plugins/activate.ts), [`plugins/connectors.ts`](../../src/renderer/plugins/connectors.ts).

## 6. HTML views

Any workspace `.html` opens in a sandboxed webview with no Node or preload, using an isolated in-memory partition. Before loading, main hashes the HTML, manifest, and served code and requires approval for that exact version, even when it requests no capabilities. A changed version revokes the old session and asks again. A missing manifest grants no capabilities. A manifest can grant specific workspace read/write operations and path patterns; every file route checks both the capability and path policy. The loopback server uses a one-time boot token, then a session cookie, checks Host/Origin, and applies a CSP with `connect-src 'self'`. HTML scripts are allowed so author-supplied HTML/HTMX can run, while network access is not grantable. This is the D31 tradeoff; the API's database fragment route follows D30.

Key files: [`HtmxViewSurface.tsx`](../../src/renderer/features/html-views/HtmxViewSurface.tsx), [`htmx/index.ts`](../../src/main/htmx/index.ts), [`htmx/manifest.ts`](../../src/main/htmx/manifest.ts), [`htmx/server.ts`](../../src/main/htmx/server.ts), [`htmx/pathPolicy.ts`](../../src/main/htmx/pathPolicy.ts).

## 7. Sync today

Sync Phase 1 uses an external **local folder** as its encrypted store. It is opt-in, and main exposes it only in development builds or packaged builds started with `NEURON_EXPERIMENTAL_SYNC=1` (D39, D45). Setup and control require a separate Settings window; the workspace sync IPC supplies status. Main records per-workspace configuration in its reserved settings key, and keeps wrapped device/epoch keys plus local sync state in `<userData>/sync/`, outside the workspace. The generic settings read IPC can still return the nonsecret sync configuration. The utility process uses libsodium, signed logs, encrypted content-defined chunks, and a folder store; it never opens workspace files itself. A watcher touch schedules a pass after quiet time, with a periodic rescan and a manual “Sync now.” `.neuron/sync-ignore` is read before a pass. S3 and other providers in D39 are not present in this phase.

Incoming content returns through [`sync/workspace-io.ts`](../../src/main/sync/workspace-io.ts): main validates paths and uses the same per-file queue and journal. An unattended overwrite requires a successful pre-image capture; otherwise it writes a conflict copy. Deletes go to the OS trash. The engine pauses destructive changes above 50 files, or at least 10 files exceeding 20% of the workspace, for approval; verification failures can raise a persistent alarm. Key files: [`ipc/sync.ts`](../../src/main/ipc/sync.ts) (sync IPC and the utility-process fork), [`sync/engine.ts`](../../src/main/sync/engine.ts), [`sync/folder-store.ts`](../../src/main/sync/folder-store.ts), [`sync/host.ts`](../../src/main/sync/host.ts), [`sync/worker.ts`](../../src/main/sync/worker.ts), [`sync/workspace-io.ts`](../../src/main/sync/workspace-io.ts). D39–D42 and D45 explain these boundaries and defaults.
