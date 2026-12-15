import { useCallback, useRef, useState } from 'react';
import { DEFAULT_LAYOUT, type WorkbenchLayout } from '../lib/layout';

export function useWorkbenchLayout(setNotice: (notice: string) => void) {
  const [layout, setLayout] = useState<WorkbenchLayout>(DEFAULT_LAYOUT);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const zenPrevRef = useRef<WorkbenchLayout | null>(null);

  const commitLayout = useCallback((next: WorkbenchLayout) => {
    layoutRef.current = next;
    setLayout(next);
    // Zen is never stored, nor the chrome it hid.
    void window.electronAPI?.settings.set('layout', next.zen && zenPrevRef.current ? { ...zenPrevRef.current, zen: false } : next).then((result) => {
      if (!result.success) setNotice(`The layout could not be saved, so the next launch will not restore it. ${result.error ?? ''}`.trim());
    });
  }, [setNotice]);

  const patchLayout = useCallback((patch: Partial<WorkbenchLayout>) => {
    const prev = layoutRef.current;
    let next = { ...prev, ...patch };
    if (patch.zen === true && !prev.zen) {
      zenPrevRef.current = prev;
      next = { ...next, activityBar: false, sidebar: false, leftPanel: false, rightPanel: false, bottomPanel: false };
    } else if (patch.zen === false && prev.zen) {
      next = { ...(zenPrevRef.current ?? DEFAULT_LAYOUT), zen: false };
    }
    commitLayout(next);
  }, [commitLayout]);

  return { layout, setLayout, layoutRef, zenPrevRef, commitLayout, patchLayout };
}
