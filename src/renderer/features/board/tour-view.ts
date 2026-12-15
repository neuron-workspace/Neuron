import type { BoardTourStep } from './model';

type Viewport = Pick<HTMLElement, 'clientWidth' | 'clientHeight'>;
export type BoardView = { pan: { x: number; y: number }; zoom: number };

// Keep the same world point centered when the window or panel size changes.
export function recordStep({ pan, zoom }: BoardView, viewport: Viewport, note: string): BoardTourStep {
  const center = (size: number, offset: number) => Math.max(-1e6, Math.min(1e6, (size / 2 - offset) / zoom));
  return { x: center(viewport.clientWidth, pan.x), y: center(viewport.clientHeight, pan.y), zoom, note };
}

export function stepView({ x, y, zoom }: BoardTourStep, viewport: Viewport): BoardView {
  return { pan: { x: viewport.clientWidth / 2 - x * zoom, y: viewport.clientHeight / 2 - y * zoom }, zoom };
}
