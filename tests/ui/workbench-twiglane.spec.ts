import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, snapshot } from './acpMock';

const BASE = '4f3c2b1a0f9e8d7c6b5a4938271605f4e3d2c1b0';
const NEXT = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';

/**
 * The workbench talks to Twiglane only through the four native commands and the
 * deep-link plugin. This harness fakes the OS link layer, keeps the same
 * reviewId rules as the Rust registry (only the latest review of a session is
 * accepted) and records every call the tests assert on.
 */
async function installDesktop(page: Page, options: { sessions?: 'single' | 'pair' | 'remote' | 'remote-acp'; tool?: 'claude_code' | 'codex'; replay?: string; ended?: boolean; resume?: 'available' | 'unsupported'; remotePath?: string; coldReview?: { reviewId: string; sessionId: string; headOid: string }; conversations?: ReturnType<typeof snapshot>[] } = {}) {
  await page.addInitScript(({ base, pairing, tool, replay, ended, resume, remotePath, coldReview, conversations }) => {
    type Review = {
      reviewId: string;
      sessionId: string;
      worktreePath: string;
      protocolVersion?: number;
      remoteCheck?: Record<string, unknown>;
      resultRevision?: number;
      baseline: string | null;
      status: string;
      reason: string | null;
      outcome: string | null;
      headOid: string | null;
      worktreeState?: string | null;
      meta?: Record<string, string>;
      createdAt: number;
    };
    const pairingRemote = pairing === 'remote' || pairing === 'remote-acp';
    if (pairingRemote) {
      try { localStorage.setItem('cliora:remote-target', 'r1'); } catch { /* storage may be unavailable */ }
    }
    const sessions = (coldReview || pairing === 'remote-acp' ? [] : pairing === 'pair'
      ? [
          { id: 's1', toolId: 'claude_code', projectId: null, directory: 'C:/work/alpha', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000 },
          { id: 's2', toolId: 'codex', projectId: null, directory: 'C:/work/beta', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 30_000 },
        ]
      : pairingRemote
        ? [
            { id: 's1', toolId: 'claude_code', projectId: 'remote:p1', directory: remotePath, mode: 'normal', running: true, exitCode: null, startedAt: Date.now() - 60_000, connectionState: 'connected' },
          ]
        : [
            { id: 's1', toolId: tool, projectId: null, directory: 'C:/work/alpha', mode: 'normal', running: !ended, exitCode: ended ? 0 : null, startedAt: Date.now() - 60_000 },
          ]).map((item) => ({ ...item }));
    const harness = {
      reviews: {} as Record<string, Review>,
      latest: {} as Record<string, string>,
      starts: [] as Array<{ sessionId: string; reviewId: string }>,
      reviewReads: [] as string[],
      links: [] as string[],
      calls: [] as string[],
      sessions,
      headOid: base as string,
      files: 46,
      startFails: false,
      sessionClosed: false,
      replayText: replay ?? 'ready',
      // feedback-v1：一次接收一个可用预览，发送按 feedbackId 只成功一次。
      feedbackNext: null as Record<string, unknown> | null,
      feedbackStaged: {} as Record<string, Record<string, any>>,
      feedbackLinks: [] as string[],
      feedbackSends: [] as string[],
      // 每次发送请求的目标会话：恢复换了会话 id 之后必须写新 id。
      feedbackTargets: [] as Array<string | null>,
      feedbackDismissed: [] as string[],
      // 写入失败或结果未知：原生会把批次记成 uncertain，此后只允许复制。
      feedbackWriteFails: false,
      // 恢复：旧会话 id 换成新 id，和原生一样不再保留旧 id。
      restoredId: 's1b',
      restoreCalls: [] as string[],
    };
    if (coldReview) {
      harness.reviews[coldReview.reviewId] = {
        reviewId: coldReview.reviewId, sessionId: coldReview.sessionId, worktreePath: remotePath,
        protocolVersion: 1, baseline: base, status: 'accepted', reason: null, outcome: null, headOid: null, createdAt: 1,
      };
      harness.latest[coldReview.sessionId] = coldReview.reviewId;
      harness.headOid = coldReview.headOid;
      harness.files = 0;
    }
    const bridge: { handlers: Array<(event: { payload: unknown }) => void>; listens: Record<string, number> } = { handlers: [], listens: {} };
    const names: Record<string, string> = { claude_code: 'Claude Code', codex: 'Codex' };
    Object.assign(window, {
      isTauri: true,
      __harness: harness,
      __emitDeepLink: (url: string) => {
        bridge.handlers[bridge.listens['deep-link://new-url']]?.({ payload: [url] });
      },
      __setFeedback: (preview: Record<string, unknown> | null) => { harness.feedbackNext = preview; },
      __seedReview: (review: Review) => {
        harness.reviews[review.reviewId] = { ...review };
        harness.latest[review.sessionId] = review.reviewId;
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: { payload: unknown }) => void) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          harness.calls.push(command);
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: 'light', remote_ssh_enabled: pairingRemote }, tools: Object.entries(names).map(([id, name]) => ({ id, name, installation: 'not_checked', configuration: 'not_checked' })) };
          if (command === 'list_remote_targets') return pairingRemote
            ? [{ id: 'r1', name: 'Build box', host: 'build.example', port: 22, user: 'me', authMethod: 'key', identityFile: null, sshConfig: null, defaultPath: null, enabled: true, createdAt: 1, updatedAt: 1 }]
            : [];
          if (command === 'list_remote_projects') return pairingRemote
            ? [{ id: 'p1', targetId: 'r1', name: 'alpha', path: remotePath, preferredTool: null, updatedAt: 1 }]
            : [];
          // resume/history 端口就是「会话横幅能恢复」的依据；resume 为 unsupported 的 CLI（如 cursor 一类的
          // 通用 CLI）只能重启新会话，界面不该提示去点不存在的恢复入口。
          if (command === 'list_cli_adapters') return { registered: Object.entries(names).map(([id, name]) => ({ id, name, interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: false, projectModelOverride: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'available', reason: '' }, resume: { state: resume, reason: resume === 'available' ? '' : '这个 CLI 没有可恢复的原会话记录' }, resources: { state: 'available', reason: '' }, history: { state: resume, reason: resume === 'available' ? '' : '这个 CLI 没有可恢复的原会话记录' } })), managedIds: Object.keys(names), preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return harness.sessionClosed ? [] : sessions.map((item) => ({ ...item }));
          if (command === 'list_acp_sessions') return conversations;
          if (command === 'acp_session') {
            const match = conversations.find((item) => item.id === args.sessionId);
            if (!match) throw { code: 'session_unknown', message: 'not found' };
            return match;
          }
          if (command === 'launch_cli') throw { code: 'unexpected_launch', message: 'the review link must never start a session' };
          if (command === 'replay_workbench_session') return btoa(String.fromCharCode(...new TextEncoder().encode(harness.replayText)));
          // feedback-v1 接收只产生预览：这里同步记录它没有启动会话、没有写终端、没有写 Git。
          if (command === 'twiglane_feedback_link') {
            harness.feedbackLinks.push(String(args.url));
            const next = harness.feedbackNext;
            if (!next) throw { code: 'feedback_duplicate', message: '这批审阅意见已经接收过。', action: '在 Twiglane 中重新准备一批新的意见。' };
            harness.feedbackNext = null;
            harness.feedbackStaged[String(next.feedbackId)] = { ...next };
            return { ...next };
          }
          if (command === 'twiglane_feedback_send') {
            harness.feedbackSends.push(String(args.feedbackId));
            harness.feedbackTargets.push(args.sessionId == null ? null : String(args.sessionId));
            const staged = harness.feedbackStaged[String(args.feedbackId)];
            if (!staged) throw { code: 'feedback_unknown', message: '没有找到这批审阅意见的暂存内容。' };
            // 同原生 store：只有 prepared 能被占用，written/uncertain/sending 都直接拒绝。
            if (staged.state !== 'prepared') {
              throw staged.state === 'written'
                ? { code: 'feedback_already_sent', message: '这批审阅意见已经写入过终端一次。' }
                : staged.state === 'uncertain'
                  ? { code: 'feedback_send_uncertain', message: '上次写入的结果未知，这批意见不会再发送。' }
                  : { code: 'feedback_send_in_progress', message: '这批审阅意见正在写入终端。' };
            }
            if (harness.feedbackWriteFails) {
              staged.state = 'uncertain';
              throw { code: 'feedback_write_failed', message: '意见没有写入终端，结果未知。', action: '不要重复发送；复制意见后确认终端是否已收到，需要新一批时在 Twiglane 重新准备。' };
            }
            staged.state = 'written';
            return { feedbackId: staged.feedbackId, sessionId: args.sessionId ?? staged.sessionId, state: 'written' };
          }
          // 恢复：一个已结束的会话换成新 id，原 id 从此不在列表里。
          if (command === 'restore_workbench_sessions' || command === 'restore_workbench_session') {
            const savedId = command === 'restore_workbench_sessions' ? 's1' : String(args.sessionId);
            harness.restoreCalls.push(savedId);
            const restored = harness.restoredId;
            const index = sessions.findIndex((item) => item.id === savedId);
            if (index < 0 || restored === savedId) return { restored: {}, failures: [] };
            const previous = sessions[index];
            sessions.splice(index, 1, { ...previous, id: restored, running: true, exitCode: null });
            return { restored: { [savedId]: restored }, failures: [] };
          }
          if (command === 'twiglane_feedback_dismiss') {
            harness.feedbackDismissed.push(String(args.feedbackId));
            return true;
          }
          if (command === 'workbench_git_context') return args.sessionId === 's1'
            ? { branch: 'feature/twiglane', commit: null, worktree: null, repository: 'alpha' }
            : args.sessionId === 's2'
          ? { branch: 'feature/beta', commit: null, worktree: null, repository: 'beta' }
          : null;
          if (command === 'git_worktrees') return [];
          if (command === 'workbench_code_status') {
            const knownConversation = conversations.some((item) => item.id === args.sessionId);
            if (args.sessionId !== 's1' && args.sessionId !== 's2' && !knownConversation) throw { code: 'session_unknown', message: '找不到这个会话' };
            return {
              sessionId: args.sessionId,
              worktreePath: pairingRemote ? remotePath : args.sessionId === 's1' ? 'C:/work/alpha' : 'C:/work/beta',
              branch: args.sessionId === 's1' || knownConversation ? 'feature/twiglane' : 'feature/beta',
              headOid: harness.headOid,
              uncommittedFiles: harness.files,
              state: 'ready',
              reason: null,
            };
          }
          if (command === 'twiglane_start_review') {
            if (harness.startFails) throw { code: pairingRemote ? 'remote_review_restart' : 'open_failed', message: '审查请求失败' };
            const reviewId = 'aaaaaaaa-bbbb-4ccc-8ddd-' + String(harness.starts.length + 1).padStart(12, '0');
            const review: Review = {
              reviewId,
              sessionId: args.sessionId,
              worktreePath: pairingRemote ? remotePath : args.sessionId === 's1' ? 'C:/work/alpha' : 'C:/work/beta',
              protocolVersion: pairingRemote ? 1 : 2,
              baseline: pairingRemote ? null : harness.headOid,
              status: 'opening',
              reason: null,
              outcome: null,
              headOid: null,
              worktreeState: null,
              meta: {},
              createdAt: Date.now(),
            };
            harness.reviews[reviewId] = review;
            harness.latest[args.sessionId] = reviewId;
            harness.starts.push({ sessionId: args.sessionId, reviewId });
            return { ...review };
          }
          if (command === 'twiglane_review_state') {
            harness.reviewReads.push(String(args.sessionId));
            const reviewId = harness.latest[args.sessionId];
            return reviewId ? { ...harness.reviews[reviewId] } : null;
          }
          if (command === 'twiglane_review_link') {
            const url = String(args.url);
            harness.links.push(url);
            const query = new URLSearchParams(url.split('?')[1] ?? '');
            const ignored = (reason: string) => ({ kind: 'ignored', sessionId: null, reviewId: null, outcome: null, headOid: null, worktreeState: null, reason });
            // 同原生解析：只接受 v2，v1 与其他版本在查注册表之前就被丢弃。
            const remote = pairingRemote && (url.startsWith('cliora://remote-review?') || url.startsWith('cliora://remote-review/?')) && query.get('v') === '1';
            if (!remote && query.get('v') !== '2') return ignored('unsupported_version');
            const meta: Record<string, string> = {};
            for (const [key, value] of query) {
              if (!key.startsWith('meta.')) continue;
              if (!/^meta\.[a-z][a-z0-9-]{0,31}\.[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(key) || !value || value.length > 128) return ignored('malformed_request');
              meta[key.slice(5)] = value;
            }
            const worktreeState = query.get('worktreeState');
            if (query.get('event') === 'returned' && !['clean', 'dirty', 'unknown'].includes(worktreeState ?? '')) return ignored('malformed_request');
            const reviewId = query.get('reviewId') ?? '';
            const review = harness.reviews[reviewId];
            // 同原生注册表：从未见过的 reviewId 是来源失效，被更新 review 取代才是迟到事件。
            if (!review) {
              return { kind: 'ignored', sessionId: null, reviewId: null, outcome: null, headOid: null, reason: 'unknown_review' };
            }
            if (harness.latest[review.sessionId] !== reviewId) {
              return { kind: 'ignored', sessionId: null, reviewId: null, outcome: null, headOid: null, reason: 'superseded_review' };
            }
            const event = query.get('event');
            if (remote && event === 'opening') {
              review.status = 'preparing';
              return { kind:'opening',sessionId:review.sessionId,reviewId,remoteTargetId:'r1' };
            }
            if (event === 'accepted') {
              review.status = 'accepted';
              return { kind: 'accepted', sessionId: review.sessionId, reviewId, outcome: null, headOid: null, reason: null };
            }
            if (event === 'rejected') {
              review.status = 'rejected';
              review.reason = query.get('reason');
              return { kind: 'rejected', sessionId: review.sessionId, reviewId, outcome: null, headOid: null, reason: review.reason };
            }
            if (remote) {
              review.resultRevision = Number(query.get('resultRevision'));
              review.remoteCheck = {sessionId:review.sessionId, worktreePath:review.worktreePath, headOid:harness.headOid, uncommittedFiles:harness.files, sessionBase:review.baseline, state:'ready'};
            }
            review.status = 'returned';
            review.outcome = query.get('outcome');
            review.headOid = query.get('headOid');
            review.worktreeState = worktreeState;
            review.meta = meta;
            return { kind: 'returned', remoteTargetId: remote ? 'r1' : undefined, sessionId: review.sessionId, reviewId, outcome: review.outcome, headOid: review.headOid, worktreeState, reason: null };
          }
          if (command === 'plugin:deep-link|get_current') {
            if (!coldReview) return null;
            const args = new URLSearchParams({ v: '1', event: 'returned', outcome: 'merged', worktreeState: 'clean', resultRevision: '3', ...coldReview });
            return ['cliora://remote-review/?' + args.toString()];
          }
          if (['write_workbench_session', 'resize_workbench_session'].includes(command)) return null;
          if (command === 'plugin:event|listen') { bridge.listens[args.event] = args.handler; return args.handler; }
          if (command === 'plugin:event|unlisten') return null;
          return [];
        },
      },
    });
  }, { base: BASE, pairing: options.sessions ?? 'single', tool: options.tool ?? 'claude_code', replay: options.replay ?? 'ready', ended: options.ended === true, resume: options.resume ?? 'available', remotePath: options.remotePath ?? '/srv/alpha', coldReview: options.coldReview ?? null, conversations: options.conversations ?? [] });
}

async function openWorkbench(page: Page) {
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await expect(page.getByRole('tablist', { name: '会话列表' }).getByRole('tab').first()).toBeVisible();
}

/** The next step of a test: the menu closed, no review started, and the worktree back at its first commit. */
async function startOver(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.evaluate((oid) => {
    const harness = (window as unknown as { __harness: { starts: unknown[]; headOid: string; files: number } }).__harness;
    harness.starts.length = 0;
    harness.headOid = oid;
    harness.files = 46;
  }, BASE);
}

async function openGitMenu(page: Page, label: RegExp) {
  const chip = page.getByRole('region', { name: '当前会话' }).locator('[data-stage-git-chip]');
  const pattern = new RegExp(label.source.replace(/^\^/, ''), label.flags);
  await expect(chip).toHaveAttribute('aria-label', pattern);
  await chip.click();
  return page.getByRole('menu', { name: '在工作树中新开会话' });
}

test('a review is started, received or refused, and what it returns is checked against the real worktree', async ({ page }) => {
  await installDesktop(page);
  await openWorkbench(page);
  await test.step('a local session can start a review and sees the receipt', async () => {
    const menu = await openGitMenu(page, /^Git 分支 feature\/twiglane/);

    // The entry lives in the existing Git menu, next to the real uncommitted count.
    const group = menu.getByRole('group', { name: '改动审阅' });
    await expect(group.getByRole('status')).toHaveText('在 Twiglane 审查、提交或合入；栖点不会写入仓库。');
    await expect(group).toContainText('feature/twiglane · 4f3c2b1 · 46 个未提交文件');

    await group.getByRole('menuitem', { name: '在 Twiglane 中审查' }).click();
    await expect(group.getByRole('status')).toHaveText('正在等待 Twiglane 确认…');
    const started = await page.evaluate(() => (window as unknown as { __harness: { starts: Array<{ sessionId: string; reviewId: string }> } }).__harness.starts);
    expect(started).toHaveLength(1);
    expect(started[0].sessionId).toBe('s1');

    await page.evaluate((reviewId) => (window as unknown as { __emitDeepLink: (url: string) => void }).__emitDeepLink(
      'cliora://review?v=2&event=accepted&reviewId=' + reviewId + '&sessionId=s1-0000-0000-0000-000000000000',
    ), started[0].reviewId);

    await expect(group.getByRole('status')).toHaveText('Twiglane 已打开这个工作区，可以开始审查。');
    await expect(group.getByRole('menuitem', { name: '在 Twiglane 中审查' })).toBeVisible();
  });
  await test.step('an edit left uncommitted returns to the original session with the real uncommitted count', async () => {
    await startOver(page);
    const { group, reviewId } = await startOnS1(page);
    await page.evaluate(() => { (window as unknown as { __harness: { files: number } }).__harness.files = 3; });
    await emit(page, 'cliora://review?v=2&event=returned&reviewId=' + reviewId + S1 + '&outcome=reviewed&worktreeState=dirty');

    await expect(group.getByRole('status')).toHaveText('这次没有提交或合入；工作区有 3 个未提交文件。');
    await expect(group).toContainText('3 个未提交文件');
    // 已经复核真实状态，但没有任何会话或 Git 写入。
    const calls = await page.evaluate(() => (window as unknown as { __harness: { calls: string[] } }).__harness.calls);
    expect(calls).toContain('workbench_code_status');
    expect(calls.filter((name) => /^(launch_|commit|stage|push|discard|reset)/.test(name))).toEqual([]);
  });
  await test.step('a commit with changes left over is confirmed and still shows the remaining files', async () => {
    await startOver(page);
    const { group, reviewId } = await startOnS1(page);
    await page.evaluate((oid) => {
      const harness = (window as unknown as { __harness: { headOid: string; files: number } }).__harness;
      harness.headOid = oid;
      harness.files = 2;
    }, NEXT);
    await emit(page, 'cliora://review?v=2&event=returned&reviewId=' + reviewId + S1 + '&outcome=committed&headOid=' + NEXT + '&worktreeState=dirty');
    await expect(group.getByRole('status')).toHaveText('Twiglane 已提交 1a2b3c4；工作区仍有 2 个未提交文件。');
  });
  await test.step('a worktree claim that disagrees with the real state stays unconfirmed', async () => {
    await startOver(page);
    const { group, reviewId } = await startOnS1(page);
    // Twiglane 说干净，但真实工作区仍有 46 个未提交文件。
    await emit(page, 'cliora://review?v=2&event=returned&reviewId=' + reviewId + S1 + '&outcome=reviewed&worktreeState=clean');
    await expect(group.getByRole('status')).toHaveText('结果未确认：Twiglane 声明的工作区状态与当前真实状态不一致。');
    await expect(group).toContainText('以重新读取的真实 Git 状态为准');
    await expect(group).toContainText('46 个未提交文件');
  });
  await test.step('a returned result that no longer matches HEAD stays unconfirmed and keeps the real status', async () => {
    await startOver(page);
    const menu = await openGitMenu(page, /^Git 分支 feature\/twiglane/);
    const group = menu.getByRole('group', { name: '改动审阅' });
    await group.getByRole('menuitem', { name: '在 Twiglane 中审查' }).click();
    const started = await page.evaluate(() => (window as unknown as { __harness: { starts: Array<{ reviewId: string }> } }).__harness.starts);

    // 外部 AI 又提交了一次：返回的 OID 已经不是当前 HEAD。
    await page.evaluate(() => { (window as unknown as { __harness: { headOid: string } }).__harness.headOid = '9999999999999999999999999999999999999999'; });
    await page.evaluate((reviewId) => (window as unknown as { __emitDeepLink: (url: string) => void }).__emitDeepLink(
      'cliora://review?v=2&event=returned&reviewId=' + reviewId + '&sessionId=s1-0000-0000-0000-000000000000&outcome=merged&headOid=' + '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d' + '&worktreeState=dirty',
    ), started[0].reviewId);

    await expect(group.getByRole('status')).toHaveText('结果未确认：返回的提交与当前 HEAD 不一致。');
    await expect(group).not.toContainText('已合入');
    // 真实读取仍然展示，并给出重试。
    await expect(group).toContainText('9999999');
    await expect(group.getByRole('menuitem', { name: '重新读取状态' })).toBeVisible();
  });
  await test.step('a rejected review shows the stable reason instead of a raw Git error', async () => {
    await startOver(page);
    const menu = await openGitMenu(page, /^Git 分支 feature\/twiglane/);
    const group = menu.getByRole('group', { name: '改动审阅' });
    await group.getByRole('menuitem', { name: '在 Twiglane 中审查' }).click();
    const started = await page.evaluate(() => (window as unknown as { __harness: { starts: Array<{ reviewId: string }> } }).__harness.starts);

    await page.evaluate((reviewId) => (window as unknown as { __emitDeepLink: (url: string) => void }).__emitDeepLink(
      'cliora://review?v=2&event=rejected&reviewId=' + reviewId + '&sessionId=s1-0000-0000-0000-000000000000&reason=not_a_worktree',
    ), started[0].reviewId);

    await expect(group.getByRole('status')).toHaveText('Twiglane 没有打开这个工作区 · 目标不是 Git 工作树根目录。');
  });
});

/** Start a review on s1 and return its reviewId; the menu stays open. */
async function startOnS1(page: Page) {
  const menu = await openGitMenu(page, /^Git 分支 feature\/twiglane/);
  const group = menu.getByRole('group', { name: '改动审阅' });
  await group.getByRole('menuitem', { name: '在 Twiglane 中审查' }).click();
  const starts = await page.evaluate(() => (window as unknown as { __harness: { starts: Array<{ reviewId: string }> } }).__harness.starts);
  return { group, reviewId: starts[starts.length - 1].reviewId };
}

async function emit(page: Page, url: string) {
  await page.evaluate((link) => (window as unknown as { __emitDeepLink: (url: string) => void }).__emitDeepLink(link), url);
}

const S1 = '&sessionId=s1-0000-0000-0000-000000000000';

/** A review link may only read: it never starts a session and never writes Git. */
const SESSION_OR_GIT_WRITE = /^(launch_cli|launch_|commit|stage|git_commit|git_stage|push|cleanup_worktree|save_worktree_prepare|discard|reset)/;
async function expectNoSessionOrGitWrite(page: Page) {
  const called = await page.evaluate(() => (window as unknown as {
    __harness: { calls: string[]; starts: unknown[]; sessions: unknown[] };
  }).__harness);
  expect(called.calls.filter((name) => SESSION_OR_GIT_WRITE.test(name))).toEqual([]);
  expect(called.starts).toEqual([]);
  expect(called.sessions).toHaveLength(1);
}

// Codex 的输入框与其快捷键脚注落在终端最后几行；适配器只读这部分屏幕。
const CODEZ_COMPOSER = '\r\n'.repeat(20) + '\u203a \r\n? for shortcuts';
const FEEDBACK_LINK = 'cliora://review-feedback?v=1&feedbackId=8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1&reviewId=6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8&sessionId=s1&resultRevision=2&digest=082476955cbba23ba6e82c2eacfff6d59f82c347b088fdb2df0f426ee62c56fc';

function feedbackPreview(overrides: Record<string, unknown> = {}) {
  return {
    feedbackId: '8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1',
    reviewId: '6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8',
    sessionId: 's1',
    resultRevision: 2,
    worktreePath: 'C:/work/alpha',
    rangeVersion: 'range-7',
    commentCount: 2,
    comments: [
      { path: 'src/lib/api.ts', kind: 'add', oldNo: null, newNo: 13, body: '这里要在读取失败时保留上一份结果。' },
      { path: 'src/lib/api.ts', kind: 'add', oldNo: null, newNo: 14, body: '补一句 title 的回退说明。' },
    ],
    state: 'prepared',
    ...overrides,
  };
}

test('a received feedback batch is previewed and written to the terminal only once', async ({ page }) => {
  // Codex's own screen reader reports a composer, so this is the one case that may write.
  await installDesktop(page, { tool: 'codex', replay: CODEZ_COMPOSER });
  await openWorkbench(page);
  await page.evaluate((preview) => (window as unknown as { __setFeedback: (value: unknown) => void }).__setFeedback(preview), feedbackPreview());

  await page.evaluate((url) => (window as unknown as { __emitDeepLink: (value: string) => void }).__emitDeepLink(url), FEEDBACK_LINK);

  const panel = page.getByRole('region', { name: 'Twiglane 审阅意见' });
  await expect(panel).toBeVisible();
  // 预览只显示来源、数量与只读正文，不启动会话也不写 Git。
  await expect(panel).toContainText('来自审查 6f1a2b3c · 第 2 次结果 · 2 条');
  await expect(panel).toContainText('src/lib/api.ts:13');
  await expect(panel).toContainText('这里要在读取失败时保留上一份结果。');
  await expectNoSessionOrGitWrite(page);

  const send = panel.getByRole('button', { name: '发送到终端', exact: true });
  await expect(send).toBeVisible();
  await send.click();
  await page.evaluate(() => { /* 状态在原生侧已经是 written */ });
  await expect(panel).toContainText('已写入终端一次，不代表 Agent 已处理。');
  await expect(panel.getByRole('button', { name: '发送到终端', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('status')).toContainText('已写入终端一次');
  const sends = await page.evaluate(() => (window as unknown as { __harness: { feedbackSends: string[] } }).__harness.feedbackSends);
  expect(sends).toEqual(['8b7c6d5e-4f30-4121-8394-a5b6c7d8e9f1']);
  await expectNoSessionOrGitWrite(page);
});

test('a remote SSH ACP conversation reviews its worktree and jumps back to the live pane on return', async ({ page }) => {
  await installDesktop(page, {
    sessions: 'remote-acp',
    remotePath: '/srv/alpha',
    conversations: [
      snapshot({
        id: 'acp-remote-1',
        toolId: 'claude_code',
        projectId: 'remote:p1',
        directory: '/srv/alpha',
        timeline: [agentMessage('reply', '远端 ACP 对话内容')],
      }),
    ],
  });
  await openWorkbench(page);
  await expect(page.getByText('远端 ACP 对话内容', { exact: true })).toBeVisible();

  // Top-bar path/Git capsule offers the remote Twiglane review menu, matching remote terminal sessions.
  const reviewButton = page.getByRole('region', { name: '当前会话' }).locator('[data-stage-git-chip]');
  await expect(reviewButton).toBeVisible();
  await reviewButton.click();
  const group = page.getByRole('menu', { name: '改动审阅' }).getByRole('group', { name: '改动审阅' });
  await expect(group).toContainText('Build box · /srv/alpha');
  await expect(group).toContainText('feature/twiglane · 4f3c2b1 · 46 个未提交文件');
  await group.getByRole('menuitem', { name: '在 Twiglane 中审查' }).click();

  const reviewId = await page.evaluate(() => (window as unknown as { __harness: { starts: Array<{ sessionId: string; reviewId: string }> } }).__harness.starts[0]);
  expect(reviewId.sessionId).toBe('acp-remote-1');
  const send = (tail: string) => page.evaluate(
    (url) => (window as unknown as { __emitDeepLink: (value: string) => void }).__emitDeepLink(url),
    'cliora://remote-review?v=1&reviewId=' + reviewId.reviewId + '&sessionId=acp-remote-1&' + tail,
  );
  await send('event=opening');
  await expect(group.getByRole('status')).toHaveText('Twiglane 正在连接远端，或等待确认安装 agent。');

  // Switch away from the workbench and verify the return deep link jumps straight back to the live remote ACP pane.
  await page.keyboard.press('Escape');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
  await page.evaluate((oid) => {
    const harness = (window as unknown as { __harness: { headOid: string; files: number } }).__harness;
    harness.headOid = oid;
    harness.files = 0;
  }, NEXT);
  await send('event=returned&outcome=committed&headOid=' + NEXT + '&worktreeState=clean&resultRevision=1');
  await expect(page.getByText('远端 ACP 对话内容', { exact: true })).toBeVisible();
  await expect(page.getByText('Twiglane 已提交 ' + NEXT.slice(0, 7) + '。').first()).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Twiglane 审查结果' })).toHaveCount(0);

  // Reopening the status-bar review menu reflects the verified remote commit state.
  await reviewButton.click();
  await expect(group.getByRole('status')).toHaveText('Twiglane 已提交 ' + NEXT.slice(0, 7) + '。');
  await expect(group).toContainText(NEXT.slice(0, 7) + ' · 0 个未提交文件');
});

