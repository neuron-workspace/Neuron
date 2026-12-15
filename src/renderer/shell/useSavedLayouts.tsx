import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { DEFAULT_LAYOUT, resolveLayout, resolveSavedLayouts, sameLayout, SEED_LAYOUTS, type SavedLayout, type WorkbenchLayout } from '../lib/layout';
import LayoutSwitcher from './LayoutSwitcher';
import type { Setter } from './app-shared';

interface SavedLayoutsDeps {
  layout: WorkbenchLayout;
  layoutRef: MutableRefObject<WorkbenchLayout>;
  zenPrevRef: MutableRefObject<WorkbenchLayout | null>;
  commitLayout: (next: WorkbenchLayout) => void;
  setNotice: Setter<string | null>;
}

export function useSavedLayouts({ layout, layoutRef, zenPrevRef, commitLayout, setNotice }: SavedLayoutsDeps) {
  // Saved layouts: named arrangements to switch between. Structure only; open
  // notes and unsaved edits are untouched by switching.
  const [savedLayouts, setSavedLayouts] = useState<SavedLayout[]>([]);
  const [activeLayoutId, setActiveLayoutId] = useState<string | null>(null);
  useEffect(() => {
    void Promise.all([
      window.electronAPI?.settings.get<unknown>('savedLayouts'),
      window.electronAPI?.settings.get<unknown>('activeLayoutId'),
    ]).then(([stored, active]) => {
      // Seed only a profile that has never had the key; an emptied list stays empty.
      const list = stored == null ? SEED_LAYOUTS : resolveSavedLayouts(stored);
      if (stored == null) void window.electronAPI?.settings.set('savedLayouts', list);
      setSavedLayouts(list);
      setActiveLayoutId(typeof active === 'string' && list.some((l) => l.id === active) ? active : null);
    });
  }, []);
  const layoutsVersion = useRef(0);
  const storeLayouts = (list: SavedLayout[], active: string | null) => {
    const before = { list: savedLayouts, active: activeLayoutId };
    const version = ++layoutsVersion.current;
    setSavedLayouts(list); setActiveLayoutId(active);
    const api = window.electronAPI;
    if (!api) return;
    void Promise.all([api.settings.set('savedLayouts', list), api.settings.set('activeLayoutId', active)]).then((results) => {
      const failed = results.find((result) => !result.success);
      if (!failed) return;
      // Not saved: the switcher goes back to what is, rather than list a layout that is not.
      if (version === layoutsVersion.current) { setSavedLayouts(before.list); setActiveLayoutId(before.active); }
      setNotice(`The layout could not be saved. ${failed.error ?? ''}`.trim());
    });
  };
  const snapshotLayout = (): WorkbenchLayout => ({ ...layoutRef.current, zen: false });
  const applySavedLayout = (id: string) => {
    const saved = savedLayouts.find((l) => l.id === id);
    if (!saved) return;
    zenPrevRef.current = null;
    commitLayout(resolveLayout(saved.layout));
    storeLayouts(savedLayouts, id);
  };
  const activeSavedLayout = savedLayouts.find((l) => l.id === activeLayoutId) ?? null;
  const layoutSwitcher = (
    <LayoutSwitcher layouts={savedLayouts} activeId={activeLayoutId}
      modified={!!activeSavedLayout && !sameLayout(layout, activeSavedLayout.layout)}
      onApply={applySavedLayout}
      onSave={(name) => { const id = 'layout-' + Date.now().toString(36); storeLayouts([...savedLayouts, { id, name, layout: snapshotLayout() }], id); }}
      onUpdate={() => storeLayouts(savedLayouts.map((l) => (l.id === activeLayoutId ? { ...l, layout: snapshotLayout() } : l)), activeLayoutId)}
      onDelete={(id) => storeLayouts(savedLayouts.filter((l) => l.id !== id), null)}
      onReset={() => { zenPrevRef.current = null; commitLayout({ ...DEFAULT_LAYOUT, panels: {}, activePanels: {} }); }} />
  );
  return { savedLayouts, applySavedLayout, layoutSwitcher };
}
