import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

async function install(page: Page) {
  await page.addInitScript(() => {
    const targets = ['key', 'password'].map((authMethod, index) => ({ id: `host-${index}`, name: `${authMethod} fixture`, host: `${authMethod}.invalid`, port: 22, user: 'fixture', authMethod, defaultPath: `/fixture/${authMethod}`, enabled: true, createdAt: 1, updatedAt: 1 }));
    const state = {
      hold: '', failure: '', response: '', createOutcome: '', generation: '', hostListFailure: false, savedRevision: 0, replaceHost: () => {},
      reads: [] as string[], readOperations: [] as unknown[], cancelled: 0, writes: [] as string[], release: () => {}, releases: [] as Array<() => void>,
      localAgents: [] as Array<Record<string, unknown>>,
      dialogPath: null as string | null,
      importReject: '' as string,
      testFailure: null as Record<string, unknown> | null,
      dirFailure: null as Record<string, unknown> | null,
      openedUrls: [] as string[],
    };
    const savedHost = localStorage.getItem('fixture:replaced-host');
    if (savedHost) Object.assign(targets[0], JSON.parse(savedHost));
    state.replaceHost = () => { targets[0].updatedAt++; targets[0].host = 'replacement.invalid'; localStorage.setItem('fixture:replaced-host', JSON.stringify(targets[0])); state.generation = 'replacement-'; window.dispatchEvent(new Event('cliora:remote-targets-changed')); };
    localStorage.setItem('cliora:remote-target', 'host-0');
    const descriptor = { id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', launch: { state: 'available', reason: '' } };
    Object.assign(window, {
      isTauri: true, __remoteFixture: state,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          const backend = (window as unknown as { __directoryBackend?: (command: string, args: Record<string, unknown>) => Promise<unknown> }).__directoryBackend;
          if (backend && ['list_remote_directory_receipts', 'save_remote_directory_receipt', 'create_remote_directory'].includes(command)) return backend(command, args);
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools: [] };
          if (command === 'list_cli_adapters') return { registered: [descriptor], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets' && state.hostListFailure) throw { message: 'host list unavailable' };
          if (command === 'list_remote_targets') return targets.map(item => ({ ...item }));
          if (command === 'list_remote_saved_passwords') return ['host-1'];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'cancel_remote_operation') { state.cancelled++; return true; }
          if (command === 'list_remote_directories') { state.reads.push(`${args.targetId}:${args.parent}`); state.readOperations.push(args); }
          if (command === 'create_remote_directory') { state.writes.push(String(args.path)); localStorage.setItem('fixture:mkdir-count', String(Number(localStorage.getItem('fixture:mkdir-count') ?? 0) + 1)); }
          if (command === state.hold) await new Promise<void>(resolve => { state.releases.push(resolve); state.release = () => { for (const release of state.releases.splice(0)) release(); }; });
          if (command === 'create_remote_directory' && state.createOutcome === 'unknown') throw { code: 'remote_unknown', message: 'remote may have created directory', action: '核查远端原路径后再操作。', remote: { outcome: 'unknown', action: '核查远端原路径后再操作。' } };
          if (command === state.failure) throw { message: 'Permission denied fixture', action: '检查远端权限。', remote: { reason: 'permission', outcome: 'failed' } };
          if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
          // Synthetic shared database survives a full document reload. Product
          // persistence is SQLite; localStorage is only this IPC fixture.
          if (command === 'list_remote_directory_receipts') return JSON.parse(localStorage.getItem('fixture:directory-receipts') ?? '[]').map((item: any) => ({ ...item, outcome: item.outcome === 'pending' ? 'unknown' : item.outcome, inspection: item.inspection?.state === 'checking' ? undefined : item.inspection }));
          if (command === 'save_remote_directory_receipt') {
            const receipt = args.receipt as { id: string };
            const stored = JSON.parse(localStorage.getItem('fixture:directory-receipts') ?? '[]') as Array<{ id: string }>;
            localStorage.setItem('fixture:directory-receipts', JSON.stringify([...stored.filter(item => item.id !== receipt.id), receipt]));
            return null;
          }
          if (command === 'list_remote_directories' && state.dirFailure) throw state.dirFailure;
          if (command === 'list_remote_directories' && state.response === 'missing') throw { message: 'Directory does not exist', remote: { reason: 'directory_missing' } };
          if (command === 'list_remote_directories') return state.response === 'invalid' ? [] : { parent: args.parent, items: state.response === 'empty' ? [] : [`${args.parent}/${state.generation}child`, ...state.writes], truncated: state.response === 'truncated' };
          if (command === 'list_local_remote_agents') return state.localAgents.map(item => ({ ...item }));
          if (command === 'plugin:dialog|open') return state.dialogPath;
          if (command === 'open_external_url') { state.openedUrls.push(String(args.url ?? '')); return null; }
          if (command === 'import_local_remote_agent') {
            if (state.importReject) throw { code: 'remote_agent_verify_failed', message: state.importReject, action: '请导入对应版本的官方已签名归档包。', remote: { code: 'remote_agent_verify_failed', stage: 'agent_verify_failed', reason: 'agent_verify_failed', message: state.importReject, action: '请导入对应版本的官方已签名归档包。', outcome: 'failed', retryable: false, exitCode: null } };
            const imported = { version: '0.4.189', protocol: 1, target: 'x86_64-unknown-linux-musl', sha256: '4fe57748658d6b9cbee5533af5dffb27b9c334451887186a477115daddc2e0d3', sizeBytes: 2_621_440, cachedPath: String(args.path ?? ''), source: 'manual', verified: true };
            state.localAgents = [...state.localAgents.filter(item => item.target !== imported.target), imported];
            if (state.testFailure && (state.testFailure.remote as { stage?: string } | undefined)?.stage === 'agent_download_failed') state.testFailure = null;
            if (state.dirFailure && (state.dirFailure.remote as { stage?: string } | undefined)?.stage === 'agent_download_failed') state.dirFailure = null;
            return imported;
          }
          if (command === 'test_remote_target') {
            if (state.testFailure) throw state.testFailure;
            return { reachable: true, system: 'Linux fixture' };
          }
          if (command === 'save_remote_target') {
            const incoming = args.target as typeof targets[number];
            const existing = targets.find(item => item.id === incoming.id);
            if (existing) {
              const sameConnection = ['host', 'port', 'user', 'authMethod', 'identityFile', 'sshConfig', 'defaultPath', 'enabled'].every(key => ((existing as any)[key] ?? null) === ((incoming as any)[key] ?? null));
              const updatedAt = sameConnection ? existing.updatedAt : existing.updatedAt + 1;
              Object.assign(existing, incoming, { createdAt: existing.createdAt, updatedAt });
              state.savedRevision = updatedAt;
              return { ...existing };
            }
            return { ...incoming, id: 'saved-host', updatedAt: 2 };
          }
          if (command === 'save_remote_project') return { ...(args.project as object), id: 'saved-project' };
          if (command === 'plugin:event|listen') return 0;
          return [];
        },
      },
    });
  });
}

async function fixture(page: Page, patch: { hold?: string; failure?: string; release?: boolean; response?: string; createOutcome?: string }) {
  await page.evaluate(patch => {
    const state = (window as unknown as { __remoteFixture: { hold: string; failure: string; response: string; createOutcome: string; release: () => void } }).__remoteFixture;
    if (patch.hold !== undefined) state.hold = patch.hold;
    if (patch.failure !== undefined) state.failure = patch.failure;
    if (patch.response !== undefined) state.response = patch.response;
    if (patch.createOutcome !== undefined) state.createOutcome = patch.createOutcome;
    if (patch.release) state.release();
  }, patch);
}
/** The remote folder picker opens from 选择其他文件夹… in the same workbench launcher as this computer. */
async function directory(page: Page) {
  const navigation = page.getByRole('navigation', { name: '页面' });
  const launcher = page.locator('[data-workbench-launcher]');
  if (!await launcher.isVisible()) {
    if (!await page.getByRole('region', { name: '当前会话' }).isVisible()) await navigation.getByRole('button', { name: '工作台', exact: true }).click();
    await expect(launcher).toBeVisible();
  }
  await launcher.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('button', { name: '选择其他文件夹…' }).click();
  return page.getByRole('dialog', { name: '选择远程文件夹' });
}
const folders = (dialog: Locator) => dialog.getByRole('listbox', { name: '已有目录' });
/** Types a new folder name in the current folder and returns the create button. */

test('the picker browses folders with breadcrumbs, filter, keyboard and a typed path', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(dialog.getByRole('navigation', { name: '当前位置' })).toContainText('fixture');
  await expect(dialog.getByRole('navigation', { name: '当前位置' })).toContainText('key');
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key');
  // Selecting a row chooses it; the footer always says which folder will be used.
  await folders(dialog).getByRole('option', { name: 'child' }).click();
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key/child');
  // Double-click opens a folder; the breadcrumb goes back up.
  await folders(dialog).getByRole('option', { name: 'child' }).dblclick();
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key/child');
  await expect(dialog.getByRole('navigation', { name: '当前位置' }).getByRole('button', { name: 'child' })).toHaveAttribute('aria-current', 'location');
  await dialog.getByRole('button', { name: '上一级' }).click();
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key');
  // The filter narrows the list; no match says so.
  await dialog.getByRole('textbox', { name: '筛选当前文件夹' }).fill('zzz');
  await expect(folders(dialog)).toContainText('没有名称包含“zzz”的文件夹');
  await dialog.getByRole('textbox', { name: '筛选当前文件夹' }).fill('');
  // Keyboard: arrow selects, Enter opens, Backspace goes up.
  await folders(dialog).focus();
  await page.keyboard.press('ArrowDown');
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key/child');
  await folders(dialog).focus();
  await page.keyboard.press('Backspace');
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key');
  // Ctrl+L edits the path directly.
  await page.keyboard.press('Control+l');
  const path = dialog.getByRole('textbox', { name: '远程路径' });
  await expect(path).toHaveValue('/fixture/key');
  await path.fill('/manual/typed/');
  await path.press('Enter');
  await expect(dialog.locator('footer code')).toHaveText('/manual/typed');
  await dialog.getByRole('button', { name: '选择此文件夹' }).click();
  await expect(dialog).toHaveCount(0);
  const session = page.locator('[data-workbench-launcher]');
  await expect(session.getByRole('button', { name: '工作目录 / 项目' })).toHaveAttribute('title', 'typed · /manual/typed');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('a picked folder becomes a saved project only when the session starts, and a save failure keeps the dialog', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await folders(dialog).getByRole('option', { name: 'child' }).click();
  await dialog.getByRole('button', { name: '选择此文件夹' }).click();
  const session = page.locator('[data-workbench-launcher]');
  await fixture(page, { failure: 'save_remote_project' });
  await session.locator('[data-launcher-submit]').click();
  await expect(session.getByRole('alert')).toContainText('Permission denied fixture');
  await expect(session.getByRole('button', { name: '工作目录 / 项目' })).toHaveAttribute('title', 'child · /fixture/key/child');
});

async function hosts(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '远程主机', exact: true }).click();
  return page.getByRole('region', { name: '远程主机', exact: true });
}

test('RemoteHosts shows cached local remote Agents, verifies manual import, and rejects tampered archives', async ({ page }) => {
  await install(page); await page.goto('/');
  const panel = await hosts(page);
  const section = panel.getByRole('region', { name: '远端 SSH Agent 缓存' });
  await expect(section.getByText('本机尚未缓存远端 Agent', { exact: true })).toBeVisible();

  await page.evaluate(() => {
    const state = (window as any).__remoteFixture;
    state.dialogPath = '/tmp/tampered-agent.tar.gz';
    state.importReject = 'minisign 签名校验失败：归档包已被篡改';
  });
  await section.getByRole('button', { name: '手动导入本地 Agent', exact: true }).click();
  await expect(section.getByRole('alert')).toContainText('minisign 签名校验失败：归档包已被篡改');
  await expect(section.locator('[data-agent-target]')).toHaveCount(0);

  await page.evaluate(() => {
    const state = (window as any).__remoteFixture;
    state.dialogPath = '/tmp/cliora-remote-agent_0.4.189_x86_64-unknown-linux-musl.tar.gz';
    state.importReject = '';
  });
  await section.getByRole('button', { name: '手动导入本地 Agent', exact: true }).click();
  await expect(section.getByText('已验证并导入本机 Agent：x86_64-unknown-linux-musl（v0.4.189）。')).toBeVisible();
  const row = section.locator('[data-agent-target="x86_64-unknown-linux-musl"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('已验签');
  await expect(row).toContainText('v0.4.189');
  await expect(row).toContainText('2.5 MB');
  await expect(row).toContainText('4fe57748658d');
});

test('host test renders inline recovery for agent_download_failed and clear diagnostics for other Agent stages', async ({ page }) => {
  await install(page); await page.goto('/');
  const panel = await hosts(page);
  const hostItem = panel.locator('li', { hasText: 'key fixture' });

  await page.evaluate(() => {
    const state = (window as any).__remoteFixture;
    state.testFailure = {
      code: 'remote_agent_download_failed',
      message: '无法从 GitHub Release 下载远端 Agent',
      action: '请检查网络后重试或手动导入本地归档包。',
      remote: {
        code: 'remote_agent_download_failed',
        stage: 'agent_download_failed',
        reason: 'agent_download_failed',
        message: '无法从 GitHub Release 下载远端 Agent',
        action: '请检查网络后重试或手动导入本地归档包。',
        requestId: null,
        targetId: 'host-0',
        targetRevision: 1,
        outcome: 'failed',
        retryable: true,
        exitCode: null,
        agentTarget: 'x86_64-unknown-linux-musl',
        releaseUrl: 'https://github.com/example/cliora/releases/tag/v0.4.189',
      },
    };
    state.dialogPath = '/tmp/cliora-remote-agent_0.4.189_x86_64-unknown-linux-musl.tar.gz';
  });
  await hostItem.getByRole('button', { name: '测试连接', exact: true }).click();
  const recovery = hostItem.locator('[data-agent-recovery="agent_download_failed"]');
  await expect(recovery).toBeVisible();
  await expect(recovery).toContainText('无法自动下载远端 Agent');
  await expect(recovery).toContainText('x86_64-unknown-linux-musl');
  await expect(recovery.getByRole('button', { name: '重试下载', exact: true })).toBeVisible();
  await expect(recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true })).toBeVisible();
  await recovery.getByRole('button', { name: '打开 Release 下载页', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__remoteFixture.openedUrls)).toEqual(['https://github.com/example/cliora/releases/tag/v0.4.189']);

  // Importing a verified local Agent succeeds and immediately retries the host test.
  await recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true }).click();
  await expect(hostItem.getByText('连接成功 · Linux fixture')).toBeVisible();
  await expect(panel.locator('[data-agent-target="x86_64-unknown-linux-musl"]')).toBeVisible();

  for (const [stage, headline] of [
    ['agent_unsupported_platform', '远端平台暂不支持常驻 Agent'],
    ['agent_verify_failed', '远端 Agent 签名或完整性校验失败'],
    ['agent_remote_permission', '远端 Agent 目录权限或安全校验未通过'],
    ['agent_handshake_failed', '远端 Agent 启动或握手失败'],
  ] as const) {
    await page.evaluate((stage) => {
      (window as any).__remoteFixture.testFailure = {
        code: `remote_${stage}`,
        message: `fixture ${stage}`,
        action: '按诊断指引处理。',
        remote: {
          code: `remote_${stage}`,
          stage,
          reason: stage,
          message: `fixture ${stage}`,
          action: '按诊断指引处理。',
          requestId: null,
          targetId: 'host-0',
          targetRevision: 1,
          outcome: 'failed',
          retryable: stage === 'agent_handshake_failed',
          exitCode: null,
          releaseUrl: stage === 'agent_unsupported_platform' ? 'https://github.com/example/cliora/releases/latest' : undefined,
        },
      };
    }, stage);
    await hostItem.getByRole('button', { name: '测试连接', exact: true }).click();
    const stageBanner = hostItem.locator(`[data-agent-recovery="${stage}"]`);
    await expect(stageBanner).toBeVisible();
    await expect(stageBanner).toContainText(headline);
    await expect(stageBanner).toContainText('不会降级到旧按次 SSH');
    if (stage === 'agent_unsupported_platform') {
      await expect(stageBanner.getByRole('button', { name: '重试下载' })).toHaveCount(0);
      await expect(stageBanner.getByRole('button')).toHaveCount(0);
    }
  }
});


test('SSH import bounds long previews and requires an independent overwrite choice tied to the revision', async ({ page }) => {
  await install(page);
  await page.goto('/');
  await page.evaluate(() => {
    const win = window as any;
    const previous = win.__TAURI_INTERNALS__.invoke;
    win.__hostChecks = [];
    win.__hostImports = [];
    let reads = 0;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'probe_remote_target_health') {
        win.__hostChecks.push(args);
        return { targetId: args.targetId, reachable: true, rttMs: 37, system: 'Linux' };
      }
      if (command === 'preview_ssh_config_import') {
        reads += 1;
        return {
          sourcePath: '/fixtures/config', revision: 'revision-' + reads,
          skippedPatterns: ['*'], warnings: [],
          candidates: Array.from({ length: 100 }, (_, i) => ({
            alias: 'alias-' + i, hostName: 'server-' + i + '.test', port: 22, user: 'user', sourceFile: 'config',
            unsupportedDirectives: [], duplicate: i > 97, duplicateUsesPassword: i === 99,
            duplicateReason: i > 97 ? 'endpoint' : undefined,
          })),
        };
      }
      if (command === 'import_ssh_config_hosts') {
        win.__hostImports.push(args);
        if (win.__hostImports.length === 1) throw { message: '配置已变化，请重新预览' };
        return { imported: [], skipped: [], warnings: [] };
      }
      return previous(command, args);
    };
  });
  const panel = await hosts(page);
  await expect(panel).toContainText('37 ms');
  expect(await page.evaluate(() => (window as any).__hostChecks)).toEqual([{ targetId: 'host-0', targetRevision: 1 }]);
  const importButton = panel.getByRole('button', { name: '从 SSH 配置导入' });
  await importButton.click();
  // In-panel sub-view: no second dialog stacked on top of SettingsModal.
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  const subView = page.getByRole('region', { name: '从 SSH 配置文件导入主机' });
  await expect(subView.getByRole('checkbox')).toHaveCount(48);
  // Escape leaves the sub-view and restores focus without closing Settings.
  await page.keyboard.press('Escape');
  await expect(subView).toHaveCount(0);
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(importButton).toBeFocused();
  await importButton.click();
  await expect(subView.getByRole('checkbox')).toHaveCount(48);
  const field = subView.getByRole('searchbox');
  await field.fill('server-99.');
  await expect(subView.getByRole('checkbox')).toBeDisabled();
  await field.fill('alias-98');
  await subView.getByRole('checkbox', { name: /alias-98/ }).check();
  const confirm = subView.getByRole('button', { name: /导入所选/ });
  await expect(confirm).toBeDisabled();
  const overwrite = subView.getByRole('checkbox', { name: '覆盖已存在项' });
  await expect(overwrite).not.toBeChecked();
  await overwrite.check();
  await confirm.click();
  await subView.getByRole('button', { name: '重新预览' }).click();
  await expect(subView.getByRole('checkbox')).toHaveCount(48);
  await confirm.click();
  await expect(subView).toHaveCount(0);
  const imports = await page.evaluate(() => (window as any).__hostImports);
  expect(imports.map((item: any) => item.previewRevision)).toEqual(['revision-2', 'revision-3']);
  expect(imports[0].selections.at(-1)).toEqual({ alias: 'alias-98', overwriteDuplicate: true });
  expect(imports[1].selections).toHaveLength(98);
  expect(imports[1].selections.some((selection: any) => selection.overwriteDuplicate)).toBe(false);
});

test('adding and editing a remote host uses an in-panel SettingsSubView with Escape focus return and zero stacked dialogs', async ({ page }) => {
  await install(page);
  await page.goto('/');
  const panel = await hosts(page);
  const addButton = panel.getByRole('button', { name: '添加主机', exact: true });
  await addButton.click();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  const newEditor = page.getByRole('region', { name: '添加远程主机' });
  await expect(newEditor).toBeVisible();
  await expect(newEditor.getByLabel('主机地址')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(newEditor).toHaveCount(0);
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(addButton).toBeFocused();

  const editButton = panel.locator('li', { hasText: 'key fixture' }).getByRole('button', { name: /编辑/ }).first();
  await editButton.click();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  const editView = page.getByRole('region', { name: '编辑主机' });
  await expect(editView).toBeVisible();
  await expect(editView.getByLabel('主机地址')).toHaveValue('key.invalid');
  await page.keyboard.press('Escape');
  await expect(editView).toHaveCount(0);
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(editButton).toBeFocused();
});

test('SettingsSubView hides sibling sections and stays at the top of the viewport with many CLIs and many hosts', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 });
  await page.addInitScript(() => {
    const tools = Array.from({ length: 10 }, (_, i) => ({
      id: `cli-${i}`, name: `CLI Tool ${i + 1}`, interfaceFormats: [], yoloAvailable: false,
      resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal',
      launch: { state: 'available', reason: '' },
    }));
    const remoteTargets = Array.from({ length: 5 }, (_, i) => ({
      id: `host-${i}`, name: `Server ${i + 1}`, host: `server-${i}.invalid`, port: 22,
      user: 'ops', authMethod: 'key', defaultPath: `/srv/${i}`, enabled: true, createdAt: 1, updatedAt: 1,
    }));
    const endpoints = [{
      id: 'ep-1', name: 'Office ACP', kind: 'http', url: 'https://acp.invalid/acp',
      host: 'acp.invalid', secure: true, auth: 'none', credentialReference: null, http2PriorKnowledge: false,
    }];
    const customAgents = [{
      id: 'agent-1', name: 'Local Helper', command: 'helper-cli', args: ['--acp'], cwd: null,
      env: [], enabled: true, confirmed: true, probeCapabilities: true,
      sourceUrl: null, packageSpec: null, version: '1.0.0', description: 'Helper',
    }];
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map(t => t.id), theme: 'light', remote_ssh_enabled: true }, tools: [] };
          if (command === 'list_cli_adapters') return { registered: tools, managedIds: tools.map(t => t.id), preservedUnknown: [] };
          if (command === 'list_remote_targets') return remoteTargets.map(item => ({ ...item }));
          if (command === 'list_remote_saved_passwords') return [];
          if (command === 'list_local_remote_agents') return [];
          if (command === 'acp_endpoints') return endpoints.map(item => ({ ...item }));
          if (command === 'acp_custom_agents_list') return customAgents.map(item => ({ ...item }));
          if (command === 'preview_ssh_config_import') return { sourcePath: '/fixtures/config', revision: 'rev-1', skippedPatterns: [], warnings: [], candidates: [] };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
          if (command === 'plugin:event|listen') return 0;
          return [];
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const body = page.locator('[data-settings-scroll]');
  const topOffset = (region: Locator) => region.evaluate((el) => {
    const scroller = el.closest('[data-settings-scroll]')!;
    return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  });

  // 1) tools category with 10 CLIs: opening add/edit custom agent hides ManagedTools and places subview at top.
  await page.locator('[data-category=tools]').click();
  const managed = page.locator('#settings-managed');
  const agents = page.locator('#acp-custom-agents-settings');
  await expect(managed.locator('[data-managed-id]')).toHaveCount(10);
  await expect(agents.locator('[data-custom-agent-id="agent-1"]')).toBeVisible();

  const addAgent = agents.getByRole('button', { name: '添加自定义 Agent' });
  await addAgent.scrollIntoViewIfNeeded();
  await addAgent.click();
  const addAgentView = page.getByRole('region', { name: '添加自定义 Agent' });
  await expect(addAgentView).toBeVisible();
  await expect(managed).toBeHidden();
  expect(await topOffset(addAgentView)).toBeLessThan(40);
  await expect(addAgentView.getByLabel('显示名称')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(addAgentView).toHaveCount(0);
  await expect(managed).toBeVisible();
  await expect(addAgent).toBeFocused();
  await expect(addAgent).toBeInViewport();

  const editAgent = agents.getByRole('button', { name: /编辑 Agent/ }).first();
  await editAgent.scrollIntoViewIfNeeded();
  await editAgent.click();
  const editAgentView = page.getByRole('region', { name: '编辑 Agent' });
  await expect(editAgentView).toBeVisible();
  await expect(managed).toBeHidden();
  expect(await topOffset(editAgentView)).toBeLessThan(40);
  await expect(editAgentView.getByLabel('显示名称')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(editAgentView).toHaveCount(0);
  await expect(managed).toBeVisible();

  // 2) hosts category with 5 hosts: opening ACP endpoint editor hides #settings-remote and #remote-ssh-settings.
  await page.locator('[data-category=hosts]').click();
  const remoteToggle = page.locator('#settings-remote');
  const hostsPanel = page.locator('#remote-ssh-settings');
  const endpointsPanel = page.locator('#acp-endpoint-settings');
  await expect(hostsPanel.locator('li[data-index]')).toHaveCount(5);
  await expect(endpointsPanel.locator('[data-endpoint-id="ep-1"]')).toBeVisible();

  const addEndpoint = endpointsPanel.getByRole('button', { name: '添加端点' });
  await addEndpoint.scrollIntoViewIfNeeded();
  await addEndpoint.click();
  const addEndpointView = page.getByRole('region', { name: '添加端点' });
  await expect(addEndpointView).toBeVisible();
  await expect(remoteToggle).toBeHidden();
  await expect(hostsPanel).toBeHidden();
  expect(await topOffset(addEndpointView)).toBeLessThan(40);
  await expect(addEndpointView.getByLabel('显示名称')).toBeInViewport();
  await expect(body.getByRole('region', { name: '添加端点' })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(addEndpointView).toHaveCount(0);
  await expect(remoteToggle).toBeVisible();
  await expect(hostsPanel).toBeVisible();
  await expect(addEndpoint).toBeFocused();
  await expect(addEndpoint).toBeInViewport();

  const editEndpoint = endpointsPanel.getByRole('button', { name: '编辑端点 Office ACP' });
  await editEndpoint.scrollIntoViewIfNeeded();
  await editEndpoint.click();
  const editEndpointView = page.getByRole('region', { name: '编辑端点' });
  await expect(editEndpointView).toBeVisible();
  await expect(remoteToggle).toBeHidden();
  await expect(hostsPanel).toBeHidden();
  expect(await topOffset(editEndpointView)).toBeLessThan(40);
  await page.keyboard.press('Escape');
  await expect(editEndpointView).toHaveCount(0);
  await expect(remoteToggle).toBeVisible();
  await expect(hostsPanel).toBeVisible();

  // 3) hosts category opening add host or SSH import hides #settings-remote and #acp-endpoint-settings.
  const addHost = hostsPanel.getByRole('button', { name: '添加主机', exact: true });
  await addHost.scrollIntoViewIfNeeded();
  await addHost.click();
  const addHostView = page.getByRole('region', { name: '添加远程主机' });
  await expect(addHostView).toBeVisible();
  await expect(remoteToggle).toBeHidden();
  await expect(endpointsPanel).toBeHidden();
  expect(await topOffset(addHostView)).toBeLessThan(40);
  await addHostView.getByLabel('主机地址').fill('unsaved.invalid');
  // Unsaved-changes guard cannot be bypassed via the hidden switch; Escape prompts to discard.
  await page.keyboard.press('Escape');
  await expect(page.getByText('尚未保存的连接信息将丢失。')).toBeVisible();
  await page.getByRole('button', { name: '放弃修改' }).click();
  await expect(addHostView).toHaveCount(0);
  await expect(remoteToggle).toBeVisible();
  await expect(endpointsPanel).toBeVisible();

  const importSsh = hostsPanel.getByRole('button', { name: '从 SSH 配置导入' });
  await importSsh.click();
  const sshView = page.getByRole('region', { name: '从 SSH 配置文件导入主机' });
  await expect(sshView).toBeVisible();
  await expect(remoteToggle).toBeHidden();
  await expect(endpointsPanel).toBeHidden();
  expect(await topOffset(sshView)).toBeLessThan(40);
  await page.keyboard.press('Escape');
  await expect(sshView).toHaveCount(0);
  await expect(remoteToggle).toBeVisible();
  await expect(endpointsPanel).toBeVisible();
});

test('SettingsSubView inside workbench host-manager GuideDialog intercepts Escape, guards unsaved/saving state, and resets scrollTop', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 640 });
  await page.addInitScript(() => {
    const targets = Array.from({ length: 8 }, (_, index) => ({
      id: `host-${index}`,
      name: `Remote ${index + 1}`,
      host: `remote-${index}.invalid`,
      port: 22,
      user: 'ops',
      authMethod: 'key',
      defaultPath: `/srv/${index}`,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }));
    const state = { holdSave: false, releaseSave: () => {} };
    const descriptor = { id: 'codex', name: 'Codex', interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', launch: { state: 'available', reason: '' } };
    localStorage.setItem('cliora:remote-target', 'host-0');
    Object.assign(window, {
      isTauri: true,
      __guideHostState: state,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light', remote_ssh_enabled: true }, tools: [] };
          if (command === 'list_cli_adapters') return { registered: [descriptor], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_remote_targets') return targets.map(item => ({ ...item }));
          if (command === 'list_remote_saved_passwords') return [];
          if (command === 'list_local_remote_agents') return [];
          if (command === 'preview_ssh_config_import') return { sourcePath: '/fixtures/config', revision: 'rev-1', skippedPatterns: [], warnings: [], candidates: [] };
          if (command === 'save_remote_target') {
            if (state.holdSave) await new Promise<void>(resolve => { state.releaseSave = resolve; });
            const incoming = args.target as typeof targets[number];
            const saved = { ...incoming, id: incoming.id || 'host-new', createdAt: 1, updatedAt: 2 };
            const existing = targets.findIndex(item => item.id === saved.id);
            if (existing >= 0) targets[existing] = saved; else targets.push(saved);
            return saved;
          }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'query_prompts') return { items: [], total: 0, tags: [], nextOffset: null };
          if (command === 'plugin:event|listen') return 0;
          return [];
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await launcher.locator('.host-switcher-trigger[data-variant="chip"]').click();
  await page.getByRole('button', { name: '管理远程主机…' }).click();

  const guide = page.getByRole('dialog', { name: '管理远程主机…' });
  await expect(guide).toBeVisible();
  const addButton = guide.getByRole('button', { name: '添加主机', exact: true });
  await expect(addButton).toBeVisible();

  // 1) Unsaved changes + Escape must prompt to discard and keep the outer GuideDialog open.
  await addButton.click();
  const addView = guide.getByRole('region', { name: '添加远程主机' });
  await expect(addView).toBeVisible();
  await addView.getByLabel('主机地址').fill('unsaved.invalid');
  await page.keyboard.press('Escape');
  await expect(page.getByText('尚未保存的连接信息将丢失。')).toBeVisible();
  await expect(guide).toBeVisible();
  // Pressing Escape inside ConfirmationHost dismisses only the confirmation dialog.
  await page.keyboard.press('Escape');
  await expect(page.getByText('尚未保存的连接信息将丢失。')).toHaveCount(0);
  await expect(addView).toBeVisible();
  await expect(addView.getByLabel('主机地址')).toHaveValue('unsaved.invalid');
  // Confirming discard closes only the sub-view and restores focus inside GuideDialog.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '放弃修改' }).click();
  await expect(addView).toHaveCount(0);
  await expect(guide).toBeVisible();
  await expect(addButton).toBeFocused();

  // 2) Scrolling down .guide-dialog-body and opening edit resets scrollTop to 0;
  //    focusing the host <dialog> itself and pressing Escape exits only the sub-view.
  const guideBody = guide.locator('.guide-dialog-body');
  const lastEdit = guide.locator('li', { hasText: 'Remote 8' }).getByRole('button', { name: /编辑/ }).first();
  await lastEdit.scrollIntoViewIfNeeded();
  expect(await guideBody.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await lastEdit.click();
  const editView = guide.getByRole('region', { name: '编辑主机' });
  await expect(editView).toBeVisible();
  expect(await guideBody.evaluate(el => el.scrollTop)).toBe(0);
  await expect(editView.getByLabel('主机地址')).toBeInViewport();
  await guide.evaluate(el => (el as HTMLElement).focus());
  await page.keyboard.press('Escape');
  await expect(editView).toHaveCount(0);
  await expect(guide).toBeVisible();

  // 3) In-flight save disables form controls (focus can drop to body): Escape must not close sub-view or GuideDialog.
  await addButton.scrollIntoViewIfNeeded();
  await addButton.click();
  await expect(addView).toBeVisible();
  await addView.getByLabel('主机地址').fill('saving.invalid');
  await addView.getByLabel('用户名').fill('ops');
  await addView.getByLabel('密码', { exact: true }).fill('fixture-secret');
  await page.evaluate(() => { (window as any).__guideHostState.holdSave = true; });
  await addView.getByRole('button', { name: '保存', exact: true }).click();
  await expect(addView.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(addView).toBeVisible();
  await expect(guide).toBeVisible();
  await page.evaluate(() => { (window as any).__guideHostState.holdSave = false; (window as any).__guideHostState.releaseSave(); });
  await expect(addView).toHaveCount(0);
  await expect(guide).toBeVisible();
  await expect(guide).toContainText('saving.invalid');

  // 4) SSH import sub-view exits on first Escape; second Escape closes the outer GuideDialog.
  await guide.getByRole('button', { name: '从 SSH 配置导入' }).click();
  const sshView = guide.getByRole('region', { name: '从 SSH 配置文件导入主机' });
  await expect(sshView).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sshView).toHaveCount(0);
  await expect(guide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(guide).toHaveCount(0);
});
