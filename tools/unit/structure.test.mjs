import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  if (dir === 'tools' && entry.isDirectory() && entry.name.startsWith('.sync-')) return [];
  const file = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(file) : [file];
});
const source = walk('src').filter(file => /\.[cm]?[jt]sx?$/.test(file));
const renderer = source.filter(file => file.startsWith(path.join('src', 'renderer') + path.sep));
const uiDir = path.join('src', 'renderer', 'components', 'ui');
const uiFiles = source.filter(file => file.startsWith(uiDir + path.sep));
const referenced = new Set();
let rendererImportsFromMain = 0;
for (const file of renderer) {
  const text = readFileSync(file, 'utf8');
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = node => {
    let specifier;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specifier = node.moduleSpecifier.text;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) specifier = node.argument.literal.text;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) specifier = node.arguments[0].text;
    if (specifier) {
      const target = specifier.startsWith('@/') ? path.join('src', 'renderer', specifier.slice(2)) : specifier.startsWith('.') ? path.resolve(path.dirname(file), specifier) : '';
      if (target) {
        const resolved = path.resolve(target);
        if (resolved.startsWith(path.resolve('src/main') + path.sep)) rendererImportsFromMain++;
        for (const ui of uiFiles) if (resolved === path.resolve(ui).replace(/\.[^.]+$/, '') || resolved === path.resolve(ui)) referenced.add(ui);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
}
// Unreferenced source files: a file under src/ that no source, unit test,
// script or e2e file imports, and whose path no test names (the unit tests
// bundle src/ through esbuild stdin strings such as `./src/main/sync/worker`).
// The entry points are the roots: main and preload (package.json, BrowserWindow),
// the sync worker (utilityProcess.fork by path) and the renderer's main.tsx
// (index.html).
const entries = new Set(['src/main/main.ts', 'src/main/preload.ts', 'src/main/sync/worker.ts', 'src/renderer/main.tsx'].map(path.normalize));
const scanned = [...source, ...walk('tools'), ...walk('e2e')].filter(file => /\.[cm]?[jt]sx?$/.test(file));
const resolveSource = target => {
  const base = target.replace(/\.[cm]?js$/, '');
  return [target, ...['.ts', '.tsx', '.js', '.mjs', '.cjs'].flatMap(ext => [base + ext, path.join(target, 'index' + ext)])]
    .map(candidate => path.relative(process.cwd(), path.resolve(candidate)))
    .find(candidate => source.includes(candidate));
};
const imported = new Set();
const allText = [];
for (const file of scanned) {
  const text = readFileSync(file, 'utf8');
  allText.push(text);
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = node => {
    if (ts.isStringLiteralLike(node) && /^(\.{1,2}\/|@\/)/.test(node.text)) {
      const spec = node.text;
      const target = spec.startsWith('@/') ? path.join('src', 'renderer', spec.slice(2)) : path.join(path.dirname(file), spec);
      const hit = resolveSource(target);
      if (hit && hit !== file) imported.add(hit);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
}
const corpus = allText.join('\n');
const unreferenced = source.filter(file => !file.endsWith('.d.ts') && !entries.has(file) && !imported.has(file)
  && !corpus.includes(file.split(path.sep).join('/').replace(/\.[cm]?[jt]sx?$/, '')));
const lines = file => {
  const text = readFileSync(file, 'utf8');
  return text ? text.split(/\r?\n/).length - Number(text.endsWith('\n')) : 0;
};
// Longest run of comment lines (a // run or one /* */ block), sync excluded.
const commentBlock = file => {
  const rows = readFileSync(file, 'utf8').split(/\r?\n/).map(row => row.trim());
  let longest = 0;
  for (let i = 0; i < rows.length;) {
    let j = i;
    if (rows[i].startsWith('//')) while (j < rows.length && rows[j].startsWith('//')) j++;
    else if (rows[i].startsWith('/*')) { while (j < rows.length && !rows[j].includes('*/')) j++; j++; }
    else { i++; continue; }
    longest = Math.max(longest, j - i);
    i = j;
  }
  return longest;
};
const maxCommentBlock = Math.max(...[...source, ...walk('tools'), ...walk('e2e')]
  .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !file.startsWith(path.join('src', 'main', 'sync') + path.sep))
  .map(commentBlock));
const unusedUi = uiFiles.filter(file => !referenced.has(file));
const largeFiles = [...source, ...walk('tools').filter(file => /\.[cm]?[jt]sx?$/.test(file))].filter(file => lines(file) > 600);
const actual = {
  rendererImportsFromMain,
  mainLines: lines('src/main/main.ts'),
  appLines: lines('src/renderer/shell/App.tsx'),
  unusedUiFiles: unusedUi.length,
  unreferencedSourceFiles: unreferenced.length,
  filesOver600Lines: largeFiles.length,
  // Dot-folders are gitignored scratch left by an interrupted test run.
  toolsEntries: readdirSync('tools').filter(name => !name.startsWith('.sync-')).length,
  mainEntries: readdirSync('src/main').length,
  rendererLibEntries: readdirSync('src/renderer/lib').length,
  maxCommentBlock,
};
const budget = JSON.parse(readFileSync('tools/scripts/structure-budget.json', 'utf8'));
console.log('Unused UI files:', unusedUi.join(', ') || 'none');
console.log('Unreferenced source files:', unreferenced.join(', ') || 'none');
console.log('Files over 600 lines:', largeFiles.join(', ') || 'none');
for (const [name, value] of Object.entries(actual)) {
  console.log(`${name}: ${value} (budget: ${budget[name]})`);
  if (!Number.isInteger(budget[name]) || value > budget[name]) process.exitCode = 1;
}
