import { isBoardFilePath, isBoardImagePath, isBoardVideoPath } from '../../../shared/file-kinds';
export { isBoardImagePath } from '../../../shared/file-kinds';
import type { Side } from '../canvas/model';

// V2 strokes use normalized local points so moving and resizing use ordinary object geometry.
export type BoardObject = {
  id: string; type: 'sticky' | 'text' | 'shape' | 'image' | 'frame' | 'stroke' | 'file' | 'code' | 'video';
  votes?: number;
  x: number; y: number; width: number; height: number;
  [key: string]: unknown;
};
export type BoardConnector = {
  id: string; from: { objectId: string; side: Side; [key: string]: unknown };
  to: { objectId: string; side: Side; [key: string]: unknown };
  start: 'none' | 'arrow'; end: 'none' | 'arrow'; label: string; color: string;
  [key: string]: unknown;
};
export type BoardComment = { text: string; createdAt: number };
export type BoardCommentThread = {
  id: string;
  objectId?: string;
  resolved: boolean;
  comments: BoardComment[];
};
export type BoardDoc = {
  format: 'neuron-board'; version: 1 | 2 | 3; objects: BoardObject[];
  connectors: BoardConnector[]; frameOrder: string[];
  commentThreads?: BoardCommentThread[];
  [key: string]: unknown;
};

export const MAX_BOARD_THREADS = 250;
export const MAX_THREAD_COMMENTS = 50;
export const MAX_COMMENT_LENGTH = 4_000;

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string' && v.length <= 100_000;
const id = (v: unknown): v is string => string(v) && v.length > 0 && v.length <= 256;
const color = (v: unknown) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1_000_000;
const side = (v: unknown) => v === 'top' || v === 'right' || v === 'bottom' || v === 'left';
const end = (v: unknown) => v === 'none' || v === 'arrow';

/** Reject invalid input without repairing it; the caller must retain the original bytes. */
export function parseBoard(text: string): { doc: BoardDoc | null; error: string | null } {
  const fail = (error: string) => ({ doc: null, error });
  if (new TextEncoder().encode(text).length > 25 * 1024 * 1024) return fail('Board exceeds the 25 MB size limit.');
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return fail('Board is not valid JSON.'); }
  if (!object(raw) || raw.format !== 'neuron-board') return fail('Not a Neuron board.');
  if (raw.version !== 1 && raw.version !== 2 && raw.version !== 3) return fail('Unsupported board version.');
  if (!Array.isArray(raw.objects) || !Array.isArray(raw.connectors) || !Array.isArray(raw.frameOrder)) return fail('Board arrays are missing or invalid.');
  if (raw.objects.length > 10_000 || raw.connectors.length > 20_000 || raw.frameOrder.length > 10_000) return fail('Board contains too many items.');
  const ids = new Set<string>();
  const objects = new Map<string, Record<string, unknown>>();
  for (const item of raw.objects) {
    if (!object(item) || !id(item.id) || ids.has(item.id)) return fail('Invalid or duplicate object ID.');
    ids.add(item.id); objects.set(item.id, item);
    if (!number(item.x) || !number(item.y) || !number(item.width) || item.width <= 0 || !number(item.height) || item.height <= 0) return fail(`Invalid geometry for ${item.id}.`);
    if (item.votes !== undefined && (raw.version < 3 || !number(item.votes) || !Number.isInteger(item.votes) || item.votes < 0 || item.votes > 999)) return fail(`Invalid votes for ${item.id}.`);
    switch (item.type) {
      case 'file': if (raw.version < 3 || !isBoardFilePath(item.path) || !string(item.title)) return fail(`Invalid file ${item.id}.`); break;
      case 'video': if (raw.version < 3 || !isBoardVideoPath(item.path)) return fail(`Invalid video ${item.id}.`); break;
      case 'code': if (raw.version < 3 || !string(item.language) || item.language.length > 128 || !string(item.code)) return fail(`Invalid code ${item.id}.`); break;
      case 'sticky': if (!string(item.text) || !color(item.fill)) return fail(`Invalid sticky ${item.id}.`); break;
      case 'text': if (!string(item.text) || !number(item.fontSize) || item.fontSize < 8 || item.fontSize > 128 || !color(item.color)) return fail(`Invalid text ${item.id}.`); break;
      case 'shape': if (!['rectangle', 'ellipse', 'diamond'].includes(String(item.shape)) || !string(item.text) || !color(item.fill) || !color(item.stroke)) return fail(`Invalid shape ${item.id}.`); break;
      case 'image': if (!isBoardImagePath(item.path) || !string(item.alt)) return fail(`Invalid image ${item.id}.`); break;
      case 'stroke': if (raw.version < 2 || !color(item.color) || !number(item.strokeWidth) || item.strokeWidth <= 0 || item.strokeWidth > 128 || (item.tool !== 'pen' && item.tool !== 'highlighter') || !Array.isArray(item.points) || item.points.length < 1 || item.points.length > 5000 || !item.points.every((p: unknown) => object(p) && number(p.x) && number(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)) return fail(`Invalid stroke ${item.id}.`); break;
      case 'frame': if (!string(item.title) || !Array.isArray(item.childIds) || item.childIds.length > 10_000) return fail(`Invalid frame ${item.id}.`); break;
      default: return fail(`Unknown object type for ${item.id}.`);
    }
  }
  const members = new Set<string>();
  const frames = new Set([...objects].filter(([, value]) => value.type === 'frame').map(([key]) => key));
  for (const frameId of frames) {
    for (const child of objects.get(frameId)!.childIds as unknown[]) {
      if (!id(child) || !objects.has(child) || frames.has(child) || members.has(child)) return fail(`Invalid frame membership in ${frameId}.`);
      members.add(child);
    }
  }
  const order = new Set(raw.frameOrder);
  if (order.size !== frames.size || raw.frameOrder.length !== frames.size || [...order].some(value => typeof value !== 'string' || !frames.has(value))) return fail('Invalid frame order.');
  for (const connector of raw.connectors) {
    if (!object(connector) || !id(connector.id) || ids.has(connector.id)) return fail('Invalid or duplicate connector ID.');
    ids.add(connector.id);
    for (const endpoint of [connector.from, connector.to]) {
      if (!object(endpoint) || !id(endpoint.objectId) || !objects.has(endpoint.objectId) || frames.has(endpoint.objectId) || !side(endpoint.side)) return fail(`Invalid endpoint in ${connector.id}.`);
    }
    if (raw.version >= 2 && connector.routing !== undefined && (typeof connector.routing !== 'string' || !['straight', 'elbow', 'curved'].includes(connector.routing))) return fail(`Invalid routing in ${connector.id}.`);
    if (raw.version >= 2 && connector.dashed !== undefined && typeof connector.dashed !== 'boolean') return fail(`Invalid style in ${connector.id}.`);
    if (raw.version >= 2 && connector.mindMap !== undefined && typeof connector.mindMap !== 'boolean') return fail(`Invalid mind map in ${connector.id}.`);
    if (!end(connector.start) || !end(connector.end) || !string(connector.label) || !color(connector.color)) return fail(`Invalid connector ${connector.id}.`);
  }
  if (raw.commentThreads !== undefined) {
    if (!Array.isArray(raw.commentThreads) || raw.commentThreads.length > MAX_BOARD_THREADS) return fail('Invalid board comment list.');
    for (const thread of raw.commentThreads) {
      if (!object(thread) || !id(thread.id) || ids.has(thread.id) || typeof thread.resolved !== 'boolean' || (thread.objectId !== undefined && !id(thread.objectId))) return fail('Invalid board comment thread.');
      if (!Array.isArray(thread.comments) || thread.comments.length === 0 || thread.comments.length > MAX_THREAD_COMMENTS) return fail('Invalid board thread length.');
      for (const comment of thread.comments) {
        if (!object(comment) || typeof comment.text !== 'string' || comment.text.length > MAX_COMMENT_LENGTH || !comment.text.trim() || typeof comment.createdAt !== 'number' || !Number.isSafeInteger(comment.createdAt) || comment.createdAt < 0 || comment.createdAt > 8_640_000_000_000_000) return fail('Invalid board comment.');
      }
      ids.add(thread.id);
    }
  }
  return { doc: raw as BoardDoc, error: null };
}

export function boardVersion(doc: BoardDoc, minimum: BoardDoc['version'] = 2): BoardDoc['version'] {
  return doc.version < minimum ? minimum : doc.version;
}

export function needsBoardV3(o: BoardObject) {
  return o.type === 'code' || o.type === 'file' || o.type === 'video' || o.votes !== undefined;
}

export function boardText(o: BoardObject): string {
  switch (o.type) {
    case 'frame': case 'file': return String(o.title);
    case 'image': return String(o.alt);
    case 'video': return String(o.path);
    case 'code': return String(o.code);
    case 'stroke': return '';
    default: return String(o.text);
  }
}

export function serializeBoard(doc: BoardDoc): string { return JSON.stringify({ ...doc, version: boardVersion(doc) }, null, 2) + '\n'; }
export function emptyBoard(): BoardDoc { return { format: 'neuron-board', version: 2, objects: [], connectors: [], frameOrder: [] }; }

/** Frame members translate once, even when explicitly selected too. */
export function moveBoardObjects(doc: BoardDoc, selected: ReadonlySet<string>, dx: number, dy: number): BoardDoc {
  const moved = new Set(selected);
  for (const item of doc.objects) if (item.type === 'frame' && selected.has(item.id)) {
    for (const child of item.childIds as string[]) moved.add(child);
  }
  return { ...doc, objects: doc.objects.map(item => moved.has(item.id) ? { ...item, x: item.x + dx, y: item.y + dy } : item) };
}

export function deleteBoardObjects(doc: BoardDoc, selected: ReadonlySet<string>): BoardDoc {
  return { ...doc,
    objects: doc.objects.filter(item => !selected.has(item.id)).map(item => item.type === 'frame' ? { ...item, childIds: (item.childIds as string[]).filter(id => !selected.has(id)) } : item),
    connectors: doc.connectors.filter(c => !selected.has(c.id) && !selected.has(c.from.objectId) && !selected.has(c.to.objectId)),
    frameOrder: doc.frameOrder.filter(id => !selected.has(id)),
  };
}

export function setFrameMembers(doc: BoardDoc, frameId: string, ids: ReadonlySet<string>, add: boolean): BoardDoc {
  const eligible = new Set(doc.objects.filter(o => o.type !== 'frame' && ids.has(o.id)).map(o => o.id));
  return { ...doc, objects: doc.objects.map(o => o.type !== 'frame' ? o : { ...o, childIds: [
    ...(o.childIds as string[]).filter(id => !(eligible.has(id) && (add || o.id === frameId))),
    ...(add && o.id === frameId ? [...eligible] : []),
  ] }) };
}

export function copyBoardSelection(doc: BoardDoc, ids: ReadonlySet<string>): BoardDoc {
  const copied = new Set(ids);
  for (const o of doc.objects) if (o.type === 'frame' && ids.has(o.id)) for (const child of o.childIds as string[]) copied.add(child);
  const objects = doc.objects.filter(o => copied.has(o.id));
  const included = new Set(objects.map(o => o.id));
  return { ...emptyBoard(), version: doc.version, objects: objects.map(o => o.type === 'frame' ? { ...o, childIds: (o.childIds as string[]).filter(id => included.has(id)) } : o),
    connectors: doc.connectors.filter(c => included.has(c.from.objectId) && included.has(c.to.objectId)),
    frameOrder: doc.frameOrder.filter(id => included.has(id)) };
}

export function pasteBoardSelection(doc: BoardDoc, fragment: BoardDoc, makeId: () => string): { doc: BoardDoc; ids: Set<string> } {
  const ids = new Map([...fragment.objects, ...fragment.connectors].map(o => [o.id, makeId()]));
  const objects = fragment.objects.map(o => ({ ...o, id: ids.get(o.id)!, x: o.x + 24, y: o.y + 24,
    ...(o.type === 'frame' ? { childIds: (o.childIds as string[]).map(id => ids.get(id)!) } : {}) }));
  return { doc: { ...doc, version: boardVersion(doc, fragment.version === 3 && !objects.some(needsBoardV3) ? 2 : fragment.version), objects: [...doc.objects, ...objects], connectors: [...doc.connectors, ...fragment.connectors.map(c => ({ ...c, id: ids.get(c.id)!, from: { ...c.from, objectId: ids.get(c.from.objectId)! }, to: { ...c.to, objectId: ids.get(c.to.objectId)! } }))], frameOrder: [...doc.frameOrder, ...fragment.frameOrder.map(id => ids.get(id)!)] }, ids: new Set(objects.map(o => o.id)) };
}
