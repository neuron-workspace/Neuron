import { moveBoardObjects, type BoardDoc, type BoardObject } from './model';

export const layouts = ['Grid', 'Stack vertical', 'Stack horizontal', 'Tidy'] as const;
export type BoardLayout = typeof layouts[number];
type Point = Pick<BoardObject, 'x' | 'y'>;
type Geometry = Pick<BoardObject, 'x' | 'y' | 'width' | 'height'>;
const gap = 16;

export function inspectObject(doc: BoardDoc, object: BoardObject, geometry: Geometry): BoardDoc {
  const { x, y, width, height } = geometry;
  if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) return doc;
  if (object.x === x && object.y === y && object.width === width && object.height === height) return doc;
  const moved = moveBoardObjects(doc, new Set([object.id]), x - object.x, y - object.y);
  return { ...doc, objects: moved.objects.map(o => o.id === object.id ? { ...o, x, y, width, height } : o) };
}

/** A selected frame occupies one slot, even when its children are selected too. */
export function layoutSelection(doc: BoardDoc, ids: ReadonlySet<string>, layout: BoardLayout): BoardDoc {
  const selected = doc.objects.filter(o => ids.has(o.id));
  const members = new Set(selected.flatMap(o => o.type === 'frame' ? o.childIds as string[] : []));
  const roots = selected.filter(o => !members.has(o.id));
  if (!roots.length) return doc;
  const left = Math.min(...roots.map(o => o.x)), top = Math.min(...roots.map(o => o.y));
  const columns = Math.ceil(Math.sqrt(roots.length));
  const cellWidth = Math.max(...roots.map(o => o.width)) + gap;
  const cellHeight = Math.max(...roots.map(o => o.height)) + gap;
  const positions = new Map<string, Point>();
  const byId = new Map(doc.objects.map(o => [o.id, o]));
  const placed: Geometry[] = [];
  if (layout === 'Tidy') roots.sort((a, b) => a.y - b.y || a.x - b.x);
  let x = left, y = top;
  roots.forEach((o, i) => {
    if (layout === 'Grid') {
      x = left + i % columns * cellWidth;
      y = top + Math.floor(i / columns) * cellHeight;
    } else if (layout === 'Tidy') {
      x = Math.round(o.x / gap) * gap;
      y = Math.round(o.y / gap) * gap;
      // Keep the horizontal arrangement and clear earlier boxes in the same lanes.
      for (const box of placed) {
        if (x < box.x + box.width && x + o.width > box.x) y = Math.max(y, Math.ceil((box.y + box.height) / gap) * gap);
      }
      placed.push({ x, y, width: o.width, height: o.height });
    }
    positions.set(o.id, { x, y });
    if (o.type === 'frame') for (const id of o.childIds as string[]) {
      const child = byId.get(id)!;
      positions.set(id, { x: child.x + (x - o.x), y: child.y + (y - o.y) });
    }
    if (layout === 'Stack vertical') y += o.height + gap;
    if (layout === 'Stack horizontal') x += o.width + gap;
  });
  return { ...doc, objects: doc.objects.map(o => positions.has(o.id) ? { ...o, ...positions.get(o.id) } : o) };
}

export function stickiesFromText(text: string, origin: Point, makeId: () => string): BoardObject[] {
  const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > 10000) return [];
  const columns = Math.ceil(Math.sqrt(lines.length));
  const width = 180, height = 120;
  return lines.map((line, i) => ({
    id: makeId(), type: 'sticky', text: line, fill: '#fff0a6', width, height,
    x: origin.x + i % columns * (width + gap), y: origin.y + Math.floor(i / columns) * (height + gap),
  }));
}

export function vote(doc: BoardDoc, id: string, remove: boolean): BoardDoc {
  const object = doc.objects.find(o => o.id === id);
  if (!object) return doc;
  const votes = (object.votes ?? 0) + (remove ? -1 : 1);
  if (votes < 0 || votes > 999) return doc;
  return { ...doc, version: 3, objects: doc.objects.map(o => o === object ? { ...o, votes } : o) };
}

export function clearVotes(doc: BoardDoc): BoardDoc {
  return { ...doc, objects: doc.objects.map(o => o.votes ? { ...o, votes: 0 } : o) };
}
