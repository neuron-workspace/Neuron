import type { BoardObject } from './model';

export type DrawingPoint = { x: number; y: number };
export function makeStroke(id: string, tool: 'pen' | 'highlighter', points: DrawingPoint[]): BoardObject {
  const x = Math.min(...points.map(p => p.x)), y = Math.min(...points.map(p => p.y));
  const width = Math.max(1, Math.max(...points.map(p => p.x)) - x), height = Math.max(1, Math.max(...points.map(p => p.y)) - y);
  return { id, type: 'stroke', x, y, width, height, tool, color: tool === 'pen' ? '#222222' : '#ffdf00', strokeWidth: tool === 'pen' ? 3 : 16, points: points.map(p => ({ x: (p.x - x) / width, y: (p.y - y) / height })) };
}

export function BoardMinimap({ objects, pan, zoom, size, navigate }: { objects: BoardObject[]; pan: DrawingPoint; zoom: number; size: { width: number; height: number }; navigate: (point: DrawingPoint) => void }) {
  const viewport = { x: -pan.x / zoom, y: -pan.y / zoom, width: size.width / zoom, height: size.height / zoom };
  const left = Math.min(viewport.x, ...objects.map(o => o.x)), top = Math.min(viewport.y, ...objects.map(o => o.y));
  const right = Math.max(viewport.x + viewport.width, ...objects.map(o => o.x + o.width)), bottom = Math.max(viewport.y + viewport.height, ...objects.map(o => o.y + o.height));
  const width = Math.max(1, right - left), height = Math.max(1, bottom - top);
  return <svg role="img" aria-label="Board minimap" viewBox={`${left} ${top} ${width} ${height}`} preserveAspectRatio="none" style={{ position:'absolute', right:12, bottom:55, width:160, height:100, background:'var(--canvas)', border:'1px solid var(--divider)', cursor:'crosshair' }} onPointerDown={e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); navigate({ x: left + (e.clientX-r.left)/r.width*width, y: top + (e.clientY-r.top)/r.height*height }); }}>
    {objects.map(o => <rect key={o.id} x={o.x} y={o.y} width={o.width} height={o.height} fill="var(--ink-muted)" opacity="0.4" />)}
    <rect x={viewport.x} y={viewport.y} width={viewport.width} height={viewport.height} fill="none" stroke="var(--accent)" strokeWidth={Math.max(width/160, height/100)*2} />
  </svg>;
}
