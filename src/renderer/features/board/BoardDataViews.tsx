import { useEffect, useMemo, useState, type PointerEvent } from 'react';
import { useExplorer } from '../workspace/explorer-state';
import {
  boardDataTextError,
  cardFromPath,
  chartFromPath,
  filePreviewFrom,
  isBoardDataPath,
  type CardDataResult,
  type ChartDataResult,
  type ChartPoint,
  type FilePreview,
} from './board-data';
import type { BoardObject } from './model';

type LoadState<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; error: string };

function useWorkspaceText(path: string | undefined): LoadState<string> {
  const [state, setState] = useState<LoadState<string>>({ status: 'loading' });
  useEffect(() => {
    if (!path) { setState({ status: 'error', error: 'No source file.' }); return; }
    const api = window.electronAPI;
    if (!api?.readNote) { setState({ status: 'error', error: 'File reading is unavailable.' }); return; }
    let alive = true;
    let seq = 0;
    const load = () => {
      const mine = ++seq;
      void api.readNote(path).then((text) => {
        if (!alive || mine !== seq) return;
        const err = boardDataTextError(text);
        setState(err ? { status: 'error', error: err } : { status: 'ready', value: text });
      }).catch((error: unknown) => {
        if (!alive || mine !== seq) return;
        setState({ status: 'error', error: error instanceof Error ? error.message : String(error) });
      });
    };
    load();
    const off = api.onNotesChanged?.((_event, changed) => {
      if (changed === path || path.startsWith(changed + '/')) load();
    });
    return () => { alive = false; off?.(); };
  }, [path]);
  return state;
}

function Placeholder({ children }: { children: string }) {
  return <span className="block w-full truncate text-center text-xs text-[var(--ink-muted)]" role="status">{children}</span>;
}

function ChartSvg({ kind, points }: { kind: 'bar' | 'line' | 'pie'; points: ChartPoint[] }) {
  if (!points.length) return <Placeholder>No numeric values in Y column.</Placeholder>;
  const max = Math.max(...points.map((p) => p.value), 0) || 1;
  if (kind === 'bar') {
    const n = points.length;
    const gap = 2;
    const barW = Math.max(2, (100 - gap * (n + 1)) / n);
    return (
      <svg viewBox="0 0 100 60" preserveAspectRatio="none" className="h-full w-full" aria-hidden data-board-chart="bar">
        {points.map((p, i) => {
          const h = Math.max(1, (Math.max(0, p.value) / max) * 52);
          const x = gap + i * (barW + gap);
          return <rect key={i} data-bar x={x} y={58 - h} width={barW} height={h} fill="var(--accent)" rx={0.5}><title>{`${p.label}: ${p.value}`}</title></rect>;
        })}
      </svg>
    );
  }
  if (kind === 'line') {
    const n = points.length;
    const xAt = (i: number) => (n === 1 ? 50 : (i / (n - 1)) * 96 + 2);
    const yAt = (v: number) => 56 - (Math.max(0, v) / max) * 50;
    const d = points.map((p, i) => `${i ? 'L' : 'M'}${xAt(i).toFixed(1)},${yAt(p.value).toFixed(1)}`).join(' ');
    return (
      <svg viewBox="0 0 100 60" preserveAspectRatio="none" className="h-full w-full" aria-hidden data-board-chart="line">
        <path d={d} fill="none" stroke="var(--accent)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
        {points.map((p, i) => <circle key={i} data-point cx={xAt(i)} cy={yAt(p.value)} r={1.2} fill="var(--accent)"><title>{`${p.label}: ${p.value}`}</title></circle>)}
      </svg>
    );
  }
  const slices = points.filter((p) => p.value > 0);
  const total = slices.reduce((sum, p) => sum + p.value, 0) || 1;
  let angle = -Math.PI / 2;
  const r = 28;
  const cx = 50;
  const cy = 30;
  const pt = (a: number) => `${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`;
  return (
    <svg viewBox="0 0 100 60" className="h-full w-full" aria-hidden data-board-chart="pie">
      {slices.length === 1
        ? <circle data-slice cx={cx} cy={cy} r={r} fill="var(--accent)"><title>{`${slices[0].label}: ${slices[0].value}`}</title></circle>
        : slices.map((p, i) => {
          const sweep = (p.value / total) * Math.PI * 2;
          const start = angle;
          angle += sweep;
          const fill = `color-mix(in srgb, var(--accent) ${Math.max(28, 100 - i * 14)}%, var(--canvas))`;
          return <path key={i} data-slice d={`M${cx},${cy} L${pt(start)} A${r},${r} 0 ${sweep > Math.PI ? 1 : 0} 1 ${pt(angle)} Z`} fill={fill} stroke="var(--surface)" strokeWidth={0.5}><title>{`${p.label}: ${p.value}`}</title></path>;
        })}
    </svg>
  );
}

export function BoardChartView({ object }: { object: BoardObject }) {
  const path = String(object.path ?? '');
  const loaded = useWorkspaceText(path);
  const result: ChartDataResult | null = useMemo(() => {
    if (loaded.status !== 'ready') return null;
    return chartFromPath(path, loaded.value, String(object.xColumn ?? ''), String(object.yColumn ?? ''), object.table ? String(object.table) : undefined);
  }, [loaded, path, object.xColumn, object.yColumn, object.table]);
  if (loaded.status === 'loading') return <Placeholder>Loading…</Placeholder>;
  if (loaded.status === 'error') return <Placeholder>{loaded.error}</Placeholder>;
  if (!result) return <Placeholder>Loading…</Placeholder>;
  if (!result.ok) return <Placeholder>{result.error}</Placeholder>;
  const kind = object.chart === 'line' || object.chart === 'pie' ? object.chart : 'bar';
  return (
    <div className="flex h-full w-full min-h-0 flex-col gap-1 overflow-hidden" data-board-chart-view>
      <div className="min-h-0 flex-1">{<ChartSvg kind={kind} points={result.points} />}</div>
      {result.truncated && <span className="text-[10px] text-[var(--ink-muted)]" role="status">Showing first {result.points.length} points</span>}
    </div>
  );
}

export function BoardCardView({ object }: { object: BoardObject }) {
  const path = String(object.path ?? '');
  const loaded = useWorkspaceText(path);
  const fields = object.fields as string[] | undefined;
  const result: CardDataResult | null = useMemo(() => {
    if (loaded.status !== 'ready') return null;
    return cardFromPath(path, loaded.value, String(object.rowKey ?? ''), fields, object.table ? String(object.table) : undefined);
  }, [loaded, path, object.rowKey, fields, object.table]);
  if (loaded.status === 'loading') return <Placeholder>Loading…</Placeholder>;
  if (loaded.status === 'error') return <Placeholder>{loaded.error}</Placeholder>;
  if (!result) return <Placeholder>Loading…</Placeholder>;
  if (!result.ok) return <Placeholder>{result.error}</Placeholder>;
  return (
    <div className="flex h-full w-full min-h-0 flex-col gap-1 overflow-auto text-left text-xs" data-board-card-view>
      {result.fields.map((field) => (
        <div key={field.label} className="min-w-0">
          <div className="truncate text-[var(--ink-muted)]">{field.label}</div>
          <div className="truncate">{field.value}</div>
        </div>
      ))}
    </div>
  );
}

export function BoardFilePreview({ object, missing }: { object: BoardObject; missing: boolean }) {
  const path = String(object.path ?? '');
  const title = String(object.title ?? path);
  const needsBody = /\.(md|mdx|csv|db)$/i.test(path);
  const loaded = useWorkspaceText(needsBody && !missing ? path : undefined);
  const preview: FilePreview = useMemo(() => {
    if (missing) return { kind: 'error', message: 'File not found' };
    if (!needsBody) return filePreviewFrom(path, '', title);
    if (loaded.status === 'loading') return { kind: 'plain', title: 'Loading…' };
    if (loaded.status === 'error') return { kind: 'error', message: loaded.error };
    return filePreviewFrom(path, loaded.value, title);
  }, [missing, needsBody, loaded, path, title]);

  if (preview.kind === 'image') {
    return (
      <div className="flex h-full w-full min-h-0 flex-col gap-1 overflow-hidden">
        <span className="truncate text-xs" title={path}>{title}</span>
        <img className="min-h-0 w-full flex-1 object-contain" src={window.electronAPI.fileUrl(path)} alt={title} draggable={false} />
      </div>
    );
  }
  if (preview.kind === 'markdown') {
    return (
      <div className="flex h-full w-full min-h-0 flex-col gap-1 overflow-hidden text-left">
        <span className="truncate text-xs font-medium" title={path}>{title}</span>
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap text-[11px] leading-snug" data-board-file-preview="md">{preview.lines.join('\n')}</pre>
      </div>
    );
  }
  if (preview.kind === 'table') {
    return (
      <div className="flex h-full w-full flex-col justify-center gap-1 text-left">
        <span className="truncate text-xs font-medium" title={path}>{title}</span>
        <span className="text-xs text-[var(--ink-muted)]" data-board-file-preview="table">{preview.rows} rows · {preview.columns} columns</span>
      </div>
    );
  }
  if (preview.kind === 'error') {
    return <span className="truncate" title={path}>{preview.message}</span>;
  }
  return <span className="truncate" title={path}>{preview.title}</span>;
}

/** Context-toolbar fields for chart/card source binding. */
export function BoardDataInspector({
  object,
  patch,
}: {
  object: BoardObject;
  patch: (id: string, fields: Record<string, unknown>) => void;
}) {
  const explorer = useExplorer();
  const paths = useMemo(() => {
    const all = [...(explorer?.paths ?? []), ...(explorer?.otherFiles ?? []), ...Object.keys(explorer?.fileInfo ?? {})];
    return all.filter(isBoardDataPath).sort();
  }, [explorer?.paths, explorer?.otherFiles, explorer?.fileInfo]);
  const stop = (e: PointerEvent) => e.stopPropagation();

  if (object.type === 'chart') {
    return (
      <span className="flex flex-wrap items-center gap-1" data-board-data-inspector="chart" onPointerDown={stop}>
        <label>Source <select aria-label="Chart source" value={String(object.path ?? '')} onChange={(e) => patch(object.id, { path: e.target.value })}>
          {!paths.includes(String(object.path ?? '')) && <option value={String(object.path ?? '')}>{String(object.path ?? '')}</option>}
          {paths.map((p) => <option key={p} value={p}>{p}</option>)}
        </select></label>
        <label>Kind <select aria-label="Chart kind" value={String(object.chart ?? 'bar')} onChange={(e) => patch(object.id, { chart: e.target.value })}>
          <option value="bar">bar</option><option value="line">line</option><option value="pie">pie</option>
        </select></label>
        <label>X <input aria-label="Chart X column" className="board-number" style={{ width: 72 }} defaultValue={String(object.xColumn ?? '')} key={object.id + ':x:' + String(object.xColumn)} onBlur={(e) => patch(object.id, { xColumn: e.target.value.slice(0, 256) || 'x' })} /></label>
        <label>Y <input aria-label="Chart Y column" className="board-number" style={{ width: 72 }} defaultValue={String(object.yColumn ?? '')} key={object.id + ':y:' + String(object.yColumn)} onBlur={(e) => patch(object.id, { yColumn: e.target.value.slice(0, 256) || 'y' })} /></label>
      </span>
    );
  }
  if (object.type === 'card') {
    return (
      <span className="flex flex-wrap items-center gap-1" data-board-data-inspector="card" onPointerDown={stop}>
        <label>Source <select aria-label="Card source" value={String(object.path ?? '')} onChange={(e) => patch(object.id, { path: e.target.value })}>
          {!paths.includes(String(object.path ?? '')) && <option value={String(object.path ?? '')}>{String(object.path ?? '')}</option>}
          {paths.map((p) => <option key={p} value={p}>{p}</option>)}
        </select></label>
        <label>Row <input aria-label="Card row key" className="board-number" style={{ width: 88 }} defaultValue={String(object.rowKey ?? '')} key={object.id + ':row:' + String(object.rowKey)} onBlur={(e) => patch(object.id, { rowKey: e.target.value.slice(0, 256) || '1' })} /></label>
      </span>
    );
  }
  return null;
}
