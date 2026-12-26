import { mkdirSync, writeFileSync } from 'node:fs';
import { type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { openHome } from './loadApp';
import { answerCommand, heldCommands, holdCommands, holdCommandsOnLoad, releaseCommands } from './heldCommands';
import { installWorkspaceFixtures } from '../../scripts/capture-workspace-fixtures.mjs';

async function projectAction(page: Page, name: string) {
  await page.locator('[data-business-workspaces]').first().getByRole('button', { name: '项目操作', exact: true }).click();
  await page.getByRole('menu', { name: '项目操作' }).getByRole('menuitem', { name, exact: true }).click();
}

async function chooseRepository(page: Page, search: string, option: RegExp) {
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.getByRole('button', { name: '工作目录 / 项目', exact: true }).click();
  await page.getByRole('textbox', { name: /搜索/ }).last().fill(search);
  await page.getByRole('option', { name: option }).first().click();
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

test('the new-session dialog starts from the saved default mode and follows the chosen place', async ({ page }) => {
  await install(page, 48, 'yolo', 'normal');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const modes = launcher.getByRole('radiogroup', { name: '启动模式' });
  await expect(modes.getByRole('radio', { name: /普通/ })).toHaveAttribute('aria-checked', 'true');
  await chooseRepository(page, 'team-0/api', /^api 电商平台/);
  await expect(modes.getByRole('radio', { name: /YOLO/ })).toHaveAttribute('aria-checked', 'true');
  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).__workspaceFixture.launches[0].request.mode)).toBe('yolo');
});

test('the new-session dialog uses the CLI default mode for a plain opening', async ({ page }) => {
  await install(page, 48, 'normal', 'yolo');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  const modes = launcher.getByRole('radiogroup', { name: '启动模式' });
  await expect(modes.getByRole('radio', { name: /YOLO/ })).toHaveAttribute('aria-checked', 'true');
});

test('a partial repository batch keeps the failure and retries only the failed selection', async ({ page }) => {
  await install(page);
  await page.evaluate(() => { (window as any).__workspaceFixture.failBatch = true; });
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '添加仓库', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '选择要添加的仓库' });
  await expect(dialog.getByText('Permission denied')).toBeVisible();
  await dialog.getByRole('button', { name: '添加所选 2 个仓库' }).click();
  await expect(dialog.getByRole('alert')).toContainText('/work/new/web');
  await expect(dialog.getByRole('button', { name: '添加所选 1 个仓库' })).toBeVisible();
  await page.evaluate(() => { (window as any).__workspaceFixture.failBatch = false; });
  await dialog.getByRole('button', { name: '添加所选 1 个仓库' }).click();
  await expect(dialog).not.toBeVisible();
  expect(await page.evaluate(() => (window as any).__workspaceFixture.workspaces[0].repositories.filter((repo: any) => repo.id.startsWith('added:')).length)).toBe(2);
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

test('a closed scan can finish while the next scan is still selecting candidates', async ({ page }) => {
  await install(page);
  await page.evaluate(() => { (window as any).__workspaceFixture.scanDelayed = true; });
  const dialog = page.getByRole('dialog', { name: '选择要添加的仓库' });
  await projectAction(page, '扫描目录');
  await expect(dialog.getByRole('button', { name: '停止扫描' })).toBeVisible();
  await page.evaluate(() => {
    const fixture = (window as any).__workspaceFixture;
    fixture.finishOldScan = fixture.scanResolve;
    fixture.scanResolve = null; // The native cancellation acknowledgement can arrive later.
  });
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await projectAction(page, '扫描目录');
  await expect(dialog.getByRole('button', { name: '停止扫描' })).toBeVisible();
  await page.evaluate(() => (window as any).__workspaceFixture.finishOldScan({ candidates: [], cancelled: true }));
  // The stop button must still belong to the second request and return its partial results.
  await dialog.getByRole('button', { name: '停止扫描' }).click();
  await expect(dialog.getByRole('button', { name: '添加所选 2 个仓库' })).toBeEnabled();
});

test('new workbench sessions carry the chosen business project without creating a worktree', async ({ page }) => {
  await install(page);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-business-workspaces]')).toHaveCount(0);
  await chooseRepository(page, 'team-0/api', /^api 电商平台/);
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目', exact: true })).toContainText('api');
  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(1);
  const launched = await page.evaluate(() => (window as any).__workspaceFixture.launches[0]);
  expect(launched.workspaceId).toBe('workspace-commerce');
  expect(launched.repositoryId).toBe('repo-0');
  expect(launched.request.directory).toBe('/work/commerce/team-0/api');
  expect(launched.request.worktreeIntent).toBe('given');
});

test('creating a new session from a sidebar directory group syncs businessSelection instead of keeping a stale repository', async ({ page }) => {
  await install(page);
  // Seed two active sessions so the sidebar renders distinct directory groups with "+" buttons.
  await page.evaluate(() => {
    const fixture = (window as any).__workspaceFixture;
    fixture.sessions = [
      { id: 'sess-repo-0', toolId: 'codex', projectId: null, directory: '/work/commerce/team-0/api', mode: 'normal', running: true, exitCode: null },
      { id: 'sess-repo-1', toolId: 'codex', projectId: null, directory: '/work/commerce/team-1/api', mode: 'normal', running: true, exitCode: null },
    ];
  });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');

  // First open the launcher and pick repo-0 so the launcher remembers repo-0 as its inherited workspace target.
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(launcher).toBeVisible();
  await chooseRepository(page, 'team-0/api', /^api 电商平台/);
  await page.keyboard.press('Escape');
  await expect(launcher).toBeHidden();

  // Now click "+" directly on repo-1's sidebar directory group and launch:
  // workspaceId/repositoryId must match repo-1 (not stale repo-0).
  const groupNewBtn = page.locator('[data-group-new*="/work/commerce/team-1/api"]').first();
  await expect(groupNewBtn).toBeVisible();
  await groupNewBtn.click();
  await expect(launcher).toBeVisible();
  await launcher.locator('[data-launcher-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(1);
  const launched = await page.evaluate(() => (window as any).__workspaceFixture.launches[0]);
  expect(launched.workspaceId).toBe('workspace-commerce');
  expect(launched.repositoryId).toBe('repo-1');
  expect(launched.request.directory).toBe('/work/commerce/team-1/api');
});

const LINK_FILE = '%2Fwork%2Fshared.dev-workspace.json';
const LINK_MEMBER = 'shared-api';
const VALID_LINK = `cliora://workspace?v=2&file=${LINK_FILE}&repository=${LINK_MEMBER}`;

/** Opens a member row's own menu: the Twiglane handoff belongs to the repository, not the project. */
async function memberAction(page: Page, repositoryId: string, name: string) {
  const row = page.locator(`[data-business-workspaces] [data-repository-id="${repositoryId}"]`).first();
  await row.getByRole('button', { name: /的更多操作$/ }).click();
  await page.getByRole('menu', { name: /的更多操作$/ }).getByRole('menuitem', { name, exact: true }).click();
}

/** Seeds an already linked copy of the shared project, as a previous acceptance would leave it. */
async function seedSharedProject(page: Page, options: { missing?: boolean; attached?: boolean } = {}) {
  await page.evaluate(options => {
    const fixture = (window as any).__workspaceFixture;
    fixture.linkAttached = options.attached === true;
    fixture.linkConflict = false;
    fixture.workspaces.push({
      id: 'shared-workspace', name: '共享研发项目', revision: 3,
      manifestPath: '/work/shared.dev-workspace.json', manifestRevision: 3, error: null,
      repositories: [{
        id: 'shared-api', name: 'shared-api', favorite: false,
        locations: [{ id: 'shared-location', hostId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', path: '/work/shared/api', projectId: null, targetId: null, available: options.missing !== true, kind: 'repository', reason: options.missing ? '目录不存在' : null, worktrees: options.missing ? [] : [{ name: 'main', branch: 'main', path: '/work/shared/api', current: true }] }],
      }],
    });
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: {} }));
  }, options);
}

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

test('unknown parameters and newer link versions keep the v2 preview contract', async ({ page }) => {
  await install(page);
  const preview = page.getByRole('dialog', { name: '关联项目清单' });
  for (const url of [
    // A newer sender may add fields; they must not break an older receiver.
    `${VALID_LINK}&adopt=1&future=1`,
    VALID_LINK.replace('v=2', 'v=3'),
  ]) {
    await expect.poll(() => page.evaluate(link => (window as any).__emitWorkspaceLink(link), url)).toBe(true);
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('shared-api');
    await preview.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(preview).toHaveCount(0);
  }
  const calls = await page.evaluate(() => (window as any).__workspaceFixture.calls.map((item: any) => item.command));
  expect(calls.filter((command: string) => command === 'preview_workspace_link')).toHaveLength(2);
});

for (const action of ['cancel', 'accept'] as const) {
  test(`a ${action === 'accept' ? 'accepted' : 'cancelled'} preview can reopen explicitly and stays consumed on returning home`, async ({ page }) => {
    await install(page);
    await expect.poll(() => page.evaluate(url => (window as any).__emitWorkspaceLink(url), VALID_LINK)).toBe(true);
    const preview = page.getByRole('dialog', { name: '关联项目清单' });
    await expect(preview).toBeVisible();
    if (action === 'cancel') await preview.getByRole('button', { name: '关闭', exact: true }).click();
    else await preview.getByRole('button', { name: '关联项目', exact: true }).click();
    await expect(preview).not.toBeVisible();
    // Accepting continues the sender's own member; cancelling leaves nothing to continue.
    const row = page.locator('[data-business-workspaces] [data-repository-id="shared-api"]').first();
    if (action === 'accept') await expect(row.getByRole('button', { name: '启动会话', exact: true })).toBeFocused();
    else await expect(page.locator('[data-business-workspaces] [data-repository-id="shared-api"]')).toHaveCount(0);
    // Reopening before navigating away exercises the lifetime of the same mounted intent.
    expect(await page.evaluate(url => (window as any).__emitWorkspaceLink(url), VALID_LINK)).toBe(true);
    await expect(preview).toBeVisible();
    expect(await linkPreviews(page)).toBe(2);
    await preview.getByRole('button', { name: action === 'cancel' ? '关闭' : '关联项目', exact: true }).click();
    await expect(preview).toHaveCount(0);
    const nav = page.getByRole('navigation', { name: '页面' });
    await nav.getByRole('button', { name: '工作台', exact: true }).click();
    await nav.getByRole('button', { name: '首页', exact: true }).click();
    await expect(page.locator('[data-business-workspaces]').first()).toBeVisible();
    await expect(preview).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__workspaceFixture.calls.filter((item: any) => item.command === 'attach_workspace_manifest').length)).toBe(action === 'accept' ? 2 : 0);
  });
}

/** How many inbound v2 links the preview path actually read. */
async function linkPreviews(page: Page) {
  return page.evaluate(() => (window as any).__workspaceFixture.calls.filter((item: any) => item.command === 'preview_workspace_link').length);
}

test('one delivery of the same v2 link reads it once and shows one preview', async ({ page }) => {
  await install(page);
  // A cold start can surface one URL through get_current and the running event: one handoff.
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceLinkReady())).toBe(true);
  expect(await page.evaluate(url => {
    const emit = (window as any).__emitWorkspaceLink;
    return emit(url) && emit(url);
  }, VALID_LINK)).toBe(true);
  await expect(page.getByRole('dialog', { name: '关联项目清单' })).toBeVisible();
  await expect.poll(() => linkPreviews(page)).toBe(1);
  await expect(page.getByRole('dialog', { name: '关联项目清单' })).toHaveCount(1);
});

test('an already linked project continues its source member without a second confirmation', async ({ page }) => {
  await install(page);
  await seedSharedProject(page, { attached: true });
  await expect.poll(() => page.evaluate(url => (window as any).__emitWorkspaceLink(url), VALID_LINK)).toBe(true);
  // Linked with the same content: no preview dialog, the member row is focused instead.
  await expect(page.getByRole('dialog', { name: '关联项目清单' })).toHaveCount(0);
  const row = page.locator('[data-business-workspaces] [data-repository-id="shared-api"]').first();
  await expect(row.getByRole('button', { name: '启动会话', exact: true })).toBeFocused();
  expect(await page.evaluate(() => (window as any).__workspaceFixture.calls.filter((item: any) => item.command === 'attach_workspace_manifest').length)).toBe(0);
  expect(await page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(0);
});

test('a source member without a local directory stays the repair context instead of another repository', async ({ page }) => {
  await install(page);
  await seedSharedProject(page, { attached: true, missing: true });
  await expect.poll(() => page.evaluate(url => (window as any).__emitWorkspaceLink(url), VALID_LINK)).toBe(true);
  const row = page.locator('[data-business-workspaces] [data-repository-id="shared-api"]').first();
  // The row explains why, and its primary action is the relink entry the fix needs.
  await expect(row).toContainText('目录失效');
  await expect(row.getByRole('button', { name: '关联本机目录', exact: true })).toBeFocused();
  await expect(page.locator('[data-business-workspaces]').first().getByRole('status')).toContainText('关联本机目录');
  // Nothing else was opened or written on the way.
  const calls = await page.evaluate(() => (window as any).__workspaceFixture.calls.map((item: any) => item.command));
  expect(calls.filter((command: string) => command.startsWith('launch_') || command === 'attach_workspace_manifest')).toHaveLength(0);
});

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

test('favorite repositories lead the list and the new-session directory picker', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const last = project.locator('[data-repository-id="repo-47"]');
  await last.getByRole('button', { name: '收藏仓库', exact: true }).click();
  await expect(project.locator('[data-repository-id]').first()).toHaveAttribute('data-repository-id', 'repo-47');
  await project.getByRole('button', { name: '收藏 1', exact: true }).click();
  await expect(project.locator('[data-repository-id]')).toHaveCount(1);

  // The new-session directory picker lists the favorite first and carries worktrees as choices.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await launcher.getByRole('button', { name: '工作目录 / 项目', exact: true }).click();
  // Repositories fold under their project: the heading shows the count and opens with a click.
  // Read this listbox itself: the dialog's connection-source picker is a native <select>, whose
  // <option> rows are the first role=option matches on the page.
  const options = page.getByRole('listbox', { name: '工作目录 / 项目' }).getByRole('option');
  const heading = options.nth(1);
  await expect(heading).toContainText('电商平台');
  await expect(heading).toHaveAttribute('aria-expanded', 'false');
  await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
  await expect(options.nth(2)).toContainText('service-47');
  await page.getByRole('textbox', { name: /搜索/ }).last().fill('team-1/api-feature');
  await expect(page.getByRole('option', { name: /^api · feature\/search/ })).toHaveCount(1);
});

test('narrow repository rows keep their name, path and worktree from overlapping', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 900 });
  await install(page);
  const row = page.locator('[data-business-workspaces]').first().locator('[data-repository-id="repo-1"]');
  const name = await row.locator('strong').first().boundingBox();
  // Rows drop the folder every repository shares; the header names it once.
  await expect(page.locator('[data-business-workspaces]').first()).toContainText('/work/commerce');
  const path = await row.getByText('team-1/api', { exact: true }).boundingBox();
  const rowBox = await row.boundingBox();
  expect(name && path && rowBox).toBeTruthy();
  // One line: the path follows the name.
  expect(path!.x).toBeGreaterThanOrEqual(name!.x + name!.width);
  expect(rowBox!.height).toBeLessThanOrEqual(44);
  expect(path!.y + path!.height).toBeLessThanOrEqual(rowBox!.y + rowBox!.height + 1);
});

test('hundreds of repositories narrow by several words and favorites update without re-listing', async ({ page }) => {
  await install(page, 400);
  const project = page.locator('[data-business-workspaces]').first();
  await expect(project.getByRole('heading', { name: /^仓库\s*400$/ })).toBeVisible();
  // Rows render in steps; reaching the end of the list brings the next ones without a click.
  await expect(project.locator('[data-repository-id]')).toHaveCount(60);
  await project.locator('[data-repository-id="repo-59"]').scrollIntoViewIfNeeded();
  await expect.poll(() => project.locator('[data-repository-id]').count()).toBeGreaterThan(60);
  const listings = () => page.evaluate(() => (window as any).__workspaceFixture.calls.filter((call: { command: string }) => call.command === 'list_business_workspaces').length);
  const search = project.getByRole('textbox', { name: '搜索仓库名称或路径' });
  // Every word must match the name or a path.
  await search.fill('commerce 37');
  // 37, 137, 237, 337 and 370-379.
  await expect(project.locator('[data-repository-id]')).toHaveCount(14);
  await expect(project.getByRole('status').filter({ hasText: '14 / 400 个' })).toBeVisible();
  await search.fill('service 137');
  const row = project.locator('[data-repository-id]');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-repository-id', 'repo-137');

  // A favorite updates its project from the operation result; no project is listed and probed again.
  const before = await listings();
  await row.getByRole('button', { name: '收藏仓库', exact: true }).click();
  await expect(row.getByRole('button', { name: '取消收藏', exact: true })).toBeVisible();
  await search.fill('no-such-repository');
  await expect(project.getByText('没有匹配的仓库')).toBeVisible();
  await project.getByRole('button', { name: '清除筛选', exact: true }).click();
  await expect(search).toHaveValue('');
  await expect(project.getByRole('status').filter({ hasText: '/ 400 个' })).toHaveCount(0);
  await expect(project.locator('[data-repository-id]').first()).toHaveAttribute('data-repository-id', 'repo-137');
  // Returning to the window soon after a listing does not re-check every repository either.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(await listings()).toBe(before);
  const refreshes = () => page.evaluate(() => (window as any).__workspaceFixture.calls
    .filter((call: { command: string }) => call.command === 'refresh_workspace_manifest')
    .map((call: { args: { workspaceId: string } }) => call.args.workspaceId));
  await projectAction(page, '刷新项目');
  await expect.poll(listings).toBe(before + 1);
  expect(await refreshes()).toEqual([]);

  await switchProject(page, /支付系统/);
  await expect.poll(refreshes).toEqual(['workspace-payments']);
  await switchProject(page, /电商平台/);
  await expect.poll(refreshes).toEqual(['workspace-payments', 'workspace-commerce']);
});

test('a failed project deletion keeps the checkout its members still resolve', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const commerce = project.locator('[data-repository-id="repo-0"]');
  await commerce.getByLabel('api 工作目录').selectOption('/work/commerce/team-0/api-feature');
  await page.evaluate(() => { (window as any).__workspaceFixture.failDelete = true; });
  await projectAction(page, '删除项目');
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: '删除项目' })).first();
  await confirm.getByRole('button', { name: '删除项目', exact: true }).click();
  await expect(project.getByRole('alert')).toContainText('项目文件被其他窗口占用');
  // The project is still there, so the choice it still resolves stays put.
  await expect(project.getByRole('button', { name: '选择业务项目' })).toContainText('电商平台');
  await expect(commerce.getByLabel('api 工作目录')).toHaveValue('/work/commerce/team-0/api-feature');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workspace-paths') || '{}'))).toEqual({ 'workspace-commerce\u0000repo-0': '/work/commerce/team-0/api-feature' });
});

test('project errors can be dismissed and the workbench rail is not filtered by project', async ({ page }) => {
  await install(page);
  await page.evaluate(() => { (window as any).__workspaceFixture.failBatch = true; });
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '添加仓库', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '选择要添加的仓库' });
  await dialog.getByRole('button', { name: '添加所选 2 个仓库' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  const alert = project.getByRole('alert').filter({ hasText: '/work/new/web' });
  await expect(alert).toBeVisible();
  await alert.getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect(alert).toHaveCount(0);

  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByText('所有业务项目')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '项目会话' })).toHaveCount(0);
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

test('a single-checkout project is one choice and folding a project keeps the list steady', async ({ page }) => {
  await install(page);
  await page.evaluate(() => {
    // The payments project keeps only its main checkout.
    const payments = (window as any).__workspaceFixture.workspaces[1];
    payments.repositories[0].locations[0].worktrees = [];
    payments.revision++;
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: { workspace: payments } }));
  });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await launcher.getByRole('button', { name: '工作目录 / 项目', exact: true }).click();

  // No "支付系统 ▸ payment-api" tree for one checkout: the repository row stands in for the project.
  await expect(page.getByRole('option', { name: /^支付系统/ })).toHaveCount(0);
  const single = page.getByRole('option', { name: /^payment-api/ });
  await expect(single).toContainText('支付系统');
  await expect(single).not.toHaveAttribute('data-indent', /.*/);

  // Folding never moves focus out of the search field and never overflows the list.
  const search = page.getByRole('textbox', { name: /搜索/ }).last();
  await expect(search).toBeFocused();
  const heading = page.getByRole('option', { name: /^电商平台/ });
  const list = page.getByRole('listbox');
  for (const expanded of ['true', 'false']) {
    await heading.click();
    await expect(heading).toHaveAttribute('aria-expanded', expanded);
    await expect(search).toBeFocused();
  }
  const overflow = await list.evaluate((element) => ({ x: element.scrollWidth - element.clientWidth, y: element.scrollHeight - element.clientHeight }));
  expect(overflow).toEqual({ x: 0, y: 0 });

  await single.click();
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目', exact: true })).toContainText('payment-api');
  await expect(launcher.getByRole('button', { name: '工作目录 / 项目', exact: true })).toHaveAttribute('title', /支付系统 \/ payment-api/);
});

test('a favorite flips at once without disabling the list and reverts when saving fails', async ({ page }) => {
  await install(page);
  await page.evaluate(() => {
    const win = window as any;
    const orig = win.__TAURI_INTERNALS__.invoke;
    win.__favoriteGate = null;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'favorite_workspace_repository') {
        await new Promise(resolve => { win.__favoriteGate = resolve; });
        if (win.__failFavorite) throw { message: '收藏未保存' };
      }
      return orig(command, args);
    };
  });
  const project = page.locator('[data-business-workspaces]').first();
  const row = project.locator('[data-repository-id="repo-5"]');
  await row.getByRole('button', { name: '收藏仓库', exact: true }).click();
  // Pressed before the save returns, and other rows can still launch meanwhile.
  await expect(row.getByRole('button', { name: '取消收藏', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(project.locator('[data-repository-id="repo-6"]').getByRole('button', { name: '启动会话', exact: true })).toBeEnabled();
  await page.evaluate(() => (window as any).__favoriteGate());
  await expect(project.locator('[data-repository-id]').first()).toHaveAttribute('data-repository-id', 'repo-5');

  await page.evaluate(() => { (window as any).__failFavorite = true; });
  const other = project.locator('[data-repository-id="repo-7"]');
  await other.getByRole('button', { name: '收藏仓库', exact: true }).click();
  await expect(other.getByRole('button', { name: '取消收藏', exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).__favoriteGate());
  await expect(other.getByRole('button', { name: '收藏仓库', exact: true })).toBeVisible();
  await expect(project.getByRole('alert')).toContainText('收藏未保存');
});

test('Enter in the search starts the one remaining repository with the chosen CLI', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const search = project.getByRole('textbox', { name: '搜索仓库名称或路径' });
  // Several matches: Enter does nothing.
  await search.fill('service-1');
  await search.press('Enter');
  await search.fill('service-12');
  await expect(project.locator('[data-repository-id]')).toHaveCount(1);
  await search.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.map((call: any) => call.repositoryId))).toEqual(['repo-12']);
});

async function switchProject(page: Page, name: RegExp) {
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '选择业务项目' }).click();
  await page.getByRole('option', { name }).click();
  return project;
}

test('a vanished member checkout falls back to an available one and says why', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const commerce = project.locator('[data-repository-id="repo-0"]');
  await commerce.getByLabel('api 工作目录').selectOption('/work/commerce/team-0/api-feature');
  // The remembered worktree disappears from the project; a different one is still there.
  await page.evaluate(() => {
    const fixture = (window as any).__workspaceFixture;
    fixture.setWorktrees('workspace-commerce', 'repo-0', [
      { name: 'main', branch: 'main', path: '/work/commerce/team-0/api', current: true },
      { name: 'hotfix', branch: 'hotfix/urgent', path: '/work/commerce/team-0/api-hotfix', current: false },
    ]);
  });
  await expect(commerce.getByLabel('api 工作目录')).toHaveValue('/work/commerce/team-0/api');
  await expect(commerce).toContainText('上次的工作目录已不可用');
  // Another checkout is still offered, so the note may point at choosing it.
  const fallback = commerce.locator('em').filter({ hasText: '上次的工作目录已不可用' });
  await expect(fallback).toHaveText('上次的工作目录已不可用，已回退到可用目录');
  await expect(fallback).toHaveAttribute('title', /选中其他目录即可替换这次回退/);
  await expect(fallback).toHaveAttribute('title', /api-feature/);
  // Choosing again replaces the fallback; starting then uses that choice.
  await commerce.getByLabel('api 工作目录').selectOption('/work/commerce/team-0/api-hotfix');
  await expect(commerce).not.toContainText('上次的工作目录已不可用');
  await commerce.getByRole('button', { name: '启动会话', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).__workspaceFixture.launches[0].request.directory)).toBe('/work/commerce/team-0/api-hotfix');
});

test('two projects that claim the same repository id keep their own checkout', async ({ page }) => {
  await install(page);
  await page.evaluate(() => {
    const fixture = (window as any).__workspaceFixture;
    // A second project declares the same repository id over its own host directory.
    fixture.workspaces.push({
      id: 'workspace-twin', name: '镜像项目', revision: 1, manifestPath: null, manifestRevision: null, error: null,
      repositories: [{
        id: 'repo-0', name: 'api', favorite: false,
        locations: [{
          id: 'location-twin', hostId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', path: '/work/twin/team-0/api', projectId: null, targetId: null, available: true, kind: 'repository', reason: null,
          worktrees: [{ name: 'main', branch: 'main', path: '/work/twin/team-0/api', current: true }, { name: 'feature', branch: 'feature/search', path: '/work/twin/team-0/api-feature', current: false }],
        }],
      }],
    });
    // No project in the detail: the page lists the projects again and picks the twin up.
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: {} }));
  });
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '选择业务项目' }).click();
  await expect(page.getByRole('option', { name: /^镜像项目/ })).toBeVisible();
  await page.getByRole('option', { name: /^电商平台/ }).click();
  await project.locator('[data-repository-id="repo-0"]').getByLabel('api 工作目录').selectOption('/work/commerce/team-0/api-feature');

  // The same repository id in another project starts from its own main checkout.
  await switchProject(page, /^镜像项目/);
  const twin = project.locator('[data-repository-id="repo-0"]');
  await expect(twin.getByLabel('api 工作目录')).toHaveValue('/work/twin/team-0/api');
  await twin.getByLabel('api 工作目录').selectOption('/work/twin/team-0/api-feature');
  // Both choices keep their project, also after the browser remounts on the next Home visit.
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '工作台', exact: true }).click();
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  const after = page.locator('[data-business-workspaces]').first();
  await expect(after.locator('[data-repository-id="repo-0"]').getByLabel('api 工作目录')).toHaveValue('/work/twin/team-0/api-feature');
  await switchProject(page, /^电商平台/);
  await expect(after.locator('[data-repository-id="repo-0"]').getByLabel('api 工作目录')).toHaveValue('/work/commerce/team-0/api-feature');
  await after.locator('[data-repository-id="repo-0"] [data-row-primary]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches[0]?.request.directory)).toBe('/work/commerce/team-0/api-feature');
});

test('a remembered checkout that is no longer available falls back without borrowing another project', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cliora:workspace-paths', JSON.stringify({
      'workspace-commerce\u0000repo-0': '/work/commerce/team-0/api-removed',
      'workspace-payments\u0000pay-api': '/work/payments/api-feature',
    }));
  });
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const commerce = project.locator('[data-repository-id="repo-0"]');
  // The stored checkout is gone, so the row starts in the main checkout and says why.
  await expect(commerce.getByLabel('api 工作目录')).toHaveValue('/work/commerce/team-0/api');
  await expect(commerce).toContainText('上次的工作目录已不可用');
  await switchProject(page, /^支付系统/);
  await expect(project.locator('[data-repository-id="pay-api"]').getByLabel('payment-api 工作目录')).toHaveValue('/work/payments/api-feature');
  await switchProject(page, /^电商平台/);
  await expect(commerce.getByLabel('api 工作目录')).toHaveValue('/work/commerce/team-0/api');
});

test('deleting a project trims only the checkouts it owned', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cliora:workspace-paths', JSON.stringify({
      'workspace-commerce\u0000repo-0': '/work/commerce/team-0/api-feature',
      'workspace-payments\u0000pay-api': '/work/payments/api-feature',
    }));
  });
  await install(page);
  await projectAction(page, '删除项目');
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: '删除项目' })).first();
  await expect(confirm).toContainText('仓库目录、分支和会话都不受影响');
  await confirm.getByRole('button', { name: '删除项目', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.calls.filter((call: any) => call.command === 'delete_business_workspace').map((call: any) => call.args.workspaceId))).toEqual(['workspace-commerce']);
  const project = page.locator('[data-business-workspaces]').first();
  await expect(project.locator('[data-repository-id]').first()).not.toHaveAttribute('data-repository-id', /^repo-/);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:workspace-paths') || '{}'))).toEqual({ 'workspace-payments\u0000pay-api': '/work/payments/api-feature' });
});

test('creating the first project keeps the keyboard in the new project', async ({ page }) => {
  await page.addInitScript(() => { (window as any).__workspaceEmptyProjects = true; });
  await page.setViewportSize({ width: 1360, height: 900 });
  await install(page);
  const block = page.locator('[data-business-workspaces]').first();
  // Empty business workspace renders as a compact single-band bar with no overflow at 1360px / 720px.
  const bar = block.locator('[data-empty-workspace]');
  await expect(bar).toBeVisible();
  const barBox = await bar.boundingBox();
  expect(barBox).not.toBeNull();
  expect(barBox!.height).toBeLessThanOrEqual(72);
  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `width ${width}`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  await block.getByRole('button', { name: '新建项目', exact: true }).click();
  const create = page.getByRole('dialog', { name: '新建项目' });
  await create.getByRole('textbox', { name: '项目名称' }).fill('发布平台');
  await create.getByRole('button', { name: '保存', exact: true }).click();
  await expect(create).toHaveCount(0);
  // The dialog's trigger belonged to the intro, which the first project replaced: the keyboard
  // continues in the new project instead of falling back to the page.
  const project = page.locator('[data-business-workspaces]').first();
  await expect(project.getByRole('button', { name: '添加仓库', exact: true })).toBeFocused();
});

test('creating a project and adding its members report the result and keep the keyboard in place', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const actions = project.getByRole('button', { name: '项目操作', exact: true });
  await actions.click();
  await page.getByRole('menuitem', { name: '新建项目', exact: true }).click();
  const create = page.getByRole('dialog', { name: '新建项目' });
  await create.getByRole('textbox', { name: '项目名称' }).fill('发布平台');
  await create.getByRole('button', { name: '保存', exact: true }).click();
  await expect(create).toHaveCount(0);
  // The new project is selected and holds the keyboard it had before the dialog opened.
  await expect(project.getByRole('button', { name: '选择业务项目' })).toContainText('发布平台');
  await expect(actions).toBeFocused();

  await project.getByRole('button', { name: '添加仓库', exact: true }).click();
  const batch = page.getByRole('dialog', { name: '选择要添加的仓库' });
  await batch.getByRole('button', { name: '添加所选 2 个仓库' }).click();
  await expect(batch).toHaveCount(0);
  await expect(project.getByRole('status').filter({ hasText: '已加入 2 个仓库' })).toBeVisible();
  await expect(project.locator('[data-repository-id]')).toHaveCount(2);
  await expect(project.getByRole('button', { name: '添加仓库', exact: true })).toBeFocused();
});

test('relinking, cancelling a removal and removing a member keep the result and the keyboard in place', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '需处理 1', exact: true }).click();
  const moved = project.locator('[data-repository-id="repo-46"]');
  await moved.getByRole('button', { name: '关联本机目录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.calls.filter((call: any) => call.command === 'relink_workspace_repository').length)).toBe(1);
  // The repaired row takes the keyboard instead of dropping it on the page, and needs no attention.
  await expect(moved.getByRole('button', { name: '启动会话', exact: true })).toBeFocused();
  await expect(project.getByRole('button', { name: /^需处理/ })).toHaveCount(0);

  const removed = () => page.evaluate(() => (window as any).__workspaceFixture.calls.filter((call: any) => call.command === 'remove_workspace_repository').map((call: any) => call.args.repositoryId));
  const last = project.locator('[data-repository-id="repo-47"]');
  await last.getByRole('button', { name: 'service-47 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '移出项目', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '移出项目' });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(await removed()).toEqual([]);
  await expect(last.getByRole('button', { name: 'service-47 的更多操作' })).toBeFocused();

  // Confirming removes only the membership and continues on the row that takes its place.
  await last.getByRole('button', { name: 'service-47 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '移出项目', exact: true }).click();
  await page.getByRole('dialog', { name: '移出项目' }).getByRole('button', { name: '移出项目', exact: true }).click();
  await expect.poll(removed).toEqual(['repo-47']);
  await expect(last).toHaveCount(0);
  await expect(project.locator('[data-repository-id="repo-46"]').getByRole('button', { name: '启动会话', exact: true })).toBeFocused();
});

test('a long project name stays readable and the primary actions stay reachable at the minimum window', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const long = '电商平台与内容分发中心（华东一区）';
  await page.evaluate(name => {
    const workspace = (window as any).__workspaceFixture.workspaces[0];
    workspace.name = name;
    workspace.revision++;
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: { workspace } }));
  }, long);
  // A truncated trigger still names the whole project, so a long name stays identifiable.
  await expect(project.getByRole('button', { name: '选择业务项目' })).toHaveAttribute('title', new RegExp(long));
  await expect(project.getByRole('button', { name: '添加仓库', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(project.locator('[data-repository-id="repo-0"]').getByRole('button', { name: '启动会话', exact: true })).toBeInViewport({ ratio: 1 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});

test('the project fallback and its actions read in English too', async ({ page }) => {
  await install(page);
  // The stored interface language is synced through set_language, which returns the new bootstrap.
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    const internals = (window as any).__TAURI_INTERNALS__;
    const original = internals.invoke;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => command === 'set_language'
      ? { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', language: args.language }, tools: [{ id: 'codex', name: 'Codex' }] }
      : original(command, args);
  });
  await page.reload();
  await openHome(page);
  const project = page.locator('[data-business-workspaces]').first();
  const row = project.locator('[data-repository-id="repo-0"]');
  await expect(project.getByRole('button', { name: 'Select project' })).toBeVisible();
  await row.getByLabel('api Working directory').selectOption('/work/commerce/team-0/api-feature');
  await page.evaluate(() => {
    (window as any).__workspaceFixture.setWorktrees('workspace-commerce', 'repo-0', [{ name: 'main', branch: 'main', path: '/work/commerce/team-0/api', current: true }]);
  });
  await expect(row).toContainText('The previous working directory is unavailable');
  // One checkout left means no picker, so the note names the directory used instead.
  const fallback = row.locator('em').filter({ hasText: 'The previous working directory is unavailable' });
  await expect(fallback).toHaveText('The previous working directory is unavailable; /work/commerce/team-0/api is used instead');
  await expect(fallback).toHaveAttribute('title', /api-feature/);
  await expect(fallback).not.toHaveAttribute('title', /Choosing another directory/);
});

test('a missing checkout keeps its status readable at medium widths', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '需处理 1', exact: true }).click();
  const status = project.locator('[data-repository-id="repo-46"] em');
  await expect(status).toHaveText('目录失效 · 目录不存在');
  // Neither the status nor any path text beside it is clipped to a stray "/".
  const clipped = await status.evaluate(node => [node, ...Array.from(node.parentElement!.querySelectorAll('span'))].filter(item => item.scrollWidth > item.clientWidth + 1).map(item => item.textContent));
  expect(clipped).toEqual([]);
});

test('a worktree fallback keeps the checkout path readable at medium widths', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  const row = project.locator('[data-repository-id="repo-0"]');
  await row.getByLabel('api 工作目录').selectOption('/work/commerce/team-0/api-feature');
  await page.evaluate(() => {
    (window as any).__workspaceFixture.setWorktrees('workspace-commerce', 'repo-0', [
      { name: 'main', branch: 'main', path: '/work/commerce/team-0/api', current: true },
      { name: 'hotfix', branch: 'hotfix/urgent', path: '/work/commerce/team-0/api-hotfix', current: false },
    ]);
  });
  await expect(row.locator('em').filter({ hasText: '上次的工作目录已不可用' })).toBeVisible();
  // The note wraps instead of squeezing same-named checkouts into an indistinguishable prefix.
  const path = row.getByText('team-0/api', { exact: true });
  await expect(path).toBeVisible();
  expect(await path.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  // The status itself is never cut to an ellipsis either.
  const note = row.locator('em').filter({ hasText: '上次的工作目录已不可用' });
  expect(await note.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && getComputedStyle(node).textOverflow !== 'ellipsis')).toBe(true);
});

test('a uniquely named repository reads as one line and lines up with its neighbours', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('radio', { name: '紧凑列表', exact: true }).click();
  const unique = project.locator('[data-repository-id="repo-2"]');
  await expect(unique).toBeVisible();
  await expect(unique.locator('em')).toHaveCount(0);
  // One line each, whether or not a path or a checkout picker has to tell the row apart.
  const height = async (id: string) => Math.round((await project.locator(`[data-repository-id="${id}"]`).boundingBox())!.height);
  expect(await height('repo-2')).toBeLessThanOrEqual(44);
  expect(await height('repo-0')).toBe(await height('repo-2'));
  const launch = async (id: string) => (await project.locator(`[data-repository-id="${id}"] [data-row-primary]`).boundingBox())!.x;
  expect(Math.abs(await launch('repo-0') - await launch('repo-2'))).toBeLessThanOrEqual(1);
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

test('home returns to exactly the position it was left at, however late its reads answer', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installLateHome(page);
  const main = page.locator('main.content');
  const nav = page.getByRole('navigation', { name: '页面' });
  const reads = () => page.evaluate(() => (window as any).__lateReads);
  // Deep in the first rows, and at the end once every step has been rendered.
  for (const share of [0.4, 1]) {
    await expect.poll(() => main.evaluate((el, at) => {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * at;
      return document.querySelectorAll('[data-repository-id]').length;
    }, share)).toBe(share === 1 ? 99 : 60);
    const before = await main.evaluate(el => el.scrollTop);
    expect(before).toBeGreaterThan(200);
    const known = await reads();
    await nav.getByRole('button', { name: '资料库', exact: true }).click();
    await expect(page.locator('[data-business-workspaces]')).toHaveCount(0);
    await nav.getByRole('button', { name: '首页', exact: true }).click();
    // Right away, and still after the last read has replaced the list.
    await expect.poll(() => main.evaluate(el => el.scrollTop)).toBe(before);
    await expect.poll(reads).toBeGreaterThan(known);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await main.evaluate(el => el.scrollTop)).toBe(before);
  }
});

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

test('without hover the secondary repository actions are always shown', freshPage('a touch context'), async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 1160, height: 780 }, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    await install(page);
    expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
    const row = page.locator('[data-business-workspaces]').first().locator('[data-repository-id="repo-2"]');
    for (const name of ['收藏仓库', /的更多操作$/]) {
      // The page itself fades in when it opens; an action hidden until hover would stay at 0.
      await expect.poll(() => row.getByRole('button', { name }).evaluate(node => { let value = 1; for (let item: Element | null = node; item; item = item.parentElement) value *= Number(getComputedStyle(item).opacity); return value; })).toBe(1);
    }
  } finally { await context.close(); }
});

test('the keyboard alone finds a repository, starts it and reaches its other actions', async ({ page }) => {
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await page.keyboard.press('/');
  await expect(project.getByRole('textbox', { name: '搜索仓库名称或路径' })).toBeFocused();
  await page.keyboard.type('service-1');
  await expect(project.locator('[data-repository-id]')).toHaveCount(10);
  await page.keyboard.press('ArrowDown');
  await expect(project.locator('[data-repository-id="repo-10"] [data-row-primary]')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(project.getByRole('button', { name: 'service-10 的更多操作' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.map((call: any) => call.repositoryId))).toEqual(['repo-10']);
});

test('the view switch stays inside its track at every density and keeps a saved choice', async ({ page }) => {
  await page.addInitScript(() => { if (!localStorage.getItem('cliora:workspace-view-mode')) localStorage.setItem('cliora:workspace-view-mode', 'grid'); });
  await install(page);
  const project = page.locator('[data-business-workspaces]').first();
  await expect(project.locator('[data-view]')).toHaveAttribute('data-view', 'grid');
  const views = project.getByRole('radiogroup', { name: '仓库视图' });
  for (const density of ['compact', 'standard', 'relaxed']) {
    await page.evaluate(value => { document.documentElement.dataset.density = value; }, density);
    const outside = await views.evaluate(track => {
      const outer = track.getBoundingClientRect();
      return [...track.querySelectorAll('button, svg')].filter(node => { const box = node.getBoundingClientRect(); return box.top < outer.top || box.bottom > outer.bottom || box.left < outer.left || box.right > outer.right; }).length;
    });
    expect(outside, density).toBe(0);
  }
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

// English has the widest wording beside a name, so it takes every mix, in two halves to keep each test short; Chinese
// takes the longest name with a badge and all kinds of paths together.
for (const [locale, mixes] of [
  ['en', ['plain', 'detailed', 'same name']], ['en', ['missing', 'replaced checkout', 'everything']], ['zh', ['detailed', 'everything']],
] as const) {
  test(`every repository name stays readable beside paths, branches and last uses (${locale}: ${mixes.join(', ')})`, async ({ page }) => {
    await install(page);
    await installRepositoryMixes(page, locale);
    const found: Record<string, string[]> = {};
    for (const mix of mixes) {
      await openRepositoryMix(page, mix);
      const check = (where: string, layouts: RepositoryLayout[]) => {
        for (const { view, density, width, columns, lines, wrong } of layouts) {
          if (view === 'list') {
            // Always one line, and two columns only where each shows a whole name and a whole branch.
            const expected = { lines: 1, columns: width >= 1100 ? 2 : 1 };
            if (lines !== expected.lines || columns !== expected.columns) wrong.push(`${lines} lines in ${columns} columns instead of ${expected.lines} in ${expected.columns}`);
          }
          if (wrong.length) found[`${mix}, ${where}, ${view} ${density} (${width}px)`] = wrong;
        }
      };
      for (const width of [720, 1160, 1440, 1920]) {
        await page.setViewportSize({ width, height: 1000 });
        check(`${width}px window`, await repositoryLayouts(page, ['list', 'grid']));
      }
      // Both sides of every width at which the list changes, and of those at which a card column is added, with the
      // least and the most room beside a name.
      check('breakpoints', await repositoryLayouts(page, ['list'], [444, 480, 560, 960, 1100, 1200].flatMap(width => [width - 1, width]), ['compact', 'relaxed']));
      check('breakpoints', await repositoryLayouts(page, ['grid'], [444, 616, 668, 928, 1006, 1240, 1344].flatMap(width => [width - 1, width]), ['compact', 'relaxed']));
    }
    expect(found).toEqual({});
  });
}

test('searching keeps the repository list layout that fits the whole project', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await install(page);
  await installRepositoryMixes(page, 'zh');
  const block = page.locator('[data-business-workspaces]').first();
  await switchProject(page, /^same name/);
  expect((await repositoryLayouts(page))[0].columns).toBe(2);
  // Fewer repositories are left, and the list stays as it was.
  await block.getByRole('textbox', { name: '搜索仓库名称或路径' }).fill('ax-');
  await expect(block.locator('[data-repository-id]')).toHaveCount(5);
  expect((await repositoryLayouts(page))[0].columns).toBe(2);
  await switchProject(page, /^replaced checkout/);
  await expect(block.locator('[class*="reason"]')).toHaveCount(1);
  expect((await repositoryLayouts(page))[0].columns).toBe(2);
});

/** Opens a project from the command palette, wherever the page currently is. */
async function openFromPalette(page: Page, name: string) {
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速前往' });
  await palette.getByRole('combobox').fill(name);
  await palette.getByRole('option', { name: new RegExp(name) }).first().click();
  await expect(palette).toHaveCount(0);
}

// Leaving home drops its list and rendered rows; staying keeps them. The view only changes how rows are drawn.
for (const [view, from] of [['list', 'another page'], ['grid', 'home itself']] as const) {
  test(`the palette reveals a repository hidden by a home search left behind: ${view}, from ${from}`, async ({ page }) => {
    await page.addInitScript(mode => localStorage.setItem('cliora:workspace-view-mode', mode), view);
    await page.setViewportSize({ width: 1160, height: 780 });
    await installLateHome(page, 99, [20, 90]);
    const project = page.locator('[data-business-workspaces]').first();
    await expect(project.locator('[data-view]')).toHaveAttribute('data-view', view);
    const search = project.getByRole('textbox', { name: '搜索仓库名称或路径' });
    // The second one is also beyond the first step of rendered rows.
    for (const index of [20, 90]) {
      await search.fill('service-1');
      await expect(project.locator('[data-repository-id]')).toHaveCount(10);
      if (from === 'another page') {
        await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
        await expect(project).toHaveCount(0);
      }
      await openFromPalette(page, `service-${index}`);
      const target = project.locator(`[data-repository-id="repo-${index}"] [data-row-primary]`);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
      await expect(search).toHaveValue('');
      // Done once: a search typed afterwards belongs to the user.
      await search.fill('service-3');
      await expect(project.locator('[data-repository-id]')).toHaveCount(10);
      await expect(search).toBeFocused();
    }
  });
}

test('revealing a repository that no project lists any more ends at the projects and leaves later searches alone', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installLateHome(page);
  const project = page.locator('[data-business-workspaces]').first();
  const search = project.getByRole('textbox', { name: '搜索仓库名称或路径' });
  await search.fill('service-1');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  const known = await page.evaluate(() => (window as any).__lateReads);
  await openFromPalette(page, 'service-gone');
  await expect.poll(() => page.evaluate(() => (window as any).__lateReads)).toBeGreaterThan(known);
  await expect(project.getByRole('button', { name: '选择业务项目' })).toBeInViewport();
  await search.fill('service-3');
  await expect(project.locator('[data-repository-id]')).toHaveCount(10);
  // Another read must not replay the request either.
  await projectAction(page, '刷新项目');
  await expect.poll(() => page.evaluate(() => (window as any).__lateReads)).toBeGreaterThan(known + 1);
  await page.locator('main.content').evaluate(el => { el.scrollTop = 0; });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(search).toHaveValue('service-3');
  expect(await page.locator('main.content').evaluate(el => el.scrollTop)).toBe(0);
});

test('a linked member is found behind a home search left behind on an earlier visit', async ({ page }) => {
  await install(page);
  await seedSharedProject(page, { attached: true });
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('textbox', { name: '搜索仓库名称或路径' }).fill('service-1');
  await expect(project.locator('[data-repository-id]')).toHaveCount(10);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await expect(project).toHaveCount(0);
  await expect.poll(() => page.evaluate(url => (window as any).__emitWorkspaceLink(url), VALID_LINK)).toBe(true);
  await expect(project.locator('[data-repository-id="shared-api"]').getByRole('button', { name: '启动会话', exact: true })).toBeFocused();
});

test('a linked project is refreshed after the list has been read again, not before', async ({ page }) => {
  await install(page);
  await seedSharedProject(page, { attached: true });
  await switchProject(page, /共享研发项目/);
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '资料库', exact: true }).click();
  await expect(page.locator('[data-business-workspaces]')).toHaveCount(0);
  await page.evaluate(() => {
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    app.__order = [];
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'refresh_workspace_manifest') app.__order.push('refresh');
      const value = await invoke(command, args);
      if (command === 'list_business_workspaces') { await new Promise(resolve => setTimeout(resolve, 150)); app.__order.push('listed'); }
      return value;
    };
  });
  await nav.getByRole('button', { name: '首页', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__order.filter((step: string) => step === 'refresh').length)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__order)).toEqual(['listed', 'refresh']);
});

test('relinking a repository beyond the first rows keeps the keyboard on it', async ({ page }) => {
  await install(page, 99);
  await page.evaluate(() => {
    const workspace = (window as any).__workspaceFixture.workspaces[0];
    for (const repo of workspace.repositories) for (const location of repo.locations) Object.assign(location, repo.id === 'repo-90' ? { available: false, reason: '目录不存在', worktrees: [] } : { available: true, reason: null });
    workspace.revision++;
    window.dispatchEvent(new CustomEvent('cliora:business-workspaces-changed', { detail: { workspace: structuredClone(workspace) } }));
  });
  const project = page.locator('[data-business-workspaces]').first();
  await project.getByRole('button', { name: '需处理 1', exact: true }).click();
  const moved = project.locator('[data-repository-id="repo-90"]');
  await moved.getByRole('button', { name: '关联本机目录', exact: true }).click();
  await expect(project.getByRole('button', { name: /^需处理/ })).toHaveCount(0);
  await expect(moved.getByRole('button', { name: '启动会话', exact: true })).toBeFocused();
});

/** Goes to another page with a search left behind, then asks for service-20 while its list is held. */
async function revealWhileReading(page: Page) {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installLateHome(page, 99, [20, 90]);
  const project = page.locator('[data-business-workspaces]').first();
  const search = project.getByRole('textbox', { name: '搜索仓库名称或路径' });
  await search.fill('service-1');
  await expect(project.locator('[data-repository-id]')).toHaveCount(10);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await expect(project).toHaveCount(0);
  await holdCommands(page, 'list_business_workspaces');
  await openFromPalette(page, 'service-20');
  await expect.poll(() => heldCommands(page)).toBeGreaterThan(0);
  return { project, search, target: project.locator('[data-repository-id="repo-20"] [data-row-primary]') };
}

/** Lets the held read answer and gives a late reveal the time to do its harm. */
async function finishReading(page: Page) {
  await releaseCommands(page);
  // Deliberate window: nothing may move, clear or focus within it.
  await page.waitForTimeout(500);
}

test('a search typed while a revealed repository is still being read stays, and Enter starts what it found', async ({ page }) => {
  const { project, search } = await revealWhileReading(page);
  // What was left behind is gone at once, not when the read ends.
  await expect.soft(search).toHaveValue('');
  await search.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('service-42');
  await finishReading(page);
  await expect(search).toHaveValue('service-42');
  await expect(search).toBeFocused();
  await expect(project.locator('[data-repository-id]')).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__workspaceFixture.launches.map((call: any) => call.repositoryId))).toEqual(['repo-42']);
});

test('choosing another control while a revealed repository is still being read keeps the focus there', async ({ page }) => {
  const { search, target } = await revealWhileReading(page);
  const main = page.locator('main.content');
  const other = page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true });
  await other.click();
  await expect(other).toBeFocused();
  const at = await main.evaluate(el => el.scrollTop);
  await finishReading(page);
  await expect(other).toBeFocused();
  await expect(target).not.toBeFocused();
  expect(await main.evaluate(el => el.scrollTop)).toBe(at);
  await expect(search).toHaveValue('');
});

test('focus that reaches a field from nowhere while a revealed repository is still being read stays there', async ({ page }) => {
  const { search, target } = await revealWhileReading(page);
  // As assistive technology does: no key, no pointer, and nothing had the focus before.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await search.evaluate(el => (el as HTMLInputElement).focus());
  await finishReading(page);
  await expect(search).toBeFocused();
  await expect(target).not.toBeFocused();
});

for (const how of ['wheel', 'scrollbar'] as const) {
  test(`scrolling with the ${how} while a revealed repository is still being read keeps the position`, async ({ page }) => {
    const { target } = await revealWhileReading(page);
    const main = page.locator('main.content');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (how === 'wheel') { await main.hover(); await page.mouse.wheel(0, 137); }
    else await main.evaluate(el => { el.scrollTop += 137; });
    await expect.poll(() => main.evaluate(el => el.scrollTop)).toBeGreaterThan(10);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const at = await main.evaluate(el => el.scrollTop);
    await finishReading(page);
    await expect(target).not.toBeFocused();
    expect(await main.evaluate(el => el.scrollTop)).toBe(at);
  });
}

test('a search typed while a linked member is still being read stays and keeps the focus', async ({ page }) => {
  await install(page);
  await seedSharedProject(page, { attached: true });
  const project = page.locator('[data-business-workspaces]').first();
  const search = project.getByRole('textbox', { name: '搜索仓库名称或路径' });
  await search.fill('service-1');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  await expect(project).toHaveCount(0);
  await holdCommands(page, 'list_business_workspaces');
  await expect.poll(() => page.evaluate(url => (window as any).__emitWorkspaceLink(url), VALID_LINK)).toBe(true);
  await expect(project).toContainText('共享研发项目');
  await expect.poll(() => heldCommands(page)).toBeGreaterThan(0);
  await expect.soft(search).toHaveValue('');
  await search.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('shared');
  await finishReading(page);
  await expect(search).toHaveValue('shared');
  await expect(search).toBeFocused();
});

for (const outcome of ['answer', 'fail'] as const) {
  test(`a repository started before the launch settings ${outcome} waits for them and starts once`, async ({ page }) => {
    await install(page, 48, 'yolo');
    await holdCommandsOnLoad(page, 'get_launch_settings');
    await page.reload();
    await openHome(page);
    const start = page.locator('[data-repository-id="repo-3"] [data-row-primary]');
    await start.click();
    await expect.soft(start).toBeDisabled({ timeout: 1000 });
    if (await start.count()) await start.click({ force: true });
    await page.waitForTimeout(200); // Deliberate window: no launch may leave before the settings.
    const modes = () => page.evaluate(() => (window as any).__workspaceFixture.launches.map((call: any) => call.request.mode));
    expect.soft(await modes()).toEqual([]);
    if (outcome === 'fail') await answerCommand(page, 'get_launch_settings', { fails: '读取失败' });
    await releaseCommands(page);
    await expect.poll(modes).toEqual([outcome === 'fail' ? 'normal' : 'yolo']);
    if (outcome === 'fail') await expect(page.getByText('无法读取启动设置', { exact: false }).first()).toBeAttached();
  });
}

/** Saves a launch setting the way the settings page does; every read after it fails. */
async function saveModesThenFailReads(page: Page, modes: { cliMode: string; projectMode: string }) {
  await answerCommand(page, 'get_launch_settings', { fails: '读取失败' });
  await page.evaluate(modes => window.dispatchEvent(new CustomEvent('cliora:launch-settings-changed', { detail: { selected: 'workbench', terminals: [], worktreeLaunch: 'direct', ...modes } })), modes);
}
const launchModes = (page: Page) => page.evaluate(() => (window as any).__workspaceFixture.launches.map((call: any) => call.request.mode));

test('YOLO that was turned off stays off when the settings cannot be read afterwards', async ({ page }) => {
  await install(page, 48, 'yolo', 'yolo');
  await holdCommands(page);
  await saveModesThenFailReads(page, { cliMode: 'normal', projectMode: 'normal' });
  await page.locator('[data-repository-id="repo-3"] [data-row-primary]').click();
  await expect.poll(() => launchModes(page)).toEqual(['normal']);
  // The saved value is known, so nothing is reported as unread.
  await expect(page.getByText('无法读取启动设置', { exact: false })).toHaveCount(0);
});

test('a saved change wins over a read of the old settings that is still under way', async ({ page }) => {
  await install(page, 48, 'yolo', 'yolo');
  await holdCommandsOnLoad(page, 'get_launch_settings');
  await page.reload();
  await openHome(page);
  await expect.poll(() => heldCommands(page)).toBeGreaterThan(0);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cliora:launch-settings-changed', { detail: { selected: 'workbench', terminals: [], worktreeLaunch: 'direct', cliMode: 'normal', projectMode: 'normal' } })));
  await releaseCommands(page);
  await page.locator('[data-repository-id="repo-3"] [data-row-primary]').click();
  await expect.poll(() => launchModes(page)).toEqual(['normal']);
});
