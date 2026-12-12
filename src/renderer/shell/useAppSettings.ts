import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_BINDINGS, resolveBindings, type Bindings } from '../features/editor/keybindings';
import { resolveLayout, type WorkbenchLayout } from '../lib/layout';
import { applyTheme, DEFAULT_APPEARANCE, normalizeAppearance, type Appearance } from '../lib/theme';
import { DEFAULT_PROPERTIES_SETTINGS, type PropertiesSettings, type Setter } from './app-shared';

/** The settings this window reads from the settings bridge: layout, properties, appearance and keybindings. */
export function useAppSettings({ setLayout, setNotice }: { setLayout: Setter<WorkbenchLayout>; setNotice: Setter<string | null> }) {
  const [appearance, setAppearance] = useState<Appearance>(DEFAULT_APPEARANCE);
  const [appearanceReady, setAppearanceReady] = useState(false);
  const [bindings, setBindings] = useState<Bindings>(DEFAULT_BINDINGS);
  const [propsSettings, setPropsSettings] = useState<PropertiesSettings>(DEFAULT_PROPERTIES_SETTINGS);
  const [wide, setWide] = useState(true);

  // The workspace's starting arrangement waits for this, or the stored layout
  // arriving afterwards would replace it.
  const [layoutReady, setLayoutReady] = useState(!window.electronAPI);
  useEffect(() => {
    void window.electronAPI?.settings.get<Partial<WorkbenchLayout>>('layout').then((stored) => {
      if (stored) setLayout(resolveLayout(stored));
      setLayoutReady(true);
    }).catch(() => setLayoutReady(true));
    void window.electronAPI?.settings.get<Partial<PropertiesSettings>>('properties').then((stored) => {
      if (stored) setPropsSettings({ ...DEFAULT_PROPERTIES_SETTINGS, ...stored });
    });
  }, []);

  const remoteAppearance = useRef<string | null>(null);
  // Another window changed a shared setting: take the new value.
  useEffect(() => window.electronAPI?.settings.onChanged?.((key) => {
    if (key === 'appearance') void window.electronAPI.settings.get<Appearance>('appearance').then((stored) => { const next = normalizeAppearance(stored); remoteAppearance.current = JSON.stringify(next); applyTheme(next); setAppearance(next); });
    if (key === 'keybindings') void window.electronAPI.settings.get<Bindings>('keybindings').then((stored) => setBindings(resolveBindings(stored)));
    if (key === 'properties') void window.electronAPI.settings.get<Partial<PropertiesSettings>>('properties').then((stored) => { if (stored) setPropsSettings({ ...DEFAULT_PROPERTIES_SETTINGS, ...stored }); });
  }), []);

  // --- Appearance -----------------------------------------------------------
  useLayoutEffect(() => {
    applyTheme(appearance);
  }, [appearance]);

  useEffect(() => {
    if (!window.electronAPI) { setAppearanceReady(true); return; }
    let cancelled = false;
    (async () => {
      const stored = await window.electronAPI?.settings.get<Appearance>('appearance');
      if (cancelled) return;
      const next = normalizeAppearance(stored);
      applyTheme(next);
      setAppearance(next);
      setAppearanceReady(true);
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!appearanceReady || !window.electronAPI) return;
    // A theme another window chose is already saved. Saving it again from here
    // would echo back and could overwrite a newer choice made over there.
    if (remoteAppearance.current === JSON.stringify(appearance)) return;
    void window.electronAPI.settings.set('appearance', appearance).then((result) => {
      // Shown in this window, not saved: say so rather than let it look kept.
      if (!result.success) setNotice(`Appearance settings could not be saved, so other windows and the next launch will not use them. ${result.error ?? ''}`.trim());
    });
  }, [appearance, appearanceReady]);

  // --- Responsive (raw split collapses to tabs when narrow) -----------------
  // Panels are user-resizable, so responsive mode only needs the viewport width.
  useEffect(() => {
    const compute = () => setWide(window.innerWidth >= 1100);
    compute();
    window.addEventListener('resize', compute);
    return () => window.removeEventListener('resize', compute);
  }, []);

  // Load configurable keybindings once.
  useEffect(() => {
    if (!window.electronAPI) return;
    void window.electronAPI.settings.get<Bindings>('keybindings').then((stored) => setBindings(resolveBindings(stored)));
  }, []);

  return { appearance, bindings, propsSettings, wide, layoutReady };
}
