import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openHome } from './loadApp';
import { answerCommand, heldCommands, holdCommands, holdCommandsOnLoad, launchRequests, releaseCommands } from './heldCommands';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';

type InstallOptions = { nameFailure?: boolean; savedHost?: string; hostRead?: 'reject' | 'pending'; extraProjects?: number };
async function install(page: Page, options: InstallOptions = {}) {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript(({ nameFailure, savedHost, hostRead, extraProjects }) => {
    if (savedHost) localStorage.setItem('cliora:remote-target', savedHost);
    const app = window as any;
    const invoke = app.__TAURI_INTERNALS__.invoke;
    const projects = ['api-one', 'api-two', 'website', 'desktop', 'docs', ...Array.from({ length: extraProjects }, (_, index) => `api-extra-${index}`)].map((name, index) => ({
      id: `p${index}`, name, path: `C:/projects/${name}`, available: true, preferredTool: 'codex', lastOpened: 1790758800,
      modelOverrides: {}, selectedProfiles: { codex: 'existing' }, appliedProfiles: { codex: 'existing' },
    }));
    const hosts = ['a', 'b'].map(id => ({ id: `remote-${id}`, name: `开发主机 ${id}`, host: `host-${id}.example.test`, user: 'dev', port: 22, enabled: true, authMethod: 'key', createdAt: 1, updatedAt: 1 }));
    // Native events reach the app through transformCallback; tests emit them with `emit`.
    const callbacks = new Map<number, (event: unknown) => void>();
    const handlers = new Map<string, number[]>();
    let callbackId = 0;
    app.__TAURI_INTERNALS__.transformCallback = (callback: (event: unknown) => void) => { callbacks.set(++callbackId, callback); return callbackId; };
    app.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    const state = app.navigationFixture = { emit: (event: string, payload: unknown) => (handlers.get(event) ?? []).forEach(id => callbacks.get(id)?.({ event, id: 1, payload })), projects, hosts, nameReads: 0, hostReads: 0, hostChanges: [] as string[], intents: [] as unknown[], projectDelay: false, projectFailure: false, releaseProjects: null as (() => void) | null, nameHold: false as false | 'stale' | 'current', heldNames: [] as Array<() => void> };
    window.addEventListener('cliora:remote-target-changed', (event: any) => state.hostChanges.push(event.detail));
    window.addEventListener('cliora:open-remote-session', (event: any) => state.intents.push(event.detail));
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'plugin:event|listen') { handlers.set(args.event, [...(handlers.get(args.event) ?? []), args.handler]); return args.handler; }
      if (command === 'get_bootstrap') {
        const result = await invoke(command, args);
        result.preferences.remote_ssh_enabled = true;
        return result;
      }
      if (command === 'list_cli_adapters') {
        const result = await invoke(command, args);
        for (const tool of result.registered) Object.assign(tool, { name: 'Codex', launch: { state: 'available', reason: '' }, nativeConfig: { state: 'available', reason: '' } });
        return result;
      }
      if (command === 'list_projects') {
        if (state.projectDelay) await new Promise<void>(resolve => { state.releaseProjects = resolve; });
        if (state.projectFailure) throw { message: '项目列表读取失败' };
        return structuredClone(state.projects);
      }
      if (command === 'remove_project') { state.projects = state.projects.filter((project: any) => project.id !== args.projectId); return null; }
      if (command === 'list_remote_targets') {
        state.hostReads++;
        if (hostRead === 'reject') throw { message: '远程主机列表读取失败' };
        if (hostRead === 'pending') return new Promise(() => {});
        return structuredClone(state.hosts);
      }
      if (command === 'list_remote_projects') return state.hosts.flatMap((host: any) => [0, 1].map(index => ({ id: `${host.id}-${index}`, targetId: host.id, name: `远程项目 ${index}`, path: `/srv/project-${index}`, preferredTool: 'codex', updatedAt: 1 })));
      if (command === 'get_registered_tool_workspace' && args.summary) {
        state.nameReads++;
        if (nameFailure) throw { message: '配置名称读取失败' };
        if (state.nameHold) {
          // A held read answers late; a stale one carries names from a context the user left.
          const stale = state.nameHold === 'stale';
          await new Promise<void>(resolve => state.heldNames.push(resolve));
          const result = await invoke(command, args);
          if (stale) for (const profile of result?.profiles ?? []) profile.name = '过期名称';
          return result;
        }
      }
      return invoke(command, args);
    };
  }, { nameFailure: false, savedHost: '', hostRead: undefined, extraProjects: 0, ...options });
  await page.goto('/');
  await openHome(page);
  if (!options.savedHost) await expect(page.locator('[data-project-id]')).toHaveCount(Math.min(12, 5 + (options.extraProjects ?? 0)));
  else await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
}

const nav = (page: Page, name: string) => page.getByRole('navigation', { name: '页面' }).getByRole('button', { name, exact: true });
const search = (page: Page) => page.getByRole('textbox', { name: '搜索项目', exact: true });
async function changeHost(page: Page, name: string) {
  await page.locator('.sidebar-host .host-switcher-trigger').click();
  await page.getByRole('menuitemradio').filter({ hasText: name }).click();
}

test('switching workbench hosts defers hidden host pages until opened', async ({ page }) => {
  await install(page);
  for (const name of ['工具', '资料库']) await nav(page, name).click();
  await expect(page.locator('[data-host-target="local"]')).toHaveCount(2);
  await nav(page, '工作台').click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await expect(stage).toBeVisible();
  await expect(page.locator('.sidebar-host').getByRole('button', { name: '运行位置：本机' })).toBeVisible();
  for (const host of ['a', 'b']) {
    await changeHost(page, `开发主机 ${host}`);
    await expect(page.locator('.sidebar-host').getByRole('button', { name: `运行位置：开发主机 ${host}` })).toBeVisible();
    await expect(page.locator('[data-host-target]')).toHaveCount(0);
  }
  await nav(page, '资料库').click();
  await expect(page.locator('[data-host-target="remote-b"]')).toHaveCount(1);
  await nav(page, '工作台').click();
  await expect(page.locator('[data-host-target="remote-b"]')).toHaveCount(1);
});

test('home restores its query and scroll after delayed reads and same-page navigation', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 560 });
  await install(page, { extraProjects: 40 });
  await search(page).fill('api');
  await page.getByRole('button', { name: /^显示更多/ }).click();
  await expect(page.locator('[data-project-id]')).toHaveCount(42);
  await page.locator('main').evaluate(el => { el.scrollTop = 900; });
  const previous = await page.locator('main').evaluate(el => el.scrollTop);
  expect(previous).toBe(900);
  await nav(page, '资料库').click();
  await page.evaluate(() => { (window as any).navigationFixture.projectDelay = true; });
  await nav(page, '首页').click();
  await expect(search(page)).toHaveValue('api');
  await expect.poll(() => page.evaluate(() => !!(window as any).navigationFixture.releaseProjects)).toBe(true);
  await page.evaluate(() => { const fixture = (window as any).navigationFixture; fixture.projectDelay = false; fixture.releaseProjects(); });
  await expect(page.locator('[data-project-id]')).toHaveCount(42);
  await expect.poll(() => page.locator('main').evaluate(el => el.scrollTop)).toBe(previous);
  await nav(page, '首页').click();
  await expect.poll(() => page.locator('main').evaluate(el => el.scrollTop)).toBe(previous);
});

test('English navigation labels read whole at every density, the local host included', async ({ page }) => {
  await install(page);
  await nav(page, '设置').click();
  await page.getByRole('radiogroup', { name: '界面语言' }).getByRole('radio', { name: 'English' }).click();
  await page.keyboard.press('Escape');
  const entries = page.getByRole('navigation', { name: 'Pages' }).getByRole('button');
  await expect(entries.filter({ hasText: 'Settings' })).toBeVisible();
  await expect(page.locator('.sidebar-host .host-switcher-trigger')).toHaveAccessibleName(/This device/);
  for (const density of ['compact', 'standard', 'relaxed']) {
    await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
    const labels = await entries.evaluateAll((buttons) => buttons.map((button) => {
      const label = button.querySelector<HTMLElement>('.nav-text, .host-switcher-copy strong')!;
      // scrollWidth rounds, and a label is cut by a fraction of a pixel. The selected page is bold.
      const text = document.createRange();
      text.selectNodeContents(label);
      label.style.fontWeight = '600';
      const width = text.getBoundingClientRect().width;
      label.style.fontWeight = '';
      return { text: label.textContent, width, cut: width > button.getBoundingClientRect().width };
    }));
    expect(labels.map((label) => label.text)).toEqual(expect.arrayContaining(['Workbench', 'Records', 'This device', 'Settings']));
    expect(labels.filter((label) => label.cut), density).toEqual([]);
  }
});

test('home keeps one name read, a search per host, a menu at its button and a search that can be cleared', async ({ page }) => {
  await install(page);
  await test.step('project configuration names use one tool summary and fallback preserves the project', async () => {
    await expect(page.locator('[data-project-id="p0"] [data-profile-name="resolved"]')).toHaveText('配置 工作配置');
    const reads = await page.evaluate(() => (window as any).navigationFixture.nameReads);
    expect(reads).toBeLessThanOrEqual(2); // ManagedTools can already have completed its own summary read.
    await search(page).fill('api');
    await expect(page.locator('[data-project-id]')).toHaveCount(2);
    expect(await page.evaluate(() => (window as any).navigationFixture.nameReads)).toBe(reads);
  });
  await test.step('home searches belong to the selected host and an unread host has no success indicator', async () => {
    await search(page).fill('api');
    await changeHost(page, '开发主机 a');
    await expect(page.locator('[data-project-id]')).toHaveCount(2);
    await expect(search(page)).toHaveCount(0);
    const pseudoContent = await page.locator('.sidebar-host .host-switcher-glyph').evaluate(el => getComputedStyle(el, '::after').content);
    expect(['none', 'normal']).toContain(pseudoContent);
    await changeHost(page, '本机');
    await expect(search(page)).toHaveValue('api');
    await expect(page.locator('[data-project-id]')).toHaveCount(2);
  });
  await test.step('an open row menu stays attached to its button when the density changes', async () => {
    await page.locator('[data-project-id="p0"]').getByRole('button', { name: 'api-one 的更多操作' }).click();
    const menu = page.getByRole('menu', { name: 'api-one 的更多操作' });
    const trigger = page.locator('[data-project-id="p0"]').getByRole('button', { name: 'api-one 的更多操作' });
    const offset = async () => {
      const [box, anchor] = [(await menu.boundingBox())!, (await trigger.locator('..').boundingBox())!];
      return { right: Math.round(box.x + box.width - anchor.x - anchor.width), gap: Math.round(box.y - anchor.y - anchor.height) };
    };
    await expect.poll(offset).toEqual({ right: 0, gap: 4 });
    for (const density of ['relaxed', 'compact', 'standard']) {
      // What another window's change delivers: no resize, no scroll.
      await page.evaluate((value) => {
        localStorage.setItem('cliora:interface-density', value);
        window.dispatchEvent(new StorageEvent('storage', { key: 'cliora:interface-density', newValue: value }));
      }, density);
      await expect(page.locator('html')).toHaveAttribute('data-density', density);
      await expect.poll(offset, density).toEqual({ right: 0, gap: 4 });
    }
  });
  await test.step('project search stays clearable after deleting across the visibility threshold and when nothing matches', async () => {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await search(page).fill('api');
    const first = page.locator('[data-project-id="p0"]');
    await first.getByRole('button', { name: 'api-one 的更多操作' }).click();
    await page.getByRole('menuitem', { name: '修改', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '移除项目', exact: true }).click();
    await page.getByRole('dialog', { name: '移除项目', exact: true }).getByRole('button', { name: '移除项目', exact: true }).click();
    await expect(page.locator('[data-project-id]')).toHaveCount(1);
    await expect(search(page)).toHaveValue('api');
    await search(page).fill('no-matching-project');
    await page.getByRole('button', { name: '清空搜索', exact: true }).last().click();
    await expect(page.locator('[data-project-id]')).toHaveCount(4);
  });
});

test('failed configuration-name lookup keeps a labeled ID and legal launch available', async ({ page }) => {
  await install(page, { nameFailure: true });
  const card = page.locator('[data-project-id="p0"]');
  await expect(card.locator('[data-profile-name]')).toHaveAttribute('title', /名称暂不可用/);
  await expect(card.locator('[data-profile-name]')).toHaveText('配置 ID existing');
  await expect(card.getByRole('button', { name: '启动', exact: true })).toBeEnabled();
});

async function dirtyConfiguration(page: Page) {
  await nav(page, '工具').click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('dialog').getByLabel('配置名称').fill('仍在编辑的配置');
}
async function requestRemoteSession(page: Page, targetId: string) {
  await page.evaluate(targetId => window.dispatchEvent(new CustomEvent('cliora:open-remote-session-request', { detail: { targetId } })), targetId);
}

test('a configuration draft survives a repeated navigation, a disabled host and a cancelled launch, and the first confirmed host wins', async ({ page }) => {
  await install(page);
  await dirtyConfiguration(page);
  await test.step('a repeated shell navigation to the current page does not discard a configuration draft', async () => {
    // Exercise the shell's action directly while the modal owns pointer input.
    await nav(page, '工具').dispatchEvent('click');
    await expect(page.getByRole('dialog', { name: '放弃未保存修改？' })).toHaveCount(0);
    await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('仍在编辑的配置');
  });
  await test.step('a disabled destination cannot consume a pending draft confirmation', async () => {
    await requestRemoteSession(page, 'remote-a');
    const confirmation = page.getByRole('dialog', { name: '放弃未保存修改？' });
    await expect(confirmation).toBeVisible();
    const reads = await page.evaluate(() => (window as any).navigationFixture.hostReads);
    await page.evaluate(() => {
      (window as any).navigationFixture.hosts[0].enabled = false;
      window.dispatchEvent(new Event('cliora:remote-targets-changed'));
    });
    await expect.poll(() => page.evaluate(() => (window as any).navigationFixture.hostReads)).toBeGreaterThan(reads);
    await confirmation.getByRole('button', { name: '放弃修改', exact: true }).click();
    await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('仍在编辑的配置');
    expect(await page.evaluate(() => (window as any).navigationFixture.hostChanges)).toEqual([]);
    await expect(nav(page, '工具')).toHaveAttribute('aria-current', 'page');
  });
  await test.step('remote launch confirms before changing host; cancellation preserves draft and duplicate requests do not replace the target', async () => {
    const reads = await page.evaluate(() => (window as any).navigationFixture.hostReads);
    await page.evaluate(() => {
      (window as any).navigationFixture.hosts[0].enabled = true;
      window.dispatchEvent(new Event('cliora:remote-targets-changed'));
    });
    await expect.poll(() => page.evaluate(() => (window as any).navigationFixture.hostReads)).toBeGreaterThan(reads);
    await requestRemoteSession(page, 'remote-a');
    const confirmation = page.getByRole('dialog', { name: '放弃未保存修改？' });
    await expect(confirmation).toBeVisible();
    expect(await page.evaluate(() => (window as any).navigationFixture.hostChanges)).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('cliora:remote-target'))).toBeNull();
    await confirmation.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('仍在编辑的配置');
    await requestRemoteSession(page, 'remote-a');
    await expect(confirmation).toBeVisible();
    await requestRemoteSession(page, 'remote-b');
    await confirmation.getByRole('button', { name: '放弃修改', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).navigationFixture.hostChanges)).toEqual(['remote-a']);
    expect(await page.evaluate(() => localStorage.getItem('cliora:remote-target'))).toBe('remote-a');
    await expect(nav(page, '工作台')).toHaveAttribute('aria-current', 'page');
  });
});

for (const hostRead of ['reject', 'pending'] as const) {
  test(`page navigation keeps working when the saved host list ${hostRead === 'reject' ? 'fails to load' : 'is still loading'}`, async ({ page }) => {
    await install(page, { savedHost: 'remote-a', hostRead });
    await expect.poll(() => page.evaluate(() => (window as any).navigationFixture.hostReads)).toBeGreaterThan(0);
    await nav(page, '资料库').click();
    await expect(nav(page, '资料库')).toHaveAttribute('aria-current', 'page');
    await nav(page, '工具').click();
    await expect(nav(page, '工具')).toHaveAttribute('aria-current', 'page');
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await page.keyboard.press('ControlOrMeta+2');
    await expect(nav(page, '首页')).toHaveAttribute('aria-current', 'page');
    // Page-only moves keep the saved host; nothing was broadcast or persisted.
    expect(await page.evaluate(() => (window as any).navigationFixture.hostChanges)).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('cliora:remote-target'))).toBe('remote-a');
  });
}

test('a command-palette project reveal overrides the saved home scroll', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 650 });
  await install(page, { extraProjects: 40 });
  const main = page.locator('main');
  await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const saved = await main.evaluate(el => el.scrollTop);
  expect(saved).toBeGreaterThan(0);
  await nav(page, '资料库').click();
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速前往' });
  await palette.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('api-one');
  await expect(palette.getByRole('option', { name: /api-one/ }).first()).toBeVisible();
  // Home remounts with its list still loading, so the saved position would be restored late.
  await page.evaluate(() => { (window as any).navigationFixture.projectDelay = true; });
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => !!(window as any).navigationFixture.releaseProjects)).toBe(true);
  await page.evaluate(() => { const fixture = (window as any).navigationFixture; fixture.projectDelay = false; fixture.releaseProjects(); });
  const target = page.locator('[data-project-id="p0"]');
  const inView = () => target.evaluate(element => {
    const box = document.querySelector('main')!.getBoundingClientRect();
    const item = element.getBoundingClientRect();
    return item.top >= box.top - 1 && item.bottom <= box.bottom + 1;
  });
  await expect.poll(inView).toBe(true);
  await expect(target).toBeFocused();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await inView()).toBe(true);
  expect(await main.evaluate(el => el.scrollTop)).toBeLessThan(saved);
});

test('a tray repair for a project hidden by the saved home search opens its editor', async ({ page }) => {
  await install(page);
  await search(page).fill('api');
  await expect(page.locator('[data-project-id]')).toHaveCount(2);
  await nav(page, '资料库').click();
  const repair = (projectId: string) => page.evaluate(projectId => (window as any).navigationFixture.emit('cliora:tray-repair', { page: 'home', toolId: 'codex', scope: 'project', projectId, projectPath: null, profileId: null }), projectId);
  await repair('p2');
  await expect(nav(page, '首页')).toHaveAttribute('aria-current', 'page');
  const editor = page.getByRole('dialog', { name: '修改website' });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('button', { name: 'website 的工具' })).toBeFocused();
  // The saved query that hid the target gives way to the explicit repair.
  await expect(search(page)).toHaveValue('');
  await expect(page.locator('[data-project-id="p2"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  // Same page: a query that still shows the target is kept; one that hides it is cleared.
  await search(page).fill('desk');
  await expect(editor).toHaveCount(0);
  await repair('p3');
  await expect(page.getByRole('dialog', { name: '修改desktop' })).toBeVisible();
  await expect(search(page)).toHaveValue('desk');
  await page.keyboard.press('Escape');
  await search(page).fill('api');
  await expect(page.locator('[data-project-id]')).toHaveCount(2);
  await repair('p4');
  await expect(page.getByRole('dialog', { name: '修改docs' })).toBeVisible();
  await expect(search(page)).toHaveValue('');
});

const trayRepair = (page: Page, projectId: string) => page.evaluate(projectId => (window as any).navigationFixture.emit('cliora:tray-repair', { page: 'home', toolId: 'codex', scope: 'project', projectId, projectPath: null, profileId: null }), projectId);

test('a tray repair for a local project while a remote host is selected switches home to local and opens its editor', async ({ page }) => {
  await install(page);
  await changeHost(page, '开发主机 a');
  await expect(page.locator('[data-project-id]').first()).toContainText('远程项目');
  await nav(page, '资料库').click();
  await trayRepair(page, 'p2');
  await expect(nav(page, '首页')).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => page.evaluate(() => (window as any).navigationFixture.hostChanges)).toEqual(['remote-a', 'local']);
  expect(await page.evaluate(() => localStorage.getItem('cliora:remote-target'))).toBe('local');
  const editor = page.getByRole('dialog', { name: '修改website' });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole('button', { name: 'website 的工具' })).toBeFocused();
});

test('cancelling the draft confirmation for a tray repair keeps the page and arms no editor for later', async ({ page }) => {
  // The remote tool workspace in this fixture cannot open a draft, so the dirty edit is local.
  await install(page);
  await dirtyConfiguration(page);
  await trayRepair(page, 'p2');
  const confirmation = page.getByRole('dialog', { name: '放弃未保存修改？' });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(page.getByRole('dialog').getByLabel('配置名称')).toHaveValue('仍在编辑的配置');
  await expect(nav(page, '工具')).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => (window as any).navigationFixture.hostChanges)).toEqual([]);
  // Leaving later (discarding the draft) must not replay the cancelled repair.
  await nav(page, '首页').dispatchEvent('click');
  await confirmation.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(nav(page, '首页')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('[data-project-id]')).toHaveCount(5);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByRole('dialog', { name: '修改website' })).toHaveCount(0);
});

test('a late configuration-name read from an earlier context does not overwrite current names', async ({ page }) => {
  await install(page);
  const name = page.locator('[data-project-id="p0"] [data-profile-name]');
  await expect(name).toHaveText('配置 工作配置');
  const release = () => page.evaluate(() => (window as any).navigationFixture.heldNames.splice(0).forEach((resolve: () => void) => resolve()));
  const held = () => page.evaluate(() => (window as any).navigationFixture.heldNames.length);
  await page.evaluate(() => { (window as any).navigationFixture.nameHold = 'stale'; });
  await changeHost(page, '开发主机 a');
  await changeHost(page, '本机');
  await expect.poll(held).toBeGreaterThan(0);
  // The local read answers only after the user moved to another host.
  await changeHost(page, '开发主机 a');
  await release();
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 200)));
  await page.evaluate(() => { (window as any).navigationFixture.nameHold = 'current'; });
  await changeHost(page, '本机');
  await expect.poll(held).toBeGreaterThan(0);
  await expect(name).not.toHaveAttribute('data-profile-name', 'resolved');
  await expect(name).not.toContainText('过期名称');
  await release();
  await expect(name).toHaveText('配置 工作配置');
});

test('a late local project list after switching hosts does not replace the remote view or its search state', async ({ page }) => {
  await install(page);
  await search(page).fill('api');
  await nav(page, '资料库').click();
  await page.evaluate(() => { (window as any).navigationFixture.projectDelay = true; });
  await nav(page, '首页').click();
  await expect.poll(() => page.evaluate(() => !!(window as any).navigationFixture.releaseProjects)).toBe(true);
  await changeHost(page, '开发主机 a');
  await page.evaluate(() => { const fixture = (window as any).navigationFixture; fixture.projectDelay = false; fixture.releaseProjects(); });
  await expect(page.locator('[data-project-id]')).toHaveCount(2);
  await expect(page.locator('[data-project-id]').first()).toContainText('远程项目');
  await expect(search(page)).toHaveCount(0);
  await changeHost(page, '本机');
  await expect(search(page)).toHaveValue('api');
  await expect(page.locator('[data-project-id]')).toHaveCount(2);
  await expect(page.locator('[data-project-id="p0"]')).toBeVisible();
});

for (const outcome of ['answers', 'fails'] as const) {
  test(`a tray repair waits for the project list and picks its focus once the read ${outcome}`, async ({ page }) => {
    await install(page);
    await nav(page, '资料库').click();
    // The directory disappears while another page is open; home still remembers it as available.
    await page.evaluate(fails => {
      const fixture = (window as any).navigationFixture;
      fixture.projects.find((project: any) => project.id === 'p2').available = false;
      fixture.projectDelay = true;
      fixture.projectFailure = fails;
    }, outcome === 'fails');
    await trayRepair(page, 'p2');
    await expect.poll(() => page.evaluate(() => !!(window as any).navigationFixture.releaseProjects)).toBe(true);
    await page.evaluate(() => { const fixture = (window as any).navigationFixture; fixture.projectDelay = false; fixture.releaseProjects(); });
    const editor = page.getByRole('dialog', { name: '修改website' });
    await expect(editor).toBeVisible();
    if (outcome === 'answers') await expect(editor.getByRole('textbox', { name: 'website 新目录' })).toBeFocused();
    // Without a new list the last known one decides, and the page says that the read failed.
    else {
      await expect(editor.getByRole('button', { name: 'website 的工具' })).toBeFocused();
      await expect(page.getByText('项目列表读取失败', { exact: false }).first()).toBeAttached();
    }
    // The request is spent: coming back later does not open the editor again.
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
    await nav(page, '资料库').click();
    await page.evaluate(() => { (window as any).navigationFixture.projectFailure = false; });
    await nav(page, '首页').click();
    await expect(page.locator('[data-project-id="p2"][data-unavailable]')).toBeVisible();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(editor).toHaveCount(0);
  });
}

for (const known of [true, false]) {
  test(`revealing a project that was removed meanwhile ends without taking over later searches: ${known ? 'home still remembers it' : 'home never showed it'}`, async ({ page }) => {
    await install(page);
    await nav(page, '资料库').click();
    // Added and removed again while home was away, so only the palette ever listed it.
    if (!known) await page.evaluate(() => { const fixture = (window as any).navigationFixture; fixture.projects.find((project: any) => project.id === 'p2').id = 'p8'; });
    await page.keyboard.press('ControlOrMeta+K');
    const palette = page.getByRole('dialog', { name: '快速前往' });
    await palette.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('website');
    await expect(palette.getByRole('option', { name: /website/ }).first()).toBeVisible();
    await page.evaluate(() => { const fixture = (window as any).navigationFixture; fixture.projects = fixture.projects.filter((project: any) => !['p2', 'p8'].includes(project.id)); });
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-project-id]')).toHaveCount(4);
    await expect(page.locator('[data-project-id="p2"]')).toHaveCount(0);
    await page.evaluate(() => { (window as any).navigationFixture.projects.push({ ...(window as any).navigationFixture.projects[0], id: 'p9', name: 'later', path: 'C:/projects/later' }); (window as any).navigationFixture.emit('cliora:projects-changed', null); });
    await expect(page.locator('[data-project-id="p9"]')).toBeVisible();
    await search(page).fill('api');
    await expect(page.locator('[data-project-id]')).toHaveCount(2);
    await expect(search(page)).toHaveValue('api');
  });
}

test('a search typed while a revealed project is still being read stays, and Enter starts what it found', async ({ page }) => {
  await install(page);
  await search(page).fill('desk');
  await nav(page, '资料库').click();
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速前往' });
  await palette.getByRole('combobox', { name: '搜索页面、工具或项目' }).fill('website');
  await expect(palette.getByRole('option', { name: /website/ }).first()).toBeVisible();
  await holdCommands(page, 'list_projects');
  await page.keyboard.press('Enter');
  await expect.soft(search(page)).toHaveValue('');
  await expect.poll(() => heldCommands(page)).toBeGreaterThan(0);
  await search(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('api-two');
  await releaseCommands(page);
  await page.waitForTimeout(500); // Deliberate window: nothing may be cleared or focused.
  await expect(search(page)).toHaveValue('api-two');
  await expect(search(page)).toBeFocused();
  await expect(page.locator('[data-project-id]')).toHaveCount(1);
  const start = page.locator('[data-project-id="p1"]').getByRole('button', { name: /^启动/ }).first();
  await expect(async () => { await page.keyboard.press('Tab'); await expect(start).toBeFocused({ timeout: 50 }); }).toPass();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await launchRequests(page)).map((request: any) => request.projectId)).toEqual(['p1']);
});

for (const act of ['typing a search', 'choosing another control'] as const) {
  test(`${act} while a tray repair waits for the project list gives the repair up`, async ({ page }) => {
    await install(page);
    await search(page).fill('api');
    await nav(page, '资料库').click();
    await holdCommands(page, 'list_projects');
    await trayRepair(page, 'p2');
    await expect.soft(search(page)).toHaveValue('');
    await expect.poll(() => heldCommands(page)).toBeGreaterThan(0);
    const other = act === 'typing a search' ? search(page) : nav(page, '首页');
    if (act === 'typing a search') { await other.click(); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type('desk'); }
    else { await other.focus(); await page.keyboard.press('ArrowLeft'); }
    await releaseCommands(page);
    await page.waitForTimeout(500); // Deliberate window: no editor may open.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(other).toBeFocused();
    await expect(search(page)).toHaveValue(act === 'typing a search' ? 'desk' : '');
  });
}

test('switching the host ends a repair for good', async ({ page }) => {
  await install(page);
  await nav(page, '资料库').click();
  await trayRepair(page, 'p2');
  const editor = page.getByRole('dialog', { name: '修改website' });
  await expect(editor).toBeVisible();
  await page.keyboard.press('Escape');
  await changeHost(page, '开发主机 a');
  await expect(page.locator('[data-project-id="p2"]')).toHaveCount(0);
  await changeHost(page, '本机');
  await expect(page.locator('[data-project-id="p2"]')).toBeVisible();
  await page.waitForTimeout(300); // Deliberate window: the editor must not come back.
  await expect(editor).toHaveCount(0);
});

// All four: the tool list and the project list each put their own request together from the settings.
for (const from of ['a project', 'a tool'] as const) for (const outcome of ['answer', 'fail'] as const) {
  test(`${from} started before the launch settings ${outcome} waits for them and starts once`, async ({ page }) => {
    await install(page);
    await holdCommandsOnLoad(page, 'get_launch_settings');
    await page.reload();
    await openHome(page);
    const settings = { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], worktreeLaunch: 'worktree', cliMode: 'normal', projectMode: 'normal' };
    await answerCommand(page, 'get_launch_settings', outcome === 'fail' ? { fails: '读取失败' } : { value: settings });
    await answerCommand(page, 'plugin:dialog|open', { value: 'C:/projects/website' });
    await answerCommand(page, 'launch_cli', { value: { mode: 'normal', status: 'terminal_requested' } });
    const start = from === 'a project'
      ? page.locator('[data-project-id="p1"]').getByRole('button', { name: /^启动/ }).first()
      : page.locator('[data-tool-row]').first().getByRole('button', { name: /启动/ }).first();
    await start.click();
    await expect.soft(start).toHaveAttribute('aria-busy', 'true', { timeout: 1000 });
    await start.click({ force: true });
    await page.waitForTimeout(200); // Deliberate window: no launch may leave before the settings.
    expect.soft(await launchRequests(page)).toEqual([]);
    await releaseCommands(page);
    await expect.poll(async () => (await launchRequests(page)).length).toBe(1);
    // Unread settings leave the worktree to the stored preference and never turn YOLO on.
    expect((await launchRequests(page))[0]).toMatchObject({ projectId: from === 'a project' ? 'p1' : null, mode: 'normal', worktreeIntent: 'preference' });
    if (outcome === 'fail') await expect(page.getByText('无法读取启动设置', { exact: false }).first()).toBeAttached();
  });
}
