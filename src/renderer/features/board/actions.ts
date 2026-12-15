import { boardVersion, moveBoardObjects, type BoardConnector, type BoardDoc, type BoardObject } from './model';

export const layouts = ['Grid', 'Stack vertical', 'Stack horizontal', 'Tidy'] as const;
export type BoardLayout = typeof layouts[number];
type Point = Pick<BoardObject, 'x' | 'y'>;
type Geometry = Pick<BoardObject, 'x' | 'y' | 'width' | 'height'>;
const gap = 16;

/** Layers are listed front to back. New, unassigned objects draw on top. */
export function visibleBoard(doc: BoardDoc): BoardDoc {
  if (!doc.layers?.length) return doc;
  const order = new Map(doc.layers.map((layer, i) => [layer.id, layer.visible ? i + 1 : -1]));
  const rank = (o: BoardObject) => o.layerId ? order.get(o.layerId) ?? 0 : 0;
  const objects = doc.objects.filter(o => rank(o) >= 0).sort((a, b) => rank(b) - rank(a));
  const ids = new Set(objects.map(o => o.id));
  return {
    ...doc, objects,
    connectors: doc.connectors.filter(c => ids.has(c.from.objectId) && ids.has(c.to.objectId)),
    frameOrder: doc.frameOrder.filter(id => ids.has(id)),
  };
}

export function protectedObjects(doc: BoardDoc) {
  const layers = new Set(doc.layers?.filter(l => !l.visible || l.locked).map(l => l.id));
  return new Map(doc.objects.filter(o => o.layerId && layers.has(o.layerId)).map(o => [o.id, o]));
}

/** Frames and mind-map layouts can move objects outside the explicit selection. */
export function keepPositions(next: BoardDoc, fixed: ReadonlyMap<string, BoardObject>): BoardDoc {
  if (!fixed.size) return next;
  return { ...next, objects: next.objects.map(o => {
    const old = fixed.get(o.id);
    return old && (o.x !== old.x || o.y !== old.y) ? { ...o, x: old.x, y: old.y } : o;
  }) };
}

export function assignLayer(doc: BoardDoc, ids: ReadonlySet<string>, layerId?: string): BoardDoc {
  const objects = doc.objects.map(o => {
    if (!ids.has(o.id)) return o;
    const next = { ...o };
    if (layerId) next.layerId = layerId;
    else delete next.layerId;
    return next;
  });
  const next = { ...doc, objects };
  return { ...next, version: boardVersion(next) };
}

export function connectorStyle(c: BoardConnector, version: BoardDoc['version']) {
  const width = c.width ?? 1;
  const dash = c.dash ?? (version >= 2 && c.dashed === true ? 'dashed' : 'solid');
  const pattern = dash === 'dotted' ? [0, width * 2.5] : dash === 'dashed' ? [8 * width, 5 * width] : [];
  const cap = dash === 'dotted' ? 'round' : 'butt';
  return { width, dash, pattern, cap } as const;
}

export const resizeHandles = ['top-left', 'top', 'top-right', 'right', 'bottom-right', 'bottom', 'bottom-left', 'left'] as const;
export type ResizeHandle = typeof resizeHandles[number];

export function resizeGeometry(box: Geometry, handle: ResizeHandle, dx: number, dy: number, aspect: boolean): Geometry {
  const horizontal = handle.includes('left') ? -1 : handle.includes('right') ? 1 : 0;
  const vertical = handle.includes('top') ? -1 : handle.includes('bottom') ? 1 : 0;
  const dw = horizontal * dx, dh = vertical * dy;
  const clamp = (value: number) => Math.min(1_000_000, Math.max(20, value));
  let width = clamp(box.width + dw), height = clamp(box.height + dh);
  if (aspect) {
    const sx = dw / box.width, sy = dh / box.height;
    const factor = 1 + (Math.abs(sx) > Math.abs(sy) ? sx : sy);
    const scale = Math.min(1_000_000 / Math.max(box.width, box.height), Math.max(20 / Math.min(box.width, box.height), factor));
    width = clamp(box.width * scale);
    height = clamp(box.height * scale);
  }
  // Anchor the opposite corner, or the midpoint of the opposite edge.
  return {
    x: box.x + (box.width - width) * (1 - horizontal) / 2,
    y: box.y + (box.height - height) * (1 - vertical) / 2,
    width, height,
  };
}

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
  return { ...doc, version: boardVersion(doc, 3), objects: doc.objects.map(o => o === object ? { ...o, votes } : o) };
}

export function clearVotes(doc: BoardDoc): BoardDoc {
  const fixed = protectedObjects(doc);
  return { ...doc, objects: doc.objects.map(o => o.votes && !fixed.has(o.id) ? { ...o, votes: 0 } : o) };
}
