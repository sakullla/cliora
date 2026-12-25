import type { Locator, Page } from '@playwright/test';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';
import { expect, test } from './sharedPage';

// R5: a wheel over any part of a modal surface never moves the page behind it. These run in
// Chromium with synthetic wheel input; WKWebView and trackpad momentum need a real device.

const SPEED_KEY = 'cliora:workbench-scroll-speed';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const HISTORY_AGENT = {
  ...snapshot({ id: 'agent' }).agent!,
  sessionCapabilities: { list: true, resume: true, delete: true, close: true, fork: true },
  loadSession: true,
};

function longTimeline(lastReply = '最后一条回复') {
  const turns = Array.from({ length: 24 }, (_, index) => [
    { kind: 'message' as const, id: `u-${index}`, role: 'user' as const, text: `第 ${index + 1} 个问题`, truncated: false, turnId: `t-${index}`, subagent: null },
    agentMessage(`a-${index}`, `第 ${index + 1} 轮回复：${'用于撑开时间线高度的正文。'.repeat(20)}`, { turnId: `t-${index}` }),
    { kind: 'turn' as const, id: `e-${index}`, turnId: `t-${index}`, reason: 'end_turn' as const },
  ]).flat();
  return [...turns, agentMessage('a-last', lastReply, { turnId: 't-last' })];
}

function nativeSessions(count: number) {
  return [Array.from({ length: count }, (_, index) => ({
    nativeId: `native-${index}`, cwd: 'C:/work', title: `历史会话 ${index}`, updatedAt: '2026-12-18T10:00:00Z', current: false,
  }))];
}

/** Records how each wheel ended: refused by the page, and whether it left the modal surface. */
async function probeWheel(page: Page) {
  await page.evaluate(() => {
    const seen: Array<{ prevented: boolean; escaped: boolean }> = [];
    let escaped = false;
    (window as any).__wheels = seen;
    window.addEventListener('wheel', (event) => {
      escaped = false;
      setTimeout(() => seen.push({ prevented: event.defaultPrevented, escaped }));
    }, { capture: true, passive: true });
    window.addEventListener('wheel', () => { escaped = true; }, { passive: true });
  });
}

/** Parks every scroll box outside the surface mid-way, so a leak in either direction shows. */
async function parkBackground(page: Page, surface: string) {
  const read = () => page.evaluate(() => (window as any).__background.map((node: HTMLElement) => Math.round(node.scrollTop)));
  await page.evaluate((selector) => {
    const boxes = [...document.querySelectorAll<HTMLElement>('body *')].filter((node) => !node.closest(selector)
      && node.scrollHeight - node.clientHeight > 4 && /auto|scroll/.test(getComputedStyle(node).overflowY));
    boxes.forEach((node) => { node.scrollTop = (node.scrollHeight - node.clientHeight) / 2; });
    (window as any).__background = boxes;
  }, surface);
  // The virtual timeline measures the rows it just revealed; start from a settled position.
  let last = '';
  await expect.poll(async () => {
    const now = JSON.stringify(await read());
    const settled = now === last;
    last = now;
    return settled;
  }, { intervals: [150] }).toBe(true);
  return read;
}

async function wheel(page: Page, point: { x: number; y: number }, deltaY: number, deltaX = 0) {
  const before = await page.evaluate(() => (window as any).__wheels.length);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(deltaX, deltaY);
  await expect.poll(() => page.evaluate(() => (window as any).__wheels.length)).toBeGreaterThan(before);
  // Deliberate window: a leaked scroll is applied by the compositor within the next frames.
  await page.waitForTimeout(80);
  return page.evaluate(() => (window as any).__wheels.at(-1)) as Promise<{ prevented: boolean; escaped: boolean }>;
}

async function center(target: Locator) {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Wheels both ways over places that cannot scroll and expects the page to stay put. */
async function expectContained(page: Page, surface: string, places: Record<string, { x: number; y: number }>) {
  const read = await parkBackground(page, surface);
  const start = await read();
  for (const [name, point] of Object.entries(places)) {
    for (const delta of [240, -240]) {
      expect(await wheel(page, point, delta), `${name} ${delta}`).toEqual({ prevented: true, escaped: false });
      expect(await read(), `${name} ${delta}`).toEqual(start);
    }
  }
  return { read, start };
}

const BACKDROP = { x: 6, y: 450 };

async function openHistory(page: Page) {
  await openPaneMenuItem(page, /历史会话/);
  const dialog = page.locator('dialog.guide-dialog[open]');
  await expect(dialog.locator('[data-acp-history-native-id]').first()).toBeVisible();
  return dialog;
}

test('history dialog keeps the conversation behind it still at the fast scroll speed', async ({ page }) => {
  // The faster speeds scroll from script; the next test keeps the standard one, which leaves the wheel to the browser.
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [SPEED_KEY, 'fast']);
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', agent: HISTORY_AGENT, timeline: longTimeline() })],
    nativeSessions: nativeSessions(40),
  });
  await openWorkbench(page);
  const dialog = await openHistory(page);
  await probeWheel(page);
  const { read, start } = await expectContained(page, 'dialog', {
    header: await center(dialog.locator('.guide-dialog-head')),
    backdrop: BACKDROP,
  });
  expect(start.length).toBeGreaterThan(0);

  // The list itself still scrolls, then stops at its ends without handing the wheel on.
  const row = dialog.locator('[data-acp-history-native-id]').first();
  const list = await row.evaluateHandle((node) => {
    let box = node.parentElement!;
    while (box.scrollHeight - box.clientHeight < 40 || !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement!;
    return box;
  });
  const inside = await list.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  expect((await wheel(page, inside, 200)).prevented).toBe(false);
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBeGreaterThan(50);
  await list.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  expect((await wheel(page, inside, 400)).prevented).toBe(true);
  await list.evaluate((node) => { node.scrollTop = 0; });
  expect((await wheel(page, inside, -400)).prevented).toBe(true);
  expect(await read()).toEqual(start);
});

test('a dialog shorter than one screen refuses the wheel, and its own controls still scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', agent: HISTORY_AGENT, timeline: longTimeline() })],
    nativeSessions: nativeSessions(2),
  });
  await openWorkbench(page);
  const dialog = await openHistory(page);
  await probeWheel(page);
  const { read, start } = await expectContained(page, 'dialog', {
    row: await center(dialog.locator('[data-acp-history-native-id]').first()),
  });

  // Stand-ins for the controls dialogs host: nested list, wide code, text box, floating list.
  await dialog.evaluate((node) => {
    const body = node.querySelector('.guide-dialog-body')!;
    const tall = '<div style="height:600px">.</div>';
    body.innerHTML = `<div id="s-outer" style="height:220px;overflow:auto"><div id="s-inner" style="height:120px;overflow:auto">${tall}</div>${tall}</div>
      <div id="s-wide" style="height:40px;overflow-x:auto;overflow-y:hidden"><div style="width:4000px">.</div></div>
      <textarea id="s-text" style="height:80px;width:300px">${'line\n'.repeat(60)}</textarea>`;
    node.insertAdjacentHTML('beforeend', `<div id="s-float" style="position:fixed;left:20px;top:20px;width:160px;height:120px;overflow:auto;overscroll-behavior:contain;z-index:9">${tall}</div>`);
  });
  const top = (id: string) => page.locator(id).evaluate((node) => node.scrollTop);
  for (const id of ['#s-inner', '#s-text', '#s-float']) {
    expect((await wheel(page, await center(page.locator(id)), 60)).prevented, id).toBe(false);
    await expect.poll(() => top(id), id).toBeGreaterThan(0);
  }
  // An inner list at its end hands over to the list around it, still inside the dialog.
  await page.locator('#s-inner').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  expect((await wheel(page, await center(page.locator('#s-inner')), 60)).prevented).toBe(false);
  await expect.poll(() => top('#s-outer')).toBeGreaterThan(0);
  await page.locator('#s-float').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  expect((await wheel(page, await center(page.locator('#s-float')), 60)).prevented).toBe(true);

  const wide = page.locator('#s-wide');
  expect((await wheel(page, await center(wide), 0, 120)).prevented).toBe(false);
  await expect.poll(() => wide.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);

  // A pinch arrives as Ctrl+wheel and stays with the browser.
  const pinch = await dialog.locator('.guide-dialog-head').evaluate((node) => {
    const event = new WheelEvent('wheel', { deltaY: 10, ctrlKey: true, bubbles: true, cancelable: true });
    node.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(pinch).toBe(false);
  expect(await read()).toEqual(start);
});

test('confirmations inside the conversation do not scroll the panel they are rendered in', async ({ page }) => {
  // The faster speeds scroll from script by walking up the DOM, straight through a nested dialog.
  await page.addInitScript((key) => localStorage.setItem(key, 'fast'), SPEED_KEY);
  await page.setViewportSize({ width: 1360, height: 700 });
  const files = Array.from({ length: 60 }, (_, index) => ({ path: `src/module-${index}/index.ts`, code: 'M', origPath: null }));
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', state: 'running',
      timeline: [...longTimeline(), toolItem('edit-1', {
        title: '编辑 src/app.ts', toolKind: 'edit', status: 'completed', turnId: 't-last', locations: [{ path: 'C:/work/src/app.ts', line: 1 }],
        content: [{ type: 'diff', path: 'C:/work/src/app.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\n' }],
      })],
      foreground: { ...snapshot({ id: 'a1' }).foreground, actionTurnId: 't-last' },
      agent: { ...HISTORY_AGENT, sessionCapabilities: { ...HISTORY_AGENT.sessionCapabilities, steer: false } } as typeof HISTORY_AGENT,
    })],
    worktreeChanges: {
      available: true, reason: null, branch: 'feat/scroll', truncated: false,
      files: files.map((file) => ({ path: file.path, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 })),
    } as never,
  });
  await page.addInitScript((unstagedFiles) => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const base = internals.invoke.bind(internals);
    internals.invoke = async (command: string, args: Record<string, unknown> = {}) => (command === 'git_delivery_status' ? {
      indexRevision: 'i', worktreeRevision: 'w', available: true, reason: null, repoRoot: 'C:/work', branch: 'feat/scroll', detachedHead: false,
      headOid: '1'.repeat(40), upstream: null, remoteName: 'origin', remoteUrl: 'https://example.com/a.git', ahead: 0, behind: 0, inProgressOp: null,
      isLinkedWorktree: true, mainCheckout: 'C:/main', defaultBaseBranch: 'main', stagedFiles: [], unstagedFiles, untrackedFiles: [],
      conflictedFiles: [], recentCommits: [], prCli: null, webPrUrl: null,
    } : command === 'git_delivery_draft_commit' ? { title: 'chore: 更新', body: '', promptForAgent: '' } : base(command, args));
  }, files);
  await openWorkbench(page);
  await probeWheel(page);

  const body = page.locator('[data-acp-body="a1"]');
  await body.locator('[data-acp-input-wrap] textarea').fill('补充说明');
  await body.locator('[data-acp-switch-send]').click();
  await body.locator('[data-acp-enqueue]').click();
  const interrupt = page.locator('[data-acp-confirm-action]');
  await expect(interrupt).toBeVisible();
  await expectContained(page, 'dialog', { text: await center(interrupt.locator('p')), backdrop: BACKDROP });
  await page.keyboard.press('Escape');
  await expect(interrupt).toHaveCount(0);

  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  // Legacy Git Delivery panel & its confirmation modal were intentionally removed from AcpInspector.
  await expect(inspector.locator('[data-acp-inspector-git-delivery-toggle]')).toHaveCount(0);
  await expect(inspector.locator('[data-git-stage-all]')).toHaveCount(0);
});

test('image and Mermaid previews leave the timeline following the latest output', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const timeline = [
    ...longTimeline(['```mermaid', 'flowchart LR', '  A --> B', '```'].join('\n')),
    { kind: 'turn' as const, id: 'e-last', turnId: 't-last', reason: 'end_turn' as const },
  ];
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', state: 'running', timeline,
      media: [{ id: 'media-1', kind: 'image', mimeType: 'image/png', size: 68, messageId: 'a-last', toolCallId: null, source: 'inbound', available: true, reason: null }],
    })],
    mediaData: { 'media-1': PNG },
  });
  await openWorkbench(page);
  await probeWheel(page);
  const log = page.locator('[data-acp-body="a1"]').getByRole('log');
  const gap = () => log.evaluate((node) => Math.round(node.scrollHeight - node.scrollTop - node.clientHeight));
  await expect(log.locator('[data-mermaid-diagram] svg')).toBeVisible();
  await expect.poll(gap).toBeLessThanOrEqual(2);
  let seq = 2;
  const grow = async () => {
    const added = agentMessage(`grown-${seq}`, `新输出 ${seq}：${'继续生成的内容。'.repeat(80)}`, { turnId: `t-grown-${seq}` });
    timeline.push(added);
    await page.evaluate(([items, next]) => (window as any).__acpSessionState('a1', { timeline: items, seq: next }), [timeline, seq] as const);
    await expect(log.getByText(`新输出 ${seq}`)).toBeAttached();
    seq += 1;
  };

  await log.locator('[data-mermaid-diagram]').click();
  const lightbox = page.locator('[data-mermaid-lightbox]');
  const stage = await center(lightbox);
  expect(await wheel(page, stage, -120)).toEqual({ prevented: true, escaped: false });
  await expect(lightbox.locator('[data-mermaid-zoom-reset]')).toHaveText('115%');
  await wheel(page, stage, 0, 120);
  await expect(lightbox.locator('[data-mermaid-zoom-reset]')).toHaveText('115%');
  expect((await wheel(page, BACKDROP, -120)).prevented).toBe(true);
  await grow();
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await lightbox.locator('[data-mermaid-lightbox-close]').click();

  await log.locator('[data-acp-image-thumb]').click();
  const preview = page.locator('dialog.guide-dialog[open]');
  await expect(preview).toBeVisible();
  expect(await wheel(page, await center(preview), -120)).toEqual({ prevented: true, escaped: false });
  await grow();
  await expect.poll(gap).toBeLessThanOrEqual(2);
});

test('command palette, secret approval and settings hold the wheel', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', timeline: longTimeline() })] });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
  await probeWheel(page);

  await page.keyboard.press('Control+k');
  const palette = page.locator('[data-command-palette]');
  await expect(palette).toBeVisible();
  await expectContained(page, 'dialog', { input: await center(palette.getByRole('combobox')), backdrop: BACKDROP });
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  await page.evaluate(() => (window as any).__acpEmit('cliora:secret-approval-request', {
    approvalId: 'approval-1', alias: '示例', aliases: ['示例'], source: 'codex-cli', expiresInSeconds: 90, sessionAvailable: false,
  }));
  const approval = page.locator('[data-secret-approval]');
  await expect(approval).toBeVisible();
  await expectContained(page, 'dialog', { title: await center(approval.locator('h2')), backdrop: BACKDROP });
  await approval.locator('[data-secret-approval-decline]').click();
  await expect(approval).toHaveCount(0);

  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.locator('[data-settings-modal]');
  await expect(settings).toBeVisible();
  await expectContained(page, 'dialog', { title: await center(settings.locator('h1')), backdrop: BACKDROP });
});

test('the compare summary drawer holds the wheel', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a-run', timeline: longTimeline() })] });
  await page.addInitScript(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const base = internals.invoke.bind(internals);
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'list_projects') return [{ id: 'p-git', name: 'cliora-repo', path: 'C:/repos/cliora-repo', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
      if (command === 'worktree_prepare' || command === 'worktree_default_base') return null;
      if (command === 'list_worktree_ledger') return [];
      if (command === 'worktree_base_preview') {
        const git = String(args.directory ?? '').includes('cliora-repo');
        return { kind: 'default', reference: git ? 'origin/main' : null, commit: git ? 'abc1234' : null, shortCommit: git ? 'abc1234' : null, remote: git ? 'origin' : null, branch: git ? 'main' : null, proposedBranch: git ? 'cliora/compare' : null, degraded: null, configuredDefault: null, candidates: git ? ['origin/main'] : [], available: git, reason: git ? null : 'not_git_repo' };
      }
      if (command === 'workbench_git_context') return { branch: 'main', commit: 'abc1234', worktree: 'cliora-repo', repository: 'cliora-repo' };
      return base(command, args);
    };
  });
  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.locator('[data-launcher-compare-toggle]').click();
  await page.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /cliora-repo/ }).click();
  await page.locator('[data-launcher-input]').fill('比较两个方案');
  await page.locator('[data-launcher-input]').press('Control+Enter');
  await page.locator('[data-group-kind="compare"] [data-compare-group-summary]').first().click();
  const drawer = page.locator('[data-compare-summary-drawer]');
  await expect(drawer).toBeVisible();
  await probeWheel(page);
  await expectContained(page, 'dialog', { header: await center(drawer.locator('h3')), backdrop: BACKDROP });
});

test('closing a dialog returns focus without moving the page, and a picker inside a dialog scrolls', async ({ page }) => {
  await page.addInitScript(() => {
    const projects = Array.from({ length: 80 }, (_, index) => ({ id: `p${index}`, name: `demo-${index}`, path: `/work/demo-${index}`, available: true, preferredTool: 'codex', lastOpened: index, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} }));
    const rules = Array.from({ length: 40 }, (_, index) => ({ id: `r-${index}`, kind: 'rule', title: `规则 ${index}`, body: '运行测试与构建', category: '', projectId: null, version: 1, updatedAt: 1790758700 }));
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { invoke: async (command: string) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
      if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [] }], managedIds: ['codex'], preservedUnknown: [] };
      if (command === 'list_projects') return projects;
      if (command === 'get_launch_settings') return { selected: 'terminal', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (command === 'list_library_items') return rules;
      if (command.startsWith('plugin:event|')) return 1;
      return command.startsWith('list_') ? [] : null;
    } } });
  });
  await page.setViewportSize({ width: 1360, height: 700 });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: /长期规则/ }).click();
  await expect(page.getByText('规则 39', { exact: true })).toBeAttached();
  const opener = page.getByRole('tab', { name: /长期规则/ });
  await opener.focus();
  // The list scrolls beside the open rule; the page itself stays.
  const main = page.getByRole('list', { name: '规则列表' });
  const scrolled = await main.evaluate((node) => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
  expect(scrolled).toBeGreaterThan(300);

  await page.keyboard.press('Control+k');
  await expect(page.locator('[data-command-palette]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
  expect(await main.evaluate((node) => node.scrollTop)).toBe(scrolled);

  const create = page.getByRole('button', { name: /新建.*规则/ }).first();
  await create.evaluate((node: HTMLElement) => { node.focus({ preventScroll: true }); node.click(); });
  const editor = page.locator('dialog.guide-dialog[open]');
  await expect(editor).toBeVisible();
  await probeWheel(page);
  await editor.getByRole('button', { name: /项目/ }).first().click();
  const options = editor.getByRole('listbox').first();
  await expect(options).toBeVisible();
  expect((await wheel(page, await center(options), 200)).prevented).toBe(false);
  await expect.poll(() => options.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(options).toHaveCount(0);

  // Discarding a draft asks through the shared confirmation, on top of the editor.
  await editor.locator('input').first().fill('未保存的规则');
  await page.keyboard.press('Escape');
  const confirmation = page.locator('dialog.confirmation-dialog[open]');
  await expect(confirmation).toBeVisible();
  expect(await wheel(page, await center(confirmation.locator('h2')), 200)).toEqual({ prevented: true, escaped: false });
  await confirmation.getByRole('button').last().click();
  await expect(editor).toHaveCount(0);
  await expect(create).toBeFocused();
  expect(await main.evaluate((node) => node.scrollTop)).toBe(scrolled);
});
