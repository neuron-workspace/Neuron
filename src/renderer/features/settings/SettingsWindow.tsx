import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Blocks, SlidersHorizontal, FolderGit2, FolderSync, Upload, Info, Keyboard, Palette, PencilLine, Plug, Settings } from 'lucide-react';
import type { RecentWorkspace } from '../../electron.d';
import { settingsSectionOf, type SettingsSection } from '../../../shared/workspace-windows';
import type { Appearance } from '../../lib/theme';
import type { Bindings } from '../editor/keybindings';
import { cn } from '../../lib/utils';
import { AboutSettings, AppearanceSettings, EditorSettings, KeyboardSettings, type PropertiesSettings } from './SettingsPage';
import ConnectorsPage from './ConnectorsPage';
import RepositoriesPage from '../workspace/RepositoriesPage';
import SyncPage from './SyncPage';
import PublishPage from './PublishPage';
import PluginsPage from './PluginsPage';
import { WorkspacePluginSettings } from '../../plugins/host';
import { WorkspaceGeneral } from '../workspace/WorkspaceSettingsDialog';
import { DEFAULT_LAYOUT } from '../../lib/layout';
import type { RepositoryInfo } from '../../electron.d';

const APP_SECTIONS: { id: SettingsSection; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'general', label: 'General', icon: SlidersHorizontal },
  { id: 'plugins', label: 'Plugins & integrations', icon: Blocks },
  { id: 'workspaces', label: 'Workspaces', icon: FolderGit2 },
  { id: 'sync', label: 'Sync', icon: FolderSync },
  { id: 'publish', label: 'Publish', icon: Upload },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'keyboard', label: 'Keyboard', icon: Keyboard },
  { id: 'editor', label: 'Editor', icon: PencilLine },
  { id: 'connectors', label: 'Connectors', icon: Plug },
  { id: 'about', label: 'About', icon: Info },
];

const HEADINGS: Record<SettingsSection, { title: string; description?: string }> = {
  general: { title: 'General', description: 'These apply to this workspace only.' },
  plugins: { title: 'Plugins & integrations', description: 'Plugins are enabled for this workspace.' },
  appearance: { title: 'Appearance', description: 'Presets update the whole workspace immediately.' },
  keyboard: { title: 'Keyboard' },
  editor: { title: 'Editor' },
  connectors: { title: 'Connectors', description: 'Services you set up once and use in every workspace.' },
  workspaces: { title: 'Workspaces', description: 'A workspace is just a folder of notes — local or in a synced folder like OneDrive or Google Drive.' },
  sync: { title: 'Sync' },
  publish: { title: 'Publish', description: 'Manage public publishing targets.' },
  about: { title: 'About' },
};

function initialSection(): SettingsSection {
  return settingsSectionOf(new URLSearchParams(window.location.search).get('section')) ?? 'appearance';
}

/** A row in a settings section list; the Workspace settings dialog uses it too. */
export function SectionRow({ label, icon: Icon, selected, onSelect }: { label: string; icon: React.ComponentType<{ className?: string }>; selected: boolean; onSelect: () => void }) {
  return (
    <button type="button" aria-current={selected ? 'page' : undefined} onClick={onSelect}
      className={cn('interactive flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]',
        selected && 'bg-[var(--surface-hover)] text-[var(--ink)]')}>
      <Icon className="h-4 w-4 shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}

interface SettingsWindowProps {
  workspace: RepositoryInfo | null;
  appearance: Appearance;
  onAppearanceChange: (appearance: Appearance) => void;
  bindings: Bindings;
  onBindingsChange: (bindings: Bindings) => void;
  properties: PropertiesSettings;
  onPropertiesChange: (properties: PropertiesSettings) => void;
  /** Every known workspace, once each, with the opener marked (main decides both). */
  recents: RecentWorkspace[];
  onSwitchRepo: (dir: string) => void;
  /** Stable across renders: the window's listeners are set up once with it. */
  onReloadRepos: () => void;
  /** The app's notice (a workspace that could not be opened, for one), or nothing. */
  notice?: React.ReactNode;
}

/** The one Settings window: a fixed list of sections, one shown at a time. */
export default function SettingsWindow(props: SettingsWindowProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const scroller = useRef<HTMLDivElement>(null);
  // Sync is not in packaged builds until its security gates pass (D39).
  const [syncAvailable, setSyncAvailable] = useState(false);
  useEffect(() => { void window.electronAPI?.sync.available().then(setSyncAvailable); }, []);
  const sections = APP_SECTIONS.filter((row) => row.id !== 'sync' || syncAvailable);

  const { onReloadRepos: reload } = props;

  useEffect(() => {
    // Another window asked for a section, possibly from another workspace,
    // which changes the workspace the list marks as the opener.
    const unsubscribe = window.electronAPI?.windowControls.onShowSection((asked) => {
      const next = settingsSectionOf(asked);
      if (next) setSection(next);
      reload();
    });
    // Workspaces open and close in other windows while this one waits; App
    // asks for the list again whenever a window comes forward.
    return () => { unsubscribe?.(); };
  }, [reload]);

  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; }, [section]);

  const heading = HEADINGS[section];
  // The same icon as the section's row in the list beside it.
  const HeadingIcon = APP_SECTIONS.find((row) => row.id === section)!.icon;
  let content: React.ReactNode;
  switch (section) {
    case 'general': content = props.workspace ? <WorkspaceGeneral workspace={props.workspace} onRenamed={reload} /> : <p>Open a workspace to manage its settings.</p>; break;
    case 'plugins': content = props.workspace ? <WorkspacePluginSettings workspace={props.workspace.path}><PluginsPage layout={DEFAULT_LAYOUT} /></WorkspacePluginSettings> : <p>Open a workspace to manage its plugins.</p>; break;
    case 'appearance': content = <AppearanceSettings appearance={props.appearance} onAppearanceChange={props.onAppearanceChange} />; break;
    case 'keyboard': content = <KeyboardSettings bindings={props.bindings} onBindingsChange={props.onBindingsChange} />; break;
    case 'editor': content = <EditorSettings properties={props.properties} onPropertiesChange={props.onPropertiesChange} />; break;
    case 'connectors': content = <ConnectorsPage />; break;
    case 'workspaces': content = <RepositoriesPage recents={props.recents} onSwitch={props.onSwitchRepo} onReload={reload} />; break;
    case 'publish': content = <PublishPage recents={props.recents} />; break;
    case 'sync': content = syncAvailable ? <SyncPage /> : null; break;
    case 'about': content = <AboutSettings />; break;
  }

  return (
    <div className="flex h-screen flex-col bg-[var(--nav)] font-sans text-[var(--ink)]" data-utility-window="settings">
      <header className="titlebar flex h-10 shrink-0 items-center gap-2 px-4 text-[13px] font-medium text-[var(--ink-secondary)]">
        <Settings className="h-[15px] w-[15px] shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />Settings
      </header>
      <div className="flex min-h-0 flex-1 gap-2 px-2 pb-2">
        <nav aria-label="Settings sections" className="flex w-[200px] shrink-0 flex-col gap-0.5 overflow-y-auto p-1">
          {['Workspace settings', 'Global settings'].map((group, index) => (
            <div key={group} className={index ? 'mt-4' : ''}>
              <p className="px-2 pb-1 text-xs text-[var(--ink-muted)]">{group}</p>
              {sections.filter((row) => index === 0 ? ['general', 'plugins', 'connectors', 'publish'].includes(row.id) : !['general', 'plugins', 'connectors', 'publish'].includes(row.id)).map((row) => (
                <SectionRow key={row.id} label={row.label} icon={row.icon} selected={section === row.id} onSelect={() => setSection(row.id)} />
              ))}
            </div>
          ))}
        </nav>
        <main className="shell-card relative flex min-w-0 flex-1 flex-col" data-settings-section={section}>
          {props.notice}
          <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
            <div className="w-full max-w-[720px] px-7 pb-12 pt-6">
              <h1 className="flex items-center gap-2 text-[18px] font-semibold text-[var(--ink)]">
                <HeadingIcon className="h-[18px] w-[18px] shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />{heading.title}
              </h1>
              {heading.description && <p className="mt-1 text-[13px] leading-5 text-[var(--ink-secondary)]">{heading.description}</p>}
              <div className="mt-6">{content}</div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
