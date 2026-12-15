/**
 * The notes a workspace window's "Publish…" action asked Settings to show preselected. It only
 * highlights notes in the preview: what is published is still every note marked `publish: true`,
 * and nothing is published without the user confirming the exact preview in Settings.
 */

/** Workspace-relative `.md` paths (the renderer expands folders), or null when anything is off. */
export function notePathsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 10000) return null;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 1024 || !/\.md$/i.test(item) || item.includes('\\') || item.startsWith('/') || /^[a-zA-Z]:/.test(item)
      || /[\u0000-\u001f]/.test(item) || item.split('/').some(part => !part || part === '.' || part === '..')) return null;
    seen.add(item);
  }
  return [...seen];
}

let pending: { workspace: string; paths: string[] } | null = null;

export const publishSelection = {
  set(workspace: string, paths: string[]): void { pending = { workspace, paths }; },
  /** Handed over once: the Settings window takes it when it shows the Publish page. */
  take(): { workspace: string; paths: string[] } | null { const selection = pending; pending = null; return selection; },
};
