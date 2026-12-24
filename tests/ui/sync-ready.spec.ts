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
  accounts?: unknown[];
  badPassword?: boolean;
  corrupt?: boolean;
  cancelOpen?: boolean;
  statusFailure?: boolean;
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
        if (command === 'list_portable_items') return control.items;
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
        if (command === 'plugin:dialog|save') return 'C:/backup.cliora';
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

const portableItem = (key: string, label: string, status = 'available') => ({ key, kind: 'profile', label, status, pendingFields: [], toolId: 'codex', localPreview: null, incomingPreview: '' });
const project = (id: string, name: string, path: string, available: boolean) => ({ id, name, path, available, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} });

test('an unknown sync status never looks unconnected and retries without hiding bundle tools', async ({ page }) => {
  await install(page, { statusFailure: true, items: [portableItem('profile:1', '默认配置')] });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('无法读取同步状态', { exact: true }).first()).toBeVisible();
  await expect(webdav.getByText('连接状态未知。本机资料与加密配置包仍可使用；请先重试读取，再修改连接。')).toBeVisible();
  await expect(webdav.getByText('尚未连接', { exact: true })).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '配置 WebDAV' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '加密配置包' }).getByText('可迁移 1 项')).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __syncReady: { statusFailure: boolean } }).__syncReady.statusFailure = false; });
  await webdav.getByRole('button', { name: '重试', exact: true }).click();
  await expect(webdav.getByText('尚未连接', { exact: true })).toBeVisible();
  await expect(webdav.getByRole('button', { name: '配置 WebDAV' })).toBeVisible();
});

test('export uses one passphrase for every item and rejects a short one', async ({ page }) => {
  await install(page, { items: [portableItem('profile:1', '默认配置'), portableItem('library:1', '提示')] });
  await openMigration(page);
  await page.getByRole('button', { name: '导出加密配置包' }).click();
  const dialog = page.getByRole('region', { name: '导出加密配置包' });
  await expect(dialog.getByText('将导出全部 2 项可迁移资料。')).toBeVisible();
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
  await expect(page.getByRole('region', { name: '加密配置包' }).getByRole('status')).toContainText('已导出 2 项。');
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

test('a bundle file can be chosen first and is shown before unlocking', async ({ page }) => {
  await install(page, { previewItems: [portableItem('library:1', '提示', 'new')] });
  await openMigration(page);
  await page.getByRole('button', { name: '从配置包恢复' }).click();
  const dialog = page.getByRole('region', { name: '从配置包恢复' });
  await expect(dialog.getByRole('button', { name: '解锁并恢复' })).toBeDisabled();
  await dialog.getByRole('button', { name: /选择配置包文件/ }).click();
  await expect(dialog.getByRole('button', { name: /incoming\.cliora/ })).toBeVisible();
  await dialog.getByLabel('配置包口令').fill('123456789012');
  await dialog.getByLabel('配置包口令').press('Enter');
  await expect(page.getByText('已恢复 1 项。其它资料可以使用。')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { openCalls: number; applyCalls: number } }).__syncReady)).toMatchObject({ openCalls: 1, applyCalls: 1 });
});

test('the bundle card lists what can be taken by kind', async ({ page }) => {
  await install(page, { items: [portableItem('profile:1', '默认配置'), portableItem('profile:2', '评审'), { ...portableItem('library:1', '提示'), kind: 'library' }] });
  await openMigration(page);
  const card = page.getByRole('region', { name: '加密配置包' });
  await expect(card.getByText('可迁移 3 项')).toBeVisible();
  await expect(card.getByRole('listitem').filter({ hasText: '命名配置' })).toContainText('2');
  await expect(card.getByRole('listitem').filter({ hasText: '资料' })).toContainText('1');
});

test('auto sync is a switch and a connection error replaces the on state', async ({ page }) => {
  await install(page, { configured: true, enabled: true });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  const toggle = webdav.getByRole('switch', { name: /自动同步/ });
  await expect(toggle).toBeChecked();
  await page.evaluate(() => { (window as unknown as { __syncReady: { enabled: boolean } }).__syncReady.enabled = false; });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(webdav.getByText('同步已暂停')).toBeVisible();
  await expect(webdav.locator('[data-status="sync.off"]')).toHaveText('同步已暂停');
  await expect(webdav.getByRole('button', { name: '立即同步', exact: true })).toBeEnabled();

  await page.evaluate(() => { (window as unknown as { __syncReady: { lastError: string | null } }).__syncReady.lastError = 'WebDAV 无法连接：offline'; });
  await page.getByRole('tab', { name: '通用', exact: true }).click();
  await page.getByRole('tab', { name: '同步与备份' }).click();
  await expect(webdav.getByText('同步异常', { exact: true })).toBeVisible();
  await expect(webdav.getByRole('button', { name: '立即同步', exact: true })).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '修改连接', exact: true })).toHaveCount(1);
});

test('an unconnected WebDAV dialog collects only the connection', async ({ page }) => {
  await install(page);
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('尚未连接')).toBeVisible();
  await expect(webdav.getByText('同步已打开')).toHaveCount(0);
  await expect(webdav.getByText('当前可用')).toHaveCount(0);
  await expect(webdav.getByText('上次成功')).toHaveCount(0);
  await expect(webdav.getByText('https://sync.example.com/cliora/')).toHaveCount(0);
  await webdav.getByRole('button', { name: '配置 WebDAV' }).click();
  const dialog = page.getByRole('region', { name: '配置 WebDAV' });
  await expect(dialog.getByLabel('WebDAV 目录地址')).toBeVisible();
  await expect(dialog.getByLabel('用户名')).toBeVisible();
  await expect(dialog.getByLabel('连接口令')).toBeVisible();
  await expect(dialog.locator('input[type="password"]')).toHaveCount(1);
  await expect(dialog.getByText('单独设置加密口令')).toHaveCount(0);
  await expect(dialog.getByLabel('新的独立加密口令')).toHaveCount(0);
  await expect(dialog.getByLabel('旧加密口令')).toHaveCount(0);
  await expect(dialog.getByText('默认用连接密码解锁远端加密空间')).toBeVisible();
  await dialog.getByLabel('WebDAV 目录地址').fill('https://sync.example.com/cliora/');
  await dialog.getByLabel('用户名').fill('me');
  await dialog.getByLabel('连接口令').fill('too-short');
  await expect(dialog.getByRole('button', { name: '验证并保存' })).toBeDisabled();
  await dialog.getByLabel('连接口令').fill('connection-pw');
  await expect(dialog.getByText('不再另设加密口令')).toBeVisible();
  await dialog.getByRole('button', { name: '验证并保存' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastConfigure: { endpoint: string; username: string; authPassword: string; encryptionPassword: string; previousEncryptionPassword: string } | null } }).__syncReady.lastConfigure)).toEqual({
    endpoint: 'https://sync.example.com/cliora/',
    username: 'me',
    authPassword: 'connection-pw',
    encryptionPassword: '',
    previousEncryptionPassword: '',
    enabled: true,
  });
});

test('switching spaces verifies the replacement and waits for confirmation', async ({ page }) => {
  await install(page, { configured: true, enabled: false, lastError: '远端同步空间已更换，本机资料未改动', replacementSpaceId: 'space-b' });
  await openMigration(page);
  await page.getByRole('button', { name: '修改连接' }).click();
  await page.getByLabel('用户名', { exact: true }).fill('me');
  await page.getByLabel('连接口令', { exact: true }).fill('connection-pw');
  const save = page.getByRole('button', { name: '验证并保存' });
  await save.click();
  const confirm = page.getByRole('dialog', { name: '切换到新的同步空间？' });
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(save).toBeEnabled();
  await save.click();
  await confirm.getByRole('button', { name: '使用新空间' }).click();
  await expect(page.getByRole('button', { name: '立即同步', exact: true })).toBeEnabled();
  await expect(page.getByText(/远端同步空间已更换/)).toHaveCount(0);
});

test('a connected WebDAV with nothing blocking shows sync, the last result, and readiness', async ({ page }) => {
  await install(page, { configured: true, enabled: true, lastSuccess: 1700000000, projects: [project('p1', '示例项目', 'C:/work', true)] });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('同步已打开')).toBeVisible();
  await expect(webdav.getByText(/上次成功/)).toBeVisible();
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();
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

test('pending uploads stay usable and a connection failure can be retried', async ({ page }) => {
  await install(page, { configured: true, pending: 4, lastSuccess: 1700000000 });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('尚未上传 4 项。已应用的内容仍可使用。')).toBeVisible();
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();
  await expect(webdav.getByText('尚未可用')).toHaveCount(0);
  await expect(webdav.getByText('设备不可用')).toHaveCount(0);
  await expect(webdav.getByText('其余内容可用')).toHaveCount(0);

  await page.evaluate(() => {
    const state = (window as unknown as { __syncReady: { lastError: string | null; pending: number } }).__syncReady;
    state.lastError = 'WebDAV 无法连接：offline';
    state.pending = 0;
  });
  await page.getByRole('tab', { name: '通用', exact: true }).click();
  await page.getByRole('tab', { name: '同步与备份' }).click();
  await expect(webdav.getByText('同步失败：WebDAV 无法连接：offline')).toBeVisible();
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();
  await expect(webdav.getByText('https://sync.example.com/cliora/')).toHaveCount(0);
  await webdav.getByRole('button', { name: '重试', exact: true }).click();
  await expect(webdav.getByText('同步失败：WebDAV 无法连接：offline')).toHaveCount(0);
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();
  await expect(webdav.getByRole('button', { name: '修改连接', exact: true })).toBeVisible();
});

test('a failed retry shows the persisted sync error once and keeps uploads pending', async ({ page }) => {
  const failure = '远端清单 manifest.cliora 为 0 字节。请从 WebDAV 版本历史或备份恢复该文件后重试。';
  await install(page, { configured: true, pending: 7, lastError: 'WebDAV 无法连接', syncFailure: failure });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await webdav.getByRole('button', { name: '重试', exact: true }).click();
  await expect(webdav.getByText(`同步失败：${failure}`, { exact: true })).toBeVisible();
  await expect(webdav.getByText(failure, { exact: true })).toHaveCount(0);
  await expect(webdav.getByText('尚未上传 7 项。已应用的内容仍可使用。')).toBeVisible();
});

test('pending uploads stay visible beside a real blocker without replacing readiness', async ({ page }) => {
  await install(page, {
    configured: true,
    pending: 13,
    blockers: [{ key: 'account:m', label: 'MiniMax', action: 'relogin', detail: '账号 MiniMax 的认证文件无法读取，不能当作已导出' }],
  });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('其余内容可用', { exact: true })).toBeVisible();
  await expect(webdav.getByText('尚未上传 13 项。已应用的内容仍可使用。')).toBeVisible();
  await expect(webdav.getByText('当前可用', { exact: true })).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '重新登录', exact: true })).toBeVisible();
});

test('one missing directory, install, sign-in, or conflict leaves everything else usable', async ({ page }) => {
  await install(page, {
    configured: true,
    projects: [project('p-missing', '缺目录项目', 'D:/missing', false), project('p-ok', '可用项目', 'C:/work', true)],
    blockers: [
      { key: 'binding:missing', label: 'Codex 活动配置', action: 'relink', detail: '目录不存在：D:/missing' },
      { key: 'binding:codex', label: 'Codex 活动配置', action: 'install', detail: '未发现可执行文件' },
      { key: 'account:a1', label: '工作账号', action: 'relogin', detail: '登录被拒绝，材料已保留' },
    ],
    conflicts: [{ key: 'profile:9', label: '默认配置', localPresent: true, localDigest: 'aa', remoteVersions: 1, remoteDeleted: false, versions: [{ id: 'v1', digest: 'bb', deleted: false }] }],
    accounts: [{ id: 'a1', toolId: 'codex', version: 4 }],
  });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('其余内容可用', { exact: true })).toBeVisible();
  await expect(webdav.getByText('设备不可用')).toHaveCount(0);
  await expect(webdav.getByText('尚未可用')).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '选择目录', exact: true })).toHaveCount(1);
  await expect(webdav.getByRole('button', { name: '安装 CLI', exact: true })).toBeVisible();
  await expect(webdav.getByRole('button', { name: '重新登录', exact: true })).toBeVisible();
  await expect(webdav.getByRole('button', { name: '选择版本', exact: true })).toBeVisible();
  await expect(webdav.getByText('重新绑定')).toHaveCount(0);
  await expect(webdav.getByText('稍后应用')).toHaveCount(0);

  await webdav.getByRole('button', { name: '安装 CLI', exact: true }).click();
  await expect(webdav.getByText('请安装 Codex 活动配置 后重试。未发现可执行文件')).toBeVisible();
  await webdav.getByRole('button', { name: '重新登录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastLogin: { id: string; expectedVersion: number; method: string } | null } }).__syncReady.lastLogin)).toEqual({ id: 'a1', expectedVersion: 4, method: 'browser' });
  await webdav.getByRole('button', { name: '选择版本', exact: true }).click();
  const center = page.getByRole('dialog', { name: '处理冲突' });
  await expect(center.getByRole('button', { name: '使用所选版本', exact: true })).toBeDisabled();
  await center.getByRole('radio', { name: /^本机/ }).click();
  await expect(center.getByRole('button', { name: '保留本机版本', exact: true })).toBeEnabled();
  await center.getByRole('button', { name: '保留本机版本', exact: true }).click();
  await expect(webdav.getByRole('button', { name: '选择版本', exact: true })).toHaveCount(0);
  await expect(center.getByText('全部处理完成')).toBeVisible();
  await center.getByRole('button', { name: '完成', exact: true }).click();
  // The conflict center closes; the Settings modal stays open behind it.
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await webdav.getByRole('button', { name: '选择目录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastRelink: { projectId: string; projectPath: string } | null } }).__syncReady.lastRelink)).toEqual({ projectId: 'p-missing', projectPath: 'C:/work' });
  await expect(webdav.getByRole('button', { name: '选择目录', exact: true })).toHaveCount(0);
  await expect(webdav.getByText('其余内容可用', { exact: true })).toBeVisible();
});

test('a chosen directory stays chosen after status is loaded again', async ({ page }) => {
  await install(page, {
    configured: true,
    projects: [project('p-missing', '缺目录项目', 'D:/missing', false), project('p-ok', '可用项目', 'C:/ok', true)],
    blockers: [
      { key: 'binding:missing', label: 'Codex 活动配置', action: 'relink', detail: '目录不存在：D:/missing' },
      { key: 'binding:codex', label: 'Codex 活动配置', action: 'install', detail: '未发现可执行文件' },
    ],
  });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByRole('button', { name: '选择目录', exact: true })).toHaveCount(1);
  await webdav.getByRole('button', { name: '选择目录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { blockers: { action: string }[] } }).__syncReady.blockers.map((item) => item.action))).toEqual(['install']);
  await page.reload();
  await openMigration(page);
  const again = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(again.getByRole('button', { name: '选择目录', exact: true })).toHaveCount(0);
  await expect(again.getByText('目录不存在：D:/missing')).toHaveCount(0);
  await expect(again.getByRole('button', { name: '安装 CLI', exact: true })).toBeVisible();
  await expect(again.getByText('其余内容可用', { exact: true })).toBeVisible();
  await expect(again.getByText('稍后应用')).toHaveCount(0);
  await expect(again.getByText('重新绑定')).toHaveCount(0);
});

test('a partial directory write retries into the chosen directory instead of a stale relink', async ({ page }) => {
  await install(page, {
    configured: true,
    projects: [project('p-chosen', '已选项目', 'C:/chosen', true)],
    blockers: [
      { key: 'binding:failed', label: 'Codex 活动配置', action: 'retry', detail: '上次管理的字段已被外部修改：settings/model\n写入已选目录：C:/chosen' },
      { key: 'binding:other', label: '其它目录', action: 'relink', detail: '目录不存在：D:/other' },
    ],
  });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('其余内容可用', { exact: true })).toBeVisible();
  await expect(webdav.getByText('上次管理的字段已被外部修改：settings/model')).toBeVisible();
  await expect(webdav.getByText('目录不存在：C:/missing')).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '写入已选目录', exact: true })).toHaveCount(1);
  await expect(webdav.getByRole('button', { name: '选择目录', exact: true })).toHaveCount(1);
  await webdav.getByRole('button', { name: '写入已选目录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastRelink: { projectId: string; projectPath: string } | null; openCalls: number } }).__syncReady.lastRelink)).toEqual({ projectId: 'p-chosen', projectPath: 'C:/chosen' });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { openCalls: number } }).__syncReady.openCalls)).toBe(0);
  await expect(webdav.getByRole('button', { name: '写入已选目录', exact: true })).toHaveCount(0);
  await expect(webdav.getByText('已把「Codex 活动配置」写入选定目录。其它资料保持可用。')).toBeVisible();
  await expect(webdav.getByRole('button', { name: '选择目录', exact: true })).toHaveCount(1);
  await expect(webdav.getByText('其余内容可用', { exact: true })).toBeVisible();
});

test('a failed CLI write or release retries locally, and install or sign-in clears the blocker', async ({ page }) => {
  await install(page, {
    configured: true,
    blockers: [
      { key: 'binding:write', label: 'Codex 活动配置', action: 'retry', detail: '上次写入失败' },
      { key: 'binding:release', label: 'Pi 活动配置', action: 'retry', detail: '上次释放失败' },
      { key: 'binding:install', label: 'Codex 活动配置', action: 'install', detail: '未发现可执行文件' },
      { key: 'account:a1', label: '工作账号', action: 'relogin', detail: '登录被拒绝，材料已保留' },
    ],
    accounts: [{ id: 'a1', toolId: 'codex', version: 4, state: 'signed_in', pendingLogin: null }],
  });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  const retryButtons = webdav.getByRole('button', { name: '重试', exact: true });
  await retryButtons.nth(0).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastRetry: string | null; syncCalls: number } }).__syncReady.lastRetry)).toBe('binding:write');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { syncCalls: number } }).__syncReady.syncCalls)).toBe(0);
  await expect(webdav.getByText('「Codex 活动配置」已按同步结果写回本机。其它资料保持可用。')).toBeVisible();
  await retryButtons.nth(0).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastRetry: string | null } }).__syncReady.lastRetry)).toBe('binding:release');
  await expect(webdav.getByText('「Pi 活动配置」已按同步结果写回本机。其它资料保持可用。')).toBeVisible();

  await webdav.getByRole('button', { name: '安装 CLI', exact: true }).click();
  await expect(webdav.getByText('请安装 Codex 活动配置 后重试。未发现可执行文件')).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __syncReady: { installReady: boolean } }).__syncReady.installReady = true; });
  await webdav.getByRole('button', { name: '安装 CLI', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastRetry: string | null } }).__syncReady.lastRetry)).toBe('binding:install');
  await expect(webdav.getByRole('button', { name: '安装 CLI', exact: true })).toHaveCount(0);

  await page.evaluate(() => { (window as unknown as { __syncReady: { loginReady: boolean } }).__syncReady.loginReady = true; });
  await webdav.getByRole('button', { name: '重新登录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastRetry: string | null; lastLogin: unknown } }).__syncReady.lastRetry)).toBe('account:a1');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { lastLogin: unknown } }).__syncReady.lastLogin)).toBeNull();
  await expect(webdav.getByRole('button', { name: '重新登录', exact: true })).toHaveCount(0);
  await expect(webdav.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __syncReady: { syncCalls: number } }).__syncReady.syncCalls)).toBe(0);
});

test('a sync says what matched or moved instead of a zero count', async ({ page }) => {
  await install(page, { configured: true, enabled: true, lastSuccess: 1700000000 });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.getByText('上次同步没有留下明细', { exact: true })).toBeVisible();
  await expect(webdav.getByText('上传 0 项、接收 0 项')).toHaveCount(0);
  const aligned = {
    uploaded: 0,
    downloaded: 0,
    compared: 12,
    transfers: [] as unknown[],
    receipt: { at: 1700000000, compared: 12, uploaded: 0, downloaded: 0, transfers: [] as unknown[] },
  };
  const moved = {
    uploaded: 1,
    downloaded: 1,
    compared: 12,
    transfers: [
      { direction: 'download', key: 'library:1', label: 'Example', kind: 'library', deleted: false },
      { direction: 'upload', key: 'account:1', label: '工作账号', kind: 'account', deleted: false },
    ],
    receipt: {
      at: 1700000100,
      compared: 12,
      uploaded: 1,
      downloaded: 1,
      transfers: [
        { direction: 'download', key: 'library:1', label: 'Example', kind: 'library', deleted: false },
        { direction: 'upload', key: 'account:1', label: '工作账号', kind: 'account', deleted: false },
      ],
    },
  };
  await page.evaluate((next) => {
    (window as unknown as { __syncReady: { syncResult: unknown } }).__syncReady.syncResult = next;
  }, aligned);
  await webdav.getByRole('button', { name: '立即同步', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /同步/ });
  await expect(dialog.getByText('已经和云端一致', { exact: true })).toBeVisible();
  await expect(dialog.getByText('比对了 12 项。没有需要上传或接收的内容。', { exact: true })).toBeVisible();
  await expect(dialog.getByText('当前可用', { exact: true })).toHaveCount(0);
  await expect(page.getByText('上传 0 项、接收 0 项')).toHaveCount(0);
  await dialog.getByRole('button', { name: '知道了' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(webdav.getByText('已经和云端一致', { exact: true })).toBeVisible();
  await expect(webdav.getByText('比对了 12 项。没有需要上传或接收的内容。', { exact: true })).toBeVisible();
  await expect(webdav.getByText('当前可用', { exact: true })).toBeVisible();

  await page.evaluate((next) => {
    (window as unknown as { __syncReady: { syncResult: unknown } }).__syncReady.syncResult = next;
  }, moved);
  await webdav.getByRole('button', { name: '立即同步', exact: true }).click();
  await expect(dialog.getByText('Example', { exact: true })).toBeVisible();
  await expect(dialog.getByText('工作账号', { exact: true })).toBeVisible();
  await expect(dialog.getByText('资料库', { exact: true })).toBeVisible();
  await expect(dialog.getByText('登录', { exact: true })).toBeVisible();
  await expect(dialog.getByText('已经和云端一致', { exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '知道了' }).click();
  await expect(webdav.getByText('Example', { exact: true })).toBeVisible();
  await webdav.getByRole('button', { name: '查看明细' }).click();
  const receipt = page.getByRole('dialog', { name: '同步结果' });
  await expect(receipt.getByText('已接收', { exact: true })).toBeVisible();
  await expect(receipt.getByText('已上传', { exact: true })).toBeVisible();
});

// R7: a paused connection is its own state with its own next step, and the raw values that
// explain it stay folded until asked for.
test('a paused connection states its next step and keeps diagnostics folded', async ({ page }) => {
  await install(page, { configured: true, enabled: false, lastSuccess: 1700000000 });
  await openMigration(page);
  const webdav = page.getByRole('region', { name: 'WebDAV 同步' });
  await expect(webdav.locator('[data-status="sync.off"]')).toHaveText('同步已暂停');
  await expect(webdav.getByText('自动同步已关闭，手动同步仍然可用。')).toBeVisible();
  await expect(webdav.getByRole('button', { name: '立即同步', exact: true })).toBeEnabled();

  const diagnostics = webdav.locator('details');
  await expect(diagnostics).toHaveCount(1);
  await expect(diagnostics.locator('dl')).toBeHidden();
  await diagnostics.locator('summary').click();
  await expect(diagnostics.getByText('服务器', { exact: true })).toBeVisible();
  await expect(diagnostics.getByText('sync.example.com', { exact: true })).toBeVisible();
  await expect(diagnostics.getByText('待上传', { exact: true })).toBeVisible();
});


test('unsupported project organization and scoped prompts remain local and the result never claims complete sync', async ({ page }) => {
  await install(page, { configured: true, lastSuccess: null, items: [
    { ...portableItem('workspace:a', '业务 A'), kind: 'workspace' },
    { ...portableItem('repository:r', 'service'), kind: 'repository' },
    { ...portableItem('project:old', '原目录'), kind: 'project' },
  ], localOnly: [
    { key: 'workspace:a', kind: 'workspace', label: '业务 A', reason: '使用同一份项目清单或加密迁移包保留项目归属。' },
    { key: 'repository:r', kind: 'repository', label: 'service', reason: '本机路径不通过 WebDAV 发布。' },
    { key: 'library:p', kind: 'library', label: '仅 A 的提示词', reason: '项目范围不会变成通用内容，也不会发布云端删除。' },
  ] });
  await openMigration(page);
  const webdav=page.getByRole('region', { name: 'WebDAV 同步' });
  const retained=webdav.locator('[data-local-only]');
  await expect(retained.getByText('本地保留，当前 WebDAV 不支持')).toBeVisible();
  await expect(retained.getByText('仅 A 的提示词', { exact: true })).toBeVisible();
  await expect(retained.getByText('业务项目', { exact: true })).toBeVisible();
  await expect(retained.getByText('仓库信息', { exact: true })).toBeVisible();
  await expect(webdav.getByText('需要处理', { exact: true })).toHaveCount(0);
  await webdav.getByRole('button', { name: '立即同步', exact: true }).click();
  const result=page.getByRole('dialog', { name: '同步结果', exact: true });
  await expect(result.getByText('已处理可同步部分，仍有 3 项本地保留')).toBeVisible();
  await expect(result.getByText('已经和云端一致', { exact: true })).toHaveCount(0);
  await expect(result.getByText(/另有 3 项仅保留在本机/)).toBeVisible();
  await result.getByRole('button', { name: '知道了', exact: true }).click();
  await page.getByRole('button', { name: '导出加密配置包', exact: true }).click();
  const exporting=page.getByRole('region', { name: '导出加密配置包', exact: true });
  await expect(exporting.getByText('业务项目', { exact: false }).first()).toBeVisible();
  await expect(exporting.getByText('仓库信息', { exact: false }).first()).toBeVisible();
  await expect(exporting.getByText('目录配置', { exact: false }).first()).toBeVisible();
});

test('the conflicts line up at the left edge of their list', async ({ page }) => {
  const version = { localPresent: true, localDigest: 'aa', remoteVersions: 1, remoteDeleted: false, versions: [{ id: 'v1', digest: 'bb', deleted: false }] };
  await install(page, { configured: true, conflicts: [{ key: 'profile:1', label: '短', ...version }, { key: 'profile:2', label: '跨境电商项目的备用网关', ...version }, { key: 'profile:3', label: '面向跨境电商项目的长期稳定备用网关配置，超出列表宽度', ...version }] });
  await openMigration(page);
  await page.getByRole('region', { name: 'WebDAV 同步' }).getByRole('button', { name: '选择版本', exact: true }).first().click();
  const items = page.getByRole('dialog', { name: '处理冲突' }).getByRole('complementary').getByRole('listitem').getByRole('button');
  await expect(items).toHaveCount(3);
  const insets = await items.evaluateAll(nodes => nodes.map(node => Math.round(Math.abs(node.firstElementChild!.getBoundingClientRect().left - node.getBoundingClientRect().left - parseFloat(getComputedStyle(node).paddingLeft) - node.clientLeft))));
  expect(insets).toEqual([0, 0, 0]);
});

test('a chosen deletion keeps its warning look under the pointer', async ({ page }) => {
  await install(page, {
    configured: true,
    conflicts: [{ key: 'profile:9', label: '默认配置', localPresent: true, localDigest: 'aa', remoteVersions: 1, remoteDeleted: true, versions: [{ id: 'v1', digest: 'bb', deleted: true }] }],
    conflictVersionDeleted: true,
  });
  await openMigration(page);
  await page.getByRole('region', { name: 'WebDAV 同步' }).getByRole('button', { name: '选择版本', exact: true }).click();
  const option = page.getByRole('dialog', { name: '处理冲突' }).locator('[role="radio"][data-deleted]');
  // The colours fade; the values are read once they rest.
  const look = () => option.evaluate(async (node) => {
    await Promise.all(node.getAnimations().map((item) => item.finished.catch(() => undefined)));
    const style = getComputedStyle(node);
    const probe = document.createElement('i');
    probe.style.cssText = 'background-color: var(--danger-soft); border: 1px dashed var(--danger-line)';
    node.append(probe);
    const wanted = getComputedStyle(probe);
    const result = { background: style.backgroundColor === wanted.backgroundColor, line: style.borderTopColor === wanted.borderTopColor, dashed: style.borderTopStyle };
    probe.remove();
    return result;
  });
  const warning = { background: true, line: true, dashed: 'dashed' };
  await expect.poll(look).toEqual(warning);
  await option.hover();
  await expect.poll(look).toEqual(warning);
  await option.click();
  await expect(option).toHaveAttribute('aria-checked', 'true');
  expect(await option.evaluate((node) => node.matches(':hover'))).toBe(true);
  await expect.poll(look).toEqual(warning);
});
