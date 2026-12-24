import { expect, test } from './sharedPage';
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
