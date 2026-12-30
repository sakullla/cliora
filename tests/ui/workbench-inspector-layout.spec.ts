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
  const revert = list.locator('[data-acp-checkpoint-revert-file]').first();
  await page.mouse.move(0, 0);
  await expect(revert).toHaveCSS('opacity', '0');
  await first.hover();
  await expect(revert).toHaveCSS('opacity', '1');
  await page.mouse.move(0, 0);
  await first.focus();
  await page.keyboard.press('Tab');
  await expect(revert).toBeFocused();
  await expect(revert).toHaveCSS('opacity', '1');
  expect(await rowBoxes(list, names)).toEqual(rows);

  await inspector.getByRole('searchbox').fill('minimax_code');
  await expect(list.locator(':scope > *')).toHaveCount(4);
  await list.locator('button').first().click();
  await expect(inspector).toHaveAttribute('data-mode', 'diff');
});

const PATCH = [
  "apply_patch <<'PATCH'", '*** Begin Patch', '*** Update File: C:/work/src/export/ExportPanel.tsx', '@@ export function ExportPanel()',
  ...Array.from({ length: 30 }, (_, index) => `+  const step${index} = useExportStep(${index}, { signal });`),
  '*** Update File: C:/work/src/export/exportQueue.ts', '@@', '-  await Promise.all(jobs);', '+  await run(jobs);', '*** End Patch', 'PATCH',
].join('\n');

/** 17 steps, 2 of them failed; the last one is a patch whose title the host cut. */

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

test('step rows keep the row height and a gap in every density', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 });
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', directory: 'C:/work', timeline: turns(38) as never })] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  await inspector.getByRole('tab').nth(1).click();
  const rows = inspector.locator('[data-acp-steps-list] > *');
  await expect(rows).toHaveCount(3);
  for (const [density, height, gap] of [['compact', 30, 2], ['standard', 34, 4], ['relaxed', 38, 6]] as const) {
    await page.evaluate((value) => { document.documentElement.dataset.density = value; }, density);
    const boxes = await rows.evaluateAll((nodes) => nodes.map((node) => { const { top, bottom } = node.getBoundingClientRect(); return { top, bottom }; }));
    boxes.forEach((box, index) => {
      expect(box.bottom - box.top, density).toBeGreaterThanOrEqual(height);
      if (index) expect(box.top - boxes[index - 1].bottom, density).toBeGreaterThanOrEqual(gap);
    });
    await expect(rows.first()).toBeInViewport({ ratio: 1 });
  }
});

test('the steps drawer filters failures, keeps focus while browsing and shows folded host access', async ({ page }) => {
  const failures = new Set([5, 11]);
  const calls = Array.from({ length: 17 }, (_, index) => toolItem(`cmd-${index}`, {
    status: failures.has(index) ? 'failed' : 'completed',
    toolKind: 'execute',
    title: `npm test -- export-${index}`,
    locations: [{ path: `C:/work/tasks/ExportPanel${index}.tsx`, line: 8 }],
    rawInput: 'not-a-step-title',
    content: [{ type: 'text', text: 'not-a-step-title' }],
  }));
  const access = {
    id: 'accessed', kind: 'access', accessKind: 'read', path: 'C:/work/README.md', detail: null,
    decision: 'inside', turnId: 'turn-1', requestId: null, subagent: null, userPath: null, diff: null,
  };
  await installAcpMock(page, { conversations: [conversation([...calls, access])] });
  const inspector = await openInspector(page);
  await narrowTo280(page, inspector);
  await inspector.getByRole('tab').nth(1).click();
  const search = inspector.getByRole('searchbox', { name: '搜索本轮步骤' });
  const filter = inspector.getByRole('button', { name: '只看失败步骤（2）' });
  const rows = inspector.locator('[data-inspector-step]');
  const toggles = rows.locator('[data-step] > button[aria-expanded]');
  await expect(rows).toHaveCount(18);
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(2);
  await expect(toggles.first()).toContainText('export-5');
  await search.press('ArrowDown');
  await expect(toggles.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(toggles.last()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(toggles.last()).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(toggles.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.fill('npm TEST -- export-5');
  await expect(rows).toHaveCount(1);
  await expect(rows.locator('mark').first()).toHaveText('npm test -- export-5');
  await search.press('Escape');
  await expect(rows).toHaveCount(2);
  await search.press('Escape');
  await expect(rows).toHaveCount(18);
  await search.fill('ExportPanel11.tsx');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('export-11');
  await search.fill('not-a-step-title');
  await expect(rows).toHaveCount(0);
  await inspector.getByRole('button', { name: '显示全部步骤' }).click();
  await expect(search).toBeFocused();
  await search.fill('readme');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('README.md');
  await search.press('Enter');
  await expect(rows).toBeFocused();
  await expectNoSideScroll(inspector);
  await page.keyboard.press('Enter');
  await expect(page.locator('[role=log] [data-item-id=accessed]')).toBeInViewport();
});
