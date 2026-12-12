/**
 * Which desktop the renderer is running on. Main knows, and says so through the
 * preload bridge (`navigator.platform` is deprecated and frozen or faked). The
 * navigator fallback covers a renderer without preload (some tests, the browser
 * preview); it is only ever a guess.
 */
export type Platform = 'darwin' | 'win32' | 'linux' | 'unknown';

function detect(): Platform {
  const fromMain = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined;
  if (fromMain === 'darwin' || fromMain === 'win32' || fromMain === 'linux') return fromMain;

  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent;
  if (/Mac|iPhone|iPad/i.test(ua)) return 'darwin';
  if (/Windows/i.test(ua)) return 'win32';
  if (/Linux|X11/i.test(ua)) return 'linux';
  return 'unknown';
}

/**
 * Resolved once. The host cannot change under a running window, and reading it
 * per keystroke to format a shortcut label would be silly.
 */
export const platform: Platform = detect();

export const isMac = platform === 'darwin';
export const isWindows = platform === 'win32';
export const isLinux = platform === 'linux';
