import { useEffect, useMemo, useRef, useState } from 'react';
import { useFileWriter, SaveNotice, HEADER_BUTTON } from '../database/table-kit';
import { ExternalChangeBar } from '../../shell/FileNotices';
import { registerSurface, type SurfaceProps } from '../../shell';
import { useExplorer } from '../workspace/explorer-state';
import { isBoardVideoPath } from '../../../shared/file-kinds';
import { PATH_MIME } from '../../shell/Sidebar';
import { BulkStickies, Inspector } from './BoardForms';
import { BoardLayers } from './BoardLayers';
import { BoardTours } from './BoardTour';
import { BoardAiAction, SummarizeBoard } from './BoardAiAction';
import { diagramPrompt, importDiagramReply } from './board-ai';
import { assignLayer, connectorStyle, keepPositions, protectedObjects, resizeGeometry, visibleBoard, type ResizeHandle, clearVotes, inspectObject, layoutSelection, stickiesFromText, vote } from './actions';
import { explorerDrop, importImage, workspaceObject } from './transfer';
import { boardText, boardVersion, needsBoardV3, copyBoardSelection, deleteBoardObjects, isBoardImagePath, moveBoardObjects, parseBoard, pasteBoardSelection, serializeBoard, setFrameMembers, type BoardDoc, type BoardObject } from './model';
import { addMindMapChild, connectorGeometry, instantiateTemplate, layoutMindMap, layoutOrgChart } from './structured';
import { importMermaid } from './mermaid-import';
import { recognizedShapeObject } from './shape-recognize';
import type { Side } from '../canvas/model';
import { BoardPalette, BoardContextToolbar, BoardObjectView, type BoardTool, type InsertTool } from './BoardControls';
import { newBoardDataObject } from './board-data';
import { BoardMinimap, makeStroke, type DrawingPoint } from './board-drawing';
import { boardTextCsv, downloadText, orderedFrames } from './export';
import { boardPng, boardPdfPages } from './render-export';
import { BoardComments } from './BoardComments';
import { BoardTimer } from './BoardTimer';

const uid = () => crypto.randomUUID();
function point(o: BoardObject, side: Side) {
  return side === 'top' ? [o.x + o.width / 2, o.y] : side === 'bottom' ? [o.x + o.width / 2, o.y + o.height] : side === 'left' ? [o.x, o.y + o.height / 2] : [o.x + o.width, o.y + o.height / 2];
}
type Gesture = { handle?: ResizeHandle; x: number; y: number; panX: number; panY: number; kind: 'pan' | 'move' | 'resize' | 'marquee'; initial: BoardDoc; ids: Set<string>; moved: boolean };

export function BoardSurface({ path, content, onSelectNote, onChangeNote, saveState, readOnly }: SurfaceProps) {
  const [tool, setTool] = useState<BoardTool>('select');
  const [shapeMode, setShapeMode] = useState(false); const [mermaidText, setMermaidText] = useState<string | null>(null);
  const drawing = useRef<{ pointerId: number; initial: BoardDoc; points: DrawingPoint[]; erased: Set<string> } | null>(null);
  const [doc, setDoc] = useState<BoardDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pan, setPan] = useState({ x: 80, y: 80 });
  const [zoom, setZoom] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const fixed = useMemo(() => doc ? protectedObjects(doc) : new Map<string, BoardObject>(), [doc]);
  const [failedMedia, setFailedMedia] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [snap, setSnap] = useState(false);
  const [picker, setPicker] = useState<'image' | 'video' | 'sticker' | null>(null);
  const [privateMode, setPrivateMode] = useState(false);
  const [actionError, setActionError] = useState('');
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
  const paths = useMemo(() => new Set([...(explorer?.paths ?? []), ...(explorer?.otherFiles ?? []), ...Object.keys(explorer?.fileInfo ?? {})]), [explorer?.paths, explorer?.otherFiles, explorer?.fileInfo]);
  const adopt = (text: string) => { gesture.current = null; drawing.current = null; const parsed = parseBoard(text); setEditing(null); setFailedMedia(new Set()); current.current = parsed.doc; setDoc(parsed.doc); setError(parsed.error); setSelected(new Set()); history.current = { past: [], future: [] }; writer.loaded(text); };
  const writer = useFileWriter(path, adopt, { askOnConflict: true, save: onChangeNote, saveState });
  useEffect(() => { writer.follow(path); if (loaded.current === path && !writer.ignores(content)) adopt(content); }, [path, content]);
  useEffect(() => {
    setPrivateMode(false); setPicker(null); setTool('select'); setEditing(null); setActionError('');
    let cancelled = false; loaded.current = null; current.current = null; setDoc(null); setError(null); setFailedMedia(new Set()); gesture.current = null; drawing.current = null;
    void window.electronAPI.readNote(path).then(text => { if (!cancelled && loaded.current !== path) { loaded.current = path; adopt(text); } });
    return () => { cancelled = true; loaded.current = null; };
  }, [path]);
  useEffect(() => {
    const el = view.current; if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.board-palette, .board-context, .board-bottom, pre, textarea')) return;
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
    if (readOnly || !before) return false;
    next = keepPositions(next, fixed);
    if (JSON.stringify(before) === JSON.stringify(next)) return false;
    next = { ...next, version: boardVersion(next, before.version) };
    const text = serializeBoard(next);
    const parsed = parseBoard(text);
    if (!parsed.doc) { setActionError(parsed.error ?? 'Invalid board.'); stage(before); return false; }
    setActionError('');
    history.current.past.push(before); if (history.current.past.length > 100) history.current.past.shift(); history.current.future = [];
    stage(next); void writer.write(text);
    return true;
  };
  const changeLayers = (next: BoardDoc) => {
    if (!save(next)) return;
    const blocked = protectedObjects(next);
    setSelected(new Set(next.objects.filter(o => selected.has(o.id) && !blocked.has(o.id)).map(o => o.id)));
    setEditing(null); setConnectFrom(null); connection.current = null;
  };
  const travel = (redo: boolean) => {
    const now = current.current; if (!now) return;
    const source = redo ? history.current.future : history.current.past, dest = redo ? history.current.past : history.current.future;
    const snapshot = source.pop(); if (!snapshot) return; const next = { ...snapshot, version: boardVersion(snapshot, now.version) }; dest.push(now); stage(next); setSelected(new Set()); setConnectFrom(null); setEditing(null); void writer.write(serializeBoard(next));
  };
  const fit = () => {
    if (!visible?.objects.length || !view.current) { setPan({ x: 80, y: 80 }); setZoom(1); return; }
    const left = Math.min(...visible.objects.map(o => o.x)), top = Math.min(...visible.objects.map(o => o.y));
    const right = Math.max(...visible.objects.map(o => o.x + o.width)), bottom = Math.max(...visible.objects.map(o => o.y + o.height));
    const z = Math.max(.05, Math.min(2, (view.current.clientWidth - 80) / (right - left), (view.current.clientHeight - 80) / (bottom - top)));
    setZoom(z); setPan({ x: (view.current.clientWidth - (right - left) * z) / 2 - left * z, y: (view.current.clientHeight - (bottom - top) * z) / 2 - top * z });
  };
  const center = () => ({
    x: Math.round((view.current!.clientWidth / 2 - pan.x) / zoom - 90),
    y: Math.round((view.current!.clientHeight / 2 - pan.y) / zoom - 60),
  });
  const insert = (items: BoardObject[]) => {
    const active = current.current;
    if (!active || !items.length || loaded.current !== path) return false;
    const v3 = items.some(needsBoardV3);
    const next: BoardDoc = {
      ...active, version: v3 ? boardVersion(active, 3) : active.version, objects: [...active.objects, ...items],
      frameOrder: [...active.frameOrder, ...items.filter(o => o.type === 'frame').map(o => o.id)],
    };
    if (!save(next)) return false;
    setSelected(new Set(items.map(o => o.id)));
    setTool('select'); setConnectFrom(null);
    return true;
  };
  const add = (type: InsertTool) => {
    const base = { id: uid(), type, ...center(), width: 180, height: 120 };
    switch (type) {
      case 'sticky': return insert([{ ...base, text: 'Sticky note', fill: '#fff0a6' }]);
      case 'text': return insert([{ ...base, text: 'Text', fontSize: 20, color: '#222222' }]);
      case 'shape': return insert([{ ...base, shape: 'rectangle', text: 'Shape', fill: '#ffffff', stroke: '#333333' }]);
      case 'frame': return insert([{ ...base, title: 'Frame', childIds: [], width: 500, height: 350 }]);
      case 'code': return insert([{ ...base, code: '', language: 'text', width: 320, height: 180 }]);
      case 'chart': case 'card': return insert([newBoardDataObject(type, base.id, center())]);
    }
  };
  const importImages = async (files: File[], origin: { x: number; y: number }) => {
    if (!doc || readOnly || slide !== null) return;
    if (files.length + doc.objects.length > 10000) { setActionError('Too many images for this board.'); return; }
    const items: BoardObject[] = [];
    for (const file of files) {
      if (loaded.current !== path) return;
      const offset = 24 * items.length;
      const item = await importImage(file, { x: origin.x + offset, y: origin.y + offset }).catch(() => null);
      if (item) items.push(item);
    }
    if (loaded.current !== path) return;
    insert(items);
    if (items.length !== files.length) setActionError('Some images could not be imported. Choose supported images up to 25 MB.');
  };
  const drop = (event: React.DragEvent) => {
    const data = event.dataTransfer;
    if (!data.types.includes(PATH_MIME) && !data.types.includes('Files')) return;
    event.preventDefault(); event.stopPropagation();
    if (readOnly || !doc || slide !== null) return;
    const position = worldPoint(event);
    if (data.types.includes(PATH_MIME)) {
      const item = explorerDrop(data.getData(PATH_MIME), paths, position);
      if (item) insert([item]);
    } else void importImages(Array.from(data.files), position);
  };
  const patch = (id: string, fields: Record<string, unknown>) => { if (doc) { const next = { ...doc, objects: doc.objects.map(o => o.id === id ? { ...o, ...fields } : o) }; save({ ...next, version: boardVersion(next) }); } };
  const patchConnector = (id: string, fields: Record<string, unknown>) => { if (doc) save({ ...doc, version: boardVersion(doc), connectors: doc.connectors.map(c => c.id === id ? { ...c, ...fields } : c) }); };
  const remove = () => { if (doc && selected.size) { const parents = doc.version >= 2 ? doc.connectors.filter(c => c.mindMap === true && (selected.has(c.id) || selected.has(c.to.objectId)) && !selected.has(c.from.objectId)).map(c => c.from.objectId) : []; let next = deleteBoardObjects(doc, selected); for (const id of parents) next = layoutMindMap(next, id); save(next); setSelected(new Set()); } };
  const copy = () => { if (doc && selected.size) setClipboard(copyBoardSelection({ ...doc, objects: editable }, selected)); };
  const paste = () => {
    if (!doc || !clipboard) return;
    const result = pasteBoardSelection(doc, clipboard, uid);
    if (!save(result.doc)) return;
    const blocked = protectedObjects(result.doc);
    setSelected(new Set([...result.ids].filter(id => !blocked.has(id))));
    setClipboard(copyBoardSelection(result.doc, result.ids));
  };
  const key = (e: React.KeyboardEvent) => {
    if (slide !== null) {
      if (e.key === 'Escape') { e.preventDefault(); exitPresentation(); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); setSlide(Math.max(0, Math.min(slides.length - 1, slide + (e.key === 'ArrowRight' ? 1 : -1)))); }
      return;
    }
    if ((e.target as HTMLElement).closest('input, textarea, select, button')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); travel(e.shiftKey); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); travel(true); }
    else if (mod && e.key.toLowerCase() === 'c') { e.preventDefault(); copy(); }
    else if (mod && e.key.toLowerCase() === 'a' && doc) { e.preventDefault(); setSelected(new Set(editable.map(o => o.id))); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(); }
    else if (e.key === 'Escape') { setSelected(new Set()); setConnectFrom(null); }
    else if (doc && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); const n = e.shiftKey ? 10 : 1; save(moveBoardObjects(doc, selected, e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0, e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0)); }
  };
  const start = (e: React.PointerEvent, id?: string, resize?: ResizeHandle) => {
    if (slide !== null) return;
    if (!doc || (e.button !== 0 && e.button !== 1)) return;
    view.current?.focus();
    if (id && tool === 'vote' && e.button === 0) {
      e.stopPropagation(); save(vote(doc, id, e.shiftKey)); return;
    }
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
    gesture.current = { handle: resize, x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y, kind: e.button === 1 || (!id && e.altKey) ? 'pan' : id ? resize ? 'resize' : 'move' : 'marquee', initial: doc, ids: id ? ids : e.shiftKey ? selected : new Set(), moved: false };
    e.stopPropagation();
  };
  const move = (e: React.PointerEvent) => {
    const g = gesture.current; if (!g) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) g.moved = true;
    if (g.kind === 'pan') setPan({ x: g.panX + dx, y: g.panY + dy });
    else if (!g.moved) return;
    else if (g.kind === 'move') {
      const delta = (d: number) => snap ? Math.round(d / zoom / 16) * 16 : d / zoom;
      const next = keepPositions(moveBoardObjects(g.initial, g.ids, delta(dx), delta(dy)), fixed);
      if (next.objects.every(o => Math.abs(o.x) <= 1_000_000 && Math.abs(o.y) <= 1_000_000)) stage(next);
    }
    else if (g.handle) {
      const handle = g.handle;
      const objects = g.initial.objects.map(o => g.ids.has(o.id)
        ? { ...o, ...resizeGeometry(o, handle, dx / zoom, dy / zoom, e.shiftKey) } : o);
      if (objects.every(o => Math.abs(o.x) <= 1_000_000 && Math.abs(o.y) <= 1_000_000)) stage({ ...g.initial, objects });
    }
    else if (view.current) { const r = view.current.getBoundingClientRect(); const x = (g.x - r.left - pan.x) / zoom, y = (g.y - r.top - pan.y) / zoom; const box = { x: Math.min(x, x + dx / zoom), y: Math.min(y, y + dy / zoom), width: Math.abs(dx / zoom), height: Math.abs(dy / zoom) }; setMarquee(box); setSelected(new Set([...g.ids, ...editable.filter(o => o.x < box.x + box.width && o.x + o.width > box.x && o.y < box.y + box.height && o.y + o.height > box.y).map(o => o.id)])); }
  };
  const endConnection = (e: React.PointerEvent) => {
    const from = connection.current; connection.current = null;
    if (!from || !current.current) return;
    const target = document.elementsFromPoint(e.clientX, e.clientY).map(el => el.closest<HTMLElement>('[data-board-object]')).find(el => {
      const object = current.current!.objects.find(o => o.id === el?.dataset.boardObject);
      return object && !fixed.has(object.id) && object.type !== 'frame' && object.id !== from.id;
    });
    const object = current.current.objects.find(o => o.id === target?.dataset.boardObject);
    if (!object) return;
    const rect = target!.getBoundingClientRect(), x = (e.clientX - rect.left) / rect.width, y = (e.clientY - rect.top) / rect.height;
    const distances: [Side, number][] = [['left', x], ['right', 1-x], ['top', y], ['bottom', 1-y]];
    distances.sort((a, b) => a[1] - b[1]);
    save({ ...current.current, connectors: [...current.current.connectors, { id: uid(), from: { objectId: from.id, side: from.side }, to: { objectId: object.id, side: distances[0][0] }, start: 'none', end: 'arrow', label: '', color: '#333333' }] });
  };
  const end = () => { const g = gesture.current; gesture.current = null; setMarquee(null); if (g && g.moved && (g.kind === 'move' || g.kind === 'resize') && current.current) save(current.current, g.initial); };
  const worldPoint = (e: React.MouseEvent) => { const r = view.current!.getBoundingClientRect(); return { x: Math.max(-1000000, Math.min(1000000, (e.clientX-r.left-pan.x)/zoom)), y: Math.max(-1000000, Math.min(1000000, (e.clientY-r.top-pan.y)/zoom)) }; };
  const drawMove = (e: React.PointerEvent) => {
    const d = drawing.current; if (!d || d.pointerId !== e.pointerId) return;
    if (tool === 'eraser') {
      const target = document.elementsFromPoint(e.clientX, e.clientY).map(el => el.closest<HTMLElement>('[data-board-object]')).find(Boolean);
      if (target?.dataset.boardObject && !fixed.has(target.dataset.boardObject)) d.erased.add(target.dataset.boardObject);
      stage(deleteBoardObjects(d.initial, d.erased));
    } else if (tool === 'pen' || tool === 'highlighter') {
      const p = worldPoint(e), first = d.points[0];
      if (d.points.length < 5000 && (!first || (Math.abs(p.x - first.x) <= 500000 && Math.abs(p.y - first.y) <= 500000))) d.points.push(p);
      const stroke = makeStroke('drawing-preview', tool, d.points);
      stage({ ...d.initial, version: boardVersion(d.initial), objects: [...d.initial.objects, stroke] });
    }
  };
  const drawStart = (e: React.PointerEvent) => {
    if (!doc || slide !== null || tool === 'vote' || tool === 'select' || e.button !== 0 || (e.target as HTMLElement).closest('.board-palette, .board-bottom, .board-context, svg[aria-label="Board minimap"]')) return;
    e.stopPropagation(); e.preventDefault(); view.current?.focus(); view.current?.setPointerCapture(e.pointerId);
    drawing.current = { pointerId: e.pointerId, initial: doc, points: [], erased: new Set() }; setSelected(new Set()); drawMove(e);
  };
  const drawEnd = (e: React.PointerEvent, cancel = false) => {
    const d = drawing.current; if (!d || d.pointerId !== e.pointerId) return;
    drawing.current = null;
    if (cancel) { stage(d.initial); return; }
    if (tool === 'eraser') save(deleteBoardObjects(d.initial, d.erased), d.initial);
    else if ((tool === 'pen' || tool === 'highlighter') && d.points.length) { const item = tool === 'pen' && shapeMode ? recognizedShapeObject(uid(), d.points) ?? makeStroke(uid(), tool, d.points) : makeStroke(uid(), tool, d.points); const next = { ...d.initial, objects: [...d.initial.objects, item] }; save({ ...next, version: boardVersion(next) }, d.initial); }
  };
  // Mask only the view. All edits, history and writes use the original document.
  const masked = useMemo(() => privateMode && doc ? { ...doc, objects: doc.objects.map(o => o.type === 'sticky' ? { ...o, text: 'Hidden' } : o) } : doc, [privateMode, doc]);
  const visible = useMemo(() => masked && visibleBoard(masked), [masked]);
  const editable = doc?.objects.filter(o => !fixed.has(o.id)) ?? [];
  const objects = new Map(visible?.objects.map(o => [o.id, o]));
  const chosen = editable.filter(o => selected.has(o.id));
  const single = chosen.length === 1 && selected.size === 1 ? chosen[0] : null;
  const connector = doc?.connectors.find(c => selected.size === 1 && selected.has(c.id));
  const frames = editable.filter(o => o.type === 'frame');
  const slides = visible ? orderedFrames(visible) : [];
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
  const mediaPaths = picker ? [...paths].filter(p => picker === 'video' ? isBoardVideoPath(p)
    : isBoardImagePath(p) && (picker !== 'sticker' || p.startsWith('.neuron/stickers/'))) : [];
  const exportBoard = async (kind: 'png' | 'pdf') => {
    if (!masked || exporting) return; setExporting(true); setExportError('');
    const name = path.replace(/\.board$/i, '').split(/[\\/]/).pop() || 'board';
    try { if (kind === 'png') { const url = await boardPng(masked, selected); const a = document.createElement('a'); a.href = url; a.download = name + '.png'; a.click(); } else { const pages = await boardPdfPages(masked); const result = await window.electronAPI.exportBoardPdf(name, pages); if (!result.success) throw new Error(result.error || 'PDF export failed.'); } }
    catch (e) { setExportError(e instanceof Error ? e.message : 'Export failed.'); } finally { setExporting(false); }
  };
  return <div className="flex h-full min-h-0 min-w-0 flex-col" data-board-surface onKeyDown={key}>
    {writer.conflict && <ExternalChangeBar path={path} onKeepMine={writer.keepMine} onUseDisk={() => { void writer.takeDisk(); }} />}
    <SaveNotice error={writer.saveError} path={path} onRetry={() => { if (current.current) void writer.write(serializeBoard(current.current)); }} />
    {error && <div role="alert" className="border-b border-[var(--divider)] p-3 text-sm">Read-only board: {error} The original file has not been changed.</div>}
    {exportError && <div role="alert" className="p-2">Export failed: {exportError}</div>}
    {actionError && <div role="alert" className="p-2 text-sm">{actionError} <button onClick={() => setActionError('')}>Dismiss</button></div>}
    {mermaidText !== null && doc && <form className="flex items-center gap-2 border-b border-[var(--divider)] p-2 text-sm" onSubmit={e => { e.preventDefault(); const r = importMermaid(doc, mermaidText, center(), uid); if (r.doc) { save(r.doc); setSelected(r.ids); setMermaidText(null); } if (r.message) setActionError(r.message); }}><textarea autoFocus aria-label="Mermaid input" className="field min-h-20 flex-1" value={mermaidText} onChange={e => setMermaidText(e.target.value)} placeholder="flowchart TD" /><button className={HEADER_BUTTON} type="submit">Import</button><button className={HEADER_BUTTON} type="button" onClick={() => setMermaidText(null)}>Cancel</button></form>}
    {picker && <div className="border-b border-[var(--divider)] p-2 text-sm">
      <label>Workspace {picker} <select aria-label={'Workspace ' + picker} defaultValue="" onChange={e => {
        if (!mediaPaths.includes(e.target.value)) return;
        const item = workspaceObject(e.target.value, center());
        if (item && insert([item])) setPicker(null);
      }}>
        <option value="">Choose {picker}…</option>
        {mediaPaths.map(p => <option key={p}>{p}</option>)}
      </select></label>
      {!mediaPaths.length && <span>{picker === 'sticker' ? ' Add images to .neuron/stickers/ in this workspace.' : ' No workspace ' + picker + 's found.'}</span>}
      <button className={HEADER_BUTTON} onClick={() => setPicker(null)}>Cancel</button>
    </div>}
    {connectFrom && <div role="status" className="px-2 text-xs">Select another object to connect. Escape cancels.</div>}
    {search && visible && <div role="status" className="px-2 text-xs">{visible.objects.filter(o => boardText(o).toLowerCase().includes(search.toLowerCase())).length} matching objects, {visible.connectors.filter(c => c.label.toLowerCase().includes(search.toLowerCase())).length} matching connectors</div>}
    <div role="toolbar" aria-label="Board actions" className="flex flex-wrap items-center gap-1 border-b border-[var(--divider)] px-2 py-1 min-[800px]:justify-end">
      <BoardTimer key={path} />
      {slide === null ? <>
        {doc && <>
          {!readOnly && <BoardLayers doc={doc} onChange={changeLayers} />}
          <BoardTours key={path + '-tours'} doc={doc} save={readOnly ? undefined : save} viewport={view} view={{ pan, zoom }} show={v => { setPan(v.pan); setZoom(v.zoom); }} />
          {!readOnly && visible && <SummarizeBoard key={path + '-summary'} path={path} visible={visible} />}
          {!readOnly && visible && <BoardAiAction key={path + '-diagram'} title="Stickies → diagram"
            description="Select stickies or shapes to turn their visible text into a flowchart beside the selection."
            prepare={() => diagramPrompt(visible, selected, privateMode)} apply={async reply => {
              if (current.current !== doc || !chosen.length) throw new Error('The board changed. Review the selection and try again.');
              const result = importDiagramReply(doc, chosen, reply, uid);
              if (!save(result.doc)) return;
              setSelected(result.ids);
              if (result.message) setActionError(result.message);
            }} />}
          <BulkStickies key={path} add={text => insert(stickiesFromText(text, center(), uid))} />
          <button className={HEADER_BUTTON} data-board-action="Import Mermaid" onClick={() => setMermaidText('')}>Import Mermaid</button>
          <button className={HEADER_BUTTON} aria-pressed={privateMode} onClick={() => { setEditing(null); setPrivateMode(!privateMode); }}>{privateMode ? 'Reveal' : 'Private mode'}</button>
          <button className={HEADER_BUTTON} aria-pressed={tool === 'vote'} title="Click to add a dot. Shift+click to remove one." onClick={() => {
            setEditing(null); setConnectFrom(null); setSelected(new Set()); setTool(tool === 'vote' ? 'select' : 'vote');
          }}>Local voting</button>
          {(tool === 'vote' || doc.objects.some(o => o.votes)) && <button className={HEADER_BUTTON} onClick={() => save(clearVotes(doc))}>Clear votes</button>}
          {single && <Inspector key={single.id} object={single} apply={geometry => {
            const next = inspectObject(doc, single, geometry);
            return next === doc || save(next);
          }} />}
        </>}
        {doc && <BoardComments key={path} threads={doc.commentThreads ?? []} selected={single ? objects.get(single.id)! : null} objects={objects} readOnly={readOnly === true} onChange={update => {
          const active = current.current;
          return !!active && loaded.current === path && !readOnly && save({ ...active, commentThreads: update(active.commentThreads ?? []) });
        }} onShowObject={object => {
          const canvas = view.current;
          if (!canvas) return;
          setPan({ x: canvas.clientWidth / 2 - (object.x + object.width / 2) * zoom, y: canvas.clientHeight / 2 - (object.y + object.height / 2) * zoom });
          if (!fixed.has(object.id)) setSelected(new Set([object.id]));
        }} />}
        <button className={HEADER_BUTTON} disabled={!slides.length} onClick={() => { presentationView.current = { pan, zoom }; setEditing(null); setSelected(new Set()); setSlide(0); view.current?.focus(); }}>Present</button>
        <button className={HEADER_BUTTON} aria-label={`Export ${chosen.length ? 'selection' : 'board'} PNG`} disabled={!doc || exporting} onClick={() => void exportBoard('png')}><span className="hidden min-[800px]:inline">Export {chosen.length ? 'selection' : 'board'}</span>PNG</button>
        <button className={HEADER_BUTTON} aria-label="Export PDF" disabled={!slides.length || exporting} onClick={() => void exportBoard('pdf')}><span className="hidden min-[800px]:inline">Export</span>PDF</button>
        <button className={HEADER_BUTTON} aria-label="Export CSV" disabled={!doc} onClick={() => visible && downloadText(path.replace(/\.board$/i, '').split(/[\\/]/).pop() + '.csv', boardTextCsv(visible))}><span className="hidden min-[800px]:inline">Export</span>CSV</button>
      </> : <>
        <button className={HEADER_BUTTON} disabled={slide === 0} onClick={() => setSlide(slide - 1)}>Previous</button>
        <span role="status" className="min-w-0 truncate px-1 text-xs" title={String(activeFrame?.title ?? '')}>{slide + 1} / {slides.length}: {String(activeFrame?.title ?? '')}</span>
        <button className={HEADER_BUTTON} disabled={slide >= slides.length - 1} onClick={() => setSlide(slide + 1)}>Next</button>
        <button className={HEADER_BUTTON} onClick={exitPresentation}>Exit presentation</button>
      </>}
    </div>
    <div ref={view} tabIndex={0}
      onDragOver={event => {
        if (event.dataTransfer.types.includes(PATH_MIME) || event.dataTransfer.types.includes('Files')) {
          event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={drop}
      onPaste={event => {
        if ((event.target as Element).closest('input, textarea') || slide !== null) return;
        event.preventDefault();
        const files = Array.from(event.clipboardData.files);
        if (files.length) void importImages(files, center());
        else paste();
      }} aria-label="Board canvas" className="relative min-h-0 flex-1 overflow-hidden bg-[var(--canvas)] touch-none" style={{ backgroundImage: 'radial-gradient(var(--divider) 1px, transparent 1px)', backgroundSize: `${16 * zoom}px ${16 * zoom}px`, backgroundPosition: `${pan.x}px ${pan.y}px` }} onPointerDownCapture={drawStart} onPointerDown={e => start(e)} onPointerMove={e => { if (drawing.current) drawMove(e); else move(e); }} onPointerUp={e => { if (drawing.current) drawEnd(e); else end(); }} onPointerCancel={e => { if (drawing.current) drawEnd(e, true); else end(); }}>
      {slide === null && <BoardPalette tool={tool} setTool={value => { setTool(value); setConnectFrom(null); setEditing(null); }} shapeMode={shapeMode} setShapeMode={setShapeMode} disabled={!doc} add={add} media={type => setPicker(type === picker ? null : type)} undo={() => travel(false)} redo={() => travel(true)} fit={fit} zoom={zoom} setZoom={setZoom} search={search} setSearch={setSearch} snap={snap} setSnap={setSnap} paste={paste} canPaste={!!clipboard} template={name => { if (!doc || !view.current) return; const result = instantiateTemplate(doc, name, uid, (view.current.clientWidth / 2 - pan.x) / zoom - 90, (view.current.clientHeight / 2 - pan.y) / zoom - 60); save(result.doc); setSelected(result.ids); }} />}
      {slide === null && doc && (single || connector || chosen.length > 1) && <BoardContextToolbar doc={doc} moveToLayer={id => changeLayers(assignLayer(doc, selected, id))}
        arrange={layout => save(layoutSelection(doc, selected, layout))} single={single} addChild={() => { if (!doc || !single) return; const result = addMindMapChild(doc, single.id, uid); if (result) { save(result.doc); setSelected(new Set([result.id])); } }} layout={() => { if (doc && single) save(layoutMindMap(doc, single.id)); }} orgChart={() => { if (doc && single) save(layoutOrgChart(doc, single.id)); }} connector={connector} chosen={chosen} frames={frames} pan={pan} zoom={zoom} objects={objects} patch={patch} patchConnector={patchConnector} remove={remove} copy={copy} order={order} align={align} addFrame={id => save(setFrameMembers(doc, id, selected, true))} connect={() => setConnectFrom(single?.id ?? null)} removeFrames={() => { let next = doc; for (const f of frames) next = setFrameMembers(next, f.id, selected, false); save(next); }} />}
      {slide === null && doc && single?.type === 'frame' && <div className="absolute right-2 top-12 z-10 flex gap-1" onPointerDown={e => e.stopPropagation()}>{([-1, 1] as const).map(delta => { const index = doc.frameOrder.indexOf(single.id), target = index + delta; return <button key={delta} className={HEADER_BUTTON} disabled={target < 0 || target >= doc.frameOrder.length} onClick={() => { const order = [...doc.frameOrder]; [order[index], order[target]] = [order[target], order[index]]; save({ ...doc, frameOrder: order }); }}>{delta < 0 ? 'Earlier frame' : 'Later frame'}</button>; })}</div>}
      {doc && <div style={{ position: 'absolute', transformOrigin: '0 0', transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, pointerEvents: slide === null ? undefined : 'none', clipPath: activeFrame ? `polygon(${activeFrame.x}px ${activeFrame.y}px, ${activeFrame.x + activeFrame.width}px ${activeFrame.y}px, ${activeFrame.x + activeFrame.width}px ${activeFrame.y + activeFrame.height}px, ${activeFrame.x}px ${activeFrame.y + activeFrame.height}px)` : undefined }}>
        <svg style={{ position: 'absolute', overflow: 'visible', pointerEvents: 'none' }} aria-label="Connectors">
          {visible?.connectors.map(c => {
            const { width, pattern, cap } = connectorStyle(c, doc.version);
            const a = point(objects.get(c.from.objectId)!, c.from.side), b = point(objects.get(c.to.objectId)!, c.to.side);
            const g = connectorGeometry(a, b, c.from.side, c.to.side, doc.version >= 2 ? c.routing : undefined);
            const arrow = (p: number[], v: number[]) => { const angle = Math.atan2(v[1], v[0]); return `${p[0] + 12 * Math.cos(angle + .45)},${p[1] + 12 * Math.sin(angle + .45)} ${p[0]},${p[1]} ${p[0] + 12 * Math.cos(angle - .45)},${p[1] + 12 * Math.sin(angle - .45)}`; };
            return <g key={c.id} stroke={c.color} strokeWidth={width} fill="none"><path d={g.path} stroke={selected.has(c.id) ? 'var(--accent)' : 'transparent'} strokeOpacity=".22" strokeWidth="16" style={{ pointerEvents: 'stroke', cursor: 'pointer' }} onPointerDown={e => { e.stopPropagation(); setSelected(new Set([c.id])); }} /><path d={g.path} stroke={search && c.label.toLowerCase().includes(search.toLowerCase()) ? 'var(--warning)' : c.color} strokeWidth={width} strokeLinecap={cap} strokeDasharray={pattern.join(' ') || undefined} />{c.end === 'arrow' && <polyline points={arrow(b, g.end)} />}{c.start === 'arrow' && <polyline points={arrow(a, g.start)} />}<text x={g.label[0]} y={g.label[1]} stroke="none" fill={c.color} textAnchor="middle">{c.label}</text></g>;
          })}
        </svg>
        {visible?.objects.map(o => <BoardObjectView key={o.id} object={o} locked={fixed.has(o.id)}
          hidden={privateMode && o.type === 'sticky'} voting={tool === 'vote'}
          missing={(o.type === 'file' || o.type === 'video' || o.type === 'chart' || o.type === 'card') && !paths.has(String(o.path))}
          open={() => { if (paths.has(String(o.path))) onSelectNote(String(o.path)); }} selected={selected.has(o.id)} single={selected.size === 1 && tool !== 'vote'} search={search} editing={editing === o.id} failed={failedMedia.has(o.id)} onError={() => setFailedMedia(v => new Set(v).add(o.id))} onStart={e => start(e, o.id)} onResize={(e, handle) => start(e, o.id, handle)} onEdit={() => { setSelected(new Set([o.id])); setEditing(o.id); }} onEditEnd={value => { setEditing(null); patch(o.id, { [o.type === 'frame' ? 'title' : o.type === 'code' ? 'code' : 'text']: value.slice(0, 100000) }); }} onSelect={shift => { if (tool === 'vote') save(vote(doc, o.id, shift)); else if (connectFrom && o.type !== 'frame' && connectFrom !== o.id) { save({ ...doc, connectors: [...doc.connectors, { id: uid(), from: { objectId: connectFrom, side: 'right' }, to: { objectId: o.id, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333' }] }); setConnectFrom(null); } else setSelected(shift ? new Set([...selected, o.id]) : new Set([o.id])); }} onConnect={(e, side) => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); connection.current = { id: o.id, side }; }} onConnectEnd={endConnection} />)}
        {marquee && <div style={{ position: 'absolute', ...marquee, border: '1px solid var(--accent)', background: 'color-mix(in srgb, var(--accent) 14%, transparent)', pointerEvents: 'none' }} />}
      </div>}
      {visible && view.current && <BoardMinimap objects={visible.objects} pan={pan} zoom={zoom} size={{ width: view.current.clientWidth, height: view.current.clientHeight }} navigate={p => setPan({ x: view.current!.clientWidth / 2 - p.x * zoom, y: view.current!.clientHeight / 2 - p.y * zoom })} />}
    </div>
  </div>;
}
registerSurface('board', BoardSurface);
