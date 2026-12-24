import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';

const SMARTPHONE_PATH_PREFIX = 'M8.5 2.5h7a2 2 0 0 1 2 2v15';

test('R2: single-track Cmd+K exposes workbench context commands, cross-page navigation, and single-source theme sync', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work',
        info: { title: '统一命令面板测试', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '检查统一命令面板', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m1', '准备就绪。', { turnId: 'turn-1' }),
          { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
        ],
      }),
    ],
  });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // Both sidebar quick-jump button and Mod+K open the exact same single-track CommandPalette.
  await page.getByRole('button', { name: /快速前往/ }).click();
  const palette = page.locator('[data-command-palette]');
  await expect(palette).toBeVisible();
  await expect(page.locator('[data-workbench-command-palette]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await expect(palette.locator('[data-command-palette-filter="all"]')).toBeVisible();
  await expect(palette.locator('[data-command-palette-filter="actions"]')).toBeVisible();

  // Workbench context commands (including 4-column grid preset) and global page navigation coexist.
  const search = palette.getByRole('combobox');
  await search.fill('4 列');
  await expect(palette.locator('[data-command-id="action:grid-4c"]')).toBeVisible();
  await search.fill('深色');
  await palette.locator('[data-command-id="theme-dark"]').click();
  await expect(palette).toBeHidden();

  // Theme stays single-source synced across <html data-theme>, sidebar theme toggle, and Settings -> General.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('radiogroup', { name: '主题' }).getByRole('radio', { name: '深色' })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);

  // From inside workbench, single-track Cmd+K navigates directly to other pages (e.g. 首页).
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('首页');
  await palette.locator('[data-command-id="page-home"]').click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R3: right-hand 2-view Inspector switches cleanly between Changes/Diff and Steps without legacy Side-chat or Git Delivery panels', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const mainSnap = snapshot({
    id: 'a1',
    directory: 'C:/work',
    info: { title: '右侧面板协同验证', updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '分析缓存边界', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('edit-1', {
        title: '编辑 cache.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/cache.ts', oldText: 'export const ttl = 10;\n', newText: 'export const ttl = 60;\n' }],
        locations: [{ path: 'C:/work/src/cache.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '缓存 TTL 已调整为 60s。', { turnId: 'turn-1' }),
      { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
    ],
  });

  await installAcpMock(page, {
    conversations: [mainSnap],
    checkpoints: {
      available: true,
      reason: null,
      items: [{ turnId: 'turn-1', promptPreview: '分析缓存边界', createdAtMs: 1730000000000, changedFiles: 1, paths: ['C:/work/src/cache.ts'] }],
    },
    reviewFiles: { 'C:/work/src/cache.ts': { baseText: 'export const ttl = 10;\n', currentText: 'export const ttl = 60;\n' } },
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toBeVisible();

  await page.locator('[data-tool="inspector"]').click();
  const inspector = body.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole('tab')).toHaveCount(2);
  await expect(body.locator('[data-acp-side-chat]')).toHaveCount(0);

  await inspector.locator('[data-acp-inspector-file="C:/work/src/cache.ts"]').click();
  await expect(body.locator('[data-acp-diff-drawer]')).toBeVisible();
  await expect(body.locator('[data-acp-diff-git-delivery-toggle]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('R14: async subagents stay visible while running, auto-fold into AcpProcess with unified 完成 copy on normal completion, auto-expand on Find, and stay visible on failure', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a-r14',
        state: 'running',
        directory: 'C:/work',
        info: { title: 'R14 异步子任务回归', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '并行排查安全与性能', truncated: false, turnId: 'turn-1', subagent: null },
          {
            kind: 'subagent',
            id: 'sub:sec',
            sessionId: 'child-sec',
            parent: null,
            title: '安全审计',
            description: '检查鉴权链路',
            state: 'running',
            stopReason: '',
            summary: '',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
          {
            kind: 'subagent',
            id: 'sub:perf',
            sessionId: 'child-perf',
            parent: null,
            title: '性能分析',
            description: '定位慢查询 R14FindNeedleToken',
            state: 'running',
            stopReason: '',
            summary: '',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'turn-1',
          },
        ],
      }),
      snapshot({
        id: 'a-r14-fail',
        state: 'ready',
        directory: 'C:/work',
        info: { title: 'R14 失败子任务保留', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'fu1', role: 'user', text: '执行双子任务验证失败态', truncated: false, turnId: 'fturn-1', subagent: null },
          {
            kind: 'subagent',
            id: 'sub:ok',
            sessionId: 'child-ok',
            parent: null,
            title: 'Lint 检查',
            description: '执行静态检查',
            state: 'completed',
            stopReason: 'end_turn',
            summary: '无告警',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'fturn-1',
          },
          {
            kind: 'subagent',
            id: 'sub:err',
            sessionId: 'child-err',
            parent: null,
            title: '集成测试',
            description: '执行集成测试',
            state: 'failed',
            stopReason: 'error',
            summary: '连接超时失败',
            cwd: null,
            additionalDirectories: null,
            capabilities: [],
            plan: [],
            config: [],
            usage: null,
            turnId: 'fturn-1',
          },
          agentMessage('fm1', '集成测试子任务失败，请处理。', { turnId: 'fturn-1' }),
          { kind: 'turn', id: 'ft1-end', turnId: 'fturn-1', reason: 'end_turn' },
        ],
      }),
    ],
  });

  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a-r14"]');
  const log = body.getByRole('log');

  // 1. Running parallel subagents stay visibly open in [data-acp-subagent-group] with running state.
  const group = log.locator('[data-acp-subagent-group]');
  await expect(group).toBeVisible();
  await expect(group).toHaveAttribute('data-state', 'running');
  await expect(group).toContainText('进行中');

  // Manually toggle a child open while running; completion must still auto-fold into AcpProcess.
  await group.locator('[data-acp-subagent="child-sec"] button[aria-expanded]').first().click();

  // 2. Both subagents complete normally & turn ends -> auto-folds into AcpProcess with unified "已完成" copy (no "已停下").
  await page.evaluate(() => {
    const conv = (window as any).__acpTest.conversations.find((item: any) => item.id === 'a-r14');
    const next = conv.timeline.map((item: any) => (
      item.kind === 'subagent'
        ? { ...item, state: 'completed', stopReason: 'end_turn', summary: `${item.title} 已全部通过` }
        : item
    ));
    next.push(
      { kind: 'message', id: 'm-done', role: 'agent', text: '全部子任务正常完成。', truncated: false, turnId: 'turn-1', subagent: null },
      { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
    );
    (window as any).__acpSessionState('a-r14', { state: 'ready', timeline: next, seq: 2 });
  });

  await expect(group).toHaveCount(0);
  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await expect(proc).not.toHaveAttribute('data-open', 'true');

  // Expand AcpProcess to verify both subagents are preserved with unified "已完成" wording.
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc.locator('[data-acp-subagent="child-sec"]')).toContainText('已完成');
  await expect(proc.locator('[data-acp-subagent="child-sec"]')).not.toContainText('已停下');
  await expect(proc.locator('[data-acp-subagent="child-perf"]')).toContainText('已完成');
  await expect(proc.locator('[data-acp-subagent="child-perf"]')).not.toContainText('已停下');

  // Collapse again, then use in-page Find -> auto-expands AcpProcess & highlights the matched token.
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await page.keyboard.press('ControlOrMeta+Shift+F');
  const findPanel = page.locator('[role="search"][data-find-mode]');
  await expect(findPanel).toBeVisible();
  await findPanel.getByRole('searchbox').fill('R14FindNeedleToken');
  await expect(proc).toHaveAttribute('data-open', 'true');
  await expect(proc.locator('mark')).toContainText('R14FindNeedleToken');
  await page.keyboard.press('Escape');

  // 3. Failed subagent group stays explicitly visible on main canvas (never folded into AcpProcess).
  await page.locator('[role="tab"][data-session-id="a-r14-fail"]').click();
  const failBody = page.locator('[data-acp-body="a-r14-fail"]');
  const failGroup = failBody.locator('[data-acp-subagent-group]');
  await expect(failGroup).toBeVisible();
  await expect(failGroup).toHaveAttribute('data-state', 'failed');
  await expect(failGroup.locator('[data-acp-subagent="child-err"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R4 & R10: launcher exposes compare toggle visibly and keeps 720px narrow compare candidate rows free of horizontal overflow', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 720, height: 760 });
  await installAcpMock(page, { conversations: [] });
  await page.addInitScript(() => {
    const win = window as any;
    const origInvoke = win.__TAURI_INTERNALS__.invoke.bind(win.__TAURI_INTERNALS__);
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'list_projects') {
        return [{ id: 'p-git', name: 'cliora-repo', path: 'C:/repos/cliora-repo', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
      }
      if (command === 'worktree_base_preview') {
        const isGit = String(args.directory ?? '').includes('cliora-repo');
        return isGit
          ? { kind: 'default', reference: 'origin/main', commit: 'abc1234', shortCommit: 'abc1234', remote: 'origin', branch: 'main', proposedBranch: 'cliora/compare', degraded: null, configuredDefault: null, candidates: ['origin/main'], available: true, reason: null }
          : { kind: 'default', reference: null, commit: null, shortCommit: null, remote: null, branch: null, proposedBranch: null, degraded: null, configuredDefault: null, candidates: [], available: false, reason: 'not_git_repo' };
      }
      if (command === 'workbench_git_context') {
        return { branch: 'main', commit: 'abc1234', worktree: 'cliora-repo', repository: 'cliora-repo' };
      }
      return origInvoke(command, args);
    };
  });
  await openWorkbench(page);

  const toggle = page.locator('[data-launcher-compare-toggle]');
  await expect(toggle).toBeVisible();
  await toggle.click();

  const compare = page.locator('[data-compare-launcher]');
  await expect(compare).toBeVisible();
  await expect(page.locator('[data-launcher-compare-banner]')).toBeVisible();
  await page.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /cliora-repo/ }).click();
  await compare.locator('[data-compare-add-candidate]').click();
  await expect(compare.locator('[data-compare-candidate-row]')).toHaveCount(3);

  // Redesigned Compare panel uses Cliora's FilterSelect & Segmented controls with zero native <select> elements
  // and hides the redundant single-session inline worktree card.
  await expect(compare.locator('select')).toHaveCount(0);
  await expect(page.locator('[data-launcher-inline-worktree]')).toHaveCount(0);
  await expect(compare.locator('[data-compare-base-ref]')).toBeVisible();

  // Clicking a candidate's tool picker opens Cliora's FilterSelect popover and switches tool cleanly.
  const firstToolTrigger = compare.locator('[data-compare-candidate-tool="0"]');
  await firstToolTrigger.click();
  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();
  const claudeOption = listbox.getByRole('option', { name: /Claude Code/ });
  if (await claudeOption.count()) {
    await claudeOption.first().click();
    await expect(firstToolTrigger).toContainText('Claude Code');
  } else {
    await page.keyboard.press('Escape');
  }

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.locator('[data-launcher-compare-exit]').click();
  await expect(compare).toHaveCount(0);
  await expect(toggle).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R8: library provides standalone Secrets tab without leaking plaintext while prompt editor retains [data-prompt-secrets], CodeEditor, tag chips, and delete', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(() => {
    const secrets = [
      {
        id: 'sec-1',
        alias: 'PROD_API_KEY',
        version: 1,
        updatedAt: 1790758800,
        status: 'available',
      },
    ];
    const items = [
      {
        id: 'prompt-1',
        kind: 'prompt',
        title: '发布前检查',
        body: '请使用 {{cliora-secret:sec-1}} 检查环境。',
        category: '发布,安全',
        projectId: null,
        version: 1,
        updatedAt: 1790758800,
      },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_library_items') return items.filter((item) => item.kind === args.kind);
          if (command === 'list_prompt_secret_page') return { items: secrets, total: secrets.length, matched: secrets.length, grantCounts: {}, directReadIds: [], offset: 0 };
          if (command === 'list_prompt_secrets') return secrets;
          if (command === 'list_secret_installations' || command === 'list_secret_executors' || command === 'list_secret_audit' || command === 'list_secret_grants') return [];
          if (command === 'list_mcp_definitions' || command === 'list_mcp_placements' || command === 'list_skill_packages' || command === 'list_rule_placements') return [];
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();

  // 1. Standalone Secrets tab is directly reachable at the top level and never leaks plaintext values.
  const secretsTab = page.getByRole('tablist', { name: '资料类型' }).getByRole('tab', { name: '密钥', exact: true });
  await expect(secretsTab).toBeVisible();
  await secretsTab.click();
  const standaloneVault = page.locator('[data-prompt-secrets][data-secret-standalone="true"]');
  await expect(standaloneVault).toBeVisible();
  await expect(standaloneVault).toContainText('PROD_API_KEY');
  await expect(standaloneVault).not.toContainText('super-secret-plaintext');

  // 2. Prompt editor preserves CodeEditor, interactive tag chips, delete action, and embedded [data-prompt-secrets].
  await page.getByRole('tablist', { name: '资料类型' }).getByRole('tab', { name: '提示词', exact: true }).click();
  await page.getByRole('button', { name: '发布前检查', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.code-editor')).toBeVisible();
  await expect(dialog.locator('[data-prompt-secrets]')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /删除/ })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(pageErrors).toEqual([]);
});

test('R9 & R13: AcpEndpoints draft test avoids persistence on cancel, Settings search auto-expands mobile disclosures, dark AcpCustomAgents dialog stays readable, and desktop shows smartphone icon', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, { conversations: [], endpoints: [] });
  await page.addInitScript(() => {
    const win = window as any;
    const origInvoke = win.__TAURI_INTERNALS__.invoke.bind(win.__TAURI_INTERNALS__);
    win.__acpTest.registryEntries = [
      {
        id: 'dark-demo-agent',
        name: 'Dark Demo Agent',
        version: '2.0.0',
        description: 'Dark theme readability check',
        repository: 'https://github.com/example/dark-demo-agent',
        homepage: null,
        command: 'npx',
        args: ['-y', '@example/dark-demo-agent@2.0.0'],
        packageSpec: 'npx:@example/dark-demo-agent@2.0.0',
        sourceId: 'official',
        sourceName: 'Official ACP Registry',
        sourceUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
      },
    ];
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'mobile_remote_status') {
        return {
          config: {
            enabled: true,
            bindPort: 37219,
            keepAwake: false,
            allowPersistentRules: false,
            hostName: 'Studio-Mac',
            hostId: 'host-demo',
            hostPubkeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
            tunnelUrl: '',
            relayUrl: '',
            relayRoomId: '',
            hasRelayToken: false,
            notifyAlwaysExternal: false,
            updatedAt: 1765600000,
          },
          hostFingerprint: 'A1B2-C3D4-E5F6-0718',
          running: true,
          listenAddr: '0.0.0.0:37219',
          listenError: null,
          endpoints: [{ kind: 'lan', url: 'ws://192.168.1.10:37219/ws', priority: 10 }],
          relay: { state: 'disabled', error: null, url: null, roomId: null },
          quickTunnel: { available: false, binaryPath: null, state: 'idle', publicUrl: null, error: null, startedAt: null },
          webBundleEmbedded: true,
          activeConnections: [],
          activeDeviceCount: 0,
          pairedDeviceCount: 0,
          pendingSecretApprovals: 0,
        };
      }
      if (command === 'mobile_remote_list_devices' || command === 'mobile_remote_list_notify_channels' || command === 'mobile_remote_audit_log') return [];
      return origInvoke(command, args);
    };
  });

  await openWorkbench(page);

  // 1. R13: Desktop sidebar mobile remote capsule renders the dedicated smartphone icon.
  const capsule = page.locator('[data-mobile-remote-capsule]');
  await expect(capsule).toBeVisible();
  await expect(capsule.locator('svg path').first()).toHaveAttribute('d', new RegExp(`^${SMARTPHONE_PATH_PREFIX}`));

  // 2. Open Settings -> verify Mobile Remote category tab also uses smartphone icon.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  const mobileTab = settings.getByRole('tab', { name: /手机远程控制/ });
  await expect(mobileTab.locator('svg path').first()).toHaveAttribute('d', new RegExp(`^${SMARTPHONE_PATH_PREFIX}`));

  // 3. R9: Settings search hits ACP Endpoints -> draft test uses acp_test_endpoint_draft without persisting on cancel.
  const searchBox = settings.getByRole('searchbox');
  await searchBox.fill('ACP 端点');
  await settings.getByRole('button', { name: /ACP 端点/ }).first().click();
  const endpointSection = settings.locator('#acp-endpoint-settings');
  await expect(endpointSection).toBeVisible();
  await endpointSection.getByRole('button', { name: /新增端点|添加端点/ }).first().click();

  await endpointSection.getByLabel('名称').fill('Unsaved Draft Endpoint');
  await endpointSection.getByLabel('地址').fill('https://draft.example.com/acp');
  await endpointSection.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(endpointSection.getByRole('status')).toContainText('fixture-agent');

  const draftTestMetrics = await page.evaluate(() => ({
    draftTests: (window as any).__acpTest.endpointDraftTests.length,
    saves: (window as any).__acpTest.endpointSaves.length,
    endpoints: (window as any).__acpTest.endpoints.length,
  }));
  expect(draftTestMetrics).toEqual({ draftTests: 1, saves: 0, endpoints: 0 });

  await endpointSection.getByRole('button', { name: '取消', exact: true }).click();
  await expect(endpointSection).not.toContainText('Unsaved Draft Endpoint');
  expect(await page.evaluate(() => (window as any).__acpTest.endpoints.length)).toBe(0);

  // 4. R9: Settings search jumping to collapsed Mobile Remote notification section auto-expands it.
  await searchBox.fill('离线通知');
  await settings.getByRole('button', { name: /离线通知/ }).first().click();
  const notifyCard = settings.locator('#settings-mobile-notify');
  await expect(notifyCard).toBeVisible();
  await expect(notifyCard.locator('button[aria-expanded="true"]').first()).toBeVisible();

  // 5. R1 & R9: Switch to Dark theme -> CLI Tools -> Custom ACP Agent confirmation uses dark-readable standard GuideDialog.
  await settings.getByRole('tab', { name: '通用', exact: true }).click();
  await settings.getByRole('radiogroup', { name: '主题' }).getByRole('radio', { name: '深色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await settings.getByRole('tab', { name: 'CLI 工具', exact: true }).click();
  const customSection = settings.locator('#acp-custom-agents-settings');
  await expect(customSection).toBeVisible();
  await customSection.getByRole('radio', { name: /ACP Registry/ }).click();
  const installTrigger = customSection.locator('[data-registry-entry-id="dark-demo-agent"] button');
  await installTrigger.click();

  const confirmDialog = page.locator('[data-acp-custom-agent-confirm]');
  await expect(confirmDialog).toBeVisible();
  const bg = await confirmDialog.evaluate((el) => {
    const dialog = el.closest('dialog') ?? el;
    return getComputedStyle(dialog).backgroundColor;
  });
  // Dark surface must never regress to light white (#ffffff / rgb(255, 255, 255)).
  expect(bg).not.toBe('rgb(255, 255, 255)');
  await page.keyboard.press('Escape');
  await expect(confirmDialog).toHaveCount(0);
  await expect(installTrigger).toBeFocused();
  expect(pageErrors).toEqual([]);
});

test('R4 & R10: keyboard focus loops restore focus on Escape for RunningSend interrupt confirm & CompareSummaryDrawer, and WorktreeSettings radiogroup supports arrow-key navigation', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const runningSnap = snapshot({
    id: 'a-run',
    state: 'running',
    directory: 'C:/repos/cliora-repo',
    foreground: { ...snapshot({ id: 'a-run' }).foreground, actionTurnId: 'turn-1' },
    agent: { ...snapshot({ id: 'a-run' }).agent!, sessionCapabilities: { ...snapshot({ id: 'a-run' }).agent!.sessionCapabilities, steer: false } },
    info: { title: '运行中中断聚焦闭环', updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '执行长任务', truncated: false, turnId: 'turn-1', subagent: null },
    ],
  });

  await installAcpMock(page, { conversations: [runningSnap] });
  await page.addInitScript(() => {
    const win = window as any;
    const origInvoke = win.__TAURI_INTERNALS__.invoke.bind(win.__TAURI_INTERNALS__);
    let worktreeLaunch = 'direct';
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_launch_settings') {
        const base = await origInvoke(command, args);
        return { ...base, worktreeLaunch };
      }
      if (command === 'set_worktree_launch') {
        worktreeLaunch = String(args.mode ?? 'direct');
        const base = await origInvoke('get_launch_settings', {});
        return { ...base, worktreeLaunch };
      }
      if (command === 'list_projects') {
        return [{ id: 'p-git', name: 'cliora-repo', path: 'C:/repos/cliora-repo', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
      }
      if (command === 'worktree_prepare' || command === 'worktree_default_base') return null;
      if (command === 'list_worktree_ledger') return [];
      if (command === 'worktree_base_preview') {
        const isGit = String(args.directory ?? '').includes('cliora-repo');
        return isGit
          ? { kind: 'default', reference: 'origin/main', commit: 'abc1234', shortCommit: 'abc1234', remote: 'origin', branch: 'main', proposedBranch: 'cliora/compare', degraded: null, configuredDefault: null, candidates: ['origin/main'], available: true, reason: null }
          : { kind: 'default', reference: null, commit: null, shortCommit: null, remote: null, branch: null, proposedBranch: null, degraded: null, configuredDefault: null, candidates: [], available: false, reason: 'not_git_repo' };
      }
      if (command === 'workbench_git_context') {
        return { branch: 'main', commit: 'abc1234', worktree: 'cliora-repo', repository: 'cliora-repo' };
      }
      return origInvoke(command, args);
    };
  });

  await openWorkbench(page);

  // 1. RunningSend interrupt confirmation dialog: Escape closes and returns focus to composer textarea.
  const body = page.locator('[data-acp-body="a-run"]');
  await expect(body).toBeVisible();
  const composerInput = body.locator('[data-acp-input-wrap] textarea');
  await composerInput.fill('需要中断发送的补充消息');
  await body.locator('[data-acp-switch-send]').click();
  await expect(body.locator('[data-acp-enqueue]')).toHaveText('中断后发送');
  await body.locator('[data-acp-enqueue]').click();
  const interruptConfirm = page.locator('[data-acp-confirm-action]');
  await expect(interruptConfirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(interruptConfirm).toHaveCount(0);
  await expect(composerInput).toHaveValue('需要中断发送的补充消息');
  await expect(composerInput).toBeFocused();

  // 2. CompareSummaryDrawer: initial focus lands inside drawer and Escape returns focus to original trigger.
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await page.locator('[data-launcher-compare-toggle]').click();
  await page.getByRole('button', { name: '工作目录 / 项目' }).click();
  await page.getByRole('option', { name: /cliora-repo/ }).click();
  await page.locator('[data-launcher-input]').fill('比较两个方案的焦点闭环');
  await page.locator('[data-launcher-input]').press('Control+Enter');

  const summaryTrigger = page.locator('[data-group-kind="compare"] [data-compare-group-summary]').first();
  await expect(summaryTrigger).toBeVisible();
  await summaryTrigger.click();
  const summaryDrawer = page.locator('[data-compare-summary-drawer]');
  await expect(summaryDrawer).toBeVisible();
  await expect(summaryDrawer.locator('[data-compare-summary-close]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(summaryDrawer).toHaveCount(0);
  await expect(summaryTrigger).toBeFocused();

  // 3. WorktreeSettings radiogroup supports ArrowRight/ArrowLeft switching both focus and checked state.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  await settings.getByRole('tab', { name: '工作树', exact: true }).click();

  const launchGroup = settings.getByRole('radiogroup', { name: '启动偏好' });
  const directRadio = launchGroup.getByRole('radio').nth(0);
  const worktreeRadio = launchGroup.getByRole('radio').nth(1);
  await expect(directRadio).toHaveAttribute('aria-checked', 'true');
  await directRadio.focus();
  await expect(directRadio).toBeFocused();

  await page.keyboard.press('ArrowRight');
  await expect(worktreeRadio).toBeFocused();
  await expect(worktreeRadio).toHaveAttribute('aria-checked', 'true');
  await expect(directRadio).toHaveAttribute('aria-checked', 'false');

  await page.keyboard.press('ArrowLeft');
  await expect(directRadio).toBeFocused();
  await expect(directRadio).toHaveAttribute('aria-checked', 'true');
  await expect(worktreeRadio).toHaveAttribute('aria-checked', 'false');

  expect(pageErrors).toEqual([]);
});

test('launcher error actions route configuration errors to tool config and switch mode when terminal fallback fails', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await installAcpMock(page, {
    launchSettings: { interaction: 'acp', selected: 'workbench' },
    conversations: [],
  });
  await page.addInitScript(() => {
    const win = window as any;
    const origInvoke = win.__TAURI_INTERNALS__.invoke;
    win.__launchCalls = [];
    win.__launchErrorMode = 'configuration';
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'launch_cli') {
        const req = args?.request ?? args ?? {};
        win.__launchCalls.push({ interaction: req.interaction ?? null, toolId: req.toolId ?? null });
        if (win.__launchErrorMode === 'configuration') {
          throw {
            code: 'native_error',
            message: '最后应用的账号身份快照未知，请明确使用配置后重试；不会退回默认目录',
            action: '检查工具版本、原生文件和作用范围后重试；原配置不会自动清空。',
            data_directory: null,
            launch_stage: 'configuration',
          };
        }
        throw {
          code: 'native_error',
          message: req.interaction === 'terminal' ? '无法启动终端进程' : '无法以 ACP 对话启动：未检测到入口',
          action: '请检查本地工具后重试。',
          data_directory: null,
          launch_stage: req.interaction === 'terminal' ? 'terminal' : 'tool',
        };
      }
      return origInvoke(command, args);
    };
  });

  await openWorkbench(page);
  const errorBanner = page.locator('[data-launcher-error]');

  // 1. Configuration error shows "前往工具配置" instead of futile "改用终端在此目录启动".
  await page.getByRole('button', { name: /开始对话/ }).click();
  await expect(errorBanner).toBeVisible();
  await expect(errorBanner).toHaveAttribute('data-launcher-error-stage', 'configuration');
  await expect(errorBanner).toContainText('最后应用的账号身份快照未知');
  await expect(errorBanner.getByRole('button', { name: '改用终端在此目录启动' })).toHaveCount(0);
  const openConfigBtn = errorBanner.locator('[data-launcher-error-open-tool="config"]');
  await expect(openConfigBtn).toBeVisible();
  await expect(openConfigBtn).toContainText('前往工具配置');

  // Clicking "前往工具配置" navigates to Tools (connections) page.
  await openConfigBtn.click();
  await expect(page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true })).toHaveAttribute('aria-current', 'page');

  // 2. Return to Workbench, trigger a generic ACP failure -> "改用终端在此目录启动" is shown.
  // Clicking it invokes terminal launch; if that also fails, launcher visibly switches to 终端 mode and hides the fallback button.
  await page.evaluate(() => { (window as any).__launchErrorMode = 'acp_then_terminal'; });
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: /开始对话/ }).click();
  await expect(errorBanner).toBeVisible();
  const fallbackBtn = errorBanner.getByRole('button', { name: '改用终端在此目录启动' });
  await expect(fallbackBtn).toBeVisible();

  await fallbackBtn.click();
  await expect(fallbackBtn).toHaveCount(0);
  await expect(errorBanner).toContainText('无法启动终端进程');
  await expect(page.getByRole('radiogroup', { name: '启动方式' }).getByRole('radio', { name: '终端' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('button', { name: /打开终端/ })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__launchCalls);
  expect(calls.map((c: any) => c.interaction)).toEqual(['acp', 'acp', 'terminal']);

  expect(pageErrors).toEqual([]);
});

test('in-directory host write accesses fold into AcpProcess and InstallPanel shows path, detail, and native update button', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const insideWrite = (id: string, path: string, nextLine: string) => ({
    kind: 'access',
    id,
    accessKind: 'write',
    path,
    detail: null,
    decision: 'inside',
    requestId: null,
    diff: {
      path,
      oldText: 'void main() {}\n',
      newText: `void main() {\n  // ${nextLine}\n}\n`,
      truncated: false,
      previousOmitted: false,
    },
    turnId: 'turn-1',
    subagent: null,
    userPath: null,
  });

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a-writes',
        toolId: 'kimi_code',
        state: 'ready',
        directory: '/work/Rillight',
        info: { title: '宿主写入归入过程折叠', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '修复投屏接收页', truncated: false, turnId: 'turn-1', subagent: null },
          insideWrite('w1', 'lib/casting/relay/relay_receiver_page.dart', 'pass 1'),
          insideWrite('w2', 'lib/casting/relay/relay_receiver_page.dart', 'pass 2'),
          insideWrite('w3', 'lib/casting/relay/relay_receiver_page.dart', 'pass 3'),
          insideWrite('w4', 'lib/app/app.dart', 'app 1'),
          insideWrite('w5', 'lib/app/app.dart', 'app 2'),
          insideWrite('w6', 'lib/casting/relay/relay_receiver_page.dart', 'pass 4'),
          agentMessage('m-done', '已完成全部 6 处写入修改。', { turnId: 'turn-1' }),
          { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
        ],
      }),
    ],
  });

  await page.addInitScript(() => {
    const win = window as any;
    const origInvoke = win.__TAURI_INTERNALS__.invoke;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'get_registered_tool_workspace' || command === 'get_tool_workspace') {
        const tool = args?.tool ?? 'open_code';
        return {
          effectiveContextId: null,
          nativeContextError: null,
          customPath: null,
          profiles: [],
          common: null,
          binding: null,
          snapshots: [],
          recoveryNeeded: [],
          appliedFileState: 'unchecked',
          probe: {
            tool,
            latestVersionSupported: true,
            selectedPath: '/Users/demo/.opencode/bin/opencode',
            upgradeCommand: 'opencode upgrade',
            installCommand: 'npm install -g @opencode/cli',
            nativeInstallCommand: null,
            npmInstallCommand: 'npm install -g @opencode/cli',
            installUrl: 'https://opencode.ai/docs/',
            upgradeHint: '使用 opencode upgrade 或原安装来源更新。',
            dependencies: [],
            nativeFiles: [],
            nativeWrites: { state: 'supported', reason: '' },
            interfaceFormats: [],
            providerPresets: [],
            connectionPolicy: { supported: false, reason: '' },
            installations: [
              {
                path: '/Users/demo/.opencode/bin/opencode',
                source: 'native',
                version: '2.4.5',
                status: 'available',
                detail: null,
              },
              {
                path: '/Users/demo/.nvm/versions/node/v26.13.0/bin/opencode',
                source: 'npm_shim',
                version: null,
                status: 'probe_failed',
                detail: "Error: @opencode/cli's postinstall script was not run.",
              },
            ],
          },
        };
      }
      if (command === 'cli_latest_version') {
        return '2.6.5';
      }
      return origInvoke(command, args);
    };
  });

  await openWorkbench(page);
  const body = page.locator('[data-acp-body="a-writes"]');
  const log = body.getByRole('log');

  // 1. All 6 in-directory host writes fold cleanly into ONE collapsed AcpProcess with 2 aggregated changed files.
  const proc = log.locator('[data-acp-process]').first();
  await expect(proc).toBeVisible();
  await expect(proc).not.toHaveAttribute('data-open', 'true');
  await expect(proc).toContainText('6 步');
  await expect(proc.locator('[data-acp-process-files-link]')).toContainText('2 个文件');
  // Zero loose access-record cards spamming the main canvas outside AcpProcess.
  await expect(log.locator('[data-card="access-record"]')).toHaveCount(0);

  // Expanding AcpProcess reveals all 6 write records inside the process body.
  await proc.locator('button[aria-expanded]').first().click();
  await expect(proc).toHaveAttribute('data-open', 'true');
  await expect(proc.locator('[data-card="access-record"]')).toHaveCount(6);

  // 2. Navigate to Tools page -> InstallPanel displays native update button AND clearly labels the broken alternate copy with path & detail.
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  const summary = page.locator('summary', { hasText: '安装与更新' }).first();
  await expect(summary).toBeVisible();
  await summary.click();
  const failBanner = page.locator('[data-secondary]', { hasText: '另有安装未能运行 · opencode' });
  await expect(failBanner).toBeVisible();
  await expect(failBanner).toContainText('/Users/demo/.nvm/versions/node/v26.13.0/bin/opencode');
  await expect(failBanner).toContainText("@opencode/cli's postinstall script was not run.");
  await expect(page.getByRole('button', { name: /更新/ }).first()).toBeVisible();

  expect(pageErrors).toEqual([]);
});
