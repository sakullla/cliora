import { expect, freshPage, test } from './sharedPage';
import type { Locator, Page } from '@playwright/test';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

const FOLDERS = [
  'src/features/sessions/acp/inspector/components/rows',
  'src-tauri/src/adapters/implementations/minimax_code/configuration',
  'packages/desktop/application/services/synchronization/webdav',
];
const PATHS = Array.from({ length: 12 }, (_, index) => (
  `C:/work/${FOLDERS[index % 3]}/ChangedFileNumber${String(index).padStart(2, '0')}.module.css`
));
const COMMAND = 'npm run test:integration -- --project=desktop --reporter=line --grep="session restore keeps the draft" --workers=4 --retries=0';

function edit(path: string, index: number, extra: Record<string, unknown> = {}) {
  return toolItem(`edit-${index}`, {
    title: `编辑 ${path.split('/').pop()}`, toolKind: 'edit', status: 'completed',
    content: [{ type: 'diff', path, oldText: index % 4 ? 'a\n' : null, newText: 'a\nb\n'.repeat(index * 9 + 1) }],
    locations: [{ path, line: 1 }], ...extra,
  });
}

function conversation(timeline: unknown[] = PATHS.map((path, index) => edit(path, index)), extra: Record<string, unknown> = {}) {
  return snapshot({
    id: 'a1',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '整理样式', truncated: false, turnId: 'turn-1', subagent: null },
      ...timeline,
      agentMessage('m1', '完成', { turnId: 'turn-1' }),
      { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
    ] as never,
    ...extra,
  });
}

const failedCommand = () => toolItem('run', {
  title: COMMAND, toolKind: 'execute', status: 'failed',
  content: [{ type: 'text', text: 'Exit code: 7\nOutput:\nError: draft was lost after restore', truncated: false }],
});

async function openInspector(page: Page) {
  await openWorkbench(page);
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  return inspector;
}

const widthOf = (locator: Locator) => locator.evaluate((node) => Math.round(node.getBoundingClientRect().width));

async function narrowTo280(page: Page, inspector: Locator) {
  await page.locator('[data-acp-inspector-resizer]').focus();
  for (let step = 0; step < 14; step += 1) await page.keyboard.press('ArrowRight');
  await expect.poll(() => widthOf(inspector)).toBe(280);
}

/** Text boxes of each row, read from what is painted, so a missing style shows as an overlap. */
function rowBoxes(list: Locator, names: string[]) {
  return list.evaluate((node, wanted) => {
    const box = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      const own = element.getBoundingClientRect();
      // An inline box has no clipping of its own; a clipped block paints no further than itself.
      const clipped = getComputedStyle(element).display !== 'inline';
      return {
        left: Math.max(text.left, clipped ? own.left : text.left), right: clipped ? Math.min(text.right, own.right) : text.right,
        top: text.top, bottom: text.bottom,
      };
    };
    const leaf = (row: Element, match: (text: string, element: Element) => boolean) => (
      [...row.querySelectorAll('span')].find((element) => match(element.textContent ?? '', element))
    );
    const rows = [...node.children];
    return rows.map((row, index) => {
      const status = leaf(row, (text) => /^[AMDRCBP?]$/.test(text.trim()))!;
      const name = leaf(row, (text) => text === wanted[index])!;
      const folder = name.parentElement!.querySelector('[data-file-part="folder"]') ?? name.nextElementSibling!;
      const delta = leaf(row, (text) => /^\+\d+(−\d+)?$/.test(text.trim()))!;
      const action = row.querySelector('[data-acp-checkpoint-revert-file]');
      const edge = row.getBoundingClientRect();
      return {
        row: { left: edge.left, right: edge.right, top: edge.top, bottom: edge.bottom },
        status: box(status), name: box(name), folder: box(folder), delta: box(delta),
        action: action && (({ left, right, top, bottom }) => ({ left, right, top, bottom }))(action.getBoundingClientRect()),
        nameWhole: name.scrollWidth <= name.clientWidth + 1,
      };
    });
  }, names);
}

type Box = { left: number; right: number; top: number; bottom: number };
const overlaps = (a: Box, b: Box) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 1 && b.top < a.bottom - 1;

async function expectNoSideScroll(inspector: Locator) {
  expect(await inspector.evaluate((node) => [node, ...node.querySelectorAll('*')]
    .filter((element) => /auto|scroll/.test(getComputedStyle(element).overflowX) && element.scrollWidth > element.clientWidth + 1)
    .map((element) => element.className))).toEqual([]);
}

test('twelve long paths line up at 280px without overlap or sideways scrolling', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [conversation()],
    checkpoints: { available: true, reason: null, items: [{ turnId: 'turn-1', promptPreview: '整理样式', createdAtMs: 1, changedFiles: 12, paths: PATHS }] },
  });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);

  const list = inspector.locator('[data-acp-inspector-file-list]');
  const names = PATHS.map((path) => path.split('/').pop()!);
  await expect(list.locator(':scope > *')).toHaveCount(12);
  await expect(list.locator('[data-acp-checkpoint-revert-file]')).toHaveCount(12);
  const rows = await rowBoxes(list, names);
  for (const row of rows) {
    const parts = [row.status, row.name, row.folder, row.delta, row.action!];
    parts.forEach((part, index) => {
      expect(part.left).toBeGreaterThanOrEqual(row.row.left);
      expect(part.right).toBeLessThanOrEqual(row.row.right + 0.5);
      for (const other of parts.slice(index + 1)) expect(overlaps(part, other)).toBe(false);
    });
    expect(row.status.right).toBeLessThan(row.name.left);
    expect(row.folder.left).toBeCloseTo(row.name.left, 0);
    expect(row.nameWhole).toBe(true);
    // Columns are shared by every row.
    expect(row.name.left).toBeCloseTo(rows[0].name.left, 0);
    expect(row.delta.right).toBeCloseTo(rows[0].delta.right, 0);
    expect(row.delta.right).toBeLessThan(row.action!.left);
    expect(row.action!.left).toBeCloseTo(rows[0].action!.left, 0);
  }
  await expectNoSideScroll(inspector);

  const first = inspector.locator(`[data-acp-inspector-file="${PATHS[0]}"]`);
  await expect(first).toHaveAttribute('title', PATHS[0]);
  await expect(first.locator('[data-file-part="folder"]')).toHaveText(FOLDERS[0]);

  await inspector.getByRole('searchbox').fill('minimax_code');
  await expect(list.locator(':scope > *')).toHaveCount(4);
  await list.locator('button').first().click();
  await expect(inspector).toHaveAttribute('data-mode', 'diff');
});

test('a subagent lists its files with the same row, and outside files keep their source', async ({ page }) => {
  const subagent = {
    kind: 'subagent', id: 'sub:child', sessionId: 'child', parent: null, title: '样式子任务', description: null, state: 'completed', stopReason: 'end_turn',
    summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 'turn-1',
  };
  await installAcpMock(page, { conversations: [conversation([
    subagent, edit(PATHS[0], 1, { subagent: 'child' }), edit('/etc/nginx/nginx.conf', 2), edit('D:/shared/tokens.css', 3),
  ])] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  const folder = (path: string) => inspector.locator(`[data-acp-inspector-file="${path}"] [data-file-part="folder"]`);
  await expect(folder('/etc/nginx/nginx.conf')).toHaveText('/etc/nginx');
  await expect(folder('D:/shared/tokens.css')).toHaveText('D:/shared');

  await inspector.getByRole('tab').nth(1).click();
  await inspector.locator('[data-acp-steps-subagents-btn], [data-acp-steps-subagent-row]').first().click();
  const files = inspector.locator('[data-acp-subagent-files]');
  const row = files.locator('[data-acp-file-row]');
  await expect(row).toHaveCount(1);
  const [boxes] = await rowBoxes(row.locator('..'), [PATHS[0].split('/').pop()!]);
  expect(overlaps(boxes.name, boxes.folder)).toBe(false);
  await expectNoSideScroll(inspector);
  await row.locator('button').click();
  await expect(inspector).toHaveAttribute('data-mode', 'diff');
});

test('files read from the repository root when the session runs in a subfolder', async ({ page }) => {
  await installAcpMock(page, { conversations: [conversation([edit('C:/work/app/src/main.ts', 1), edit('C:/work/lib/util.ts', 2)], { directory: 'C:/work/app' })] });
  await page.addInitScript(() => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = async (command, args) => (command === 'resolve_git_roots'
      ? { 'C:/work/app': { mainCheckout: 'C:/work', repository: 'work', branch: 'main', commit: null, worktree: null, isWorktree: false } }
      : invoke(command, args));
  });
  const inspector = await openInspector(page);
  await expect(inspector.locator('[data-acp-inspector-file="C:/work/app/src/main.ts"] [data-file-part="folder"]')).toHaveText('app/src');
  await expect(inspector.locator('[data-acp-inspector-file="C:/work/lib/util.ts"] [data-file-part="folder"]')).toHaveText('lib');
});

test('a failed long command shows its failure folded at 280px and opens to the full width', async ({ page }) => {
  await installAcpMock(page, { conversations: [conversation([failedCommand(), edit(PATHS[0], 1)])] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  await inspector.getByRole('tab').nth(1).click();

  const step = inspector.locator('[data-step-status="failed"]');
  const toggle = step.locator('button[aria-expanded]').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const chip = step.locator('[data-acp-tool-exit="7"]');
  await expect(chip).toHaveText('失败 · 退出码 7');
  await expect(chip).toBeInViewport({ ratio: 1 });
  await expect(step).toContainText('draft was lost after restore');
  const title = toggle.getByText(COMMAND);
  expect(await widthOf(title)).toBeGreaterThan(130);
  await expectNoSideScroll(inspector);

  await toggle.click();
  const command = step.locator('[data-acp-tool-title] code');
  await expect(command).toHaveText(COMMAND);
  expect(await widthOf(step.locator('[data-acp-tool-title]'))).toBeGreaterThan(210);
  await expectNoSideScroll(inspector);
});

test('the button that finds a step in the conversation never lies on its state or time', async ({ page }) => {
  await installAcpMock(page, { conversations: [conversation([failedCommand(), edit(PATHS[0], 1)])] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  await inspector.getByRole('tab').nth(1).click();
  const rows = inspector.locator('[data-acp-steps-list] > *').filter({ has: page.locator('[data-step]') });
  await expect(rows).toHaveCount(2);
  const locate = (row: Locator) => row.getByRole('button', { name: '定位到步骤' });
  const covered = (row: Locator) => row.evaluate((node) => {
    const button = node.querySelector(':scope > button')!.getBoundingClientRect();
    return [...node.querySelectorAll('[data-step] > span')].filter((item) => {
      const box = item.getBoundingClientRect();
      return box.width > 0 && box.right > button.left && box.left < button.right && box.bottom > button.top && box.top < button.bottom;
    }).map((item) => item.textContent);
  });
  for (const row of await rows.all()) {
    await row.hover();
    await expect(locate(row)).toHaveCSS('opacity', '1');
    expect(await covered(row)).toEqual([]);
    // Opened by a click the row keeps the focus, and the button, after the pointer has left.
    await row.locator('button[aria-expanded]').first().click();
    await page.mouse.move(0, 0);
    await expect(locate(row)).toHaveCSS('opacity', '1');
    expect(await covered(row)).toEqual([]);
    await expectNoSideScroll(inspector);
  }
});

test('a failed step names its reason beside the place it touched', async ({ page }) => {
  await installAcpMock(page, { conversations: [conversation([
    toolItem('edit-failed', {
      title: 'Edit main.ts', toolKind: 'edit', status: 'failed', locations: [{ path: 'C:/work/app/src/main.ts', line: 12 }],
      content: [{ type: 'text', text: 'old_string not found in file', truncated: false }],
    }),
    toolItem('run-text', {
      title: COMMAND, toolKind: 'execute', status: 'failed', locations: [{ path: 'C:/work/packages/desktop', line: null }],
      content: [{ type: 'text', text: 'Exit code: 7\nOutput:\nError: draft was lost', truncated: false }],
    }),
    toolItem('run-terminal', {
      title: COMMAND, toolKind: 'execute', status: 'failed', locations: [{ path: 'C:/work/packages/desktop', line: null }],
      content: [{ type: 'terminal', terminalId: 'term-1' }],
    }),
  ], { terminals: [{
    terminalId: 'term-1', command: COMMAND, cwd: null, output: '> test\n\u001b[31mError: port in use\u001b[0m\n', truncated: false,
    exitStatus: { exitCode: 3, signal: null }, released: true,
  }] })] });
  await page.setViewportSize({ width: 1920, height: 1080 });
  const inspector = await openInspector(page);
  await inspector.getByRole('tab').nth(1).click();
  const step = (id: string) => inspector.locator('[data-step-status="failed"]').nth(['edit-failed', 'run-text', 'run-terminal'].indexOf(id));
  const expectReasons = async () => {
    for (const [id, reason, place, status] of [
      ['edit-failed', 'old_string not found in file', 'main.ts:12', '失败'],
      ['run-text', 'Error: draft was lost', 'packages/desktop', '失败 · 退出码 7'],
      ['run-terminal', 'Error: port in use', 'packages/desktop', '失败 · 退出码 3'],
    ]) {
      await expect(step(id).locator('button[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'false');
      const hint = step(id).locator('[data-failed-hint]');
      await expect(hint).toHaveText(reason);
      await expect(hint).toBeInViewport({ ratio: 1 });
      expect(await hint.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1)).toBe(true);
      await expect(step(id)).toContainText(place);
      await expect(step(id).getByText(status, { exact: true })).toBeInViewport({ ratio: 1 });
    }
    await expectNoSideScroll(inspector);
  };
  await expectReasons();
  await page.locator('[data-acp-inspector-resizer]').focus();
  await page.keyboard.press('Home');
  for (let press = 0; press < 40 && await widthOf(inspector) > 280; press += 1) await page.keyboard.press('ArrowRight');
  expect(await widthOf(inspector)).toBe(280);
  await expectReasons();
});

test('the diff drawer filters by the folder it shows', async ({ page }) => {
  const names = Array.from({ length: 14 }, (_, index) => `src/part${index}.ts`);
  await installAcpMock(page, { conversations: [conversation([
    ...names.map((path, index) => edit(path, index)), edit('C:/work/lib/util.ts', 20),
  ], { directory: 'C:/work/app' })] });
  await page.addInitScript(() => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = async (command, args) => (command === 'resolve_git_roots'
      ? { 'C:/work/app': { mainCheckout: 'C:/work', repository: 'work', branch: 'main', commit: null, worktree: null, isWorktree: false } }
      : invoke(command, args));
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  const inspector = await openInspector(page);
  await inspector.locator('[data-acp-inspector-file="src/part0.ts"]').click();
  await expect(inspector).toHaveAttribute('data-mode', 'diff');
  await expect(inspector.locator('[data-acp-diff-toolbar-path]')).toContainText('app/src');
  const filter = inspector.locator('[data-acp-diff-strip-filter]:visible, [data-acp-diff-drawer-filter]:visible');
  const files = inspector.locator('[data-acp-diff-drawer-file]');
  await expect(files).toHaveCount(15);
  await filter.fill('app/src');
  await expect(files).toHaveCount(14);
  await filter.fill('lib/');
  await expect(files).toHaveCount(1);
});

for (const [language, tabs] of [['zh', [['改动 Diff', '改动'], ['步骤 / 子代理', '步骤']]], ['en', [['Changes', 'Changes'], ['Steps & Subagents', 'Steps']]]] as const) {
  test(`both drawer tabs read whole at 280px (${language})`, async ({ page }) => {
    await installAcpMock(page, { conversations: [conversation()] });
    const inspector = await openInspector(page);
    await narrowTo280(page, inspector);
    if (language === 'en') {
      await page.evaluate(() => localStorage.setItem('cliora:language', 'en'));
      await page.reload();
      await page.getByRole('navigation').getByRole('button', { name: 'Workbench', exact: true }).click();
      await page.locator('[data-tool="inspector"]').click();
      await expect.poll(() => widthOf(inspector)).toBe(280);
    }
    for (const [full, shown] of tabs) {
      const tab = inspector.getByRole('tab', { name: full, exact: true });
      await expect(tab).toHaveText(shown);
      const cut = await tab.evaluate((node) => {
        const own = node.getBoundingClientRect();
        const track = node.parentElement!.getBoundingClientRect();
        const label = node.querySelector('span')!;
        return own.left < track.left || own.right > track.right || label.scrollWidth > label.clientWidth;
      });
      expect(cut).toBe(false);
    }
    await expectNoSideScroll(inspector);
  });
}

test('the drawer width survives a restart, grows on wide windows and stops at 560px', async ({ page }) => {
  await installAcpMock(page, { conversations: [conversation()] });
  await page.setViewportSize({ width: 1920, height: 1080 });
  const inspector = await openInspector(page);
  await expect.poll(() => widthOf(inspector)).toBeGreaterThan(400);
  const initial = await widthOf(inspector);

  const splitter = page.locator('[data-acp-inspector-resizer]');
  await splitter.focus();
  await page.keyboard.press('End');
  await expect.poll(() => widthOf(inspector)).toBe(560);

  const box = (await splitter.boundingBox())!;
  await page.mouse.move(box.x + 3, 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 63, 400);
  await page.mouse.up();
  await expect.poll(() => widthOf(inspector)).toBe(500);

  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator('[data-tool="inspector"]').click();
  await expect.poll(() => widthOf(inspector)).toBe(500);

  await splitter.dblclick();
  await expect.poll(() => widthOf(inspector)).toBe(initial);
});

const PATCH = [
  "apply_patch <<'PATCH'", '*** Begin Patch', '*** Update File: C:/work/src/export/ExportPanel.tsx', '@@ export function ExportPanel()',
  ...Array.from({ length: 30 }, (_, index) => `+  const step${index} = useExportStep(${index}, { signal });`),
  '*** Update File: C:/work/src/export/exportQueue.ts', '@@', '-  await Promise.all(jobs);', '+  await run(jobs);', '*** End Patch', 'PATCH',
].join('\n');

/** 17 steps, 2 of them failed; the last one is a patch whose title the host cut. */
function patchTurn(extra: Record<string, unknown> = {}, input = true) {
  return snapshot({
    id: 'a1', directory: 'C:/work', state: 'running',
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '让导出可以取消', truncated: false, turnId: 'turn-1', subagent: null },
      ...Array.from({ length: 16 }, (_, index) => toolItem(`s${index}`, { title: `npm run check -- part-${index}`, toolKind: 'execute', status: index === 3 || index === 9 ? 'failed' : 'completed', turnId: 'turn-1' })),
      toolItem('patch', { title: PATCH.slice(0, 1000), toolKind: 'edit', status: 'in_progress', turnId: 'turn-1', ...(input ? { rawInput: JSON.stringify({ command: ['bash', '-lc', PATCH] }) } : {}) }),
    ] as never,
    ...extra,
  });
}

const oneLine = (locator: Locator) => locator.evaluate((node) => {
  const range = document.createRange();
  range.selectNodeContents(node);
  return new Set([...range.getClientRects()].filter((box) => box.width > 1).map((box) => Math.round((box.top + box.bottom) / 8))).size === 1;
});

for (const width of [1360, 720]) test(`a running patch is one line everywhere, with its counts in sight, and opens as written at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 860 });
  await installAcpMock(page, { conversations: [patchTurn()] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  const toggle = body.locator('[data-acp-process] button[aria-expanded]').first();
  await expect(toggle).toContainText('修改 ExportPanel.tsx 等 2 个文件 · 17 步 · 2 个失败');
  await expect(toggle).not.toContainText('Begin Patch');
  expect(await oneLine(toggle)).toBe(true);
  await expect(body.locator('[data-acp-process-failed]')).toBeInViewport({ ratio: 1 });
  await expect(body.locator('[data-acp-process-inspect]')).toBeInViewport({ ratio: 1 });
  // The title above says what runs; the line over the input only says that it does.
  const status = body.locator('[data-acp-activity="running"]');
  await expect(status).toHaveText('正在执行');

  await body.locator('[data-acp-process-inspect]').click();
  const inspector = body.locator('[data-acp-inspector]');
  if (width === 1360) await narrowTo280(page, inspector);
  const step = inspector.locator('[data-item-id="tool:patch"]');
  const row = step.locator('button[aria-expanded]').first();
  await expect(row).toHaveText('修改 ExportPanel.tsx 等 2 个文件');
  expect((await step.boundingBox())!.height).toBeLessThanOrEqual(34);
  await row.click();
  const code = step.locator('[data-acp-tool-title] code');
  await expect(code).toHaveText(PATCH, { useInnerText: true });
  expect(await code.evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(/mono/i);
  await expect(step.locator('[data-acp-command-incomplete]')).toHaveCount(0);
  await expectNoSideScroll(inspector);
});

test('a queue makes the status line name the patch, and a cut title without the rest says it is incomplete', async ({ page }) => {
  await installAcpMock(page, { conversations: [patchTurn({ queue: { items: [{ id: 'q1', text: '下一条', attachments: [], labels: [], immediate: false, editing: false }], paused: false, error: '' } }, false)] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await expect(body.locator('[data-acp-activity="running"]')).toHaveText('正在修改 ExportPanel.tsx');
  await body.locator('[data-acp-process] button[aria-expanded]').first().click();
  const step = body.locator('[data-item-id="tool:patch"]');
  await step.locator('button[aria-expanded]').first().click();
  await expect(step.locator('[data-acp-tool-title] code')).toHaveText(PATCH.slice(0, 1000), { useInnerText: true });
  await expect(step.locator('[data-acp-command-incomplete]')).toBeVisible();
});

const turnItems = (index: number, steps = 3) => [
  { kind: 'message', id: `u${index}`, role: 'user', text: `问题 ${index}：核对导出面板`, truncated: false, turnId: `t${index}`, subagent: null },
  ...Array.from({ length: steps }, (_, step) => toolItem(`t${index}-${step}`, { title: `读取 file-${index}-${step}.ts`, toolKind: 'read', status: step === 1 && index % 5 === 0 ? 'failed' : 'completed', turnId: `t${index}` })),
  agentMessage(`r${index}`, `答复 ${index}`, { turnId: `t${index}` }),
  { kind: 'turn', id: `end${index}`, turnId: `t${index}`, reason: 'end_turn' },
];
const turns = (count: number) => Array.from({ length: count }, (_, index) => turnItems(index + 1)).flat();

test('38 turns take one row at 280px: step, search, stay on an older turn and return to the latest', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: turns(38) as never })] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  await inspector.getByRole('tab').nth(1).click();
  const picker = inspector.locator('[data-acp-turn-picker]');
  const select = picker.locator('[data-select-trigger]');
  const list = inspector.locator('[data-acp-steps-list]');
  const [previous, next, latest] = ['[data-acp-turn-previous]', '[data-acp-turn-next]', '[data-acp-turn-latest]'].map((selector) => inspector.locator(selector));

  await expect(select).toHaveAttribute('data-value', '38');
  await expect(select).toHaveAccessibleName(/第 38 轮 · 问题 38：核对导出面板 · 3 步/);
  expect((await picker.boundingBox())!.height).toBeLessThanOrEqual(34);
  await expect(select.locator('small')).toHaveText('3 步');
  await expect(select.locator('small')).toBeInViewport({ ratio: 1 });
  await expect(list.locator('[data-step]').first()).toBeInViewport({ ratio: 1 });
  await expect(inspector.getByRole('tab')).toHaveCount(2);
  await expect(latest).toHaveCount(0);
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await expectNoSideScroll(inspector);

  // By keyboard: one turn back, then straight to any turn by its number or its question.
  await previous.focus();
  await page.keyboard.press('Enter');
  await expect(select).toHaveAttribute('data-value', '37');
  await expect(list).toContainText('file-37-0.ts');
  await select.press('Enter');
  await page.keyboard.type('问题 5');
  await expect(page.getByRole('option').first()).toContainText('3 步 · 1 失败');
  await page.keyboard.press('Enter');
  await expect(select).toHaveAttribute('data-value', '5');
  await expect(list).toContainText('file-5-0.ts');
  await select.press('Enter');
  await page.keyboard.type('12');
  await page.keyboard.press('Enter');
  await expect(select).toHaveAttribute('data-value', '12');

  // A new turn does not take the reader away; the way back says that it started.
  await expect(latest).toHaveText('回到最新一轮');
  const add = (index: number, seq: number) => page.evaluate(({ timeline, value }) => (window as any).__acpSessionState('a1', { timeline, seq: value }), { timeline: turns(index), value: seq });
  await add(39, 5);
  await expect(latest).toHaveText('有新一轮 · 回到最新');
  await expect(select).toHaveAttribute('data-value', '12');
  await latest.click();
  await expect(select).toHaveAttribute('data-value', '39');
  await expect(latest).toHaveCount(0);

  // Reaching the latest turn by hand follows again.
  await previous.click();
  await next.click();
  await add(40, 6);
  await expect(select).toHaveAttribute('data-value', '40');
});

for (const language of ['zh', 'en'] as const) test(`the question of a turn stays readable at every drawer width, beside counts and subagents (${language})`, async ({ page }) => {
  const question = language === 'zh' ? '把筛选条件写进地址栏，刷新后仍能恢复到同一结果，并补充说明' : 'Write the filters into the address bar so a reload restores the same result';
  const agent = { kind: 'subagent', id: 'sub:child', sessionId: 'child', parent: null, title: '核对', description: null, state: 'completed', stopReason: 'end_turn', summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 't38' };
  const last = [
    { kind: 'message', id: 'u38', role: 'user', text: question, truncated: false, turnId: 't38', subagent: null },
    ...Array.from({ length: 17 }, (_, step) => toolItem(`t38-${step}`, { title: `读取 file-${step}.ts`, toolKind: 'read', status: step === 3 || step === 9 ? 'failed' : 'completed', turnId: 't38' })),
  ];
  const before = [...turns(36), { ...turnItems(37)[0], text: question }, ...turnItems(37, 28).slice(1)];
  const end = [agentMessage('r38', '完成', { turnId: 't38' }), { kind: 'turn', id: 'end38', turnId: 't38', reason: 'end_turn' }];
  await page.addInitScript((value) => localStorage.setItem('cliora:language', value), language);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: [...before, ...last, ...end] as never })] });
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: language === 'zh' ? '工作台' : 'Workbench', exact: true }).click();
  await page.locator('[data-tool="inspector"]').click();
  const inspector = page.locator('[data-acp-inspector]');
  await inspector.getByRole('tab').nth(1).click();
  const picker = inspector.locator('[data-acp-turn-picker]');
  const select = picker.locator('[data-select-trigger]');
  const words = language === 'zh' ? ['第 38 轮', '17 步 · 2 失败'] : ['Turn 38', '17 steps · 2 failed'];
  await expect(select).toHaveAccessibleName(new RegExp(`${words[0]} · .+ · ${words[1]}`));
  const measure = () => select.evaluate((node) => {
    const label = node.querySelector('span:has(> small) > span')!;
    const written = node.querySelector<HTMLElement>('small')!;
    const icons = node.querySelector<HTMLElement>('[data-acp-turn-counts]');
    const counts = icons && icons.getBoundingClientRect().width > 0 ? icons : written;
    const edge = node.getBoundingClientRect();
    const box = counts.getBoundingClientRect();
    return { label: label.clientWidth, cut: label.scrollWidth > label.clientWidth, counts: counts.innerText.replace(/\s+/g, ' ').trim(),
      clear: counts.scrollWidth <= counts.clientWidth && box.left >= label.getBoundingClientRect().right && box.right <= edge.right - 16 };
  });
  const splitter = page.locator('[data-acp-inspector-resizer]');
  for (const subagents of [false, true]) {
    if (subagents) {
      await page.evaluate((timeline) => (window as any).__acpSessionState('a1', { timeline, seq: 5 }), [...before, ...last, agent, ...end]);
      await expect(inspector.locator('[data-acp-steps-subagents-btn]')).toBeVisible();
    }
    for (const density of ['compact', 'standard', 'relaxed']) {
      await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
      // The widest drawer, both sides of each width where the row changes its form, and the narrowest.
      // One drag passes them all; the density does not move the points, so the others see the ends and one between.
      const box = (await splitter.boundingBox())!;
      const right = box.x + box.width / 2 + await widthOf(inspector);
      await page.mouse.move(box.x + box.width / 2, 400);
      await page.mouse.down();
      for (const width of density === 'standard' ? [560, 524, 516, 464, 456, 344, 336, 280] : subagents ? [344, 280] : [524, 280]) {
        await page.mouse.move(right - width, 400);
        await expect.poll(async () => Math.abs(await widthOf(inspector) - width)).toBeLessThanOrEqual(2);
        const seen = await measure();
        const where = `${density} ${width}px${subagents ? ' with subagents' : ''}`;
        expect(!seen.cut || seen.label >= 110, `${where}: ${JSON.stringify(seen)}`).toBe(true);
        expect(seen.clear, where).toBe(true);
        if (width === 280) expect(seen.counts, where).toBe('17 2');
        await expectNoSideScroll(inspector);
      }
      await page.mouse.up();
      // A turn without failures keeps its count in words.
      if (!subagents) {
        await inspector.locator('[data-acp-turn-previous]').click();
        const plain = await measure();
        expect(plain, density).toMatchObject({ counts: language === 'zh' ? '28 步' : '28 steps', clear: true });
        expect(plain.label, density).toBeGreaterThanOrEqual(110);
        await inspector.locator('[data-acp-turn-next]').click();
      }
    }
  }
});

test('step rows are no lower or closer than they were, in every density', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: turns(38) as never })] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  await inspector.getByRole('tab').nth(1).click();
  const rows = inspector.locator('[data-acp-steps-list] > *');
  await expect(rows).toHaveCount(3);
  // 0.4.290 had 38px rows 6px apart whatever the density.
  for (const [density, height, gap] of [['compact', 32, 4], ['standard', 38, 6], ['relaxed', 42, 8]] as const) {
    await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
    const boxes = await rows.evaluateAll((nodes) => nodes.map((node) => { const { top, bottom } = node.getBoundingClientRect(); return { top, bottom }; }));
    boxes.forEach((box, index) => {
      expect(box.bottom - box.top, density).toBeGreaterThanOrEqual(height);
      if (index) expect(box.top - boxes[index - 1].bottom, density).toBeGreaterThanOrEqual(gap);
    });
    await expect(rows.first()).toBeInViewport({ ratio: 1 });
  }
});

test('a single turn has no switcher, and details in the conversation leave the subagent view', async ({ page }) => {
  const subagent = {
    kind: 'subagent', id: 'sub:child', sessionId: 'child', parent: null, title: '样式子任务', description: null, state: 'completed', stopReason: 'end_turn',
    summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 'turn-1',
  };
  await installAcpMock(page, { conversations: [conversation([subagent, edit(PATHS[0], 1, { subagent: 'child' }), edit(PATHS[1], 2)])] });
  await openWorkbench(page);
  const details = page.locator('[data-acp-process-inspect]').first();
  await details.click();
  const inspector = page.locator('[data-acp-inspector]');
  await expect(inspector.locator('[data-acp-steps-inspector="steps"]')).toBeVisible();
  await expect(inspector.locator('[data-acp-turn-picker]')).toHaveCount(0);
  await inspector.locator('[data-acp-steps-subagents-btn]').click();
  await expect(inspector.locator('[data-acp-steps-inspector="subagents"]')).toBeVisible();
  await details.click();
  await expect(inspector.locator('[data-acp-steps-inspector="steps"]')).toBeVisible();
});

for (const language of ['zh', 'en'] as const) {
  test(`a long process keeps its title, counts and time in a 320px split (${language})`, freshPage('uses page.clock'), async ({ page }) => {
    const words = language === 'zh' ? { steps: '129 步', agents: '3 个子任务', failed: '13 个失败' } : { steps: '129 steps', agents: '3 subagents', failed: '13 failed' };
    const agent = (index: number) => ({
      kind: 'subagent', id: `sub:${index}`, sessionId: `child-${index}`, parent: null, title: `核对 ${index}`, description: null, state: 'completed', stopReason: 'end_turn',
      summary: '', cwd: null, additionalDirectories: null, capabilities: [], plan: [], config: [], usage: null, turnId: 'turn-1',
    });
    const last = { title: 'node scripts/collect-orchard-records.mjs --season autumn --format table', toolKind: 'execute', turnId: 'turn-1' };
    const timeline = [
      { kind: 'message', id: 'u1', role: 'user', text: '核对记录', truncated: false, turnId: 'turn-1', subagent: null },
      agent(1), agent(2), agent(3),
      ...Array.from({ length: 128 }, (_, index) => toolItem(`s${index}`, { title: `npm run check -- part-${index}`, toolKind: 'execute', status: index % 10 === 3 ? 'failed' : 'completed', turnId: 'turn-1' })),
      toolItem('last', { ...last, status: 'in_progress' }),
    ];
    await page.clock.install();
    await page.addInitScript((value) => localStorage.setItem('cliora:language', value), language);
    await installAcpMock(page, { conversations: [snapshot({ id: 'a1', directory: 'C:/work', state: 'running', timeline: timeline as never })] });
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: language === 'zh' ? '工作台' : 'Workbench', exact: true }).click();
    const body = page.locator('[data-acp-body="a1"]');
    await body.evaluate((node) => { Object.assign((node as HTMLElement).style, { width: '320px', maxWidth: '320px', flex: 'none' }); });
    const toggle = body.locator('[data-acp-process] button[aria-expanded]').first();
    await expect(toggle).toContainText(words.failed);
    await page.clock.fastForward('01:12:00');

    const check = async (time: RegExp) => {
      await expect(toggle.locator('[data-acp-process-time]')).toHaveText(time);
      for (const word of [words.steps, words.agents, words.failed]) await expect(toggle).toContainText(word);
      const seen = await toggle.evaluate((node) => {
        const log = node.closest<HTMLElement>('[role="log"]')!;
        const edge = log.getBoundingClientRect();
        const title = node.querySelector<HTMLElement>('[class*="processTitle"]')!;
        const inside = (item: Element) => { const box = item.getBoundingClientRect(); return box.width > 0 && box.left >= edge.left - 0.5 && box.right <= edge.right + 0.5; };
        return {
          width: node.closest('[data-acp-body]')!.getBoundingClientRect().width, title: title.getBoundingClientRect().width, whole: title.scrollWidth <= title.clientWidth + 1,
          inside: [title, ...node.querySelectorAll('[data-acp-process-subagents], [data-acp-process-failed], [data-acp-process-time]')].every(inside),
          sideways: log.scrollWidth > log.clientWidth,
        };
      });
      expect(seen).toMatchObject({ width: 320, inside: true, sideways: false });
      return seen;
    };
    // A command has room for its first words, an ended turn says its steps whole.
    expect((await check(/^1h 12m( \d+s)?$/)).title).toBeGreaterThan(100);
    await page.evaluate(() => {
      const host = window as any;
      const conversation = host.__acpTest.conversations.find((item: any) => item.id === 'a1');
      const items = conversation.timeline.map((item: any) => (item.id === 'tool:last' ? { ...item, status: 'completed' } : item));
      host.__acpSessionState('a1', { state: 'ready', timeline: [...items, { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' }], seq: 11 });
    });
    await expect(body.locator('[data-acp-process]').first()).toHaveAttribute('data-state', 'ended');
    expect((await check(/^1h 12m$/)).whole).toBe(true);
  });
}
