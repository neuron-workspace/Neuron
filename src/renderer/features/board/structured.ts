import { boardVersion, emptyBoard, pasteBoardSelection, type BoardDoc, type BoardObject, type BoardConnector } from './model';
import type { Side } from '../canvas/model';

const shape = (id: string, text: string, x: number, y: number, fill = '#ffffff', stroke = '#333333'): BoardObject => ({ id, type: 'shape', x, y, width: 180, height: 80, shape: 'rectangle', text, fill, stroke });
const edge = (id: string, from: string, to: string, extra: Partial<BoardConnector> = {}): BoardConnector => ({ id, from: { objectId: from, side: 'right' }, to: { objectId: to, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333', routing: 'curved', mindMap: true, ...extra });

export type BoardTemplateName = 'mind-map' | 'retrospective' | 'timeline' | 'story-map';

/** Bundled data is copied through the same ID remapping as board clipboard content. */
export function instantiateTemplate(doc: BoardDoc, name: BoardTemplateName, makeId: () => string, x: number, y: number) {
  const fragment = emptyBoard();
  if (name === 'mind-map') {
    fragment.objects = [shape('root', 'Central idea', x, y), shape('a', 'First idea', x + 260, y - 70), shape('b', 'Second idea', x + 260, y + 70)];
    fragment.connectors = [edge('ea', 'root', 'a'), edge('eb', 'root', 'b')];
  } else if (name === 'retrospective') {
    fragment.objects = ['Went well', 'Improve', 'Actions'].map((text, i) => ({ id: String(i), type: 'sticky', x: x + i * 220, y, width: 180, height: 140, text, fill: '#fff0a6' }));
  } else if (name === 'timeline') {
    const dates = ['Jan 2026 — Kickoff', 'Feb 2026 — Discovery', 'Mar 2026 — Design', 'Apr 2026 — Build', 'May 2026 — Beta', 'Jun 2026 — Launch'];
    const axis: BoardObject = { id: 'axis', type: 'stroke', x, y: y + 100, width: 1280, height: 10, tool: 'pen', color: '#333333', strokeWidth: 3, points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }] };
    fragment.objects = [axis, ...dates.map((label, i) => shape(`m${i}`, label, x + i * 220, y))];
    fragment.connectors = dates.slice(1).map((_, i) => edge(`te${i}`, `m${i}`, `m${i + 1}`, { routing: 'straight', mindMap: undefined }));
  } else {
    const activities = ['Discover', 'Plan', 'Build', 'Deliver'];
    const backbone = activities.map((label, col) => shape(`act-${col}`, label, x + col * 220, y, '#e0f2fe', '#0369a1'));
    const frames: BoardObject[] = [];
    const stickies: BoardObject[] = [];
    for (let r = 0; r < 3; r++) {
      const rowY = y + 120 + r * 190;
      const childIds = activities.map((_, col) => `s-${r}-${col}`);
      frames.push({ id: `rel-${r}`, type: 'frame', x: x - 20, y: rowY, width: 880, height: 170, title: `Release ${r + 1}`, childIds });
      for (let col = 0; col < activities.length; col++) {
        stickies.push({ id: childIds[col], type: 'sticky', x: x + col * 220, y: rowY + 40, width: 180, height: 110, text: `Release ${r + 1}: ${activities[col]}`, fill: '#fff0a6' });
      }
    }
    fragment.objects = [...frames, ...backbone, ...stickies];
    fragment.frameOrder = frames.map(f => f.id);
  }
  return pasteBoardSelection(doc, fragment, makeId);
}

/** Lay out all nodes reachable from `rootId` through connectors as a top-down tree. Cycles lay out each node once. */
export function layoutOrgChart(doc: BoardDoc, rootId: string): BoardDoc {
  const byId = new Map(doc.objects.map(o => [o.id, o]));
  const origin = byId.get(rootId);
  if (!origin || origin.type === 'frame') return doc;

  const adj = new Map<string, string[]>();
  for (const c of doc.connectors) {
    const from = byId.get(c.from.objectId), to = byId.get(c.to.objectId);
    if (!from || !to || from.type === 'frame' || to.type === 'frame' || from.id === to.id) continue;
    const list = adj.get(from.id) ?? [];
    list.push(to.id);
    adj.set(from.id, list);
  }

  const visited = new Set<string>([rootId]);
  const children = new Map<string, string[]>();
  const depthOf = new Map<string, number>([[rootId, 0]]);
  const queue = [rootId];
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i], d = depthOf.get(u)!;
    const kids: string[] = [];
    for (const v of adj.get(u) ?? []) {
      if (visited.has(v)) continue;
      visited.add(v);
      depthOf.set(v, d + 1);
      kids.push(v);
      queue.push(v);
    }
    if (kids.length) children.set(u, kids);
  }
  if (visited.size <= 1) return doc;

  const hGap = 40, vGap = 60;
  const rowHeight = new Map<number, number>();
  for (const id of queue) {
    const d = depthOf.get(id)!;
    rowHeight.set(d, Math.max(rowHeight.get(d) ?? 0, byId.get(id)!.height));
  }
  const maxDepth = Math.max(...depthOf.values());
  const rowY = [origin.y];
  for (let d = 1; d <= maxDepth; d++) rowY[d] = rowY[d - 1] + rowHeight.get(d - 1)! + vGap;

  const subtreeW = new Map<string, number>();
  const measure = (id: string): number => {
    const w = byId.get(id)!.width;
    const kids = children.get(id) ?? [];
    if (!kids.length) { subtreeW.set(id, w); return w; }
    const kidsTotal = kids.reduce((sum, k) => sum + measure(k), 0) + hGap * (kids.length - 1);
    const total = Math.max(w, kidsTotal);
    subtreeW.set(id, total);
    return total;
  };
  measure(rootId);

  const positions = new Map<string, { x: number; y: number }>();
  const place = (id: string, leftX: number): number => {
    const node = byId.get(id)!;
    const sw = subtreeW.get(id)!;
    const kids = children.get(id) ?? [];
    let x = leftX + (sw - node.width) / 2;
    if (kids.length) {
      const kidsTotal = kids.reduce((sum, k) => sum + subtreeW.get(k)!, 0) + hGap * (kids.length - 1);
      let curX = leftX + (sw - kidsTotal) / 2;
      const centers: number[] = [];
      for (const k of kids) {
        centers.push(place(k, curX));
        curX += subtreeW.get(k)! + hGap;
      }
      const mid = (centers[0] + centers[centers.length - 1]) / 2;
      x = Math.max(leftX, Math.min(leftX + sw - node.width, mid - node.width / 2));
    }
    const rx = Math.round(x);
    positions.set(id, { x: rx, y: Math.round(rowY[depthOf.get(id)!]) });
    return rx + node.width / 2;
  };
  place(rootId, 0);

  const shiftX = origin.x - positions.get(rootId)!.x;
  const shiftY = origin.y - positions.get(rootId)!.y;
  const treeEdges = new Set<string>();
  for (const [p, kids] of children) for (const k of kids) treeEdges.add(`${p}->${k}`);

  return {
    ...doc,
    version: boardVersion(doc),
    objects: doc.objects.map(o => positions.has(o.id)
      ? { ...o, x: positions.get(o.id)!.x + shiftX, y: positions.get(o.id)!.y + shiftY }
      : o),
    connectors: doc.connectors.map(c => treeEdges.has(`${c.from.objectId}->${c.to.objectId}`)
      ? { ...c, from: { ...c.from, side: 'bottom' }, to: { ...c.to, side: 'top' } }
      : c),
  };
}

/** Add a child and lay out the connected tree. Existing unrelated objects stay put. */
export function addMindMapChild(doc: BoardDoc, parentId: string, makeId: () => string): { doc: BoardDoc; id: string } | null {
  const parent = doc.objects.find(o => o.id === parentId && o.type !== 'frame');
  if (!parent) return null;
  const id = makeId();
  const next = { ...doc, version: boardVersion(doc), objects: [...doc.objects, shape(id, 'New idea', parent.x + 260, parent.y)], connectors: [...doc.connectors, edge(makeId(), parentId, id)] };
  return { doc: layoutMindMap(next, parentId), id };
}
export function layoutMindMap(doc: BoardDoc, selected: string): BoardDoc {
  const links = doc.version >= 2 ? doc.connectors.filter(c => c.mindMap === true) : [];
  const parent = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const c of links) { if (parent.has(c.to.objectId)) return doc; parent.set(c.to.objectId, c.from.objectId); const list = children.get(c.from.objectId) ?? []; list.push(c.to.objectId); children.set(c.from.objectId, list); }
  let root = selected; const ancestors = new Set<string>();
  while (parent.has(root)) { if (ancestors.has(root)) return doc; ancestors.add(root); root = parent.get(root)!; }
  const byId = new Map(doc.objects.map(o => [o.id, o])); const origin = byId.get(root); if (!origin) return doc;
  const queue = [{ id: root, depth: 0 }]; const seen = new Set<string>([root]);
  for (let i = 0; i < queue.length; i++) for (const id of children.get(queue[i].id) ?? []) { if (seen.has(id) || !byId.has(id)) return doc; seen.add(id); queue.push({ id, depth: queue[i].depth + 1 }); }
  const ordered: typeof queue = []; const stack = [queue[0]];
  while (stack.length) { const node = stack.pop()!; ordered.push(node); for (const id of children.get(node.id) ?? []) stack.push({ id, depth: node.depth + 1 }); }
  const widths = new Map<number, number>(); for (const node of queue) widths.set(node.depth, Math.max(widths.get(node.depth) ?? 0, byId.get(node.id)!.width));
  const columns = [origin.x]; for (let i = 1; i <= Math.max(...queue.map(n => n.depth)); i++) columns[i] = columns[i-1] + widths.get(i-1)! + 80;
  const positions = new Map<string, { x: number; y: number }>(); let y = origin.y; const rowHeight = Math.max(...queue.map(n => byId.get(n.id)!.height)) + 40;
  for (const node of ordered.reverse()) {
    const kids = children.get(node.id) ?? [];
    const top = kids.length ? (positions.get(kids[0])!.y + positions.get(kids[kids.length - 1])!.y) / 2 : y;
    if (!kids.length) y += rowHeight;
    positions.set(node.id, { x: columns[node.depth], y: top });
  }
  const shift = origin.y - positions.get(root)!.y;
  return { ...doc, objects: doc.objects.map(o => positions.has(o.id) ? { ...o, x: positions.get(o.id)!.x, y: positions.get(o.id)!.y + shift } : o) };
}

export function connectorGeometry(a: number[], b: number[], from: Side, to: Side, routing: unknown) {
  const vector = (side: Side) => side === 'left' ? [-1, 0] : side === 'right' ? [1, 0] : side === 'top' ? [0, -1] : [0, 1];
  const av = vector(from), bv = vector(to), distance = Math.max(40, Math.hypot(b[0]-a[0], b[1]-a[1]) / 2);
  const c = [a[0] + av[0] * distance, a[1] + av[1] * distance], d = [b[0] + bv[0] * distance, b[1] + bv[1] * distance];
  if (routing === 'curved') return { path: `M ${a} C ${c} ${d} ${b}`, label: [(a[0]+3*c[0]+3*d[0]+b[0])/8, (a[1]+3*c[1]+3*d[1]+b[1])/8], start: av, end: bv };
  if (routing === 'elbow') { const p = [a[0] + av[0]*40, a[1] + av[1]*40], q = [b[0] + bv[0]*40, b[1] + bv[1]*40]; const m = [(p[0]+q[0])/2, (p[1]+q[1])/2]; const bends = av[0] ? [[m[0], p[1]], [m[0], q[1]]] : [[p[0], m[1]], [q[0], m[1]]]; return { path: `M ${a} L ${p} L ${bends[0]} L ${bends[1]} L ${q} L ${b}`, label: m, start: av, end: bv }; }
  return { path: `M ${a} L ${b}`, label: [(a[0]+b[0])/2, (a[1]+b[1])/2], start: [b[0]-a[0], b[1]-a[1]], end: [a[0]-b[0], a[1]-b[1]] };
}
