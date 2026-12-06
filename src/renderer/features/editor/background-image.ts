import { fileKind } from '../../../shared/file-kinds';

/** Resolve only workspace images and HTTPS URLs permitted by the renderer CSP. */
export function imageUrl(value: unknown, notePath?: string | null): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return null;
  const path = value.trim();
  if (/^https:\/\//i.test(path)) {
    try { return new URL(path).protocol === 'https:' ? path : null; } catch { return null; }
  }
  if (/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(path) || /[?#\\]/.test(path)) return null;
  const parts = (notePath?.replace(/\\/g, '/').split('/').slice(0, -1) ?? []);
  for (const part of path.split('/')) {
    if (part === '..') { if (!parts.length) return null; parts.pop(); }
    else if (part && part !== '.') parts.push(part);
  }
  const resolved = parts.join('/');
  return fileKind(resolved) === 'image' ? window.electronAPI?.fileUrl(resolved) || null : null;
}

export function imageStyle(url: string | null): React.CSSProperties | undefined {
  return url ? { backgroundImage: `linear-gradient(rgba(8, 12, 20, .68), rgba(8, 12, 20, .78)), url(${JSON.stringify(url)})`, backgroundSize: 'cover', backgroundPosition: 'center' } : undefined;
}
