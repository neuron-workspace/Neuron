import { useCallback, useEffect, useRef, useState } from 'react';

export function useWorkspacePermission(path: string | undefined) {
  const [state, setState] = useState<{ path: string; writable: boolean } | null>(null);
  const blocked = useRef<string | undefined>();
  const generation = useRef(0);
  const currentPath = useRef(path);
  currentPath.current = path;
  const readOnly = !!path && (state?.path !== path || !state.writable);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  useEffect(() => {
    if (!path) return;
    let active = true;
    blocked.current = undefined;
    const check = () => {
      const version = generation.current;
      void window.electronAPI.repository.writable(blocked.current).then(writable => {
        if (active && version === generation.current) setState({ path, writable });
      }).catch(() => { if (active && version === generation.current) setState({ path, writable: false }); });
    };
    check();
    const timer = window.setInterval(() => { if (readOnlyRef.current) check(); }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [path]);
  const denied = useCallback((file: string) => {
    if (path && path === currentPath.current) { blocked.current = file; generation.current++; setState({ path, writable: false }); }
  }, [path]);
  return { readOnly, denied };
}
