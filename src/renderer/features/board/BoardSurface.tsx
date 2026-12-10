import { useEffect, useRef, useState } from 'react';
import { useFileWriter, SaveNotice, HEADER_BUTTON } from '../database/table-kit';
import { ExternalChangeBar } from '../../shell/FileNotices';
import { registerSurface, type SurfaceProps } from '../../shell';
import { useExplorer } from '../workspace/explorer-state';
import { copyBoardSelection, deleteBoardObjects, isBoardImagePath, moveBoardObjects, parseBoard, pasteBoardSelection, serializeBoard, setFrameMembers, type BoardDoc, type BoardObject } from './model';
import { addMindMapChild, connectorGeometry, instantiateTemplate, layoutMindMap } from './structured';
import type { Side } from '../canvas/model';
import { BoardPalette, BoardContextToolbar, BoardObjectView, type BoardTool } from './BoardControls';
import { BoardMinimap, makeStroke, type DrawingPoint } from './board-drawing';
import { boardTextCsv, downloadText, orderedFrames } from './export';
import { boardPng, boardPdfPages } from './render-export';
import { BoardComments } from './BoardComments';
import { BoardTimer } from './BoardTimer';

const uid = () => crypto.randomUUID();
function point(o: BoardObject, side: Side) {
  return side === 'top' ? [o.x + o.width / 2, o.y] : side === 'bottom' ? [o.x + o.width / 2, o.y + o.height] : side === 'left' ? [o.x, o.y + o.height / 2] : [o.x + o.width, o.y + o.height / 2];
}
type Gesture = { x: number; y: number; panX: number; panY: number; kind: 'pan' | 'move' | 'resize' | 'marquee'; initial: BoardDoc; ids: Set<string>; moved: boolean };

export function BoardSurface({ path, content, onChangeNote, saveState, readOnly }: SurfaceProps) {
  const [tool, setTool] = useState<BoardTool>('select');
  const drawing = useRef<{ pointerId: number; initial: BoardDoc; points: DrawingPoint[]; erased: Set<string> } | null>(null);
  const [doc, setDoc] = useState<BoardDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pan, setPan] = useState({ x: 80, y: 80 });
  const [zoom, setZoom] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [failedImages, setFailedImages] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [snap, setSnap] = useState(false);
  const [imagePicker, setImagePicker] = useState(false);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [slide, setSlide] = useState<number | null>(null);
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const presentationView = useRef<{ pan: { x: number; y: number }; zoom: number } | null>(null);
  const connection = useRef<{ id: string; side: Side } | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const view = useRef<HTMLDivElement>(null);
  const current = useRef<BoardDoc | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const loaded = useRef<string | null>(null);
  const history = useRef<{ past: BoardDoc[]; future: BoardDoc[] }>({ past: [], future: [] });
  const [clipboard, setClipboard] = useState<BoardDoc | null>(null);
  const explorer = useExplorer();
  const adopt = (text: string) => { gesture.current = null; drawing.current = null; const parsed = parseBoard(text); current.current = parsed.doc; setDoc(parsed.doc); setError(parsed.error); setSelected(new Set()); history.current = { past: [], future: [] }; writer.loaded(text); };
  const writer = useFileWriter(path, adopt, { askOnConflict: true, save: onChangeNote, saveState });
  useEffect(() => { writer.follow(path); if (loaded.current === path && !writer.ignores(content)) adopt(content); }, [path, content]);
  useEffect(() => {
    let cancelled = false; loaded.current = null; current.current = null; setDoc(null); setError(null); setFailedImages(new Set()); gesture.current = null; drawing.current = null;
    void window.electronAPI.readNote(path).then(text => { if (!cancelled && loaded.current !== path) { loaded.current = path; adopt(text); } });
    return () => { cancelled = true; };
  }, [path]);
  useEffect(() => {
    const el = view.current; if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.board-palette, .board-context, .board-bottom')) return;
      e.preventDefault();
      if (slide !== null) return;
      if (!e.ctrlKey && !e.metaKey) { setPan(p => ({ x: p.x - e.deltaX, y: p.y - e.deltaY })); return; }
      const rect = el.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
      const next = Math.max(.05, Math.min(4, zoom * Math.exp(-e.deltaY * .002)));
      setPan(p => ({ x: x - (x - p.x) * next / zoom, y: y - (y - p.y) * next / zoom })); setZoom(next);
    };
    el.addEventListener('wheel', wheel, { passive: false }); return () => el.removeEventListener('wheel', wheel);
  }, [zoom, doc, slide]);
  const stage = (next: BoardDoc) => { current.current = next; setDoc(next); };
  const save = (next: BoardDoc, before = current.current) => {
    if (!before || JSON.stringify(before) === JSON.stringify(next)) return false;
    const text = serializeBoard(next);
    if (!parseBoard(text).doc) { stage(before); return false; }
    history.current.past.push(before); if (history.current.past.length > 100) history.current.past.shift(); history.current.future = [];
    stage(next); void writer.write(text);
    return true;
  };
  const travel = (redo: boolean) => {
    const now = current.current; if (!now) return;
    const source = redo ? history.current.future : history.current.past, dest = redo ? history.current.past : history.current.future;
    const snapshot = source.pop(); if (!snapshot) return; const next = { ...snapshot, version: Math.max(snapshot.version, now.version) as 1 | 2 }; dest.push(now); stage(next); setSelected(new Set()); void writer.write(serializeBoard(next));
  };
  const fit = () => {
    if (!doc?.objects.length || !view.current) { setPan({ x: 80, y: 80 }); setZoom(1); return; }
    const left = Math.min(...doc.objects.map(o => o.x)), top = Math.min(...doc.objects.map(o => o.y));
    const right = Math.max(...doc.objects.map(o => o.x + o.width)), bottom = Math.max(...doc.objects.map(o => o.y + o.height));
    const z = Math.max(.05, Math.min(2, (view.current.clientWidth - 80) / (right - left), (view.current.clientHeight - 80) / (bottom - top)));
    setZoom(z); setPan({ x: (view.current.clientWidth - (right - left) * z) / 2 - left * z, y: (view.current.clientHeight - (bottom - top) * z) / 2 - top * z });
  };
  const add = (type: BoardObject['type'], imagePath = '') => {
    if (!doc || !view.current) return;
    const x = Math.round((view.current.clientWidth / 2 - pan.x) / zoom - 90), y = Math.round((view.current.clientHeight / 2 - pan.y) / zoom - 60);
    const base = { id: uid(), type, x, y, width: type === 'frame' ? 500 : 180, height: type === 'frame' ? 350 : 120 };
    const extra = type === 'sticky' ? { text: 'Sticky note', fill: '#fff0a6' } : type === 'text' ? { text: 'Text', fontSize: 20, color: '#222222' } : type === 'shape' ? { shape: 'rectangle', text: 'Shape', fill: '#ffffff', stroke: '#333333' } : type === 'frame' ? { title: 'Frame', childIds: [] } : { path: imagePath, alt: imagePath.split('/').pop() || '' };
    save({ ...doc, objects: [...doc.objects, { ...base, ...extra }], frameOrder: type === 'frame' ? [...doc.frameOrder, base.id] : doc.frameOrder }); setSelected(new Set([base.id]));
  };
  const patch = (id: string, fields: Record<string, unknown>) => { if (doc) save({ ...doc, objects: doc.objects.map(o => o.id === id ? { ...o, ...fields } : o) }); };
  const patchConnector = (id: string, fields: Record<string, unknown>) => { if (doc) save({ ...doc, version: 2, connectors: doc.connectors.map(c => c.id === id ? { ...c, ...fields } : c) }); };
  const remove = () => { if (doc && selected.size) { const parents = doc.version === 2 ? doc.connectors.filter(c => c.mindMap === true && (selected.has(c.id) || selected.has(c.to.objectId)) && !selected.has(c.from.objectId)).map(c => c.from.objectId) : []; let next = deleteBoardObjects(doc, selected); for (const id of parents) next = layoutMindMap(next, id); save(next); setSelected(new Set()); } };
  const copy = () => { if (doc && selected.size) setClipboard(copyBoardSelection(doc, selected)); };
  const paste = () => { if (doc && clipboard) { const result = pasteBoardSelection(doc, clipboard, uid); save(result.doc); setSelected(result.ids); setClipboard(copyBoardSelection(result.doc, result.ids)); } };
  const key = (e: React.KeyboardEvent) => {
    if (slide !== null) {
      if (e.key === 'Escape') { e.preventDefault(); exitPresentation(); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); setSlide(Math.max(0, Math.min((doc?.frameOrder.length ?? 1) - 1, slide + (e.key === 'ArrowRight' ? 1 : -1)))); }
      return;
    }
    if ((e.target as HTMLElement).closest('input, textarea, select, button')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); travel(e.shiftKey); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); travel(true); }
    else if (mod && e.key.toLowerCase() === 'c') { e.preventDefault(); copy(); }
    else if (mod && e.key.toLowerCase() === 'v') { e.preventDefault(); paste(); }
    else if (mod && e.key.toLowerCase() === 'a' && doc) { e.preventDefault(); setSelected(new Set(doc.objects.map(o => o.id))); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(); }
    else if (e.key === 'Escape') { setSelected(new Set()); setConnectFrom(null); }
    else if (doc && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); const n = e.shiftKey ? 10 : 1; save(moveBoardObjects(doc, selected, e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0, e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0)); }
  };
  const start = (e: React.PointerEvent, id?: string, resize = false) => {
    if (slide !== null) return;
    if (!doc || (e.button !== 0 && e.button !== 1)) return;
    view.current?.focus();
    if (id && connectFrom && !resize) {
      const target = doc.objects.find(o => o.id === id);
      if (target && target.type !== 'frame' && id !== connectFrom) { save({ ...doc, connectors: [...doc.connectors, { id: uid(), from: { objectId: connectFrom, side: 'right' }, to: { objectId: id, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333' }] }); setConnectFrom(null); }
      e.stopPropagation(); return;
    }
    let ids = selected;
    if (id && !selected.has(id)) ids = e.shiftKey ? new Set([...selected, id]) : new Set([id]);
    else if (id && e.shiftKey && !resize) { ids = new Set(selected); ids.delete(id); }
    if (id) setSelected(ids); else if (!e.shiftKey && e.button === 0) setSelected(new Set());
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y, kind: e.button === 1 || (!id && e.altKey) ? 'pan' : id ? resize ? 'resize' : 'move' : 'marquee', initial: doc, ids: id ? ids : e.shiftKey ? selected : new Set(), moved: false };
    e.stopPropagation();
  };
  const move = (e: React.PointerEvent) => {
    const g = gesture.current; if (!g) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) g.moved = true;
    if (g.kind === 'pan') setPan({ x: g.panX + dx, y: g.panY + dy });
    else if (g.kind === 'move') { const next = moveBoardObjects(g.initial, g.ids, snap ? Math.round(dx / zoom / 16) * 16 : dx / zoom, snap ? Math.round(dy / zoom / 16) * 16 : dy / zoom); if (next.objects.every(o => Math.abs(o.x) <= 1_000_000 && Math.abs(o.y) <= 1_000_000)) stage(next); }
    else if (g.kind === 'resize') { const id = [...g.ids][0]; stage({ ...g.initial, objects: g.initial.objects.map(o => o.id === id ? { ...o, width: Math.min(1_000_000, Math.max(20, o.width + dx / zoom)), height: Math.min(1_000_000, Math.max(20, o.height + dy / zoom)) } : o) }); }
    else if (view.current) { const r = view.current.getBoundingClientRect(); const x = (g.x - r.left - pan.x) / zoom, y = (g.y - r.top - pan.y) / zoom; const box = { x: Math.min(x, x + dx / zoom), y: Math.min(y, y + dy / zoom), width: Math.abs(dx / zoom), height: Math.abs(dy / zoom) }; setMarquee(box); setSelected(new Set([...g.ids, ...g.initial.objects.filter(o => o.x < box.x + box.width && o.x + o.width > box.x && o.y < box.y + box.height && o.y + o.height > box.y).map(o => o.id)])); }
  };
  const endConnection = (e: React.PointerEvent) => {
    const from = connection.current; connection.current = null;
    if (!from || !current.current) return;
    const target = document.elementsFromPoint(e.clientX, e.clientY).map(el => el.closest<HTMLElement>('[data-board-object]')).find(el => {
      const object = current.current!.objects.find(o => o.id === el?.dataset.boardObject);
      return object && object.type !== 'frame' && object.id !== from.id;
    });
    const object = current.current.objects.find(o => o.id === target?.dataset.boardObject);
    if (!object) return;
    const rect = target!.getBoundingClientRect(), x = (e.clientX - rect.left) / rect.width, y = (e.clientY - rect.top) / rect.height;
    const distances: [Side, number][] = [['left', x], ['right', 1-x], ['top', y], ['bottom', 1-y]];
    distances.sort((a, b) => a[1] - b[1]);
    save({ ...current.current, connectors: [...current.current.connectors, { id: uid(), from: { objectId: from.id, side: from.side }, to: { objectId: object.id, side: distances[0][0] }, start: 'none', end: 'arrow', label: '', color: '#333333' }] });
  };
  const end = () => { const g = gesture.current; gesture.current = null; setMarquee(null); if (g && g.moved && (g.kind === 'move' || g.kind === 'resize') && current.current) save(current.current, g.initial); };
  const worldPoint = (e: React.PointerEvent) => { const r = view.current!.getBoundingClientRect(); return { x: Math.max(-1000000, Math.min(1000000, (e.clientX-r.left-pan.x)/zoom)), y: Math.max(-1000000, Math.min(1000000, (e.clientY-r.top-pan.y)/zoom)) }; };
  const drawMove = (e: React.PointerEvent) => {
    const d = drawing.current; if (!d || d.pointerId !== e.pointerId) return;
    if (tool === 'eraser') {
      const target = document.elementsFromPoint(e.clientX, e.clientY).map(el => el.closest<HTMLElement>('[data-board-object]')).find(Boolean);
      if (target?.dataset.boardObject) d.erased.add(target.dataset.boardObject);
      stage(deleteBoardObjects(d.initial, d.erased));
    } else if (tool === 'pen' || tool === 'highlighter') {
      const p = worldPoint(e), first = d.points[0];
      if (d.points.length < 5000 && (!first || (Math.abs(p.x - first.x) <= 500000 && Math.abs(p.y - first.y) <= 500000))) d.points.push(p);
      const stroke = makeStroke('drawing-preview', tool, d.points);
      stage({ ...d.initial, version: 2, objects: [...d.initial.objects, stroke] });
    }
  };
  const drawStart = (e: React.PointerEvent) => {
    if (!doc || tool === 'select' || e.button !== 0 || (e.target as HTMLElement).closest('.board-palette, .board-bottom, .board-context, svg[aria-label="Board minimap"]')) return;
    e.stopPropagation(); e.preventDefault(); view.current?.focus(); view.current?.setPointerCapture(e.pointerId);
    drawing.current = { pointerId: e.pointerId, initial: doc, points: [], erased: new Set() }; setSelected(new Set()); drawMove(e);
  };
  const drawEnd = (e: React.PointerEvent, cancel = false) => {
    const d = drawing.current; if (!d || d.pointerId !== e.pointerId) return;
    drawing.current = null;
    if (cancel) { stage(d.initial); return; }
    if (tool === 'eraser') save(deleteBoardObjects(d.initial, d.erased), d.initial);
    else if ((tool === 'pen' || tool === 'highlighter') && d.points.length) save({ ...d.initial, version: 2, objects: [...d.initial.objects, makeStroke(uid(), tool, d.points)] }, d.initial);
  };
  const objects = new Map(doc?.objects.map(o => [o.id, o]));
  const chosen = doc?.objects.filter(o => selected.has(o.id)) ?? [];
  const single = chosen.length === 1 && selected.size === 1 ? chosen[0] : null;
  const connector = doc?.connectors.find(c => selected.size === 1 && selected.has(c.id));
  const frames = doc?.objects.filter(o => o.type === 'frame') ?? [];
  const slides = doc ? orderedFrames(doc) : [];
  const activeFrame = slide === null ? null : slides[slide];
  const exitPresentation = () => { setSlide(null); if (presentationView.current) { setPan(presentationView.current.pan); setZoom(presentationView.current.zoom); presentationView.current = null; } };
  useEffect(() => {
    if (!activeFrame || !view.current) return;
    const el = view.current;
    const fitFrame = () => { const z = Math.max(.00001, Math.min(4, (el.clientWidth - 80) / activeFrame.width, (el.clientHeight - 120) / activeFrame.height));
      setZoom(z); setPan({ x: (el.clientWidth - activeFrame.width * z) / 2 - activeFrame.x * z, y: (el.clientHeight - activeFrame.height * z) / 2 - activeFrame.y * z }); };
    fitFrame(); const observer = new ResizeObserver(fitFrame); observer.observe(el); return () => observer.disconnect();
  }, [activeFrame, slide]);
  useEffect(() => { if (slide !== null && !activeFrame) exitPresentation(); }, [slide, activeFrame]);
  useEffect(() => { setSlide(null); presentationView.current = null; }, [path]);
  const order = (front: boolean) => { if (doc) { const a = doc.objects.filter(o => selected.has(o.id)), b = doc.objects.filter(o => !selected.has(o.id)); save({ ...doc, objects: front ? [...b, ...a] : [...a, ...b] }); } };
  const align = (axis: 'x' | 'y') => { if (doc && chosen.length > 1) { const value = Math.min(...chosen.map(o => o[axis])); const offsets = new Map<string, number>(); for (const frame of chosen.filter(o => o.type === 'frame')) for (const id of frame.childIds as string[]) offsets.set(id, value - frame[axis]); for (const o of chosen) if (!offsets.has(o.id)) offsets.set(o.id, value - o[axis]); save({ ...doc, objects: doc.objects.map(o => offsets.has(o.id) ? { ...o, [axis]: o[axis] + offsets.get(o.id)! } : o) }); } };
  const images = [...new Set([...(explorer?.paths ?? []), ...(explorer?.otherFiles ?? []), ...Object.keys(explorer?.fileInfo ?? {})])].filter(isBoardImagePath);
  const exportBoard = async (kind: 'png' | 'pdf') => {
    if (!doc || exporting) return; setExporting(true); setExportError('');
    const name = path.replace(/\.board$/i, '').split(/[\\/]/).pop() || 'board';
    try { if (kind === 'png') { const url = await boardPng(doc, selected); const a = document.createElement('a'); a.href = url; a.download = name + '.png'; a.click(); } else { const pages = await boardPdfPages(doc); const result = await window.electronAPI.exportBoardPdf(name, pages); if (!result.success) throw new Error(result.error || 'PDF export failed.'); } }
    catch (e) { setExportError(e instanceof Error ? e.message : 'Export failed.'); } finally { setExporting(false); }
  };
  return <div className="flex h-full min-h-0 min-w-0 flex-col" data-board-surface onKeyDown={key}>
    {writer.conflict && <ExternalChangeBar path={path} onKeepMine={writer.keepMine} onUseDisk={() => { void writer.takeDisk(); }} />}
    <SaveNotice error={writer.saveError} path={path} onRetry={() => { if (current.current) void writer.write(serializeBoard(current.current)); }} />
    {error && <div role="alert" className="border-b border-[var(--divider)] p-3 text-sm">Read-only board: {error} The original file has not been changed.</div>}
    {exportError && <div role="alert" className="p-2">Export failed: {exportError}</div>}
    {imagePicker && <div className="border-b border-[var(--divider)] p-2 text-sm"><label>Workspace image <select aria-label="Workspace image" defaultValue="" onChange={e => { if (e.target.value) { add('image', e.target.value); setImagePicker(false); } }}><option value="">Choose an image?</option>{images.map(p => <option key={p} value={p}>{p}</option>)}</select></label>{!images.length && <span> No workspace images found.</span>} <button className={HEADER_BUTTON} onClick={() => setImagePicker(false)}>Cancel</button></div>}
    {connectFrom && <div role="status" className="px-2 text-xs">Select another object to connect. Escape cancels.</div>}
    {search && doc && <div role="status" className="px-2 text-xs">{doc.objects.filter(o => String(o.text ?? o.title ?? o.alt ?? '').toLowerCase().includes(search.toLowerCase())).length} matching objects, {doc.connectors.filter(c => c.label.toLowerCase().includes(search.toLowerCase())).length} matching connectors</div>}
    <div role="toolbar" aria-label="Board actions" className="flex flex-wrap items-center gap-1 border-b border-[var(--divider)] px-2 py-1 min-[800px]:justify-end">
      <BoardTimer key={path} />
      {slide === null ? <>
        {doc && <BoardComments key={path} threads={doc.commentThreads ?? []} selected={single} objects={objects} readOnly={readOnly === true} onChange={update => {
          const active = current.current;
          return !!active && loaded.current === path && !readOnly && save({ ...active, commentThreads: update(active.commentThreads ?? []) });
        }} onShowObject={object => {
          const canvas = view.current;
          if (!canvas) return;
          setPan({ x: canvas.clientWidth / 2 - (object.x + object.width / 2) * zoom, y: canvas.clientHeight / 2 - (object.y + object.height / 2) * zoom });
          setSelected(new Set([object.id]));
        }} />}
        <button className={HEADER_BUTTON} disabled={!slides.length} onClick={() => { presentationView.current = { pan, zoom }; setEditing(null); setSelected(new Set()); setSlide(0); view.current?.focus(); }}>Present</button>
        <button className={HEADER_BUTTON} aria-label={`Export ${chosen.length ? 'selection' : 'board'} PNG`} disabled={!doc || exporting} onClick={() => void exportBoard('png')}><span className="hidden min-[800px]:inline">Export {chosen.length ? 'selection' : 'board'}</span>PNG</button>
        <button className={HEADER_BUTTON} aria-label="Export PDF" disabled={!slides.length || exporting} onClick={() => void exportBoard('pdf')}><span className="hidden min-[800px]:inline">Export</span>PDF</button>
        <button className={HEADER_BUTTON} aria-label="Export CSV" disabled={!doc} onClick={() => doc && downloadText(path.replace(/\.board$/i, '').split(/[\\/]/).pop() + '.csv', boardTextCsv(doc))}><span className="hidden min-[800px]:inline">Export</span>CSV</button>
      </> : <>
        <button className={HEADER_BUTTON} disabled={slide === 0} onClick={() => setSlide(slide - 1)}>Previous</button>
        <span role="status" className="min-w-0 truncate px-1 text-xs" title={String(activeFrame?.title ?? '')}>{slide + 1} / {slides.length}: {String(activeFrame?.title ?? '')}</span>
        <button className={HEADER_BUTTON} disabled={slide >= slides.length - 1} onClick={() => setSlide(slide + 1)}>Next</button>
        <button className={HEADER_BUTTON} onClick={exitPresentation}>Exit presentation</button>
      </>}
    </div>
    <div ref={view} tabIndex={0} aria-label="Board canvas" className="relative min-h-0 flex-1 overflow-hidden bg-[var(--canvas)] touch-none" style={{ backgroundImage: 'radial-gradient(var(--divider) 1px, transparent 1px)', backgroundSize: `${16 * zoom}px ${16 * zoom}px`, backgroundPosition: `${pan.x}px ${pan.y}px` }} onPointerDownCapture={drawStart} onPointerDown={e => start(e)} onPointerMove={e => { if (drawing.current) drawMove(e); else move(e); }} onPointerUp={e => { if (drawing.current) drawEnd(e); else end(); }} onPointerCancel={e => { if (drawing.current) drawEnd(e, true); else end(); }}>
      {slide === null && <BoardPalette tool={tool} setTool={value => { setTool(value); setConnectFrom(null); setEditing(null); }} disabled={!doc} add={add} image={() => setImagePicker(!imagePicker)} undo={() => travel(false)} redo={() => travel(true)} fit={fit} zoom={zoom} setZoom={setZoom} search={search} setSearch={setSearch} snap={snap} setSnap={setSnap} paste={paste} canPaste={!!clipboard} template={name => { if (!doc || !view.current) return; const result = instantiateTemplate(doc, name, uid, (view.current.clientWidth / 2 - pan.x) / zoom - 90, (view.current.clientHeight / 2 - pan.y) / zoom - 60); save(result.doc); setSelected(result.ids); }} />}
      {slide === null && doc && (single || connector || chosen.length > 1) && <BoardContextToolbar single={single} addChild={() => { if (!doc || !single) return; const result = addMindMapChild(doc, single.id, uid); if (result) { save(result.doc); setSelected(new Set([result.id])); } }} layout={() => { if (doc && single) save(layoutMindMap(doc, single.id)); }} connector={connector} chosen={chosen} frames={frames} pan={pan} zoom={zoom} objects={objects} patch={patch} patchConnector={patchConnector} remove={remove} copy={copy} order={order} align={align} addFrame={id => save(setFrameMembers(doc, id, selected, true))} connect={() => setConnectFrom(single?.id ?? null)} removeFrames={() => { let next = doc; for (const f of frames) next = setFrameMembers(next, f.id, selected, false); save(next); }} />}
      {slide === null && doc && single?.type === 'frame' && <div className="absolute right-2 top-12 z-10 flex gap-1" onPointerDown={e => e.stopPropagation()}>{([-1, 1] as const).map(delta => { const index = doc.frameOrder.indexOf(single.id), target = index + delta; return <button key={delta} className={HEADER_BUTTON} disabled={target < 0 || target >= doc.frameOrder.length} onClick={() => { const order = [...doc.frameOrder]; [order[index], order[target]] = [order[target], order[index]]; save({ ...doc, frameOrder: order }); }}>{delta < 0 ? 'Earlier frame' : 'Later frame'}</button>; })}</div>}
      {doc && <div style={{ position: 'absolute', transformOrigin: '0 0', transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, pointerEvents: slide === null ? undefined : 'none', clipPath: activeFrame ? `polygon(${activeFrame.x}px ${activeFrame.y}px, ${activeFrame.x + activeFrame.width}px ${activeFrame.y}px, ${activeFrame.x + activeFrame.width}px ${activeFrame.y + activeFrame.height}px, ${activeFrame.x}px ${activeFrame.y + activeFrame.height}px)` : undefined }}>
        <svg style={{ position: 'absolute', overflow: 'visible', pointerEvents: 'none' }} aria-label="Connectors">
          {doc.connectors.map(c => {
            const a = point(objects.get(c.from.objectId)!, c.from.side), b = point(objects.get(c.to.objectId)!, c.to.side);
            const g = connectorGeometry(a, b, c.from.side, c.to.side, doc.version === 2 ? c.routing : undefined);
            const arrow = (p: number[], v: number[]) => { const angle = Math.atan2(v[1], v[0]); return `${p[0] + 12 * Math.cos(angle + .45)},${p[1] + 12 * Math.sin(angle + .45)} ${p[0]},${p[1]} ${p[0] + 12 * Math.cos(angle - .45)},${p[1] + 12 * Math.sin(angle - .45)}`; };
            return <g key={c.id} stroke={c.color} fill="none"><path d={g.path} stroke="transparent" strokeWidth="16" style={{ pointerEvents: 'stroke', cursor: 'pointer' }} onPointerDown={e => { e.stopPropagation(); setSelected(new Set([c.id])); }} /><path d={g.path} stroke={search && c.label.toLowerCase().includes(search.toLowerCase()) ? 'var(--warning)' : c.color} strokeWidth={selected.has(c.id) ? 3 : 1} strokeDasharray={doc.version === 2 && c.dashed === true ? '8 5' : undefined} />{c.end === 'arrow' && <polyline points={arrow(b, g.end)} />}{c.start === 'arrow' && <polyline points={arrow(a, g.start)} />}<text x={g.label[0]} y={g.label[1]} stroke="none" fill={c.color} textAnchor="middle">{c.label}</text></g>;
          })}
        </svg>
        {doc.objects.map(o => <BoardObjectView key={o.id} object={o} selected={selected.has(o.id)} single={selected.size === 1} search={search} editing={editing === o.id} failed={failedImages.has(o.id)} onError={() => setFailedImages(v => new Set(v).add(o.id))} onStart={e => start(e, o.id)} onResize={e => start(e, o.id, true)} onEdit={() => { setSelected(new Set([o.id])); setEditing(o.id); }} onEditEnd={value => { setEditing(null); patch(o.id, { [o.type === 'frame' ? 'title' : 'text']: value.slice(0, 100000) }); }} onSelect={shift => { if (connectFrom && o.type !== 'frame' && connectFrom !== o.id) { save({ ...doc, connectors: [...doc.connectors, { id: uid(), from: { objectId: connectFrom, side: 'right' }, to: { objectId: o.id, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333' }] }); setConnectFrom(null); } else setSelected(shift ? new Set([...selected, o.id]) : new Set([o.id])); }} onConnect={(e, side) => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); connection.current = { id: o.id, side }; }} onConnectEnd={endConnection} />)}
        {marquee && <div style={{ position: 'absolute', ...marquee, border: '1px solid var(--accent)', background: 'color-mix(in srgb, var(--accent) 14%, transparent)', pointerEvents: 'none' }} />}
      </div>}
      {doc && view.current && <BoardMinimap objects={doc.objects} pan={pan} zoom={zoom} size={{ width: view.current.clientWidth, height: view.current.clientHeight }} navigate={p => setPan({ x: view.current!.clientWidth / 2 - p.x * zoom, y: view.current!.clientHeight / 2 - p.y * zoom })} />}
    </div>
  </div>;
}
registerSurface('board', BoardSurface);
