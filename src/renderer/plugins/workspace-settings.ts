import { useCallback, useEffect, useRef, useState } from 'react';
import type { PluginManifest } from './types';
import { knownWorkspaceKeys, resolveWorkspacePlugins, workspaceKey, workspacePluginsKey, type LegacyPlugins, type WorkspacePlugins } from './connectors';
import { platform } from '../lib/platform';

// Version history defaults on so recovery is available before a file is lost.
const DEFAULT_ENABLED = new Set(['version-history', 'graph', 'terminal']);
const LEGACY_KEY = 'plugins';
const LEGACY_WORKSPACES_KEY = 'pluginsLegacyWorkspaces';

export function useWorkspacePlugins(workspace: string | null, manifests: PluginManifest[]) {
  const [state, setState] = useState<WorkspacePlugins>({ enabled: {}, config: {} });
  // Do not expose the previous workspace's state while the new record loads.
  const [loadedKey, setLoadedKey] = useState<string | null | undefined>(undefined);
  const storageKey = workspace ? workspacePluginsKey(workspace, platform) : null;
  const ready = loadedKey === storageKey;
  const stateRef = useRef(state);
  stateRef.current = state;

  // This workspace's plugins, loaded on open and again whenever another window
  // on the same workspace saves them. Another workspace's key is not ours: a
  // plugin switched on over there stays off here.
  useEffect(() => {
    let cancelled = false;
    let latest = 0;
    if (!workspace || !storageKey) {
      setState({ enabled: {}, config: {} });
      setLoadedKey(null);
      return;
    }
    const api = window.electronAPI;
    const load = async (remote: boolean) => {
      const run = ++latest;
      const saved = (await api?.settings.get<WorkspacePlugins>(storageKey)) ?? null;
      let legacy: LegacyPlugins | null = null;
      let legacyWorkspaces: string[] | null = null;
      if (!saved) {
        legacy = (await api?.settings.get<LegacyPlugins>(LEGACY_KEY)) ?? null;
        if (legacy) {
          const known = await api?.settings.get<unknown>(LEGACY_WORKSPACES_KEY);
          if (Array.isArray(known)) legacyWorkspaces = known.filter((k): k is string => typeof k === 'string');
          else {
            // Taken once, the first time any workspace opens after the change.
            // A workspace created later is new, and starts with the defaults.
            legacyWorkspaces = knownWorkspaceKeys(await api?.settings.get<{ current?: string | null; recent?: string[] }>('repositories') ?? null, platform);
            await api?.settings.set(LEGACY_WORKSPACES_KEY, legacyWorkspaces);
          }
        }
      }
      if (cancelled || run !== latest) return;
      // Defaults are applied here, not in isEnabled(): activation and the
      // reactivation key both read state.enabled directly, so a default that
      // lives only in the accessor is invisible to them and the plugin never
      // starts. One source of truth, seeded once.
      const next = resolveWorkspacePlugins(saved, legacy, legacyWorkspaces, workspaceKey(workspace, platform), DEFAULT_ENABLED);
      // A value another window just saved is not saved back from here: that
      // echo could overwrite a newer change made over there.
      if (!saved && !remote) void api?.settings.set(storageKey, next);
      setState(next);
      setLoadedKey(storageKey);
    };
    void load(false);
    const unsubscribe = api?.settings.onChanged?.((key) => { if (key === storageKey) void load(true); });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [workspace, storageKey]);

  const persist = useCallback((next: WorkspacePlugins) => {
    if (!storageKey) return;
    stateRef.current = next;
    setState(next);
    void window.electronAPI?.settings.set(storageKey, next);
  }, [storageKey]);

  const setEnabled = useCallback(
    (id: string, on: boolean) => persist({ ...stateRef.current, enabled: { ...stateRef.current.enabled, [id]: on } }),
    [persist],
  );
  // Per-workspace options are plain settings. A password field never belongs
  // here: secrets are connector settings and go to main's write-only store.
  const setConfig = useCallback(
    (id: string, config: Record<string, string>) => {
      const secretKeys = (manifests.find((m) => m.id === id)?.configSchema ?? []).filter((f) => f.type === 'password').map((f) => f.key);
      const safe = Object.fromEntries(Object.entries(config).filter(([key]) => !secretKeys.includes(key)));
      persist({ ...stateRef.current, config: { ...stateRef.current.config, [id]: safe } });
    },
    [persist, manifests],
  );
  const getConfig = useCallback((id: string) => state.config[id] ?? {}, [state.config]);
  const isEnabled = useCallback((id: string) => state.enabled[id] ?? false, [state.enabled]);

  return { state, stateRef, loadedKey, storageKey, ready, isEnabled, setEnabled, getConfig, setConfig };
}
