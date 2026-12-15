import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalloutIcon } from '../editor/mdx-components';
import { TooltipProvider } from '../../components/ui/tooltip';
import type { RecentWorkspace, RepositoryInfo } from '../../electron.d';
import { DEFAULT_BINDINGS, resolveBindings, type Bindings } from '../editor/keybindings';
import { applyTheme, DEFAULT_APPEARANCE, normalizeAppearance, type Appearance } from '../../lib/theme';
import { builtinManifests } from '../../plugins/builtin/manifests';
import { PluginProvider } from '../../plugins/host';
import SettingsWindow from './SettingsWindow';
import type { PropertiesSettings } from './SettingsPage';

const defaultProperties: PropertiesSettings = { removeEmpty: true, showInReading: true, collapsedByDefault: false };
const bridge = { activeNote: null, noteContent: '', notes: [], notesData: [], openNote: () => {}, createNote: async () => false, refreshNotes: async () => {} };

export default function SettingsApp() {
  const [appearance, setAppearance] = useState<Appearance>(DEFAULT_APPEARANCE);
  const [appearanceReady, setAppearanceReady] = useState(false);
  const [bindings, setBindings] = useState<Bindings>(DEFAULT_BINDINGS);
  const [properties, setProperties] = useState<PropertiesSettings>(defaultProperties);
  const [workspace, setWorkspace] = useState<RepositoryInfo | null>(null);
  const [recents, setRecents] = useState<RecentWorkspace[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const remoteAppearance = useRef<string | null>(null);

  useLayoutEffect(() => { applyTheme(appearance); }, [appearance]);
  useEffect(() => {
    if (!window.electronAPI) { setAppearanceReady(true); return; }
    let cancelled = false;
    void window.electronAPI.settings.get<Appearance>('appearance').then((stored) => {
      if (cancelled) return;
      const next = normalizeAppearance(stored);
      applyTheme(next); setAppearance(next); setAppearanceReady(true);
    });
    void window.electronAPI.settings.get<Bindings>('keybindings').then((stored) => setBindings(resolveBindings(stored)));
    void window.electronAPI.settings.get<Partial<PropertiesSettings>>('properties').then((stored) => { if (stored) setProperties({ ...defaultProperties, ...stored }); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!appearanceReady || !window.electronAPI || remoteAppearance.current === JSON.stringify(appearance)) return;
    void window.electronAPI.settings.set('appearance', appearance).then((result) => {
      if (!result.success) setNotice(`Appearance settings could not be saved, so other windows and the next launch will not use them. ${result.error ?? ''}`.trim());
    });
  }, [appearance, appearanceReady]);
  useEffect(() => window.electronAPI?.settings.onChanged?.((key) => {
    if (key === 'appearance') void window.electronAPI.settings.get<Appearance>('appearance').then((stored) => { const next = normalizeAppearance(stored); remoteAppearance.current = JSON.stringify(next); applyTheme(next); setAppearance(next); });
    if (key === 'keybindings') void window.electronAPI.settings.get<Bindings>('keybindings').then((stored) => setBindings(resolveBindings(stored)));
    if (key === 'properties') void window.electronAPI.settings.get<Partial<PropertiesSettings>>('properties').then((stored) => { if (stored) setProperties({ ...defaultProperties, ...stored }); });
  }), []);
  const reloadRepoState = useCallback(async () => {
    if (!window.electronAPI) return;
    setWorkspace(await window.electronAPI.windowControls.openerWorkspace());
    setRecents(await window.electronAPI.repository.listRecent());
  }, []);
  useEffect(() => {
    if (!window.electronAPI) return;
    void reloadRepoState();
    const unsubscribe = window.electronAPI.repository.onChanged(() => { void window.electronAPI.repository.listRecent().then(setRecents); });
    const refresh = () => { void window.electronAPI.repository.listRecent().then(setRecents).catch(() => {}); };
    window.addEventListener('focus', refresh);
    return () => { unsubscribe(); window.removeEventListener('focus', refresh); };
  }, [reloadRepoState]);
  const switchRepository = useCallback(async (dir: string) => {
    if (!window.electronAPI) return;
    let result: { success: boolean; error?: string };
    try { result = await window.electronAPI.repository.switch(dir); } catch { result = { success: false }; }
    if (!result.success) setNotice(result.error || 'Could not open that workspace.');
    void reloadRepoState();
  }, [reloadRepoState]);

  return <PluginProvider manifests={builtinManifests} bridge={bridge} workspace={null}>
    <TooltipProvider delayDuration={300}>
      <SettingsWindow workspace={workspace} appearance={appearance} onAppearanceChange={(next) => { const normalized = normalizeAppearance(next); applyTheme(normalized); setAppearance(normalized); }}
        bindings={bindings} onBindingsChange={(next) => {
          setBindings(next);
          void window.electronAPI?.settings.set('keybindings', next).then((result) => {
            if (result.success) return;
            setNotice(`Keyboard shortcuts could not be saved. ${result.error ?? ''}`.trim());
            void window.electronAPI.settings.get<Bindings>('keybindings').then((stored) => setBindings(resolveBindings(stored)));
          });
        }}
        properties={properties} onPropertiesChange={(next) => { setProperties(next); void window.electronAPI?.settings.set('properties', next); }}
        recents={recents} onSwitchRepo={switchRepository} onReloadRepos={reloadRepoState}
        notice={notice && <div role="alert" data-callout-kind="error" className="callout absolute left-1/2 top-3 z-50 flex max-w-[min(36rem,calc(100%-2rem))] -translate-x-1/2 items-center gap-2.5 px-3 py-2 text-xs text-[var(--ink)]"><CalloutIcon kind="error" /><span>{notice}</span><button className="interactive min-h-[28px] text-[var(--danger)] hover:text-[var(--ink)]" onClick={() => setNotice(null)}>Dismiss</button></div>} />
    </TooltipProvider>
  </PluginProvider>;
}
