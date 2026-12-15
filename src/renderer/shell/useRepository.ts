import { useCallback, useEffect, useState } from 'react';
import type { RecentWorkspace, RepositoryInfo } from '../electron.d';
import type { Setter } from './app-shared';

/** The workspace this window shows, the recent ones, and every way of opening one. */
export function useRepository(setNotice: Setter<string | null>) {
  const [repository, setRepository] = useState<RepositoryInfo | null>(null);
  const [recents, setRecents] = useState<RecentWorkspace[]>([]);
  const [repoReady, setRepoReady] = useState(false);

  // --- Repository -----------------------------------------------------------
  const reloadRepoState = useCallback(async () => {
    if (!window.electronAPI) return;
    setRepository(await window.electronAPI.repository.getCurrent());
    setRecents(await window.electronAPI.repository.listRecent());
  }, []);

  useEffect(() => {
    if (!window.electronAPI) { setRepoReady(true); return; }
    (async () => { await reloadRepoState(); setRepoReady(true); })();
    return window.electronAPI.repository.onChanged((repo) => {
      setRepository(repo);
      void window.electronAPI.repository.listRecent().then(setRecents);
    });
  }, [reloadRepoState]);
  const createRepository = useCallback(async () => {
    // The folder may open in its own window, so ask what this window shows now.
    if (await window.electronAPI?.repository.create()) void reloadRepoState();
  }, [reloadRepoState]);
  const openRepository = useCallback(async () => {
    if (await window.electronAPI?.repository.open()) void reloadRepoState();
  }, [reloadRepoState]);
  // Every way of opening a workspace by path ends here: the welcome page, the
  // switcher, the palette and Settings › Workspaces. A folder that is gone says
  // so, and the list is asked again so it shows the folder as missing.
  const switchRepository = useCallback(async (dir: string) => {
    if (!window.electronAPI) return;
    let result: { success: boolean; error?: string };
    try { result = await window.electronAPI.repository.switch(dir); }
    catch { result = { success: false }; }
    if (!result.success) setNotice(result.error || 'Could not open that workspace.');
    void reloadRepoState();
  }, [reloadRepoState]);
  // A folder can come back (a drive plugged in) or go away while the window is
  // in the background; coming back to it asks for the list again.
  useEffect(() => {
    if (!window.electronAPI) return;
    const refresh = () => { void window.electronAPI.repository.listRecent().then(setRecents).catch(() => {}); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  return { repository, recents, repoReady, reloadRepoState, createRepository, openRepository, switchRepository };
}
