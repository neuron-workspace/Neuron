import { useEffect, useMemo, useRef, useState } from 'react';
import { graphPreferences } from '../graph/knowledge-graph';
import GraphCanvas, { type NoteData } from '../graph/GraphCanvas';
import type { DataAttrs } from './mdx-data';

type GraphScope = 'repo' | 'active' | 'folder' | 'tag';

function folderOf(notePath: string | null | undefined): string {
  if (!notePath) return '';
  const cut = notePath.lastIndexOf('/');
  return cut > 0 ? notePath.slice(0, cut) : '';
}

function resolveScope(raw: DataAttrs): GraphScope {
  if (raw.tag?.trim()) return 'tag';
  if (raw.folder !== undefined) return 'folder';
  const kind = (raw.scope ?? '').trim().toLowerCase();
  if (kind === 'repo' || kind === 'all' || kind === 'workspace') return 'repo';
  if (kind === 'folder') return 'folder';
  if (kind === 'tag') return 'tag';
  return 'active';
}

function clampInt(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

interface MdxGraphProps {
  label?: React.ReactNode;
  raw?: DataAttrs;
  notesData?: NoteData[];
  notePath?: string | null;
  onSelectNote?: (note: string) => void;
}

/**
 * `<Graph />`: embedded link graph for the current note's neighbours,
 * a tag (`tag="guide"`), or a folder (`folder="guides"`). Reuses GraphCanvas.
 */
export function MdxGraph({ label, raw = {}, notesData, notePath, onSelectNote }: MdxGraphProps) {
  const [fallbackNotes, setFallbackNotes] = useState<NoteData[]>([]);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    if (notesData !== undefined) return;
    const api = window.electronAPI;
    if (!api) return;
    let cancelled = false;
    void (async () => {
      const paths = (await api.listNotes()).filter((p) => /\.(md|mdx|canvas)$/i.test(p) && !p.startsWith('.neuron/'));
      const loaded = await Promise.all(paths.map(async (path): Promise<NoteData> => {
        const content = await api.readNote(path);
        return { path, content: typeof content === 'string' && !content.startsWith('Error:') ? content : '' };
      }));
      if (!cancelled && mounted.current) setFallbackNotes(loaded);
    })().catch(() => {
      if (!cancelled && mounted.current) setError('Could not load notes for the graph.');
    });
    return () => { cancelled = true; };
  }, [notesData]);

  const notes = notesData ?? fallbackNotes;
  const scope = resolveScope(raw);
  const folder = useMemo(() => {
    if (scope !== 'folder') return undefined;
    const target = (raw.folder ?? '').trim();
    if (!target || target === '.') return folderOf(notePath);
    return target.replace(/^\/+|\/+$/g, '');
  }, [scope, raw.folder, notePath]);

  const tag = raw.tag?.trim().replace(/^#/, '') || undefined;
  const depth = clampInt(raw.depth, graphPreferences(null).depth, 1, 5);
  const height = clampInt(raw.height, 300, 180, 600);
  const selectedNote = raw.note?.trim() || notePath || null;

  let configError = error;
  if (!configError && scope === 'tag' && !tag) configError = 'Add tag="name" to <Graph scope="tag" />.';
  if (!configError && scope === 'folder' && !folder && !raw.folder) configError = 'Add folder="name" to <Graph scope="folder" />.';

  const emptyHint = scope === 'tag' && tag
    ? `No notes tagged #${tag}.`
    : scope === 'folder' && folder
      ? `No notes in ${folder}.`
      : 'No linked notes yet.';

  return (
    <figure
      className="mdx-graph my-4 min-w-0 overflow-hidden rounded-lg border border-[var(--divider)] bg-[var(--surface)]"
      data-mdx-graph={scope}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {label && (
        <figcaption className="border-b border-[var(--divider)] px-3 py-2 text-[13px] font-semibold text-[var(--ink)]">
          {label}
        </figcaption>
      )}
      {configError ? (
        <div className="px-3 py-4 text-xs text-[var(--ink-muted)]" data-mdx-graph-error>{configError}</div>
      ) : (
        <div style={{ height }}>
          <GraphCanvas
            compact
            scope={scope}
            folder={folder}
            tag={tag}
            depth={depth}
            notesData={notes}
            selectedNote={selectedNote}
            onSelectNote={onSelectNote ?? (() => {})}
            emptyHint={emptyHint}
          />
        </div>
      )}
    </figure>
  );
}
