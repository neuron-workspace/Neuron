import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, expect, openNote, openSettings, type AppFixture } from './fixtures';

const name = 'Plans/Launch.board';
const initial = {
  format: 'neuron-board', version: 1, frameOrder: [], connectors: [],
  objects: [{ id: 'one', type: 'sticky', text: 'Ship Friday ' + 'idea '.repeat(4_000), x: 50, y: 50, width: 180, height: 120, fill: '#fff0a6' }],
};
const ideas = {
  ...initial, version: 4, layers: [{ id: 'private', name: 'Private', visible: false, locked: false }],
  objects: [
    { ...initial.objects[0], text: 'Draft' },
    { ...initial.objects[0], id: 'two', type: 'shape', shape: 'rectangle', stroke: '#333333', x: 270, text: 'Review' },
    { ...initial.objects[0], id: 'three', y: 240, text: 'Unselected' },
    { ...initial.objects[0], id: 'four', layerId: 'private', text: 'Secret' },
  ],
};
test.use({ prepareWorkspace: async ({}, use) => use(dir => {
  mkdirSync(join(dir, 'Plans'));
  writeFileSync(join(dir, name), JSON.stringify(initial));
  writeFileSync(join(dir, 'Ideas.board'), JSON.stringify(ideas));
  writeFileSync(join(dir, 'Other.board'), JSON.stringify({ ...initial, objects: [] }));
  writeFileSync(join(dir, 'Plans/Launch summary.md'), 'Existing note');
}) });

async function withLocalModel({ app, page }: Pick<AppFixture, 'app' | 'page'>, replies: string[], run: (requests: unknown[]) => Promise<void>) {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).messages);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'mock', object: 'chat.completion', created: 1, model: 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content: replies.shift() }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No mock server port');
    const settings = await openSettings(app, page, 'connectors');
    const local = settings.locator('[data-connector="local"]');
    await local.getByRole('button', { name: 'Set up Local model' }).click();
    await local.getByLabel('Endpoint').fill('http://127.0.0.1:' + address.port + '/v1/chat/completions');
    await local.getByRole('button', { name: 'Save' }).click();
    await expect(local).toContainText('Configured');
    await settings.close();
    await run(requests);
  } finally {
    server.close();
  }
}

test('only sends the reviewed text after confirmation and opens a new sibling note', async ({ app, page, workspace }) => {
  await openNote(page, name);
  const summarize = page.getByRole('button', { name: 'Summarize board' });
  const dialog = page.getByRole('dialog', { name: 'Summarize board' });
  await summarize.click();
  await expect(dialog).toContainText('Settings › Connectors');
  await dialog.getByText('Cancel').click();
  await withLocalModel({ app, page }, ['# Friday launch'], async requests => {
    await page.getByRole('button', { name: 'Private mode' }).click();
    await summarize.click();
    await expect(dialog.getByLabel('Provider')).toContainText('Local model (local)');
    await expect(dialog.locator('pre')).not.toContainText('Ship Friday');
    await dialog.getByText('Cancel').click();
    await expect(dialog).toBeHidden();
    expect(requests).toEqual([]);
    await page.getByRole('button', { name: 'Reveal', exact: true }).click();
    await summarize.click();
    await expect(dialog).toContainText('Truncated to 20,000 characters');
    const preview = await dialog.locator('pre').textContent();
    expect(preview).toContain('Ship Friday');
    expect(preview).toHaveLength(20_000);
    await dialog.getByRole('button', { name: 'Send' }).click();
    await expect(page.locator('[data-board-surface]')).toBeHidden();
    await expect(page.locator('[data-editor-group]').getByText('Friday launch', { exact: false }).first()).toBeVisible();
    expect(requests).toEqual([[{ role: 'user', content: preview }]]);
    const folder = join(workspace, 'Plans');
    const notes = readdirSync(folder).filter(file => file.endsWith('.md'));
    expect(notes).toHaveLength(2);
    expect(readFileSync(join(folder, 'Launch summary.md'), 'utf8')).toBe('Existing note');
    expect(readFileSync(join(folder, 'Launch summary 2.md'), 'utf8')).toContain('# Friday launch');
    expect(JSON.parse(readFileSync(join(workspace, name), 'utf8'))).toEqual(initial);
  });
});

test('reviews only selected visible text, rejects prose and imports a diagram in one undo step', async ({ app, page, workspace }) => {
  await openNote(page, 'Ideas.board');
  const read = () => JSON.parse(readFileSync(join(workspace, 'Ideas.board'), 'utf8'));
  const surface = page.locator('[data-board-surface]');
  const action = surface.getByRole('button', { name: 'Stickies → diagram' });
  const dialog = page.getByRole('dialog', { name: 'Stickies → diagram' });
  const reply = 'Here it is:\n```mermaid\nflowchart TD\nA[Write] --> B[Check]\nstyle A fill:red\n```';
  await withLocalModel({ app, page }, ['Just prose.', reply], async requests => {
    await surface.locator('[data-board-object="one"]').click();
    await surface.locator('[data-board-object="two"]').click({ modifiers: ['Shift'] });
    await surface.getByRole('button', { name: 'Private mode' }).click();
    await action.click();
    await expect(dialog.getByLabel('Provider')).toContainText('Local model (local)');
    await expect(dialog.locator('pre')).toContainText('Review');
    await expect(dialog.locator('pre')).not.toContainText('Draft');
    await dialog.getByText('Cancel').click();
    await expect(dialog).toBeHidden();
    expect(requests).toEqual([]);

    await surface.getByRole('button', { name: 'Reveal', exact: true }).click();
    await action.click();
    const preview = await dialog.locator('pre').textContent();
    expect(preview).toMatch(/^.*\n\nDraft\nReview$/);
    const send = dialog.getByRole('button', { name: 'Send' });
    await send.click();
    await expect(dialog.getByRole('alert')).toContainText('Mermaid flowchart');
    expect(read()).toEqual(ideas);
    await send.click();
    await expect(dialog).toBeHidden();
    expect(requests).toEqual(Array(2).fill([{ role: 'user', content: preview }]));
    await expect(surface.getByRole('alert')).toContainText('skipped unsupported features: style');
    await expect.poll(() => read().connectors).toHaveLength(1);
    const added = read().objects.slice(ideas.objects.length);
    expect(added).toMatchObject([{ type: 'shape', text: 'Write' }, { type: 'shape', text: 'Check' }]);
    expect(added[0].x).toBeGreaterThan(450);
    await surface.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(read).toEqual(ideas);
  });
});

test('records and reopens a named tour, plays without edits and restores the view', async ({ page, workspace }) => {
  await openNote(page, name);
  const read = () => readFileSync(join(workspace, name), 'utf8');
  const surface = page.locator('[data-board-surface]');
  const tours = surface.getByRole('button', { name: 'Tours' });
  const panel = page.getByRole('dialog', { name: 'Board tours' });
  const record = panel.getByText('Record current view');
  await tours.click();
  await panel.getByText('New tour').click();
  await panel.getByLabel('Rename tour').fill('Walkthrough');
  await panel.getByLabel('Rename tour').press('Enter');
  await panel.getByLabel('Step note').fill('First stop');
  await record.click();
  await page.keyboard.press('Escape');
  await surface.getByLabel('Zoom in', { exact: true }).click();
  await tours.click();
  await record.click();
  await page.keyboard.press('Escape');
  // openNote expects one dialog; let the popover finish closing first.
  await expect(panel).toBeHidden();
  await expect.poll(() => JSON.parse(read()).tours).toMatchObject([{
    name: 'Walkthrough', steps: [{ note: 'First stop', zoom: 1 }, { note: '', zoom: 1.2 }],
  }]);
  const saved = read();
  expect(JSON.parse(saved).version).toBe(4);
  await openNote(page, 'Other.board');
  await expect(surface.locator('[data-board-object]')).toHaveCount(0);
  await openNote(page, name);
  await expect(surface.locator('[data-board-object="one"]')).toBeVisible();
  await surface.getByLabel('Zoom in', { exact: true }).click();
  const layer = surface.getByLabel('Board canvas').locator('div[style*="transform-origin"]').first();
  const transform = () => layer.evaluate(el => getComputedStyle(el).transform);
  const before = await transform();
  await tours.click();
  await expect(panel.getByLabel('Rename tour')).toHaveValue('Walkthrough');
  await panel.getByText('Play tour').click();
  const player = page.getByRole('dialog', { name: 'Playing tour' });
  await expect(player).toContainText('First stop');
  await expect.poll(transform).toMatch(/^matrix\(1, /);
  await player.getByText('Next').click();
  await expect(player).toContainText('2 / 2');
  await expect.poll(transform).toMatch(/^matrix\(1\.2, /);
  await page.keyboard.press('ArrowLeft');
  await expect(player).toContainText('First stop');
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('Escape');
  await expect(player).toBeHidden();
  await expect.poll(transform).toBe(before);
  expect(read()).toBe(saved);
  await tours.click();
  await panel.getByText('Delete tour').click();
  await expect.poll(() => JSON.parse(read()).tours).toEqual([]);
});
