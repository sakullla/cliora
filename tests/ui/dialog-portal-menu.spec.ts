import { expect, test } from './sharedPage';
import { openHome } from './loadApp';

async function installHomeDialogFixture(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const projects = [
      {
        id: 'proj-1',
        name: 'Portal Demo',
        path: '/fixture/portal-demo',
        available: true,
        preferredTool: 'codex',
        lastOpened: Date.now() - 60_000,
        modelOverrides: {},
        selectedProfiles: {},
        appliedProfiles: {},
        reapplyProfiles: {},
      },
    ];
    const tools = [
      { id: 'codex', name: 'Codex' },
      { id: 'claude_code', name: 'Claude Code' },
    ];
    const registered = tools.map((tool) => ({
      ...tool,
      interfaceFormats: [],
      yoloAvailable: true,
      resumeLatestAvailable: false,
      projectModelOverride: false,
      launchForm: 'terminal',
      nativeConfig: { state: 'available', reason: '' },
      launch: { state: 'available', reason: '' },
      resume: { state: 'available', reason: '' },
      resources: { state: 'available', reason: '' },
      history: { state: 'available', reason: '' },
      management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false },
    }));
    const launches: Array<Record<string, unknown>> = [];
    Object.assign(window, {
      isTauri: true,
      __portalLaunches: launches,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex', 'claude_code'], theme: 'light' }, tools };
          if (command === 'list_cli_adapters') return { registered, managedIds: ['codex', 'claude_code'], preservedUnknown: [] };
          if (command === 'list_projects') return structuredClone(projects);
          if (command === 'set_project_tool') {
            projects[0].preferredTool = String(args.toolId ?? '');
            return structuredClone(projects[0]);
          }
          if (command === 'launch_cli') {
            launches.push((args.request ?? {}) as Record<string, unknown>);
            return { toolId: 'claude_code', projectId: 'proj-1', mode: 'normal', terminal: 'workbench', status: 'launched', warnings: [] };
          }
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  });
}

test('menus and popovers inside a modal <dialog> portal into the dialog Top Layer, stay clickable, and dismiss on Escape without closing the dialog', async ({ page }) => {
  await installHomeDialogFixture(page);
  await page.goto('/');
  await openHome(page);

  const card = page.locator('[data-project-id="proj-1"]');
  await expect(card).toBeVisible();

  // SplitButton menu opens, stays clickable, and dismisses cleanly on Escape.
  const splitTrigger = card.getByRole('button', { name: '用其他工具启动 Portal Demo', exact: true });
  await splitTrigger.click();
  const splitMenu = page.getByRole('menu', { name: '用其他工具启动 Portal Demo' });
  await expect(splitMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(splitMenu).toHaveCount(0);
  await expect(splitTrigger).toBeFocused();

  // RowMenu opens the project edit modal <dialog>.
  await card.getByRole('button', { name: 'Portal Demo 的更多操作', exact: true }).click();
  const rowMenu = page.getByRole('menu', { name: 'Portal Demo 的更多操作' });
  await expect(rowMenu).toBeVisible();
  await rowMenu.getByRole('menuitem', { name: '修改', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: /Portal Demo/ });
  await expect(dialog).toBeVisible();

  // FilterSelect inside the modal <dialog> portals into the dialog Top Layer.
  const toolSelect = dialog.getByRole('button', { name: 'Portal Demo 的工具' });
  await toolSelect.click();
  const listbox = dialog.getByRole('listbox');
  await expect(listbox).toBeVisible();

  const hit = await listbox.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      insideDialog: !!node.closest('dialog'),
      clickable: !!center && node.contains(center),
    };
  });
  expect(hit).toEqual({ insideDialog: true, clickable: true });

  // Escape dismisses only the open popover while keeping the parent modal dialog open.
  await page.keyboard.press('Escape');
  await expect(listbox).toHaveCount(0);
  await expect(dialog).toBeVisible();

  // Reopen and pick an option inside the modal Top Layer.
  await toolSelect.click();
  await dialog.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(toolSelect).toContainText('Claude Code');
  await expect(dialog).toBeVisible();
});
