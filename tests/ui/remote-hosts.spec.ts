import { type Locator, type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { expectToastClear } from './toastCover';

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
async function folderDraft(dialog: Locator, name: string) {
  const input = dialog.getByLabel('新文件夹名称', { exact: true });
  if (!await input.isVisible()) await dialog.getByRole('button', { name: '新建文件夹', exact: true }).click();
  await input.fill(name);
  return dialog.getByRole('button', { name: '在远端新建目录', exact: true });
}
async function createFolder(dialog: Locator, name: string) {
  await (await folderDraft(dialog, name)).click();
}
async function closePicker(page: Page) {
  await page.getByRole('dialog', { name: '选择远程文件夹' }).getByRole('button', { name: '取消', exact: true }).click();
}
async function switchHost(page: Page, name: RegExp) {
  await page.locator('.sidebar-host').getByRole('button', { name: /运行位置/ }).click();
  await page.getByRole('option', { name }).click();
}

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

test('the picker context menus open, choose, copy and favorite folders, and history walks back and forward', freshPage('grantPermissions clipboard'), async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  const row = folders(dialog).getByRole('option', { name: 'child' });
  await expect(row).toBeVisible();
  // Right-click on a folder selects it and offers its actions; Escape closes the menu, not the dialog.
  await row.click({ button: 'right' });
  const menu = dialog.getByRole('menu', { name: 'child 的操作' });
  await expect(menu).toBeVisible();
  await expect(row).toHaveAttribute('aria-selected', 'true');
  await expect(menu.getByRole('menuitem', { name: /打开/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  // Copy path writes the clipboard and reports it inside the dialog.
  await row.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: /复制路径/ }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '已复制路径 /fixture/key/child' })).toBeVisible();
  await expectToastClear(page, 'dialog [class*="flash"][role="status"]');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('/fixture/key/child');
  // Favorite: the folder appears under 收藏 and stays after reopening.
  await row.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '收藏到侧栏' }).click();
  const pins = dialog.getByRole('group', { name: '收藏' });
  await expect(pins.getByRole('button', { name: /child/ })).toBeVisible();
  // Open from the menu, then back / forward walk the history; going up selects the folder you came from.
  await row.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: /打开/ }).click();
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key/child');
  await dialog.getByRole('button', { name: '后退' }).click();
  // The folder you came from is marked, not selected: the footer still means the folder you went to.
  await expect(row).toHaveAttribute('data-came-from', 'true');
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key');
  await folders(dialog).focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(dialog.getByRole('navigation', { name: '当前位置' }).getByRole('button', { name: 'child' })).toHaveAttribute('aria-current', 'location');
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(dialog.getByRole('navigation', { name: '当前位置' }).getByRole('button', { name: 'key' })).toHaveAttribute('aria-current', 'location');
  // Blank space has the folder's own menu: show hidden is a checkbox item.
  await folders(dialog).click({ button: 'right', position: { x: 20, y: 200 } });
  const blank = dialog.getByRole('menu', { name: '当前文件夹的操作' });
  await expect(blank.getByRole('menuitemcheckbox', { name: '显示隐藏文件夹' })).toBeVisible();
  await blank.getByRole('menuitem', { name: /新建文件夹/ }).click();
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: '取消新建文件夹' }).click();
  // Keyboard: Shift+F10 opens the row menu; Ctrl+Enter chooses the selected folder.
  await folders(dialog).focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+F10');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(folders(dialog)).toBeFocused();
  // Choose from the menu without opening the folder.
  await row.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: /选择此文件夹/ }).click();
  await expect(dialog).toHaveCount(0);
  const session = page.locator('[data-workbench-launcher]');
  await expect(session.getByRole('button', { name: '工作目录 / 项目' })).toHaveAttribute('title', 'child · /fixture/key/child');
  const reopened = await directory(page);
  await expect(reopened.getByRole('group', { name: '收藏' }).getByRole('button', { name: /child/ })).toBeVisible();
  await reopened.getByRole('group', { name: '收藏' }).getByRole('button', { name: /child/ }).click({ button: 'right' });
  await reopened.getByRole('menu').getByRole('menuitem', { name: '取消收藏' }).click();
  await expect(reopened.getByRole('group', { name: '收藏' })).toHaveCount(0);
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

test('a cancelled consumer late intent response keeps another unknown directory reachable on reopen', async ({ page }) => {
  const durable = new Map<string, any>();
  const writes: string[] = [];
  let releaseA!: () => void;
  await page.exposeFunction('__directoryBackend', async (command: string, args: any) => {
    if (command === 'list_remote_directory_receipts') return [...durable.values()].map(item => structuredClone(item));
    if (command === 'save_remote_directory_receipt') {
      durable.set(args.receipt.id, structuredClone(args.receipt));
      if (args.receipt.path === '/fixture/key/A' && args.receipt.outcome === 'pending') await new Promise<void>(resolve => { releaseA = resolve; });
      return;
    }
    writes.push(args.path);
    throw { code: 'remote_unknown', message: 'B may already exist', remote: { outcome: 'unknown' } };
  });
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await createFolder(dialog, 'A');
  await expect.poll(() => durable.size).toBe(1);
  await closePicker(page);
  dialog = await directory(page);
  await createFolder(dialog, 'B');
  let receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('B may already exist');
  releaseA();
  await expect(receipt.locator('article[data-outcome]')).toHaveCount(2);
  await expect(receipt.locator('article[data-outcome]').filter({ hasText: '/fixture/key/A' })).toContainText('创建失败');
  await closePicker(page);
  dialog = await directory(page);
  receipt = dialog.getByRole('region', { name: '目录创建结果' });
  const b = receipt.locator('article[data-outcome]').filter({ hasText: '/fixture/key/B' });
  await expect(b).toContainText('结果不确定');
  await expect(await folderDraft(dialog, 'B')).toBeDisabled();
  await expect(dialog.getByText('这个路径有待核查的创建结果')).toBeVisible();
  await b.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(b).toContainText('原路径当前是目录');
  expect(writes).toEqual(['/fixture/key/B']);
  expect([...durable.values()].find(item => item.path === '/fixture/key/B').outcome).toBe('unknown');
});

for (const outcome of ['unknown', 'pending', 'checking']) test(`directory ${outcome} receipt survives a full document restart without replay`, async ({ page }) => {
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  const name = `restart-${outcome}`;
  const path = `/fixture/key/${name}`;
  await fixture(page, { createOutcome: 'unknown', ...(outcome === 'pending' ? { hold: 'create_remote_directory' } : {}) });
  await createFolder(dialog, name);
  await expect.poll(() => page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(1);
  let receipt = dialog.getByRole('region', { name: '目录创建结果' });
  if (outcome !== 'pending') await expect(receipt).toContainText('结果不确定');
  if (outcome === 'checking') {
    await fixture(page, { hold: 'list_remote_directories' });
    await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
    await expect(receipt.getByRole('button', { name: '核查原路径', exact: true })).toBeDisabled();
  }
  await page.reload();
  dialog = await directory(page);
  receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('结果不确定');
  await expect(receipt).toContainText('fixture@key.invalid:22');
  await expect(receipt).toContainText(path);
  await expect(receipt.getByRole('button', { name: '核查原路径', exact: true })).toBeEnabled();
  await expect(await folderDraft(dialog, name)).toBeDisabled();
  await fixture(page, { failure: 'list_remote_directories' });
  await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(receipt).toContainText('Permission denied fixture');
  await expect(receipt.getByRole('button', { name: '核查原路径', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: '在远端新建目录', exact: true })).toBeDisabled();
  await fixture(page, { failure: '' });
  await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(receipt).toContainText('原路径当前是目录');
  expect(await page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(1);
});

test('a still running native mkdir remains pending across WebView reload and is never replayed', async ({ page }) => {
  let stored: any;
  let active = false;
  let writes = 0;
  let finish!: () => void;
  await page.exposeFunction('__directoryBackend', async (command: string, args: any) => {
    if (command === 'list_remote_directory_receipts') return stored ? [{ ...stored, active, outcome: active ? 'pending' : stored.outcome }] : [];
    if (command === 'save_remote_directory_receipt') { stored = structuredClone(args.receipt); return; }
    active = true; writes++;
    await new Promise<void>(resolve => { finish = resolve; });
    stored = { ...stored, outcome: 'created', inspection: undefined }; active = false;
  });
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await createFolder(dialog, 'active-reload');
  await expect.poll(() => active).toBe(true);
  await page.reload();
  dialog = await directory(page);
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('正在创建原路径');
  await expect(receipt.getByRole('button', { name: '核查原路径', exact: true })).toBeDisabled();
  await expect(await folderDraft(dialog, 'active-reload')).toBeDisabled();
  finish();
  await expect(receipt).toContainText('远端目录已创建');
  expect(writes).toBe(1);
});

test('receipt storage failures block dispatch and can recover without losing the draft', async ({ page }) => {
  await install(page); await page.goto('/');
  await fixture(page, { failure: 'list_remote_directory_receipts' });
  const dialog = await directory(page);
  await expect(dialog.getByRole('status').filter({ hasText: 'Permission denied fixture' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '新建文件夹', exact: true })).toBeDisabled();
  await fixture(page, { failure: '' });
  await dialog.getByRole('button', { name: '刷新目录', exact: true }).click();
  const create = await folderDraft(dialog, 'storage-recovery');
  await fixture(page, { failure: 'save_remote_directory_receipt' });
  await create.click();
  await expect(dialog.getByRole('status').filter({ hasText: 'Permission denied fixture' })).toBeVisible();
  expect(await page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(0);
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toHaveValue('storage-recovery');
  await fixture(page, { failure: '' });
  await create.click();
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('远端目录已创建');
  await expect(folders(dialog).getByRole('option', { name: 'storage-recovery' })).toHaveAttribute('aria-selected', 'true');
  expect(await page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(1);
});

test('an outcome persistence failure after dispatch retains an inspectable fault across restart', async ({ page }) => {
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await fixture(page, { hold: 'create_remote_directory', createOutcome: 'unknown' });
  await createFolder(dialog, 'outcome-storage-failed');
  await expect.poll(() => page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(1);
  await fixture(page, { hold: '', failure: 'save_remote_directory_receipt', release: true });
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('结果不确定');
  await page.reload();
  dialog = await directory(page);
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('结果不确定');
  await expect(receipt.getByRole('button', { name: '核查原路径', exact: true })).toBeEnabled();
  await expect(await folderDraft(dialog, 'outcome-storage-failed')).toBeDisabled();
  expect(await page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(1);
});

test('restarted unknown receipt refuses a revised host before any inspection read', async ({ page }) => {
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await fixture(page, { createOutcome: 'unknown' });
  await createFolder(dialog, 'revised-restart');
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('结果不确定');
  await page.evaluate(() => (window as any).__remoteFixture.replaceHost());
  await page.reload();
  dialog = await directory(page);
  await expect(folders(dialog)).toContainText('child');
  const before = await page.evaluate(() => (window as any).__remoteFixture.reads.length);
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(receipt).toContainText('原主机连接信息已变化或已移除');
  await expect(receipt).toContainText('fixture@key.invalid:22');
  expect(await page.evaluate(() => (window as any).__remoteFixture.reads.length)).toBe(before);
  expect(await page.evaluate(() => Number(localStorage.getItem('fixture:mkdir-count')))).toBe(1);
});

test('password hosts browse, refresh and create without dropping a typed folder name', async ({ page }) => {
  await install(page); await page.goto('/');
  await switchHost(page, /password fixture/);
  const dialog = await directory(page);
  await expect(dialog).toContainText('fixture@password.invalid');
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await folderDraft(dialog, 'new');
  await dialog.getByRole('button', { name: '刷新目录', exact: true }).click();
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toHaveValue('new');
  await dialog.getByRole('button', { name: '在远端新建目录', exact: true }).click();
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('/fixture/password/new');
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('远端目录已创建');
  await expect(folders(dialog).getByRole('option', { name: 'new' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.locator('footer code')).toHaveText('/fixture/password/new');
});

test('late read and create results cannot replace the folder being browsed, and cancel frees a read', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { hold: 'list_remote_directories' });
  await dialog.getByRole('button', { name: '刷新目录', exact: true }).click();
  await folders(dialog).getByRole('option', { name: 'child' }).dblclick();
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key/child');
  await dialog.getByRole('button', { name: '取消当前操作' }).click();
  await expect(dialog.getByRole('button', { name: '刷新目录', exact: true })).toBeEnabled();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __remoteFixture: { cancelled: number } }).__remoteFixture.cancelled)).toBeGreaterThan(0);
  await fixture(page, { hold: '', release: true });
  await dialog.getByRole('button', { name: '刷新目录', exact: true }).click();
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { hold: 'create_remote_directory' });
  await createFolder(dialog, 'late');
  await dialog.getByRole('button', { name: '上一级' }).click();
  await fixture(page, { hold: '', release: true });
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('/fixture/key/child/late');
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('远端目录已创建');
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key');
});

test('directory permission and create failures keep the folder name and the last good listing', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { failure: 'list_remote_directories' });
  await dialog.getByRole('button', { name: '刷新目录', exact: true }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'Permission denied fixture' })).toBeVisible();
  await expect(dialog).toContainText('上次');
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { failure: 'create_remote_directory' });
  await createFolder(dialog, 'refused');
  await expect(dialog.getByRole('region', { name: '目录创建结果' }).locator('article').filter({ hasText: '/fixture/key/refused' })).toContainText('Permission denied fixture');
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toHaveValue('refused');
});

test('warm directory reopening does not reissue a fresh read', async ({ page }) => {
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  const count = () => page.evaluate(() => (window as unknown as { __remoteFixture: { reads: string[] } }).__remoteFixture.reads.filter(key => key === 'host-0:/fixture/key').length);
  const before = await count();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  expect(await count()).toBe(before);
});

for (const response of ['empty', 'invalid', 'truncated', 'missing']) test(`directory ${response} response remains distinct and a typed path stays usable`, async ({ page }) => {
  await install(page); await page.goto('/');
  await fixture(page, { response });
  const dialog = await directory(page);
  if (response === 'invalid') {
    await expect(dialog.getByRole('status').filter({ hasText: '目录响应无效' })).toBeVisible();
    await expect(dialog).not.toContainText('上次成功读取');
  }
  if (response === 'empty') await expect(folders(dialog)).toContainText('没有可显示的子目录');
  if (response === 'truncated') await expect(dialog).toContainText('仅显示前 200 个目录');
  if (response === 'missing') {
    await expect(dialog.getByRole('status').filter({ hasText: '/fixture/key 不存在或已被移除' })).toBeVisible();
    // A folder that does not exist cannot be chosen until another one is opened.
    await expect(dialog.getByRole('button', { name: '选择此文件夹' })).toBeDisabled();
    await fixture(page, { response: '' });
  }
  await dialog.getByRole('button', { name: '输入路径' }).click();
  await dialog.getByRole('textbox', { name: '远程路径' }).fill('/manual/unverified');
  await dialog.getByRole('textbox', { name: '远程路径' }).press('Enter');
  await expect(dialog.locator('footer code')).toHaveText('/manual/unverified');
  await expect(dialog.getByRole('button', { name: '选择此文件夹' })).toBeEnabled();
});

test('replacing the same host identity clears folders and keeps a new-folder draft', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await folderDraft(dialog, 'typed-draft');
  await fixture(page, { hold: 'list_remote_directories' });
  await page.evaluate(() => (window as unknown as { __remoteFixture: { replaceHost: () => void } }).__remoteFixture.replaceHost());
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toHaveCount(0);
  await fixture(page, { hold: '', release: true });
  await expect(folders(dialog).getByRole('option', { name: 'replacement-child' })).toBeVisible();
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toHaveValue('typed-draft');
});

test('a late create success keeps a folder name typed after submitting', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { hold: 'create_remote_directory' });
  await createFolder(dialog, 'created');
  await dialog.getByLabel('新文件夹名称', { exact: true }).fill('subsequent');
  await fixture(page, { hold: '', release: true });
  await expect(dialog.getByRole('button', { name: '刷新目录', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('/fixture/key/created');
  await expect(dialog.getByRole('region', { name: '目录创建结果' })).toContainText('远端目录已创建');
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toHaveValue('subsequent');
  await expect(dialog.locator('footer code')).toHaveText('/fixture/key');
});

test('cancelling an unknown creation keeps its receipt and blocks the same name', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { hold: 'create_remote_directory', createOutcome: 'unknown' });
  await createFolder(dialog, 'create-receipt-lost');
  await dialog.getByRole('button', { name: '取消当前操作', exact: true }).click();
  await fixture(page, { hold: '', release: true });
  const receipt = dialog.getByRole('region', { name: '目录创建结果', exact: true });
  await expect(receipt).toContainText('结果不确定');
  await expect(receipt).toContainText('key fixture');
  await expect(receipt).toContainText('/fixture/key/create-receipt-lost');
  await expect(receipt.getByRole('button', { name: '核查原路径', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: '在远端新建目录', exact: true })).toBeDisabled();
  await expect(dialog.getByLabel('新文件夹名称', { exact: true })).toHaveValue('create-receipt-lost');
});

test('unknown creation inspection reads only the original host and path while another host stays usable', async ({ page }) => {
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { hold: 'create_remote_directory', createOutcome: 'unknown' });
  await createFolder(dialog, 'uncertain');
  await closePicker(page);
  await switchHost(page, /password fixture/);
  dialog = await directory(page);
  await fixture(page, { hold: '', release: true });
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('结果不确定');
  await expect(receipt).toContainText('fixture@key.invalid:22');
  await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(receipt).toContainText('原路径当前是目录；仅确认当前状态，不能证明由本次创建。');
  await expect(receipt).toContainText('结果不确定');
  const state = await page.evaluate(() => {
    const state = (window as unknown as { __remoteFixture: { readOperations: unknown[]; writes: string[] } }).__remoteFixture;
    return { last: state.readOperations.at(-1), writes: state.writes };
  });
  expect(state.last).toMatchObject({ targetId: 'host-0', parent: '/fixture/key/uncertain', operation: { targetRevision: 1, refresh: true, kind: 'read' } });
  expect(state.writes).toEqual(['/fixture/key/uncertain']);
  // The same folder name on another host is a different path.
  await expect(await folderDraft(dialog, 'uncertain')).toBeEnabled();
});

for (const inspection of ['missing', 'permission']) test(`unknown receipt ${inspection} inspection preserves the outcome and gates explicit retry`, async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { createOutcome: 'unknown' });
  await createFolder(dialog, 'uncertain');
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('结果不确定');
  await fixture(page, inspection === 'missing' ? { response: 'missing' } : { failure: 'list_remote_directories' });
  await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(receipt).toContainText(inspection === 'missing' ? '原路径当前不存在' : 'Permission denied fixture');
  await expect(receipt).toContainText('结果不确定');
  const create = dialog.getByRole('button', { name: '在远端新建目录', exact: true });
  if (inspection === 'missing') await expect(create).toBeEnabled();
  else await expect(create).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { __remoteFixture: { writes: string[] } }).__remoteFixture.writes.length)).toBe(1);
});

test('a dispatched creation receipt survives closing and reopening its consumer', async ({ page }) => {
  await install(page); await page.goto('/');
  let dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { hold: 'create_remote_directory', createOutcome: 'unknown' });
  await createFolder(dialog, 'closed-unknown');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await fixture(page, { hold: '', release: true });
  dialog = await directory(page);
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('/fixture/key/closed-unknown');
  await expect(receipt).toContainText('结果不确定');
  await expect(await folderDraft(dialog, 'closed-unknown')).toBeDisabled();
});

test('inspection refuses a replaced host identity while preserving the original receipt', async ({ page }) => {
  await install(page); await page.goto('/');
  const dialog = await directory(page);
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await fixture(page, { createOutcome: 'unknown' });
  await createFolder(dialog, 'old-identity');
  const receipt = dialog.getByRole('region', { name: '目录创建结果' });
  await expect(receipt).toContainText('结果不确定');
  await page.evaluate(() => (window as unknown as { __remoteFixture: { replaceHost: () => void } }).__remoteFixture.replaceHost());
  await expect(folders(dialog).getByRole('option', { name: 'replacement-child' })).toBeVisible();
  const reads = () => page.evaluate(() => (window as unknown as { __remoteFixture: { reads: string[] } }).__remoteFixture.reads.length);
  const before = await reads();
  await receipt.getByRole('button', { name: '核查原路径', exact: true }).click();
  await expect(receipt).toContainText('原主机连接信息已变化或已移除');
  await expect(receipt).toContainText('fixture@key.invalid:22');
  expect(await reads()).toBe(before);
});

async function hosts(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '远程主机', exact: true }).click();
  return page.getByRole('region', { name: '远程主机', exact: true });
}

test('a host list read failure is not an empty inventory and can retry in place', async ({ page }) => {
  await install(page); await page.goto('/');
  await page.evaluate(() => { (window as any).__remoteFixture.hostListFailure = true; });
  const panel = await hosts(page);
  await expect(panel.getByRole('alert')).toContainText('无法读取远程主机列表');
  await expect(panel.getByText('还没有远程主机', { exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '添加主机', exact: true })).toHaveCount(0);
  await page.evaluate(() => { (window as any).__remoteFixture.hostListFailure = false; });
  await panel.getByRole('alert').getByRole('button', { name: '重试', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel.getByText('共 2 台主机')).toBeVisible();
  await expect(panel.getByRole('button', { name: '编辑 key fixture', exact: true })).toBeVisible();
});

test('a name-only host save keeps its connection revision and remains renamed after re-entering settings', async ({ page }) => {
  await install(page); await page.goto('/');
  const panel = await hosts(page);
  // Each host names its connection state and the list states how many it holds.
  await expect(panel.getByText('共 2 台主机')).toBeVisible();
  await expect(panel.getByText('未测试').first()).toBeVisible();
  // Hosts category (RemoteHosts + AcpEndpoints) keeps at most one primary action button and omits redundant stage header hint.
  const settingsDialog = page.getByRole('dialog', { name: '设置' });
  await expect(settingsDialog.locator('[data-variant="primary"]:visible')).toHaveCount(1);
  await expect(settingsDialog.locator('[class*="stageHead"] p')).toHaveCount(0);
  await panel.getByRole('button', { name: '编辑 key fixture', exact: true }).click();
  const form = page.getByRole('form', { name: '编辑主机', exact: true });
  await form.getByLabel('显示名称', { exact: true }).fill('renamed fixture');
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(panel.getByRole('button', { name: '编辑 renamed fixture', exact: true })).toBeVisible();
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：renamed fixture' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__remoteFixture.savedRevision)).toBe(1);
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await expect(panel.getByRole('button', { name: '编辑 renamed fixture', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '编辑 renamed fixture', exact: true }).click();
  await expect(form.getByLabel('显示名称', { exact: true })).toHaveValue('renamed fixture');
  await expect(form.getByLabel(/^主机地址/)).toHaveValue('key.invalid');
});

test('host testing belongs to a cancellable draft revision and failures preserve input', async ({ page }) => {
  await install(page); await page.goto('/');
  const panel = await hosts(page);
  await panel.getByRole('button', { name: '编辑 key fixture', exact: true }).click();
  const form = page.getByRole('form', { name: '编辑主机', exact: true });
  await fixture(page, { hold: 'test_remote_target' });
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await form.getByLabel(/^主机地址/).fill('new.invalid');
  await expect(form.getByRole('button', { name: '测试连接', exact: true })).toBeEnabled();
  await fixture(page, { hold: '', release: true });
  await expect(form.getByRole('status')).toHaveCount(0);
  await fixture(page, { failure: 'test_remote_target' });
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(form.getByRole('status')).toContainText('Permission denied fixture');
  await expect(form.getByLabel(/^主机地址/)).toHaveValue('new.invalid');
  await fixture(page, { failure: '', hold: 'test_remote_target' });
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await form.getByRole('button', { name: '取消测试', exact: true }).click();
  await expect(form.getByRole('status')).toHaveCount(0);
  await fixture(page, { hold: '', release: true });
  await expect(form.getByRole('status')).toHaveCount(0);
});

test('invalid host fields and save failure keep the entire host draft', async ({ page }) => {
  await install(page); await page.goto('/');
  const panel = await hosts(page);
  await panel.getByRole('button', { name: '添加主机', exact: true }).click();
  const form = page.getByRole('form', { name: '添加远程主机', exact: true });
  await form.getByLabel(/^主机地址/).fill('bad/path');
  await form.getByLabel(/^端口/).fill('0');
  await form.getByLabel(/^用户名/).fill('bad user');
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form.getByLabel(/^主机地址/)).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByLabel(/^端口/)).toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByLabel(/^用户名/)).toHaveAttribute('aria-invalid', 'true');
  await form.getByLabel(/^主机地址/).fill('valid.invalid');
  await form.getByLabel(/^端口/).fill('2222');
  await form.getByLabel(/^用户名/).fill('fixture');
  await form.locator('input[type=password]').fill('synthetic-only');
  await fixture(page, { failure: 'save_remote_target' });
  await form.getByRole('button', { name: '保存', exact: true }).click();
  await expect(form.getByRole('status')).toContainText('Permission denied fixture');
  await expect(form.locator('input[type=password]')).toHaveValue('synthetic-only');
  await expect(form.getByLabel(/^端口/)).toHaveValue('2222');
});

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

test('RemoteFolderPicker surfaces compact agent_download_failed recovery and recovers after local import', async ({ page }) => {
  await install(page); await page.goto('/');
  await page.evaluate(() => {
    const state = (window as any).__remoteFixture;
    state.dirFailure = {
      code: 'remote_agent_download_failed',
      message: '无法从 GitHub Release 下载远端 Agent',
      action: '请重试下载或手动导入本地 Agent。',
      remote: {
        code: 'remote_agent_download_failed',
        stage: 'agent_download_failed',
        reason: 'agent_download_failed',
        message: '无法从 GitHub Release 下载远端 Agent',
        action: '请重试下载或手动导入本地 Agent。',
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
  const dialog = await directory(page);
  const recovery = dialog.locator('[data-agent-recovery="agent_download_failed"]');
  await expect(recovery).toBeVisible();
  await expect(recovery).toHaveAttribute('data-compact', 'true');
  await expect(recovery.getByRole('button', { name: '重试下载', exact: true })).toBeVisible();
  await expect(recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true })).toBeVisible();
  await recovery.getByRole('button', { name: '手动导入本地 Agent', exact: true }).click();
  await expect(folders(dialog).getByRole('option', { name: 'child' })).toBeVisible();
  await expect(recovery).toHaveCount(0);
});
