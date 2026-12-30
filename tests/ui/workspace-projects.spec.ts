import { mkdirSync, writeFileSync } from 'node:fs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openHome } from './loadApp';
import { installWorkspaceFixtures } from '../../scripts/capture-workspace-fixtures.mjs';

async function projectAction(page: Page, name: string) {
  await page.locator('[data-business-workspaces]').first().getByRole('button', { name: '项目操作', exact: true }).click();
  await page.getByRole('menu', { name: '项目操作' }).getByRole('menuitem', { name, exact: true }).click();
}

async function install(page: Page, repositories = 48, projectMode: 'normal' | 'yolo' = 'normal', cliMode: 'normal' | 'yolo' = 'normal') {
  await page.addInitScript(count => { (window as any).__workspaceRepositoryCount = count; }, repositories);
  await page.addInitScript(modes => { (window as any).__workspaceProjectMode = modes[0]; (window as any).__workspaceCliMode = modes[1]; }, [projectMode, cliMode]);
  await page.addInitScript(() => {
    const callbacks: Array<(value: unknown) => void> = [];
    const handlers: Record<string, number> = {};
    Object.assign(window, {
      isTauri: true,
      __emitWorkspaceLink: (url: string) => {
        const id = handlers['deep-link://new-url'];
        if (id === undefined) return false;
        callbacks[id]?.({ payload: [url] });
        return true;
      },
      __workspaceLinkReady: () => handlers['deep-link://new-url'] !== undefined,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (value: unknown) => void) => { callbacks.push(callback); return callbacks.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, launchForm: 'terminal', launch: { state: 'supported', reason: '' }, nativeConfig: { state: 'supported', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings' || command === 'set_preferred_terminal') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], worktreeLaunch: 'direct', cliMode: (window as any).__workspaceCliMode, projectMode: (window as any).__workspaceProjectMode };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'plugin:event|listen') { handlers[args.event] = args.handler; return args.handler; }
          if (command === 'plugin:event|unlisten') return null;
          if (command === 'workbench_replay') return { dataBase64: '', endOffset: 0, cols: 80, rows: 24 };
          if (command.startsWith('list_')) return [];
          if (command === 'get_registered_tool_workspace') return { profiles: [], snapshots: [], recoveryNeeded: [], common: null, customPath: null, probe: { selectedPath: '/fixture/codex', installations: [{ path: '/fixture/codex', version: '0.160.0', status: 'available' }], nativeFiles: [], interfaceFormats: [], providerPresets: [], dependencies: [], nativeWrites: { state: 'supported', reason: '' }, installUrl: '', upgradeHint: '' } };
          return null;
        },
      },
    });
  });
  await page.addInitScript(installWorkspaceFixtures);
  await page.goto('/');
  await openHome(page);
  await expect(page.locator('[data-business-workspaces]').first()).toBeVisible();
}

test('multi-repository projects search same-name paths, favorite, and launch the selected checkout', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await expect(project.locator('[data-repository-id]')).toHaveCount(48);
  await project.getByRole('textbox', { name: '搜索仓库名称或路径' }).fill('team-1/api');
  const row = project.locator('[data-repository-id]');
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: '收藏仓库', exact: true }).click();
  await expect(row.getByRole('button', { name: '取消收藏', exact: true })).toBeVisible();
  await row.getByLabel('api 工作目录').selectOption('/work/commerce/team-1/api-feature');
  await row.getByRole('button', { name: '启动会话', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(1);
  const request = await page.evaluate(() => (window as any).__workspaceFixture.launches[0]);
  expect(request.workspaceId).toBe('workspace-commerce');
  expect(request.repositoryId).toBe('repo-1');
  expect(request.request.directory).toBe('/work/commerce/team-1/api-feature');
  expect(request.request.worktreeIntent).toBe('given');
  expect(request.request.mode).toBe('normal');
  // The session is named by its directory; the business project is not part of its label.
  await expect(page.getByText(/api-feature/).first()).toBeVisible();
  await expect(page.getByText('电商平台 / api', { exact: true })).toHaveCount(0);
});

test('repository launch follows the project default YOLO mode', async ({ page }) => {
  await install(page, 48, 'yolo');
  const row = page.locator('[data-business-workspaces]').first().locator('[data-repository-id]').first();
  await row.getByRole('button', { name: '启动会话', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(1);
  const request = await page.evaluate(() => (window as any).__workspaceFixture.launches[0]);
  expect(request.request.mode).toBe('yolo');
});

test('scan cancellation preserves partial results and manifest attach requires preview', async ({ page }) => {
  await install(page);
  await page.evaluate(() => { (window as any).__workspaceFixture.scanDelayed = true; });
  const project = page.locator('[data-business-workspaces]').first();
  await projectAction(page, '扫描目录');
  const dialog = page.getByRole('dialog', { name: '选择要添加的仓库' });
  await dialog.getByRole('button', { name: '停止扫描' }).click();
  await expect(dialog.getByRole('status')).toContainText('扫描未完成');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await projectAction(page, '打开项目清单');
  const preview = page.getByRole('dialog', { name: '关联项目清单' });
  await expect(preview.getByText('shared-api', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__workspaceFixture.workspaces.length)).toBe(2);
  await preview.getByRole('button', { name: '关联项目', exact: true }).click();
  await expect(preview).not.toBeVisible();
  await expect(project).toContainText('已关联项目清单');
  expect(await page.evaluate(() => (window as any).__workspaceFixture.workspaces.length)).toBe(3);
});

const LINK_FILE = '%2Fwork%2Fshared.dev-workspace.json';

/** Opens a member row's own menu: the Twiglane handoff belongs to the repository, not the project. */
async function memberAction(page: Page, repositoryId: string, name: string) {
  const row = page.locator(`[data-business-workspaces] [data-repository-id="${repositoryId}"]`).first();
  await row.getByRole('button', { name: /的更多操作$/ }).click();
  await page.getByRole('menu', { name: /的更多操作$/ }).getByRole('menuitem', { name, exact: true }).click();
}

/** Seeds an already linked copy of the shared project, as a previous acceptance would leave it. */

test('v1 and malformed workspace links are refused without writing a project or opening a repository', async ({ page }) => {
  await install(page);
  for (const [url, message] of [
    ['cliora://workspace?v=1&file=%2Fwork%2Fshared.dev-workspace.json', '仅支持 v=2'],
    [`cliora://workspace?v=2&file=${LINK_FILE}&repository=not-a-member`, '没有链接指定的仓库'],
  ] as const) {
    await expect.poll(() => page.evaluate(url => (window as any).__emitWorkspaceLink(url), url)).toBe(true);
    await expect(page.locator('.error-banner')).toContainText(message);
    await page.locator('.error-banner').getByRole('button', { name: '关闭错误提示' }).click();
    await expect(page.locator('.error-banner')).toHaveCount(0);
  }
  await expect(page.getByRole('dialog', { name: '关联项目清单' })).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).__workspaceFixture.calls.map((item: any) => item.command));
  expect(calls.filter((command: string) => command === 'attach_workspace_manifest')).toHaveLength(0);
  expect(calls.filter((command: string) => command === 'launch_workspace_cli')).toHaveLength(0);
});

/** How many inbound v2 links the preview path actually read. */

test('missing repository directories are counted, filterable, and offer relinking without blocking the rest', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '需处理 1', exact: true }).click();
  const rows = project.locator('[data-repository-id]');
  await expect(rows).toHaveCount(1);
  const moved = project.locator('[data-repository-id="repo-46"]');
  await expect(moved).toHaveAttribute('data-unavailable', 'true');
  await expect(moved).toContainText('目录失效');
  await expect(moved.getByRole('button', { name: '启动会话', exact: true })).toHaveCount(0);
  await expect(moved).toContainText('目录不存在');
  await moved.getByRole('button', { name: '关联本机目录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.calls.filter((call: any) => call.command === 'relink_workspace_repository').length)).toBe(1);
  // Once relinked nothing needs attention: the list returns to every repository.
  await expect(project.getByRole('button', { name: /^需处理/ })).toHaveCount(0);
  await expect(rows).toHaveCount(48);
});

test('linked manifest opens in Twiglane with %20 encoding, Home slash focuses repo search, and same-name root repos stay disambiguated', async ({ page }) => {
  await install(page, 2);
  await page.evaluate(() => {
    const win = window as any;
    win.__openedUrls = [] as string[];
    win.__failTwiglaneOpen = false;
    const orig = win.__TAURI_INTERNALS__.invoke;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'open_external_url') {
        if (win.__failTwiglaneOpen) throw { message: '无法打开 Twiglane' };
        win.__openedUrls.push(args.url);
        return null;
      }
      return orig(command, args);
    };
    const ws = win.__workspaceFixture.workspaces[0];
    ws.manifestPath = '/work/my team/commerce.dev-workspace.json';
    ws.manifestRevision = 3;
    ws.repositories = [
      { id: 'r-root', name: 'api', favorite: false, locations: [{ id: 'l1', path: '/work/commerce/api', available: true, kind: 'git', worktrees: [] }] },
      { id: 'r-sub', name: 'api', favorite: false, locations: [{ id: 'l2', path: '/work/commerce/services/api', available: true, kind: 'git', worktrees: [] }] },
    ];
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: { workspace: ws } }));
  });

  const project = page.locator('[data-business-workspaces]').first();
  // Same-name repositories never leave the root-level one with an empty relative path.
  await expect(project.locator('[data-repository-id="r-root"]')).toContainText('commerce/api');
  await expect(project.locator('[data-repository-id="r-sub"]')).toContainText('services/api');

  // With <= 4 standalone projects, pressing "/" on Home focuses the Business Project search input.
  await page.locator('main').click({ position: { x: 8, y: 8 } });
  await page.keyboard.press('/');
  await expect(project.getByRole('textbox', { name: '搜索仓库名称或路径' })).toBeFocused();
  await page.keyboard.press('Escape');
  await project.getByRole('textbox', { name: '搜索仓库名称或路径' }).blur();

  // A linked manifest hands off the row's own repository: v2 names both the file and the member.
  await memberAction(page, 'r-root', '在 Twiglane 中打开');
  await expect.poll(() => page.evaluate(() => (window as any).__openedUrls)).toEqual([
    'twiglane://workspace?v=2&file=%2Fwork%2Fmy%20team%2Fcommerce.dev-workspace.json&repository=r-root',
  ]);

  // Failure surfaces cleanly in the project error banner.
  await page.evaluate(() => { (window as any).__failTwiglaneOpen = true; });
  await memberAction(page, 'r-sub', '在 Twiglane 中打开');
  await expect(project.getByRole('alert')).toContainText('无法打开 Twiglane');

  // Tools scope picker folds Business Project repositories under their project heading.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  await page.getByRole('button', { name: '配置范围', exact: true }).click();
  await expect(page.getByRole('option', { name: /^电商平台/ })).toBeVisible();
});

test('large business projects open as lines in two columns, with smart prefix groups and a card view that is kept', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await install(page, 48);
  const names = [
    ...Array.from({ length: 8 }, (_, i) => `demo-common-mod-${i}`),
    ...Array.from({ length: 8 }, (_, i) => `demo-app-service-${i}`),
    ...Array.from({ length: 4 }, (_, i) => `jobs-worker-${i}`),
  ];
  await page.evaluate((repoNames) => {
    const app = window as any;
    const orig = app.__TAURI_INTERNALS__.invoke;
    const largeWorkspace = [{
      id: 'ws-large',
      name: '示例项目',
      revision: 1,
      manifestPath: '/Users/dev/demo.dev-workspace.json',
      manifestRevision: 1,
      error: null,
      repositories: repoNames.map((name: string, index: number) => ({
        id: `r-${index}`,
        name,
        favorite: index === 0,
        locations: [{
          id: `loc-${index}`,
          hostId: 'local',
          path: `/Users/dev/project/sample-workspaces/${name}`,
          projectId: `p-${index}`,
          targetId: null,
          available: true,
          kind: 'repository',
          reason: null,
          worktrees: [{ path: `/Users/dev/project/sample-workspaces/${name}`, name, branch: 'main', current: true }],
        }],
      })),
    }];
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'list_business_workspaces') return largeWorkspace;
      if (command === 'refresh_workspace_manifest') return largeWorkspace[0];
      return orig(command, args);
    };
  }, names);
  await projectAction(page, '刷新项目');
  const project = page.locator('[data-business-workspaces]').first();
  const list = project.locator('[aria-label="清单中的仓库"]');
  await expect(project.locator('[data-repository-id="r-0"]')).toBeVisible();
  await expect(list).toHaveAttribute('data-view', 'list');
  // Two columns: the first two rows sit side by side.
  const first = (await project.locator('[data-repository-id="r-0"]').boundingBox())!;
  const second = (await project.locator('[data-repository-id="r-1"]').boundingBox())!;
  expect(Math.abs(first.y - second.y)).toBeLessThanOrEqual(2);
  expect(second.x).toBeGreaterThan(first.x + first.width - 1);

  // Smart prefix groups expand dominant `demo-*` into `demo-common` / `demo-app` alongside `jobs`.
  const groups = project.getByRole('group', { name: '按前缀分组' });
  await expect(groups.getByRole('button', { name: /demo-common/ })).toBeVisible();
  await expect(groups.getByRole('button', { name: /demo-app/ })).toBeVisible();
  await expect(groups.getByRole('button', { name: /jobs/ })).toBeVisible();
  await groups.getByRole('button', { name: /jobs/ }).click();
  await expect(project.locator('[data-repository-id]')).toHaveCount(4);
  await groups.getByRole('button', { name: /全部/ }).click();
  await expect(project.locator('[data-repository-id]')).toHaveCount(20);

  // Cards are one click away, and stay chosen.
  await project.getByRole('radio', { name: '卡片网格', exact: true }).click();
  await expect(list).toHaveAttribute('data-view', 'grid');
  const [card, next] = [(await project.locator('[data-repository-id="r-0"]').boundingBox())!, (await project.locator('[data-repository-id="r-1"]').boundingBox())!];
  expect(Math.abs(card.y - next.y)).toBeLessThanOrEqual(2);
  expect(card.height).toBeGreaterThan(first.height);
  await page.reload();
  await openHome(page);
  await expect(list).toHaveAttribute('data-view', 'grid');
});

/** Repositories, projects and recent sessions that answer late, as the desktop's own reads do. */
async function installLateHome(page: Page, repositories = 99, launched = [2, 3]) {
  await install(page, repositories);
  await page.addInitScript(launched => {
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    const sessions = Array.from({ length: 6 }, (_, index) => ({ id: `s${index}`, nativeId: `n${index}`, toolId: 'codex', title: `示例会话 ${index}`, cwd: `/work/demo-${index}`, updatedAt: Date.now() - index * 60_000, projectId: null }));
    const projects = [
      ...Array.from({ length: 4 }, (_, index) => ({ id: `p${index}`, name: `demo-${index}`, path: `/work/demo-${index}`, lastOpened: 1_790_000_000 })),
      ...launched.map(index => ({ id: `backed-${index}`, name: `service-${index}`, path: `/work/commerce/team-${index}/service-${index}`, workspaceBacked: true, lastOpened: index === 2 ? Math.floor(Date.now() / 1000) - 600 : 0 })),
      // Its record is still there, but no project lists the repository any more.
      { id: 'backed-gone', name: 'service-gone', path: '/work/commerce/service-gone', workspaceBacked: true, lastOpened: 0 },
    ].map(project => ({ available: true, preferredTool: 'codex', modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {}, ...project }));
    const delays: Record<string, number> = { list_projects: 60, list_history_sessions: 120, list_business_workspaces: 180 };
    app.__lateReads = 0;
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (delays[command]) await new Promise(resolve => setTimeout(resolve, delays[command]));
      const value = command === 'list_projects' ? projects : command === 'list_history_sessions' ? sessions : await invoke(command, args);
      if (command === 'list_business_workspaces') {
        for (const repo of value[0]?.repositories ?? []) if (launched.includes(Number(repo.id.replace('repo-', '')))) repo.locations[0].projectId = repo.id.replace('repo', 'backed');
        app.__lateReads++;
      }
      return value;
    };
  }, launched);
  await page.reload();
  await openHome(page);
  await expect(page.locator('[data-repository-id]').first()).toBeVisible();
}

test('a repository card is two lines, names its last use only when there is one, and hovering moves nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installLateHome(page);
  const project = page.locator('[data-business-workspaces]').first();
  const card = (id: string) => project.locator(`[data-repository-id="${id}"]`);
  await expect(card('repo-2').locator('time')).toHaveText('10分钟前');
  // Neither a repository without a record nor one with an empty timestamp keeps a place for it.
  await expect(card('repo-3').locator('time')).toHaveCount(0);
  await expect(card('repo-4').locator('time')).toHaveCount(0);
  // Two lines at the standard density, which automatic picks on this display.
  expect((await card('repo-2').boundingBox())!.height).toBeLessThanOrEqual(72);
  // The rows belong to the page: the list has no scroll box of its own.
  const list = project.locator('[data-view]');
  expect(await list.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);

  const boxes = () => card('repo-2').evaluate(node => [node, ...node.querySelectorAll('*')].map(item => { const box = item.getBoundingClientRect(); return [box.x, box.y, box.width, box.height].map(Math.round).join(); }));
  const star = card('repo-2').getByRole('button', { name: '收藏仓库', exact: true });
  const opacity = () => star.evaluate(node => getComputedStyle(node).opacity);
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe('0');
  const rest = await boxes();
  await card('repo-2').hover();
  await expect.poll(opacity).toBe('1');
  expect(await boxes()).toEqual(rest);
  await page.mouse.move(0, 0);
  await expect.poll(opacity).toBe('0');
  await star.focus();
  await expect.poll(opacity).toBe('1');
  expect(await boxes()).toEqual(rest);
});

/** Rows that need a path beside their name, alone and together. Every kind but `plain` has long branches and a last use; `detailed` also has a badge beside its longest name. */
const repositoryMixes = { plain: [], detailed: [], 'same name': ['twin'], missing: ['gone'], 'replaced checkout': ['fallback'], everything: ['twin', 'gone', 'fallback'] } as const;

/** One project per mix, two tools and every row action, as a real setup has them. */
async function installRepositoryMixes(page: Page, locale: 'zh' | 'en') {
  await page.addInitScript(({ mixes, locale }) => {
    localStorage.setItem('cliora:workspace-view-mode', 'list');
    localStorage.setItem('cliora:language', locale);
    const names = ['ax-commerce-dashboard-elements', 'ax-commerce-token-service', 'billing-console', 'ax-be-pos-coupon-service', 'knowledge-base', 'ax-be-erp-price-center', 'geo-service', 'ax-plugin-storage'];
    const remembered: Record<string, string> = {};
    const projects: any[] = [];
    const workspaces = Object.entries(mixes).map(([mix, kinds]) => {
      const repository = (id: string, name: string, path: string, index: number, gone = false) => {
        const branch = mix === 'plain' ? 'develop' : `feature/DEMO-${20418 + index}-rework-the-settlement-export`;
        if (mix !== 'plain') projects.push({ id: `used-${id}`, name, path, available: true, workspaceBacked: true, preferredTool: 'codex', lastOpened: Math.floor(Date.now() / 1000) - 47 * 60 - index * 86_400, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });
        // Every third one offers a second checkout, so a picker takes the place of the branch.
        const worktrees = [{ name, branch, path, current: true }, ...(index % 3 === 2 ? [{ name: `${name}-review`, branch: 'feature/review', path: `${path}-review`, current: false }] : [])];
        return { id, name, favorite: false, locations: [{ id: `location-${id}`, hostId: 'local', path, projectId: mix === 'plain' ? null : `used-${id}`, targetId: null, available: !gone, kind: mix === 'detailed' && index === 0 ? 'legacy' : 'repository', reason: gone ? '目录不存在' : null, worktrees: gone ? [] : worktrees }] };
      };
      const rows = names.map((name, index) => repository(`${mix}-${index}`, name, `/work/${mix}/mainline/${name}`, index));
      const add = (name: string, folder: string, gone = false) => rows.push(repository(`${mix}-${rows.length}`, name, `/work/${mix}/${folder}/${name}`, rows.length, gone));
      for (const kind of kinds as readonly string[]) {
        if (kind === 'twin') { add('settlement-gateway', 'mainline'); add('settlement-gateway', 'release-2026'); }
        else {
          add(`ax-be-hrm-${kind}-service`, 'mainline', kind === 'gone');
          if (kind === 'fallback') remembered[`${mix}\u0000${rows.at(-1)!.id}`] = `/work/${mix}/mainline/removed`;
        }
      }
      return { id: mix, name: mix, revision: 1, manifestPath: null, manifestRevision: null, error: null, repositories: rows };
    });
    localStorage.setItem('cliora:workspace-paths', JSON.stringify(remembered));
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    const tools = [{ id: 'codex', name: 'Codex' }, { id: 'claude_code', name: 'Claude Code' }];
    const preferences = { schema_version: 1, managed_tools: tools.map(tool => tool.id), theme: 'light', language: locale };
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'get_bootstrap' || command === 'set_language') return { preferences, tools };
      if (command === 'list_cli_adapters') return { registered: tools.map(tool => ({ ...tool, interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: true, launchForm: 'terminal', launch: { state: 'supported', reason: '' }, nativeConfig: { state: 'supported', reason: '' } })), managedIds: preferences.managed_tools, preservedUnknown: [] };
      if (command === 'list_projects') return projects;
      if (command === 'list_business_workspaces') return structuredClone(workspaces);
      if (command === 'refresh_workspace_manifest') return structuredClone(workspaces.find(item => item.id === args.workspaceId));
      return invoke(command, args);
    };
  }, { mixes: repositoryMixes, locale });
  await page.reload();
  await openHome(page);
}

type RepositoryLayout = { view: string; density: string; width: number; columns: number; lines: number; heights: number[]; narrowest: Record<string, number>; wrong: string[] };

/**
 * How each view lays its rows out at every density, the narrowest cut text of each kind, and everything that cannot be
 * read: in the room the window gives, or in a project area of each of these widths.
 */
const repositoryLayouts = (page: Page, views: string[] = ['list'], widths: number[] = [0], densities = ['compact', 'standard', 'relaxed']): Promise<RepositoryLayout[]> => page.locator('[data-business-workspaces] [data-view]').evaluate((list: HTMLElement, { views, widths, densities }) => {
  const shown = list.dataset.view!;
  const density = document.documentElement.dataset.density;
  const block = list.closest<HTMLElement>('[data-business-workspaces]')!;
  const layouts = widths.flatMap(width => views.flatMap(view => densities.map(density => {
    // Only the attribute differs between the views, so the rows need no new render.
    block.style.width = width ? `${width}px` : '';
    list.dataset.view = view;
    document.documentElement.dataset.density = density;
    const rows = [...list.querySelectorAll<HTMLElement>('[data-repository-id]')];
    const wrong: string[] = [];
    const narrowest: Record<string, number> = {};
    for (const row of rows) {
      const id = row.dataset.repositoryId;
      const name = row.querySelector<HTMLElement>('strong')!;
      // Whole, or at least this much of it.
      const need = (node: HTMLElement | null, least: number, what: string) => {
        if (!node?.getClientRects().length) return;
        if (node.clientWidth < node.scrollWidth) narrowest[what] = Math.min(narrowest[what] ?? Infinity, node.clientWidth);
        if (node.clientWidth < Math.min(node.scrollWidth, least)) wrong.push(`${id} ${what}: ${node.clientWidth} of ${node.scrollWidth}px`);
      };
      need(name.querySelector('button') ?? name, 140, 'name');
      for (const path of row.querySelectorAll<HTMLElement>('[data-essential] > span')) need(path, 140, 'path');
      // Elsewhere the path is a detail, but a few letters of one are only noise.
      need(row.querySelector('[class*="path"]:not([data-essential]) > span'), 60, 'extra path');
      for (const status of row.querySelectorAll<HTMLElement>('[data-essential] > em')) need(status, Infinity, 'status');
      // The branch gives way first; its start and its icon stay, and the tooltip has all of it.
      need(row.querySelector('[class*="branch"] > span'), 40, 'branch');
      const picker = row.querySelector('select');
      if (picker) {
        narrowest.picker = Math.min(narrowest.picker ?? Infinity, picker.offsetWidth);
        if (picker.offsetWidth < 72) wrong.push(`${id} picker: ${picker.offsetWidth}px`);
      }
      const parts = [name, ...row.querySelectorAll<HTMLElement>('[class*="path"], [class*="branch"], select, time')].flatMap(node => getComputedStyle(node).display === 'contents' ? [...node.children] : [node]).filter((node, index, all) => node.getClientRects().length && !all.some((other, at) => at !== index && node.contains(other))).map(node => node.getBoundingClientRect());
      const outer = row.getBoundingClientRect();
      // The actions lie over the end of the line while it is in use. The start of the name stays beside them.
      const overlay = row.querySelector<HTMLElement>('[class*="overlay"]')!.getBoundingClientRect();
      if (picker) {
        const box = picker.getBoundingClientRect();
        if (box.right > overlay.left + 1 && box.bottom > overlay.top + 1 && box.top < overlay.bottom - 1) wrong.push(`${id}: the actions cover the checkout picker`);
      }
      const start = name.getBoundingClientRect();
      if (overlay.right > outer.right + 1 || overlay.left < outer.left - 1) wrong.push(`${id}: the actions leave their row`);
      const button = row.querySelector('[data-row-primary]')?.getBoundingClientRect();
      if (button && button.top < start.bottom - 1 && overlay.left - start.left < Math.min(120, start.width)) wrong.push(`${id}: the actions cover the name`);
      parts.forEach((a, index) => {
        if (a.right > outer.right + 1 || a.left < outer.left - 1) wrong.push(`${id}: a part leaves its row`);
        for (const b of parts.slice(index + 1)) if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) wrong.push(`${id}: two parts overlap`);
      });
    }
    if (list.scrollWidth > list.clientWidth) wrong.push(`the ${view} is wider than its room`);
    const boxes = rows.map(row => row.getBoundingClientRect());
    // The launch control sits beside the actions on one line and above them on two.
    const [primary, actions] = ['primary', 'rowActions'].map(part => rows[0].querySelector(`[class*="${part}"]`)!.getBoundingClientRect());
    return { view, density, width: list.parentElement!.clientWidth, columns: new Set(boxes.map(box => Math.round(box.x))).size, lines: primary.left >= actions.right ? 1 : 2, heights: [...new Set(boxes.map(box => Math.round(box.height)))], narrowest, wrong };
  })));
  list.dataset.view = shown;
  block.style.width = '';
  if (density) document.documentElement.dataset.density = density; else delete document.documentElement.dataset.density;
  return layouts;
}, { views, widths, densities });

async function openRepositoryMix(page: Page, mix: string) {
  const block = page.locator('[data-business-workspaces]').first();
  await block.locator('button[data-select-trigger]').first().click();
  await page.getByRole('option', { name: new RegExp(`^${mix}`) }).click();
  await expect(block.locator(`[data-repository-id="${mix}-0"]`)).toBeVisible();
}

// Every width instead of the chosen ones below, for a change to the row layout. Not part of the suite:
// CLIORA_LAYOUT_SCAN=<report folder> npx playwright test workspace-projects --grep "layout scan"
const scanFolder = process.env.CLIORA_LAYOUT_SCAN;
if (scanFolder) for (const locale of ['zh', 'en'] as const) for (const folded of [false, true]) for (const mix of Object.keys(repositoryMixes)) {
  test(`layout scan: ${mix}, ${locale}, sidebar ${folded ? 'folded' : 'open'}`, async ({ page }) => {
    test.setTimeout(600_000);
    await page.addInitScript(value => localStorage.setItem('cliora:sidebar-collapsed', String(value)), folded);
    await install(page);
    await installRepositoryMixes(page, locale);
    await openRepositoryMix(page, mix);
    const found: Array<RepositoryLayout & { window: number }> = [];
    for (let window = 720; window <= 3000; window += 12) {
      await page.setViewportSize({ width: window, height: 1000 });
      for (const layout of await repositoryLayouts(page, ['list', 'grid'])) found.push({ window, ...layout });
    }
    mkdirSync(scanFolder, { recursive: true });
    writeFileSync(`${scanFolder}/${mix.replace(' ', '-')}-${locale}-${folded ? 'folded' : 'open'}.json`, JSON.stringify(found));
    expect(found.filter(layout => layout.wrong.length).map(({ window, view, density, width, wrong }) => `${window} ${view} ${density} (${width}px): ${wrong.join('; ')}`)).toEqual([]);
  });
}

/** Opens a project from the command palette, wherever the page currently is. */

/** Goes to another page with a search left behind, then asks for service-20 while its list is held. */

/** Lets the held read answer and gives a late reveal the time to do its harm. */

/** Saves a launch setting the way the settings page does; every read after it fails. */

