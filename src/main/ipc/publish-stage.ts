import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { readSafeSync } from '../safe-fs';

export interface StagedFile { path: string; size: number; sha256: string }
export interface PublishPreview { directory: string; files: StagedFile[]; strippedLinks: string[]; errors: string[] }

const denied = (name: string) => name.split('/').some((part) => /^(?:\.neuron|\.git|\.env.*|id_.*)$/i.test(part) || /\.(?:pem|key|p12|pfx|crt|cer)$/i.test(part));
const secrets: Array<[string, RegExp]> = [
  ['private key', /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['credential assignment', /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[^\s"']{8,}/i],
];
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const inside = (parent: string, child: string) => { const rel = path.relative(parent, child); return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };

/** Builds a private, immutable-by-convention preview. Nothing here performs a network request. */
export function stageNotes(workspace: string, tempRoot = os.tmpdir()): PublishPreview {
  const root = fs.realpathSync(workspace);
  const temp = fs.realpathSync(tempRoot);
  if (inside(root, temp)) throw new Error('The staging directory must be outside the workspace.');
  const directory = fs.mkdtempSync(path.join(temp, 'neuron-publish-'));
  const files: StagedFile[] = [], strippedLinks: string[] = [], errors: string[] = [];
  try {
    const pending = [''];
    let entries = 0;
    while (pending.length) {
      const dir = pending.pop()!;
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (++entries > 20000) throw new Error('Workspace is too large to preview safely.');
        const relative = path.posix.join(dir, entry.name);
        if (denied(relative) || entry.isSymbolicLink()) continue;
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
        if (fields.publish !== true || fields.private === true) continue;
        const body = text.slice(match[0].length);
        for (const [label, pattern] of secrets) if (pattern.test(text)) errors.push(`${relative}: ${label} detected`);
        const withoutLinks = body.replace(/!?\[\[([^\]]+)\]\]|!?\[([^\]]*)\]\(([^)]+)\)/g, (all, wiki: string | undefined, label: string | undefined, target: string | undefined) => {
          strippedLinks.push(`${relative}: ${wiki ?? target}`);
          return wiki?.split('|').pop() ?? label ?? all;
        });
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(relative)}</title></head><body><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(withoutLinks)}</pre></body></html>\n`;
        for (const [label, pattern] of secrets) if (pattern.test(html) && !errors.includes(`${relative}: ${label} detected`)) errors.push(`${relative}: ${label} detected`);
        const output = relative.replace(/\.md$/i, '.html');
        if (files.some((file) => file.path.toLowerCase() === output.toLowerCase())) throw new Error(`Duplicate output path: ${output}`);
        const destination = path.join(directory, output);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, html, { flag: 'wx', mode: 0o600 });
        const bytes = Buffer.from(html);
        files.push({ path: output, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { directory, files, strippedLinks: strippedLinks.sort(), errors: errors.sort() };
  } catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
}
