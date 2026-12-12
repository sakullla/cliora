import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot, toolItem } from './acpMock';

test('permission card supports 1/2/3 shortcuts outside inputs, Escape minimizes without denying, and always-allow saves rule via secondary menu', async ({ page }) => {
  const perm = {
    requestId: 'perm-1',
    subject: 'git status --short',
    description: '读取工作区状态',
    options: [
      { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
    ],
    outcome: null,
    ruleCandidate: {
      toolKind: 'execute',
      commandPrefix: 'git status',
      label: '允许 git status 命令',
    },
  };
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['perm-1'],
        timeline: [
          toolItem('call-1', { title: '执行命令', toolKind: 'execute', status: 'pending', permission: perm }),
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('git status --short');

  // Typing "1" inside the composer textarea must NOT trigger permission approval.
  const input = page.locator('[data-acp-input-wrap] textarea');
  await input.click();
  await input.type('1');
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);

  // Focus inside dock, then press Escape: dock minimizes and NEVER rejects.
  await dock.locator('button').first().focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);

  // Re-expand and press "1" outside inputs to approve once.
  await page.locator('[data-acp-ask-expand]').click();
  await expect(dock).toBeVisible();
  await page.keyboard.press('1');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'perm-1', 'allow-once']]);
});

test('always-allow rule menu action adds rule and approves request without single-key shortcut', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'running', timeline: [] })],
  });
  await openWorkbench(page);

  // Trigger a host permission request with a rule candidate.
  await page.evaluate(() => {
    (window as any).__acpAskPermission('a1', {
      callId: 'c-rule',
      title: '运行测试',
      toolKind: 'execute',
      command: 'npm test',
      requestId: 'perm-rule',
      options: [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ],
    });
  });

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();

  const moreBtn = dock.locator('[data-permission-more]');
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  await page.locator('[data-permission-always-rule]').click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.ruleAdds)).toContainEqual(['a1', 'perm-rule']);
});

test('multiple concurrent ordinary permissions expose batch approval and resolve serially', async ({ page }) => {
  const makePerm = (id: string, subject: string) => toolItem(`call-${id}`, {
    title: `写入 ${subject}`,
    toolKind: 'edit',
    status: 'pending',
    permission: {
      requestId: id,
      subject,
      description: `修改 ${subject}`,
      options: [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ],
      outcome: null,
    },
  });

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['p1', 'p2'],
        timeline: [makePerm('p1', 'src/a.ts'), makePerm('p2', 'src/b.ts')],
      }),
    ],
  });
  await openWorkbench(page);

  const batchBar = page.locator('[data-acp-batch-bar]');
  await expect(batchBar).toBeVisible();
  await page.locator('[data-acp-batch-allow]').click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([
    ['a1', 'p1', 'allow-once'],
    ['a1', 'p2', 'allow-once'],
  ]);
});

test('out-of-workspace file access card approves access and stage menu revokes active session grants', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['acc-1'],
        grants: ['read'],
        timeline: [
          {
            kind: 'access',
            id: 'access:acc-1',
            requestId: 'acc-1',
            accessKind: 'read',
            path: 'D:/shared/schema.sql',
            detail: null,
            decision: 'pending',
            diff: null,
            userPath: null,
            turnId: 'turn-1',
            subagent: null,
          },
        ],
      }),
    ],
  });
  await openWorkbench(page);

  // Legacy composer AcpGrantBadges strip is removed; revoking grants lives in stage menu.
  await expect(page.locator('[data-acp-grant-badges]')).toHaveCount(0);

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('schema.sql');
  await dock.getByRole('button', { name: /本次允许|允许一次/ }).first().click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.accessAnswers)).toEqual([['a1', 'acc-1', 'once']]);

  // Revoke session grants from flattened stage menu.
  await openPaneMenuItem(page, /撤销所有会话权限/);
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.revokes.length)).toBe(1);
});

test('agent elicitation form validates required fields and submits structured answers', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['el-1'],
        timeline: [
          agentMessage('m0', '需要确认部署目标环境。'),
          {
            kind: 'elicitation',
            id: 'elicitation:el-1',
            requestId: 'el-1',
            mode: 'form',
            message: '请选择发布环境',
            toolCallId: null,
            elicitationId: null,
            url: null,
            site: null,
            detail: null,
            decision: 'pending',
            requestedSchema: {
              type: 'object',
              required: ['env'],
              properties: {
                env: { type: 'string', title: '目标环境', enum: ['staging', 'production'] },
                note: { type: 'string', title: '发布备注' },
              },
            },
            turnId: 'turn-1',
            subagent: null,
          },
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock).toContainText('请选择发布环境');

  await dock.getByRole('radio', { name: 'staging' }).click();
  await dock.getByLabel('发布备注').fill('canary rollout');
  await dock.getByRole('button', { name: /提交|发送|确认/ }).first().click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([
    ['a1', 'el-1', 'accept', { env: 'staging', note: 'canary rollout' }],
  ]);
});

test('CLI auth required panel hides composer, triggers authentication, and surfaces auth errors', async ({ page }) => {
  await installAcpMock(page, {
    failAuth: '登录令牌已过期',
    conversations: [
      snapshot({
        id: 'a1',
        state: 'auth_required',
        agent: {
          protocolVersion: 1,
          agentInfo: null,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false },
          loadSession: false,
          authMethods: [{ id: 'oauth', name: '浏览器登录', description: '使用浏览器完成 OAuth 授权', type: 'agent' }],
          systemPrompt: { append: false, override: false },
          logout: false,
        },
      }),
    ],
  });
  await openWorkbench(page);

  const auth = page.locator('[data-acp-auth]');
  await expect(auth).toBeVisible();
  await expect(page.locator('[data-acp-composer]')).toBeHidden();

  await auth.getByRole('button', { name: /浏览器登录/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.authentications)).toEqual([['a1', 'oauth']]);
  await expect(auth.locator('[data-acp-auth-error]')).toContainText('登录令牌已过期');
});

test('ended session shows recovery bar with Resume/New/Export and endpoint reconnect banner resumes history', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'closed',
        endReason: '进程正常退出',
        nativeSessionId: 'native-ended-1',
        agent: {
          protocolVersion: 1,
          agentInfo: null,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: false },
          loadSession: true,
          authMethods: [],
          systemPrompt: { append: false, override: false },
          logout: false,
        },
        timeline: [agentMessage('m1', '上次分析已完成。')],
      }),
      snapshot({
        id: 'ep-1',
        state: 'ready',
        nativeSessionId: 'ep-native-1',
        connection: { preference: 'v1', requested: 1, version: 1, generation: 2, transport: 'http', target: 'endpoint', downgrade: null, limits: [] },
        transport: { kind: 'http', target: 'endpoint', name: 'Remote Endpoint', host: '127.0.0.1:4312', scheme: null, secure: false, auth: 'none', generation: 2, phase: 'ready', error: null },
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
        timeline: [
          agentMessage('ep-m1', '断点前已完成第一阶段检查。'),
          { kind: 'notice', id: 'n-reconnected', level: 'info', code: 'transportReconnected', text: '已建立第 2 代连接；继续历史请显式恢复', turnId: '', subagent: null },
        ],
      }),
    ],
  });
  await openWorkbench(page);

  // First verify the reconnected endpoint session banner invokes acp_resume_session.
  const resumeBanner = page.locator('[data-acp-body="ep-1"] [data-acp-endpoint-resume-banner]');
  await expect(resumeBanner).toBeVisible();
  await resumeBanner.locator('[data-acp-banner-resume-history]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.resumes)).toEqual(['ep-1']);
  await expect(resumeBanner).toHaveCount(0);

  // Switch to ended session a1 (under ended group) and verify Export, Resume, and New conversation.
  const endedTab = page.locator('[role="tab"][data-session-id="a1"]');
  if (!(await endedTab.isVisible())) {
    await page.getByRole('complementary', { name: '会话列表' }).getByRole('button', { name: /已结束/ }).click();
  }
  await endedTab.click();
  const ended = page.locator('[data-acp-body="a1"] [data-acp-ended]');
  await expect(ended).toBeVisible();
  await expect(ended.locator('[data-acp-ended-resume]')).toBeVisible();
  await expect(ended.locator('[data-acp-ended-new]')).toBeVisible();
  await expect(ended.locator('[data-acp-ended-export]')).toBeVisible();

  // Export Markdown dialog opens cleanly from ended bar.
  await ended.locator('[data-acp-ended-export]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  // Resume ended session launches with the recorded nativeSessionId.
  await ended.locator('[data-acp-ended-resume]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.map((entry: any) => entry.resumeNativeId ?? null))).toContain('native-ended-1');

  // Switch back to ended a1 and verify New conversation launches cleanly.
  await endedTab.click();
  await ended.locator('[data-acp-ended-new]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.length)).toBe(2);
});

test('a docked permission names its action, shows the command once and badges every option with the key that reaches it', async ({ page }) => {
  const options = [
    { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
    { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
    { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
  ];
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['perm-v'],
        timeline: [
          toolItem('call-v', { title: '运行 npm run verify', toolKind: 'execute', status: 'pending', rawInput: '{"command":"npm run verify"}', permission: { requestId: 'perm-v', subject: 'npm run verify', options, outcome: null } }),
        ],
      }),
    ],
  });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  // The head names the kind of action; the command reads once, in the card body.
  await expect(dock).toContainText('运行命令');
  const occurrences = await dock.evaluate((el) => (el as HTMLElement).innerText.split('npm run verify').length - 1);
  expect(occurrences).toBe(1);
  await expect(dock.locator('[data-permission-params]')).toHaveCount(0);
  await expect(dock.locator('[data-permission-subject]')).toHaveCount(0);

  // Every option carries a digit badge in its order.
  const card = dock.locator('[data-card="permission"]');
  for (const [index, option] of options.entries()) {
    const button = card.getByRole('button', { name: new RegExp(option.name) });
    await expect(button).toHaveAttribute('data-shortcut', String(index + 1));
    await expect(button.locator('kbd')).toHaveText(String(index + 1));
  }

  // The lasting option's digit only reaches it; Enter is still the deliberate answer.
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('2');
  await expect(card.locator('[data-shortcut="2"]')).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
  await page.keyboard.press('3');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'perm-v', 'reject-once']]);
});

test('an ended conversation says its end once: one bar with the unfinished turn, folded error details and diagnostics', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'closed',
        endReason: 'exited',
        lastTurnReason: 'disconnected',
        nativeSessionId: 'native-ended-2',
        diagnostics: ['[stderr] agent exited with code 1'],
        agent: {
          protocolVersion: 1,
          agentInfo: null,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: false },
          loadSession: true,
          authMethods: [],
          systemPrompt: { append: false, override: false },
          logout: false,
        },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '运行测试', truncated: false, turnId: 'turn-1', subagent: null },
          { kind: 'notice', id: 'n-exit', level: 'error', code: 'agent_exited', text: 'agent 进程已退出（退出码 1），连接已断开', turnId: 'turn-1', subagent: null },
          { kind: 'turn', id: 'turn-end-1', reason: 'disconnected', turnId: 'turn-1', subagent: null },
        ],
      }),
    ],
  });
  await openWorkbench(page);
  const endedTab = page.locator('[role="tab"][data-session-id="a1"]');
  await expect(endedTab).toBeVisible();
  await endedTab.click();
  const body = page.locator('[data-acp-body="a1"]');
  const ended = body.locator('[data-acp-ended]');
  await expect(ended).toBeVisible();
  await expect(ended.locator('[data-acp-ended-turn="disconnected"]')).toHaveText('本轮未完成');

  // No second red card in the timeline and no diagnostics strip under it: a quiet mark only.
  await expect(body.locator('[data-reason="disconnected"][role="alert"]')).toHaveCount(0);
  await expect(body.locator('[data-acp-ended-turn=""]')).toBeVisible();
  await expect(body.locator('[data-acp-diagnostics]')).toHaveCount(0);
  await expect(body.locator('[role="alert"]')).toHaveCount(0);

  // The raw error is folded in the bar, in monospace; the prose detail is not.
  const details = ended.locator('[data-acp-ended-error]');
  await expect(details).not.toHaveAttribute('open', /.*/);
  await details.locator('summary').click();
  const raw = details.locator('pre');
  await expect(raw).toHaveText('agent 进程已退出（退出码 1），连接已断开');
  const proseFont = await ended.locator('p').first().evaluate((el) => getComputedStyle(el).fontFamily);
  const rawFont = await raw.evaluate((el) => getComputedStyle(el).fontFamily);
  expect(rawFont).not.toBe(proseFont);

  // Recovery and diagnostics stay reachable from the one bar.
  await expect(ended.locator('[data-acp-ended-resume]')).toBeVisible();
  await expect(ended.locator('[data-acp-ended-export]')).toBeVisible();
  await ended.locator('[data-acp-ended-diagnostics]').click();
  await expect(page.locator('[data-acp-diagnostics-dialog]')).toContainText('agent exited with code 1');
});
