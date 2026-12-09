import { StickyNote, Type, Shapes, Frame, ImagePlus, Undo2, Redo2, Scan, Minus, Plus, ClipboardPaste, Trash2, Copy, BringToFront, SendToBack, AlignStartVertical, AlignStartHorizontal, Link2, MousePointer2, Pen, Highlighter, Eraser } from 'lucide-react';
import type { BoardObject, BoardConnector } from './model';
import type { Side } from '../canvas/model';
import type { ReactNode, PointerEvent } from 'react';

const button = 'board-button';
function IconButton({ label, children, onClick, disabled }: { label: string; children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return <button className={button} title={label} aria-label={label} onClick={onClick} disabled={disabled}>{children}</button>;
}
export type BoardTool = 'select' | 'pen' | 'highlighter' | 'eraser';
export function BoardPalette(p: { tool: BoardTool; setTool: (tool: BoardTool) => void; disabled: boolean; add: (type: BoardObject['type']) => void; image: () => void; undo: () => void; redo: () => void; fit: () => void; zoom: number; setZoom: (fn: (z: number) => number) => void; search: string; setSearch: (s: string) => void; snap: boolean; setSnap: (s: boolean) => void; paste: () => void; canPaste: boolean; template: (name: 'mind-map' | 'retrospective') => void }) {
  return <>
    <div className="board-palette" role="toolbar" aria-label="Board tools" onPointerDown={e => e.stopPropagation()}>
      {([['select', 'Select', MousePointer2], ['pen', 'Pen', Pen], ['highlighter', 'Highlighter', Highlighter], ['eraser', 'Object eraser', Eraser]] as const).map(([tool, label, Icon]) => <button key={tool} className={button} title={label} aria-label={label} aria-pressed={p.tool === tool} disabled={p.disabled} onClick={() => p.setTool(tool)}><Icon /></button>)}
      <span className="board-separator" />
      <IconButton label="Add sticky" disabled={p.disabled} onClick={() => p.add('sticky')}><StickyNote /></IconButton>
      <IconButton label="Add text" disabled={p.disabled} onClick={() => p.add('text')}><Type /></IconButton>
      <IconButton label="Add shape" disabled={p.disabled} onClick={() => p.add('shape')}><Shapes /></IconButton>
      <IconButton label="Add frame" disabled={p.disabled} onClick={() => p.add('frame')}><Frame /></IconButton>
      <IconButton label="Add image" disabled={p.disabled} onClick={p.image}><ImagePlus /></IconButton>
      <select aria-label="Insert template" value="" disabled={p.disabled} onChange={e => { if (e.target.value) p.template(e.target.value as 'mind-map' | 'retrospective'); }}><option value="">Templates...</option><option value="mind-map">Mind map</option><option value="retrospective">Retrospective</option></select>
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
export function BoardContextToolbar(p: { single: BoardObject | null; connector: BoardConnector | undefined; chosen: BoardObject[]; frames: BoardObject[]; pan: {x:number;y:number}; zoom: number; objects: Map<string, BoardObject>; patch: (id:string, fields:Record<string, unknown>) => void; patchConnector: (id:string, fields:Record<string, unknown>) => void; remove: () => void; copy: () => void; order: (front:boolean) => void; align: (axis:'x'|'y') => void; addFrame: (id:string) => void; removeFrames: () => void; connect: () => void; addChild: () => void; layout: () => void }) {
  const o = p.single, c = p.connector;
  const anchor = o ?? p.chosen[0] ?? (c && p.objects.get(c.from.objectId));
  if (!anchor) return null;
  const left = Math.max(70, p.pan.x + (anchor.x + anchor.width / 2) * p.zoom), top = Math.max(8, p.pan.y + anchor.y * p.zoom - 52);
  return <div className="board-context" role="toolbar" aria-label={c ? 'Connector properties' : 'Object properties'} style={{ left, top }} onPointerDown={e => e.stopPropagation()}>
    {o && <>
      {o.type === 'shape' && <label>Shape <select value={String(o.shape)} onChange={e => p.patch(o.id, { shape: e.target.value })}><option>rectangle</option><option>ellipse</option><option>diamond</option></select></label>}
      {(o.type === 'sticky' || o.type === 'shape') && <label>Fill <input type="color" value={String(o.fill)} onChange={e => p.patch(o.id, { fill: e.target.value })} /></label>}
      {o.type === 'text' && <><label>Size <input className="board-number" type="number" min="8" max="128" value={Number(o.fontSize)} onChange={e => p.patch(o.id, { fontSize: Math.min(128, Math.max(8, Number(e.target.value))) })} /></label><label>Color <input type="color" value={String(o.color)} onChange={e => p.patch(o.id, { color: e.target.value })} /></label></>}
      <label>W <input aria-label="Width" className="board-number" type="number" min="20" max="1000000" value={o.width} onChange={e => p.patch(o.id, { width: Math.min(1000000, Math.max(20, Number(e.target.value))) })} /></label>
      <label>H <input aria-label="Height" className="board-number" type="number" min="20" max="1000000" value={o.height} onChange={e => p.patch(o.id, { height: Math.min(1000000, Math.max(20, Number(e.target.value))) })} /></label>
    </>}
    {c && <><label>Routing <select value={String(c.routing ?? 'straight')} onChange={e => p.patchConnector(c.id, { routing: e.target.value })}><option>straight</option><option>elbow</option><option>curved</option></select></label><label><input type="checkbox" checked={c.dashed === true} onChange={e => p.patchConnector(c.id, { dashed: e.target.checked })} /> Dashed</label><label>Label <input key={c.id} defaultValue={c.label} onBlur={e => p.patchConnector(c.id, { label: e.target.value.slice(0, 100000) })} /></label>{(['from', 'to'] as const).map(end => <label key={end}>{end} side <select value={c[end].side} onChange={e => p.patchConnector(c.id, { [end]: { ...c[end], side: e.target.value } })}>{sides.map(side => <option key={side}>{side}</option>)}</select></label>)}{(['start', 'end'] as const).map(end => <label key={end}>{end} <select value={c[end]} onChange={e => p.patchConnector(c.id, { [end]: e.target.value })}><option>none</option><option>arrow</option></select></label>)}</>}
    {p.chosen.some(item => item.type !== 'frame') && p.frames.length > 0 && <><select aria-label="Frame membership" value="" onChange={e => { if (e.target.value) p.addFrame(e.target.value); }}><option value="">Add to frame…</option>{p.frames.map(f => <option key={f.id} value={f.id}>{String(f.title)}</option>)}</select><button onClick={p.removeFrames}>Remove from frames</button></>}
    {p.chosen.length > 1 && <><IconButton label="Align left" onClick={() => p.align('x')}><AlignStartVertical /></IconButton><IconButton label="Align top" onClick={() => p.align('y')}><AlignStartHorizontal /></IconButton></>}
    {o && o.type !== 'frame' && <><button onClick={p.addChild}>Add mind-map child</button><button onClick={p.layout}>Layout mind map</button></>}
    {o && o.type !== 'frame' && <IconButton label="Connect" onClick={p.connect}><Link2 /></IconButton>}
    {p.chosen.length > 0 && <><IconButton label="Send to back" onClick={() => p.order(false)}><SendToBack /></IconButton><IconButton label="Bring to front" onClick={() => p.order(true)}><BringToFront /></IconButton><IconButton label="Copy" onClick={p.copy}><Copy /></IconButton></>}
    <IconButton label="Delete" onClick={p.remove}><Trash2 /></IconButton>
  </div>;
}
const sides: Side[] = ['top', 'right', 'bottom', 'left'];
export function BoardObjectView(p: { object: BoardObject; selected: boolean; single: boolean; search: string; editing: boolean; failed: boolean; onError: () => void; onStart: (e:PointerEvent) => void; onResize: (e:PointerEvent) => void; onEdit: () => void; onEditEnd: (value:string) => void; onSelect: (shift:boolean) => void; onConnect: (e:PointerEvent, side:Side) => void; onConnectEnd: (e:PointerEvent) => void }) {
  const o = p.object;
  const strokePoints = o.type === 'stroke' ? (o.points as {x:number;y:number}[]).map(p => `${p.x * o.width},${p.y * o.height}`).join(' ') : '';
  const hitPoints = o.type === 'stroke' && (o.points as unknown[]).length === 1 ? `${strokePoints} ${strokePoints}` : strokePoints;
  return <div data-board-object={o.id} role="button" tabIndex={0} aria-label={`${o.type}: ${String(o.text ?? o.title ?? o.alt ?? o.id)}`} aria-pressed={p.selected} onKeyDown={e => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); p.onSelect(e.shiftKey); } }} onPointerDown={e => { if (!p.editing) p.onStart(e); }} onDoubleClick={e => { e.stopPropagation(); if (o.type !== 'image' && o.type !== 'stroke') p.onEdit(); }} className="board-object" style={{ left:o.x, top:o.y, width:o.width, height:o.height, background: o.type === 'sticky' || (o.type === 'shape' && o.shape !== 'diamond') ? String(o.fill) : 'transparent', color: o.type === 'text' ? String(o.color) : o.type === 'sticky' || o.type === 'shape' ? 'var(--ink)' : 'var(--ink)', fontSize:o.type === 'text' ? Number(o.fontSize) : 16, border:o.type === 'frame' ? '1px solid var(--ink-muted)' : o.type === 'shape' && o.shape !== 'diamond' ? `1px solid ${o.stroke}` : undefined, outline:p.selected ? '2px solid var(--accent)' : p.search && String(o.text ?? o.title ?? o.alt ?? '').toLowerCase().includes(p.search.toLowerCase()) ? '3px solid var(--warning)' : undefined, borderRadius:o.type === 'shape' && o.shape === 'ellipse' ? '50%' : 10, alignItems:o.type === 'frame' ? 'start' : 'center', justifyContent:o.type === 'frame' ? 'start' : 'center' }}>
    {o.type === 'shape' && o.shape === 'diamond' && <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" style={{ position:'absolute', inset:0, width:'100%', height:'100%', pointerEvents:'none' }}><polygon points="50,1 99,50 50,99 1,50" fill={String(o.fill)} stroke={String(o.stroke)} vectorEffect="non-scaling-stroke" /></svg>}
    {o.type === 'stroke' ? <svg aria-hidden="true" viewBox={`0 0 ${o.width} ${o.height}`} preserveAspectRatio="none" style={{position:'absolute', inset:0, width:'100%', height:'100%', overflow:'visible', pointerEvents:'none'}}><polyline points={hitPoints} fill="none" stroke="transparent" strokeWidth={Math.max(12, Number(o.strokeWidth))} strokeLinecap="round" strokeLinejoin="round" style={{pointerEvents:'stroke'}} /><polyline points={hitPoints} fill="none" stroke={String(o.color)} strokeWidth={Number(o.strokeWidth)} strokeLinecap="round" strokeLinejoin="round" opacity={o.tool === 'highlighter' ? .35 : 1} /></svg> : p.editing ? <textarea autoFocus aria-label={o.type === 'frame' ? 'Title' : 'Text'} defaultValue={String(o.type === 'frame' ? o.title : o.text)} onPointerDown={e => e.stopPropagation()} onBlur={e => p.onEditEnd(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.blur(); }} /> : <span style={{ position:'relative', ...(o.type === 'image' ? {width:'100%',height:'100%'} : {}) }}>{o.type === 'image' ? p.failed ? <span>Image unavailable: {String(o.path)}</span> : <img src={window.electronAPI.fileUrl(String(o.path))} alt={String(o.alt)} draggable={false} onError={p.onError} style={{width:'100%',height:'100%',objectFit:'contain'}} /> : o.type === 'frame' ? String(o.title) : String(o.text)}</span>}
    {p.single && p.selected && !p.editing && <><span className="board-resize" onPointerDown={p.onResize} />{o.type !== 'frame' && sides.map(side => <span key={side} className={`board-handle board-handle-${side}`} role="button" aria-label={`Connect from ${side}`} title={`Drag to connect from ${side}`} onPointerDown={e => p.onConnect(e, side)} onPointerUp={p.onConnectEnd} onPointerCancel={p.onConnectEnd} />)}</>}
  </div>;
}
