import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench as openAcpWorkbench, snapshot } from './acpMock';

const host = {
  id: 'host-1', name: '标题栏测试主机', host: '203.0.113.10', port: 22, user: 'root', authMethod: 'key', identityFile: '',
  sshConfig: null, defaultPath: '/srv/project', enabled: true, createdAt: 1, updatedAt: 1,
};
const project = { id: 'proj-1', targetId: host.id, name: 'project', path: '/srv/project', preferredTool: 'codex', updatedAt: 1 };
const longRemoteId = 'cliora-11111111-2222-4333-8444-555555555555-aaaaaaaaaaaabbbbccccdddddddddddd';

type Layout = 'local' | 'remote' | 'remote-twins' | 'long-folder' | 'worktree-mismatch' | 'split-yolo';
const longFolder = '/Users/me/project/demo-group/demo-app-core-sample-api-fetch';

/**
 * Minimal workbench desktop mock for the title bar. Browser mocks verify what the bar shows;
 * native platform acceptance is recorded separately.
 */
async function installDesktop(page: Page, layout: Layout) {
  await page.addInitScript(({ host, project, layout, longRemoteId, longFolder }) => {
    const remoteLayout = layout === 'remote' || layout === 'remote-twins';
    if (remoteLayout) localStorage.setItem('cliora:remote-target', host.id);
    const names: Record<string, string> = { codex: 'Codex', claude_code: 'Claude Code' };
    const startedAt = Date.now() - 14 * 60_000;
    const remote = (id: string, remoteSessionId: string) => ({
      id, toolId: 'claude_code', projectId: `remote:${project.id}`, directory: project.path, mode: 'normal', running: true,
      exitCode: null, startedAt, remoteSessionId, connectionState: 'connected', reattachable: false, stateRevision: 0, remoteEndResult: null,
    });
    const sessions = layout === 'long-folder'
      ? [{ id: 'long-1', toolId: 'codex', projectId: null, directory: longFolder, mode: 'normal', running: true, exitCode: null, startedAt, stateRevision: 0 }]
      : layout === 'worktree-mismatch'
      ? [{ id: 'wt-1', toolId: 'claude_code', projectId: 'p-wt', directory: '/work/demo/k2-ui-art-book-new', mode: 'yolo', running: true, exitCode: null, startedAt, stateRevision: 0 }]
      : layout === 'split-yolo'
      ? [
        { id: 'yolo-1', toolId: 'codex', projectId: null, directory: 'C:/work/alpha', mode: 'yolo', running: true, exitCode: null, startedAt, stateRevision: 0 },
        { id: 'yolo-2', toolId: 'claude_code', projectId: null, directory: 'C:/work/beta', mode: 'yolo', running: true, exitCode: null, startedAt, stateRevision: 0 },
      ]
      : layout === 'local'
      ? [
        { id: 'local-1', toolId: 'codex', projectId: null, directory: 'C:/work/alpha', mode: 'normal', running: true, exitCode: null, startedAt, stateRevision: 0 },
        { id: 'local-old', toolId: 'claude_code', projectId: null, directory: 'C:/work/beta', mode: 'normal', running: false, exitCode: 0, startedAt, stateRevision: 0 },
      ]
      : layout === 'remote' ? [remote('rs1', longRemoteId)] : [remote('rs1', 'cliora-aaaa1111'), remote('rs2', 'cliora-bbbb2222')];
    const localProjects = layout === 'worktree-mismatch'
      ? [{
        id: 'p-wt', name: 'k2-ui-art-book-new-插画分类整理', path: '/work/demo/k2-ui-art-book-new-插画分类整理',
        available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {},
      }]
      : [];
    const launches: Array<Record<string, unknown>> = [];
    const tools = Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' }));
    const registered = Object.entries(names).map(([id, name]) => ({
      id, name, interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal',
      nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' },
    }));
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    const closed: string[] = [];
    Object.assign(window, {
      isTauri: true,
      __closedSessions: closed,
      __launches: launches,
      __emit: (event: string, payload: unknown) => bridge.handlers[bridge.listens[event]]?.({ payload }),
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light', remote_ssh_enabled: remoteLayout }, tools };
          if (command === 'list_cli_adapters') return { registered, managedIds: Object.keys(names), preservedUnknown: [] };
          if (command === 'list_projects') return localProjects;
          if (command === 'workbench_git_context') {
            return layout === 'worktree-mismatch'
              ? { branch: 'develop', commit: '5becf79', worktree: null, repository: 'k2-ui-art-book-new' }
              : null;
          }
          if (command === 'git_worktrees') {
            return layout === 'worktree-mismatch'
              ? [
                { name: 'k2-ui-art-book-new', branch: 'develop', path: '/work/demo/k2-ui-art-book-new', current: true },
                { name: 'k2-ui-art-book-new-map-fetch', branch: 'map-fetch', path: '/work/demo/k2-ui-art-book-new-map-fetch', current: false },
                { name: 'k2-ui-art-book-new-插画分类整理', branch: '插画分类整理', path: '/work/demo/k2-ui-art-book-new-插画分类整理', current: false },
              ]
              : [];
          }
          if (command === 'launch_cli') {
            const req = (args.request ?? {}) as Record<string, unknown>;
            launches.push(req);
            return { toolId: req.toolId ?? 'claude_code', projectId: req.projectId ?? null, mode: req.mode ?? 'normal', terminal: 'workbench', interaction: 'terminal', status: 'session_started', sessionId: 'wt-2', warnings: [] };
          }
          if (command === 'list_remote_targets') return [host];
          if (command === 'list_remote_projects') return [project];
          if (command === 'list_remote_directories') return { parent: args.parent, items: [], truncated: false };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map(item => ({ ...item }));
          if (command === 'restore_workbench_sessions') return { restored: {}, failures: [] };
          // The CLI titles its window "task | folder", as Codex does; the folder name has hyphens.
          if (command === 'replay_workbench_session') return layout === 'long-folder'
            ? btoa(String.fromCharCode(...new TextEncoder().encode('\u001b]0;Write the API | demo-app-core-sample-api-fetch\u0007titlebar-fixture-ready\r\n> ')))
            : btoa('titlebar-fixture-ready\r\n> ');
          if (command === 'close_workbench_session') {
            const id = String(args.sessionId);
            closed.push(id);
            const index = sessions.findIndex(session => session.id === id);
            if (index !== -1) sessions.splice(index, 1);
            return null;
          }
          if (command === 'write_workbench_session' || command === 'resize_workbench_session') return null;
          if (command === 'plugin:event|listen') { bridge.listens[String(args.event ?? '')] = Number(args.handler ?? 0); return args.handler ?? 0; }
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  }, { host, project, layout, longRemoteId, longFolder });
}

async function openWorkbench(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toBeVisible();
  return stage;
}

test('the title bar names the CLI by its icon, omits the bottom status bar, and keeps context unclipped at every width', async ({ page }) => {
  await installDesktop(page, 'local');
  const stage = await openWorkbench(page);
  const bar = stage.locator('header').first();
  await expect(stage.locator('footer')).toHaveCount(0);
  await expect(bar.getByRole('img', { name: 'Codex' })).toBeVisible();
  // Running elapsed time lives on the rail row instead of cluttering the slimmed top bar.
  await expect(page.getByRole('tab', { name: /Codex/ }).locator('[class*="sessionTime"]')).toHaveText('14m');
  // A session without a CLI title is headed by the CLI name once, never a second time as context.
  await expect(bar.getByText('Codex', { exact: true })).toHaveCount(1);
  for (const width of [1360, 900, 640]) {
    await page.setViewportSize({ width, height: 800 });
    // Whatever context is left is fully inside the bar: nothing is cut off mid-chip.
    const clipped = () => bar.evaluate((element) => {
      const row = element.querySelector('[class*="identitySub"]');
      if (!row) return [];
      const frame = row.getBoundingClientRect();
      return [...row.children].filter((child) => {
        const box = child.getBoundingClientRect();
        const shown = box.width > 0 && box.top < frame.bottom - 1;
        // The directory chip's hover padding hangs 6px outside the row; its content does not.
        return shown && box.right > frame.right + 7;
      }).map((child) => child.textContent);
    });
    await expect.poll(clipped, `clipped context at ${width}`).toEqual([]);
    // The directory gives way by shortening; it is still there while the bar has room for it.
    if (width >= 900) await expect(bar.getByRole('button', { name: /alpha/ })).toBeVisible();
  }
});

test('the redesigned More menu stays <= 8 level-1 entries across three groups with concise submenus and one icon per entry (R13)', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      autoApprove: false,
      autoApproveToggle: true,
      info: { title: '分组菜单会话', updatedAt: null, usage: null },
      timeline: [agentMessage('m1', '准备就绪。')],
    })],
  });
  await openAcpWorkbench(page);
  const bar = page.getByRole('region', { name: '当前会话' }).locator('header').first();
  await bar.getByRole('button', { name: '更多终端操作', exact: true }).click();
  const menu = page.locator('[data-workbench-menu="root"]');
  await expect(menu).toBeVisible();
  const layout = await menu.evaluate((root) => {
    const groups: string[][] = [[]];
    for (const child of root.querySelectorAll('[role="menuitem"], [role="separator"]')) {
      if (child.getAttribute('role') === 'separator') { groups.push([]); continue; }
      // The leading glyph names the entry; a trailing check mark only reflects state.
      const icon = child.querySelector('svg[data-icon]')?.getAttribute('data-icon') ?? '';
      groups[groups.length - 1].push(icon);
    }
    return groups.filter((group) => group.length > 0);
  });
  expect(layout.length).toBe(3);
  const topIcons = layout.flat();
  expect(topIcons.length).toBeLessThanOrEqual(8);
  expect(new Set(topIcons).size).toBe(topIcons.length);
  // The destructive group closes the menu with the close action last.
  expect(layout.at(-1)?.at(-1)).toBe('close');
  await expect(menu.getByRole('menuitem').last()).toHaveAttribute('data-acp-menu-close', '');

  // Opening both concise submenus exposes unique icons and excludes obsolete/duplicate actions.
  await menu.locator('[data-stage-menu-create]').click();
  const createSub = page.locator('[data-workbench-menu="submenu"][data-submenu-for="stage-create-submenu"]');
  await expect(createSub).toBeVisible();
  const createIcons = await createSub.evaluate((root) =>
    [...root.querySelectorAll('[role="menuitem"]')].map((child) => child.querySelector('svg[data-icon]')?.getAttribute('data-icon') ?? ''),
  );
  // Hovering until the submenu opens and then clicking keeps it open; a second click toggles it closed.
  await menu.locator('[data-workbench-menu-more]').hover();
  const viewSub = page.locator('[data-workbench-menu="submenu"][data-submenu-for="stage-more-submenu"]');
  await expect(viewSub).toBeVisible();
  await menu.locator('[data-workbench-menu-more]').click();
  await expect(viewSub).toBeVisible();
  const viewIcons = await viewSub.evaluate((root) =>
    [...root.querySelectorAll('[role="menuitem"]')].map((child) => child.querySelector('svg[data-icon]')?.getAttribute('data-icon') ?? ''),
  );
  await menu.locator('[data-workbench-menu-more]').click();
  await expect(viewSub).toHaveCount(0);
  const allActionIcons = [...topIcons.filter((icon) => icon !== 'more' && icon !== 'splitPlus'), ...createIcons, ...viewIcons];
  expect(new Set(allActionIcons).size).toBe(allActionIcons.length);
});

