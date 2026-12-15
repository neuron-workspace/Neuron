import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';

const result = await build({ entryPoints: ['src/renderer/features/editor/DocumentProperties.tsx'], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic' });
// Resolve external dependencies from the project while loading the bundled component.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const module = { exports: {} };
new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
const DocumentProperties = module.exports.default;
const render = (doc, editable = false) => renderToStaticMarkup(React.createElement(DocumentProperties, { doc, ...(editable && { onChangeDoc() {} }) }));
const layout = '---\nbackground: image.png\nfullWidth: true\n---\n# Getting started\n';
for (const editable of [false, true]) {
  assert.equal(render(layout, editable), '', 'layout-only frontmatter has no panel');
  const html = render(layout.replace('fullWidth: true', 'fullWidth: true\nstatus: draft'), editable);
  assert.match(html, /Document properties/);
  assert.match(html, /draft/);
  assert.doesNotMatch(html, /image\.png|Full Width/);
}
console.log('Document properties rendering passed');
