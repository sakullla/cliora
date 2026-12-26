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

  // Focused approval card cleanly takes the bottom slot (composer stays hidden while expanded).
  await expect(page.locator('[data-acp-composer]')).toBeHidden();

  // Focus inside dock, then press Escape: dock minimizes, NEVER rejects, and reveals composer.
  await dock.locator('button').first().focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);

  // Typing "1" inside the composer textarea must NOT trigger permission approval.
  const input = page.locator('[data-acp-input-wrap] textarea');
  await expect(input).toBeVisible();
  await input.click();
  await input.type('1');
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
  await expect(batchBar.locator('button[aria-keyshortcuts], button[data-shortcut]')).toHaveCount(0);
  await page.locator('[data-acp-batch-allow]').click();
  const confirmation = page.locator('dialog[open]').filter({ has: page.locator('#confirmation-message') });
  await expect(confirmation).toContainText('src/a.ts');
  await expect(confirmation).toContainText('src/b.ts');
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
  await confirmation.getByRole('button', { name: /全部允许/ }).click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([
    ['a1', 'p1', 'allow-once'],
    ['a1', 'p2', 'allow-once'],
  ]);
});

test('changing only the tool kind or diff revokes a pending batch preview', async ({ page }) => {
  const make = (toolKind: string, newText: string) => ['first', 'second'].map(id => toolItem(id, {
    title: 'Check file', toolKind, content: [{ type: 'diff', path: 'src/a.ts', oldText: 'old', newText }],
    permission: { requestId: id, subject: 'src/a.ts', description: '', outcome: null,
      options: [{ optionId: 'permit', name: '允许一次', kind: 'allow_once' }] },
  }));
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'waiting_permission', pending: ['first', 'second'], timeline: make('read', 'a'),
  })] });
  await openWorkbench(page);
  for (const [seq, timeline] of [[2, make('delete', 'a')], [3, make('delete', 'b')]] as const) {
    await page.locator('[data-acp-batch-allow]').click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toContainText('src/a.ts');
    await page.evaluate(patch => (window as any).__acpSessionState('a1', patch), { seq, timeline });
    await dialog.getByRole('button', { name: /全部允许/ }).click();
    await expect(page.getByText('请求已变化，请重新核对。')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
  }
});

test('a partial batch result locates failed requests without exposing host errors or replaying the batch', async ({ page }) => {
  const ids = ['first', 'second', 'third'];
  await installAcpMock(page, {
    failPermissionRequests: { second: 'permission denied raw-host-error', third: 'RPC timeout' },
    conversations: [snapshot({
      id: 'a1', state: 'waiting_permission', pending: ids,
      timeline: ids.map(id => toolItem(id, {
        title: 'Run ' + id, permission: {
          requestId: id, subject: 'echo ' + id, description: '', outcome: null,
          options: [{ optionId: 'permit', name: '允许一次', kind: 'allow_once' }],
        },
      })),
    })],
  });
  await openWorkbench(page);
  const batch = page.locator('[data-acp-batch-allow]');
  await expect(batch).toHaveAttribute('data-variant', 'secondary');
  await batch.click();
  await page.locator('dialog[open]').getByRole('button', { name: /全部允许/ }).click();
  const result = page.locator('[data-acp-batch-result]');
  await expect(result).toContainText('Run second');
  await expect(result).toContainText('当前权限不足');
  await expect(result).toContainText('1 项待核对');
  await expect(batch).toHaveCount(0);
  await expect(page.getByText('raw-host-error')).toHaveCount(0);
  await result.locator('[data-acp-batch-locate="second"]').click();
  await expect(page.locator('[data-active-request-id="second"]')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.answers.length)).toBe(3);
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

  await expect(auth.locator('button[data-variant="primary"]')).toHaveCount(1);
  await auth.getByRole('button', { name: '浏览器登录', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.authentications)).toEqual([['a1', 'oauth']]);
  await expect(auth.locator('[data-acp-auth-error]')).toContainText('登录令牌已过期');
});

test('a long list of login methods stays scrollable in a split pane and keeps terminal and sign-out confirmations', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const agent = snapshot({ id: 'a1' }).agent!;
  await installAcpMock(page, {
    loginPreview: { program: 'test-cli', args: ['login', '--profile', 'My project'], directory: 'C:/work/project' },
    conversations: [snapshot({
      id: 'a1', state: 'auth_required', directory: 'C:/work/project',
      agent: { ...agent, logout: true, authMethods: Array.from({ length: 10 }, (_, i) => ({
        id: `method-${i}`, name: `账号 ${i + 1}`, type: 'agent' as const, description: '使用浏览器完成授权',
      })) },
      timeline: [agentMessage('m1', '请重新登录后继续。')],
    })],
  });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await body.evaluate(node => { node.style.maxWidth = '320px'; });
  const auth = body.locator('[data-acp-auth]');
  await expect(auth.getByText('Codex 需要登录', { exact: true })).toBeVisible();
  await expect(auth.getByText('需要登录', { exact: true })).toHaveCount(0);
  await expect(auth.locator('button[data-variant="primary"]')).toHaveCount(0);
  await expect(body.getByRole('log')).toBeInViewport({ ratio: 1 });
  expect(await auth.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  const terminal = auth.getByRole('button', { name: '用终端登录' });
  await terminal.focus();
  await expect(terminal).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('test-cli');
  await expect(dialog).toContainText('["login","--profile","My project"]');
  await expect(dialog).toContainText('C:/work/project');
  await page.keyboard.press('Escape');
  await expect(auth.getByRole('status')).toHaveText('没有打开登录终端。');
  await auth.getByRole('button', { name: '退出登录' }).click();
  await expect(dialog).toContainText('C:/work/project');
  await page.keyboard.press('Escape');
  await expect(auth.getByRole('status')).toHaveText('没有退出登录。');
  expect(await page.evaluate(() => (window as any).__acpTest.logouts)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
});

test('an endpoint without negotiated resume offers reconnect only at desktop width in English', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await installAcpMock(page, { theme: 'dark', conversations: [snapshot({
    id: 'endpoint', state: 'closed', nativeSessionId: 'native-ep',
    transport: { kind: 'http', target: 'endpoint', name: 'Endpoint', host: 'localhost', scheme: null, secure: false, auth: 'none', generation: 1, phase: 'closed', error: null },
    timeline: [agentMessage('original', 'Original history')],
  })] });
  await page.addInitScript(() => localStorage.setItem('cliora:language', 'en'));
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: 'Workbench', exact: true }).click();
  const tab = page.locator('[role="tab"][data-session-id="endpoint"]');
  if (!(await tab.isVisible())) {
    const ended = page.getByRole('complementary').getByRole('button', { name: /Ended/ }).first();
    if (await ended.isVisible()) await ended.click();
  }
  if (await tab.isVisible()) await tab.click();
  const reconnect = page.locator('[data-acp-ended-reconnect]');
  await expect(reconnect).toHaveText('Reconnect only');
  await expect(reconnect).toHaveAttribute('data-variant', 'primary');
  await expect(page.locator('[data-acp-ended-resume-history]')).toHaveCount(0);
  await reconnect.click();
  await expect(page.locator('[data-acp-endpoint-resume-banner]')).toContainText('cannot restore');
  await expect(page.locator('[data-acp-banner-resume-history]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__acpTest.resumes)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
});

test('endpoint reconnect resumes once, keeps the failed recovery visible and retries only the history step', async ({ page }) => {
  const agent = snapshot({ id: 'template' }).agent;
  await installAcpMock(page, { conversations: [snapshot({
    id: 'endpoint', state: 'closed', nativeSessionId: 'native-ep', agent: { ...agent, loadSession: true },
    transport: { kind: 'http', target: 'endpoint', name: 'Endpoint', host: 'localhost', scheme: null, secure: false, auth: 'none', generation: 1, phase: 'closed', error: null },
    timeline: [agentMessage('original', 'Original history')],
  })] });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="endpoint"]').click();
  const resume = page.locator('[data-acp-ended-resume-history]');
  await expect(resume).toHaveAttribute('data-variant', 'primary');
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke.bind(ipc);
    let once = true;
    ipc.invoke = (command: string, args: unknown) => {
      if (command === 'acp_resume_session' && once) {
        once = false;
        return Promise.reject({ message: '恢复服务暂时不可用' });
      }
      return invoke(command, args);
    };
  });
  await resume.click();
  await expect(page.getByRole('alert').filter({ hasText: '恢复服务暂时不可用' })).toBeVisible();
  await page.locator('[data-acp-banner-resume-history]').click();
  await expect(page.locator('[data-acp-endpoint-resume-banner]')).toHaveCount(0);
  expect(await page.evaluate(() => {
    const { reconnects, resumes, prompts } = (window as any).__acpTest;
    return { reconnects, resumes, prompts };
  })).toEqual({ reconnects: ['endpoint'], resumes: ['endpoint'], prompts: [] });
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
        agent: { ...snapshot({ id: 'template' }).agent, sessionCapabilities: { list: false, resume: true, delete: false, close: false, fork: false } },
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

test('approval keeps distinct command prefixes and lets the reader check the last input parameter', async ({ page }) => {
  const rawInput = JSON.stringify({
    command: 'npm run build', description: 'reason '.repeat(220), cwd: 'C:/work/secondary',
  });
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', state: 'waiting_permission', pending: ['perm-build'],
      timeline: [toolItem('call-build', {
        title: '运行 npm run build:mac', toolKind: 'execute', status: 'pending', rawInput,
        permission: { requestId: 'perm-build', subject: 'npm run', options: [
          { optionId: 'allow', name: '允许本次', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
        ] },
      })],
    })],
  });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock.locator('[data-permission-title]')).toHaveText('运行 npm run build:mac');
  await expect(dock.locator('[data-permission-subject]')).toHaveText('npm run');
  await expect(dock.locator('[data-permission-params]')).toContainText('command=npm run build ·');
  await dock.locator('[data-permission-preview-toggle]').click();
  const details = dock.locator('[data-permission-preview-details]');
  await expect(details).toContainText('C:/work/secondary');
  expect(JSON.parse(await details.innerText())).toEqual(JSON.parse(rawInput));
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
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

test('recovery keeps the draft, queue and error accessible in a short split without sending anything', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const draft = Array.from({ length: 9 }, (_, index) => `草稿第 ${index + 1} 行`).join('\n');
  const texts = ['先检查工作区。'.repeat(40), ...Array.from({ length: 8 }, (_, index) => `待处理任务 ${index + 2}`)];
  await page.addInitScript(text => {
    localStorage.setItem('cliora:acp-drafts', JSON.stringify({ a1: text }));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (value: string) => { (window as any).__copiedRecovery = value; } },
    });
  }, draft);
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'closed', nativeSessionId: 'native-r', endReason: 'exited', lastTurnReason: 'disconnected',
    timeline: [
      agentMessage('m1', '先完成了项目检查。'),
      { kind: 'notice', id: 'n1', level: 'error', code: 'disconnect', text: 'connection closed\n'.repeat(20), turnId: 'turn-1' },
      { kind: 'turn', id: 'turn', reason: 'disconnected', turnId: 'turn-1' },
    ],
    queue: { paused: false, error: '', items: texts.map((text, index) => ({ id: `q${index}`, text, labels: [], attachments: [], immediate: false, editing: false })) },
  })] });
  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a1"]');
  await body.evaluate(node => { node.style.maxWidth = '320px'; });
  const ended = body.locator('[data-acp-ended]');
  const primary = ended.locator('button[data-variant="primary"]');
  const unsent = ended.locator('[data-acp-unsent]');
  const draftRow = ended.locator('[data-acp-ended-draft]');
  const copied = () => page.evaluate(() => (window as any).__copiedRecovery);
  await expect(ended).toBeInViewport({ ratio: 1 });
  await expect(primary).toBeInViewport({ ratio: 1 });
  await expect(unsent).toBeInViewport({ ratio: 1 });
  await expect(draftRow).toBeInViewport({ ratio: 1 });
  await expect(ended.getByRole('button', { name: '导出 Markdown' })).toBeInViewport({ ratio: 1 });
  await draftRow.getByRole('button', { name: '复制草稿' }).click();
  await expect.poll(copied).toBe(draft);
  await unsent.getByRole('button', { name: '全部复制' }).click();
  await expect.poll(copied).toBe(texts.join('\n\n'));
  await ended.locator('[data-acp-ended-error] summary').click();
  await expect(ended.locator('[data-acp-ended-error] pre')).toBeVisible();
  const expandedPosition = await primary.boundingBox();
  await draftRow.locator('[aria-expanded]').click();
  await expect(draftRow.locator('p')).toHaveText(draft);
  await unsent.locator('[aria-expanded]').click();
  const rows = unsent.locator('[data-acp-unsent-item]');
  await expect(rows).toHaveCount(texts.length);
  await rows.first().getByRole('button', { name: '展开' }).click();
  await expect(rows.first().locator('p')).toHaveText(texts[0]);
  await rows.last().getByRole('button', { name: '复制这条消息' }).click();
  await expect.poll(copied).toBe(texts.at(-1));
  await expect(primary).toBeInViewport({ ratio: 1 });
  expect(await primary.boundingBox()).toEqual(expandedPosition);
  expect((await body.getByRole('log').boundingBox())!.height).toBeGreaterThan(90);
  const main = body.locator('[data-acp-main]');
  expect(await main.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => (window as any).__acpTest.launches)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__acpTest.prompts)).toEqual([]);
});

test('single AskUser card uses adaptive large layout, places title and full description above options, and supports 1-9 selection', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['el-single'],
        timeline: [
          agentMessage('m0', '先梳理了现有存储层和重启恢复链路。'),
          {
            kind: 'elicitation',
            id: 'elicitation:el-single',
            requestId: 'el-single',
            mode: 'form',
            message: '请确认归档状态的持久化策略',
            toolCallId: null,
            elicitationId: null,
            url: null,
            site: null,
            detail: null,
            decision: 'pending',
            requestedSchema: {
              type: 'object',
              required: ['strategy'],
              properties: {
                strategy: {
                  type: 'string',
                  title: '选择跨重启归档持久化方案',
                  description: '第一段说明：应用重启后本地会话 ID 会重新分配。\n第二段说明：所选方案将决定归档集合如何随恢复映射保持一致。',
                  oneOf: [
                    { const: 'remap', title: '前端持久 + restore 重映射', description: '零迁移成本，跟随 workbench_restore 自动更新 ID' },
                    { const: 'sqlite', title: '后端 SQLite 独立表', description: '需要新增表结构与前后端同步接口' },
                  ],
                },
                note: { type: 'string', title: '补充说明' },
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

  const dock = page.locator('[data-acp-ask-dock="expanded"][data-ask-surface="ask"]');
  await expect(dock).toBeVisible();
  // Single question has no redundant step progress bar and no confusing duplicate Decline button.
  await expect(dock.locator('[data-acp-ask-progress-bar]')).toHaveCount(0);
  await expect(dock.getByRole('button', { name: '拒绝回答' })).toHaveCount(0);
  await expect(dock.locator('[data-acp-ask-skip]')).toHaveCount(1);

  // Strict top-down visual order: title -> full description -> options -> optional note, zero clipping.
  const layout = await dock.evaluate((el) => {
    const dockRect = el.getBoundingClientRect();
    const titleRect = el.querySelector('[data-ask-step-title]')!.getBoundingClientRect();
    const descRect = el.querySelector('[data-ask-step-description]')!.getBoundingClientRect();
    const choiceRect = el.querySelector('[data-choice-mode="single"]')!.getBoundingClientRect();
    const noteRect = el.querySelector('[data-note-field]')!.getBoundingClientRect();
    return {
      dockTop: dockRect.top,
      titleTop: titleRect.top,
      titleBottom: titleRect.bottom,
      descTop: descRect.top,
      descBottom: descRect.bottom,
      choiceTop: choiceRect.top,
      choiceBottom: choiceRect.bottom,
      noteTop: noteRect.top,
      overflowX: el.scrollWidth > el.clientWidth + 1,
    };
  });
  expect(layout.titleTop).toBeGreaterThanOrEqual(layout.dockTop);
  expect(layout.descTop).toBeGreaterThanOrEqual(layout.titleBottom - 1);
  expect(layout.choiceTop).toBeGreaterThanOrEqual(layout.descBottom - 1);
  expect(layout.noteTop).toBeGreaterThanOrEqual(layout.choiceBottom - 1);
  expect(layout.overflowX).toBe(false);

  // Window-level 1-9 shortcut selects option 2 without immediately submitting.
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('2');
  await expect(dock.locator('[role="radio"][data-choice-value="sqlite"]')).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([]);

  await dock.getByLabel('补充说明').fill('需要兼容远端会话');
  await dock.locator('[data-acp-ask-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([
    ['a1', 'el-single', 'accept', { strategy: 'sqlite', note: '需要兼容远端会话' }],
  ]);
});

test('multi-field AskUser wizard tracks step progress, blocks mid-form Enter submit, keeps drafts across Escape, and jumps to missing required step', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['el-multi'],
        timeline: [
          {
            kind: 'elicitation',
            id: 'elicitation:el-multi',
            requestId: 'el-multi',
            mode: 'form',
            message: '请逐项确认发布配置',
            toolCallId: null,
            elicitationId: null,
            url: null,
            site: null,
            detail: null,
            decision: 'pending',
            requestedSchema: {
              type: 'object',
              required: ['storage', 'region', 'branch'],
              properties: {
                storage: {
                  type: 'string',
                  title: '存储后端',
                  description: '选择用于保存工作台状态的引擎',
                  oneOf: [
                    { const: 'sqlite', title: 'SQLite 本地库' },
                    { const: 'json', title: 'JSON 配置文件' },
                  ],
                },
                storage_note: { type: 'string', title: '存储备注' },
                region: {
                  type: 'string',
                  title: '发布区域',
                  enum: ['cn-east', 'us-west'],
                },
                branch: {
                  type: 'string',
                  title: '目标分支',
                },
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

  const dock = page.locator('[data-acp-ask-dock="expanded"][data-ask-surface="ask"]');
  await expect(dock).toBeVisible();
  const progress = dock.locator('[data-acp-ask-progress]');
  await expect(progress).toHaveText('已答 0 / 3');
  await expect(dock.locator('[data-ask-step]')).toHaveCount(3);

  // Step 1: window key "1" selects single choice and auto-advances to Step 2.
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('1');
  await expect(progress).toHaveText('已答 1 / 3');
  await expect(dock.locator('[data-ask-step="0"]')).toHaveAttribute('data-step-state', 'answered');
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');

  // Jump back to Step 1 via progress chip, add optional note, and press Enter on radio: advances without submitting mid-form!
  await dock.locator('[data-ask-step="0"]').click();
  await expect(dock.locator('[role="radio"][data-choice-value="sqlite"]')).toHaveAttribute('aria-checked', 'true');
  await dock.getByLabel('存储备注').fill('启用 WAL');
  await dock.locator('[role="radio"][data-choice-value="sqlite"]').focus();
  await page.keyboard.press('Enter');
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');
  expect(await page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([]);

  // Minimize via Escape and re-expand: step index and all drafts survive intact.
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-acp-ask-dock="minimized"]')).toContainText('已答 1/3');
  await page.locator('[data-acp-ask-expand]').click();
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');

  // Jump to Step 3 skipping required Step 2, fill branch, attempt submit -> locates Step 2 as missing!
  await dock.locator('[data-ask-step="2"]').click();
  await dock.getByRole('textbox', { name: '目标分支' }).fill('release/v2');
  await dock.locator('[data-acp-ask-submit]').click();
  await expect(dock.locator('[data-acp-ask-missing]')).toBeVisible();
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-step-state', 'missing');
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');
  expect(await page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([]);

  // Answer Step 2 -> auto-advances to Step 3 -> submit once with all answers.
  await dock.locator('[role="radio"][data-choice-value="us-west"]').click();
  await expect(dock.locator('[data-ask-step="2"]')).toHaveAttribute('data-current', 'true');
  await expect(progress).toHaveText('已答 3 / 3');
  await dock.locator('[data-acp-ask-submit]').click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([
    ['a1', 'el-multi', 'accept', { storage: 'sqlite', storage_note: '启用 WAL', region: 'us-west', branch: 'release/v2' }],
  ]);
});

test('concurrent AskUser requests unify in step wizard alongside ordinary permissions without losing drafts', async ({ page }) => {
  const perm = toolItem('call-perm-mix', {
    title: '执行检查',
    toolKind: 'execute',
    status: 'pending',
    permission: {
      requestId: 'perm-mix-1',
      subject: 'npm run lint',
      options: [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ],
      outcome: null,
    },
  });
  const elic = {
    kind: 'elicitation' as const,
    id: 'elicitation:el-mix-1',
    requestId: 'el-mix-1',
    mode: 'form' as const,
    message: '选择打包目标',
    toolCallId: null,
    elicitationId: null,
    url: null,
    site: null,
    detail: null,
    decision: 'pending' as const,
    requestedSchema: {
      type: 'object' as const,
      required: ['target'],
      properties: {
        target: { type: 'string' as const, title: '构建目标', enum: ['desktop', 'web'] },
      },
    },
    turnId: 'turn-1',
    subagent: null,
  };
  const question = toolItem('call-q-mix', {
    title: '是否开启源码映射',
    toolKind: 'other',
    status: 'pending',
    permission: {
      userQuestion: true,
      requestId: 'q-mix-1',
      description: '开启后便于排查线上堆栈',
      options: [
        { optionId: 'map-yes', name: '开启 SourceMap', kind: 'allow_once' },
        { optionId: 'map-no', name: '关闭 SourceMap', kind: 'allow_once' },
      ],
      outcome: null,
    },
  });

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['el-mix-1', 'q-mix-1', 'perm-mix-1'],
        timeline: [elic, question, perm],
      }),
    ],
  });
  await openWorkbench(page);

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  await expect(dock.locator('[data-dock-section="ask"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(dock.locator('[data-acp-ask-progress]')).toHaveText('已答 0 / 2');

  // Answer Step 1 (elicitation) -> auto-advances to Step 2 (userQuestion).
  await dock.locator('[role="radio"][data-choice-value="desktop"]').click();
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');
  await expect(dock.locator('[data-acp-ask-progress]')).toHaveText('已答 1 / 2');

  // Switch to Approvals section, approve permission, then return to Ask section: Step 1 draft is intact!
  await dock.locator('[data-dock-section="approvals"]').click();
  await expect(dock.locator('[data-card="permission"]')).toBeVisible();
  await dock.locator('[data-card="permission"]').getByRole('button', { name: /允许一次/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'perm-mix-1', 'allow-once']]);

  await dock.locator('[data-dock-section="ask"]').click();
  await expect(dock.locator('[data-acp-ask-progress]')).toHaveText('已答 1 / 2');
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');

  // Use window key "2" to pick option 2 on userQuestion step, then submit all answers serially!
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('2');
  await expect(dock.locator('[data-acp-ask-progress]')).toHaveText('已答 2 / 2');
  await dock.locator('[data-acp-ask-submit]').click();

  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([
    ['a1', 'el-mix-1', 'accept', { target: 'desktop' }],
  ]);
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([
    ['a1', 'perm-mix-1', 'allow-once'],
    ['a1', 'q-mix-1', 'map-no'],
  ]);
});

test('concurrent batch AskUser submit reports partial failures and preserves remaining drafts', async ({ page }) => {
  const q1 = toolItem('call-q-ok', {
    title: '选择日志级别',
    toolKind: 'other',
    status: 'pending',
    permission: {
      userQuestion: true,
      requestId: 'q-ok',
      options: [
        { optionId: 'info', name: 'Info', kind: 'allow_once' },
        { optionId: 'debug', name: 'Debug', kind: 'allow_once' },
      ],
      outcome: null,
    },
  });
  const q2 = toolItem('call-q-fail', {
    title: '选择上报通道',
    toolKind: 'other',
    status: 'pending',
    permission: {
      userQuestion: true,
      requestId: 'q-fail',
      options: [
        { optionId: 'stdout', name: 'Stdout', kind: 'allow_once' },
        { optionId: 'file', name: 'File', kind: 'allow_once' },
      ],
      outcome: null,
    },
  });

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['q-ok', 'q-fail'],
        timeline: [q1, q2],
      }),
    ],
  });
  await openWorkbench(page);
  await page.evaluate(() => {
    (window as any).__acpTest.failPermissionRequests['q-fail'] = '提问连接超时';
  });

  const dock = page.locator('[data-acp-ask-dock="expanded"][data-ask-surface="ask"]');
  await expect(dock).toBeVisible();
  await dock.locator('[data-choice-value="debug"]').click();
  await dock.locator('[data-choice-value="file"]').click();
  await expect(dock.locator('[data-acp-ask-progress]')).toHaveText('已答 2 / 2');

  await dock.locator('[data-acp-ask-submit]').click();

  const banner = dock.locator('[data-acp-ask-batch-result][data-has-issues="true"]');
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute('data-batch-succeeded', '1');
  await expect(banner).toHaveAttribute('data-batch-failed', '1');
  await expect(banner).toContainText('草稿已保留');

  // Simulate backend settling the succeeded q-ok request from snapshot.pending, leaving ONLY 1 failed userQuestion (q-fail).
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', { pending: ['q-fail'], seq: 2 });
    delete (window as any).__acpTest.failPermissionRequests['q-fail'];
  });

  // Even with only 1 remaining question, its saved draft stays selected and the submit button remains available for retry!
  await expect(dock.locator('[data-acp-ask-progress-bar]')).toHaveCount(0);
  await expect(dock.locator('[data-choice-value="file"]')).toHaveAttribute('data-selected', 'true');
  await expect(dock.locator('[data-acp-ask-submit]')).toBeVisible();

  await dock.locator('[data-acp-ask-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([
    ['a1', 'q-ok', 'debug'],
    ['a1', 'q-fail', 'file'],
    ['a1', 'q-fail', 'file'],
  ]);
});

test('resolving an earlier approval syncs activeSection to AskUser so newly arriving permissions never hijack 1-9 shortcuts, and boolean fields keep top-down order', async ({ page }) => {
  const initialPerm = toolItem('call-perm-first', {
    title: '读取状态',
    toolKind: 'execute',
    status: 'pending',
    permission: {
      requestId: 'perm-first',
      subject: 'git status',
      options: [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ],
      outcome: null,
    },
  });
  const askForm = {
    kind: 'elicitation' as const,
    id: 'elicitation:el-after-perm',
    requestId: 'el-after-perm',
    mode: 'form' as const,
    message: '请确认发布开关与策略',
    toolCallId: null,
    elicitationId: null,
    url: null,
    site: null,
    detail: null,
    decision: 'pending' as const,
    requestedSchema: {
      type: 'object' as const,
      required: ['mode'],
      properties: {
        enable_canary: {
          type: 'boolean' as const,
          title: '启用灰度发布',
          description: '开启后先向 10% 流量验证新版本，观察无异常再全量推进。',
        },
        mode: {
          type: 'string' as const,
          title: '回滚策略',
          enum: ['auto', 'manual'],
        },
      },
    },
    turnId: 'turn-1',
    subagent: null,
  };

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['perm-first', 'el-after-perm'],
        timeline: [initialPerm, askForm],
      }),
    ],
  });
  await openWorkbench(page);

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  // First pending item is approval, so dock opens on approvals.
  await expect(dock.locator('[data-dock-section="approvals"]')).toHaveAttribute('aria-pressed', 'true');

  // Approve perm-first and remove it from pending -> dock transitions to AskUser section.
  await dock.locator('[data-card="permission"]').getByRole('button', { name: /允许一次/ }).click();
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', { pending: ['el-after-perm'], seq: 2 });
  });
  await expect(dock).toHaveAttribute('data-ask-surface', 'ask');

  // Verify boolean field renders strictly top-down: title -> description -> switch control.
  const boolOrder = await dock.evaluate((el) => {
    const titleRect = el.querySelector('[data-ask-step-title]')!.getBoundingClientRect();
    const descRect = el.querySelector('[data-ask-step-description]')!.getBoundingClientRect();
    const switchRect = el.querySelector('[role="switch"]')!.getBoundingClientRect();
    return {
      titleBottom: titleRect.bottom,
      descTop: descRect.top,
      descBottom: descRect.bottom,
      switchTop: switchRect.top,
    };
  });
  expect(boolOrder.descTop).toBeGreaterThanOrEqual(boolOrder.titleBottom - 1);
  expect(boolOrder.switchTop).toBeGreaterThanOrEqual(boolOrder.descBottom - 1);

  // Move to Step 2 (single choice) and then have a NEW permission arrive asynchronously.
  await dock.locator('[data-acp-ask-next]').click();
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');

  await page.evaluate(() => {
    (window as any).__acpAskPermission('a1', {
      callId: 'call-perm-late',
      title: '危险命令',
      toolKind: 'execute',
      command: 'rm -rf tmp-cache',
      requestId: 'perm-late',
      options: [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ],
    });
  });

  // Dock MUST stay on AskUser (not snap to approvals), and pressing "1" selects AskUser option 1, NEVER approving perm-late!
  await expect(dock).toHaveAttribute('data-ask-surface', 'ask');
  await expect(dock.locator('[data-dock-section="ask"]')).toHaveAttribute('aria-pressed', 'true');
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('1');
  await expect(dock.locator('[role="radio"][data-choice-value="auto"]')).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'perm-first', 'allow-once']]);
});

test('active-turn elicitation preserves custom Other across multi-question steps without deadlocking send queue, and resolved elicitation folds cleanly without generic placeholder banner', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'running',
      pending: ['req-active-other'],
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '迁移数据库驱动并部署', truncated: false, turnId: 'turn-1', subagent: null },
        toolItem('call-inspect', { title: '读取 db.ts', toolKind: 'read', status: 'completed', turnId: 'turn-1' }),
        {
          kind: 'elicitation',
          id: 'elicitation:el-active',
          mode: 'form',
          message: 'The agent has a question.',
          requestedSchema: {
            type: 'object',
            properties: {
              driver: {
                type: 'string',
                title: 'Select database driver',
                anyOf: [
                  { const: 'postgres', title: 'PostgreSQL' },
                  { const: 'sqlite', title: 'SQLite' },
                  { type: 'string', title: 'Other' },
                ],
              },
              target: {
                type: 'string',
                title: 'Target environment',
                enum: ['staging', 'prod'],
                allowOther: true,
              },
            },
            required: ['driver', 'target'],
          },
          toolCallId: null,
          elicitationId: null,
          url: null,
          site: null,
          detail: null,
          decision: 'pending',
          requestId: 'req-active-other',
          turnId: 'turn-1',
          subagent: null,
        },
      ],
    })],
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  const dock = body.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();

  // 1. Minimize focused elicitation card via Escape to enqueue a follow-up prompt without deadlocking, then re-expand.
  await dock.locator('button').first().focus();
  await page.keyboard.press('Escape');
  await expect(body.locator('[data-acp-ask-dock="minimized"]')).toBeVisible();
  const composerInput = body.locator('[data-acp-input-wrap] textarea');
  await expect(composerInput).toBeVisible();
  await composerInput.fill('完成后顺便运行单测');
  await composerInput.press('Enter');
  await expect(body.locator('[data-acp-queue]')).toContainText('完成后顺便运行单测');
  await body.locator('[data-acp-ask-expand]').click();
  await expect(dock).toBeVisible();

  // 2. Step 1: choose Other and type custom driver, advance to Step 2, choose Other and type custom target,
  //    then step back and verify Step 1 preserved the custom Other text.
  await dock.locator('[data-choice-other]').click();
  await dock.locator('[data-acp-other-input="driver"]').fill('duckdb-custom');
  await dock.locator('[data-acp-ask-next]').click();
  await dock.locator('[data-choice-other]').click();
  await dock.locator('[data-acp-other-input="target"]').fill('eu-canary');
  await dock.locator('[data-acp-ask-prev]').click();
  await expect(dock.locator('[data-acp-other-input="driver"]')).toHaveValue('duckdb-custom');
  await dock.locator('[data-acp-ask-next]').click();
  await expect(dock.locator('[data-acp-other-input="target"]')).toHaveValue('eu-canary');

  // 3. Submit active-turn elicitation: structured custom Other answers reach host cleanly.
  await dock.locator('[data-acp-ask-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([
    ['a1', 'req-active-other', 'accept', { driver: 'duckdb-custom', target: 'eu-canary' }],
  ]);

  // 4. Host settles elicitation as accepted and turn finishes: pending dock disappears, resolved
  //    elicitation folds inside the collapsed process group (no dangling "需要你补充信息" +
  //    "The agent has a question." banner at the bottom of the turn).
  await page.evaluate(() => {
    (window as any).__acpSessionState('a1', {
      seq: 3,
      state: 'ready',
      pending: [],
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '迁移数据库驱动并部署', truncated: false, turnId: 'turn-1', subagent: null },
        {
          kind: 'tool', id: 'tool:call-inspect', callId: 'call-inspect', title: '读取 db.ts', toolKind: 'read',
          status: 'completed', content: [], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: null,
        },
        {
          kind: 'elicitation',
          id: 'elicitation:el-active',
          mode: 'form',
          message: 'The agent has a question.',
          requestedSchema: {
            type: 'object',
            properties: {
              driver: { type: 'string', title: 'Select database driver' },
            },
          },
          toolCallId: null,
          elicitationId: null,
          url: null,
          site: null,
          detail: null,
          decision: 'accepted',
          requestId: null,
          turnId: 'turn-1',
          subagent: null,
        },
        { kind: 'message', id: 'm1', role: 'agent', text: '已切换到 duckdb-custom 并在 eu-canary 完成部署。', truncated: false, turnId: 'turn-1', subagent: null },
        { kind: 'turn', id: 'end-1', reason: 'end_turn', turnId: 'turn-1' },
      ],
    });
  });

  await expect(body.locator('[data-acp-ask-dock]')).toHaveCount(0);
  const timeline = body.locator('[role="log"]');
  await expect(timeline).not.toContainText('需要你补充信息');
  await expect(timeline).not.toContainText('The agent has a question.');
  // Expanding the collapsed process shows the resolved record with past-tense label & meaningful schema title (no generic placeholder).
  const process = timeline.locator('[data-acp-process]').first();
  await expect(process).toBeVisible();
  await process.locator('button').first().click();
  const resolvedStep = process.locator('[data-item-id="elicitation:el-active"]');
  await expect(resolvedStep).toHaveAttribute('data-decision', 'accepted');
  await expect(resolvedStep).toContainText(/已补充信息|Information submitted/);
  await expect(resolvedStep).toContainText('Select database driver');
  await expect(resolvedStep).not.toContainText('The agent has a question.');
});

test('custom Other input preserves values sharing preset prefixes across single and multi-select, clears stale preset on Arrow navigation to Other, and handles multi-select Other digit shortcut', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'waiting_permission',
      pending: ['req-other-prefix'],
      timeline: [
        {
          kind: 'elicitation',
          id: 'elicitation:el-other-prefix',
          mode: 'form',
          message: '请确认部署目标和集群',
          requestedSchema: {
            type: 'object',
            required: ['target', 'clusters'],
            properties: {
              target: {
                type: 'string',
                title: '目标环境',
                enum: ['staging', 'prod'],
                allowOther: true,
              },
              clusters: {
                type: 'array',
                title: '目标集群',
                items: {
                  type: 'string',
                  anyOf: [
                    { const: 'staging', title: 'Staging' },
                    { const: 'prod', title: 'Production' },
                    { type: 'string', title: 'Other' },
                  ],
                },
              },
            },
          },
          toolCallId: null,
          elicitationId: null,
          url: null,
          site: null,
          detail: null,
          decision: 'pending',
          requestId: 'req-other-prefix',
          turnId: 'turn-1',
          subagent: null,
        },
      ],
    })],
  });
  await openWorkbench(page);

  const dock = page.locator('[data-acp-ask-dock="expanded"][data-ask-surface="ask"]');
  await expect(dock).toBeVisible();

  // Step 1 (single-choice): ArrowDown from 'prod' onto 'Other' clears the stale preset value.
  const prodRadio = dock.locator('[role="radio"][data-choice-value="prod"]');
  await prodRadio.focus();
  await page.keyboard.press(' ');
  await expect(prodRadio).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('ArrowDown');
  const otherRadio = dock.locator('[role="radio"][data-choice-other]');
  await expect(otherRadio).toHaveAttribute('aria-checked', 'true');
  await expect(prodRadio).toHaveAttribute('aria-checked', 'false');
  await expect(dock.locator('[data-acp-ask-progress]')).toHaveText('已答 0 / 2');

  // Typing 'prod-eu' character by character (passing through preset 'prod') never wipes or flips selection.
  const singleOtherInput = dock.locator('[data-acp-other-input="target"]');
  await singleOtherInput.click();
  await singleOtherInput.pressSequentially('prod-eu');
  await expect(singleOtherInput).toHaveValue('prod-eu');
  await expect(otherRadio).toHaveAttribute('aria-checked', 'true');
  await expect(prodRadio).toHaveAttribute('aria-checked', 'false');

  // Advance to Step 2 (multi-choice with Other).
  await dock.locator('[data-acp-ask-next]').click();
  await expect(dock.locator('[data-ask-step="1"]')).toHaveAttribute('data-current', 'true');

  // Window digit shortcut '3' toggles the multi-select Other checkbox and opens the input.
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('3');
  const multiOtherInput = dock.locator('[data-acp-other-input="clusters"]');
  await expect(multiOtherInput).toBeVisible();

  // Typing 'prod-eu' character by character must NOT check the 'prod' preset checkbox or clear the input.
  await multiOtherInput.click();
  await multiOtherInput.pressSequentially('prod-eu');
  await expect(multiOtherInput).toHaveValue('prod-eu');
  await expect(dock.locator('[data-choice-mode="multi"] [data-choice-value="prod"] input[type="checkbox"]')).not.toBeChecked();

  // Window digit shortcut '1' checks 'staging' while preserving custom 'prod-eu'.
  await dock.locator('[data-acp-ask-context]').focus();
  await page.keyboard.press('1');
  await expect(dock.locator('[data-choice-mode="multi"] [data-choice-value="staging"] input[type="checkbox"]')).toBeChecked();
  await expect(multiOtherInput).toHaveValue('prod-eu');

  // Submit and verify verbatim single & multi custom answers.
  await dock.locator('[data-acp-ask-submit]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.elicitationAnswers)).toEqual([
    ['a1', 'req-other-prefix', 'accept', { target: 'prod-eu', clusters: ['staging', 'prod-eu'] }],
  ]);
});

test('R2: docked edit/write permission approval card renders compact inline diff preview by default and supports folding', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        state: 'waiting_permission',
        pending: ['perm-edit-diff'],
        timeline: [
          {
            kind: 'tool',
            id: 'tool-edit-1',
            callId: 'call-edit-1',
            title: 'edit src/auth.ts',
            toolKind: 'edit',
            status: 'pending',
            content: [
              {
                type: 'diff',
                path: 'C:/work/src/auth.ts',
                oldText: 'export const timeout = 5000;\nexport const retry = 1;\n',
                newText: 'export const timeout = 15000;\nexport const retry = 3;\n',
                truncated: false,
                change: 'modify',
                oldPath: null,
                isBinary: false,
                partial: false,
              },
            ],
            locations: [{ path: 'C:/work/src/auth.ts', line: 1 }],
            rawInput: JSON.stringify({ file_path: 'src/auth.ts', old_string: '5000', new_string: '15000' }),
            capabilities: [],
            turnId: 'turn-1',
            subagent: null,
            permission: {
              requestId: 'perm-edit-diff',
              turnId: 'turn-1',
              options: [
                { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
                { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
              ],
            },
          },
        ],
      }),
    ],
  });
  await openWorkbench(page);

  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock).toBeVisible();
  // The tool location, diff path and raw path identify a single target.
  await expect(dock.locator('[data-permission-target]')).toHaveText(['src/auth.ts:1']);
  await expect(dock.locator('[data-permission-params]')).toContainText('old_string=5000');
  await dock.locator('[data-permission-preview-toggle]').click();
  await expect(dock.locator('[data-permission-preview-details]')).toContainText('"file_path": "src/auth.ts"');
  await dock.locator('[data-permission-preview-toggle]').click();
  // Inline diff preview is visible immediately WITHOUT clicking expand!
  const inlineDiff = dock.locator('[data-permission-inline-diff]');
  await expect(inlineDiff).toBeVisible();
  await expect(inlineDiff).toContainText('export const timeout = 5000;');
  await expect(inlineDiff).toContainText('export const timeout = 15000;');
  await expect(dock.locator('[data-permission-diff-stats]')).toContainText('+2');
  await expect(dock.locator('[data-permission-diff-stats]')).toContainText('−2');

  // Toggle collapses and re-expands cleanly.
  const toggleBtn = dock.locator('[data-permission-diff-toggle]');
  await toggleBtn.click();
  await expect(inlineDiff).toHaveCount(0);
  await toggleBtn.click();
  await expect(inlineDiff).toBeVisible();

  // Approving directly works cleanly.
  await dock.getByRole('button', { name: /允许本次/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([
    ['a1', 'perm-edit-diff', 'allow_once'],
  ]);
  expect(pageErrors).toEqual([]);
});

test('a split pane keeps long question and approval tabs reachable without pushing the answers out of view', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const questions = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`field${index}`, {
    type: 'string', title: 'Choose a rollout strategy', enum: ['Gradual', 'Preview only', 'Full release'],
  }]));
  const options = [
    { optionId: 'once-read', name: 'Allow read', kind: 'allow_once' },
    { optionId: 'once-write', name: 'Allow write', kind: 'allow_once' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ];
  const ids = Array.from({ length: 9 }, (_, index) => 'p' + index);
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', state: 'waiting_permission', pending: ['q1', ...ids],
      timeline: [
        agentMessage('intro', 'The preview is ready.'),
        { kind: 'elicitation', id: 'el1', requestId: 'q1', mode: 'form', message: 'Confirm release settings',
          toolCallId: null, elicitationId: null, url: null, site: null, detail: null, decision: 'pending',
          requestedSchema: { type: 'object', properties: questions }, turnId: 'turn-1', subagent: null },
        ...ids.map((id, index) => toolItem(id, {
          title: `Run node --test tests/native/layout-${index}.test.mjs`, toolKind: 'execute', status: 'pending',
          rawInput: JSON.stringify({ directory: 'C:/work/' + 'long-path/'.repeat(16) }),
          permission: { requestId: id, options },
        })),
      ],
    })],
  });
  await page.addInitScript(() => localStorage.setItem('cliora:language', 'en'));
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: 'Workbench', exact: true }).first().click();
  const body = page.locator('[data-acp-body="a1"]');
  await body.evaluate(node => { node.style.maxWidth = '320px'; });
  const dock = body.locator('[data-acp-ask-dock="expanded"]');
  await dock.locator('[data-dock-section="ask"]').click();
  await dock.getByRole('tab').first().focus();
  await page.keyboard.press('End');
  await expect(dock.getByRole('tab').last()).toBeInViewport({ ratio: 1 });
  await expect(dock.getByRole('radio').first()).toBeInViewport({ ratio: 1 });
  const prev = dock.locator('[data-acp-ask-prev]');
  await expect(prev).toHaveAccessibleName('Previous');
  await expect(prev.locator('svg')).toBeVisible();
  const skip = (await dock.locator('[data-acp-ask-skip]').boundingBox())!;
  expect(Math.abs(skip.y - (await prev.boundingBox())!.y)).toBeLessThan(2);

  await dock.locator('[data-dock-section="approvals"]').click();
  const panel = dock.locator('[data-acp-ask-body]');
  await panel.evaluate(node => { node.scrollTop = node.scrollHeight; });
  expect(await panel.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await dock.getByRole('tab').first().focus();
  await page.keyboard.press('End');
  const last = dock.getByRole('tab').last();
  await expect(last).toHaveAccessibleName(/layout-8/);
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(dock.locator('[data-permission-title]')).toBeInViewport({ ratio: 1 });
  await expect(dock.locator('[data-option-kind="allow_once"]')).toHaveCount(2);
  await expect(dock.locator('[data-variant="primary"]')).toHaveCount(0);
  await expect(dock.getByRole('button', { name: 'Reject', exact: true })).toBeInViewport({ ratio: 1 });
  expect(await dock.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  expect(await panel.evaluate(node => node.scrollTop)).toBe(0);
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
});

test('approval targets preserve distinct line numbers and allow reviewing every path before answering', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const outside = '/shared/' + 'a-long-folder-name/'.repeat(9) + 'release.txt';
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1',
      state: 'waiting_permission',
      pending: ['perm-many'],
      timeline: [
        toolItem('edit', {
          title: '编辑配置', toolKind: 'edit', status: 'pending',
          locations: [
            { path: 'src/a.ts', line: null }, { path: 'C:/work/src/a.ts', line: 0 },
            { path: 'src/a.ts', line: 17 }, { path: 'src/a.ts', line: 17 },
            { path: 'src/b.ts', line: null }, { path: 'src/c.ts', line: null },
            { path: outside, line: null },
          ],
          rawInput: JSON.stringify({ path: 'src/a.ts', mode: 'create' }),
          permission: { requestId: 'perm-many', options: [{ optionId: 'no', name: '拒绝', kind: 'reject_once' }] },
        }),
      ],
    })],
  });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  const targets = dock.locator('[data-permission-target]');
  await expect(targets).toHaveText(['src/a.ts:0', 'src/a.ts:17', 'src/b.ts']);
  const toggle = dock.locator('[data-permission-targets-toggle]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(targets).toHaveText(['src/a.ts:0', 'src/a.ts:17', 'src/b.ts', 'src/c.ts', outside]);
  expect((await dock.boundingBox())!.height).toBeLessThan(480 / 2);
  const scrollBody = dock.locator('[data-acp-ask-body]');
  expect(await scrollBody.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await targets.last().scrollIntoViewIfNeeded();
  expect(await targets.last().evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await expect(dock.getByRole('button', { name: '拒绝' })).toBeInViewport({ ratio: 1 });
  await toggle.click();
  await expect(targets).toHaveCount(3);
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
});

test('a turn that failed because a needed program did not start says so and what to do', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({ id: 'a1', lastTurnReason: 'failed', timeline: [
    { kind: 'message', id: 'u1', role: 'user', text: '你好', truncated: false, turnId: 'turn-1', subagent: null },
    { kind: 'notice', id: 'n1', level: 'error', code: 'prompt_failed', text: 'agent 未能完成本轮：Internal error: write EPIPE', turnId: 'turn-1', subagent: null },
    { kind: 'turn', id: 'end-1', reason: 'failed', turnId: 'turn-1', subagent: null },
  ] })] });
  await openWorkbench(page);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  const card = page.locator('[data-acp-body="a1"]').getByRole('alert').filter({ hasText: 'EPIPE' });
  await expect(card).toContainText('agent 依赖的程序没有启动');
  await expect(card.locator('[data-acp-failure-cause="program"]')).toContainText('安装并登录');
  // The agent's own words stay readable.
  await expect(card).toContainText('Internal error: write EPIPE');
});
