import { useCallback, useRef, type MutableRefObject, type SetStateAction } from 'react';
import type { FileAction } from '../../shell/FileActionDialog';
import type { SaveResult } from '../../shell';
import type { Setter } from '../../shell/app-shared';
import { sendSave } from '../../lib/external-change';
import { markForPublish, notesToMark } from './mark';

interface PublishActionDeps {
  notes: string[];
  docsRef: MutableRefObject<Record<string, string>>;
  writeDoc: (path: string, value: string) => Promise<SaveResult | null>;
  setFileAction: Setter<FileAction | null>;
  setNotice: Setter<string | null>;
}

/**
 * The "Publish…" item of the note and folder menus. It sets `publish: true` in each note through
 * the normal save path, then opens Settings at Publish with those notes highlighted, where the
 * exact preview must be confirmed before anything is uploaded. Rename and Move go on to the dialog.
 */
export function usePublishAction({ notes, docsRef, writeDoc, setFileAction, setNotice }: PublishActionDeps): Setter<FileAction | null> {
  const running = useRef(false);
  const mark = useCallback(async (action: FileAction) => {
    const api = window.electronAPI;
    const paths = notesToMark(action.path, action.folder, notes);
    if (!paths.length) { setNotice('There are no notes here to publish.'); return; }
    if (action.folder && !window.confirm(`Mark ${paths.length} note${paths.length === 1 ? '' : 's'} in "${action.path || 'the workspace'}" for publishing? Each gets "publish: true" in its properties. Nothing is public until you confirm the preview in Settings.`)) return;
    const marked: string[] = [], skipped: string[] = [];
    for (const path of paths) {
      try {
        // An open note is marked on top of what the editor holds, unsaved typing included.
        const open = docsRef.current[path];
        const content = open ?? await api.readNote(path);
        const result = markForPublish(content);
        if (result.kind === 'already' && open === undefined) { marked.push(path); continue; }
        if (result.kind !== 'changed' && result.kind !== 'already') { skipped.push(path); continue; }
        const text = result.kind === 'already' ? content : result.text;
        // A note that is not open is written against the text just read: main refuses the save if it changed since.
        const saved = open !== undefined ? await writeDoc(path, text) : await sendSave(path, content, (base) => api.writeNote(path, text, base));
        (saved?.success ? marked : skipped).push(path);
      } catch { skipped.push(path); }
    }
    if (skipped.length) setNotice(`${skipped.length} note${skipped.length === 1 ? ' was' : 's were'} not marked for publishing (unreadable, private, changed elsewhere, or with properties that do not parse): ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? ', …' : ''}`);
    if (!marked.length) return;
    // Every save has landed, so the preview Settings builds sees the new properties.
    const selected = await api.publish.select(marked).catch(() => ({ success: false }));
    if (!selected.success) setNotice('The notes were marked, but Settings could not be told which ones. Open Settings → Publish to preview.');
    if (!(await api.windowControls.openPage('publish')).success) setNotice('The notes were marked. Open Settings → Publish to preview.');
  }, [notes, docsRef, writeDoc, setNotice]);

  return useCallback((value: SetStateAction<FileAction | null>) => {
    if (!value || typeof value === 'function' || value.kind !== 'publish') { setFileAction(value); return; }
    if (running.current) return;
    running.current = true;
    void mark(value).catch(() => setNotice('Could not mark the notes for publishing.')).finally(() => { running.current = false; });
  }, [mark, setFileAction, setNotice]);
}
