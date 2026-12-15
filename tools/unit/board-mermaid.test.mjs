import { build } from 'esbuild';
import assert from 'node:assert/strict';

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './mermaid-import'; export { parseBoard, serializeBoard, emptyBoard } from './model';",
    resolveDir: 'src/renderer/features/board',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { importMermaid, MERMAID_MAX_BYTES, MERMAID_MAX_NODES, MERMAID_MAX_EDGES, parseBoard, serializeBoard, emptyBoard } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

let n = 0;
const makeId = () => `m${++n}`;
const base = emptyBoard();

// 1. All node forms and edge forms + edge labels
{
  const src = `
    flowchart TD
    A[Box] --> B(Rounded)
    B -->|branch| C{Decision}
    C ---|plain| D((Circle))
    C -.->|async| E([Done])
    D ==>|fast| E
  `;
  const res = importMermaid(base, src, { x: 100, y: 50 }, makeId);
  assert.ok(res.doc, 'valid flowchart imports');
  assert.equal(res.message, null);
  assert.equal(res.ids.size, 5);
  assert.equal(res.doc.objects.length, 5);
  assert.equal(res.doc.connectors.length, 5);
  assert.equal(res.doc.version, 4, 'terminator and thick width upgrade to v4');
  assert.equal(parseBoard(serializeBoard(res.doc)).error, null, 'serialized doc passes parseBoard');

  const byText = new Map(res.doc.objects.map(o => [o.text, o]));
  assert.equal(byText.get('Box').shape, 'rectangle');
  assert.equal(byText.get('Rounded').shape, 'rectangle');
  assert.equal(byText.get('Decision').shape, 'diamond');
  assert.equal(byText.get('Circle').shape, 'ellipse');
  assert.equal(byText.get('Done').shape, 'terminator');

  const edges = res.doc.connectors;
  assert.equal(edges[0].end, 'arrow');
  assert.equal(edges[1].label, 'branch');
  assert.equal(edges[2].end, 'none');
  assert.equal(edges[2].label, 'plain');
  assert.equal(edges[3].dashed, true);
  assert.equal(edges[3].label, 'async');
  assert.equal(edges[4].width, 3);
  assert.equal(edges[4].label, 'fast');
}

// 2. Directions TD, TB, LR, RL, BT
{
  const pos = (dir) => {
    const r = importMermaid(base, `graph ${dir}\nA[One] --> B[Two]`, { x: 0, y: 0 }, makeId);
    assert.ok(r.doc);
    assert.equal(r.doc.version, 2, 'basic nodes/edges stay v2');
    return { a: r.doc.objects[0], b: r.doc.objects[1], edge: r.doc.connectors[0] };
  };
  const td = pos('TD');
  assert.ok(td.b.y > td.a.y && td.edge.from.side === 'bottom' && td.edge.to.side === 'top');
  const tb = pos('TB');
  assert.ok(tb.b.y > tb.a.y);
  const bt = pos('BT');
  assert.ok(bt.b.y < bt.a.y && bt.edge.from.side === 'top' && bt.edge.to.side === 'bottom');
  const lr = pos('LR');
  assert.ok(lr.b.x > lr.a.x && lr.edge.from.side === 'right' && lr.edge.to.side === 'left');
  const rl = pos('RL');
  assert.ok(rl.b.x < rl.a.x && rl.edge.from.side === 'left' && rl.edge.to.side === 'right');
}

// 3. Unsupported diagram types and unsupported statements produce one clear skipped message
{
  const seq = importMermaid(base, 'sequenceDiagram\nAlice->>Bob: Hi', { x: 0, y: 0 }, makeId);
  assert.equal(seq.doc, null);
  assert.match(seq.message, /sequenceDiagram/i);

  const partial = importMermaid(base, `
    flowchart LR
    subgraph Cluster
      A["<script>alert(1)</script>"] --> B[Target]
    end
    classDef hot fill:#f00
    click A "https://example.com"
    style B stroke:#000
  `, { x: 0, y: 0 }, makeId);
  assert.ok(partial.doc, 'supported nodes/edges still import');
  assert.equal(partial.doc.objects.length, 2);
  assert.equal(partial.doc.objects[0].text, '<script>alert(1)</script>', 'text stays literal');
  for (const kw of ['subgraph', 'classDef', 'click', 'style']) {
    assert.match(partial.message, new RegExp(kw, 'i'), `skipped message mentions ${kw}`);
  }
}

// 4. Cycles do not hang and lay out cleanly
{
  const cyc = importMermaid(base, 'flowchart TD\nA --> B\nB --> C\nC --> A', { x: 0, y: 0 }, makeId);
  assert.ok(cyc.doc);
  assert.equal(cyc.doc.objects.length, 3);
  assert.equal(cyc.doc.connectors.length, 3);
}

// 5. Caps: 100 KB, 500 nodes, 2000 edges
{
  const tooBig = 'flowchart TD\n' + 'A --> B\n'.repeat(Math.ceil(MERMAID_MAX_BYTES / 7) + 10);
  const resBytes = importMermaid(base, tooBig, { x: 0, y: 0 }, makeId);
  assert.equal(resBytes.doc, null);
  assert.match(resBytes.message, /100 KB/i);

  const nodes500 = Array.from({ length: MERMAID_MAX_NODES }, (_, i) => `N${i}[${i}]`).join('\n');
  assert.ok(importMermaid(base, `flowchart TD\n${nodes500}`, { x: 0, y: 0 }, makeId).doc);

  const nodes501 = Array.from({ length: MERMAID_MAX_NODES + 1 }, (_, i) => `N${i}[${i}]`).join('\n');
  const resNodes = importMermaid(base, `flowchart TD\n${nodes501}`, { x: 0, y: 0 }, makeId);
  assert.equal(resNodes.doc, null);
  assert.match(resNodes.message, /500 node/i);

  const edges2000 = Array.from({ length: MERMAID_MAX_EDGES }, (_, i) => `N${i % 100} --> N${(i + 1) % 100}`).join('\n');
  assert.ok(importMermaid(base, `flowchart TD\n${edges2000}`, { x: 0, y: 0 }, makeId).doc);

  const edges2001 = Array.from({ length: MERMAID_MAX_EDGES + 1 }, (_, i) => `N${i % 100} --> N${(i + 1) % 100}`).join('\n');
  const resEdges = importMermaid(base, `flowchart TD\n${edges2001}`, { x: 0, y: 0 }, makeId);
  assert.equal(resEdges.doc, null);
  assert.match(resEdges.message, /2000 edge/i);
  // One `&` statement must fail fast instead of building millions of edges first.
  const group = (p) => Array.from({ length: 450 }, (_, i) => p + i).join(' & ');
  const started = Date.now();
  const fan = importMermaid(base, `flowchart TD\n${group('a')} --> ${group('b')}`, { x: 0, y: 0 }, makeId);
  assert.equal(fan.doc, null);
  assert.match(fan.message, /limit/i);
  assert.ok(Date.now() - started < 1000);
}

console.log('board mermaid tests passed');
