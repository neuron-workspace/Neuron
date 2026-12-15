import { useEffect, useState } from 'react';
import { FolderOpen, Image, MoreHorizontal, MoveHorizontal, Copy, FileCode2 } from 'lucide-react';
import { fileKind } from '../../../shared/file-kinds';
import { isFullWidth, parseFrontmatter, serializeFrontmatter } from '../../../shared/frontmatter';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';

function relativeFromNote(notePath: string | null | undefined, target: string): string {
  const base = notePath?.replace(/\\/g, '/').split('/').slice(0, -1) ?? [];
  const parts = target.split('/');
  let common = 0;
  while (common < base.length && base[common] === parts[common]) common++;
  return [...base.slice(common).map(() => '..'), ...parts.slice(common)].join('/');
}

export default function PageMenu({ path, doc, onChange, removeEmpty, onEditSource }: {
  path: string;
  doc: string;
  onChange: (next: string) => void;
  removeEmpty: boolean;
  onEditSource?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [background, setBackground] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const parsed = parseFrontmatter(doc);
  const broken = parsed.hasFrontmatter && !parsed.valid;
  const currentBg = typeof parsed.data.background === 'string' ? parsed.data.background : '';

  useEffect(() => {
    if (!open) return;
    void window.electronAPI?.listEntries?.()
      .then((entries) => setImages(entries.files.filter((file) => fileKind(file) === 'image').sort()))
      .catch(() => setImages([]));
  }, [open]);

  const write = (key: string, value: unknown) => {
    if (broken) return;
    const entries = parsed.properties
      .filter((p) => (key === 'fullWidth' ? !/^full[-_]?width$/i.test(p.key) : p.key !== key))
      .map((p) => ({ key: p.key, value: p.value }));
    onChange(serializeFrontmatter(doc, value ? [...entries, { key, value }] : entries, { removeEmpty }));
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Page menu"
            className="interactive grid h-6 w-6 place-items-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={broken} onSelect={() => { setBackground(currentBg); setOpen(true); }}>
            <Image className="h-4 w-4" /> Background image…
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem disabled={broken} checked={isFullWidth(parsed.data)} onSelect={() => write('fullWidth', !isFullWidth(parsed.data))}>
            <MoveHorizontal className="mr-2 h-4 w-4" /> Full width
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          {onEditSource && (
            <DropdownMenuItem onSelect={onEditSource}>
              <FileCode2 className="h-4 w-4" /> Edit source
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => { void navigator.clipboard?.writeText(path).catch(() => {}); }}>
            <Copy className="h-4 w-4" /> Copy path
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { void window.electronAPI?.revealInFolder?.(path); }}>
            <FolderOpen className="h-4 w-4" /> Show in folder
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Background image</DialogTitle>
          <DialogDescription>Pick a workspace image, enter a path relative to this note, or paste an HTTPS URL.</DialogDescription>
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); write('background', background.trim()); setOpen(false); }}>
            <input
              autoFocus
              aria-label="Background image path or URL"
              placeholder="assets/backdrop.png or https://..."
              className="field min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-sm"
              value={background}
              onChange={(event) => setBackground(event.target.value)}
            />
            {images.length > 0 && (
              <div>
                <label htmlFor="page-bg-picker" className="mb-1 block text-xs text-[var(--ink-muted)]">Workspace images</label>
                <select
                  id="page-bg-picker"
                  aria-label="Choose background image"
                  className="field px-2.5 py-1.5 text-sm"
                  value=""
                  onChange={(event) => { if (event.target.value) setBackground(relativeFromNote(path, event.target.value)); }}
                >
                  <option value="">Choose an image…</option>
                  {images.map((file) => <option key={file} value={file}>{file}</option>)}
                </select>
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              {currentBg && (
                <button
                  type="button"
                  className="interactive mr-auto rounded-md border border-[var(--divider)] px-3 py-1.5 text-xs text-[var(--danger)] hover:bg-[var(--danger-surface)]"
                  onClick={() => { write('background', ''); setOpen(false); }}
                >
                  Remove
                </button>
              )}
              <button type="button" className="interactive rounded-md px-3 py-1.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--surface-hover)]" onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="interactive rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-[var(--canvas)]">
                Save
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
