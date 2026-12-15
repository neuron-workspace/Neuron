import type { BoardDoc, BoardObject } from './model';
import { boardText, copyBoardSelection, isBoardImagePath } from './model';
import { connectorStyle, visibleBoard } from './actions';
import { orderedFrames } from './export';
import { connectorGeometry } from './structured';
import type { DrawingPoint } from './board-drawing';

type Rect = { x: number; y: number; width: number; height: number };
const strokePadding = (object: BoardObject) => object.type === 'stroke' ? Number(object.strokeWidth) / 2 : 0;
export function exportBounds(objects: BoardObject[]): Rect | null {
  if (!objects.length) return null;
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const o of objects) {
    const pad = strokePadding(o);
    x = Math.min(x, o.x - pad); y = Math.min(y, o.y - pad);
    right = Math.max(right, o.x + o.width + pad); bottom = Math.max(bottom, o.y + o.height + pad);
  }
  return { x, y, width: right - x, height: bottom - y };
}
export function exportSize(bounds: Rect) {
  const scale = Math.min(1, 4096 / bounds.width, 4096 / bounds.height, Math.sqrt(16_000_000 / (bounds.width * bounds.height)));
  return { width: Math.max(1, Math.floor(bounds.width * scale)), height: Math.max(1, Math.floor(bounds.height * scale)), scale };
}
function anchor(o: BoardObject, side: string): [number, number] {
  return side === 'top' ? [o.x + o.width / 2, o.y] : side === 'bottom' ? [o.x + o.width / 2, o.y + o.height] : side === 'left' ? [o.x, o.y + o.height / 2] : [o.x + o.width, o.y + o.height / 2];
}
export async function loadBoardImage(path: unknown): Promise<HTMLImageElement | null> {
  if (!isBoardImagePath(path)) return null;
  const url = await window.electronAPI.boardImageData(path).catch(() => null);
  if (!url) return null;
  return new Promise(resolve => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => resolve(null); img.src = url; });
}
function drawText(ctx: CanvasRenderingContext2D, value: string, o: Rect, fontSize: number) {
  ctx.save(); ctx.beginPath(); ctx.rect(o.x, o.y, o.width, o.height); ctx.clip(); ctx.font = fontSize + 'px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const lines: string[] = [];
  for (const paragraph of value.split('\n')) { let line = ''; for (const word of paragraph.split(/\s+/)) { const next = line ? line + ' ' + word : word; if (line && ctx.measureText(next).width > o.width - 12) { lines.push(line); line = word; } else line = next; } lines.push(line); }
  const step = fontSize * 1.2, start = o.y + (o.height - lines.length * step) / 2 + step / 2;
  lines.forEach((line, i) => ctx.fillText(line, o.x + o.width / 2, start + i * step, Math.max(1, o.width - 12))); ctx.restore();
}
function drawStroke(ctx: CanvasRenderingContext2D, object: BoardObject) {
  const points = object.points as DrawingPoint[];
  const px = (point: DrawingPoint) => object.x + point.x * object.width;
  const py = (point: DrawingPoint) => object.y + point.y * object.height;
  ctx.save();
  ctx.globalAlpha = object.tool === 'highlighter' ? .35 : 1;
  ctx.strokeStyle = ctx.fillStyle = String(object.color);
  ctx.lineWidth = Number(object.strokeWidth);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  if (points.length === 1) {
    ctx.arc(px(points[0]), py(points[0]), ctx.lineWidth / 2, 0, 2 * Math.PI);
    ctx.fill();
  } else {
    ctx.moveTo(px(points[0]), py(points[0]));
    for (const point of points.slice(1)) ctx.lineTo(px(point), py(point));
    ctx.stroke();
  }
  ctx.restore();
}
export async function renderBoard(doc: BoardDoc, bounds: Rect): Promise<string> {
  const size = exportSize(bounds), canvas = document.createElement('canvas'); canvas.width = size.width; canvas.height = size.height;
  const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('Canvas is unavailable.');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size.width, size.height); ctx.scale(size.scale, size.scale); ctx.translate(-bounds.x, -bounds.y);
  const objects = new Map(doc.objects.map(o => [o.id, o]));
  for (const c of doc.connectors) {
    const from = objects.get(c.from.objectId), to = objects.get(c.to.objectId); if (!from || !to) continue;
    const a = anchor(from, c.from.side), b = anchor(to, c.to.side);
    const geometry = connectorGeometry(a, b, c.from.side, c.to.side, doc.version >= 2 ? c.routing : undefined);
    const { width, pattern, cap } = connectorStyle(c, doc.version);
    ctx.save();
    ctx.strokeStyle = c.color; ctx.fillStyle = c.color; ctx.lineWidth = width;
    ctx.lineCap = cap;
    ctx.setLineDash(pattern);
    ctx.stroke(new Path2D(geometry.path));
    ctx.setLineDash([]);
    for (const [p, vector, arrow] of [[a, geometry.start, c.start], [b, geometry.end, c.end]] as const) {
      if (arrow !== 'arrow') continue;
      const angle = Math.atan2(vector[1], vector[0]);
      ctx.beginPath(); ctx.moveTo(p[0] + 12 * Math.cos(angle + .45), p[1] + 12 * Math.sin(angle + .45));
      ctx.lineTo(...p); ctx.lineTo(p[0] + 12 * Math.cos(angle - .45), p[1] + 12 * Math.sin(angle - .45)); ctx.stroke();
    }
    drawText(ctx, c.label, { x: geometry.label[0] - 100, y: geometry.label[1] - 10, width: 200, height: 20 }, 14);
    ctx.restore();
  }
  for (const o of doc.objects) {
    const pad = strokePadding(o);
    if (o.x - pad >= bounds.x + bounds.width || o.y - pad >= bounds.y + bounds.height || o.x + o.width + pad <= bounds.x || o.y + o.height + pad <= bounds.y) continue;
    if (o.type === 'stroke') { drawStroke(ctx, o); continue; }
    ctx.save(); ctx.beginPath(); ctx.rect(o.x, o.y, o.width, o.height); ctx.clip();
    if (o.type === 'sticky' || o.type === 'shape') { ctx.fillStyle = String(o.fill); ctx.strokeStyle = String(o.stroke ?? o.fill); ctx.beginPath(); if (o.shape === 'ellipse') ctx.ellipse(o.x + o.width/2, o.y + o.height/2, o.width/2, o.height/2, 0, 0, Math.PI*2); else if (o.shape === 'diamond') { ctx.moveTo(o.x+o.width/2,o.y); ctx.lineTo(o.x+o.width,o.y+o.height/2); ctx.lineTo(o.x+o.width/2,o.y+o.height); ctx.lineTo(o.x,o.y+o.height/2); ctx.closePath(); } else ctx.rect(o.x,o.y,o.width,o.height); ctx.fill(); if (o.type === 'shape') ctx.stroke(); }
    if (o.type === 'frame') { ctx.strokeStyle = '#777777'; ctx.strokeRect(o.x, o.y, o.width, o.height); }
    if (o.type === 'image') { const img = await loadBoardImage(o.path); if (img && img.naturalWidth && img.naturalHeight) { const scale = Math.min(o.width/img.naturalWidth, o.height/img.naturalHeight), w = img.naturalWidth*scale, h = img.naturalHeight*scale; ctx.drawImage(img, o.x+(o.width-w)/2, o.y+(o.height-h)/2, w, h); } else { ctx.fillStyle = '#eeeeee'; ctx.fillRect(o.x,o.y,o.width,o.height); ctx.fillStyle = '#333333'; drawText(ctx, 'Image unavailable: ' + String(o.path), o, 16); } }
    else { ctx.fillStyle = o.type === 'text' ? String(o.color) : '#222222'; drawText(ctx, boardText(o), o.type === 'frame' ? { ...o, height: Math.min(30,o.height) } : o, o.type === 'text' ? Number(o.fontSize) : 16); }
    ctx.restore();
  }
  return canvas.toDataURL('image/png');
}
export async function boardPng(doc: BoardDoc, selected: ReadonlySet<string>): Promise<string> {
  doc = visibleBoard(doc);
  const fragment = doc.objects.some(o => selected.has(o.id)) ? copyBoardSelection(doc, selected) : doc, bounds = exportBounds(fragment.objects); if (!bounds) throw new Error('Select objects or add objects to export.'); return renderBoard(fragment, bounds);
}
export async function boardPdfPages(doc: BoardDoc): Promise<string[]> {
  doc = visibleBoard(doc);
  const frames = orderedFrames(doc); if (!frames.length) throw new Error('Add a frame to export a PDF.'); if (frames.length > 100) throw new Error('PDF export supports at most 100 frames.');
  const pages: string[] = []; let size = 0; for (const frame of frames) { const page = await renderBoard(doc, frame); size += page.length; if (size > 40_000_000) throw new Error('PDF export is too large.'); pages.push(page); } return pages;
}
