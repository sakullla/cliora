import { type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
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

test('the running time disappears when the session ends, and an already-ended session shows none', freshPage('page.clock'), async ({ page }) => {
  await installDesktop(page, 'local');
  await page.clock.install();
  const stage = await openWorkbench(page);
  const bar = stage.locator('header').first();
  const codexTab = page.getByRole('tab', { name: /Codex/ });
  await expect(codexTab.locator('[class*="sessionTime"]')).toHaveText('14m');
  await page.evaluate(() => (window as unknown as { __emit: (event: string, payload: unknown) => void }).__emit('cliora:session-exit', { sessionId: 'local-1', exitCode: 0 }));
  // A clean exit is told by the ended banner; the title bar keeps only a failing code.
  await expect(stage.getByText('此会话进程已结束')).toBeVisible();
  await expect(bar.getByText('退出码 0')).toHaveCount(0);
  await page.clock.fastForward(30 * 60_000);
  await expect(codexTab.locator('[class*="sessionTime"]')).toHaveCount(0);
  // The other session was over before the app listed it: its end is unknown, so no time is claimed.
  const claudeTab = page.getByRole('tab', { name: /Claude Code/ });
  await claudeTab.click();
  await expect(bar.getByRole('img', { name: 'Claude Code' })).toBeVisible();
  await expect(claudeTab.locator('[class*="sessionTime"]')).toHaveCount(0);
});

test('a lone connected remote session shows no id suffix or abnormal SSH badge', async ({ page }) => {
  await installDesktop(page, 'remote');
  const stage = await openWorkbench(page);
  await expect(stage.locator('footer')).toHaveCount(0);
  await expect(stage.locator('[data-stage-git-chip]')).toBeVisible();
  await expect(stage).not.toContainText('09d847eb');
  await expect(stage).not.toContainText(longRemoteId);
  await expect(stage.locator('[class*="sshTag"]')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /09d847eb/ })).toHaveCount(0);
});

test('a hyphenated folder suffix leaves the task title, and the folder chip keeps the distinguishing end', async ({ page }) => {
  await installDesktop(page, 'long-folder');
  const stage = await openWorkbench(page);
  const bar = stage.locator('header').first();
  await expect(bar.getByRole('heading', { level: 2 })).toHaveText('Write the API');
  await expect(page.getByRole('tab', { name: /Write the API/ })).not.toContainText('| demo-');
  const chip = bar.getByRole('button', { name: /api-fetch/ });
  await expect(chip).toHaveText(/demo-group\/demo-app-core-sample-api-fetch$/);
  await expect(chip).toHaveAttribute('title', /demo-group\/demo-app-core-sample-api-fetch/);
  // A compact chip folds from the left: parent folders, then the folder's head; its end stays whole.
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(chip.getByText('…/demo-group/')).toHaveJSProperty('clientWidth', 0);
  const tail = chip.getByText('api-fetch', { exact: true });
  await expect.poll(() => tail.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  // Integer client/scroll widths can hide a fractional flex squeeze that still paints an ellipsis.
  await expect.poll(() => tail.evaluate((element) => {
    const text = document.createRange();
    text.selectNodeContents(element);
    return text.getBoundingClientRect().width <= element.getBoundingClientRect().width + 0.01;
  })).toBe(true);
  await expect.poll(() => tail.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(20);
});

test('remote sessions that would read the same keep their id suffix', async ({ page }) => {
  await installDesktop(page, 'remote-twins');
  await openWorkbench(page);
  await expect(page.getByRole('tab', { name: /aaaa1111/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /bbbb2222/ })).toBeVisible();
});

test('ending one remote session keeps the other SSH session connected', async ({ page }) => {
  await installDesktop(page, 'remote-twins');
  const stage = await openWorkbench(page);
  const ending = page.locator('[role="tab"][data-session-id="rs1"]');
  const remaining = page.locator('[role="tab"][data-session-id="rs2"]');
  await ending.click();
  await stage.getByRole('button', { name: '更多终端操作', exact: true }).click();
  await page.getByRole('menu', { name: '终端操作' }).getByRole('menuitem', { name: '结束此会话' }).click();
  await page.getByRole('dialog', { name: '结束这个会话？' }).getByRole('button', { name: '结束进程' }).click();
  await expect(ending).toHaveCount(0);
  await expect(remaining).toHaveAttribute('aria-selected', 'true');
  await page.evaluate(() => (window as unknown as { __emit: (event: string, payload: unknown) => void }).__emit('cliora:session-exit', { sessionId: 'rs1', exitCode: 0 }));
  await expect(stage.locator('[class*="sshTag"]')).toHaveCount(0);
  await expect(stage.locator('textarea:visible')).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as { __closedSessions: string[] }).__closedSessions)).toEqual(['rs1']);
});

test('non-running toolbar collapses, narrow/compact stage bar does not clip, unified menu exposes appearance/shortcuts, and reduced motion disables screen sweep', async ({ page }) => {
  await installDesktop(page, 'local');
  const stage = await openWorkbench(page);
  const bar = stage.locator('header').first();
  await expect(stage.locator('footer')).toHaveCount(0);

  // Under prefers-reduced-motion: reduce, live streaming output must not animate .screen::after.
  await page.evaluate(() => (window as unknown as { __emit: (event: string, payload: unknown) => void }).__emit('cliora:session-output', { sessionId: 'local-1', dataBase64: btoa('streaming...\r\n') }));
  await expect(stage.locator('[data-tone="live"]').first()).toBeVisible();
  await expect.poll(() => stage.locator('[class*="window"] > [class*="screen"]').evaluate((el) => getComputedStyle(el, '::after').animationName)).toBe('none');

  // Running session at 1000px, 860px, 720px, and 600px: no clipped buttons in the slimmed stage bar.
  for (const width of [1000, 860, 720, 600]) {
    await page.setViewportSize({ width, height: 800 });
    const clipped = () => bar.evaluate((header) => {
      const frame = header.getBoundingClientRect();
      return [...header.querySelectorAll('button')].filter((button) => {
        const box = button.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && (box.right > frame.right + 1 || box.left < frame.left - 1);
      }).map((button) => button.getAttribute('aria-label') || button.textContent);
    });
    await expect.poll(clipped, `clipped toolbar buttons at ${width}`).toEqual([]);
  }

  // Tiered top-bar ⋯ menu exposes Appearance and Shortcuts inside the "More" submenu (R7).
  await bar.getByRole('button', { name: '更多终端操作', exact: true }).click();
  const moreMenu = page.locator('[data-workbench-menu="root"]');
  // What the bar has no room for: quick input, the interrupt and focus mode.
  for (const name of [/^快捷输入/, /发送中断/, /^专注模式/]) await expect(moreMenu.getByRole('menuitem', { name })).toBeVisible();
  await moreMenu.locator('[data-workbench-menu-more]').click();
  const subMenu = page.locator('[data-workbench-menu="submenu"]');
  await expect(subMenu.getByRole('menuitem', { name: '阅读与终端外观' })).toBeVisible();
  await expect(subMenu.getByRole('menuitem', { name: '键盘快捷键' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // An ended session takes no input: what only a running one can do is not offered.
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.getByRole('tab', { name: /Claude Code/ }).click();
  await expect(stage.getByText('此会话进程已结束')).toBeVisible();
  await bar.getByRole('button', { name: '更多终端操作', exact: true }).click();
  await expect(moreMenu).toBeVisible();
  for (const name of [/^快捷输入/, /发送中断/]) await expect(moreMenu.getByRole('menuitem', { name })).toHaveCount(0);
});

test('a session in another worktree shows its own folder and branch rather than a sibling worktree project name', async ({ page }) => {
  await installDesktop(page, 'worktree-mismatch');
  const stage = await openWorkbench(page);
  const chip = stage.locator('[data-stage-git-chip]');
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('k2-ui-art-book-new');
  await expect(chip).toContainText('develop');
  await expect(chip).not.toContainText('插画分类整理');

  // The narrow navigation frees enough room to read the entire checkout and branch.
  await page.setViewportSize({ width: 720, height: 800 });
  await expect.poll(() => chip.evaluate(button => Array.from(button.querySelectorAll('span'))
    .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
    .map(node => node.textContent))).toEqual([]);

  // Switching to another worktree clears the stale projectId instead of carrying it over.
  await chip.click();
  const menu = page.getByRole('menu', { name: '在工作树中新开会话' });
  await menu.getByRole('menuitemradio', { name: /k2-ui-art-book-new-map-fetch/ }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __launches: Array<Record<string, unknown>> }).__launches.at(-1))).toMatchObject({
    directory: '/work/demo/k2-ui-art-book-new-map-fetch',
    projectId: null,
    worktreeIntent: 'given',
  });
});

test('YOLO shows once per pane in a split and once in the title bar otherwise', async ({ page }) => {
  await installDesktop(page, 'split-yolo');
  const stage = await openWorkbench(page);
  const bar = stage.locator('header').first();
  const titleYolo = bar.locator('[class*="identitySub"] [data-mode="yolo"]');
  await expect(titleYolo).toHaveCount(1);
  await bar.locator('[data-grid-picker-trigger]').click();
  await page.locator('[data-grid-topology-option="2h"]').click();
  const paneHeads = stage.locator('[class*="paneHead"]');
  await expect(paneHeads).toHaveCount(2);
  // Each pane head states its own YOLO mode; the shared title bar no longer repeats it.
  for (const index of [0, 1]) await expect(paneHeads.nth(index).locator('[data-mode="yolo"]')).toHaveCount(1);
  await expect(titleYolo).toHaveCount(0);
  await bar.locator('[data-grid-picker-trigger]').click();
  await page.locator('[data-grid-topology-option="1"]').click();
  await expect(paneHeads).toHaveCount(0);
  await expect(titleYolo).toHaveCount(1);
});

test('a conversation with auto-approve on shows no title-bar badge; the composer switch owns toggling without duplicating it in the More menu (R7)', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      autoApprove: true,
      autoApproveToggle: true,
      info: { title: '权限演示会话', updatedAt: null, usage: null },
      timeline: [agentMessage('m1', '准备就绪。')],
    })],
  });
  await openAcpWorkbench(page);
  const stage = page.getByRole('region', { name: '当前会话' });
  const bar = stage.locator('header').first();
  const autoPill = page.locator('[data-acp-auto-approve-pill]');
  await expect(autoPill).toBeVisible();
  await expect(bar.locator('[data-acp-auto-approve-badge]')).toHaveCount(0);
  await expect(bar.locator('[class*="identitySub"] [data-mode="yolo"]')).toHaveCount(0);
  await expect(bar).not.toContainText('自动批准');

  // The More menu no longer duplicates Auto Approve (it lives solely in the composer bar).
  await bar.getByRole('button', { name: '更多终端操作', exact: true }).click();
  const menu = page.locator('[data-workbench-menu="root"]');
  await expect(menu.locator('[data-acp-menu-auto-approve]')).toHaveCount(0);
  await menu.locator('[data-workbench-menu-more]').click();
  await expect(page.locator('[data-workbench-menu="submenu"]').locator('[data-acp-menu-auto-approve]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // The composer pill toggles Auto Approve cleanly.
  await autoPill.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __acpTest: { autoApproveChanges: unknown[] } }).__acpTest.autoApproveChanges)).toContainEqual(['a1', false]);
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
  await menu.locator('[data-workbench-menu-more]').click();
  const viewSub = page.locator('[data-workbench-menu="submenu"][data-submenu-for="stage-more-submenu"]');
  await expect(viewSub).toBeVisible();
  const viewIcons = await viewSub.evaluate((root) =>
    [...root.querySelectorAll('[role="menuitem"]')].map((child) => child.querySelector('svg[data-icon]')?.getAttribute('data-icon') ?? ''),
  );
  const allActionIcons = [...topIcons.filter((icon) => icon !== 'more' && icon !== 'splitPlus'), ...createIcons, ...viewIcons];
  expect(new Set(allActionIcons).size).toBe(allActionIcons.length);
});

for (const chrome of ['macos', 'windows', 'linux'] as const) test(`the title starts at one place beside a conversation and a terminal, at every width and fold (${chrome})`, async ({ page }) => {
  await installAcpMock(page, {
    windowChrome: chrome,
    conversations: [snapshot({ id: 'chat', directory: 'C:/work/demo', timeline: [agentMessage('m1', 'ready')] } as never)],
    sessions: [{ id: 'tty', toolId: 'codex', projectId: null, directory: 'C:/work/demo', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 }],
  });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-native', chrome);
  const shell = page.locator('.shell');
  const title = page.getByRole('region', { name: '当前会话' }).locator('header h2').first();
  const starts: Record<string, number[]> = {};
  for (const folded of [false, true]) {
    if ((await shell.getAttribute('data-sidebar-collapsed') === 'true') !== folded) await page.locator('.sidebar-toggle').click();
    await expect(shell).toHaveAttribute('data-sidebar-collapsed', String(folded));
    // Switching sessions rebuilds the title. Exercise each kind once per fold, then resize it in place.
    for (const id of ['chat', 'tty']) {
      await page.locator(`[role="tab"][data-session-id="${id}"]`).click();
      await expect(page.locator(id === 'chat' ? '[data-acp-body="chat"]' : '[data-pane-session="tty"]').first()).toBeVisible();
      const bar = page.getByRole('region', { name: '当前会话' }).locator('header').first();
      const more = bar.getByRole('button', { name: '更多终端操作', exact: true });
      for (const width of [1160, 1280, 1920, 2560]) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const [text, panel, header, button, controls] = await Promise.all([
          title.boundingBox(), page.locator('main.content').boundingBox(), bar.boundingBox(), more.boundingBox(),
          page.locator('.window-control').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().left)),
        ]);
        const where = `${chrome} ${id} ${width} folded=${folded}`;
        (starts[`${folded}`] ??= []).push(Math.round(text!.x - panel!.x));
        expect(header!.height, where).toBe(40);
        for (const left of controls) expect(button!.x + button!.width, where).toBeLessThanOrEqual(left);
      }
    }
  }
  // Beside the panel's own edge nothing moves it: not the kind of session, the width or the fold.
  expect(new Set(Object.values(starts).flat()).size, `${chrome} ${JSON.stringify(starts)}`).toBe(1);
});

test('a new conversation has its input at the bottom, where the first message leaves it', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'fresh', directory: 'C:/work/demo', timeline: [] } as never)] });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openAcpWorkbench(page);
  const main = page.locator('[data-acp-main]');
  const card = main.locator('textarea').first();
  const words = page.locator('[data-acp-empty]');
  const box = async (node: typeof main) => (await node.boundingBox())!;
  const [area, input, said] = [await box(main), await box(card), await box(words.locator('h3'))];
  const bottom = input.y + input.height;
  expect(area.y + area.height - bottom).toBeLessThan(90);
  expect(said.y + said.height).toBeLessThan(input.y);
  await page.evaluate((item) => (window as any).__acpSessionState('fresh', { seq: 2, timeline: [item] }), agentMessage('m1', 'hello'));
  await expect(words).toHaveCount(0);
  await expect.poll(async () => { const now = await box(card); return Math.abs(now.y + now.height - bottom); }).toBeLessThanOrEqual(1);
});
