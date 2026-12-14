import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import type { HostRuntime, PluginManifest, PluginModule } from './types';
import { activatePlugins, type RegisteredCommand, type RegisteredPanel } from './activate';
import {
  connectorsOf, connectorStatus as statusOf, migrateConnectorValues, secretFields,
  type Connector, type ConnectorSecrets, type ConnectorStatus, type ConnectorValues, type LegacyPlugins,
} from './connectors';
import { useWorkspacePlugins } from './workspace-settings';

/** The global record from before plugins were per workspace. Read for migration, never deleted. */
const LEGACY_KEY = 'plugins';
/** Non-secret connector settings, by connector id. Secrets are in main's write-only store. */
const CONNECTORS_KEY = 'connectors';

interface AppBridge {
  activeNote: string | null;
  noteContent: string;
  notes: string[];
  notesData: { path: string; content: string }[];
  openNote: (path: string) => void;
  createNote: (relativePath: string, content?: string) => Promise<boolean>;
  refreshNotes: () => Promise<void>;
}

interface PluginContextValue {
  plugins: PluginManifest[];
  panels: RegisteredPanel[];
  commands: RegisteredCommand[];
  mdxComponents: Record<string, ComponentType<Record<string, unknown>>>;
  /** The folder whose plugins these are, or null in a window with no workspace. */
  workspace: string | null;
  isEnabled: (id: string) => boolean;
  setEnabled: (id: string, on: boolean) => void;
  /** This workspace's own options for a plugin with no connector. */
  getConfig: (id: string) => Record<string, string>;
  setConfig: (id: string, config: Record<string, string>) => void;
  connectors: Connector[];
  connectorOf: (pluginId: string) => Connector | null;
  connectorValues: (id: string) => Record<string, string>;
  /** Which secret fields are saved. The values never come back. */
  savedSecrets: (id: string) => Record<string, boolean>;
  /** Configured when saved; Connected once a call through it has succeeded in this window. */
  connectorStatus: (id: string) => ConnectorStatus;
  saveConnector: (id: string, values: Record<string, string>) => Promise<void>;
  disconnect: (id: string) => Promise<void>;
  runtimeFor: (pluginId: string) => HostRuntime;
  ready: boolean;
  /** The enabled plugins have registered their panels at least once. */
  panelsReady: boolean;
}

const PluginContext = createContext<PluginContextValue | null>(null);
const emptyCatalog: PluginModule[] = [];

type ProviderProps = { bridge: AppBridge; children: React.ReactNode } & (
  | { catalog: PluginModule[]; workspace: string | null; manifests?: never }
  | { manifests: PluginManifest[]; workspace: null; catalog?: never }
);

export function PluginProvider({ catalog = emptyCatalog, manifests: manifestData, bridge, workspace, children }: ProviderProps) {
  const [panelsKey, setPanelsKey] = useState<string | null | undefined>(undefined);
  const [panels, setPanels] = useState<RegisteredPanel[]>([]);
  const [commands, setCommands] = useState<RegisteredCommand[]>([]);
  const [mdxComponents, setMdxComponents] = useState<Record<string, ComponentType<Record<string, unknown>>>>({});
  const [values, setValues] = useState<ConnectorValues>({});
  const [secrets, setSecrets] = useState<ConnectorSecrets>({});
  // Connectors whose last call in this window succeeded: what "Connected" means.
  // Kept here only; a saved key is never decrypted to show a status (D43.5).
  const [succeeded, setSucceeded] = useState<Record<string, boolean>>({});
  const callEnded = useCallback((id: string, ok: boolean) => {
    setSucceeded((current) => (!!current[id] === ok ? current : { ...current, [id]: ok }));
  }, []);

  const manifests = useMemo(() => manifestData ?? catalog.map((p) => p.manifest), [catalog, manifestData]);
  const connectors = useMemo(() => connectorsOf(manifests), [manifests]);
  const { state, stateRef, loadedKey, storageKey, ready, isEnabled, setEnabled, getConfig, setConfig } = useWorkspacePlugins(workspace, manifests);
  const panelsReady = ready && panelsKey === storageKey;

  // Keep the latest app bridge in a ref so plugin runtimes always read live state.
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const valuesRef = useRef(values);
  valuesRef.current = values;

  const loadSecretFlags = useCallback(async () => {
    const api = window.electronAPI;
    const flags: ConnectorSecrets = {};
    for (const connector of connectors) {
      flags[connector.id] = {};
      for (const field of secretFields(connector.fields)) {
        flags[connector.id][field.key] = Boolean(await api?.settings.hasSecret(connector.id, field.key));
      }
    }
    return flags;
  }, [connectors]);

  // Only Settings gets manifest data without a plugin catalog. It migrates
  // legacy connectors and broadcasts the saved key to workspace windows.
  useEffect(() => {
    let cancelled = false;
    const api = window.electronAPI;
    if (!api) return;
    const load = async (remote: boolean) => {
      let stored = await api.settings.get<ConnectorValues>(CONNECTORS_KEY);
      if (stored == null && !remote) {
        const legacy = await api.settings.get<LegacyPlugins>(LEGACY_KEY);
        if (cancelled) return;
        // Main migrates and redacts legacy secrets before any window opens.
        const { values } = migrateConnectorValues(legacy?.config, manifests);
        if (manifestData) {
          stored = values;
          await api.settings.set(CONNECTORS_KEY, stored);
        } else if (Object.keys(values).length) {
          void api.windowControls.openPage('connectors');
        }
      }
      const flags = await loadSecretFlags();
      if (cancelled) return;
      setValues(stored && typeof stored === 'object' ? stored : {});
      setSecrets(flags);
      // Changed in another window: a key that worked here may have been replaced.
      if (remote) setSucceeded({});
    };
    void load(false);
    const unsubscribe = api.settings.onChanged?.((key) => { if (key === CONNECTORS_KEY) void load(true); });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [manifestData, manifests, loadSecretFlags]);

  const connectorOf = useCallback(
    (pluginId: string) => {
      const id = manifests.find((m) => m.id === pluginId)?.connector?.id;
      return connectors.find((c) => c.id === id) ?? null;
    },
    [manifests, connectors],
  );
  const connectorValues = useCallback((id: string) => values[id] ?? {}, [values]);
  const savedSecrets = useCallback((id: string) => secrets[id] ?? {}, [secrets]);
  const connectorStatus = useCallback(
    (id: string) => statusOf(connectors.find((c) => c.id === id)?.fields ?? [], values[id], secrets[id], succeeded[id]),
    [connectors, values, secrets, succeeded],
  );

  const saveConnector = useCallback(async (id: string, input: Record<string, string>) => {
    const connector = connectors.find((c) => c.id === id);
    const api = window.electronAPI;
    if (!connector || !api) return;
    const plain: Record<string, string> = {};
    for (const field of connector.fields) {
      const value = input[field.key] ?? '';
      // An empty secret field means "keep what is saved": it is never shown,
      // so leaving it empty cannot be a request to clear it.
      if (field.type === 'password') {
        if (value) {
          const result = await api.settings.setSecret(id, field.key, value);
          if (!result.success) throw new Error(result.error ?? 'Could not save the key.');
        }
      }
      else if (value.trim()) plain[field.key] = value.trim();
    }
    const next = { ...valuesRef.current, [id]: plain };
    setValues(next);
    // Changed settings have not been tried yet.
    callEnded(id, false);
    await api.settings.set(CONNECTORS_KEY, next);
    setSecrets(await loadSecretFlags());
  }, [connectors, loadSecretFlags, callEnded]);

  const disconnect = useCallback(async (id: string) => {
    const connector = connectors.find((c) => c.id === id);
    const api = window.electronAPI;
    if (!connector || !api) return;
    for (const field of secretFields(connector.fields)) await api.settings.setSecret(id, field.key, '');
    const next = { ...valuesRef.current };
    delete next[id];
    setValues(next);
    callEnded(id, false);
    await api.settings.set(CONNECTORS_KEY, next);
    setSecrets(await loadSecretFlags());
  }, [connectors, loadSecretFlags, callEnded]);

  const runtimeFor = useCallback((pluginId: string): HostRuntime => {
    const b = bridgeRef.current;
    const manifest = manifests.find((m) => m.id === pluginId);
    const name = manifest?.name ?? pluginId;
    const connectorId = manifest?.connector?.id;
    const api = window.electronAPI;
    // Checked at call time: a panel rendered while the plugin was on keeps its
    // runtime after the plugin is switched off in this workspace.
    const refusal = () => (stateRef.current.enabled[pluginId] ? null : `${name} is not enabled in this workspace. Turn it on in Workspace settings.`);
    return {
      activeNote: b.activeNote,
      noteContent: b.noteContent,
      notes: b.notes,
      notesData: b.notesData,
      openNote: b.openNote,
      createNote: b.createNote,
      refreshNotes: b.refreshNotes,
      config: { ...(connectorId ? valuesRef.current[connectorId] : {}), ...stateRef.current.config[pluginId] },
      ai: {
        complete: async (request) => {
          const refused = refusal();
          if (refused) return { success: false, error: refused };
          // A plugin reaches only the connector it declares, never another one
          // that happens to be set up.
          if (!connectorId || request.provider !== connectorId) return { success: false, error: `${name} does not use ${request.provider}.` };
          const result = await api.ai.complete(request);
          callEnded(connectorId, result.success === true);
          return result;
        },
      },
      net: {
        request: async (request) => {
          const refused = refusal();
          return refused ? { success: false, error: refused } : api.net.request(request);
        },
      },
      terminal: api.terminal,
      storage: {
        get: <T,>(key: string) => api.settings.get<T>(`pluginstore:${pluginId}:${key}`),
        set: async (key: string, value: unknown) => {
          await api.settings.set(`pluginstore:${pluginId}:${key}`, value);
        },
      },
    };
  }, [manifests, callEnded]);

  // (Re)activate enabled plugins when the enabled set changes. We intentionally
  // depend only on which plugins are enabled — not on note state — so panels
  // stay mounted while the user edits.
  const enabledKey = catalog
    .filter((p) => state.enabled[p.manifest.id])
    .map((p) => p.manifest.id)
    .join(',');

  useEffect(() => {
    if (!ready) return;
    const { panels: nextPanels, commands: nextCommands, mdxComponents: nextMdx, cleanups } = activatePlugins(catalog, state.enabled);

    setPanels(nextPanels);
    setPanelsKey(loadedKey);
    setCommands(nextCommands);
    setMdxComponents(nextMdx);

    return () => cleanups.forEach((fn) => fn());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledKey, ready, loadedKey]);

  const value = useMemo<PluginContextValue>(
    () => ({
      plugins: manifests,
      panels,
      commands,
      mdxComponents,
      workspace,
      isEnabled,
      setEnabled,
      getConfig,
      setConfig,
      connectors,
      connectorOf,
      connectorValues,
      savedSecrets,
      connectorStatus,
      saveConnector,
      disconnect,
      runtimeFor,
      ready,
      panelsReady,
    }),
    [manifests, panels, commands, mdxComponents, workspace, isEnabled, setEnabled, getConfig, setConfig, connectors, connectorOf,
      connectorValues, savedSecrets, connectorStatus, saveConnector, disconnect, runtimeFor, ready, panelsReady],
  );

  return <PluginContext.Provider value={value}>{children}</PluginContext.Provider>;
}

export function usePlugins(): PluginContextValue {
  const ctx = useContext(PluginContext);
  if (!ctx) throw new Error('usePlugins must be used within a PluginProvider');
  return ctx;
}

/** Edit a workspace's plugin settings without starting its plugins in this window. */
export function WorkspacePluginSettings({ workspace, children }: { workspace: string; children: React.ReactNode }) {
  const parent = usePlugins();
  const settings = useWorkspacePlugins(workspace, parent.plugins);
  if (!settings.ready) return <p>Loading plugins?</p>;
  return <PluginContext.Provider value={{ ...parent, workspace, isEnabled: settings.isEnabled, setEnabled: settings.setEnabled, getConfig: settings.getConfig, setConfig: settings.setConfig }}>{children}</PluginContext.Provider>;
}
