import { test, expect } from './fixtures';

test('labelled sidebar collapses to accessible icons and survives reload', async ({ page }) => {
  const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
  const names = ['Explorer', 'Tags'];
  await expect(sidebar.locator('[data-sidebar-label]')).toHaveText(['Files', 'Tags']);
  await expect(sidebar.locator('[data-sidebar-tree]')).toBeVisible();
  await sidebar.getByRole('button', { name: 'Collapse sidebar to icons', exact: true }).click();
  const checkCollapsed = async () => {
    await expect(sidebar).toHaveAttribute('data-sidebar-collapsed', 'true');
    await expect(sidebar.locator('[data-sidebar-label]')).toHaveCount(0);
    await expect(sidebar.locator('[data-sidebar-tree]')).toHaveCount(0);
    await expect(sidebar.getByRole('button', { name: 'Move sidebar', exact: true })).toHaveCount(0);
    await expect.poll(() => sidebar.evaluate((node) => node.getBoundingClientRect().width)).toBe(44);
    for (const name of names) {
      const button = sidebar.getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      await button.focus();
      await expect(button).toBeFocused();
    }
  };
  await checkCollapsed();
  await expect.poll(() => page.evaluate(async () => {
    const api = (window as unknown as { electronAPI: any }).electronAPI;
    return (await api.settings.get('layout'))?.sidebarCollapsed;
  })).toBe(true);
  await page.reload();
  await checkCollapsed();
  await sidebar.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
  await expect(sidebar.locator('[data-sidebar-tree]')).toBeVisible();
  await expect(sidebar.locator('[data-sidebar-label]')).toHaveCount(2);
});


test('title bar holds utility actions and one labeled graph toggle', async ({ page }) => {
  const bar = page.locator('header.titlebar');
  const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
  for (const name of ['Workspaces', 'Plugins & integrations', 'Settings', 'Graph']) {
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
    await expect(sidebar.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  const graph = bar.getByRole('button', { name: 'Graph', exact: true });
  await expect(graph.locator('.lucide-network')).toBeVisible();
  await expect(graph).toHaveAttribute('aria-pressed', 'false');
  await graph.click();
  await expect(graph).toHaveAttribute('aria-pressed', 'true');
});


test('sidebar header groups Move with the mirrored collapse control', async ({ page }) => {
  const sidebar = page.getByRole('complementary', { name: 'Workspace sidebar' });
  const move = sidebar.getByRole('button', { name: 'Move sidebar', exact: true });
  const collapse = sidebar.getByRole('button', { name: 'Collapse sidebar to icons', exact: true });
  await expect(move).toHaveAttribute('draggable', 'true');
  const workspace = sidebar.getByRole('button', { name: 'Workspace menu' });
  await expect(workspace).toBeVisible();
  await expect(workspace).toHaveCSS('corner-shape', /squircle|superellipse\(2\)/);
  const name = workspace.locator('span');
  const chevron = workspace.locator('.lucide-chevron-down');
  await expect.poll(async () => {
    const [buttonBox, nameBox, iconBox] = await Promise.all([workspace.boundingBox(), name.boundingBox(), chevron.boundingBox()]);
    return nameBox!.x < iconBox!.x && Math.abs(buttonBox!.x + buttonBox!.width - iconBox!.x - iconBox!.width - 8) < 1;
  }).toBe(true);
  await workspace.click();
  await expect(page.getByRole('menuitem', { name: /Open folder/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await move.boundingBox())!.x < (await collapse.boundingBox())!.x).toBe(true);
  await expect(collapse.locator('svg')).toHaveClass(/lucide-chevrons-left/);
  await move.click();
  await expect(collapse.locator('svg')).toHaveClass(/lucide-chevrons-right/);
  await expect.poll(async () => (await collapse.boundingBox())!.x < (await move.boundingBox())!.x).toBe(true);
  await expect(page.getByRole('button', { name: 'Workspace home', exact: true })).toHaveCount(0);
  await expect(sidebar.getByRole('button', { name: 'New note', exact: true })).toBeVisible();
});
