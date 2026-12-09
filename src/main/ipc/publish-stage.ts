import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Marked, Renderer } from 'marked';
import { parseDocument } from 'yaml';
import { fileKind } from '../../shared/file-kinds';
import { readSafeSync } from '../safe-fs';
import { stripImageMetadata } from './publish/image-metadata';

export interface StagedFile { path: string; size: number; sha256: string }
export interface PublishPreview { directory: string; files: StagedFile[]; strippedLinks: string[]; blocked: string[]; errors: string[]; sourceHashes: Array<{ path: string; sha256: string }> }

const denied = (name: string) => name.split('/').some((part) => fileKind(part) === 'blocked' || /^(?:\.neuron|\.git|\.env.*|id_.*|journal|sync-state)$/i.test(part) || /\.(?:pem|key|p12|pfx|crt|cer)$/i.test(part));
const secrets: Array<[string, RegExp]> = [
  ['private key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe key', /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{16,}\b/],
  ['credential assignment', /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|password|client[_-]?secret)\s*[:=]\s*["']?[^\s"']{8,}/i],
];
export const scanSecretLabels = (text: string): string[] => secrets.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const inside = (parent: string, child: string) => { const rel = path.relative(parent, child); return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const csp = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Builds a private, immutable-by-convention preview. Nothing here performs a network request. */
export function stageNotes(workspace: string, tempRoot = os.tmpdir(), options: { noindex?: boolean } = {}): PublishPreview {
  const root = fs.realpathSync(workspace);
  const temp = fs.realpathSync(tempRoot);
  if (inside(root, temp)) throw new Error('The staging directory must be outside the workspace.');
  const directory = fs.mkdtempSync(path.join(temp, 'neuron-publish-'));
  const files: StagedFile[] = [], strippedLinks: string[] = [], blocked: string[] = [], errors: string[] = [];
  const notes = new Map<string, { name: string; text: string; body: string }>();
  const scan = (name: string, text: string) => { for (const label of scanSecretLabels(text)) if (!errors.includes(`${name}: ${label} detected`)) errors.push(`${name}: ${label} detected`); };
  const write = (name: string, bytes: Buffer) => {
    bytes = stripImageMetadata(name, bytes);
    if (files.some(file => file.path.toLowerCase() === name.toLowerCase())) throw new Error(`Duplicate output path: ${name}`);
    const destination = path.join(directory, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    files.push({ path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  };
  try {
    const pending = ['']; let entries = 0;
    while (pending.length) {
      const dir = pending.pop()!;
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (++entries > 20000) throw new Error('Workspace is too large to preview safely.');
        const relative = path.posix.join(dir, entry.name);
        if (denied(relative) || entry.isSymbolicLink()) { blocked.push(relative); continue; }
        if (entry.isDirectory()) { pending.push(relative); continue; }
        if (!entry.isFile() || !/\.md$/i.test(relative)) continue;
        const text = readSafeSync(root, path.join(root, relative), 5 * 1024 * 1024).toString('utf8');
        const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
        if (!match) continue;
        const doc = parseDocument(match[1], { uniqueKeys: true });
        if (doc.errors.length) { errors.push(`${relative}: invalid frontmatter`); continue; }
        const metadata: unknown = doc.toJS();
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
        const fields = metadata as Record<string, unknown>;
        if (fields.private === true) { if (fields.publish === true) blocked.push(relative); continue; }
        if (fields.publish !== true) continue;
        const key = relative.toLowerCase();
        if (notes.has(key)) throw new Error(`Duplicate note path: ${relative}`);
        notes.set(key, { name: relative, text, body: text.slice(match[0].length) });
      }
    }
    const sourceHashes = [...notes.values()].map(({ name, text }) => ({ path: name, sha256: createHash('sha256').update(text).digest('hex') })).sort((a, b) => a.path.localeCompare(b.path));
    for (const { name, text, body } of notes.values()) {
      scan(name, text);
      const link = (target: string, label: string) => {
        let decoded: string;
        try { decoded = decodeURIComponent(target); } catch { strippedLinks.push(`${name}: ${target}`); return label; }
        if (/^(?:https?:|mailto:)/i.test(decoded)) return `<a href="${escapeHtml(target)}" rel="noreferrer noopener">${label}</a>`;
        if (decoded.startsWith('#')) return `<a href="${escapeHtml(target)}">${label}</a>`;
        const [pathname, fragment] = decoded.split('#', 2);
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), pathname));
        const candidate = /\.md$/i.test(resolved) ? resolved : `${resolved}.md`;
        const note = notes.get(candidate.toLowerCase());
        if (!note) { strippedLinks.push(`${name}: ${target}`); return label; }
        const output = note.name.replace(/\.md$/i, '.html');
        const relative = path.posix.relative(path.posix.dirname(name), output).split('/').map(encodeURIComponent).join('/');
        return `<a href="${escapeHtml(relative + (fragment ? `#${encodeURIComponent(fragment)}` : ''))}">${label}</a>`;
      };
      const renderer = new Renderer();
      renderer.html = ({ text: raw }) => escapeHtml(raw);
      renderer.link = function ({ href, tokens }) { return link(href, this.parser.parseInline(tokens)); };
      renderer.image = ({ text: alt }) => escapeHtml(alt);
      const marked = new Marked({ renderer, gfm: true });
      marked.use({ extensions: [{ name: 'wiki', level: 'inline', start: src => src.indexOf('[['), tokenizer(src) {
        const match = /^\[\[([^\]\n]+)\]\]/.exec(src); if (!match) return;
        const [target, ...label] = match[1].split('|');
        return { type: 'wiki', raw: match[0], target, label: label.join('|') || target };
      }, renderer(token) { return link(String(token.target), escapeHtml(String(token.label))); } }] });
      const rendered = marked.parse(body) as string;
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1">${options.noindex ? '<meta name="robots" content="noindex, nofollow">' : ''}<title>${escapeHtml(name)}</title></head><body>${rendered}</body></html>\n`;
      scan(name, html);
      write(name.replace(/\.md$/i, '.html'), Buffer.from(html));
    }
    if (files.length) {
      const headers: Record<string, string> = { 'Content-Security-Policy': csp };
      if (options.noindex) headers['X-Robots-Tag'] = 'noindex, nofollow';
      write('_headers', Buffer.from(`/*\n${Object.entries(headers).map(([key, value]) => `  ${key}: ${value}\n`).join('')}`));
      write('vercel.json', Buffer.from(JSON.stringify({ headers: [{ source: '/(.*)', headers: Object.entries(headers).map(([key, value]) => ({ key, value })) }] }) + '\n'));
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { directory, files, strippedLinks: strippedLinks.sort(), blocked: blocked.sort(), errors: errors.sort(), sourceHashes };
  } catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
}
