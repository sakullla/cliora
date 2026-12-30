import { loadApp } from './loadApp';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

type SyncSeed = {
  configured?: boolean;
  enabled?: boolean;
  lastSuccess?: number | null;
  lastError?: string | null;
  replacementSpaceId?: string;
  syncFailure?: string;
  pending?: number;
  items?: unknown[];
  previewItems?: unknown[];
  projects?: unknown[];
  conflicts?: unknown[];
  blockers?: unknown[];
  localOnly?: { key: string; label: string; kind: string; reason: string }[];
  storedReceipt?: unknown;
  accounts?: unknown[];
  badPassword?: boolean;
  corrupt?: boolean;
  cancelOpen?: boolean;
  statusFailure?: boolean;
  listFailure?: boolean;
  saveFailure?: boolean;
  rejectChoice?: string;
  holdSync?: boolean;
  releaseSync?: () => void;
};

async function install(page: Page, seed: SyncSeed = {}) {
  await page.addInitScript((initial: SyncSeed) => {
    const control = {
      configured: false,
      enabled: true,
      lastSuccess: 1700000000 as number | null,
      lastError: null as string | null,
      pending: 0,
      endpoint: 'https://sync.example.com/cliora/',
      items: [] as unknown[],
      previewItems: [] as unknown[],
      projects: [] as unknown[],
      conflicts: [] as { key: string }[],
      blockers: [] as unknown[],
      localOnly: [] as { key: string; label: string; kind: string; reason: string }[],
      accounts: [] as { id: string; toolId: string; version: number }[],
      badPassword: false,
      corrupt: false,
      cancelOpen: false,
      previewCalls: 0,
      applyCalls: 0,
      openCalls: 0,
      lastExport: null as { destination?: string; password?: string; selected?: string[] } | null,
      lastApply: null as { previewId?: string; selected?: string[]; projectLinks?: unknown[]; applyTargets?: unknown[] } | null,
      lastConfigure: null as { encryptionPassword?: string; previousEncryptionPassword?: string; authPassword?: string; endpoint?: string; username?: string } | null,
      lastRelink: null as { projectId?: string; projectPath?: string } | null,
      lastLogin: null as { id?: string; expectedVersion?: number; method?: string } | null,
      lastRetry: null as string | null,
      syncCalls: 0,
      syncResult: null as { uploaded?: number; downloaded?: number; compared?: number; transfers?: unknown[]; receipt?: unknown } | null,
      storedReceipt: null as unknown,
      installReady: false,
      loginReady: false,
      statusFailure: false,
      ...initial,
    };
    const remembered = (() => {
      try { return JSON.parse(window.sessionStorage.getItem('cliora-sync-ready-memory') || 'null') as { projects?: unknown[]; blockers?: unknown[] } | null; }
      catch { return null; }
    })();
    if (remembered?.projects) control.projects = remembered.projects;
    if (remembered?.blockers) control.blockers = remembered.blockers;
    const theme = 'light';
    const bootstrap = () => ({ preferences: { schema_version: 1, managed_tools: ['codex'], theme, tool_icons: {} }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] });
    const codex = { id: 'codex', name: 'Codex', interfaceFormats: [], projectModelOverride: false, yoloAvailable: true, nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' }, history: { state: 'available', reason: '' } };
    const status = () => ({
      configured: control.configured,
      enabled: control.enabled,
      endpoint: control.configured ? control.endpoint : null,
      lastSuccess: control.configured ? control.lastSuccess : null,
      lastError: control.lastError,
      retryAfter: null,
      uploaded: 0,
      downloaded: 0,
      pendingChanges: control.pending,
      conflicts: control.conflicts,
      blockers: control.blockers,
      localOnly: control.localOnly,
      transfers: [],
      compared: 0,
      receipt: control.storedReceipt,
    });
    Object.assign(window, {
      isTauri: true,
      __syncReady: control,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap' || command === 'set_language' || command === 'set_theme') return bootstrap();
        if (command === 'list_cli_adapters') return { registered: [codex], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects') return control.projects;
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: true, error: null };
        if (command === 'list_portable_items') {
          if (control.listFailure) throw { message: '暂时无法读取清单' };
          return control.items;
        }
        if (command === 'get_webdav_status' && control.statusFailure) throw { message: '同步状态服务暂时不可用' };
        if (command === 'get_webdav_status' || command === 'set_webdav_enabled') return status();
        if (command === 'configure_webdav') {
          control.lastConfigure = args.setup;
          if (control.replacementSpaceId && control.replacementSpaceId !== args.setup?.confirmedSpaceId) {
            return { replacementSpaceId: control.replacementSpaceId };
          }
          control.configured = true;
          control.enabled = args.setup?.enabled !== false;
          control.endpoint = args.setup?.endpoint ?? control.endpoint;
          control.lastError = null;
          return status();
        }
        if (command === 'sync_webdav_now') {
          control.syncCalls += 1;
          if (control.holdSync) await new Promise<void>((resolve) => { control.releaseSync = resolve; });
          if (control.syncFailure) {
            control.lastError = control.syncFailure;
            throw { message: control.syncFailure };
          }
          control.lastError = null;
          control.pending = 0;
          const produced = control.syncResult;
          const uploaded = produced?.uploaded ?? 1;
          const downloaded = produced?.downloaded ?? 0;
          const compared = produced?.compared ?? 0;
          const transfers = produced?.transfers ?? [];
          const receipt = produced?.receipt ?? { at: 1700000000, compared, uploaded, downloaded, transfers };
          control.storedReceipt = receipt;
          if (!control.conflicts.length && !control.blockers.length) control.lastSuccess = 1700000000;
          return { ...status(), uploaded, downloaded, compared, transfers, receipt, lastSuccess: control.lastSuccess, pendingChanges: 0 };
        }
        if (command === 'retry_restore_blocker') {
          control.lastRetry = args.key;
          const blockers = control.blockers as { key?: string; action?: string; detail?: string }[];
          const blocker = blockers.find((item) => item.key === args.key);
          if (blocker?.action === 'install' && !control.installReady) throw { message: blocker.detail || '未发现可执行文件' };
          if (blocker?.action === 'relogin' && !control.loginReady) throw { message: blocker.detail || '登录被拒绝，材料已保留' };
          control.blockers = blockers.filter((item) => item.key !== args.key);
          return status();
        }
        if (command === 'export_portable_bundle') {
          control.lastExport = args;
          return Array.isArray(control.items) ? control.items.length : 0;
        }
        if (command === 'preview_portable_bundle') {
          control.previewCalls += 1;
          if (control.badPassword) throw { message: '口令不正确', action: '本机资料没有改动。' };
          if (control.corrupt) throw { message: '配置包资料结构损坏', action: '本机资料没有改动。' };
          return { previewId: 'prev-1', pendingProjects: 0, items: control.previewItems };
        }
        if (command === 'apply_portable_bundle') {
          control.applyCalls += 1;
          control.lastApply = args;
          const previewItems = control.previewItems as { key: string; label: string; status: string }[];
          control.conflicts = previewItems.filter((item) => item.status === 'conflict').map((item) => ({
            key: item.key, label: item.label, localPresent: true, localDigest: 'aa', remoteVersions: 1, remoteDeleted: false, versions: [{ id: 'bundle:1', digest: 'bb', deleted: false }],
          }));
          return { imported: previewItems.filter((item) => item.status !== 'conflict').length, targets: [] };
        }
        if (command === 'cancel_portable_preview') return null;
        if (command === 'preview_webdav_conflict') return { key: args.key, localSummary: '本机仍是原来的内容', localContent: '标题: 本机仍是原来的内容', versions: [{ id: 'bundle:1', summary: '配置包里的版本', content: '标题: 配置包里的版本', deleted: !!control.conflictVersionDeleted }] };
        if (command === 'resolve_webdav_conflict') {
          if (control.rejectChoice === args.key) throw { message: '保存期间连接超时' };
          control.conflicts = control.conflicts.filter((item) => item.key !== args.key);
          return status();
        }
        if (command === 'relink_project') {
          control.lastRelink = args;
          const projects = control.projects as { id: string; path?: string; available?: boolean }[];
          const current = projects.find((item) => item.id === args.projectId);
          const previous = current?.path ?? '';
          const updated = { ...(current ?? { id: args.projectId, name: '项目' }), path: args.projectPath, available: true };
          control.projects = projects.map((item) => item.id === args.projectId ? updated : item);
          const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
          control.blockers = (control.blockers as { action?: string; detail?: string }[]).filter((blocker) => {
            const detail = blocker.detail ?? '';
            if (blocker.action === 'relink' && previous) {
              const mark = '目录不存在：';
              const index = detail.indexOf(mark);
              if (index >= 0 && normalize(detail.slice(index + mark.length).trim()) === normalize(previous)) return false;
            }
            const writeMark = '写入已选目录：';
            const writeAt = detail.indexOf(writeMark);
            if (writeAt >= 0) {
              const target = normalize(detail.slice(writeAt + writeMark.length).trim());
              if (target && (target === normalize(args.projectPath ?? '') || (previous && target === normalize(previous)))) return false;
            }
            return true;
          });
          window.sessionStorage.setItem('cliora-sync-ready-memory', JSON.stringify({ projects: control.projects, blockers: control.blockers }));
          return updated;
        }
        if (command === 'list_accounts') return control.accounts;
        if (command === 'account_capabilities') return [{ toolId: 'codex', methods: ['browser'], managedLogin: true }];
        if (command === 'start_account_login') {
          control.lastLogin = args;
          return { id: args.id, toolId: 'codex', version: args.expectedVersion, state: 'pending' };
        }
        if (command === 'plugin:dialog|save') {
          if (control.saveFailure) throw { message: '暂时无法选择保存位置' };
          return 'C:/backup.cliora';
        }
        if (command === 'plugin:dialog|open') {
          control.openCalls += 1;
          if (control.cancelOpen) return null;
          if (args.options?.directory) return 'C:/work';
          return 'C:/incoming.cliora';
        }
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      } },
    });
  }, seed);
}

async function openMigration(page: Page) {
  await loadApp(page);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置' }).click();
  await page.getByRole('tab', { name: '同步与备份' }).click();
}

const portableItem = (key: string, label: string, status = 'available', kind = 'profile') => ({ key, kind, label, status, pendingFields: [], toolId: 'codex', localPreview: null, incomingPreview: '' });
const project = (id: string, name: string, path: string, available: boolean) => ({ id, name, path, available, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });

test('export uses one passphrase for every item and rejects a short one', async ({ page }) => {
  await install(page, { items: [portableItem('profile:1', '默认配置'), portableItem('library:1', '提示', 'available', 'library'), portableItem('env_group:1', '开发环境变量', 'available', 'env_group')] });
  await openMigration(page);
  const backupCard = page.getByRole('region', { name: '加密配置包' });
  await expect(backupCard.locator('li', { hasText: '环境变量组' })).toBeVisible();
  await expect(backupCard.getByText('env_group')).toHaveCount(0);
  await page.getByRole('button', { name: '导出加密配置包' }).click();
  const dialog = page.getByRole('region', { name: '导出加密配置包' });
  await expect(dialog.getByText('将导出全部 3 项可迁移资料。')).toBeVisible();
  await expect(dialog.locator('li', { hasText: '环境变量组' })).toBeVisible();
  await expect(dialog.getByText('env_group')).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByText('至少勾选一项资料。')).toHaveCount(0);
  await expect(dialog.locator('input[type="password"], input[type="text"]')).toHaveCount(1);
  const password = dialog.getByLabel('配置包口令');
  await password.fill('12345678901');
  await expect(dialog.getByRole('button', { name: '导出配置包', exact: true })).toBeDisabled();
  await password.fill('123456789012');
  await expect(dialog.getByRole('button', { name: '导出配置包', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: '导出配置包', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastExport: { destination: string; password: string; selected: string[] } | null } }).__syncReady.lastExport)).toEqual({ destination: 'C:/backup.cliora', password: '123456789012', selected: [] });
  await expect(page.getByRole('region', { name: '加密配置包' }).getByRole('status')).toContainText('已导出 3 项。');
  await expect(page.getByText('重新绑定', { exact: true })).toHaveCount(0);
  await expect(page.getByText('稍后应用', { exact: true })).toHaveCount(0);
});

test('unlock restores immediately and a bad passphrase or cancel writes nothing', async ({ page }) => {
  await install(page, { previewItems: [portableItem('library:1', '提示', 'new'), portableItem('profile:1', '默认配置', 'conflict')] });
  await openMigration(page);
  await page.getByRole('button', { name: '从配置包恢复' }).click();
  const dialog = page.getByRole('region', { name: '从配置包恢复' });
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByText('稍后应用')).toHaveCount(0);
  await expect(dialog.getByText('重新关联')).toHaveCount(0);
  await expect(dialog.getByText('逐项')).toHaveCount(0);
  await dialog.getByLabel('配置包口令').fill('123456789012');
  await dialog.getByRole('button', { name: '解锁并恢复' }).click();
  // R9: bundles with conflicts show a PortablePreview confirmation dialog before applying.
  const conflictPreview = page.locator('[data-bundle-import-preview]');
  await expect(conflictPreview).toBeVisible();
  await expect(conflictPreview).toContainText('默认配置');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { previewCalls: number; applyCalls: number } }).__syncReady)).toMatchObject({ previewCalls: 1, applyCalls: 0 });
  await conflictPreview.getByRole('button', { name: '确认恢复配置包', exact: true }).click();
  await expect(page.getByText('冲突项仍保留本机，请选择版本；其它资料可以使用。')).toBeVisible();
  await expect(page.getByRole('region', { name: 'WebDAV 同步' }).getByRole('button', { name: '选择版本' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const state = (window as unknown as { __syncReady: { previewCalls: number; applyCalls: number; lastApply: { selected: string[]; projectLinks: unknown[]; applyTargets: unknown[] } | null } }).__syncReady;
    return { previewCalls: state.previewCalls, applyCalls: state.applyCalls, apply: state.lastApply };
  })).toEqual({ previewCalls: 1, applyCalls: 1, apply: { previewId: 'prev-1', selected: [], projectLinks: [], applyTargets: [] } });

  await page.evaluate(() => { (window as unknown as { __syncReady: { badPassword: boolean; previewCalls: number; applyCalls: number } }).__syncReady.badPassword = true; });
  await page.getByRole('button', { name: '从配置包恢复' }).click();
  const again = page.getByRole('region', { name: '从配置包恢复' });
  await again.getByLabel('配置包口令').fill('wrong-password');
  await again.getByRole('button', { name: '解锁并恢复' }).click();
  await expect(again.getByRole('alert')).toContainText('口令不正确');
  await expect(again.getByRole('alert')).toContainText('本机资料没有改动');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { applyCalls: number } }).__syncReady.applyCalls)).toBe(1);

  await page.evaluate(() => {
    const state = (window as unknown as { __syncReady: { badPassword: boolean; corrupt: boolean; cancelOpen: boolean } }).__syncReady;
    state.badPassword = false;
    state.corrupt = true;
    state.cancelOpen = false;
  });
  // A retry keeps the chosen file and does not ask for it again.
  await expect(again.getByRole('button', { name: /incoming\.cliora/ })).toBeVisible();
  const opensBeforeRetry = await page.evaluate(() => (window as unknown as { __syncReady: { openCalls: number } }).__syncReady.openCalls);
  await again.getByRole('button', { name: '解锁并恢复' }).click();
  await expect(again.getByRole('alert')).toContainText('配置包资料结构损坏');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { applyCalls: number } }).__syncReady.applyCalls)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { __syncReady: { openCalls: number } }).__syncReady.openCalls)).toBe(opensBeforeRetry);

  // A reopened dialog starts without a file; cancelling the picker reads nothing.
  await again.getByRole('button', { name: '取消' }).click();
  // The import dialog closes; the Settings modal stays open behind it.
  await expect(page.getByRole('region', { name: '从配置包恢复' })).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await page.evaluate(() => {
    const state = (window as unknown as { __syncReady: { corrupt: boolean; cancelOpen: boolean } }).__syncReady;
    state.corrupt = false;
    state.cancelOpen = true;
  });
  const before = await page.evaluate(() => {
    const state = (window as unknown as { __syncReady: { previewCalls: number; openCalls: number } }).__syncReady;
    return { previewCalls: state.previewCalls, openCalls: state.openCalls };
  });
  await page.getByRole('button', { name: '从配置包恢复' }).click();
  const fresh = page.getByRole('region', { name: '从配置包恢复' });
  await expect(fresh.getByRole('button', { name: /选择配置包文件/ })).toBeVisible();
  await fresh.getByLabel('配置包口令').fill('123456789012');
  await fresh.getByRole('button', { name: '解锁并恢复' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { openCalls: number } }).__syncReady.openCalls)).toBe(before.openCalls + 1);
  await expect(fresh.getByRole('button', { name: '解锁并恢复' })).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as { __syncReady: { previewCalls: number } }).__syncReady.previewCalls)).toBe(before.previewCalls);
  expect(await page.evaluate(() => (window as unknown as { __syncReady: { applyCalls: number } }).__syncReady.applyCalls)).toBe(1);
  await expect(fresh.getByRole('alert')).toHaveCount(0);
});

test('a connected WebDAV with nothing blocking shows sync, the last result, and readiness', async ({ page }) => {
  await install(page, {
    configured: true,
    enabled: true,
    lastSuccess: 1700000000,
    projects: [project('p1', '示例项目', 'C:/work', true)],
    storedReceipt: {
      at: 1700000000,
      compared: 1,
      uploaded: 1,
      downloaded: 0,
      transfers: [{ direction: 'upload', key: 'env_group:1', label: '共享环境变量', kind: 'env_group', deleted: false }],
    },
  });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('同步已打开')).toBeVisible();
  await expect(webdav.getByText(/上次成功/)).toBeVisible();
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();
  await expect(webdav.getByText('共享环境变量', { exact: true })).toBeVisible();
  await expect(webdav.getByText('环境变量组', { exact: true })).toBeVisible();
  await expect(webdav.getByText('env_group', { exact: true })).toHaveCount(0);
  await expect(webdav.getByText('https://sync.example.com/cliora/')).toHaveCount(0);
  await expect(webdav.getByText('默认用连接密码解锁远端加密空间')).toHaveCount(0);
  await expect(webdav.getByText('重新绑定')).toHaveCount(0);
  await expect(webdav.getByText('稍后应用')).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '下一步' })).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '选择目录' })).toHaveCount(0);
  await webdav.getByRole('button', { name: '修改连接', exact: true }).click();
  const dialog = page.getByRole('region', { name: '修改 WebDAV' });
  await expect(dialog.getByLabel('WebDAV 目录地址')).toHaveValue('https://sync.example.com/cliora/');
  await expect(dialog.getByText('默认用连接密码解锁远端加密空间')).toBeVisible();
  await expect(dialog.getByLabel('新的独立加密口令')).toHaveCount(0);
});

test('WebDAV keeps an edited address across settings tabs, validates it and clears credentials on explicit cancel', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await install(page, { configured: true });
  await openMigration(page);
  const edit = page.getByRole('button', { name: '修改连接', exact: true });
  await edit.click();
  const form = page.getByRole('region', { name: '修改 WebDAV' });
  const endpoint = form.getByLabel('WebDAV 目录地址');
  const submit = form.getByRole('button', { name: '验证并保存' });
  await form.getByLabel('用户名').fill('sample');
  await form.getByLabel('连接口令').fill('test-passphrase');
  await endpoint.fill('http://dav.example.com/folder');
  await expect(endpoint).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByText(/请使用 HTTPS/)).toBeVisible();
  await expect(submit).toBeDisabled();
  await endpoint.fill('https://dav.example.com/folder?path=home');
  await expect(form.getByText(/查询参数/)).toBeVisible();
  await expect(submit).toBeDisabled();
  await endpoint.fill('http://[::1]:8000/backup/');
  await expect(submit).toBeEnabled();
  await page.getByRole('tab', { name: '通用', exact: true }).click();
  await page.getByRole('tab', { name: '同步与备份' }).click();
  await expect(endpoint).toHaveValue('http://[::1]:8000/backup/');
  await expect(submit).toBeInViewport();
  await form.getByRole('button', { name: '取消' }).click();
  await expect(edit).toBeFocused();
  await edit.click();
  await expect(endpoint).toHaveValue('https://sync.example.com/cliora/');
  await expect(form.getByLabel('连接口令')).toHaveValue('');
  await expect(form.getByLabel('用户名')).toHaveValue('');
  expect(await page.evaluate(() => (window as unknown as { __syncReady: { lastConfigure: unknown } }).__syncReady.lastConfigure)).toBeNull();
});

test('inventory and save picker failures can be retried and cancelling clears the passphrase', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await install(page, { listFailure: true, saveFailure: true, items: [portableItem('profile:1', '默认配置')] });
  await openMigration(page);
  const action = page.getByRole('button', { name: '导出加密配置包' });
  await expect(action).toBeInViewport();
  await action.click();
  const form = page.getByRole('region', { name: '导出加密配置包' });
  await expect(form.getByRole('alert')).toContainText('暂时无法读取清单');
  await page.evaluate(() => { (window as unknown as { __syncReady: SyncSeed }).__syncReady.listFailure = false; });
  await form.getByRole('button', { name: '重新读取资料' }).click();
  const password = form.getByLabel('配置包口令');
  await password.fill('test-passphrase');
  await form.getByRole('button', { name: '导出配置包', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('暂时无法选择保存位置');
  await expect(form.getByRole('alert')).toBeInViewport();
  await expect(password).toHaveValue('test-passphrase');
  await form.getByRole('button', { name: '取消' }).click();
  await expect(action).toBeFocused();
  await action.click();
  await expect(password).toHaveValue('');
  await expect(form.getByRole('alert')).toHaveCount(0);
});

function syncConflicts(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    key: 'profile:' + i, label: 'Nova ' + i, localPresent: true, localDigest: 'a', remoteVersions: 1, remoteDeleted: false,
    versions: [{ id: 'bundle:1', digest: 'b', deleted: false }],
  }));
}

test('background sync can reopen progress and review filtered conflicts without losing a failed choice', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await install(page, { configured: true, conflicts: syncConflicts(9), holdSync: true, rejectChoice: 'profile:7' });
  await openMigration(page);
  await page.getByRole('button', { name: '立即同步' }).click();
  const progress = page.getByRole('dialog', { name: '正在同步' });
  await expect(progress).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '查看进度' }).click();
  await expect(progress).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!(window as unknown as { __syncReady: SyncSeed }).__syncReady.releaseSync)).toBe(true);
  await page.evaluate(() => (window as unknown as { __syncReady: SyncSeed }).__syncReady.releaseSync?.());
  await page.getByRole('dialog', { name: '同步结果' }).getByRole('button', { name: '处理冲突' }).click();
  const center = page.getByRole('dialog', { name: '处理冲突' });
  const query = center.getByLabel('查找名称或类型');
  await query.fill('7 nova');
  await expect(center.getByRole('button', { name: '全部保留本机' })).toHaveCount(0);
  await query.press('Enter');
  await expect(center.getByRole('heading', { name: 'Nova 7' })).toBeVisible();
  const bundle = center.getByRole('radio', { name: /配置包版本 1/ });
  await bundle.click();
  const apply = center.getByRole('button', { name: '使用所选版本' });
  await expect(apply).toBeInViewport();
  await apply.click();
  await expect(center.getByRole('alert')).toContainText('保存期间连接超时');
  await expect(center.getByRole('alert')).toBeInViewport();
  await expect(bundle).toHaveAttribute('aria-checked', 'true');
  await page.evaluate(() => { (window as unknown as { __syncReady: SyncSeed }).__syncReady.rejectChoice = ''; });
  await apply.click();
  await expect(center.getByRole('button', { name: '全部保留本机' })).toBeVisible();
  await expect(center.getByRole('alert')).toHaveCount(0);
  await expect(query).toHaveValue('');
  await expect(center.getByRole('button', { name: /Nova 7/ })).toHaveCount(0);
  await expect(center.getByText('1 / 9')).toBeVisible();
  await expect(apply).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { __syncReady: { syncCalls: number } }).__syncReady.syncCalls)).toBe(1);
});

