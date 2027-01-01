import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installDesktopFeatureStubs } from './fixtures';

type Inspection = {
  managed: boolean; worktreePath: string; mainCheckout: string; branch: string; missing: boolean; otherRunningSessions: string[];
  dirtyFiles: string[]; unmergedCommits: string[]; cleanAndMerged: boolean; detail: null;
};
type TestWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
  __acpTest: { prompts: string[][]; closes: string[] };
  __acpSessionState: (id: string, patch: Record<string, unknown>) => void;
  __featureStubState: { compareGroups: Map<string, unknown> };
  __compare: {
    trees: Record<string, Partial<Inspection>>; removed: unknown[][]; inspected: string[]; failing: string[];
    hold: string; release: Array<() => void>; diffs: string[][];
  };
};

const NAMES = ['a', 'b', 'c', 'd'];
const LABELS = ['Codex · 5.2', 'Claude Code', 'Gemini CLI', 'Codex 终端'];
const REPLY = '已为登录接口加入限流。\n\n- 每个账号每分钟最多 5 次\n- 超出后返回 `429`，并写明重试时间\n\n单元测试覆盖了边界与恢复。';

function talk(id: string, extra: Record<string, unknown> = {}) {
  return snapshot({ id, state: 'ready', lastTurnReason: 'end_turn', directory: '/repo/' + id, info: { title: '会话 ' + id, updatedAt: null, usage: null }, timeline: [agentMessage('m-' + id, REPLY)], ...extra } as Parameters<typeof snapshot>[0]);
}

function candidate(id: string, index: number, extra: Record<string, unknown> = {}) {
  return {
    id, sessionId: id, label: LABELS[index], toolId: index === 1 ? 'claude_code' : 'codex', mode: 'normal', interaction: 'acp', launchError: null,
    branch: 'cliora/' + id, worktreePath: '/repo/' + id, startedAt: 1, finishedAt: 125000, ...extra,
  };
}

/** `sessions` are the conversations that are still open. */
async function open(page: Page, count: number, options: {
  sessions?: ReturnType<typeof snapshot>[]; adopted?: string | null; extra?: Record<string, Record<string, unknown>>; size?: { width: number; height: number };
} = {}) {
  const ids = NAMES.slice(0, count);
  await installAcpMock(page, { conversations: options.sessions ?? ids.map((id) => talk(id)) });
  await installDesktopFeatureStubs(page, { compareGroups: [{
    id: 'cmp', title: '登录限流', repositoryRoot: '/repo', adoptedCandidateId: options.adopted ?? null, createdAt: 1, updatedAt: 1,
    data: { prompt: '为登录接口加入限流，并补充单元测试', baseRef: 'origin/main', candidates: ids.map((id, index) => candidate(id, index, options.extra?.[id])) },
  }] });
  await page.addInitScript(() => {
    const target = window as unknown as TestWindow;
    const original = target.__TAURI_INTERNALS__.invoke;
    const state = target.__compare = { trees: {}, removed: [], inspected: [], failing: [], hold: '', release: [], diffs: [] };
    target.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      const path = String(args.path ?? '');
      const hold = () => state.hold === command ? new Promise<void>((resolve) => { (state.release as Array<() => void>).push(resolve); }) : null;
      if (command === 'acp_worktree_changes' || command === 'workspace_git_changes') {
        const file = (name: string, additions: number) => ({ path: name, oldPath: null, status: 'modify', staged: false, unstaged: true, additions, deletions: 4 });
        return { available: true, reason: null, branch: 'b', truncated: false, files: [file('src/login.ts', 38), file(`src/${String(args.sessionId ?? args.directory).slice(-1)}.ts`, 12)] };
      }
      if (command === 'workspace_compare_file_diff') {
        (state.diffs as string[][]).push([String(args.leftDirectory), String(args.rightDirectory), path]);
        return { path, oldPath: null, change: 'modify', oldText: 'const limit = 5;\n', newText: 'const limit = 10;\n', isBinary: false, truncated: false };
      }
      if (command === 'inspect_worktree_cleanup') {
        (state.inspected as string[]).push(path);
        await hold();
        return {
          managed: true, worktreePath: path, mainCheckout: '/repo', branch: 'cliora/' + path.slice(-1), missing: false, otherRunningSessions: [],
          dirtyFiles: [], unmergedCommits: [], cleanAndMerged: true, detail: null, ...(state.trees as Record<string, object>)[path],
        };
      }
      if (command === 'cleanup_worktree') {
        await hold();
        if ((state.failing as string[]).includes(path)) throw { message: 'Git 无法删除工作树' };
        (state.removed as unknown[][]).push([path, args.confirm, args.expected]);
        return { removed: true, needsConfirmation: false, detail: '' };
      }
      if (command === 'twiglane_start_review') {
        if ((state.failing as string[]).includes('review')) throw { code: 'not_installed', message: 'refused' };
        return { reviewId: 'r1', sessionId: args.sessionId, worktreePath: '/repo/a', baseline: null, status: 'opening', reason: null, outcome: null, headOid: null, createdAt: Date.now() };
      }
      if (command === 'acp_prompt') await hold();
      return original(command, args);
    };
  });
  await page.setViewportSize(options.size ?? { width: 1360, height: 860 });
  await openWorkbench(page);
  await page.locator('[data-compare-group-summary="cmp"]').click();
  await expect(workspace(page)).toBeVisible();
}

const workspace = (page: Page) => page.locator('[data-compare-workspace]');
const column = (page: Page, id: string) => page.locator(`[data-compare-column="${id}"]`);
const row = (page: Page, id: string) => page.locator(`[data-compare-cleanup-row="${id}"]`);
const input = (page: Page) => page.locator('[data-compare-broadcast-input]');
const submit = (page: Page) => page.locator('[data-compare-cleanup-submit]');
const state = <T>(page: Page, read: (value: TestWindow['__compare']) => T) => page.evaluate(`(${read.toString()})(window.__compare)`) as Promise<T>;
const change = (page: Page, patch: Partial<TestWindow['__compare']>) => page.evaluate((next) => { Object.assign((window as unknown as TestWindow).__compare, next); }, patch);
const release = (page: Page) => page.evaluate(() => {
  const value = (window as unknown as TestWindow).__compare;
  value.hold = '';
  value.release.splice(0).forEach((done) => done());
});
const prompts = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).__acpTest.prompts);

/** Filled buttons anywhere in the window, however they are written. */
async function expectOneMainButton(page: Page, most = 1) {
  const filled = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    const colors = ['--accent', '--danger'].map((name) => { probe.style.background = `var(${name})`; return getComputedStyle(probe).backgroundColor; });
    probe.remove();
    return [...document.querySelectorAll<HTMLElement>('button')]
      .filter((item) => item.checkVisibility() && colors.includes(getComputedStyle(item).backgroundColor)).map((item) => item.textContent);
  });
  expect(filled.length, filled.join(', ')).toBeLessThanOrEqual(most);
  return filled;
}
async function expectNoOverflow(page: Page) {
  const wide = await workspace(page).evaluate((root) => [root, ...root.querySelectorAll('*')]
    .filter((item) => item.checkVisibility() && item.scrollWidth > item.clientWidth + 1 && /auto|visible/.test(getComputedStyle(item).overflowX) && getComputedStyle(item).display !== 'inline')
    .map((item) => item.className + ':' + item.textContent?.slice(0, 30)));
  expect(wide).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const count of [2, 4]) {
  test(`${count} candidates stand beside each other at 1360 and one at a time at 720`, async ({ page }) => {
    await open(page, count, { extra: { d: { interaction: 'terminal' } } });
    const columns = page.locator('[data-compare-column]:visible');
    await expect(columns).toHaveCount(count);
    const boxes = await columns.evaluateAll((items) => items.map((item) => item.getBoundingClientRect()).map(({ top, width }) => [top, width]));
    expect(new Set(boxes.map(([top]) => top)).size).toBe(1);
    for (const [, width] of boxes) expect(width).toBeGreaterThan(200);
    await expect(column(page, 'a').locator('[data-compare-files-count]')).toHaveText('2 个改动文件');
    await expect(column(page, 'a').locator('[data-compare-reply]')).toContainText('每个账号每分钟最多 5 次');
    await expect(column(page, 'a').locator('[data-compare-reply]')).not.toContainText('最后回复');
    await expectNoOverflow(page);
    expect(await expectOneMainButton(page)).toEqual(['发送追问']);

    await page.setViewportSize({ width: 720, height: 860 });
    await expect(columns).toHaveCount(1);
    await expect(column(page, 'a')).toBeVisible();
    await workspace(page).getByRole('radio', { name: LABELS[1] }).click();
    await expect(column(page, 'b')).toBeVisible();
    await expect(columns).toHaveCount(1);
    await expectNoOverflow(page);
    await expectOneMainButton(page);

    await page.locator('[data-compare-adopt="b"]').click();
    await expect(page.locator('[data-compare-adopted-chain]')).toBeVisible();
    await expect(page.locator('[data-compare-cleanup-open]')).toBeVisible();
    // Cleanup details stay folded behind the trigger so candidate columns remain in view.
    await expect(row(page, 'a')).toHaveCount(0);
    await expectNoOverflow(page);
    expect(await expectOneMainButton(page)).toEqual(['交给 Twiglane 审阅']);
    await page.setViewportSize({ width: 1360, height: 860 });
    await expect(columns).toHaveCount(count);
    const barHeight = (await page.locator('[data-compare-adopted-chain]').boundingBox())!.height;
    expect(barHeight).toBeLessThan(80);
    await expectNoOverflow(page);
    await expectOneMainButton(page);
    await page.locator('[data-compare-cleanup-open]').click();
    await expect(row(page, 'a')).toBeVisible();
    await expectOneMainButton(page);
    await page.keyboard.press('Escape');
    await expect(row(page, 'a')).toHaveCount(0);
    await expect(page.locator('[data-compare-cleanup-open]')).toBeFocused();
  });
}

test('the last command needs an exit code, and a terminal shows no guesses', async ({ page }) => {
  const command = (id: string, text: string) => toolItem(id, { title: 'npm test', toolKind: 'execute', status: 'completed', content: [{ type: 'text', text, truncated: false }] });
  await open(page, 4, {
    sessions: [
      talk('a', { timeline: [agentMessage('m', REPLY), command('c1', 'Exit code: 1')] }),
      talk('b', { timeline: [command('c2', 'Exit code: 0'), command('c3', 'All 12 tests passed'), agentMessage('m', 'Done')] }),
      talk('c', { state: 'running', timeline: [] }), talk('d'),
    ],
    extra: { d: { interaction: 'terminal' } },
  });
  await expect(column(page, 'a').locator('[data-compare-command="1"]')).toContainText('npm test');
  await expect(column(page, 'b').locator('[data-compare-command]')).toHaveCount(0);
  await expect(column(page, 'b')).toContainText('Done');
  await expect(column(page, 'c').locator('[data-status="running"]')).toBeVisible();
  await expect(column(page, 'c').locator('[data-compare-command]')).toHaveCount(0);
  await expect(column(page, 'd')).toContainText('终端会话读不到回复');
  await expect(column(page, 'd')).not.toContainText('每个账号');
  await page.evaluate(() => (window as unknown as TestWindow).__acpSessionState('c', { seq: 9, state: 'ready', lastTurnReason: 'end_turn', timeline: [{ kind: 'message', id: 'late', role: 'agent', text: 'Arrived later', truncated: false, turnId: 't', subagent: null }] }));
  await expect(column(page, 'c')).toContainText('Arrived later');
});

test('the draft of each comparison survives leaving, and a message on its way is not sent twice', async ({ page }) => {
  await open(page, 2);
  await input(page).fill('补充边界测试');
  await page.locator('[data-compare-broadcast-target="b"]').uncheck();
  await page.locator('[data-session-id="a"]').first().click();
  await expect(workspace(page)).toHaveCount(0);
  await page.locator('[data-compare-group-summary="cmp"]').click();
  await expect(input(page)).toHaveValue('补充边界测试');
  await expect(page.locator('[data-compare-broadcast-target="b"]')).not.toBeChecked();
  await page.locator('[data-compare-broadcast-target="b"]').check();

  await change(page, { hold: 'acp_prompt' });
  await input(page).press('Enter');
  await expect.poll(() => state(page, (value) => value.release.length)).toBe(2);
  await page.locator('[data-session-id="a"]').first().click();
  await page.locator('[data-compare-group-summary="cmp"]').click();
  await expect(page.locator('[data-compare-broadcast-send]')).toBeDisabled();
  await input(page).press('Enter');
  await input(page).fill('补充边界测试，再检查文案');
  await release(page);
  await expect(page.locator('[data-compare-broadcast-status]')).toContainText('2');
  await expect(input(page)).toHaveValue('，再检查文案');
  expect((await prompts(page)).sort()).toEqual([['a', '补充边界测试'], ['b', '补充边界测试']]);
});

test('the cleanup lists what goes, inspects again, and one failure touches nothing else', async ({ page }) => {
  await open(page, 4, { adopted: 'a' });
  await expect(row(page, 'b')).toHaveCount(0);
  await page.locator('[data-compare-cleanup-open]').click();
  await change(page, { trees: {
    '/repo/b': { dirtyFiles: ['M src/login.ts', '?? notes.md'], unmergedCommits: ['def5678 limit logins'], cleanAndMerged: false },
    '/repo/d': { otherRunningSessions: ['d'], cleanAndMerged: false },
  } });
  await page.locator('[data-compare-check-again]').click();
  await expect(row(page, 'a')).toHaveCount(0);
  for (const text of ['/repo/b', 'cliora/b', 'src/login.ts', 'notes.md', 'limit logins']) await expect(row(page, 'b')).toContainText(text);
  await expect(row(page, 'c')).toContainText('没有未提交的改动或未合并的提交');
  await expect(row(page, 'd').getByRole('checkbox')).toBeDisabled();
  await expect(submit(page)).toHaveText('删除所选 2 个工作树');

  // Unsaved work needs its own consent, for the whole selection.
  await submit(page).click();
  await expect(page.locator('[data-compare-cleanup-error]')).toContainText('Claude Code');
  expect(await state(page, (value) => value.removed)).toEqual([]);

  // The consent does not cover a file that came later; the clean one still goes.
  await page.locator('[data-compare-confirm-dirty="b"]').check();
  await change(page, { trees: { '/repo/b': { dirtyFiles: ['M src/login.ts', '?? notes.md', '?? later.md'], unmergedCommits: ['def5678 limit logins'], cleanAndMerged: false }, '/repo/d': { otherRunningSessions: ['d'], cleanAndMerged: false } } });
  await submit(page).click();
  await expect(page.locator('[data-compare-cleanup-item-error="b"]')).toContainText('已变化');
  await expect(row(page, 'b')).toContainText('later.md');
  await expect(page.locator('[data-compare-confirm-dirty="b"]')).not.toBeChecked();
  await expect(page.locator('[data-compare-cleanup-done]')).toContainText('Gemini CLI');
  expect(await state(page, (value) => value.removed)).toEqual([['/repo/c', false, { mainCheckout: '/repo', branch: 'cliora/c', missing: false }]]);

  // A refusal of Git is told at its row and can be tried again alone.
  await change(page, { failing: ['/repo/b'] });
  await page.locator('[data-compare-confirm-dirty="b"]').check();
  await submit(page).click();
  await expect(page.locator('[data-compare-cleanup-item-error="b"]')).toContainText('Git 无法删除工作树');
  await change(page, { failing: [] });
  await page.locator('[data-compare-confirm-dirty="b"]').check();
  await page.locator('[data-compare-cleanup-retry="b"]').click();
  await expect(row(page, 'b')).toHaveCount(0);
  expect(await state(page, (value) => value.removed.map(([path, confirm]) => [path, confirm]))).toEqual([['/repo/c', false], ['/repo/b', true]]);

  // The session in the last one is ended first.
  await change(page, { trees: { '/repo/d': { otherRunningSessions: ['d', 'x'], cleanAndMerged: false } } });
  await row(page, 'd').locator('[data-compare-close-session]').click();
  await expect(row(page, 'd').locator('[data-compare-close-session]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as TestWindow).__acpTest.closes)).toEqual([]);
});

test('leaving during a cleanup finishes the worktree at hand and starts no other', async ({ page }) => {
  await open(page, 4, { adopted: 'a' });
  await page.locator('[data-compare-cleanup-open]').click();
  await expect(submit(page)).toHaveText('删除所选 3 个工作树');
  await change(page, { hold: 'cleanup_worktree' });
  await submit(page).click();
  await expect.poll(() => state(page, (value) => value.release.length)).toBe(1);
  await page.keyboard.press('Escape');
  await page.locator('[data-session-id="a"]').first().click();
  await page.locator('[data-compare-group-summary="cmp"]').click();
  await expect(page.locator('[data-compare-remove]')).toBeDisabled();
  await page.locator('[data-compare-cleanup-open]').click();
  await expect(submit(page)).toBeDisabled();
  await release(page);
  await expect(page.locator('[data-compare-cleanup-done]')).toContainText('Claude Code');
  for (const id of ['c', 'd']) await expect(page.locator(`[data-compare-cleanup-item-error="${id}"]`)).toContainText('未处理');
  await expect(submit(page)).toBeEnabled();
  expect(await state(page, (value) => value.removed.length)).toBe(1);
});

test('the review comes first, and only one that opened passes the main button on', async ({ page }) => {
  await open(page, 2, { adopted: 'a' });
  await change(page, { failing: ['review'] });
  const review = page.locator('[data-compare-adopted-twiglane]');
  const back = () => page.locator('[data-compare-group-summary="cmp"]').click();
  await review.click();
  await expect(page.locator('[data-pane-session="a"]')).toBeVisible();
  await back();
  expect(await expectOneMainButton(page)).toEqual(['交给 Twiglane 审阅']);
  await change(page, { failing: [] });
  await review.click();
  await expect(page.locator('[data-pane-session="a"]')).toBeVisible();
  await back();
  await expect(page.locator('[data-compare-step="review"]')).toHaveAttribute('data-done', 'true');
  expect(await expectOneMainButton(page)).toEqual(['清理其余工作树 (1)']);
  await page.locator('[data-compare-cleanup-open]').click();
  expect(await expectOneMainButton(page)).toEqual(['删除所选 1 个工作树']);
  await page.keyboard.press('Escape');
  await page.locator('[data-compare-adopt="b"]').click();
  await expect(row(page, 'a')).toHaveCount(0);
  expect(await expectOneMainButton(page)).toEqual(['交给 Twiglane 审阅']);
  await page.locator('[data-compare-cleanup-open]').click();
  await expect(row(page, 'a')).toBeVisible();
});

test('long English text fits every width in the widest density', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    localStorage.setItem('cliora:interface-density', 'relaxed');
  });
  await installAcpMock(page, { conversations: NAMES.map((id) => talk(id)) });
  const long = 'a-rather-long-branch-name-for-the-rate-limit-of-the-login-endpoint';
  await installDesktopFeatureStubs(page, { compareGroups: [{
    id: 'cmp', title: long, repositoryRoot: '/repo', adoptedCandidateId: 'a', createdAt: 1, updatedAt: 1,
    data: { prompt: 'Add a rate limit '.repeat(12), baseRef: long, candidates: NAMES.map((id, index) => candidate(id, index, { label: `${LABELS[index]} with a long model name ${id}`, branch: long, worktreePath: `/repo/${long}/${id}` })) },
  }] });
  await page.goto('/');
  await page.getByRole('button', { name: 'Workbench', exact: true }).first().click();
  await page.locator('[data-compare-group-summary="cmp"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  for (const width of [720, 900, 1360, 1920, 2560]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(page.locator('[data-compare-column]:visible')).toHaveCount(width < 1360 ? 1 : 4);
    await expectNoOverflow(page);
    await expectOneMainButton(page);
  }
});

test('a comparison without any session opens from the sidebar until it is finished or removed', async ({ page }) => {
  await open(page, 2, { sessions: [] });
  await expect(page.locator('[data-compare-group-id="cmp"]')).toContainText('没有会话');
  await expect(column(page, 'a')).toContainText('会话已关闭');
  await expect(column(page, 'a').locator('[data-compare-files-count]')).toHaveText('2 个改动文件');
  await expect(input(page)).toHaveCount(0);
  await page.locator('[data-compare-ab-toggle]').click();
  await page.locator('[data-compare-ab-file="src/b.ts"]').click();
  await expect(page.locator('[data-compare-ab-diff]')).toContainText('limit = 10');
  expect(await state(page, (value) => value.diffs[value.diffs.length - 1])).toEqual(['/repo/a', '/repo/b', 'src/b.ts']);

  await page.locator('[data-compare-adopt="a"]').click();
  await expect(page.locator('[data-compare-step="review"]')).toContainText('无法从这里发起审阅');
  expect(await expectOneMainButton(page)).toEqual(['清理其余工作树 (1)']);
  await page.locator('[data-compare-cleanup-open]').click();
  expect(await expectOneMainButton(page)).toEqual(['删除所选 1 个工作树']);
  await submit(page).click();
  await expect(page.locator('[data-compare-cleanup-done]')).toContainText('Claude Code');
  await expect(page.locator('[data-compare-group-id="cmp"]')).toHaveCount(0);
});

test('removing a comparison asks first and leaves its sessions and worktrees alone', async ({ page }) => {
  await open(page, 2);
  const remove = page.locator('[data-compare-remove]');
  const dialog = page.locator('dialog[open]').filter({ has: page.locator('#confirmation-message') });
  await remove.click();
  await expect(dialog).toContainText('会话和工作树都会保留');
  await expect(dialog).toContainText('仍有 2 个工作树未清理');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(workspace(page)).toBeVisible();
  await remove.click();
  await dialog.getByRole('button', { name: '移除对比' }).click();
  await expect(workspace(page)).toHaveCount(0);
  await expect(page.locator('[data-compare-group-id="cmp"]')).toHaveCount(0);
  await expect(page.locator('[data-session-id="a"]').first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as TestWindow).__featureStubState.compareGroups.size)).toBe(0);
  expect(await state(page, (value) => value.removed)).toEqual([]);
});

test('twenty old comparisons take one line after the sessions and read nothing until one is opened', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('x'), talk('y')] });
  await installDesktopFeatureStubs(page, { compareGroups: Array.from({ length: 20 }, (_, index) => ({
    id: 'old-' + index, title: '旧对比 ' + index, repositoryRoot: '/old', adoptedCandidateId: null, createdAt: index, updatedAt: index,
    data: { prompt: 'p', baseRef: 'main', candidates: ['a', 'b'].map((id, at) => candidate(id, at, { sessionId: `gone-${index}-${id}`, worktreePath: `/old/${index}-${id}` })) },
  })) });
  await page.addInitScript(() => {
    const target = window as unknown as TestWindow & { __reads: string[] };
    const original = target.__TAURI_INTERNALS__.invoke;
    target.__reads = [];
    target.__TAURI_INTERNALS__.invoke = (command, args) => {
      // Whatever is asked about an old comparison; the live sessions are in /repo. Saving the records is no read.
      const about = JSON.stringify(args ?? {}).match(/\/old(\/[\w-]+)?|gone-[\w-]+/);
      if (about && !/meta/.test(command)) target.__reads.push(`${command} ${about[0]}`);
      return original(command, args);
    };
  });
  const reads = () => page.evaluate(() => (window as unknown as { __reads: string[] }).__reads);
  await page.setViewportSize({ width: 1360, height: 860 });
  await openWorkbench(page);
  const group = page.locator('[data-group="closed-comparisons"]');
  const toggle = group.locator('[data-group-toggle]');
  const rows = page.locator('[data-compare-group-summary]');
  await expect(toggle).toHaveText('已关闭会话的对比20');
  await expect(rows).toHaveCount(0);
  const height = async () => (await group.boundingBox())!.height;
  expect(await height()).toBeLessThanOrEqual(40);
  const session = (await page.locator('[data-session-id="y"]').first().boundingBox())!;
  expect((await group.boundingBox())!.y).toBeGreaterThanOrEqual(session.y + session.height);

  // Folded to icons they are one, and in the narrow switcher one line.
  await page.keyboard.press('ControlOrMeta+Shift+b');
  await expect(page.locator('[data-rail-slim]')).toHaveCount(1);
  expect(await height()).toBeLessThanOrEqual(40);
  await expect(group.locator('button')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+Shift+b');
  await page.setViewportSize({ width: 720, height: 860 });
  const switcher = page.locator('[data-narrow-session-switcher] button').first();
  await switcher.click();
  await expect(toggle).toBeVisible();
  await expect(rows).toHaveCount(0);
  expect(await height()).toBeLessThanOrEqual(40);
  await expect(switcher).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1360, height: 860 });

  await toggle.click();
  await expect(rows).toHaveCount(20);
  expect(await reads()).toEqual([]);
  await rows.nth(3).click();
  await expect(workspace(page)).toBeVisible();
  // The two worktrees of this one.
  const opened = (await rows.nth(3).getAttribute('data-compare-group-summary'))!.slice(4);
  await expect.poll(async () => (await reads()).sort()).toEqual(['a', 'b'].map((id) => `workspace_git_changes /old/${opened}-${id}`));
  // Folded again, the one in front stays, and the fold is remembered.
  await toggle.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('aria-current', 'true');
  await toggle.click();
  await page.reload();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(rows).toHaveCount(20);
  expect(await reads()).toEqual([]);
});

for (const command of ['list_acp_sessions', 'list_workbench_sessions']) test(`while ${command} is out or failed, no comparison passes for one without sessions`, async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('a'), talk('b')] });
  await installDesktopFeatureStubs(page, { compareGroups: [{
    id: 'cmp', title: '登录限流', repositoryRoot: '/repo', adoptedCandidateId: 'a', createdAt: 1, updatedAt: 1,
    data: { prompt: 'p', baseRef: 'main', candidates: ['a', 'b'].map((id, index) => candidate(id, index)) },
  }] });
  await page.addInitScript((held) => {
    const target = window as any;
    const original = target.__TAURI_INTERNALS__.invoke;
    target.__read = { mode: 'hold', waiting: [] };
    target.__TAURI_INTERNALS__.invoke = async (name: string, args: unknown) => {
      if (name === held && target.__read.mode === 'hold') await new Promise((go) => target.__read.waiting.push(go));
      if (name === held && target.__read.mode === 'fail') throw { code: 'native_error', message: '读取失败', action: '' };
      // The terminal list names no conversation, so the comparison hangs on both answers.
      return original(name, args);
    };
  }, command);
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto('/');
  const group = page.locator('[data-group="closed-comparisons"]');
  const entry = page.locator('[data-compare-group-summary="cmp"]');
  const answer = (mode: string) => page.evaluate((next) => { const read = (window as any).__read; read.mode = next; read.waiting.splice(0).forEach((go: () => void) => go()); }, mode);
  await expect.poll(() => page.evaluate(() => (window as any).__read.waiting.length)).toBeGreaterThan(0);
  if (command === 'list_acp_sessions') {
    await expect(group).toHaveAttribute('data-sessions-read', 'loading');
    await expect(entry).toContainText('正在读取会话');
    await entry.click();
    await expect(column(page, 'a').locator('[data-status="loading"]')).toBeVisible();
    await expect(workspace(page)).not.toContainText('会话已关闭');
  }
  await answer('fail');
  await expect(page.locator('body')).not.toContainText('没有会话');
  if (command === 'list_acp_sessions') {
    await expect(entry).toContainText('会话读取失败');
    await expect(column(page, 'a').locator('[data-status="failed"]')).toBeVisible();
    await expect(workspace(page).locator('[data-compare-sessions-failed]')).toContainText('无法确认会话是否还在');
    await expect(workspace(page)).not.toContainText('会话已关闭');
    await answer('pass');
    await workspace(page).locator('[data-compare-sessions-failed] button').click();
    await expect(column(page, 'a').locator('[data-compare-open-session]')).toBeVisible();
    await expect(page.locator('[data-compare-sessions-failed]')).toHaveCount(0);
  } else {
    await answer('pass');
    await page.getByRole('button', { name: '重试' }).first().click();
  }
  await expect(group).toHaveCount(0);
  await expect(page.locator('[data-session-id="a"]').first()).toBeVisible();
});

test('from the icons, the closed comparisons open the sidebar on their list', async ({ page }) => {
  await installAcpMock(page, { conversations: [talk('x')] });
  await installDesktopFeatureStubs(page, { compareGroups: ['one', 'two'].map((id) => ({
    id, title: id, repositoryRoot: '/repo', adoptedCandidateId: null, createdAt: 1, updatedAt: 1,
    data: { prompt: 'p', baseRef: 'main', candidates: ['a', 'b'].map((name, at) => candidate(name, at, { sessionId: `${id}-${name}` })) },
  })) });
  await page.setViewportSize({ width: 1360, height: 860 });
  await openWorkbench(page);
  await expect(page.locator('[data-group="closed-comparisons"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Shift+b');
  await page.locator('[data-group="closed-comparisons"] button').click();
  await expect(page.locator('[data-rail-slim]')).toHaveCount(0);
  await page.locator('[data-compare-group-summary="two"]').click();
  await expect(workspace(page)).toHaveAttribute('data-compare-workspace', 'two');
});

const shots = process.env.CLIORA_COMPARE_SHOTS;
test('pictures of the comparison', async ({ page }) => {
  test.skip(!shots, 'CLIORA_COMPARE_SHOTS names the folder');
  test.setTimeout(180_000);
  const command = toolItem('c1', { title: 'npm test', toolKind: 'execute', status: 'completed', content: [{ type: 'text', text: 'Exit code: 0', truncated: false }] });
  for (const count of [2, 4]) {
    await open(page, count, { sessions: NAMES.slice(0, count).map((id, index) => talk(id, { timeline: index ? [agentMessage('m', REPLY)] : [command, agentMessage('m', REPLY)], ...(index === 1 ? { state: 'running' } : {}) })), extra: { d: { interaction: 'terminal' } } });
    await change(page, { trees: { '/repo/b': { dirtyFiles: ['M src/login.ts'], unmergedCommits: ['def5678 limit logins'], cleanAndMerged: false } } });
    for (const step of ['compare', 'adopted']) {
      if (step === 'adopted') await page.locator('[data-compare-adopt="a"]').click();
      for (const theme of ['light', 'dark']) for (const width of [1360, 720]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await page.setViewportSize({ width, height: 860 });
        await expect(column(page, 'a').locator('[data-compare-reply] li').first()).toBeVisible();
        await expectNoOverflow(page);
        await expectOneMainButton(page);
        await page.screenshot({ path: `${shots}/${step}-${count}-${width}-${theme}.png` });
      }
    }
  }
});
