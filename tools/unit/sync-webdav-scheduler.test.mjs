import './helpers/fixed-node.mjs';
import assert from 'node:assert/strict';
import { loadSync } from './sync-test-helpers.mjs';

const { WebDavScheduler } = await loadSync('webdav-scheduler', ['webdav-scheduler']);
let now = 0, nextId = 0;
const pending = new Map();
const timers = {
  setTimeout(fn, ms) { const id = ++nextId; pending.set(id, { fn, at: now + ms }); return id; },
  clearTimeout(id) { pending.delete(id); },
};
const advance = async ms => {
  const end = now + ms;
  while (true) {
    const due = [...pending].sort((a, b) => a[1].at - b[1].at)[0];
    if (!due || due[1].at > end) break;
    now = due[1].at; pending.delete(due[0]); due[1].fn();
    await flush();
  }
  now = end;
};
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
let calls = 0, fail = false, gate;
const events = [];
const scheduler = new WebDavScheduler({ timers, now: () => now, run: async () => { calls++; if (gate) await gate; if (fail) throw new Error('offline'); }, list: async () => [{ path: 'x (conflict, device, date).md' }, { path: 'normal.md' }], onStatus: s => events.push(s) });
scheduler.start(); await flush();
assert.equal(calls, 1);
assert.deepEqual(scheduler.current().conflictFiles, ['x (conflict, device, date).md']);
await advance(15_000); assert.equal(calls, 2);
await advance(29_999); assert.equal(calls, 2);
await advance(1); assert.equal(calls, 3);
scheduler.touch(); await advance(20_000); scheduler.touch(); await advance(29_999); assert.equal(calls, 3);
await advance(1); assert.equal(calls, 4);
scheduler.focus(); await flush(); assert.equal(calls, 5);
let release; gate = new Promise(resolve => { release = resolve; });
const first = scheduler.pass(); await flush();
const second = scheduler.pass(), third = scheduler.pass();
assert.equal(second, third); assert.equal(calls, 6);
release(); gate = undefined; await Promise.all([first, second]); assert.equal(calls, 7);
fail = true; const status = await scheduler.pass(); assert.equal(status.state, 'paused'); assert.equal(status.reason, 'offline');
assert.ok(events.some(s => s.state === 'syncing'));
scheduler.stop(); const count = calls; await advance(1_000_000); scheduler.focus(); scheduler.touch(); await scheduler.pass(); assert.equal(calls, count);

let idleCalls = 0;
const idle = new WebDavScheduler({ timers, now: () => now, run: async () => { idleCalls++; }, list: async () => [], onStatus: () => {} });
idle.start(); await flush();
for (const delay of [15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
  const before = idleCalls; await advance(delay - 1); assert.equal(idleCalls, before); await advance(1); assert.equal(idleCalls, before + 1);
}
idle.stop();
let releaseStopped;
const stoppedEvents = [];
const stopped = new WebDavScheduler({ timers, now: () => now, run: () => new Promise(resolve => { releaseStopped = resolve; }), list: async () => [], onStatus: s => stoppedEvents.push(s) });
stopped.start(); stopped.stop(); releaseStopped(); await flush();
assert.deepEqual(stoppedEvents.map(s => s.state), ['syncing']);
assert.equal(pending.size, 0);
console.log('WebDAV scheduler tests passed');
