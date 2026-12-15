// Electron-free navigation policy (which URLs the app frame and a pinned HTMX
// view may navigate to), kept out of main.ts to be unit-testable.
// These MUST compare parsed origins, not string prefixes: "http://localhost:5174@evil.com"
// (userinfo) and "http://localhost:51740" pass startsWith() and would navigate
// the frame carrying the preload bridge onto an attacker's page.

/** The dev-server URL. Single source for the renderer load and the nav guard. */
export const DEV_URL = 'http://localhost:5174';

/** True when `url` is exactly `origin` (scheme + host + port), never a prefix of it. */
export function isSameOrigin(url: string, origin: string | null | undefined): boolean {
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * True for the app's own bundled content: packaged `file://` pages, or the dev
 * server in development. `isDev` must be true only for an unpackaged build: a
 * packaged app never loads the dev server, so whatever answers on that port is
 * not Neuron and the frame carrying the preload bridge must not go there.
 */
export function isAppContent(url: string, appRoot?: string, caseInsensitive = false, isDev = false): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') return isDev && parsed.origin === DEV_URL;
    if (!appRoot) return false;
    const root = new URL(appRoot);
    if (root.protocol !== 'file:' || parsed.host !== root.host) return false;
    let pathname = decodeURIComponent(parsed.pathname);
    let rootPath = decodeURIComponent(root.pathname);
    if (!rootPath.endsWith('/') || pathname.split(/[\\/]/).includes('..')) return false;
    if (caseInsensitive) {
      pathname = pathname.toLowerCase();
      rootPath = rootPath.toLowerCase();
    }
    return pathname.startsWith(rootPath);
  } catch {
    return false;
  }
}
