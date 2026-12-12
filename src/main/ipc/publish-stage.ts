import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Marked, Renderer } from 'marked';
import { fileKind } from '../../shared/file-kinds';
import { parseFrontmatter } from '../../shared/frontmatter/parse';
import { openSafeSync } from '../safe-fs';
import { stripImageMetadata } from './publish/image-metadata';

export interface StagedFile { path: string; size: number; sha256: string }
export interface PublishPreview { directory: string; files: StagedFile[]; strippedLinks: string[]; blocked: string[]; errors: string[]; sourceHashes: Array<{ path: string; sha256: string }> }
export const PUBLISH_BYTE_LIMIT = 100 * 1024 * 1024;
export const PUBLISH_FILE_LIMIT = 25 * 1024 * 1024;
const NOTE_BYTE_LIMIT = 5 * 1024 * 1024;
export class PublishLimitError extends Error {}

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

function readNote(root: string, relative: string, remaining: number): Buffer {
  const fd = openSafeSync(root, path.join(root, relative));
  try {
    const { size } = fs.fstatSync(fd);
    if (size > remaining) throw new PublishLimitError('Publish input exceeds the size limit.');
    if (size > NOTE_BYTE_LIMIT) throw new PublishLimitError('A note exceeds the publish input size limit.');
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (!read) throw new Error('A note changed while building the preview.');
      offset += read;
    }
    if (fs.fstatSync(fd).size !== size) throw new Error('A note changed while building the preview.');
    return bytes;
  } finally { fs.closeSync(fd); }
}

/** Builds a private, immutable-by-convention preview. Nothing here performs a network request. */
export function stageNotes(workspace: string, tempRoot = os.tmpdir(), options: { noindex?: boolean; limits?: { input: number; output: number } } = {}): PublishPreview {
  const root = fs.realpathSync(workspace);
  const temp = fs.realpathSync(tempRoot);
  if (inside(root, temp)) throw new Error('The staging directory must be outside the workspace.');
  const directory = fs.mkdtempSync(path.join(temp, 'neuron-publish-'));
  const files: StagedFile[] = [], strippedLinks: string[] = [], blocked: string[] = [];
  const errors = new Set<string>(), outputPaths = new Set<string>();
  const notes = new Map<string, { name: string; body: string; sha256: string }>();
  let inputRemaining = options.limits?.input ?? PUBLISH_BYTE_LIMIT;
  let outputRemaining = options.limits?.output ?? PUBLISH_BYTE_LIMIT;
  const scan = (name: string, text: string) => { for (const label of scanSecretLabels(text)) errors.add(`${name}: ${label} detected`); };
  const write = (name: string, output: string) => {
    const size = Buffer.byteLength(output);
    if (size > outputRemaining || size > PUBLISH_FILE_LIMIT) throw new PublishLimitError('Publish output exceeds the size limit.');
    const bytes = stripImageMetadata(name, Buffer.from(output));
    outputRemaining -= bytes.length;
    const key = name.toLowerCase();
    if (outputPaths.has(key)) throw new Error(`Duplicate output path: ${name}`);
    outputPaths.add(key);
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
        const bytes = readNote(root, relative, inputRemaining);
        inputRemaining -= bytes.length;
        const text = bytes.toString('utf8');
        const { data: fields, body, valid } = parseFrontmatter(text);
        if (!valid) { errors.add(`${relative}: invalid frontmatter`); continue; }
        if (fields.private === true) { if (fields.publish === true) blocked.push(relative); continue; }
        if (fields.publish !== true) continue;
        const key = relative.toLowerCase();
        if (notes.has(key)) throw new Error(`Duplicate note path: ${relative}`);
        scan(relative, text);
        notes.set(key, { name: relative, body, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
    const sourceHashes = [...notes.values()].map(({ name, sha256 }) => ({ path: name, sha256 })).sort((a, b) => a.path.localeCompare(b.path));
    for (const { name, body } of notes.values()) {
      let stripped = 0;
      const link = (target: string, label: string) => {
        let decoded: string;
        try { decoded = decodeURIComponent(target); } catch { stripped++; return label; }
        if (decoded !== target) scan(name, decoded);
        if (/^(?:https?:|mailto:)/i.test(decoded)) return `<a href="${escapeHtml(target)}" rel="noreferrer noopener">${label}</a>`;
        if (decoded.startsWith('#')) return `<a href="${escapeHtml(target)}">${label}</a>`;
        const [pathname, fragment] = decoded.split('#', 2);
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), pathname));
        const candidate = /\.md$/i.test(resolved) ? resolved : `${resolved}.md`;
        const note = notes.get(candidate.toLowerCase());
        if (!note) { stripped++; return label; }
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
      write(name.replace(/\.md$/i, '.html'), html);
      if (stripped) strippedLinks.push(`${name}: ${stripped} ${stripped === 1 ? 'link' : 'links'}`);
    }
    if (files.length) {
      const headers: Record<string, string> = { 'Content-Security-Policy': csp };
      if (options.noindex) headers['X-Robots-Tag'] = 'noindex, nofollow';
      write('_headers', `/*\n${Object.entries(headers).map(([key, value]) => `  ${key}: ${value}\n`).join('')}`);
      write('vercel.json', JSON.stringify({ headers: [{ source: '/(.*)', headers: Object.entries(headers).map(([key, value]) => ({ key, value })) }] }) + '\n');
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { directory, files, strippedLinks: strippedLinks.sort(), blocked: blocked.sort(), errors: [...errors].sort(), sourceHashes };
  } catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
}
