import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';

function worktreeFixture() {
  const win = window as any;
  const ipc = win.__TAURI_INTERNALS__;
  const invoke = ipc.invoke;
  const names = ['atlas-web', 'docs', 'services', 'design-tokens', 'components', 'website', 'search', 'cli', 'editor', 'mobile', 'desktop', 'shell'];
  const directories = names.map(name => 'C:/Workspace/Atlas/' + name);
  const projects = directories.map((path, i) => ({ id: 'demo-' + i, name: names[i], path, available: true }));
  projects.push({ id: 'nested', name: 'Alias-beta', path: directories[0] + '/src', available: true });
  const ledger = names.map((name, i) => ({
    branch: ['feat/quick-search', 'fix/typo', 'docs/release-notes', 'docs/archive', 'feat/token-picker',
      'docs/cleanup', 'chore/long-path-' + 'example-'.repeat(10), 'test/layout', 'feat/inline', 'fix/label', 'feat/shortcut', 'chore/shell'][i],
    worktreePath: 'C:/Workspace/Worktrees/' + name,
    mainCheckout: directories[i],
    environment: 'prepared',
    missing: [2, 3, 7].includes(i),
  }));
  const state: any = win.wt = {
    enabled: false, failRead: false, failSettings: false, failSave: false, failInspect: false, failRows: false, changed: false, restored: false,
    reads: [], writes: [], cleanups: [], checks: [], paths: [], ledger,
  };
  ipc.invoke = async (command: string, args: any) => {
    if (!state.enabled || !document.querySelector('#settings-worktree-launch')) return invoke(command, args);
    if (command === 'get_launch_settings') {
      if (state.failSettings) throw { message: '启动设置暂时不可用' };
      return { worktreeLaunch: 'direct' };
    }
    if (command === 'set_worktree_launch') return { worktreeLaunch: args.mode };
    if (command === 'list_projects') return projects;
    if (command === 'list_business_workspaces') return [{ id: 'atlas', name: 'Atlas', repositories: [
      { id: 'web', name: 'atlas-web', locations: [{ id: 'local', available: true, path: directories[0], targetId: null, worktrees: [] }] },
      { id: 'remote', name: 'Remote', locations: [{ id: 'away', available: true, path: '/remote', targetId: 'example', worktrees: [] }] },
    ] }];
    if (command === 'resolve_git_roots') {
      state.paths.push(...args.directories);
      return Object.fromEntries(args.directories.map((path: string) => [path, { mainCheckout: path.replace(/\/src$/, '') }]));
    }
    if (command === 'worktree_prepare') {
      state.reads.push(args.directory);
      if (state.failRead && args.directory === directories[0]) throw { message: '读取失败' };
      return ['npm ci', 'pnpm install --frozen-lockfile', '', 'npm run prepare'][directories.indexOf(args.directory)] || '';
    }
    if (command === 'worktree_default_base') return args.directory === directories[0] ? 'origin/develop' : '';
    if (command === 'save_worktree_prepare' || command === 'save_worktree_default_base') {
      state.writes.push(args);
      if (state.failSave) throw { message: '保存没有完成' };
      return { mainCheckout: args.directory, command: args.command?.trim(), reference: args.reference?.trim() };
    }
    if (command === 'list_worktree_ledger') {
      if (state.failRows) throw { message: '未能读取记录' };
      return state.ledger;
    }
    if (command === 'list_workbench_sessions') return [
      { id: 'busy', toolId: 'example', running: true, directory: 'c:/workspace/worktrees/docs/subfolder' },
      { id: 'away', toolId: 'example', projectId: 'remote:away', running: true, directory: ledger[2].worktreePath, targetId: 'away' },
    ];
    if (command === 'inspect_worktree_cleanup') {
      state.checks.push(args);
      if (state.failInspect) throw { message: '无法检查当前分支' };
      const row = ledger.find(entry => entry.worktreePath === args.path);
      const dirty = row === ledger[0];
      return { ...row, missing: row!.missing && !state.restored, managed: true, otherRunningSessions: [], cleanAndMerged: !dirty, detail: null,
        dirtyFiles: dirty ? Array.from({ length: state.changed ? 14 : 12 }, (_, i) => ' M src/pages/SearchPanel' + i + '.tsx') : [],
        unmergedCommits: dirty ? ['a7be867 feat: distinguish partial results'] : [] };
    }
    if (command === 'cleanup_worktree') {
      state.cleanups.push(args);
      if (args.path === ledger[3].worktreePath || args.path === ledger[0].worktreePath && !args.confirm) return { needsConfirmation: true, removed: false };
      state.ledger = state.ledger.filter((entry: any) => entry.worktreePath !== args.path);
      return { removed: true, needsConfirmation: false };
    }
    return invoke(command, args);
  };
}

async function open(page: Page, initial: Record<string, boolean> = {}) {
  await installConfigurationWorkspace(page);
  await page.addInitScript(worktreeFixture);
  await page.setViewportSize({ width: 720, height: 480 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.evaluate(extra => Object.assign((window as any).wt, { enabled: true, ...extra }), initial);
  await page.locator('[data-category=worktrees]').click();
  await expect(page.locator('#settings-worktree-ledger')).toBeAttached();
}

const state = (page: Page) => page.evaluate(() => (window as any).wt);
const flags = (page: Page, changes: Record<string, boolean>) => page.evaluate(next => { Object.assign((window as any).wt, next); }, changes);

test('local repositories share settings across subfolders, page through long lists and retain a failed edit', async ({ page }) => {
  await open(page, { failRead: true, failSave: true, failSettings: true });
  const launch = page.locator('#settings-worktree-launch');
  const repos = page.locator('#settings-worktree-prepare');
  await expect(launch).toContainText('启动设置暂时不可用');
  await flags(page, { failRead: false, failSettings: false });
  await launch.getByRole('button', { name: '重新读取' }).click();
  const direct = launch.getByRole('radio', { name: /直接开始/ });
  await expect(direct).toBeChecked();
  await direct.press('ArrowRight');
  await expect(launch.getByRole('radio', { name: /新建工作树/ })).toBeChecked();
  await expect(repos.locator('[data-repository]')).toHaveCount(8);
  await expect.poll(async () => (await state(page)).reads.length).toBe(12);
  expect((await state(page)).paths).not.toContain('/remote');
  await repos.getByRole('button', { name: /重新读取 atlas-web/ }).click();
  await repos.getByRole('button', { name: '下一页' }).click();
  await expect(repos.locator('[data-repository]')).toHaveCount(4);
  await expect(repos).toContainText('shell');
  await repos.getByRole('searchbox').fill('Alias-beta npm');
  await expect(repos.locator('[data-repository]')).toHaveCount(1);
  await expect(repos).toContainText('Alias-beta');
  await repos.getByRole('button', { name: '编辑 atlas-web 的准备命令' }).click();
  const command = page.getByRole('textbox', { name: 'atlas-web 的准备命令' });
  await expect(command).toHaveValue('npm ci');
  await command.fill('npm ci\nnpm run build');
  await command.press('Control+s');
  const edit = page.getByRole('dialog', { name: '准备命令', exact: true });
  await expect(edit.getByRole('alert')).toContainText('保存没有完成');
  await expect(command).toHaveValue('npm ci\nnpm run build');
  await flags(page, { failSave: false });
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(repos).toContainText('npm run build');
  await repos.getByRole('button', { name: '编辑 atlas-web 的默认基点' }).click();
  const base = page.getByRole('dialog', { name: '默认基点', exact: true });
  await base.getByRole('button', { name: '清空' }).click();
  await base.getByRole('button', { name: '保存', exact: true }).click();
  await expect(repos).toContainText('跟随远程主干');
  const result = await state(page);
  expect(result.reads).toHaveLength(13);
  expect(result.writes).toEqual([
    { directory: 'C:/Workspace/Atlas/atlas-web', command: 'npm ci\nnpm run build' },
    { directory: 'C:/Workspace/Atlas/atlas-web', command: 'npm ci\nnpm run build' },
    { directory: 'C:/Workspace/Atlas/atlas-web', reference: '' },
  ]);
});

test('worktree cleanup is read-only until confirmed and rechecks the discard list after it changes', async ({ page }) => {
  await open(page, { failRows: true, failInspect: true });
  const group = page.locator('#settings-worktree-ledger');
  await expect(group).toContainText('无法读取工作树记录');
  await expect(group).not.toContainText('还没有由栖点创建的工作树');
  await flags(page, { failRows: false });
  await group.getByRole('button', { name: '重新读取' }).click();
  const busy = group.locator('[data-worktree-entry]').filter({ hasText: 'fix/typo' });
  await expect(busy).toContainText('使用中');
  await expect(busy.getByRole('button')).toHaveCount(0);
  const clean = group.getByRole('button', { name: '清理 feat/shortcut' });
  await group.getByRole('searchbox').fill('shortcut');
  const dialog = page.locator('[data-worktree-close-dialog]');
  await clean.click();
  await expect(dialog).toContainText('无法检查当前分支');
  await flags(page, { failInspect: false });
  await dialog.getByRole('button', { name: '重新检查' }).click();
  await expect(dialog).toHaveAttribute('data-state', 'clean');
  await dialog.getByRole('button', { name: '取消' }).click();
  await group.getByRole('searchbox').fill('quick-search');
  await group.getByRole('button', { name: '清理 feat/quick-search' }).click();
  await expect(dialog.locator('[data-worktree-dirty-list] li')).toHaveCount(12);
  await flags(page, { changed: true });
  await dialog.locator('[data-worktree-force-clean]').click();
  await expect(dialog.getByRole('alert')).toContainText('工作树状态已变化');
  await expect(dialog).toContainText('SearchPanel13.tsx');
  expect((await state(page)).cleanups).toEqual([]);
  await dialog.locator('[data-worktree-force-clean]').click();
  await expect(dialog).toBeHidden();
  expect((await state(page)).cleanups).toEqual([{
    path: 'C:/Workspace/Worktrees/atlas-web', confirm: true,
    expected: { mainCheckout: 'C:/Workspace/Atlas/atlas-web', branch: 'feat/quick-search', missing: false },
  }]);
});

test('only filtered missing folders are proposed, protected branches stay and restored folders cannot be removed', async ({ page }) => {
  await open(page);
  const group = page.locator('#settings-worktree-ledger');
  await group.getByRole('radio', { name: /目录缺失/ }).click();
  await page.keyboard.press('/');
  await expect(group.getByRole('searchbox')).toBeFocused();
  await group.getByRole('searchbox').fill('docs');
  await expect(group.locator('[data-worktree-entry]')).toHaveCount(2);
  const batch = group.locator('[data-remove-missing]');
  await batch.click();
  const confirm = page.getByRole('dialog', { name: '移除这些失效记录？' });
  await expect(confirm).toContainText('docs/archive');
  await expect(confirm).not.toContainText('test/layout');
  await confirm.getByRole('button', { name: '取消' }).click();
  expect((await state(page)).cleanups).toEqual([]);
  await batch.click();
  await confirm.getByRole('button', { name: '移除 2 条失效记录' }).click();
  await expect(confirm).toContainText('已移除 1 条，保留 1 条');
  expect((await state(page)).cleanups).toMatchObject([
    { confirm: false, expected: { missing: true, branch: 'docs/release-notes' } },
    { confirm: false, expected: { missing: true, branch: 'docs/archive' } },
  ]);
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await flags(page, { restored: true });
  await group.getByRole('button', { name: '移除 docs/archive 的记录' }).click();
  const dialog = page.locator('[data-worktree-close-dialog]');
  await expect(dialog).toContainText('目录或分支已变化');
  await expect(dialog.locator('[data-worktree-close-and-clean], [data-worktree-force-clean]')).toHaveCount(0);
  expect((await state(page)).cleanups).toHaveLength(2);
});
