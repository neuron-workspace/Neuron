import { Code2, Video, Sticker, StickyNote, Type, Shapes, Frame, ImagePlus, Undo2, Redo2, Scan, Minus, Plus, ClipboardPaste, Trash2, Copy, BringToFront, SendToBack, AlignStartVertical, AlignStartHorizontal, Link2, MousePointer2, Pen, Highlighter, Eraser, BarChart3, ContactRound } from 'lucide-react';
import { useState } from 'react';
import { connectorStyle, layouts, resizeHandles, type ResizeHandle, type BoardLayout } from './actions';
import { BoardCardView, BoardChartView, BoardDataInspector, BoardFilePreview } from './BoardDataViews';
import { boardText, type BoardObject, type BoardConnector, type BoardDoc } from './model';
import type { BoardTemplateName } from './structured';
import type { Side } from '../canvas/model';
import type { ReactNode, PointerEvent } from 'react';

const button = 'board-button';
function IconButton({ label, children, onClick, disabled }: { label: string; children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return <button className={button} title={label} aria-label={label} onClick={onClick} disabled={disabled}>{children}</button>;
}
export type InsertTool = 'sticky' | 'text' | 'shape' | 'frame' | 'code' | 'chart' | 'card';
export type BoardTool = 'select' | 'vote' | 'pen' | 'highlighter' | 'eraser';
export function BoardPalette(p: { tool: BoardTool; setTool: (tool: BoardTool) => void; shapeMode: boolean; setShapeMode: (v: boolean) => void; disabled: boolean; add: (type: InsertTool) => void; media: (type: 'image' | 'video' | 'sticker') => void; undo: () => void; redo: () => void; fit: () => void; zoom: number; setZoom: (fn: (z: number) => number) => void; search: string; setSearch: (s: string) => void; snap: boolean; setSnap: (s: boolean) => void; paste: () => void; canPaste: boolean; template: (name: BoardTemplateName) => void }) {
  return <>
    <div className="board-palette" role="toolbar" aria-label="Board tools" onPointerDown={e => e.stopPropagation()}>
      {([['select', 'Select', MousePointer2], ['pen', 'Pen', Pen], ['highlighter', 'Highlighter', Highlighter], ['eraser', 'Object eraser', Eraser]] as const).map(([tool, label, Icon]) => <button key={tool} className={button} title={label} aria-label={label} aria-pressed={p.tool === tool} disabled={p.disabled} onClick={() => p.setTool(tool)}><Icon /></button>)}
      <button className={button} title="Shape" aria-label="Shape" aria-pressed={p.shapeMode} disabled={p.disabled} onClick={() => p.setShapeMode(!p.shapeMode)}><Shapes /></button>
      <span className="board-separator" />
      <IconButton label="Add sticky" disabled={p.disabled} onClick={() => p.add('sticky')}><StickyNote /></IconButton>
      <IconButton label="Add text" disabled={p.disabled} onClick={() => p.add('text')}><Type /></IconButton>
      <IconButton label="Add shape" disabled={p.disabled} onClick={() => p.add('shape')}><Shapes /></IconButton>
      <IconButton label="Add frame" disabled={p.disabled} onClick={() => p.add('frame')}><Frame /></IconButton>
      <IconButton label="Add image" disabled={p.disabled} onClick={() => p.media('image')}><ImagePlus /></IconButton>
      <IconButton label="Stickers" disabled={p.disabled} onClick={() => p.media('sticker')}><Sticker /></IconButton>
      <IconButton label="Add video" disabled={p.disabled} onClick={() => p.media('video')}><Video /></IconButton>
      <IconButton label="Add code" disabled={p.disabled} onClick={() => p.add('code')}><Code2 /></IconButton>
      <IconButton label="Add chart" disabled={p.disabled} onClick={() => p.add('chart')}><BarChart3 /></IconButton>
      <IconButton label="Add card" disabled={p.disabled} onClick={() => p.add('card')}><ContactRound /></IconButton>
      <select aria-label="Insert template" value="" disabled={p.disabled} onChange={e => { if (e.target.value) p.template(e.target.value as BoardTemplateName); }}><option value="">Templates...</option><option value="mind-map">Mind map</option><option value="retrospective">Retrospective</option><option value="timeline">Timeline</option><option value="story-map">Story map</option></select>
      <span className="board-separator" />
      <IconButton label="Undo" onClick={p.undo}><Undo2 /></IconButton><IconButton label="Redo" onClick={p.redo}><Redo2 /></IconButton>
      <IconButton label="Paste" disabled={!p.canPaste} onClick={p.paste}><ClipboardPaste /></IconButton>
    </div>
    <div className="board-bottom" onPointerDown={e => e.stopPropagation()}>
      <label>Search <input aria-label="Search" value={p.search} onChange={e => p.setSearch(e.target.value)} /></label>
      <label><input type="checkbox" checked={p.snap} onChange={e => p.setSnap(e.target.checked)} /> Snap to grid</label>
      <IconButton label="Zoom out" onClick={() => p.setZoom(z => Math.max(.05, z / 1.2))}><Minus /></IconButton><span>{Math.round(p.zoom * 100)}%</span><IconButton label="Zoom in" onClick={() => p.setZoom(z => Math.min(4, z * 1.2))}><Plus /></IconButton><IconButton label="Fit board" onClick={p.fit}><Scan /></IconButton>
    </div>
  </>;
}
export function BoardContextToolbar(p: {
  doc: BoardDoc;
  moveToLayer: (id: string) => void;
  arrange: (layout: BoardLayout) => void; single: BoardObject | null; connector: BoardConnector | undefined; chosen: BoardObject[]; frames: BoardObject[]; pan: {x:number;y:number}; zoom: number; objects: Map<string, BoardObject>; patch: (id:string, fields:Record<string, unknown>) => void; patchConnector: (id:string, fields:Record<string, unknown>) => void; remove: () => void; copy: () => void; order: (front:boolean) => void; align: (axis:'x'|'y') => void; addFrame: (id:string) => void; removeFrames: () => void; connect: () => void; addChild: () => void; layout: () => void; orgChart: () => void }) {
  const o = p.single, c = p.connector;
  const anchor = o ?? p.chosen[0] ?? (c && p.objects.get(c.from.objectId));
  if (!anchor) return null;
  const anchorTop = p.pan.y + anchor.y * p.zoom;
  const above = anchorTop - 62 - 26 * p.zoom;
  const below = anchorTop + (anchor.height + 26) * p.zoom;
  const top = above >= 8 || !o ? Math.max(8, above) : `clamp(8px, ${below}px, 100% - 112px)`;
  const layer = p.chosen[0]?.layerId;
  const mixed = p.chosen.some(o => o.layerId !== layer);
  const style = c && connectorStyle(c, p.doc.version);
  return <div className="board-context" role="toolbar" aria-label={c ? 'Connector properties' : 'Object properties'} style={{ left: '50%', top }} onPointerDown={e => e.stopPropagation()}>
    {p.chosen.length > 0 && !!p.doc.layers?.length &&
      <select aria-label="Move selection to layer" title="Move selection to layer" className="max-w-36"
        value={mixed ? 'mixed' : layer ?? ''}
        onChange={e => p.moveToLayer(e.target.value)}>
        {mixed && <option disabled value="mixed">Mixed layers</option>}
        <option value="">No layer</option>
        {p.doc.layers.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
      </select>}
    {p.chosen.length > 0 && layouts.map(name => (p.chosen.length > 1 || name === 'Tidy') &&
      <button key={name} data-board-layout={name} className="rounded px-2 py-1 hover:bg-[var(--surface-hover)]" onClick={() => p.arrange(name)}>{name}</button>)}
    {o && <>
      {o.type === 'shape' && <label>Shape <select value={String(o.shape)} onChange={e => p.patch(o.id, { shape: e.target.value })}><option>rectangle</option><option>ellipse</option><option>diamond</option><option>terminator</option><option>parallelogram</option><option>triangle</option><option>cylinder</option></select></label>}
      {(o.type === 'sticky' || o.type === 'shape') && <label>Fill <input type="color" value={String(o.fill)} onChange={e => p.patch(o.id, { fill: e.target.value })} /></label>}
      {o.type === 'text' && <><label>Size <input className="board-number" type="number" min="8" max="128" value={Number(o.fontSize)} onChange={e => p.patch(o.id, { fontSize: Math.min(128, Math.max(8, Number(e.target.value))) })} /></label><label>Color <input type="color" value={String(o.color)} onChange={e => p.patch(o.id, { color: e.target.value })} /></label></>}
      {o.type === 'code' && <label>Language <input key={o.id + ':' + String(o.language)} defaultValue={String(o.language)} maxLength={128} onBlur={e => p.patch(o.id, { language: e.target.value })} /></label>}
      {(o.type === 'chart' || o.type === 'card') && <BoardDataInspector object={o} patch={p.patch} />}
    </>}
    {c && style && <>
      <label>Width <select aria-label="Width" value={style.width} onChange={e => p.patchConnector(c.id, { width: Number(e.target.value) })}>
        {[1, 2, 4, 8].map(width => <option key={width}>{width}</option>)}
        {![1, 2, 4, 8].includes(style.width) && <option disabled>{style.width}</option>}
      </select></label>
      <label>Dash <select aria-label="Dash" value={style.dash} onChange={e => p.patchConnector(c.id, { dash: e.target.value, dashed: undefined })}>
        <option>solid</option><option>dashed</option><option>dotted</option>
      </select></label>
      <label>Routing <select value={String(c.routing ?? 'straight')} onChange={e => p.patchConnector(c.id, { routing: e.target.value })}><option>straight</option><option>elbow</option><option>curved</option></select></label><label>Label <input key={c.id} defaultValue={c.label} onBlur={e => p.patchConnector(c.id, { label: e.target.value.slice(0, 100000) })} /></label>{(['from', 'to'] as const).map(end => <label key={end}>{end} side <select value={c[end].side} onChange={e => p.patchConnector(c.id, { [end]: { ...c[end], side: e.target.value } })}>{sides.map(side => <option key={side}>{side}</option>)}</select></label>)}{(['start', 'end'] as const).map(end => <label key={end}>{end} <select value={c[end]} onChange={e => p.patchConnector(c.id, { [end]: e.target.value })}><option>none</option><option>arrow</option></select></label>)}</>}
    {p.chosen.some(item => item.type !== 'frame') && p.frames.length > 0 && <><select aria-label="Frame membership" value="" onChange={e => { if (e.target.value) p.addFrame(e.target.value); }}><option value="">Add to frame…</option>{p.frames.map(f => <option key={f.id} value={f.id}>{String(f.title)}</option>)}</select><button onClick={p.removeFrames}>Remove from frames</button></>}
    {p.chosen.length > 1 && <><IconButton label="Align left" onClick={() => p.align('x')}><AlignStartVertical /></IconButton><IconButton label="Align top" onClick={() => p.align('y')}><AlignStartHorizontal /></IconButton></>}
    {o && o.type !== 'frame' && <><button onClick={p.addChild}>Add mind-map child</button><button onClick={p.layout}>Layout mind map</button><button data-board-layout="Org chart" onClick={p.orgChart}>Org chart</button></>}
    {o && o.type !== 'frame' && <IconButton label="Connect" onClick={p.connect}><Link2 /></IconButton>}
    {p.chosen.length > 0 && <><IconButton label="Send to back" onClick={() => p.order(false)}><SendToBack /></IconButton><IconButton label="Bring to front" onClick={() => p.order(true)}><BringToFront /></IconButton><IconButton label="Copy" onClick={p.copy}><Copy /></IconButton></>}
    <IconButton label="Delete" onClick={p.remove}><Trash2 /></IconButton>
  </div>;
}
const sides: Side[] = ['top', 'right', 'bottom', 'left'];
const svgShapes = new Set(['diamond', 'triangle', 'parallelogram', 'cylinder']);
function ShapeSvg({ o }: { o: BoardObject }) {
  const props = { fill: String(o.fill), stroke: String(o.stroke), vectorEffect: 'non-scaling-stroke' as const };
  return <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" style={{ position:'absolute', inset:0, width:'100%', height:'100%', pointerEvents:'none' }}>
    {o.shape === 'diamond' && <polygon points="50,1 99,50 50,99 1,50" {...props} />}
    {o.shape === 'triangle' && <polygon points="50,2 98,98 2,98" {...props} />}
    {o.shape === 'parallelogram' && <polygon points="18,2 98,2 82,98 2,98" {...props} />}
    {o.shape === 'cylinder' && <><path d="M2,16 A48,14 0 0,1 98,16 L98,84 A48,14 0 0,1 2,84 Z" {...props} /><ellipse cx="50" cy="16" rx="48" ry="14" {...props} /></>}
  </svg>;
}
export function BoardObjectView(p: { locked: boolean; object: BoardObject; missing: boolean; hidden: boolean; voting: boolean; open: () => void; selected: boolean; single: boolean; search: string; editing: boolean; failed: boolean; onError: () => void; onStart: (e:PointerEvent) => void; onResize: (e:PointerEvent, handle: ResizeHandle) => void; onEdit: () => void; onEditEnd: (value:string) => void; onSelect: (shift:boolean) => void; onConnect: (e:PointerEvent, side:Side) => void; onConnectEnd: (e:PointerEvent) => void }) {
  const o = p.object;
  const text = boardText(o);
  const [copyError, setCopyError] = useState(false);
  const strokePoints = o.type === 'stroke' ? (o.points as {x:number;y:number}[]).map(p => `${p.x * o.width},${p.y * o.height}`).join(' ') : '';
  const hitPoints = o.type === 'stroke' && (o.points as unknown[]).length === 1 ? `${strokePoints} ${strokePoints}` : strokePoints;
  const label = o.type === 'chart' || o.type === 'card' || o.type === 'file' ? String(o.path ?? (text || o.id)) : (text || o.id);
  return <div data-board-object={o.id} role="button" aria-disabled={p.locked} tabIndex={p.locked ? -1 : 0} aria-label={`${o.type}: ${label}`} aria-pressed={p.selected} onKeyDown={e => { if (p.locked || e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); if ((o.type === 'file' || o.type === 'card' || o.type === 'chart') && e.key === 'Enter' && !p.voting) p.open(); else p.onSelect(e.shiftKey); } }} onPointerDown={e => { if (p.locked) e.stopPropagation(); else if (!p.editing) p.onStart(e); }} onDoubleClick={e => { e.stopPropagation(); if (p.locked || p.voting || p.hidden) return;
      if ((o.type === 'file' || o.type === 'card' || o.type === 'chart')) p.open();
      else if (o.type !== 'image' && o.type !== 'video' && o.type !== 'stroke') p.onEdit(); }} className="board-object" style={{ cursor: p.locked ? 'default' : undefined, left:o.x, top:o.y, width:o.width, height:o.height, padding: Math.min(8, o.width / 2, o.height / 2), background: ['code', 'file', 'video', 'chart', 'card'].includes(o.type) ? 'var(--surface)' : o.type === 'sticky' || (o.type === 'shape' && !svgShapes.has(String(o.shape))) ? String(o.fill) : 'transparent', color: o.type === 'text' ? String(o.color) : 'var(--ink)', fontSize:o.type === 'text' ? Number(o.fontSize) : 16, border:o.type === 'frame' ? '1px solid var(--ink-muted)' : o.type === 'shape' && !svgShapes.has(String(o.shape)) ? `1px solid ${o.stroke}` : undefined, outline:p.selected ? '2px solid var(--accent)' : p.search && text.toLowerCase().includes(p.search.toLowerCase()) ? '3px solid var(--warning)' : undefined, borderRadius:o.type === 'shape' && o.shape === 'ellipse' ? '50%' : o.type === 'shape' && o.shape === 'terminator' ? 9999 : 10, alignItems:o.type === 'frame' ? 'start' : 'center', justifyContent:o.type === 'frame' ? 'start' : 'center' }}>
    {o.type === 'shape' && svgShapes.has(String(o.shape)) && <ShapeSvg o={o} />}
    {o.type === 'stroke' ? <svg aria-hidden="true" viewBox={`0 0 ${o.width} ${o.height}`} preserveAspectRatio="none" style={{position:'absolute', inset:0, width:'100%', height:'100%', overflow:'visible', pointerEvents:'none'}}><polyline points={hitPoints} fill="none" stroke="transparent" strokeWidth={Math.max(12, Number(o.strokeWidth))} strokeLinecap="round" strokeLinejoin="round" style={{pointerEvents:'stroke'}} /><polyline points={hitPoints} fill="none" stroke={String(o.color)} strokeWidth={Number(o.strokeWidth)} strokeLinecap="round" strokeLinejoin="round" opacity={o.tool === 'highlighter' ? .35 : 1} /></svg> :
      o.type === 'chart' ? <BoardChartView object={o} /> :
      o.type === 'card' ? <BoardCardView object={o} /> :
      o.type === 'file' ? <BoardFilePreview object={o} missing={p.missing} /> :
      o.type === 'video' ? <div className="flex h-full w-full flex-col gap-1">
        <span className="truncate text-xs">{text}</span>
        {p.failed || p.missing ? <span>Video unavailable</span> :
          <video className="min-h-0 w-full flex-1" controls preload="metadata" src={window.electronAPI.fileUrl(text)}
            style={{ pointerEvents: p.voting ? 'none' : undefined }} onPointerDown={e => e.stopPropagation()} onError={p.onError} />}
      </div> :
      o.type === 'code' && !p.editing ? <div className="flex h-full w-full flex-col gap-1 font-mono text-sm">
        <div className="flex justify-between gap-2 text-xs">
          <span className="truncate">{String(o.language)}</span>
          <button className="shrink-0" disabled={p.voting} aria-label="Copy code" onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
            onClick={async () => { try { await navigator.clipboard.writeText(text); setCopyError(false); } catch { setCopyError(true); } }}>
            {copyError ? 'Copy failed' : 'Copy'}
          </button>
        </div>
        <pre className="min-h-0 flex-1 overflow-auto">{text}</pre>
      </div> :
      p.editing ? <textarea autoFocus maxLength={100000} style={{ fontFamily: o.type === 'code' ? 'monospace' : undefined }} aria-label={o.type === 'code' ? 'Code' : o.type === 'frame' ? 'Title' : 'Text'} defaultValue={text} onPointerDown={e => e.stopPropagation()} onBlur={e => p.onEditEnd(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.blur(); }} /> : <span style={{ position:'relative', ...(o.type === 'image' ? {width:'100%',height:'100%'} : {}) }}>{o.type === 'image' ? p.failed ? <span>Image unavailable: {String(o.path)}</span> : <img src={window.electronAPI.fileUrl(String(o.path))} alt={String(o.alt)} draggable={false} onError={p.onError} style={{width:'100%',height:'100%',objectFit:'contain'}} /> : text}</span>}
    {!!o.votes && <span className="pointer-events-none absolute -right-2 -top-3 rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-semibold text-white" aria-label={o.votes + ' local votes'}>● {o.votes}</span>}
    {p.single && p.selected && !p.editing && <>{resizeHandles.map(handle => {
      const left = handle.includes('left') ? '0%' : handle.includes('right') ? '100%' : '50%';
      const top = handle.includes('top') ? '0%' : handle.includes('bottom') ? '100%' : '50%';
      const cursor = top === '50%' ? 'ew' : left === '50%' ? 'ns' : left === top ? 'nwse' : 'nesw';
      return <span key={handle} className="board-resize" role="button" aria-label={'Resize ' + handle}
        style={{ left, top, bottom: 'auto', right: 'auto', transform: 'translate(-50%, -50%)', cursor: cursor + '-resize' }}
        onPointerDown={e => p.onResize(e, handle)} />;
    })}
    {o.type !== 'frame' && sides.map(side => <span key={side} className={`board-handle board-handle-${side}`} style={{ [side]: -22 }} role="button" aria-label={`Connect from ${side}`} title={`Drag to connect from ${side}`} onPointerDown={e => p.onConnect(e, side)} onPointerUp={p.onConnectEnd} onPointerCancel={p.onConnectEnd} />)}</>}
  </div>;
}
