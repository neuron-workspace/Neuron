import type { Dispatch, SetStateAction } from 'react';
import { fileKind, MEDIA_KINDS, OPENS_AS_FILE, type FileKind } from '../../shared/file-kinds';
import { type EditMode } from './panels';

export type Setter<T> = Dispatch<SetStateAction<T>>;

export interface PropertiesSettings { removeEmpty: boolean; showInReading: boolean; collapsedByDefault: boolean }
export const DEFAULT_PROPERTIES_SETTINGS: PropertiesSettings = { removeEmpty: true, showInReading: true, collapsedByDefault: false };

export const isUrl = (s: string | null): s is string => !!s && /^https?:\/\//.test(s);
export const isSearchableText = (path: string, text: ReadonlySet<string>) => !path.startsWith('.neuron/') && (fileKind(path) === 'text' || text.has(path));

// The workspace's own config lives in a .neuron folder at the workspace root.
export const SHELL_CONFIG = '.neuron/layout.json';
export const notInConfig = (path: string) => path !== '.neuron' && !path.startsWith('.neuron/');
export const NO_FILES: string[] = [];
/** The kind a listed file opens as: by name, or text when main found an unknown name to start as text. */
export const kindIn = (path: string, text: ReadonlySet<string>): FileKind => {
  const kind = fileKind(path);
  return kind === 'other' && text.has(path) ? 'text' : kind;
};
/** A file outside the note listing that opens in a surface of its own (image, video, audio, text). */
export const opensAsFile = (path: string, text: ReadonlySet<string>) => OPENS_AS_FILE.includes(kindIn(path, text));
export const isMediaPath = (path: string) => MEDIA_KINDS.includes(fileKind(path));

export interface NoteData { path: string; content: string }
// Settings, Plugins and Workspaces are sections of the Settings window, so the
// main area always shows something the sidebar's Files, Tags and Graph act on.
export type View = 'notes' | 'gallery';
// The same three modes the layout shell offers, under the same names. This was
// 'raw' here and 'split' there, presented as a dropdown here and a button row
// there, so the identical choice looked and read like two different features
// depending on whether the workspace happened to have a layout.json.
export type EditorMode = EditMode;

// Default content for new .html views: a complete HTML document. Neuron serves
// it as written and adds only neuron.js, htmx.js and data-theme on <html>.
export const HTMX_VIEW_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>New view</title>
  <!-- Neuron's stylesheet. It styles a body with class="neuron-view" and
       follows the app's light or dark theme. Remove it to style from scratch. -->
  <link rel="stylesheet" href="neuron.css">
</head>
<body class="neuron-view">
  <h1>New view</h1>
  <p>Workspace: <strong id="workspace">…</strong></p>

  <!-- htmx: fetch a server-rendered fragment when the page loads. This one
       needs "notes.read" and "tags.read" in the view's manifest. -->
  <section hx-get="api/v1/fragments/workspace-summary" hx-trigger="load">Loading…</section>

  <script>
    // neuron: the same API as JSON. context() needs no permissions.
    neuron.context()
      .then((context) => { document.getElementById('workspace').textContent = context.workspace.name; })
      .catch((error) => { document.getElementById('workspace').textContent = error.message; });
  </script>
</body>
</html>
`;

export const NEURON_CONFIG_TEMPLATE = `{
  "direction": "horizontal",
  "children": [
    { "size": 20, "panel": { "type": "tree" } },
    { "size": 52, "group": { "direction": "vertical", "children": [
      { "size": 70, "panel": { "type": "editor" } },
      { "size": 30, "panel": { "type": "terminal" } }
    ] } },
    { "size": 28, "panel": { "type": "graph", "scope": "active", "title": "Linked notes" } }
  ]
}
`;
