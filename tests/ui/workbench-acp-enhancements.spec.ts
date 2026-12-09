import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openPaneMenuItem, openWorkbench, snapshot } from './acpMock';

/**
 * End-to-end Playwright regressions covering ACP R2–R9 enhancements:
 * - R2: Endpoint reconnect / resume-history on closed transport + EndpointLaunchOptions forwarding
 * - R3/R4: Real Git worktree changes, Unified/Split diff view preference, per-session isolated diff
 *          review comments, insert-to-draft & plain-text direct send without sweeping tray attachments
 * - R5: Local Git pre-turn checkpoints, external-edit conflict warning, safe revert + host notice
 * - R6: Capability-gated `session/fork` vs editable-summary continuation (History, Menu, Turn Outline)
 * - R7: Mermaid strict SVG + source toggle, LaTeX + currency guard, controlled image preview & blocking
 * - R8: Multi-category `@` mentions (Files/Git/Terminal/Prompt + Endpoint isolation) & suggestions chips
 * - R9: Sanitized Markdown export (Header button, Menu, EndedBar; Save, Cancel, Copy, secret redaction)
 */

const panelOf = (page: Page, id = 'a1') => page.locator(`[data-acp="true"][data-pane-session="${id}"]`);
const inputOf = (panel: Locator, toolName = 'Codex') => panel.getByRole('combobox', { name: `给 ${toolName} 的消息`, exact: true })
  .or(panel.getByRole('textbox', { name: `给 ${toolName} 的消息`, exact: true }));
const testState = (page: Page) => page.evaluate(() => (window as any).__acpTest);
const userMessage = (id: string, text: string, turnId = 'turn-1') => ({
  kind: 'message' as const,
  id,
  role: 'user' as const,
  text,
  truncated: false,
  turnId,
  subagent: null,
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SECRET_TOKEN = '{{cliora-secret:11111111-2222-4333-8444-555555555555}}';

async function pasteImage(target: Locator, name: string) {
  await target.evaluate((node, { name, data }) => {
    const transfer = new DataTransfer();
    const body = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    transfer.items.add(new File([body], name, { type: 'image/png' }));
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, { name, data: PNG });
}

test('R2: disconnected endpoint EndedBar reconnects before resuming history and live reconnect shows inline resume banner', async ({ page }) => {
  const closedEndpoint = snapshot({
    id: 'e1',
    toolId: 'endpoint',
    directory: '',
    state: 'closed',
    endReason: 'exited',
    nativeSessionId: 'ep-native-1',
    timeline: [userMessage('u1', '检查端点状态'), agentMessage('m1', '网关响应正常。')],
    services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
    transport: {
      kind: 'websocket',
      target: 'endpoint',
      name: '团队网关',
      host: 'agent.example.com',
      scheme: 'wss',
      secure: true,
      auth: 'bearer',
      generation: 1,
      phase: 'closed',
      error: null,
    },
  });
  await installAcpMock(page, { interaction: 'acp', conversations: [closedEndpoint] });
  await openWorkbench(page);
  const panel = panelOf(page, 'e1');
  const ended = panel.locator('[data-acp-ended]');
  await expect(ended).toBeVisible();
  await expect(ended.locator('[data-acp-ended-reconnect]')).toBeVisible();
  await expect(ended.locator('[data-acp-ended-resume-history]')).toBeVisible();
  await expect(ended.locator('[data-acp-ended-export]')).toBeVisible();

  // Clicking "恢复历史" on an already-closed endpoint transport must reconnect FIRST, then resume.
  await ended.locator('[data-acp-ended-resume-history]').click();
  await expect.poll(async () => (await testState(page)).reconnects).toEqual(['e1']);
  await expect.poll(async () => (await testState(page)).resumes).toEqual(['e1']);
  await expect(panel.locator('[data-code="transportResumed"]')).toBeVisible();
  await expect(panel.locator('[data-acp-ended]')).toHaveCount(0);

  // Drop the connection again and click "建立新连接" only: conversation becomes live with an inline resume-history banner.
  await page.evaluate(() => (window as any).__acpSessionState('e1', {
    state: 'closed',
    endReason: 'exited',
    seq: 20,
    transport: {
      kind: 'websocket',
      target: 'endpoint',
      name: '团队网关',
      host: 'agent.example.com',
      scheme: 'wss',
      secure: true,
      auth: 'bearer',
      generation: 2,
      phase: 'closed',
      error: null,
    },
  }));
  await expect(panel.locator('[data-acp-ended-reconnect]')).toBeVisible();
  await panel.locator('[data-acp-ended-reconnect]').click();
  await expect.poll(async () => (await testState(page)).reconnects).toEqual(['e1', 'e1']);
  const banner = panel.locator('[data-acp-endpoint-resume-banner]');
  await expect(banner).toBeVisible();
  await banner.locator('[data-acp-banner-resume-history]').click();
  await expect.poll(async () => (await testState(page)).resumes).toEqual(['e1', 'e1']);
  await expect(banner).toHaveCount(0);
});

test('R3 & R4: worktree changes, Split diff persistence, per-session review comments, and plain-text send preserving composer attachments', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 860 });
  const imageAgent = {
    protocolVersion: 1,
    agentInfo: null,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false },
    loadSession: false,
    authMethods: [],
    systemPrompt: { append: false, override: false },
    logout: false,
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/repo',
        agent: imageAgent,
        timeline: [userMessage('u1', '检查改动'), agentMessage('m1', '已完成修改。')],
      }),
      snapshot({
        id: 'a2',
        directory: 'C:/work/other',
        agent: imageAgent,
        timeline: [userMessage('u2', '另一个会话'), agentMessage('m2', '无批注。')],
      }),
      snapshot({
        id: 'e1',
        toolId: 'endpoint',
        directory: '',
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
        transport: { kind: 'http', target: 'endpoint', name: '远程网关', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'none', generation: 1, phase: 'ready', error: null },
        timeline: [agentMessage('em1', '远程端点会话')],
      }),
    ],
    worktreeChanges: {
      a1: {
        available: true,
        reason: null,
        branch: 'feat/ux-review',
        truncated: false,
        files: [
          { path: 'src/app.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 2, deletions: 1 },
          { path: 'src/helper.ts', oldPath: null, status: 'untracked', staged: false, unstaged: true, additions: 1, deletions: 0 },
        ],
      },
      a2: {
        available: true,
        reason: null,
        branch: 'main',
        truncated: false,
        files: [],
      },
    },
    worktreeDiffs: {
      'src/app.ts': {
        path: 'src/app.ts',
        oldPath: null,
        change: 'modify',
        oldText: 'export const version = 1;\nexport function run() { return false; }\n',
        newText: 'export const version = 2;\nexport function run() { return true; }\n',
        isBinary: false,
        truncated: false,
      },
      'src/helper.ts': {
        path: 'src/helper.ts',
        oldPath: null,
        change: 'add',
        oldText: null,
        newText: 'export const helper = true;\n',
        isBinary: false,
        truncated: false,
      },
    },
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'a1');

  // Open Inspector even when tool-reported changed files are 0: Changes tab still loads real Git worktree changes.
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panel.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await inspector.locator('[data-acp-inspector-tab="changes"]').click();
  await expect(inspector.locator('[data-acp-inspector-worktree-meta]')).toContainText('feat/ux-review');
  await expect(inspector.locator('[data-acp-inspector-file="src/app.ts"]')).toBeVisible();
  await expect(inspector.locator('[data-acp-inspector-file="src/helper.ts"]')).toBeVisible();

  // Open src/app.ts diff -> lazy worktree file diff loads -> switch to Split view and verify localStorage persistence.
  await inspector.locator('[data-acp-inspector-file="src/app.ts"]').click();
  await expect.poll(async () => (await testState(page)).worktreeDiffQueries).toEqual([['a1', 'src/app.ts']]);
  const drawer = inspector.locator('[data-acp-diff-drawer]');
  await expect(drawer).toBeVisible();
  await drawer.locator('[data-diff-view-mode="split"]').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cliora.acp.diffViewMode'))).toBe('split');

  // Add a line-level review comment carrying a secret placeholder verbatim.
  await drawer.locator('[data-diff-comment-add]').first().click();
  await drawer.locator('[data-diff-comment-input]').fill(`请确认版本升级和 ${SECRET_TOKEN}`);
  await drawer.locator('[data-diff-comment-save]').click();
  await expect(drawer.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();

  // Per-session isolation: switching to a2 must show zero comments; switching back keeps a1's comment.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  const panel2 = panelOf(page, 'a2');
  await page.locator('[data-tool="inspector"]').click();
  await expect(panel2.locator('[data-acp-inspector-comments-bar]')).toHaveCount(0);
  await page.locator('[role="tab"][data-session-id="a1"]').click();
  await expect(drawer.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();

  // Close the focused Diff overlay to put unrelated text and an image attachment in the composer tray,
  // then re-open the Diff overlay and click "直接发送" on the review comments bar.
  await drawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(drawer).toHaveCount(0);
  const input = inputOf(panel);
  await input.fill('我还在写另一个草稿');
  await pasteImage(input, 'keep-me.png');
  await expect(panel.getByRole('img', { name: '图片 图片 1 · keep-me.png' })).toBeVisible();
  await inspector.locator('[data-acp-inspector-file="src/app.ts"]').click();
  await expect(drawer).toBeVisible();

  await drawer.locator('[data-acp-diff-comments-send]').click();
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(1);
  const sentPrompt = (await testState(page)).prompts[0];
  const sentAttachments = (await testState(page)).attachments[0];
  expect(sentPrompt[0]).toBe('a1');
  expect(sentPrompt[1]).toContain('## Diff Review (1 comment)');
  expect(sentPrompt[1]).toContain('src/app.ts');
  expect(sentPrompt[1]).toContain(SECRET_TOKEN);
  // Plain-text delivery must NOT sweep unrelated composer image attachments or wipe the user's draft!
  expect(sentAttachments).toEqual(['a1', []]);
  await expect(input).toHaveValue('我还在写另一个草稿 [图片 1] ');
  await expect(panel.getByRole('img', { name: '图片 图片 1 · keep-me.png' })).toBeVisible();
  await expect(drawer.locator('[data-acp-diff-comments-bar]')).toHaveCount(0);

  // Add a second comment and test "填入草稿" appends cleanly into composer draft.
  await drawer.locator('[data-diff-comment-add]').first().click();
  await drawer.locator('[data-diff-comment-input]').fill('这里再加一个空值检查');
  await drawer.locator('[data-diff-comment-save]').click();
  await drawer.locator('[data-acp-diff-comments-insert]').click();
  await expect(input).toHaveValue(/我还在写另一个草稿[\s\S]*## Diff Review \(1 comment\)[\s\S]*这里再加一个空值检查/);

  // Endpoint session explicitly shows unavailable degradation in Worktree section.
  await page.locator('[role="tab"][data-session-id="e1"]').click();
  await page.locator('[data-tool="inspector"]').click();
  await panelOf(page, 'e1').locator('[data-acp-inspector-tab="changes"]').click();
  await expect(panelOf(page, 'e1').locator('[data-acp-worktree-unavailable="endpoint_unsupported"]')).toBeVisible();
});

test('R5: local Git pre-turn checkpoint preview warns on external modifications and revert appends host timeline notice', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/repo',
        timeline: [
          userMessage('u1', '第一轮重构 auth.ts', 'turn-1'),
          agentMessage('m1', '已完成 auth.ts 修改。', { turnId: 'turn-1' }),
          { kind: 'turn' as const, id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' as const },
        ],
      }),
    ],
    checkpoints: {
      a1: {
        available: true,
        reason: null,
        items: [
          { turnId: 'turn-1', promptPreview: '第一轮重构 auth.ts', createdAtMs: 1700000000000, changedFiles: 2, paths: ['src/auth.ts', 'src/new.ts'] },
        ],
      },
    },
    revertPreviews: {
      'turn-1': {
        turnId: 'turn-1',
        path: null,
        hasExternalConflicts: true,
        files: [
          { path: 'src/auth.ts', action: 'restore', externalModified: true },
          { path: 'src/new.ts', action: 'delete', externalModified: false },
        ],
      },
    },
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'a1');
  await page.locator('[data-tool="inspector"]').click();
  const inspector = panel.locator('[data-acp-inspector]');
  const revertBtn = inspector.locator('[data-acp-checkpoint-revert-turn="turn-1"]');
  await expect(revertBtn).toBeVisible();
  await revertBtn.click();

  const dialog = page.locator('[data-acp-checkpoint-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-acp-checkpoint-conflict]')).toBeVisible();
  await expect(dialog.locator('[data-acp-checkpoint-file-conflict]')).toHaveCount(1);
  await expect(dialog.locator('[data-acp-checkpoint-plan]')).toContainText('src/auth.ts');
  await expect(dialog.locator('[data-acp-checkpoint-plan]')).toContainText('src/new.ts');
  await expect(dialog.locator('[data-acp-checkpoint-confirm]')).toContainText('确认覆盖并回退');

  await dialog.locator('[data-acp-checkpoint-confirm]').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await testState(page)).reverts).toEqual([['a1', 'turn-1', null]]);
  await expect(panel.locator('[data-code="checkpoint_reverted"]')).toContainText('仅回退本地代码文件');
});

test('R6: protocol session/fork when declared vs editable-summary continuation when undeclared', async ({ page }) => {
  const forkAgent = {
    protocolVersion: 2,
    agentInfo: null,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: true },
    loadSession: false,
    authMethods: [],
    systemPrompt: { append: false, override: false },
    logout: false,
  };
  const noForkAgent = {
    ...forkAgent,
    sessionCapabilities: { list: true, resume: true, delete: false, close: false, fork: false },
  };
  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'c-fork',
        nativeSessionId: 'n1',
        directory: 'C:/work/app',
        agent: forkAgent,
        timeline: [
          userMessage('u1', '第一轮需求', 'turn-1'),
          agentMessage('m1', '第一轮回复', { turnId: 'turn-1' }),
        ],
      }),
      snapshot({
        id: 'c-nofork',
        nativeSessionId: 'n-plain',
        directory: 'C:/work/app',
        agent: noForkAgent,
        timeline: [
          userMessage('u2', `请帮我排查 ${SECRET_TOKEN} 鉴权失败`, 'turn-2'),
          agentMessage('m2', '已定位到签发逻辑问题。', { turnId: 'turn-2' }),
        ],
      }),
    ],
    nativeSessions: [[
      { nativeId: 'n1', title: '当前主分支', updatedAt: '2026-12-07T10:00:00Z', cwd: 'C:/work/app', current: true },
      { nativeId: 'n2', title: '历史会话', updatedAt: '2026-12-07T09:00:00Z', cwd: 'C:/work/app', current: false },
    ]],
  });
  await openWorkbench(page);

  // Case A: fork === true -> History dialog offers protocol fork button and opens independent forked conversation.
  await openPaneMenuItem(page, '历史会话…');
  const historyDialog = page.locator('[data-acp-history]');
  await expect(historyDialog.locator('[data-acp-history-fork]').first()).toBeVisible();
  await expect(historyDialog.locator('[data-acp-fork-unsupported]')).toHaveCount(0);
  await historyDialog.locator('[data-native-id="n2"] [data-acp-history-fork]').click();
  await expect.poll(async () => (await testState(page)).forks).toEqual([['c-fork', 'n2', null]]);
  await expect(panelOf(page, 'fork-3')).toBeVisible();

  // Case B: fork === false -> History dialog clearly explains fork is unsupported and offers editable summary continuation.
  await page.locator('[role="tab"][data-session-id="c-nofork"]').click();
  await openPaneMenuItem(page, '历史会话…');
  const noForkHistory = page.locator('[data-acp-history]');
  await expect(noForkHistory.locator('[data-acp-history-fork]')).toHaveCount(0);
  await expect(noForkHistory.locator('[data-acp-fork-unsupported]')).toBeVisible();
  await noForkHistory.locator('[data-acp-history-summary-new]').click();
  const editor = noForkHistory.locator('[data-acp-summary-editor]');
  await expect(editor).toBeVisible();
  const generatedSummary = await editor.inputValue();
  expect(generatedSummary).toContain(SECRET_TOKEN);
  const editedSummary = `${generatedSummary}\n补充：优先补全单元测试。`;
  await editor.fill(editedSummary);
  await noForkHistory.locator('[data-acp-summary-confirm]').click();
  await expect(noForkHistory).toHaveCount(0);

  // Launches a new conversation WITHOUT auto-sending the summary, pre-filling its composer draft instead.
  await expect.poll(async () => (await testState(page)).launches.length).toBe(1);
  expect((await testState(page)).launches[0]).toMatchObject({ interaction: 'acp', initialPrompt: null });
  const newPanel = panelOf(page, 'a1');
  await expect(newPanel).toBeVisible();
  await expect(inputOf(newPanel)).toHaveValue(editedSummary);

  // Pane menu on fork === false offers "带摘要新建会话" opening WorkbenchLauncher with summary pre-filled.
  await page.locator('[role="tab"][data-session-id="c-nofork"]').click();
  await openPaneMenuItem(page, '带摘要新建会话');
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher.locator('[data-launcher-input]')).toHaveValue(new RegExp(SECRET_TOKEN.replace(/[{}]/g, '\\$&')));
});

test('R7: Mermaid strict rendering, LaTeX with currency guard, extended highlighting, and controlled vs blocked Markdown images', async ({ page }) => {
  const reply = [
    '价格区间是 $100 到 $200，不是公式。',
    '',
    '行内公式 $E = mc^2$ 与块级公式：',
    '',
    '$$',
    '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
    '$$',
    '',
    '```mermaid',
    'flowchart TD',
    '  A[Client] --> B[Host]',
    '```',
    '',
    '```dockerfile',
    'FROM node:22-alpine',
    'RUN npm ci',
    '```',
    '',
    '![受控媒体](cliora-media:img-1)',
    '![本地截图](./docs/shot.png)',
    '![外部追踪图](https://evil.example/pixel.png)',
    '![越界图片](../../etc/passwd.png)',
  ].join('\n');

  await installAcpMock(page, {
    interaction: 'acp',
    mediaData: { 'img-1': PNG },
    images: {
      'docs/shot.png': { name: 'shot.png', mimeType: 'image/png', dataBase64: PNG },
    },
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/repo',
        media: [
          { id: 'img-1', kind: 'image', source: 'inbound', mimeType: 'image/png', size: 68, available: true, reason: null, messageId: 'm1', toolCallId: null },
        ],
        timeline: [userMessage('u1', '展示图表、公式和截图'), agentMessage('m1', reply)],
      }),
      snapshot({
        id: 'a-ended',
        directory: 'C:/work/repo',
        state: 'closed',
        endReason: 'exited',
        timeline: [userMessage('u-end', '查看历史截图'), agentMessage('m-end', '![历史截图](./docs/shot.png)')],
      }),
      snapshot({
        id: 'e-ep',
        toolId: 'endpoint',
        directory: '',
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
        transport: { kind: 'websocket', target: 'endpoint', name: '团队网关', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'bearer', generation: 1, phase: 'ready', error: null },
        timeline: [userMessage('u-ep', '端点图'), agentMessage('m-ep', '![端点相对图](./docs/shot.png)')],
      }),
    ],
  });
  await openWorkbench(page);
  const message = panelOf(page, 'a1').locator('[data-item-id="m1"]');
  await expect(message).toBeVisible();

  // Currency text remains plain text; LaTeX inline & display render via KaTeX.
  await expect(message).toContainText('价格区间是 $100 到 $200，不是公式。');
  await expect(message.locator('[data-markdown-math="inline"] .katex')).toHaveCount(1);
  await expect(message.locator('[data-markdown-math="display"] .katex')).toHaveCount(1);

  // Mermaid renders sanitized SVG and supports toggling to source view without scripts.
  const mermaid = message.locator('[data-acp-mermaid]');
  await expect(mermaid).toBeVisible();
  await expect(mermaid.locator('[data-mermaid-diagram] svg')).toBeVisible();
  await expect(mermaid.locator('script')).toHaveCount(0);
  await mermaid.locator('[data-mermaid-view="source"]').click();
  await expect(mermaid).toHaveAttribute('data-mermaid-mode', 'source');
  await expect(mermaid).toContainText('flowchart TD');

  // Extended syntax highlighting (dockerfile) produces static highlight tokens.
  const dockerBlock = message.locator('[data-acp-code][data-language="dockerfile"]');
  await expect(dockerBlock).toBeVisible();
  await expect(dockerBlock.locator('.tok-keyword').first()).toBeVisible();

  // Controlled session media & safe local relative image render via acp_read_workspace_image
  // (NOT acp_read_image), even when promptCapabilities.image is false; external & traversal stay blocked.
  const controlledImgs = message.locator('[data-markdown-image="controlled"] img');
  await expect(controlledImgs).toHaveCount(2);
  await expect(message.locator('img[src*="evil.example"]')).toHaveCount(0);
  await expect(message.locator('img[src*="passwd"]')).toHaveCount(0);
  await expect(message).toContainText('外部追踪图');
  await expect(message).toContainText('越界图片');
  await expect.poll(async () => (await testState(page)).workspaceImageReads).toEqual([['a1', 'docs/shot.png']]);
  expect((await testState(page)).imageReads).toEqual([]);

  // Ended local text-only session still previews relative workspace image via acp_read_workspace_image.
  await page.locator('[role="tab"][data-session-id="a-ended"]').click();
  const endedMsg = panelOf(page, 'a-ended').locator('[data-item-id="m-end"]');
  await expect(endedMsg.locator('[data-markdown-image="controlled"] img')).toHaveCount(1);
  await expect.poll(async () => (await testState(page)).workspaceImageReads).toEqual([
    ['a1', 'docs/shot.png'],
    ['a-ended', 'docs/shot.png'],
  ]);

  // Endpoint session stays strictly blocked without issuing local workspace image IPC calls.
  await page.locator('[role="tab"][data-session-id="e-ep"]').click();
  const epMsg = panelOf(page, 'e-ep').locator('[data-item-id="m-ep"]');
  await expect(epMsg).toBeVisible();
  await expect(epMsg.locator('[data-markdown-image="controlled"] img')).toHaveCount(0);
  await expect(epMsg.locator('p img')).toHaveCount(0);
  await expect(epMsg).toContainText('端点相对图');

  expect((await testState(page)).workspaceImageReads).toEqual([
    ['a1', 'docs/shot.png'],
    ['a-ended', 'docs/shot.png'],
  ]);
  expect((await testState(page)).imageReads).toEqual([]);
});

test('R7: SSH session keeps relative Markdown images blocked without calling local workspace image IPC', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    remoteHost: true,
    images: {
      'docs/shot.png': { name: 'shot.png', mimeType: 'image/png', dataBase64: PNG },
    },
    conversations: [
      snapshot({
        id: 's-ssh',
        projectId: 'remote:folder',
        directory: '/srv/repo',
        services: { kind: 'remote', fs: true, terminal: true, files: true, reason: null },
        transport: { kind: 'sshStdio', target: 'remote', name: null, host: 'ssh-fixture', scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
        timeline: [userMessage('u-ssh', '远端图'), agentMessage('m-ssh', '![SSH 相对图](./docs/shot.png)')],
      }),
    ],
  });
  await openWorkbench(page);
  const sshMsg = panelOf(page, 's-ssh').locator('[data-item-id="m-ssh"]');
  await expect(sshMsg).toBeVisible();
  await expect(sshMsg.locator('[data-markdown-image="controlled"] img')).toHaveCount(0);
  await expect(sshMsg.locator('p img')).toHaveCount(0);
  await expect(sshMsg).toContainText('SSH 相对图');
  expect((await testState(page)).workspaceImageReads).toEqual([]);
  expect((await testState(page)).imageReads).toEqual([]);
});

test('R7: 28 simultaneously mounted local relative Markdown images cap at 24 without eviction/re-fetch thrashing', async ({ page }) => {
  const count = 28;
  const images: Record<string, { name: string; mimeType: string; dataBase64: string }> = {};
  const lines: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    images[`docs/img${i}.png`] = { name: `img${i}.png`, mimeType: 'image/png', dataBase64: PNG };
    lines.push(`![img${i}](./docs/img${i}.png)`);
  }
  await installAcpMock(page, {
    interaction: 'acp',
    images,
    conversations: [
      snapshot({
        id: 'a-many',
        directory: 'C:/work/repo',
        timeline: [userMessage('u-many', '展示 28 张本地截图'), agentMessage('m-many', lines.join('\n'))],
      }),
    ],
  });
  await openWorkbench(page);
  const msg = panelOf(page, 'a-many').locator('[data-item-id="m-many"]');
  await expect(msg).toBeVisible();

  // Exactly 24 images fill the bounded per-session cache and render stably.
  await expect(msg.locator('[data-markdown-image="controlled"] img')).toHaveCount(24);
  const readsAfterSettle = (await testState(page)).workspaceImageReads.length;
  expect(readsAfterSettle).toBeGreaterThanOrEqual(24);
  expect(readsAfterSettle).toBeLessThanOrEqual(count);

  // Deliberate 400ms quiet window: verifies no ongoing eviction/re-fetch IPC thrashing loop occurs.
  await page.waitForTimeout(400);
  const readsAfterQuiet = (await testState(page)).workspaceImageReads.length;
  expect(readsAfterQuiet).toBe(readsAfterSettle);
  expect(readsAfterQuiet).toBeLessThanOrEqual(count);
  await expect(msg.locator('[data-markdown-image="controlled"] img')).toHaveCount(24);
  expect((await testState(page)).imageReads).toEqual([]);
});

test('R8: multi-category @ mentions (Git/Terminal/Prompt + Endpoint isolation) and prompt_suggestions_update chips', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'acp',
    files: ['src/main.ts', 'README.md'],
    worktreeChanges: {
      a1: {
        available: true,
        reason: null,
        branch: 'main',
        truncated: false,
        files: [{ path: 'src/main.ts', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 3, deletions: 1 }],
      },
    },
    worktreeDiffs: {
      'src/main.ts': {
        path: 'src/main.ts',
        oldPath: null,
        change: 'modify',
        oldText: 'const x = 1;\n',
        newText: 'const x = 2;\n',
        isBinary: false,
        truncated: false,
      },
    },
    promptFixtures: [
      { id: 'p-review', title: '安全审查模板', body: `检查密钥占位符 ${SECRET_TOKEN} 是否泄露`, tags: ['security'], favorite: true },
    ],
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/repo',
        terminals: [
          {
            terminalId: 'term-1',
            command: 'npm test',
            cwd: 'C:/work/repo',
            output: '\u001b[32mPASS\u001b[0m all 12 specs\n',
            truncated: false,
            exitStatus: { exitCode: 0, signal: null },
            released: false,
          },
        ],
        suggestions: [
          { label: '补充边界单测', prompt: '请为刚才的改动补充边界单元测试' },
          { label: '检查性能', prompt: '分析当前实现的渲染性能' },
        ],
        timeline: [agentMessage('m1', '已完成实现。')],
      }),
      snapshot({
        id: 'e1',
        toolId: 'endpoint',
        directory: '',
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
        transport: { kind: 'http', target: 'endpoint', name: '远程网关', host: 'agent.example.com', scheme: 'wss', secure: true, auth: 'none', generation: 1, phase: 'ready', error: null },
        terminals: [
          {
            terminalId: 'ep-term-1',
            command: 'cargo test',
            cwd: '',
            output: 'test result: ok.\n',
            truncated: false,
            exitStatus: { exitCode: 0, signal: null },
            released: false,
          },
        ],
        timeline: [agentMessage('em1', '端点就绪。')],
      }),
    ],
  });
  await openWorkbench(page);
  const panel = panelOf(page, 'a1');
  const input = inputOf(panel);

  // Follow-up suggestions bar renders when idle; clicking a chip populates draft.
  const suggestions = panel.locator('[data-acp-suggestions]');
  await expect(suggestions).toBeVisible();
  await suggestions.locator('[data-acp-suggestion-chip]').first().click();
  await expect(input).toHaveValue('请为刚才的改动补充边界单元测试');
  await suggestions.locator('[data-acp-suggestions-dismiss]').click();
  await expect(suggestions).toHaveCount(0);

  // Clear draft and open multi-category @ menu: attach Terminal + Git Diff context chips & insert Prompt template.
  await input.fill('@');
  const menu = panel.locator('[data-acp-menu="files"]');
  await expect(menu).toBeVisible();
  await expect(menu.locator('[data-acp-mention-categories]')).toBeVisible();

  // Select Terminal output.
  await menu.getByRole('tab', { name: '终端', exact: true }).click();
  await menu.getByRole('option').first().click();
  await expect(panel.locator('[data-attachment="context"][data-context-kind="terminal"]')).toBeVisible();

  // Select Git Diff for src/main.ts.
  await input.fill('@');
  await menu.getByRole('tab', { name: 'Git', exact: true }).click();
  await menu.getByRole('option', { name: /src\/main\.ts/ }).click();
  await expect(panel.locator('[data-attachment="context"][data-context-kind="git_diff"]')).toBeVisible();

  // Select Prompt template (preserves {{cliora-secret:...}} verbatim).
  await input.fill('@');
  await menu.getByRole('tab', { name: 'Prompt', exact: true }).click();
  await menu.getByRole('option', { name: /安全审查模板/ }).click();
  await expect(input).toHaveValue(`检查密钥占位符 ${SECRET_TOKEN} 是否泄露`);

  // Send prompt: serialized text includes ANSI-stripped terminal output, git diff, and secret placeholder verbatim.
  await input.press('Enter');
  await expect.poll(async () => (await testState(page)).prompts.length).toBe(1);
  const submitted = (await testState(page)).prompts[0][1] as string;
  expect(submitted).toContain('PASS all 12 specs');
  expect(submitted).not.toContain('\u001b[32m');
  expect(submitted).toContain('File: src/main.ts');
  expect(submitted).toContain(SECRET_TOKEN);

  // Endpoint session: @ opens context menu with Terminal & Prompt enabled, Files & Git disabled,
  // and never calls acp_list_files for e1.
  await page.locator('[role="tab"][data-session-id="e1"]').click();
  const epPanel = panelOf(page, 'e1');
  const epInput = inputOf(epPanel, 'endpoint');
  await epInput.fill('@');
  const epMenu = epPanel.locator('[data-acp-menu="context"]');
  await expect(epMenu).toBeVisible();
  await expect(epMenu.getByRole('tab', { name: '终端', exact: true })).toBeEnabled();
  await expect(epMenu.getByRole('tab', { name: 'Prompt', exact: true })).toBeEnabled();
  await expect(epMenu.getByRole('tab', { name: '文件', exact: true })).toBeDisabled();
  await expect(epMenu.getByRole('tab', { name: 'Git', exact: true })).toBeDisabled();
  await expect(epMenu.locator('[data-mention-kind="file"], [data-mention-kind="git_diff"]')).toHaveCount(0);
  await expect(epPanel.locator('[data-acp-files-unavailable]')).toBeVisible();
  await epMenu.getByRole('tab', { name: '终端', exact: true }).click();
  await epMenu.getByRole('option', { name: /cargo test/ }).click();
  await expect(epPanel.locator('[data-attachment="context"][data-context-kind="terminal"]')).toBeVisible();
  const fileQueriesForEndpoint = (await testState(page)).fileQueries.filter((q: [string, string, number]) => q[0] === 'e1');
  expect(fileQueriesForEndpoint).toEqual([]);
});

test('R9: sanitized Markdown export via toolbar & EndedBar handles save, silent cancel, copy, and secret placeholder retention', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { copied.push(value); } },
    });
  });
  await installAcpMock(page, {
    interaction: 'acp',
    exportDestination: null,
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work/repo',
        timeline: [
          userMessage('u1', `请检查配置 ${SECRET_TOKEN}`, 'turn-1'),
          { kind: 'message' as const, id: 'th1', role: 'thought' as const, text: '先查看配置文件结构。', truncated: false, turnId: 'turn-1', subagent: null },
          { kind: 'tool' as const, id: 'tool:t1', callId: 't1', title: 'read config.toml', toolKind: 'read' as const, status: 'completed' as const, content: [{ type: 'text' as const, text: 'ok' }], locations: [], rawInput: null, capabilities: [], turnId: 'turn-1', subagent: null, permission: null },
          agentMessage('m1', `已完成审查，占位符 ${SECRET_TOKEN} 未展开。`, { turnId: 'turn-1' }),
        ],
      }),
    ],
  });
  await openWorkbench(page);

  // Open Export dialog from the stage ⋯ menu.
  await openPaneMenuItem(page, '导出 Markdown');
  const dialog = page.locator('[data-acp-export-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-acp-export-preview]')).toContainText(SECRET_TOKEN);
  await expect(dialog.locator('[data-acp-export-preview]')).not.toContainText('先查看配置文件结构');

  // Toggle thinking & tools options -> preview updates dynamically.
  await dialog.locator('[data-acp-export-thinking]').check();
  await dialog.locator('[data-acp-export-tools]').check();
  await expect(dialog.locator('[data-acp-export-preview]')).toContainText('先查看配置文件结构');
  await expect(dialog.locator('[data-acp-export-preview]')).toContainText('read config.toml');

  // Cancel native save dialog (exportDestination = null) -> silent exit with no error and no file written.
  await dialog.locator('[data-acp-export-save]').click();
  await expect.poll(async () => (await testState(page)).saveDialogs.length).toBe(1);
  expect((await testState(page)).exports).toEqual([]);
  await expect(dialog.locator('[data-acp-export-error]')).toHaveCount(0);

  // Choose a destination path -> acp_export_markdown receives sanitized Markdown retaining secret placeholders.
  await page.evaluate(() => { (window as any).__acpTest.exportDestination = 'C:/exports/codex-chat.md'; });
  await dialog.locator('[data-acp-export-save]').click();
  await expect.poll(async () => (await testState(page)).exports.length).toBe(1);
  const [dest, content] = (await testState(page)).exports[0];
  expect(dest).toBe('C:/exports/codex-chat.md');
  expect(content).toContain(SECRET_TOKEN);
  expect(content).toContain('先查看配置文件结构');
  expect(content).toContain('read config.toml');
  await expect(dialog.locator('[data-acp-export-saved]')).toContainText('C:/exports/codex-chat.md');

  // Copy to clipboard writes identical sanitized Markdown.
  await dialog.locator('[data-acp-export-copy]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).__copied[0])).toBe(content);
});

test('R2: New Session dialog keeps Endpoint protocol, permission mode, directories, system prompt, and MCP options reachable and forwards EndpointLaunchOptions', async ({ page }) => {
  await installAcpMock(page, {
    interaction: 'terminal',
    yoloAvailable: false,
    conversations: [snapshot({ id: 'a1' })],
    endpoints: [{
      id: 'endpoint-1',
      name: '团队网关',
      kind: 'http',
      url: 'https://agent.example.com/acp',
      host: 'agent.example.com',
      scheme: 'wss',
      secure: true,
      loopback: false,
      auth: 'bearer',
      credentialReference: 'connection-00000000-0000-4000-8000-000000000000',
      http2PriorKnowledge: false,
    }],
  });
  await openWorkbench(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const launcher = page.locator('[data-workbench-launcher]');
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = launcher.locator('[data-launcher-advanced-drawer]');

  // Select the saved Endpoint first (even when default interaction was terminal): ACP config tabs must stay available!
  await drawer.locator('#adv-tab-protocol').click();
  await drawer.locator('[data-endpoint-option="endpoint-1"]').click();
  await expect(drawer.locator('[data-endpoint-source-hint]')).toContainText('agent.example.com');
  // Local CLI access/worktree fields stay hidden for Endpoint launches.
  await expect(drawer.locator('[data-acp-launch]')).toHaveCount(0);

  const options = drawer.locator('[data-acp-session-options]');
  await expect(options).toBeVisible();
  await expect(options.locator('#adv-tab-launch')).toBeVisible();
  await expect(options.locator('#adv-tab-workspace')).toBeVisible();
  await expect(options.locator('#adv-tab-prompt')).toBeVisible();
  await expect(options.locator('#adv-tab-mcp')).toBeVisible();
  await expect(options.locator('#adv-tab-protocol')).toBeVisible();

  // Configure protocol preference -> auto (v2 Preview).
  await options.locator('[data-acp-protocol="auto"]').click();
  await expect(options.locator('[data-acp-protocol="auto"]')).toHaveAttribute('aria-checked', 'true');

  // Configure permission mode -> yolo even when background local CLI has yoloAvailable: false.
  await options.locator('#adv-tab-launch').click();
  await expect(options.locator('[data-launch-access]')).toHaveCount(0);
  await expect(options.locator('[data-place-field]')).toHaveCount(0);
  await options.locator('[data-mode="yolo"]').click();
  await expect(options.locator('[data-mode="yolo"]')).toHaveAttribute('aria-checked', 'true');

  // Switching back to the YOLO-less local CLI cleanly resets YOLO to normal; re-selecting Endpoint restores YOLO selection.
  await options.locator('#adv-tab-protocol').click();
  await drawer.locator('[data-endpoint-option="local"]').click();
  await drawer.locator('#adv-tab-launch').click();
  await expect(drawer.locator('[data-mode="normal"]')).toHaveAttribute('aria-checked', 'true');
  await expect(drawer.locator('[data-mode="yolo"]')).toBeDisabled();
  await drawer.locator('#adv-tab-protocol').click();
  await drawer.locator('[data-endpoint-option="endpoint-1"]').click();
  await options.locator('#adv-tab-launch').click();
  await options.locator('[data-mode="yolo"]').click();
  await expect(options.locator('[data-mode="yolo"]')).toHaveAttribute('aria-checked', 'true');

  // Configure additional directory.
  await options.locator('#adv-tab-workspace').click();
  await options.locator('#acp-additional-directory').fill('/srv/shared-docs');
  await options.getByRole('button', { name: '添加', exact: true }).click();
  await expect(options.getByRole('button', { name: '移除 /srv/shared-docs', exact: true })).toBeVisible();

  // Configure system prompt (override).
  await options.locator('#adv-tab-prompt').click();
  await options.locator('#acp-system-prompt').fill('优先关注端点安全边界');
  await options.locator('[data-acp-prompt-mode-option="override"]').click();

  // Configure MCP server (HTTP).
  await options.locator('#adv-tab-mcp').click();
  await options.getByRole('button', { name: '添加服务', exact: true }).click();
  const server = options.locator('[data-acp-server="0"]');
  await server.getByLabel('名称', { exact: true }).fill('docs-mcp');
  await server.getByRole('radio', { name: /http/i }).click();
  await server.getByLabel('https:// 地址', { exact: true }).fill('https://mcp.example.com/rpc');

  // Close the Advanced drawer to confirm the active endpoint banner and advanced count badge stay visible on the launcher.
  await drawer.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(launcher.locator('[data-endpoint-active]')).toContainText('团队网关');
  await expect(launcher.locator('[data-launcher-advanced] [data-advanced-count]')).toBeVisible();

  await launcher.locator('[data-launcher-input]').fill('检查网关全量参数');
  await launcher.locator('[data-launcher-submit]').click();
  await expect(launcher).toHaveCount(0);

  expect(await page.evaluate(() => (window as any).__acpTest.endpointStarts)).toEqual([
    [
      'endpoint-1',
      '检查网关全量参数',
      {
        protocol: 'auto',
        mode: 'yolo',
        sessionEnvironment: {
          additionalDirectories: ['/srv/shared-docs'],
          systemPrompt: { text: '优先关注端点安全边界', mode: 'override' },
          mcpServers: [{ name: 'docs-mcp', transport: 'http', url: 'https://mcp.example.com/rpc' }],
        },
      },
    ],
  ]);
});

test('R4: ended session diff comments insert into persisted EndedBar draft without silent drop, and read-only Peek cannot mutate live comments', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 860 });
  await page.addInitScript(() => {
    const copied: string[] = [];
    Object.assign(window, { __copied: copied });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { copied.push(value); } },
    });
  });

  const endedToolDiff = {
    kind: 'tool' as const,
    id: 'tool:ended-edit',
    callId: 'ended-edit',
    title: '编辑 src/ended.ts',
    toolKind: 'edit' as const,
    status: 'completed' as const,
    content: [{
      type: 'diff' as const,
      path: 'src/ended.ts',
      oldText: 'export const status = "old";\n',
      newText: 'export const status = "new";\n',
      truncated: false,
      change: 'modify' as const,
      oldPath: null,
      isBinary: false,
      partial: false,
    }],
    locations: [],
    rawInput: null,
    capabilities: [],
    turnId: 'turn-1',
    subagent: null,
    permission: null,
  };
  const liveToolDiff = {
    ...endedToolDiff,
    id: 'tool:live-edit',
    callId: 'live-edit',
    title: '编辑 src/live.ts',
    content: [{
      ...endedToolDiff.content[0],
      path: 'src/live.ts',
    }],
  };

  await installAcpMock(page, {
    interaction: 'acp',
    conversations: [
      snapshot({
        id: 'e-ended',
        toolId: 'endpoint',
        directory: '',
        state: 'closed',
        endReason: 'exited',
        nativeSessionId: 'ep-native-ended',
        services: { kind: 'endpoint', fs: false, terminal: false, files: false, reason: 'endpointTransportNoTargetAccess' },
        transport: {
          kind: 'websocket',
          target: 'endpoint',
          name: '团队网关',
          host: 'agent.example.com',
          scheme: 'wss',
          secure: true,
          auth: 'bearer',
          generation: 1,
          phase: 'closed',
          error: null,
        },
        timeline: [userMessage('u-end', '改一下 ended.ts'), endedToolDiff, agentMessage('m-end', '已修改。')],
      }),
      snapshot({
        id: 'a-live',
        directory: 'C:/work/repo',
        state: 'ready',
        timeline: [userMessage('u-live', '改一下 live.ts'), liveToolDiff, agentMessage('m-live', '等待审阅。')],
      }),
    ],
  });
  await openWorkbench(page);

  // 1. Ended session: add diff review comment -> Direct Send is disabled, Copy works, Insert Draft populates EndedBar & persists across reconnect.
  await page.locator('[role="tab"][data-session-id="e-ended"]').click();
  const endedPanel = panelOf(page, 'e-ended');
  await expect(endedPanel.locator('[data-acp-ended]')).toBeVisible();
  await page.locator('[data-tool="inspector"]').click();
  const endedInspector = endedPanel.locator('[data-acp-inspector]');
  await expect(endedInspector).toBeVisible();
  await endedInspector.locator('[data-acp-inspector-file="src/ended.ts"]').click();
  const endedDrawer = endedInspector.locator('[data-acp-diff-drawer]');
  await expect(endedDrawer).toBeVisible();

  await endedDrawer.locator('[data-diff-comment-add]').first().click();
  await endedDrawer.locator('[data-diff-comment-input]').fill('结束态保留批注意见');
  await endedDrawer.locator('[data-diff-comment-save]').click();
  await expect(endedDrawer.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();

  // Direct send must be disabled while session is ended.
  await expect(endedDrawer.locator('[data-acp-diff-comments-send]')).toBeDisabled();

  // Copy works while ended.
  await endedDrawer.locator('[data-acp-diff-comments-copy]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__copied.at(-1))).toContain('结束态保留批注意见');

  // Insert draft persists into the hidden composer & immediately appears on AcpEndedBar without dropping content.
  await endedDrawer.locator('[data-acp-diff-comments-insert]').click();
  await expect(endedDrawer.locator('[data-acp-diff-comments-bar]')).toHaveCount(0);
  await expect(endedPanel.locator('[data-acp-ended-draft]')).toContainText('## Diff Review (1 comment)');
  await expect(endedPanel.locator('[data-acp-ended-draft]')).toContainText('结束态保留批注意见');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cliora:acp-drafts') || '{}')['e-ended'] ?? '')).toContain('结束态保留批注意见');

  // Close the focused Diff overlay and reconnect the ended endpoint: restores the composer with the inserted review draft intact.
  await endedDrawer.locator('[data-acp-diff-drawer-close]').click();
  await expect(endedDrawer).toHaveCount(0);
  await endedPanel.locator('[data-acp-ended-reconnect]').click();
  await expect(endedPanel.locator('[data-acp-ended]')).toHaveCount(0);
  await expect(inputOf(endedPanel, 'endpoint')).toHaveValue(/## Diff Review \(1 comment\)[\s\S]*结束态保留批注意见/);

  // 2. Read-only Peek must not expose Insert/Send or mutate/clear the live session's comments.
  await page.locator('[role="tab"][data-session-id="a-live"]').click();
  const livePanel = panelOf(page, 'a-live');
  await page.locator('[data-tool="inspector"]').click();
  const liveInspector = livePanel.locator('[data-acp-inspector]');
  await expect(liveInspector).toBeVisible();
  await liveInspector.locator('[data-acp-inspector-file="src/live.ts"]').click();
  const liveDrawer = liveInspector.locator('[data-acp-diff-drawer]');
  await liveDrawer.locator('[data-diff-comment-add]').first().click();
  await liveDrawer.locator('[data-diff-comment-input]').fill('不要被 Peek 清空');
  await liveDrawer.locator('[data-diff-comment-save]').click();
  await expect(liveDrawer.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();

  // Switch away to e-ended and open read-only Peek on a-live.
  await page.locator('[role="tab"][data-session-id="e-ended"]').click();
  await page.locator('[role="tab"][data-session-id="a-live"]').click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '临时查看', exact: true }).click();
  const peeked = page.locator('[data-acp="true"][data-pane-session="a-live"][data-peeking="true"]');
  await expect(peeked).toBeVisible();
  await expect(peeked.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();
  await expect(peeked.locator('[data-acp-diff-comments-insert]')).toHaveCount(0);
  await expect(peeked.locator('[data-acp-diff-comments-send]')).toHaveCount(0);
  // Attempting to click clear inside read-only Peek must be a strict no-op.
  await peeked.locator('[data-acp-diff-comments-clear]').click();
  await expect(peeked.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();

  // Close Peek and return to a-live: its live comment is still completely intact.
  await page.keyboard.press('Escape');
  await page.locator('[role="tab"][data-session-id="a-live"]').click();
  await expect(liveDrawer.locator('[data-acp-diff-comments-count="1"]')).toBeVisible();
});
