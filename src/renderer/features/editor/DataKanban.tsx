import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Columns3 } from 'lucide-react';
import { Checkbox } from '../../components/ui/checkbox';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../components/ui/context-menu';
import { boardColumns, MAX_CARDS, moveRow, parseDb, resolveView, serializeDb, updateDbTable, visibleRows, type BoardColumn, type DbFile, type DbRow, type DbTable } from '../../../shared/db';
import { BoardColumnHeader, CardLimitNote, columnLabel, DbCard } from '../database/DbCards';
import { filterRows, findColumn, fromDbTable, parseSource, parseWhere } from '../database/data-query';
import { useFileWriter } from '../database/table-kit';
import { ExternalChangeBar } from '../../shell/FileNotices';
import type { DataAttrs } from './mdx-data';

const ROW_MIME = 'application/x-neuron-kanban-row';

function resolveGroupColumn(table: DbTable, requested?: string): { id: string } | { error: string } {
  const { order, properties } = table.schema;
  if (requested?.trim()) {
    const found = findColumn(fromDbTable(table), requested);
    if (!found) return { error: `No column named "${requested}".` };
    if (properties[found.id]?.type !== 'select') return { error: `${found.name} is not a select column.` };
    return { id: found.id };
  }
  const byView = resolveView(table).groupBy;
  if (byView && properties[byView]?.type === 'select') return { id: byView };
  const status = order.find((id) => properties[id].type === 'select' && properties[id].name.toLowerCase() === 'status')
    ?? order.find((id) => properties[id].type === 'select');
  if (!status) return { error: 'This database has no status (select) column to group into columns.' };
  return { id: status };
}

function isRowDrag(e: DragEvent): boolean {
  return e.dataTransfer.types.includes(ROW_MIME);
}

/**
 * `<Kanban source="Planner.db" table="tasks" group="status" />`: shows rows
 * grouped by every status option (including empty columns) and writes card
 * moves back to the `.db` file without shifting layout when picking a card up.
 */
export function DataKanban({ title, raw = {} }: { title?: React.ReactNode; raw?: DataAttrs }) {
  const source = useMemo(() => parseSource(raw.source ?? raw.path, raw.table), [raw.source, raw.path, raw.table]);
  const rel = 'path' in source ? source.path : '';
  const editable = raw.readonly === undefined || raw.readonly === 'false';
  const [db, setDb] = useState<DbFile | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'invalid'>('loading');
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dropTarget, setDropTargetState] = useState<{ column: string; beforeRowId: string | null } | null>(null);
  const dropTargetRef = useRef<{ column: string; beforeRowId: string | null } | null>(null);
  const setDropTarget = (next: { column: string; beforeRowId: string | null } | null) => {
    const cur = dropTargetRef.current;
    if (cur?.column === next?.column && cur?.beforeRowId === next?.beforeRowId) return;
    dropTargetRef.current = next;
    setDropTargetState(next);
  };
  const endDrag = () => { setDragRowId(null); setDropTarget(null); };
  useEffect(() => {
    if (!dragRowId) return;
    const cancel = () => window.setTimeout(() => endDrag(), 0);
    window.addEventListener('dragend', cancel, true);
    window.addEventListener('drop', cancel, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('dragend', cancel, true);
      window.removeEventListener('drop', cancel, true);
      window.removeEventListener('blur', cancel);
    };
  }, [dragRowId]);
  const [saving, setSaving] = useState(false);
  const dbRef = useRef<DbFile | null>(null);
  const adopt = (next: DbFile | null) => { dbRef.current = next; setDb(next); };
  const show = (text: string) => {
    const parsed = parseDb(text, rel);
    if (parsed.db) { adopt(parsed.db); setParseError(null); setState('ready'); }
    else { adopt(null); setParseError(parsed.error); setState('invalid'); }
  };
  const writer = useFileWriter(rel, show, { askOnConflict: true, perFile: true });
  const loaded = useRef(writer.loaded);
  loaded.current = writer.loaded;

  useEffect(() => {
    if ('error' in source || source.kind !== 'db') return;
    let alive = true;
    setState('loading');
    void window.electronAPI.readNote(rel).then((text) => {
      if (!alive) return;
      if (typeof text !== 'string' || text.startsWith('Error:')) { setState('missing'); adopt(null); setParseError(null); return; }
      loaded.current(text);
      show(text);
    });
    const off = window.electronAPI.onNotesChanged((event, changed) => {
      if (event === 'unlink' && (changed === rel || rel.startsWith(changed + '/'))) {
        setState('missing'); adopt(null); setParseError(null);
      }
    });
    return () => { alive = false; off(); };
  }, [rel, 'error' in source ? source.error : source.kind]);

  if ('error' in source) {
    return <div className="my-4 rounded-md border border-[var(--divider)] bg-[var(--surface)] px-3 py-2 font-sans text-xs text-[var(--ink-muted)]" data-kanban-error>{source.error}</div>;
  }
  if (source.kind !== 'db') {
    return <div className="my-4 rounded-md border border-[var(--divider)] bg-[var(--surface)] px-3 py-2 font-sans text-xs text-[var(--ink-muted)]" data-kanban-error>Kanban boards require a .db database.</div>;
  }

  const tableIds = db ? Object.keys(db.tables) : [];
  const tableName = raw.table?.trim() || undefined;
  const tableId = db ? (tableName ? (db.tables[tableName] ? tableName : null) : tableIds.length === 1 ? tableIds[0] : null) : null;
  const doc = db && tableId ? db.tables[tableId] : null;
  const selectionError = db && tableName && !db.tables[tableName]
    ? `${rel} has no table named "${tableName}".`
    : db && tableIds.length > 1 && !tableName
      ? `${rel} contains multiple tables. Add table="${tableIds[0]}" to <Kanban />.`
      : null;

  if (state !== 'ready' || !doc || !tableId || selectionError) {
    const msg = state === 'loading' ? 'Loading Kanban…'
      : state === 'missing' ? `No database found at ${rel}`
      : selectionError ?? parseError ?? `${rel} isn't valid database JSON`;
    return (
      <div className="my-4 flex items-center gap-2 rounded-md border border-[var(--divider)] bg-[var(--surface)] px-3 py-2 font-sans text-xs text-[var(--ink-muted)]" role={state === 'loading' ? 'status' : 'alert'}>
        <Columns3 className="h-3.5 w-3.5 shrink-0" /> {msg}
      </div>
    );
  }

  const groupResult = resolveGroupColumn(doc, raw.group ?? raw.column);
  if ('error' in groupResult) {
    return <div className="my-4 rounded-md border border-[var(--divider)] bg-[var(--surface)] px-3 py-2 font-sans text-xs text-[var(--ink-muted)]" data-kanban-error>{groupResult.error}</div>;
  }
  const groupBy = groupResult.id;

  const where = raw.where ? parseWhere(raw.where) : { conditions: [], errors: [] };
  const data = fromDbTable(doc);
  const filteredResult = filterRows(data, where.conditions);
  const whereError = [...where.errors, ...filteredResult.errors][0];
  if (whereError) {
    return <div className="my-4 rounded-md border border-[var(--divider)] bg-[var(--surface)] px-3 py-2 font-sans text-xs text-[var(--ink-muted)]" data-kanban-error>{whereError}</div>;
  }
  const matching = new Set(filteredResult.rows.map((r) => r.id));
  const rows = visibleRows(doc).filter((r) => matching.has(r.id));
  const shown = rows.slice(0, MAX_CARDS);

  const { order, properties } = doc.schema;
  const resolved = resolveView(doc);
  const groupName = properties[groupBy].name;
  const tick = order.find((pid) => properties[pid].type === 'checkbox');
  const rowTitle = (row: DbRow) => (resolved.titleProp ? String(row.values[resolved.titleProp] ?? '').trim() : '') || 'Untitled';
  const fileTitle = rel.split('/').pop()!.replace(/\.db$/i, '');

  const current = () => dbRef.current?.tables[tableId] ?? doc;
  const write = async (next: DbTable) => {
    if (!editable || !dbRef.current) return;
    const nextDb = updateDbTable(dbRef.current, tableId, next);
    dbRef.current = nextDb;
    setDb(nextDb);
    setSaving(true);
    try { await writer.write(serializeDb(nextDb)); }
    finally { setSaving(false); }
  };

  const setCell = (rowId: string, propId: string, value: unknown) => {
    const t = current();
    void write({ ...t, rows: t.rows.map((r) => {
      if (r.id !== rowId) return r;
      const values = { ...r.values };
      if (value === undefined) delete values[propId]; else values[propId] = value;
      return { ...r, values };
    }) });
  };

  const moveTo = (rowId: string, column: BoardColumn, beforeRowId?: string | null) => {
    const t = current();
    const next = moveRow(t, rowId, { group: column.id, groupBy, beforeRowId });
    if (next !== t) void write(next);
  };

  const board = boardColumns(doc, shown, groupBy);
  // Every status option gets a column even when empty; the ungrouped column
  // appears only when rows actually lack a status so picking up never shifts layout.
  const columns = board.columns.filter((c) => c.option !== null || c.rows.length > 0);
  const stop = editable ? { onClick: (e: React.MouseEvent) => e.stopPropagation(), onDoubleClick: (e: React.MouseEvent) => e.stopPropagation() } : {};

  return (
    <div className="my-4 font-sans" data-mdx-kanban data-kanban-saving={saving || undefined} {...stop}>
      <div className="mb-2 flex items-center gap-2 text-xs font-medium text-[var(--ink-muted)]">
        <Columns3 className="h-3.5 w-3.5 shrink-0" />
        <span className="text-[var(--ink)]">{title ?? (tableIds.length > 1 ? `${fileTitle} / ${doc.name}` : fileTitle)}</span>
        {saving && <span className="text-[var(--ink-muted)]" role="status">Saving…</span>}
        <span className="ml-auto">{rows.length === doc.rows.length ? `${rows.length} cards` : `${rows.length} / ${doc.rows.length} cards`}</span>
      </div>
      {editable && writer.conflict && (
        <div className="mb-2"><ExternalChangeBar path={rel} onKeepMine={() => { void writer.keepMine(); }} onUseDisk={() => { void writer.takeDisk(); }} /></div>
      )}
      {editable && writer.saveError && (
        <div role="alert" data-kanban-error className="mb-2 flex items-center gap-2 text-xs text-[var(--danger)]">
          <span>Couldn't save {fileTitle}: {writer.saveError}</span>
          <button type="button" className="underline" onClick={() => void writer.keepMine()}>Retry</button>
        </div>
      )}
      <div className="flex items-stretch gap-3 overflow-x-auto pb-2" role="list" aria-label={`Kanban grouped by ${groupName}`}>
        {columns.map((column) => {
          const targeted = dropTarget?.column === column.id;
          const line = (edge: string) => <div aria-hidden="true" data-drop-line className={`pointer-events-none absolute inset-x-0.5 ${edge} h-0.5 rounded-full bg-[var(--accent)]`} />;
          return (
            <div
              key={column.id || '__none'}
              role="listitem"
              aria-label={columnLabel(column, groupName)}
              data-board-column={column.id}
              className="flex min-w-[180px] flex-1 basis-[210px] max-w-[264px] flex-col rounded-lg"
              onDragOver={editable ? (e) => {
                if (!isRowDrag(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDropTarget({ column: column.id, beforeRowId: null });
              } : undefined}
              onDragLeave={editable ? (e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(dropTargetRef.current?.column === column.id ? null : dropTargetRef.current);
              } : undefined}
              onDrop={editable ? (e) => {
                if (!isRowDrag(e)) return;
                e.preventDefault();
                const rowId = e.dataTransfer.getData(ROW_MIME);
                const target = dropTargetRef.current;
                endDrag();
                if (!rowId) return;
                let before = target?.column === column.id ? target.beforeRowId : undefined;
                const idx = column.rows.findIndex((r) => r.id === rowId);
                if (idx >= 0 && (before === rowId || before === (column.rows[idx + 1]?.id ?? null))) before = undefined;
                moveTo(rowId, column, before);
              } : undefined}
            >
              <BoardColumnHeader column={column} groupName={groupName} count={column.rows.length} />
              <div className="min-h-[3.5rem] max-h-[420px] flex-1 overflow-y-auto rounded-lg bg-[var(--surface)]/40 px-1.5 py-1">
                {targeted && column.rows.length === 0 && <div className="relative mt-1">{line('top-0')}</div>}
                {column.rows.map((row, index) => {
                  const lineBefore = targeted && dropTarget!.beforeRowId === row.id && row.id !== dragRowId;
                  const lineAfter = targeted && dropTarget!.beforeRowId === null && index === column.rows.length - 1;
                  const cardNode = (
                    <div
                      className={`relative ${dragRowId === row.id ? 'opacity-50' : ''}`}
                      draggable={editable}
                      onDragStart={editable ? (e) => {
                        e.dataTransfer.setData(ROW_MIME, row.id);
                        e.dataTransfer.effectAllowed = 'move';
                        window.setTimeout(() => setDragRowId(row.id), 0);
                      } : undefined}
                      onDragEnd={endDrag}
                    >
                      {tick && editable && (
                        <span className="absolute right-2.5 top-2.5 z-[1] flex">
                          <Checkbox
                            checked={row.values[tick] === true}
                            onCheckedChange={(checked) => setCell(row.id, tick, checked === true)}
                            aria-label={`${properties[tick].name}: ${rowTitle(row)}`}
                          />
                        </span>
                      )}
                      <DbCard table={doc} row={row} view={resolved} variant="board" className={tick && editable ? 'pr-8' : undefined} />
                    </div>
                  );
                  return (
                    <div
                      key={row.id}
                      className="relative py-1.5"
                      onDragOver={editable ? (e) => {
                        if (!isRowDrag(e)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        e.dataTransfer.dropEffect = 'move';
                        const box = e.currentTarget.getBoundingClientRect();
                        const after = e.clientY > box.top + box.height / 2;
                        setDropTarget({ column: column.id, beforeRowId: after ? column.rows[index + 1]?.id ?? null : row.id });
                      } : undefined}
                    >
                      {lineBefore && line('-top-px')}
                      {editable ? (
                        <ContextMenu>
                          <ContextMenuTrigger asChild>{cardNode}</ContextMenuTrigger>
                          <ContextMenuContent>
                            {columns.filter((other) => other.id !== column.id).map((other) => (
                              <ContextMenuItem key={other.id || '__none'} onSelect={() => moveTo(row.id, other)}>
                                Move to {columnLabel(other, groupName)}
                              </ContextMenuItem>
                            ))}
                          </ContextMenuContent>
                        </ContextMenu>
                      ) : cardNode}
                      {lineAfter && line('-bottom-px')}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      <CardLimitNote total={rows.length} />
    </div>
  );
}
