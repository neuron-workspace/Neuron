import { boardVersion, emptyBoard, pasteBoardSelection, type BoardDoc, type BoardObject, type BoardConnector } from './model';
import type { Side } from '../canvas/model';

const shape = (id: string, text: string, x: number, y: number): BoardObject => ({ id, type: 'shape', x, y, width: 180, height: 80, shape: 'rectangle', text, fill: '#ffffff', stroke: '#333333' });
const edge = (id: string, from: string, to: string): BoardConnector => ({ id, from: { objectId: from, side: 'right' }, to: { objectId: to, side: 'left' }, start: 'none', end: 'arrow', label: '', color: '#333333', routing: 'curved', mindMap: true });

/** Bundled data is copied through the same ID remapping as board clipboard content. */
export function instantiateTemplate(doc: BoardDoc, name: 'mind-map' | 'retrospective', makeId: () => string, x: number, y: number) {
  const fragment = emptyBoard();
  if (name === 'mind-map') {
    fragment.objects = [shape('root', 'Central idea', x, y), shape('a', 'First idea', x + 260, y - 70), shape('b', 'Second idea', x + 260, y + 70)];
    fragment.connectors = [edge('ea', 'root', 'a'), edge('eb', 'root', 'b')];
  } else {
    fragment.objects = ['Went well', 'Improve', 'Actions'].map((text, i) => ({ id: String(i), type: 'sticky', x: x + i * 220, y, width: 180, height: 140, text, fill: '#fff0a6' }));
  }
  return pasteBoardSelection(doc, fragment, makeId);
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
