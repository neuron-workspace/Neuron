import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

// Which integration specs (e2e/integration/<feature>.spec.ts) a change on dev
// needs (D44). Changed files map to features; a feature is its integration
// spec. Shared or unmapped code selects every integration spec ('all'), never
// the detailed specs: those are the full suite, run for test and main only.
// Documentation, tools and workflow changes select nothing, except
// tools/scripts/procs.mjs, which the e2e fixtures import.

// Paths are relative to src/renderer. Areas may overlap: take every match.
export const areas = [
  [/^(features\/workspace\/(WorkspaceExplorer|RepositoriesPage|WorkspaceSettingsDialog|RepositoryOnboarding|WorkspaceTemplatesDialog|workspace-actions)\.tsx|features\/workspace\/(explorer-state\.tsx|(workspace-explorer|workspace-names|useWorkspaceTemplates)\.ts)|features\/settings\/(SettingsPage|SettingsWindow)\.tsx)$/, ['workspace']],
  [/^(shell\/(FileNotices|StatusBar)\.tsx|lib\/external-change\.ts|features\/editor\/untitled\.ts|features\/workspace\/new-file\.ts|plugins\/builtin\/version-history\.tsx)$/, ['files']],
  [/^(features\/editor\/(Editor|EditorGroup|NoteTabs|LiveEditing|MDXPreview|DocumentProperties)\.tsx|features\/editor\/(tabs|task-line|live-edit|keybindings)\.ts|lib\/frontmatter\/.*)$/, ['editor']],
  [/^(shell\/(Workbench|PanelDock|Sidebar|ActivityRail|LayoutSwitcher|LayoutSurface|panels)\.tsx|shell\/(useWorkbenchLayout|layout)\.ts|lib\/layout\.ts)$/, ['layout']],
  [/^(features\/editor\/(mdx-components|mdx-layout|mdx-data|MDXPreview|InsertMenu|FullWidthToggle)\.tsx|features\/editor\/callout-kind\.ts|features\/database\/(DbView\.tsx|(data-query|columns)\.ts))$/, ['mdx']],
  [/^(features\/database\/(DbSurface|CsvSurface|DbView|DbCards|table-kit)\.tsx|features\/database\/(row-window|csv-table)\.ts|lib\/(db|csv)\.ts)$/, ['tables']],
  [/^features\/html-views\/(HtmxViewSurface\.tsx|(view-trust|view-security|sanitize-html)\.ts)$/, ['html-views', 'security']],
  [/^(shell\/(SurfaceBoundary|ImageSurface|MediaSurface|TextSurface|MermaidSurface|OtherFileIcon|MermaidDiagram|BrowserView)\.tsx|lib\/mermaid\.ts|(features\/canvas|features\/board)\/.*)$/, ['surfaces']],
  // The surface registry routes every file type, tables and views included.
  [/^shell\/index\.ts$/, ['surfaces', 'tables', 'html-views']],
  [/^(features\/terminal\/(RunButton|XtermTerminal|TerminalPanel)\.tsx|features\/terminal\/(terminal-bus|terminal-resize|useTerminalToggle)\.ts|shell\/(Automations|StatusBar)\.tsx|plugins\/builtin\/(terminal|automations)\.tsx)$/, ['terminal']],
  [/^(plugins\/(host\.tsx|connectors\.ts|types\.ts|activate\.ts|builtin\/(index\.ts|ai-[^/]+\.tsx|AssistantPanel\.tsx|ReplyMarkdown\.tsx|daily-calendar\.tsx))|features\/settings\/(PluginsPage|ConnectorsPage|SettingsPage)\.tsx|lib\/assistant-context\.ts)$/, ['plugins']],
  [/^(features\/editor\/(wiki-completion|MDXPreview)\.tsx|features\/editor\/link-rewrite\.ts|shell\/(FileActionDialog|Sidebar)\.tsx|lib\/wikilinks\.ts)$/, ['links']],
  [/^(features\/search\/(CommandPalette\.tsx|(search|use-text-search|reveal|palette-commands)\.ts)|shell\/Sidebar\.tsx|plugins\/activate\.ts)$/, ['search']],
  [/^(features\/graph\/((FloatingGraph|GraphCanvas|SigmaGraph)\.tsx|(graph-layout|graph-fit|knowledge-graph)\.ts)|plugins\/builtin\/graph\.tsx)$/, ['graph']],
  [/^(shell\/(TitleBar|NeuronMark)\.tsx|lib\/(platform|theme)\.ts)$/, ['window-chrome']],
  [/^lib\/theme\.ts$/, ['workspace']],
  [/^features\/settings\/(SyncPage|SyncNotice|SyncS3|SyncOAuth|SyncNeuron)\.tsx$/, ['sync', 'sync-s3', 'sync-oauth']],
  [/^features\/(settings\/(SyncPage|SyncCloudFolder|SyncWebDav)|workspace\/ShareWorkspaceDialog)\.tsx$/, ['plain-cloud', 'webdav']],
  [/^features\/(publish\/.*|settings\/Publish(?:Page|Notes|PreviewDialog)\.tsx)$/, ['publish']],
];

// Paths are relative to src/main. Main-process modules used by one area only;
// any other main or preload change runs every integration spec.
export const mainAreas = [
  [/^terminal-(shell|history)\.ts$/, ['terminal']],
  [/^htmx\/.*$/, ['html-views', 'security']],
  [/^navigation\.ts$/, ['security']],
  [/^secret-storage\.ts$/, ['plugins', 'security']],
  [/^file-protocol\.ts$/, ['surfaces', 'security']],
  [/^workspace-rename\.ts$/, ['links']],
  [/^(workspace-windows|recentRepos|templates)\.ts$/, ['workspace']],
  [/^menu\.ts$/, ['window-chrome']],
  [/^sync\/.*$/, ['sync', 'sync-s3', 'sync-oauth']],
  // IPC modules (RF2) that serve one feature. The rest of ipc/ (context,
  // notes, settings, workspace, window, ai) serves many, so it runs all.
  [/^ipc\/terminal\.ts$/, ['terminal']],
  [/^ipc\/sync\.ts$/, ['sync', 'sync-s3', 'sync-oauth']],
  [/^(ipc\/(sync|plain-cloud)\.ts|sync\/(plain-[^/]+|webdav-[^/]+|path-policy|workspace-io|rest-stores)\.ts)$/, ['plain-cloud', 'webdav']],
  [/^ipc\/publish(?:\.ts|-stage\.ts|\/.*)$/, ['publish']],
];

// A detailed spec (the full suite) belongs to a feature: a change to it on dev
// runs that feature's integration spec. Benchmarks are never selected.
export const detailedSpecs = {
  board: ['surfaces'], 'board-export': ['surfaces'], 'board-v3': ['surfaces'], 'board-v4-layers': ['surfaces'], 'board-v4-data': ['surfaces'], 'board-v4-structure': ['surfaces'],
  'board-v4-ai': ['surfaces'],
  'all-files': ['surfaces'], app: ['workspace'], 'crash-reporter': ['workspace'],
  'csv-tables': ['tables'], 'database-views': ['tables'], database: ['tables'], 'db-virtualization': ['tables'],
  'dock-groups': ['layout'], layout: ['layout'], panels: ['layout'], 'saved-layouts': ['layout'], sidebar: ['layout'], 'workspace-layout-config': ['layout'],
  'editor-groups': ['editor'], 'editor-split': ['editor'], 'live-editing': ['editor'], 'preview-tabs': ['editor'],
  'external-edit': ['files'], 'files-on-disk': ['files'], 'version-history': ['files'],
  'background-image': ['mdx'], flashcard: ['mdx'], 'mdx-layout': ['mdx'], 'mdx-pages': ['mdx'], rendering: ['mdx'],
  graph: ['graph'], 'search-graph': ['search', 'graph'],
  'links-and-rename': ['links'], wikilinks: ['links'],
  mermaid: ['surfaces'], 'open-files': ['surfaces'], 'surface-errors': ['surfaces'], surfaces: ['surfaces'],
  'run-button': ['terminal'], 'status-terminal': ['terminal'], terminal: ['terminal'],
  secrets: ['plugins', 'security'], security: ['security', 'html-views'],
  'sync-conflicts': ['sync'],
  snake: ['html-views'], 'view-trust': ['html-views'],
  'window-chrome': ['window-chrome'],
  'workspace-explorer': ['workspace'], 'workspace-switcher': ['workspace'], 'workspace-windows': ['workspace', 'plugins'],
  workspace: ['editor', 'search'],
};

const benchmark = /^e2e\/(graph-benchmark|scale\.benchmark)\.spec\.ts$/;
const spec = (feature) => 'e2e/integration/' + feature + '.spec.ts';
const shared = /(^|\/)(playwright\.config\.[^/]+|package(?:-lock)?\.json|tsconfig[^/]*\.json|vite\.config\.[^/]+)$/;

/**
 * The integration specs to run for `changedFiles`: a sorted list of paths
 * from `integrationSpecs`, or 'all' for every one of them.
 */
export function selectSpecs(changedFiles, integrationSpecs) {
  const available = new Set(integrationSpecs);
  const selected = new Set();
  const add = (feature) => { if (available.has(spec(feature))) selected.add(spec(feature)); };
  for (const file of changedFiles) {
    const path = file.replaceAll('\\', '/');
    if (/^e2e\/integration\/[^/]+\.spec\.ts$/.test(path)) {
      if (available.has(path)) selected.add(path);
    } else if (benchmark.test(path)) {
      continue;
    } else if (/^e2e\/[^/]+\.spec\.ts$/.test(path)) {
      // A detailed spec nobody has mapped yet is treated as shared.
      const features = detailedSpecs[path.slice('e2e/'.length, -'.spec.ts'.length)];
      if (!features) return 'all';
      features.forEach(add);
    // examples/demo-repo is the workspace every spec copies, and e2e/fixtures.ts
    // starts and stops every app through tools/scripts/procs.mjs.
    } else if (/^(e2e|examples)\//.test(path) || path === 'tools/scripts/procs.mjs' || shared.test(path)) {
      return 'all';
    } else if (path.startsWith('src/main/')) {
      const matches = mainAreas.filter(([pattern]) => pattern.test(path.slice('src/main/'.length)));
      if (!matches.length) return 'all';
      for (const [, features] of matches) features.forEach(add);
    } else if (path.startsWith('src/renderer/')) {
      const matches = areas.filter(([pattern]) => pattern.test(path.slice('src/renderer/'.length)));
      if (!matches.length) return 'all';
      for (const [, features] of matches) features.forEach(add);
    } else if (path.startsWith('src/')) {
      // Preload, shared types, or code in a folder this table does not know yet.
      return 'all';
    }
  }
  return [...selected].sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const specs = readdirSync(new URL('../../e2e/integration/', import.meta.url))
    .filter(p => p.endsWith('.spec.ts')).map(p => 'e2e/integration/' + p);
  const selected = selectSpecs(readFileSync(0, 'utf8').split(/\r?\n/).filter(Boolean), specs);
  console.log(selected === 'all' ? 'all' : selected.join(' '));
}
