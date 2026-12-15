import { build } from 'esbuild';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/main/sync/conflicts.ts';",
      "export { deriveSyncIndicator } from './src/shared/sync-status.ts';",
      "export { WriteJournal } from './src/main/journal.ts';",
      "export { createSaveQueue } from './src/main/save-file.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});

const mod = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const {
  isConflictCopy,
  groupConflicts,
  diffTextLines,
  compareWorkspaceConflict,
  keepConflictVersion,
  keepOriginalVersion,
  deriveSyncIndicator,
  WriteJournal,
  createSaveQueue,
} = mod;

// 1. Conflict copy predicate and grouping to originals (including Recovered copies)
{
  assert.equal(isConflictCopy('.neuron/activity (1).jsonl'), false);
  assert.equal(isConflictCopy('notes/Plan (conflict, MacBook, 2026-12-15 a1b2c3d4).md'), true);
  assert.equal(isConflictCopy('notes/Plan (conflict Phone 2026-12-15T10-00-00-000Z) (1).md'), true);

  const unsafePath = 'CON.md';
  const recHash = crypto.createHash('sha256').update(unsafePath, 'utf8').digest('hex').slice(0, 12);
  const trackedPath = 'folder/Excluded Note.md';
  const matchedRecHash = crypto.createHash('sha256').update(trackedPath, 'utf8').digest('hex').slice(0, 12);

  const files = [
    'notes/Plan.md',
    'notes/Plan (conflict, MacBook, 2026-12-15 a1b2c3d4).md',
    'notes/Plan (conflict Phone 2026-12-15T10-00-00-000Z) (1).md',
    'notes/Very Long Note Title That Exceeds Twenty Four Characters.md',
    'notes/Very Long Note Title Tha (conflict, Desktop, incoming 0123456789abcdef).md',
    'Deleted (conflict, Tablet, 2026-12-15 99aabbcc).md',
    `Recovered ${recHash} (conflict, MacBook, 2026-12-15 11112222).md`,
    `Recovered ${recHash} (conflict, device, 2026-12-15 33334444).bin`,
    trackedPath,
    `Recovered ${matchedRecHash} (conflict, Desktop, 2026-12-15 55556666).md`,
  ];

  const groups = groupConflicts(files, {
    'notes/Plan (conflict, MacBook, 2026-12-15 a1b2c3d4).md': { size: 42, modified: 1000 },
  });
  const byKey = new Map(groups.map((g) => [g.key, g]));

  const plan = byKey.get('notes/Plan.md');
  assert.ok(plan);
  assert.equal(plan.originalExists, true);
  assert.equal(plan.copies.length, 2);
  assert.equal(plan.copies.find((c) => c.path.includes('MacBook')).size, 42);

  const longTitle = byKey.get('notes/Very Long Note Title That Exceeds Twenty Four Characters.md');
  assert.ok(longTitle, 'matches truncated mirror stem back to original');
  assert.equal(longTitle.originalExists, true);
  assert.equal(longTitle.copies.length, 1);

  const deleted = byKey.get('Deleted.md');
  assert.ok(deleted);
  assert.equal(deleted.originalExists, false);

  const recGroup = byKey.get(`Recovered ${recHash}`);
  assert.ok(recGroup, 'Recovered unsafe copies group together');
  assert.equal(recGroup.original, null);
  assert.equal(recGroup.recovered, true);
  assert.equal(recGroup.copies.length, 2);

  const matchedRec = byKey.get(trackedPath);
  assert.ok(matchedRec, 'Recovered copy with matching hash groups under its original');
  assert.equal(matchedRec.originalExists, true);
  assert.equal(matchedRec.recovered, true);
  assert.equal(matchedRec.copies.length, 1);
}

// 2. Side-by-side text diff
{
  const rows = diffTextLines('a\nb\nc', 'a\nb2\nc\nd');
  assert.deepEqual(rows.map((r) => [r.kind, r.leftText, r.rightText]), [
    ['same', 'a', 'a'],
    ['changed', 'b', 'b2'],
    ['same', 'c', 'c'],
    ['added', '', 'd'],
  ]);
}

// 3. Status bar indicator states and 3x interval staleness
{
  const fmt = (ms) => `T${ms}`;
  assert.equal(deriveSyncIndicator({ state: null, lastSuccessAt: null, scheduleMs: 0 }, 1000, fmt), null);
  assert.deepEqual(deriveSyncIndicator({ state: 'idle', lastSuccessAt: 1000, scheduleMs: 60_000 }, 10_000, fmt), { kind: 'synced', label: 'Synced' });
  assert.deepEqual(deriveSyncIndicator({ state: 'syncing', lastSuccessAt: 1000, scheduleMs: 60_000 }, 500_000, fmt), { kind: 'syncing', label: 'Syncing' });
  assert.deepEqual(deriveSyncIndicator({ state: 'idle', lastSuccessAt: 1000, scheduleMs: 60_000 }, 1000 + 180_001, fmt), { kind: 'not-synced', label: 'Not synced since T1000' });
  assert.deepEqual(deriveSyncIndicator({ state: 'paused', lastSuccessAt: 1000, scheduleMs: 60_000 }, 500_000, fmt), { kind: 'paused', label: 'Paused' });
  assert.deepEqual(deriveSyncIndicator({ state: 'alarm', lastSuccessAt: 1000, scheduleMs: 60_000 }, 500_000, fmt), { kind: 'error', label: 'Error' });
  assert.deepEqual(deriveSyncIndicator({ state: 'approval-required', lastSuccessAt: 1000, scheduleMs: 60_000 }, 500_000, fmt), { kind: 'error', label: 'Error' });
}

// 4. Keep this version & Keep original flows with WriteJournal and OS trash
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neuron-conflicts-unit-'));
  try {
    const ws = path.join(tmp, 'ws');
    const ud = path.join(tmp, 'ud');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(ud, { recursive: true });

    const orig = 'Note.md';
    const copyA = 'Note (conflict, Phone, 2026-12-15 11112222).md';
    const copyB = 'Note (conflict, Tablet, 2026-12-15 33334444).md';
    const rec = 'Recovered 001122334455 (conflict, Laptop, 2026-12-15 55556666).md';
    fs.writeFileSync(path.join(ws, orig), 'line 1\noriginal line 2\n', 'utf8');
    fs.writeFileSync(path.join(ws, copyA), 'line 1\nphone line 2\n', 'utf8');
    fs.writeFileSync(path.join(ws, copyB), 'line 1\ntablet line 2\n', 'utf8');
    fs.writeFileSync(path.join(ws, rec), 'recovered content\n', 'utf8');

    const cmp = await compareWorkspaceConflict(ws, copyA);
    assert.equal(cmp.original, orig);
    assert.equal(cmp.originalExists, true);
    assert.ok(cmp.rows.some((r) => r.kind === 'changed' && r.leftText === 'original line 2' && r.rightText === 'phone line 2'));

    const trashed = [];
    const journal = new WriteJournal(ud);
    const deps = {
      root: ws,
      queue: createSaveQueue(),
      capturePreImage: (root, file, op, opts) => journal.capturePreImage(root, file, op, opts),
      trash: async (file) => {
        trashed.push(file);
        fs.unlinkSync(file);
      },
    };

    // Keep this version replaces original and trashes copyA
    const kept = await keepConflictVersion(deps, copyA);
    assert.deepEqual(kept, { original: orig, copy: copyA });
    assert.equal(fs.readFileSync(path.join(ws, orig), 'utf8'), 'line 1\nphone line 2\n');
    assert.equal(fs.existsSync(path.join(ws, copyA)), false);
    assert.deepEqual(trashed, [path.join(ws, copyA)]);

    // Journal captured the displaced original so it remains recoverable
    const entries = journal.list(ws);
    assert.ok(entries.some((e) => e.relativePath === orig && e.operation === 'overwrite'));
    assert.ok(entries.some((e) => e.relativePath === copyA && e.operation === 'delete'));

    // Keep original leaves Note.md untouched and trashes copyB
    const keptOrig = await keepOriginalVersion(deps, copyB);
    assert.deepEqual(keptOrig, { original: orig, copy: copyB });
    assert.equal(fs.readFileSync(path.join(ws, orig), 'utf8'), 'line 1\nphone line 2\n');
    assert.equal(fs.existsSync(path.join(ws, copyB)), false);
    assert.deepEqual(trashed, [path.join(ws, copyA), path.join(ws, copyB)]);

    // Refuses raw non-conflict path and unsafe recovered keep-copy
    await assert.rejects(() => keepConflictVersion(deps, orig), /no longer available/);
    await assert.rejects(() => keepOriginalVersion(deps, orig), /no longer available/);
    await assert.rejects(() => keepConflictVersion(deps, rec), /no safe original path/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('sync-conflicts: all checks passed');
