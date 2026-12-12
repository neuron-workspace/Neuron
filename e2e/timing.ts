import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface StepTiming {
  flow: string;
  step: string;
  durationMs: number;
  recordedAt: string;
}

const TIMINGS_FILE = resolve(__dirname, '..', 'test-results', 'timings.json');

function loadExisting(): StepTiming[] {
  try {
    const raw = JSON.parse(readFileSync(TIMINGS_FILE, 'utf8'));
    return Array.isArray(raw?.steps) ? raw.steps : [];
  } catch {
    return [];
  }
}

export function recordTiming(flow: string, step: string, durationMs: number): void {
  mkdirSync(dirname(TIMINGS_FILE), { recursive: true });
  const steps = loadExisting();
  steps.push({ flow, step, durationMs: Number(durationMs.toFixed(1)), recordedAt: new Date().toISOString() });
  const slowest = [...steps].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);
  writeFileSync(TIMINGS_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), slowest, steps }, null, 2) + '\n');
}

export async function timeStep<T>(flow: string, step: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await run();
  } finally {
    recordTiming(flow, step, performance.now() - start);
  }
}
