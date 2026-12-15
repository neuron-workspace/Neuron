import { boardVersion, type BoardConnector, type BoardDoc, type BoardObject } from './model';
import type { Side } from '../canvas/model';

export const MERMAID_MAX_BYTES = 100 * 1024;
export const MERMAID_MAX_NODES = 500;
export const MERMAID_MAX_EDGES = 2000;

export type MermaidDirection = 'TD' | 'TB' | 'LR' | 'RL' | 'BT';
export type MermaidShapeKind = 'rectangle' | 'ellipse' | 'diamond' | 'terminator';

type ParsedNode = { id: string; label: string; shape: MermaidShapeKind; explicit: boolean };
type ParsedEdge = { from: string; to: string; label: string; end: 'none' | 'arrow'; dashed?: boolean; width?: number };

export type MermaidImportResult = {
  doc: BoardDoc | null;
  ids: Set<string>;
  message: string | null;
};

const DIRECTIONS = new Set<MermaidDirection>(['TD', 'TB', 'LR', 'RL', 'BT']);

const UNSUPPORTED_PREFIXES: [RegExp, string][] = [
  [/^subgraph\b/i, 'subgraph'],
  [/^end$/i, 'subgraph'],
  [/^classdef\b/i, 'classDef'],
  [/^class\b/i, 'class'],
  [/^click\b/i, 'click'],
  [/^style\b/i, 'style'],
  [/^linkstyle\b/i, 'linkStyle'],
  [/^direction\b/i, 'direction'],
  [/^acc(?:title|descr)\b/i, 'accessibility'],
];

function stripCommentsAndSplitStatements(text: string): string[] {
  const statements: string[] = [];
  for (const rawLine of text.split(/\r\n?|\n/)) {
    const line = stripLineComment(rawLine).trim();
    if (!line) continue;
    let cur = '';
    let quote: string | null = null;
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        cur += ch;
        if (ch === quote && line[i - 1] !== '\\') quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === '[' || ch === '(' || ch === '{') {
        depth++;
        cur += ch;
      } else if (ch === ']' || ch === ')' || ch === '}') {
        depth = Math.max(0, depth - 1);
        cur += ch;
      } else if (ch === ';' && depth === 0) {
        if (cur.trim()) statements.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) statements.push(cur.trim());
  }
  return statements;
}

function stripLineComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '%' && line[i + 1] === '%') {
      return line.slice(0, i);
    }
  }
  return line;
}

function cleanLabel(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1);
  }
  return s.replace(/<br\s*\/?>/gi, '\n').trim();
}

function readBalanced(src: string, start: number, open: string, close: string): { content: string; end: number } | null {
  if (!src.startsWith(open, start)) return null;
  let i = start + open.length;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      if (ch === quote && src[i - 1] !== '\\') quote = null;
      i++;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
    } else if (src.startsWith(close, i)) {
      return { content: src.slice(start + open.length, i), end: i + close.length };
    } else {
      i++;
    }
  }
  return null;
}

function parseNodeToken(src: string, pos: number, skipped: Set<string>): { node: ParsedNode; next: number } | null {
  let i = pos;
  while (i < src.length && /\s/.test(src[i])) i++;
  const idMatch = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(src.slice(i));
  if (!idMatch) return null;
  const id = idMatch[0];
  i += id.length;

  let shape: MermaidShapeKind = 'rectangle';
  let label = id;
  let explicit = false;

  const forms: [string, string, MermaidShapeKind][] = [
    ['([', '])', 'terminator'],
    ['((', '))', 'ellipse'],
    ['[', ']', 'rectangle'],
    ['(', ')', 'rectangle'],
    ['{', '}', 'diamond'],
  ];
  for (const [open, close, kind] of forms) {
    const bracketed = readBalanced(src, i, open, close);
    if (bracketed) {
      shape = kind;
      label = cleanLabel(bracketed.content) || id;
      explicit = true;
      i = bracketed.end;
      break;
    }
  }

  const classMatch = /^:::[A-Za-z0-9_-]+/.exec(src.slice(i));
  if (classMatch) {
    skipped.add('class');
    i += classMatch[0].length;
  }

  return { node: { id, label, shape, explicit }, next: i };
}

function parseNodeGroup(src: string, pos: number, skipped: Set<string>): { nodes: ParsedNode[]; next: number } | null {
  const first = parseNodeToken(src, pos, skipped);
  if (!first) return null;
  const nodes = [first.node];
  let i = first.next;
  while (true) {
    const rest = src.slice(i);
    const amp = /^\s*&\s*/.exec(rest);
    if (!amp) break;
    const more = parseNodeToken(src, i + amp[0].length, skipped);
    if (!more) break;
    nodes.push(more.node);
    i = more.next;
  }
  return { nodes, next: i };
}

type ParsedOperator = { end: 'none' | 'arrow'; dashed?: boolean; width?: number; label: string; next: number };

function parseOperator(src: string, pos: number): ParsedOperator | null {
  let i = pos;
  while (i < src.length && /\s/.test(src[i])) i++;
  const rest = src.slice(i);
  const ops: [string, Omit<ParsedOperator, 'label' | 'next'>][] = [
    ['-.->', { end: 'arrow', dashed: true }],
    ['==>', { end: 'arrow', width: 3 }],
    ['-->', { end: 'arrow' }],
    ['---', { end: 'none' }],
  ];
  for (const [token, style] of ops) {
    if (!rest.startsWith(token)) continue;
    let next = i + token.length;
    let label = '';
    const pipeMatch = /^\s*\|([^|]*)\|/.exec(src.slice(next));
    if (pipeMatch) {
      label = cleanLabel(pipeMatch[1]);
      next += pipeMatch[0].length;
    }
    return { ...style, label, next };
  }
  return null;
}

function upsertNode(map: Map<string, ParsedNode>, node: ParsedNode) {
  const prev = map.get(node.id);
  if (!prev) map.set(node.id, node);
  else if (!prev.explicit && node.explicit) map.set(node.id, node);
}

function layoutFlowchart(
  nodes: ParsedNode[],
  edges: ParsedEdge[],
  direction: MermaidDirection,
  origin: { x: number; y: number },
  makeId: () => string,
): { objects: BoardObject[]; connectors: BoardConnector[] } {
  const indexById = new Map(nodes.map((n, i) => [n.id, i]));
  const adj = new Map<string, string[]>(nodes.map(n => [n.id, []]));
  const inDegree = new Map<string, number>(nodes.map(n => [n.id, 0]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)!.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  // DFS classifies back-edges so cyclic graphs never loop while computing layer ranks.
  const state = new Map<string, 0 | 1 | 2>(nodes.map(n => [n.id, 0]));
  const dagEdges = new Map<string, string[]>(nodes.map(n => [n.id, []]));
  const topo: string[] = [];
  const visit = (start: string) => {
    const stack: { id: string; iter: number }[] = [{ id: start, iter: 0 }];
    state.set(start, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const neighbors = adj.get(top.id)!;
      if (top.iter < neighbors.length) {
        const v = neighbors[top.iter++];
        const s = state.get(v)!;
        if (s === 0) {
          dagEdges.get(top.id)!.push(v);
          state.set(v, 1);
          stack.push({ id: v, iter: 0 });
        } else if (s === 2) {
          dagEdges.get(top.id)!.push(v);
        }
      } else {
        state.set(top.id, 2);
        topo.push(top.id);
        stack.pop();
      }
    }
  };
  for (const n of nodes) if ((inDegree.get(n.id) ?? 0) === 0 && state.get(n.id) === 0) visit(n.id);
  for (const n of nodes) if (state.get(n.id) === 0) visit(n.id);

  const rank = new Map<string, number>(nodes.map(n => [n.id, 0]));
  for (const u of topo.reverse()) {
    const r = rank.get(u)!;
    for (const v of dagEdges.get(u)!) {
      if (rank.get(v)! < r + 1) rank.set(v, r + 1);
    }
  }

  const maxLayer = Math.max(0, ...rank.values());
  const layers: ParsedNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) layers[rank.get(n.id)!].push(n);

  const parents = new Map<string, string[]>(nodes.map(n => [n.id, []]));
  for (const e of edges) if (rank.get(e.from)! < rank.get(e.to)!) parents.get(e.to)!.push(e.from);

  const orderInLayer = new Map<string, number>();
  for (let l = 0; l < layers.length; l++) {
    if (l > 0) {
      layers[l].sort((a, b) => {
        const score = (id: string) => {
          const ps = parents.get(id)!;
          if (!ps.length) return indexById.get(id)!;
          return ps.reduce((s, p) => s + (orderInLayer.get(p) ?? 0), 0) / ps.length;
        };
        return score(a.id) - score(b.id) || indexById.get(a.id)! - indexById.get(b.id)!;
      });
    }
    layers[l].forEach((n, idx) => orderInLayer.set(n.id, idx));
  }

  const nodeW = 180, nodeH = 80, hGap = 40, vGap = 70;
  const horizontal = direction === 'LR' || direction === 'RL';
  const reversed = direction === 'BT' || direction === 'RL';
  const maxPerLayer = Math.max(1, ...layers.map(l => l.length));
  const maxSpan = maxPerLayer * ((horizontal ? nodeH : nodeW) + (horizontal ? vGap : hGap));

  const idMap = new Map<string, string>(nodes.map(n => [n.id, makeId()]));
  const objects: BoardObject[] = [];
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l];
    const layerIndex = reversed ? maxLayer - l : l;
    const span = layer.length * (horizontal ? nodeH + vGap : nodeW + hGap) - (horizontal ? vGap : hGap);
    const offset = (maxSpan - span) / 2;
    layer.forEach((n, i) => {
      const x = horizontal
        ? origin.x + layerIndex * (nodeW + 80)
        : origin.x + offset + i * (nodeW + hGap);
      const y = horizontal
        ? origin.y + offset + i * (nodeH + vGap)
        : origin.y + layerIndex * (nodeH + vGap);
      objects.push({
        id: idMap.get(n.id)!,
        type: 'shape',
        shape: n.shape,
        text: n.label,
        x: Math.round(x),
        y: Math.round(y),
        width: nodeW,
        height: nodeH,
        fill: '#ffffff',
        stroke: '#333333',
      });
    });
  }

  const forwardSides: Record<MermaidDirection, [Side, Side]> = {
    TD: ['bottom', 'top'],
    TB: ['bottom', 'top'],
    BT: ['top', 'bottom'],
    LR: ['right', 'left'],
    RL: ['left', 'right'],
  };
  const [fSide, tSide] = forwardSides[direction];

  const connectors: BoardConnector[] = edges.map(e => {
    const isBack = rank.get(e.from)! >= rank.get(e.to)!;
    return {
      id: makeId(),
      from: { objectId: idMap.get(e.from)!, side: isBack ? tSide : fSide },
      to: { objectId: idMap.get(e.to)!, side: isBack ? fSide : tSide },
      start: 'none',
      end: e.end,
      label: e.label,
      color: '#333333',
      routing: isBack ? 'curved' : 'elbow',
      ...(e.dashed ? { dashed: true } : {}),
      ...(e.width !== undefined ? { width: e.width } : {}),
    };
  });

  return { objects, connectors };
}

/** Parse a Mermaid flowchart/graph safely without executing or rendering Mermaid, and add it to the board. */
export function importMermaid(
  doc: BoardDoc,
  text: string,
  origin: { x: number; y: number },
  makeId: () => string,
): MermaidImportResult {
  const fail = (message: string): MermaidImportResult => ({ doc: null, ids: new Set(), message });
  if (new TextEncoder().encode(text).length > MERMAID_MAX_BYTES) {
    return fail('Mermaid input exceeds the 100 KB limit.');
  }
  const statements = stripCommentsAndSplitStatements(text);
  if (!statements.length) return fail('Paste a Mermaid flowchart to import.');

  const headerMatch = /^([A-Za-z][A-Za-z0-9-]*)(?:\s+([A-Za-z0-9-]+))?(?:\s+(.*))?$/.exec(statements[0]);
  if (!headerMatch) return fail('Could not read Mermaid diagram header.');
  const kind = headerMatch[1].toLowerCase();
  if (kind !== 'flowchart' && kind !== 'graph') {
    return fail(`Skipped unsupported diagram type: ${headerMatch[1]} (only flowchart and graph are supported).`);
  }

  const skipped = new Set<string>();
  let direction: MermaidDirection = 'TD';
  if (headerMatch[2]) {
    const dir = headerMatch[2].toUpperCase() as MermaidDirection;
    if (DIRECTIONS.has(dir)) direction = dir;
    else skipped.add(`direction ${headerMatch[2]}`);
  }
  if (headerMatch[3]?.trim()) skipped.add('header options');

  const nodeMap = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [];

  for (const stmt of statements.slice(1)) {
    const unsupported = UNSUPPORTED_PREFIXES.find(([re]) => re.test(stmt));
    if (unsupported) {
      skipped.add(unsupported[1]);
      continue;
    }

    let pos = 0;
    const first = parseNodeGroup(stmt, pos, skipped);
    if (!first) {
      skipped.add('unrecognized statement');
      continue;
    }
    first.nodes.forEach(n => upsertNode(nodeMap, n));
    pos = first.next;

    let leftGroup = first.nodes;
    let parsedAll = true;
    while (pos < stmt.length) {
      const op = parseOperator(stmt, pos);
      if (!op) {
        if (stmt.slice(pos).trim()) parsedAll = false;
        break;
      }
      const right = parseNodeGroup(stmt, op.next, skipped);
      if (!right) {
        parsedAll = false;
        break;
      }
      right.nodes.forEach(n => upsertNode(nodeMap, n));
      // `a & b & ... --> c & d & ...` multiplies: check the caps before building, not after the statement.
      if (nodeMap.size > MERMAID_MAX_NODES) return fail(`Mermaid input exceeds the ${MERMAID_MAX_NODES} node limit.`);
      if (edges.length + leftGroup.length * right.nodes.length > MERMAID_MAX_EDGES) return fail(`Mermaid input exceeds the ${MERMAID_MAX_EDGES} edge limit.`);
      for (const a of leftGroup) {
        for (const b of right.nodes) {
          edges.push({ from: a.id, to: b.id, label: op.label, end: op.end, dashed: op.dashed, width: op.width });
        }
      }
      leftGroup = right.nodes;
      pos = right.next;
    }
    if (!parsedAll) skipped.add('unrecognized syntax');

    if (nodeMap.size > MERMAID_MAX_NODES) return fail(`Mermaid input exceeds the ${MERMAID_MAX_NODES} node limit.`);
    if (edges.length > MERMAID_MAX_EDGES) return fail(`Mermaid input exceeds the ${MERMAID_MAX_EDGES} edge limit.`);
  }

  if (nodeMap.size === 0) {
    return fail(skipped.size ? `Nothing imported; skipped unsupported: ${[...skipped].join(', ')}.` : 'No nodes found in Mermaid flowchart.');
  }
  if (doc.objects.length + nodeMap.size > 10_000 || doc.connectors.length + edges.length > 20_000) {
    return fail('Imported diagram exceeds the board object or connector limits.');
  }

  const { objects, connectors } = layoutFlowchart([...nodeMap.values()], edges, direction, origin, makeId);
  const next: BoardDoc = {
    ...doc,
    objects: [...doc.objects, ...objects],
    connectors: [...doc.connectors, ...connectors],
  };
  next.version = boardVersion(next);

  const message = skipped.size ? `Imported with skipped unsupported features: ${[...skipped].join(', ')}.` : null;
  return { doc: next, ids: new Set(objects.map(o => o.id)), message };
}
