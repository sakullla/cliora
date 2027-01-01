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

  // The rest of the card is one click away. A digit inside the menu answers nothing, Esc closes only the menu.
  await expect(dock.getByText('暂不处理')).toHaveCount(0);
  const more = dock.locator('[data-permission-more]');
  await more.click();
  const menu = page.locator('[data-workbench-menu="root"]');
  await expect(menu.locator('[data-acp-ask-context]')).toBeFocused();
  await expect(menu.locator('[data-permission-dismiss]')).toBeVisible();
  await expect(menu.locator('[data-permission-always-rule]')).toContainText('git status');
  await page.keyboard.press('1');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(dock).toBeVisible();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);
  await page.keyboard.press('1');
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'perm-1', 'allow-once']]);
});

test('the approval menu saves the offered rule only when its own entry is chosen', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', state: 'waiting_permission', pending: ['perm-1'],
      timeline: [toolItem('call-1', {
        title: 'git status --short', toolKind: 'execute', status: 'pending',
        permission: {
          requestId: 'perm-1', subject: null, description: null, outcome: null,
          options: [{ optionId: 'allow-once', name: '允许一次', kind: 'allow_once' }],
          ruleCandidate: { toolKind: 'execute', commandPrefix: 'git status', label: 'git status' },
        },
      })],
    })],
  });
  await openWorkbench(page);
  const more = page.locator('[data-permission-more]');
  await more.click();
  // Viewing the step answers nothing and saves nothing.
  await page.locator('[data-workbench-menu="root"] [data-acp-ask-context]').click();
  expect(await page.evaluate(() => [(window as any).__acpTest.answers, (window as any).__acpTest.ruleAdds])).toEqual([[], []]);
  await more.click();
  await page.locator('[data-permission-always-rule]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.ruleAdds)).toEqual([['a1', 'perm-1']]);
});

test('numbered labels are the one way between approvals, and "not now" leaves only the shown request', async ({ page }) => {
  const ask = (id: string) => toolItem(`call-${id}`, {
    title: `运行 ${id}`, toolKind: 'execute', status: 'pending',
    permission: {
      requestId: id, subject: `npm run ${id}`, description: null, outcome: null,
      options: [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ],
    },
  });
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', state: 'waiting_permission', pending: ['p1', 'p2', 'p3'], timeline: [ask('p1'), ask('p2'), ask('p3')] })],
  });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  const tab = (id: string) => dock.locator(`[data-ask-tab="${id}"]`);
  await expect(dock.locator('[data-acp-ask-prev], [data-acp-ask-next], [data-acp-ask-index]')).toHaveCount(0);

  await tab('p1').focus();
  for (const [key, id] of [['ArrowRight', 'p2'], ['End', 'p3'], ['ArrowRight', 'p1'], ['ArrowLeft', 'p3'], ['Home', 'p1'], ['ArrowDown', 'p2']]) {
    await page.keyboard.press(key);
    await expect(tab(id)).toBeFocused();
    await expect(tab(id)).toHaveAttribute('aria-selected', 'true');
    await expect(dock).toHaveAttribute('data-active-request-id', id);
  }
  // Every option with a digit keeps its button; a lasting one is only focused by its digit.
  await expect(dock.locator('[data-shortcut]')).toHaveCount(3);
  await page.keyboard.press('2');
  await expect(dock.locator('[data-option-kind="allow_always"]')).toBeFocused();
  expect(await page.evaluate(() => (window as any).__acpTest.answers)).toEqual([]);

  // The arrows reach the menu after the last option.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(dock.locator('[data-permission-more]')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.locator('[data-permission-dismiss]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.answers)).toEqual([['a1', 'p2', null]]);
});

test('login keeps one main action; the other ways, the terminal and the sign-out sit in one menu', async ({ page }) => {
  const agent = snapshot({ id: 'template' }).agent!;
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', state: 'auth_required', nativeSessionId: null,
      agent: {
        ...agent, logout: true,
        authMethods: [
          { id: 'chatgpt', name: 'ChatGPT', description: '在浏览器中完成授权', type: 'agent' },
          { id: 'sso', name: '企业账号', description: '由公司登录页完成', type: 'agent' },
          { id: 'key', name: 'API 密钥', description: '设置 OPENAI_API_KEY', type: 'env_var' },
        ],
      } as typeof agent,
    })],
  });
  await openWorkbench(page);
  const card = page.locator('[data-acp-auth]');
  await expect(card.locator('button')).toHaveCount(2);
  await expect(card.locator('[data-variant="primary"]')).toHaveText(/ChatGPT/);

  const more = card.locator('[data-acp-auth-more]');
  await more.click();
  const menu = page.locator('[data-workbench-menu="root"]');
  await expect(menu.locator('[data-acp-login-method="sso"]')).toContainText('由公司登录页完成');
  await expect(menu.locator('[data-acp-login-terminal]')).toBeVisible();
  await expect(menu.locator('[data-acp-login-other="key"]')).toContainText('OPENAI_API_KEY');

  // Signing out and the terminal login still ask first; refusing runs neither.
  await menu.locator('[data-acp-logout]').click();
  const confirmation = page.locator('dialog[open]').filter({ has: page.locator('#confirmation-message') });
  await expect(confirmation).toContainText('C:/work');
  await page.keyboard.press('Escape');
  await expect(card.locator('[data-acp-auth-outcome]')).toBeVisible();
  await more.click();
  await menu.locator('[data-acp-login-terminal]').click();
  await expect(confirmation).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  expect(await page.evaluate(() => [(window as any).__acpTest.logouts, (window as any).__acpTest.launches])).toEqual([[], []]);

  await more.click();
  await menu.locator('[data-acp-login-method="sso"]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.authentications)).toEqual([['a1', 'sso']]);
});

test('a failed turn offers retry, with editing and the error text in its menu', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({
      id: 'a1', lastTurnReason: 'failed',
      timeline: [
        { kind: 'message', id: 'u1', role: 'user', text: '检查构建', truncated: false, turnId: 'turn-1', subagent: null },
        { kind: 'notice', id: 'n1', level: 'error', code: 'prompt_failed', text: 'agent 未能完成本轮：连接中断', turnId: 'turn-1', subagent: null },
        { kind: 'turn', id: 't1', turnId: 'turn-1', reason: 'failed', subagent: null } as any,
      ],
    })],
  });
  await openWorkbench(page);
  const actions = page.locator('[data-acp-turn-retry]');
  await expect(actions.locator('button')).toHaveCount(2);
  await expect(actions.locator('[data-acp-retry="send"]')).toBeVisible();
  await actions.locator('[data-acp-retry-more]').click();
  const menu = page.locator('[data-workbench-menu="root"]');
  await expect(menu.getByRole('menuitem')).toHaveCount(2);
  await menu.locator('[data-acp-retry="edit"]').click();
  await expect(page.locator('[data-acp-input-wrap] textarea')).toHaveValue('检查构建');
  expect(await page.evaluate(() => (window as any).__acpTest.prompts.length)).toBe(0);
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

test('a command card names the variables it adds and hides the values of secrets', async ({ page }) => {
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'waiting_permission', pending: ['now'],
    timeline: [{
      kind: 'access', id: 'access:now', requestId: 'now', accessKind: 'execute', path: 'D:/shared', detail: 'node run.js', decision: 'pending',
      environment: [{ name: 'PATH', value: 'D:/tools' }, { name: 'API_KEY', value: 'canary-value' }], diff: null, userPath: null, turnId: 'turn-1', subagent: null,
    }] as never,
  })] });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock.locator('[data-acp-access-environment]')).toHaveText('PATH=D:/tools\nAPI_KEY=[REDACTED]');
  await expect(dock.locator('[data-acp-access-masked]')).toHaveText('已隐藏 1 处疑似密钥');
  await expect(page.locator('body')).not.toContainText('canary-value');
  await page.evaluate(() => (window as any).__acpSessionState('a1', { seq: 9, state: 'auth_required' }));
  await expect(page.locator('[data-card="access"]:not([data-docked]) [data-acp-access-environment]')).toBeVisible();
});

test('a command that may be cut says so on the card and in the record, without other choices', async ({ page }) => {
  const access = (id: string, decision: string, length: number) => ({
    kind: 'access' as const, id: 'access:' + id, requestId: id, accessKind: 'command' as const, path: 'D:/shared', detail: 'x'.repeat(length),
    decision, diff: null, userPath: null, turnId: 'turn-1', subagent: null,
  });
  await installAcpMock(page, { conversations: [snapshot({
    id: 'a1', state: 'waiting_permission', pending: ['now'],
    timeline: [access('long', 'allowed_once', 2000), access('short', 'allowed_once', 1999), access('now', 'pending', 2000)] as never,
  })] });
  await openWorkbench(page);
  const dock = page.locator('[data-acp-ask-dock="expanded"]');
  await expect(dock.locator('[data-acp-access-incomplete]')).toHaveText('只收到部分内容，后面可能还有');
  await expect(dock.locator('[data-shortcut]')).toHaveCount(3);
  const notes = await page.locator('[data-card="access-record"]').evaluateAll((items) => items.map((item) => [item.getAttribute('data-item-id'), !!item.querySelector('[data-acp-access-incomplete]')]));
  expect(notes).toEqual([['access:long', true], ['access:short', false]]);
  // While the login has the dock, the card stands in the conversation itself.
  await page.evaluate(() => (window as any).__acpSessionState('a1', { seq: 9, state: 'auth_required' }));
  const card = page.locator('[data-card="access"]:not([data-docked])');
  await expect(card.locator('[data-acp-access-incomplete]')).toBeVisible();
  await expect(card.locator('button')).toHaveCount(3);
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
  // One main action; everything else shows after one click.
  await expect(ended.locator('[data-acp-ended-resume][data-variant="primary"]')).toHaveCount(1);
  await expect(ended.locator('button')).toHaveCount(2);
  const more = ended.locator('[data-acp-ended-more]');
  const menu = page.locator('[data-workbench-menu="root"]');
  await more.click();
  for (const id of ['new', 'terminal', 'export', 'diagnostics']) await expect(menu.locator(`[data-acp-ended-${id}]`)).toBeVisible();

  // Export Markdown dialog opens cleanly from ended bar.
  await menu.locator('[data-acp-ended-export]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  // Resume ended session launches with the recorded nativeSessionId.
  await ended.locator('[data-acp-ended-resume]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.map((entry: any) => entry.resumeNativeId ?? null))).toContain('native-ended-1');

  // Switch back to ended a1 and verify New conversation launches cleanly.
  await endedTab.click();
  await more.click();
  await menu.locator('[data-acp-ended-new]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.length)).toBe(2);
});

