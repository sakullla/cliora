import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installReviewDesktop, REVIEW_SESSION_A, REVIEW_SESSION_B } from '../../scripts/capture-review-fixtures.mjs';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';

async function startReview(page: Page, sessionId: string) {
  await page.locator(`[data-session-id="${sessionId}"]`).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.locator('[data-stage-git-chip]').click();
  const group = page.getByRole('menu', { name: '在工作树中新开会话' }).getByRole('group', { name: '改动审阅' });
  await group.getByRole('menuitem', { name: '在 Twiglane 中审查', exact: true }).click();
  const url = await page.evaluate(() => (window as any).__reviewFixture.outgoing.at(-1));
  await page.keyboard.press('Escape');
  return new URL(url);
}

async function deliver(page: Page, review: URL, extra: Record<string, string>) {
  const params = new URLSearchParams({ v: '3', reviewId: review.searchParams.get('reviewId')!, sessionId: review.searchParams.get('sessionId')!, ...extra });
  await expect.poll(() => page.evaluate(url => (window as any).__emitReviewLink(url), 'cliora://review?' + params.toString())).toBe(true);
}

test('project prompts preserve a draft and reviews return to each original project/repository/session', async ({ page }) => {
  await installReviewDesktop(page); await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.locator(`[data-session-id="${REVIEW_SESSION_A}"]`).click();
  const stage = page.getByRole('region', { name: '当前会话' });
  await stage.getByRole('button', { name: '快捷输入', exact: true }).click();
  const pane = stage.getByRole('region', { name: '多行输入与提示词投递' });
  const draft = pane.getByRole('textbox', { name: /编写多行内容/ }); await draft.fill('A 保留草稿');
  await pane.getByRole('button', { name: '查找提示词', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '查找提示词' });
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('项目 B 发布');
  await expect(picker.getByText('没有匹配的提示词', { exact: true })).toBeVisible();
  await picker.getByRole('textbox', { name: '搜索提示词标题或完整正文' }).fill('API 回归');
  await picker.getByRole('button', { name: 'API 回归', exact: true }).click();
  await expect(picker.locator('pre')).toHaveText('API-specific-body');
  await picker.getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(draft).toHaveValue('A 保留草稿\nAPI-specific-body');
  const a = await startReview(page, REVIEW_SESSION_A);
  const b = await startReview(page, REVIEW_SESSION_B);
  expect(a.searchParams.get('workspaceId')).not.toBe(b.searchParams.get('workspaceId'));
  expect(a.searchParams.get('repositoryId')).not.toBe(b.searchParams.get('repositoryId'));
  expect(a.searchParams.get('worktreePath')).toBe('/work/commerce/team-0/api');
  expect(a.searchParams.has('repositories')).toBe(false);
  await deliver(page, a, { event: 'returned', outcome: 'reviewed', worktreeState: 'dirty', resultRevision: '2' });
  await expect(page.locator(`[data-session-id="${REVIEW_SESSION_A}"]`)).toHaveAttribute('aria-selected', 'true');
  await expect(draft).toHaveValue('A 保留草稿\nAPI-specific-body');
  const states = await page.evaluate(() => (window as any).__reviewFixture);
  expect(states.reviews[states.latest[REVIEW_SESSION_A]].resultRevision).toBe(2);
  expect(states.reviews[states.latest[REVIEW_SESSION_B]].status).toBe('opening');
  await deliver(page, a, { event: 'returned', outcome: 'reviewed', worktreeState: 'clean', resultRevision: '1' });
  await deliver(page, a, { event: 'accepted' });
  await expect.poll(() => page.evaluate(() => (window as any).__reviewFixture.ignored)).toEqual(['duplicate_result', 'late_receipt']);
  expect(await page.evaluate(() => (window as any).__reviewCalls.filter((call: any) => call.command === 'write_workbench_session').length)).toBe(0);
});

test('a new v3 result revision forces another Git read and a wrong checkout stays unconfirmed', async ({ page }) => {
  await installReviewDesktop(page); await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  const source = await startReview(page, REVIEW_SESSION_A);
  await deliver(page, source, { event: 'returned', outcome: 'reviewed', worktreeState: 'dirty', resultRevision: '1' });
  await page.getByRole('region', { name: '当前会话' }).locator('[data-stage-git-chip]').click();
  const status = page.getByRole('menu', { name: '在工作树中新开会话' }).getByRole('group', { name: '改动审阅' }).getByRole('status');
  await expect(status).toContainText('2 个未提交');
  await page.evaluate((id) => { (window as any).__reviewFixture.statuses[id].worktreePath = '/work/commerce/team-0/API'; }, REVIEW_SESSION_A);
  await deliver(page, source, { event: 'returned', outcome: 'reviewed', worktreeState: 'dirty', resultRevision: '2' });
  await expect(status).toContainText('未确认');
});

const FEEDBACK_LINK = 'cliora://review-feedback?v=1&feedbackId=8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1&reviewId=6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8&sessionId=s1&resultRevision=2&digest=082476955cbba23ba6e82c2eacfff6d59f82c347b088fdb2df0f426ee62c56fc';

function feedbackPreview() {
  return {
    feedbackId: '8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1',
    reviewId: '6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8',
    sessionId: 's1',
    resultRevision: 2,
    worktreePath: 'C:/work/alpha',
    rangeVersion: 'range-7',
    commentCount: 1,
    comments: [{ path: 'src/lib/api.ts', kind: 'add', oldNo: null, newNo: 13, body: '这里要在读取失败时保留上一份结果。' }],
    state: 'prepared',
  };
}

async function installFeedback(page: Page, feedback: Record<string, unknown>) {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript((preview) => {
    const app = window as any;
    const base = app.__TAURI_INTERNALS__.invoke;
    const callbacks = new Map<number, (event: unknown) => void>();
    const handlers = new Map<string, number[]>();
    let callbackId = 0;
    app.__TAURI_INTERNALS__.transformCallback = (callback: (event: unknown) => void) => { callbacks.set(++callbackId, callback); return callbackId; };
    app.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    const state = app.feedbackHandoff = {
      feedbackLinks: [] as string[],
      feedbackNext: preview as Record<string, unknown> | null,
      sessions: [{ id: 's1', toolId: 'codex', projectId: null, directory: 'C:/work/alpha', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 }],
      emit: (url: string) => { for (const id of handlers.get('deep-link://new-url') ?? []) callbacks.get(id)?.({ event: 'deep-link://new-url', id: 1, payload: [url] }); },
    };
    app.__emitDeepLink = (url: string) => state.emit(url);
    app.__TAURI_INTERNALS__.invoke = async (command: string, args: any = {}) => {
      if (command === 'plugin:event|listen') { handlers.set(args.event, [...(handlers.get(args.event) ?? []), args.handler]); return args.handler; }
      if (command === 'plugin:event|unlisten') return null;
      if (command === 'plugin:deep-link|get_current') return [];
      if (command === 'list_cli_adapters') {
        const catalog = await base(command, args);
        for (const tool of catalog.registered ?? []) Object.assign(tool, {
          name: 'Codex',
          launchForm: 'terminal',
          launch: { state: 'available', reason: '' },
          nativeConfig: { state: 'available', reason: '' },
          resume: { state: 'available', reason: '' },
          history: { state: 'available', reason: '' },
        });
        return catalog;
      }
      if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
      if (command === 'list_workbench_sessions') return state.sessions.map((item: unknown) => ({ ...(item as object) }));
      if (command === 'replay_workbench_session') return btoa('ready');
      if (command === 'workbench_git_context') return { branch: 'feature/twiglane', commit: null, worktree: null, repository: 'alpha' };
      if (command === 'workbench_code_status') return { sessionId: 's1', worktreePath: 'C:/work/alpha', branch: 'feature/twiglane', headOid: '4f3c2b1a0f9e8d7c6b5a4938271605f4e3d2c1b0', uncommittedFiles: 2, state: 'ready', reason: null };
      if (command === 'twiglane_review_state') return null;
      if (command === 'twiglane_feedback_link') {
        state.feedbackLinks.push(String(args.url));
        const next = state.feedbackNext;
        if (!next) throw { code: 'feedback_duplicate', message: '这批审阅意见已经接收过。', action: '在 Twiglane 中重新准备一批新的意见。' };
        state.feedbackNext = null;
        return { ...next };
      }
      if (command === 'twiglane_feedback_dismiss') return true;
      return base(command, args);
    };
  }, feedback);
}

const nav = (page: Page, name: string) => page.getByRole('navigation', { name: '页面' }).getByRole('button', { name, exact: true });

test('a refused page switch keeps a received feedback batch for the next workbench visit', async ({ page }) => {
  await installFeedback(page, feedbackPreview());
  await page.goto('/');

  await nav(page, '工具').click();
  await page.getByRole('button', { name: '新建配置', exact: true }).click();
  await page.getByRole('dialog').getByLabel('配置名称').fill('仍在编辑的配置');

  await page.evaluate((url) => (window as unknown as { __emitDeepLink: (value: string) => void }).__emitDeepLink(url), FEEDBACK_LINK);
  const confirmation = page.getByRole('dialog', { name: '放弃未保存修改？' });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(nav(page, '工具')).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => (window as unknown as { feedbackHandoff: { feedbackLinks: string[] } }).feedbackHandoff.feedbackLinks)).toEqual([FEEDBACK_LINK]);

  await nav(page, '工作台').dispatchEvent('click');
  await confirmation.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(nav(page, '工作台')).toHaveAttribute('aria-current', 'page');
  const panel = page.getByRole('region', { name: 'Twiglane 审阅意见' });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('src/lib/api.ts:13');
  await expect(panel.getByRole('button', { name: '复制意见', exact: true })).toBeVisible();
});
