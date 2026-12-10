import type { PublishPreview } from '../../electron.d';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';

export const formatBytes = (size: number) => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
/** A note's page in the staged site. */
export const pageOf = (note: string) => note.replace(/\.md$/i, '.html');

function List({ title, items, tone }: { title: string; items: string[]; tone?: 'danger' }) {
  if (!items.length) return null;
  return <div>
    <p className={tone === 'danger' ? 'font-medium text-[var(--danger)]' : 'font-medium'}>{title} ({items.length})</p>
    <ul className="mt-1 max-h-32 overflow-y-auto rounded border border-[var(--divider)] p-2 text-xs">{items.map(item => <li key={item} className="break-all">{item}</li>)}</ul>
  </div>;
}

/**
 * The exact preview: every file that will go public and its size, the diff against the last
 * publish, what was blocked or stripped, and secret-scan hits, which block publishing. Every name
 * is shown as text; note content is never rendered here.
 */
export default function PublishPreviewDialog({ preview, target, workspace, highlighted, busy, onPublish, onCancel }: {
  preview: PublishPreview | null;
  /** The provider's name, e.g. "Netlify". */
  target: string;
  workspace: string;
  /** Notes the workspace's "Publish…" named; marked in the list, and named if missing from it. */
  highlighted: string[];
  busy: boolean;
  onPublish: () => void;
  onCancel: () => void;
}) {
  const pages = new Set(highlighted.map(pageOf));
  const files = new Set(preview?.files.map(f => f.path));
  const added = new Set(preview?.added);
  const changed = new Set(preview?.changed);
  const missing = highlighted.filter(note => !files.has(pageOf(note)));
  const blocked = !preview || preview.errors.length > 0 || preview.files.length === 0;
  const total = preview?.files.reduce((sum, f) => sum + f.size, 0) ?? 0;
  return (
    <Dialog open={!!preview} onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" data-publish-preview>
        <DialogHeader>
          <DialogTitle>Publish to {target}</DialogTitle>
          <DialogDescription><strong>This will be public.</strong> Review the files from {workspace} before uploading. Anyone with the address may be able to read them.</DialogDescription>
        </DialogHeader>
        {preview && <div className="space-y-3 text-sm">
          <div>
            <p id="publish-file-count" className="font-medium">Files ({preview.files.length}, {formatBytes(total)})</p>
            {files.size === 0 && <p>Mark at least one Markdown note for publishing, then build a new preview.</p>}
            {files.size > 0 && <table className="mt-1 w-full text-xs" aria-labelledby="publish-file-count">
              <thead className="sr-only"><tr><th scope="col">File</th><th scope="col">Size</th></tr></thead>
              <tbody>{preview.files.map(f => <tr key={f.path} data-highlighted={pages.has(f.path) || undefined} className={pages.has(f.path) ? 'bg-[var(--surface-hover)]' : ''}>
                <td className="break-all py-0.5 pr-2">{f.path}{added.has(f.path) ? ' (new)' : changed.has(f.path) ? ' (changed)' : ''}{pages.has(f.path) && <span className="sr-only">, selected in workspace</span>}</td>
                <td className="whitespace-nowrap py-0.5 text-right text-[var(--ink-muted)]">{formatBytes(f.size)}</td>
              </tr>)}</tbody>
            </table>}
          </div>
          <List title="Secret-scan hits and other problems: publishing is blocked until they are fixed" items={preview.errors} tone="danger" />
          <List title="Removed since the last publish" items={preview.removed} />
          <List title="Blocked (never published)" items={preview.blocked} />
          <List title="Links to unpublished notes, stripped" items={preview.strippedLinks} />
          <List title='Selected but not in this site (not marked "publish: true", or private)' items={missing} />
          <p className="text-xs text-[var(--ink-muted)]">Earlier deployments can still be reached at their original addresses. Manage them under Deployments.</p>
        </div>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button type="button" disabled={busy || blocked} onClick={onPublish}>{busy ? 'Publishing…' : 'Publish'}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
