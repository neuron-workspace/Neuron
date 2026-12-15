import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixtures';

const originalName = 'SyncNote.md';
const copyName = 'SyncNote (conflict, Phone, 2026-12-15 a1b2c3d4).md';
const secondCopyName = 'SyncNote (conflict, Tablet, 2026-12-15 e5f60708).md';

test.use({
  prepareWorkspace: async ({}, use) => use((dir) => {
    writeFileSync(join(dir, originalName), '# SyncNote\n\nLocal line\n');
    writeFileSync(join(dir, copyName), '# SyncNote\n\nPhone line\n');
    writeFileSync(join(dir, secondCopyName), '# SyncNote\n\nTablet line\n');
  }),
});

test('lists disk conflicts, filters explorer, compares side-by-side, opens both, and resolves versions', async ({ page, workspace }) => {
  // Status bar detects disk conflict copies on startup without any sync run
  const badge = page.locator('[data-sync-conflicts="2"]');
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText('Conflicts (2)');

  // Explorer Conflicts filter shows only conflict copies
  const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
  await sidebar.getByRole('button', { name: 'Conflicts', exact: true }).click();
  await expect(sidebar.locator(`[data-tree-file="${copyName}"]`)).toBeVisible();
  await expect(sidebar.locator(`[data-tree-file="${secondCopyName}"]`)).toBeVisible();
  await expect(sidebar.locator(`[data-tree-file="${originalName}"]`)).toHaveCount(0);
  await sidebar.getByRole('button', { name: 'Conflicts', exact: true }).click();
  await expect(sidebar.locator(`[data-tree-file="${originalName}"]`)).toBeVisible();

  // Open Conflicts panel from status bar and verify Open both splits original and copy
  await badge.click();
  const dialog = page.getByRole('dialog', { name: 'Sync conflicts' });
  await expect(dialog).toBeVisible();
  const group = dialog.locator(`[data-conflict-group="${originalName}"]`);
  await expect(group).toBeVisible();
  await group.locator(`[data-conflict-copy="${copyName}"]`).getByRole('button', { name: 'Open both' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-editor-group]')).toHaveCount(2);

  // Reopen Conflicts panel, Compare side-by-side (read-only), then Keep this version
  await badge.click();
  await expect(dialog).toBeVisible();
  const firstRow = group.locator(`[data-conflict-copy="${copyName}"]`);
  await firstRow.getByRole('button', { name: 'Compare' }).click();
  const cmp = dialog.locator(`[data-conflict-compare="${copyName}"]`);
  await expect(cmp).toBeVisible();
  await expect(cmp).toContainText('Local line');
  await expect(cmp).toContainText('Phone line');

  await firstRow.getByRole('button', { name: 'Keep this version' }).click();
  const confirm = dialog.getByRole('alertdialog', { name: 'Confirm conflict resolution' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Confirm' }).click();

  await expect.poll(() => readFileSync(join(workspace, originalName), 'utf8')).toBe('# SyncNote\n\nPhone line\n');
  await expect.poll(() => existsSync(join(workspace, copyName))).toBe(false);

  // Keep original leaves SyncNote.md with Phone line and trashes secondCopyName
  const secondRow = group.locator(`[data-conflict-copy="${secondCopyName}"]`);
  await secondRow.getByRole('button', { name: 'Keep original' }).click();
  await dialog.getByRole('alertdialog', { name: 'Confirm conflict resolution' }).getByRole('button', { name: 'Confirm' }).click();

  await expect.poll(() => existsSync(join(workspace, secondCopyName))).toBe(false);
  expect(readFileSync(join(workspace, originalName), 'utf8')).toBe('# SyncNote\n\nPhone line\n');
  await expect(dialog.getByText('No conflict copies in this workspace.')).toBeVisible();
  await expect(page.locator('[data-sync-conflicts]')).toHaveCount(0);
});
