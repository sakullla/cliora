import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';

/**
 * ADR-8 (R11): the Diff page toolbar keeps three groups on one row — the file
 * (start), scope and file stepping (center), actions (end). When the drawer is
 * narrow, the secondary actions move into a "⋯" menu and stay usable there. The
 * file list shows each file on two lines with a colored dot and a status letter.
 * The host is the synthetic mock; this covers Cliora's own layout and wiring.
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);

const BASE = 'line 1\nline 2\nline 3\nline 4\n';
const CURRENT = 'line 1\nline 2 edited\nline 3\nline 4\n';

const userMessage = (id: string, text: string, turnId = 'turn-1') => ({
  kind: 'message' as const, id, role: 'user' as const, text, truncated: false, turnId, subagent: null,
});

function timeline() {
  return [
    userMessage('u1', '修改三个文件'),
    toolItem('edit-1', {
      title: 'Edit src/features/sessions/acp/AcpDiffDrawer.tsx',
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'src/features/sessions/acp/AcpDiffDrawer.tsx', oldText: BASE, newText: CURRENT, truncated: false }],
    }),
    toolItem('edit-2', {
      title: 'Create docs/notes.md',
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'docs/notes.md', oldText: null, newText: '# notes\n', truncated: false }],
    }),
    toolItem('edit-3', {
      title: 'Edit README.md',
      toolKind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'README.md', oldText: 'a\n', newText: 'b\n', truncated: false }],
    }),
    agentMessage('m1', '已修改三个文件。'),
    { kind: 'turn' as const, id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' as const },
  ];
}

const checkpoints = {
  available: true,
  reason: null,
  items: [{
    turnId: 'turn-1',
    promptPreview: '修改三个文件',
    createdAtMs: 1700000000000,
    changedFiles: 3,
    paths: ['src/features/sessions/acp/AcpDiffDrawer.tsx', 'docs/notes.md', 'README.md'],
  }],
};

async function install(page: Page, theme: 'light' | 'dark' = 'light') {
  await installAcpMock(page, {
    theme,
    interaction: 'acp',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work/repo', timeline: timeline() as never })],
    checkpoints: { a1: checkpoints },
    reviewFiles: {
      'src/features/sessions/acp/AcpDiffDrawer.tsx': { baseText: BASE, currentText: CURRENT },
      'docs/notes.md': { baseText: null, currentText: '# notes\n' },
      'README.md': { baseText: 'a\n', currentText: 'b\n' },
    },
    worktreeChanges: {
      a1: {
        available: true,
        reason: null,
        branch: 'feat/a-rather-long-branch-name-for-the-toolbar',
        truncated: false,
        files: [{ path: 'README.md', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 1, deletions: 1 }],
      },
    },
    worktreeDiffs: {
      'README.md': { path: 'README.md', oldPath: null, change: 'modify', oldText: 'a\n', newText: 'b\n', isBinary: false, truncated: false },
    },
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
}

async function openDrawer(page: Page) {
  const inspector = panelOf(page).locator('[data-acp-inspector]');
  if (!await inspector.isVisible()) await page.locator('[data-tool="inspector"]').click();
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator('[data-acp-inspector-file="src/features/sessions/acp/AcpDiffDrawer.tsx"]').first().click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await page.mouse.move(1, 1);
  return drawer;
}

/** Every toolbar child sits on one row inside the toolbar, and nothing scrolls sideways. */
async function expectSingleRowToolbar(page: Page, toolbar: Locator, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: page overflow`).toBeLessThanOrEqual(1);
  const facts = await toolbar.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const groups = Array.from(node.querySelectorAll<HTMLElement>(':scope > [data-acp-diff-toolbar-group]')).map((group) => {
      const rect = group.getBoundingClientRect();
      return { name: group.dataset.acpDiffToolbarGroup, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width };
    });
    const controls = Array.from(node.querySelectorAll<HTMLElement>('[data-acp-diff-toolbar-group="center"] button, [data-acp-diff-toolbar-group="end"] button'))
      .filter((item) => item.offsetParent !== null && !item.closest('[role="menu"]'))
      .map((item) => {
        const rect = item.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
      });
    return { box: { top: box.top, bottom: box.bottom, left: box.left, right: box.right }, groups, controls, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  expect(facts.scrollWidth - facts.clientWidth, `${label}: toolbar scroll`).toBeLessThanOrEqual(1);
  // One row: every group's vertical range overlaps the others.
  const centers = facts.groups.map((group) => (group.top + group.bottom) / 2);
  for (const center of centers) expect(Math.abs(center - centers[0]), `${label}: groups share a row`).toBeLessThanOrEqual(4);
  for (let index = 1; index < facts.groups.length; index += 1) {
    expect(facts.groups[index].left, `${label}: group order`).toBeGreaterThanOrEqual(facts.groups[index - 1].right - 1);
  }
  // No control overlaps the next one, so nothing is drawn over a clipped neighbor.
  const sorted = [...facts.controls].sort((a, b) => a.left - b.left);
  for (let index = 1; index < sorted.length; index += 1) {
    expect(sorted[index].left, `${label}: controls overlap`).toBeGreaterThanOrEqual(sorted[index - 1].right - 1);
  }
  for (const control of facts.controls) {
    expect(control.left, `${label}: control left`).toBeGreaterThanOrEqual(facts.box.left - 1);
    expect(control.right, `${label}: control right`).toBeLessThanOrEqual(facts.box.right + 1);
    expect(Math.abs((control.top + control.bottom) / 2 - centers[0]), `${label}: control on the row`).toBeLessThanOrEqual(6);
  }
  return facts;
}

for (const theme of ['light', 'dark'] as const) {
  test(`at 1360px the Diff toolbar keeps start, center and end groups on one row with every action inline (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 820 });
    await install(page, theme);
    const drawer = await openDrawer(page);
    const toolbar = drawer.locator('[data-acp-diff-toolbar]');

    await expect(toolbar.locator('[data-acp-diff-toolbar-group]')).toHaveCount(3);
    await expect(toolbar.locator('[data-acp-diff-toolbar-group="center"] [data-acp-diff-drawer-scope]')).not.toHaveCount(0);
    await expect(toolbar.locator('[data-acp-diff-drawer-counter]')).toHaveText('1 / 3');
    // Wide: the secondary actions are buttons in the bar and there is no "⋯".
    await expect(toolbar).not.toHaveAttribute('data-compact', /.*/);
    await expect(toolbar.locator('[data-acp-diff-drawer-more]')).toHaveCount(0);
    await expect(toolbar.locator('[data-acp-diff-drawer-revert-file]')).toBeVisible();
    await expect(toolbar.locator('[data-acp-diff-drawer-locate]')).toBeVisible();
    await expectSingleRowToolbar(page, toolbar, `1360 ${theme}`);

    // File name on top, folder below it.
    const path = toolbar.locator('[data-acp-diff-toolbar-path]');
    await expect(path).toContainText('AcpDiffDrawer.tsx');
    // The file group keeps room for the name instead of being squeezed away.
    expect((await path.boundingBox())!.width).toBeGreaterThanOrEqual(100);
    const [nameBox, folderBox] = await path.evaluate((node) => Array.from(node.children).map((child) => {
      const rect = child.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    }));
    expect(folderBox.top).toBeGreaterThanOrEqual(nameBox.bottom - 2);

    // File list: two lines per file and a status letter beside the dot.
    const list = drawer.locator('[role="listbox"]');
    await expect(list.locator('[data-acp-diff-drawer-file="docs/notes.md"] [data-acp-diff-file-status]')).toHaveText('A');
    await expect(list.locator('[data-acp-diff-drawer-file="README.md"] [data-acp-diff-file-status]')).toHaveText('M');
    const rows = await list.locator('[data-acp-diff-drawer-file="src/features/sessions/acp/AcpDiffDrawer.tsx"]').evaluate((node) => Array.from(node.children)
      .filter((child) => !(child as HTMLElement).className.includes('srOnly'))
      .map((child) => child.getBoundingClientRect().top));
    expect(rows.length).toBe(2);
    expect(rows[1]).toBeGreaterThan(rows[0] + 6);
  });
}

test('at 720px the Diff toolbar stays on one row and the secondary actions work from the "⋯" menu', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 720 });
  await install(page);
  const drawer = await openDrawer(page);
  const toolbar = drawer.locator('[data-acp-diff-toolbar]');

  await expect(toolbar).toHaveAttribute('data-compact', 'true');
  await expectSingleRowToolbar(page, toolbar, '720 closed');
  // The bar keeps navigation, locate and close; the secondary actions are not in the bar.
  await expect(toolbar.locator('[data-acp-diff-drawer-close]')).toBeVisible();
  await expect(toolbar.locator('[data-acp-diff-drawer-locate]')).toBeVisible();
  await expect(toolbar.locator('[data-acp-diff-drawer-revert-file]')).toHaveCount(0);

  const more = toolbar.locator('[data-acp-diff-drawer-more]');
  await expect(more).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  const menu = toolbar.locator('[data-acp-diff-drawer-more-menu]');
  await expect(menu).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  const items = menu.getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await expect(menu.locator('[data-acp-diff-more-item="revert-file"]')).toBeVisible();
  // The scope-wide keep/reject leave the crowded heading for the menu.
  await expect(menu.locator('[data-acp-diff-more-item="scope-keep"]')).toBeVisible();
  await expect(toolbar.locator('[data-acp-diff-scope-actions]')).toHaveCount(0);
  await expectSingleRowToolbar(page, toolbar, '720 menu open');
  expect((await toolbar.locator('[data-acp-diff-toolbar-path]').boundingBox())!.width).toBeGreaterThanOrEqual(70);
  // The menu stays inside the viewport.
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(720);

  // Esc closes the menu only, not the Diff page, and returns focus to "⋯".
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(more).toBeFocused();

  // A menu item runs its action: revert file opens the checkpoint preview.
  await more.click();
  await menu.locator('[data-acp-diff-more-item="revert-file"]').click();
  await expect(menu).toHaveCount(0);
  const dialog = page.locator('[data-acp-checkpoint-dialog]');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect((await testState(page)).reverts).toEqual([]);

  // A click outside closes the menu.
  await more.click();
  await expect(menu).toBeVisible();
  await drawer.locator('[data-acp-diff-content]').click({ position: { x: 4, y: 4 } });
  await expect(menu).toHaveCount(0);

  // Switching to the worktree scope keeps the row: refresh stays in the bar.
  await toolbar.locator('[data-acp-diff-drawer-scope="worktree"]').click();
  await expect(toolbar.locator('[data-acp-worktree-refresh]')).toBeVisible();
  await expectSingleRowToolbar(page, toolbar, '720 worktree');
});

const LONG_PATH = 'src/features/sessions/acp/components/review/AcpDiffDrawerToolbarOverflowRegressionFixture.tsx';

/** Two files, one with a long name, as in the Inspector review that found the medium-width clipping. */
async function installLongName(page: Page) {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [snapshot({
      id: 'a1',
      directory: 'C:/work/repo',
      timeline: [
        userMessage('u1', '修改两个文件'),
        toolItem('edit-1', {
          title: `Edit ${LONG_PATH}`,
          toolKind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: LONG_PATH, oldText: BASE, newText: CURRENT, truncated: false }],
        }),
        toolItem('edit-2', {
          title: 'Edit README.md',
          toolKind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: 'README.md', oldText: 'a\n', newText: 'b\n', truncated: false }],
        }),
        agentMessage('m1', '已修改两个文件。'),
        { kind: 'turn' as const, id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' as const },
      ] as never,
    })],
    checkpoints: {
      a1: {
        available: true,
        reason: null,
        items: [{ turnId: 'turn-1', promptPreview: '修改两个文件', createdAtMs: 1700000000000, changedFiles: 2, paths: [LONG_PATH, 'README.md'] }],
      },
    },
    reviewFiles: {
      [LONG_PATH]: { baseText: BASE, currentText: CURRENT },
      'README.md': { baseText: 'a\n', currentText: 'b\n' },
    },
  });
  await openWorkbench(page);
  await expect(panelOf(page)).toBeVisible();
}

type Box = { left: number; right: number; top: number; bottom: number };
const boxInside = (inner: Box, outer: Box) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1
  && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;

/**
 * Medium widths (between the "⋯" fold and the labeled layout) used to clip the scope
 * review actions and the status chip inside the start group instead of folding them.
 */
test('across medium widths the hovered Diff toolbar keeps keep/reject all and the status chip reachable and unclipped', async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 820 });
  await installLongName(page);
  const inspector = panelOf(page).locator('[data-acp-inspector]');
  if (!await inspector.isVisible()) await page.locator('[data-tool="inspector"]').click();
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await inspector.locator(`[data-acp-inspector-file="${LONG_PATH}"]`).first().click();
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  const toolbar = drawer.locator('[data-acp-diff-toolbar]');
  await expect(toolbar.locator('[data-acp-diff-toolbar-path]')).toContainText('AcpDiffDrawerToolbarOverflowRegressionFixture.tsx');
  await expect(toolbar.locator('[data-acp-diff-drawer-counter]')).toHaveText('1 / 2');

  for (const width of [960, 1060, 1140, 1240, 1360]) {
    const label = `${width}px`;
    await page.setViewportSize({ width, height: 820 });
    await expect.poll(() => drawer.evaluate((node) => Math.round(node.getBoundingClientRect().width)), { message: `${label}: drawer settles` })
      .toBeLessThan(width);
    await toolbar.hover({ position: { x: 4, y: 4 } });
    await expectSingleRowToolbar(page, toolbar, label);

    const facts = await toolbar.evaluate((node) => {
      const rect = (el: Element) => {
        const value = el.getBoundingClientRect();
        return { left: value.left, right: value.right, top: value.top, bottom: value.bottom };
      };
      const visible = (el: HTMLElement) => {
        const value = el.getBoundingClientRect();
        return value.width > 0 && value.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const groups = Array.from(node.querySelectorAll<HTMLElement>(':scope > [data-acp-diff-toolbar-group]')).map((group) => ({
        name: group.dataset.acpDiffToolbarGroup ?? '',
        box: rect(group),
        controls: Array.from(group.querySelectorAll<HTMLElement>('button, [data-acp-diff-toolbar-status]'))
          .filter((item) => !item.closest('[role="menu"]') && visible(item))
          .map((item) => ({ name: item.getAttribute('aria-label') || item.textContent?.trim() || item.tagName, box: rect(item) })),
      }));
      const inline = (selector: string) => {
        const el = node.querySelector<HTMLElement>(selector);
        return el && !el.closest('[role="menu"]') && visible(el) ? rect(el) : null;
      };
      return {
        toolbar: rect(node),
        groups,
        chip: inline('[data-acp-diff-toolbar-status]'),
        keep: inline('[data-acp-diff-scope-keep]'),
        reject: inline('[data-acp-diff-scope-reject]'),
      };
    });

    // No visible control is cut by its own group (or by the toolbar).
    for (const group of facts.groups) {
      for (const control of group.controls) {
        expect(boxInside(control.box, group.box), `${label}: ${control.name} inside ${group.name} group`).toBe(true);
        expect(boxInside(control.box, facts.toolbar), `${label}: ${control.name} inside the toolbar`).toBe(true);
      }
    }
    const start = facts.groups.find((group) => group.name === 'start')!;
    // The status chip always stays in the start group, whole.
    expect(facts.chip, `${label}: status chip shown`).not.toBeNull();
    expect(boxInside(facts.chip!, start.box), `${label}: status chip inside the start group`).toBe(true);
    await expect(toolbar.locator('[data-acp-diff-toolbar-status]')).toHaveText('修改');

    if (facts.keep) {
      // Inline: both buttons whole inside the start group and the toolbar.
      expect(facts.reject, `${label}: reject all inline with keep all`).not.toBeNull();
      for (const box of [facts.keep, facts.reject!]) {
        expect(boxInside(box, start.box), `${label}: scope action inside the start group`).toBe(true);
        expect(boxInside(box, facts.toolbar), `${label}: scope action inside the toolbar`).toBe(true);
      }
      await expect(toolbar.locator('[data-acp-diff-scope-keep]')).toHaveText('保留全部');
      await expect(toolbar.locator('[data-acp-diff-scope-reject]')).toHaveText('拒绝全部');
    } else {
      // Folded: both are reachable from the "⋯" menu.
      const more = toolbar.locator('[data-acp-diff-drawer-more]');
      await expect(more, `${label}: "⋯" offered when the scope actions fold`).toBeVisible();
      await more.click();
      const menu = toolbar.locator('[data-acp-diff-drawer-more-menu]');
      await expect(menu.locator('[data-acp-diff-more-item="scope-keep"]')).toHaveText('保留全部');
      await expect(menu.locator('[data-acp-diff-more-item="scope-reject"]')).toHaveText('拒绝全部');
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
    }
  }
});
