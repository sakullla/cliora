/** Synthetic workbench fixtures for visual inspection; never platform acceptance evidence. */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { settleCapture, previousCaptureCleanup, sceneTheme } from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\\/g, '/').replace(/\/$/, '');
const previewUrl = process.env.CLIORA_PREVIEW_URL ?? 'http://127.0.0.1:14736';
const acceptanceNote = 'Playwright 与合成 IPC 截图仅用于浏览器界面检查，不是 WebView2、真实桌面主题/焦点/键盘或原生 CLI/文件写入验收；未执行的平台行为均为未验证。';
const acceptance = { kind: 'playwright-synthetic-ipc', nativePlatform: 'unverified', webview2: 'unverified', desktopThemeFocusKeyboard: 'unverified', nativeCliAndFileWrites: 'unverified', note: acceptanceNote };
const locale = process.env.CLIORA_CAPTURE_LOCALE ?? 'zh-CN';
const english = locale.toLowerCase().startsWith('en');
const copy = (zh, en) => english ? en : zh;
/** The visible, enabled buttons inside `scope`, by name; a boundary state without one fails the scene (R7). */
async function actionableButtons(scope, what) {
  const names = await scope.locator('button').evaluateAll((nodes) => nodes
    .filter((node) => !node.disabled && node.getAttribute('aria-disabled') !== 'true' && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden')
    .map((node) => (node.getAttribute('aria-label') || node.textContent || '').trim()));
  if (!names.length) throw new Error(what + ' offers no actionable button');
  return names;
}
const out = process.env.CLIORA_CAPTURE_OUT ?? root + '/docs/verification/ui-workbench' + (english ? '-en' : '');
fs.mkdirSync(out, { recursive: true });
const prunePrevious = previousCaptureCleanup(out, 'capture-workbench-manifest.json');

let previewReady = false;
for (let attempt = 0; attempt < 50; attempt += 1) {
  try { const response = await fetch(previewUrl, { signal: AbortSignal.timeout(1000) }); if (response.ok) { previewReady = true; break; } } catch { /* preview not up yet */ }
  await new Promise((resolve) => setTimeout(resolve, 200));
}
if (!previewReady) console.error('预览服务未就绪：' + previewUrl + '。请先构建并启动 Vite preview，再运行捕获。');

const transcript = [
  '\u001b[2m  Codex CLI \u001b[0m\u001b[2m·\u001b[0m v0.160.0 \u001b[2m·\u001b[0m model \u001b[1mgpt-6-astra\u001b[0m',
  '',
  '\u001b[36m╭──────────────────────────────────────────────────────────────╮\u001b[0m',
  '\u001b[36m│\u001b[0m  \u001b[1m工作目录\u001b[0m  C:\\Projects\\cliora                              \u001b[36m│\u001b[0m',
  '\u001b[36m│\u001b[0m  \u001b[1m沙盒\u001b[0m      workspace-write · 网络已关闭                    \u001b[36m│\u001b[0m',
  '\u001b[36m╰──────────────────────────────────────────────────────────────╯\u001b[0m',
  '',
  '\u001b[1m› 请梳理当前项目的模块结构，并运行单元测试确认没有回归。\u001b[0m',
  '',
  '\u001b[32m●\u001b[0m 读取 \u001b[1msrc/features/sessions/SessionWorkbench.tsx\u001b[0m',
  '\u001b[32m●\u001b[0m 读取 \u001b[1msrc/App.tsx\u001b[0m \u001b[2m·\u001b[0m \u001b[2m312 行\u001b[0m',
  '\u001b[32m●\u001b[0m 检索 \u001b[1mworkbench*\u001b[0m \u001b[2m·\u001b[0m 14 处匹配',
  '',
  '\u001b[2m正在修改\u001b[0m \u001b[1msrc/features/sessions/SessionWorkbench.module.css\u001b[0m',
  '\u001b[31m-\u001b[0m .rail { padding: 10px; }',
  '\u001b[32m+\u001b[0m .rail { padding: 12px 10px 10px; gap: 2px; }',
  '',
  '\u001b[32m●\u001b[0m 运行 \u001b[1mnpm run verify\u001b[0m',
  '  \u001b[2m✓ Node tests\u001b[0m      42 passed \u001b[2m(3.1s)\u001b[0m',
  '  \u001b[2m✓ Playwright\u001b[0m       61 passed \u001b[2m(28.4s)\u001b[0m',
  '  \u001b[2m✓ TypeScript\u001b[0m       no errors',
  '',
  '\u001b[32m✓\u001b[0m 构建与检查已完成，等待下一条输入\u001b[2m▌\u001b[0m',
].join('\r\n');

const finished = [
  '\u001b[2m  Grok CLI \u001b[0m\u001b[2m·\u001b[0m v1.0.46',
  '',
  '\u001b[1m› 这个目录下有哪些可用的脚本？\u001b[0m',
  '',
  '\u001b[32m●\u001b[0m 读取 \u001b[1mpackage.json\u001b[0m',
  '\u001b[32m●\u001b[0m 找到 6 个脚本：dev · build · verify · test:unit:all · capture · drive',
  '',
  '\u001b[2m会话已结束，输出仍可阅读。\u001b[0m',
].join('\r\n');

const claudeTranscript = [
  '\u001b[2m  Claude Code \u001b[0m\u001b[2m·\u001b[0m claude-sonnet-4-6',
  '',
  '\u001b[35m✻\u001b[0m 正在读取项目结构…',
  '',
  '\u001b[1m❯ 帮我把个人网站的文章页加上目录，并保持移动端可折叠。\u001b[0m',
  '',
  '\u001b[36m⏺\u001b[0m 我先看现有文章页的结构。',
  '  \u001b[2mRead\u001b[0m  src/pages/article.astro',
  '  \u001b[2mRead\u001b[0m  src/components/Prose.astro',
  '  \u001b[32mEdit\u001b[0m  src/components/Toc.astro  \u001b[2m+42 −0\u001b[0m',
  '',
  '\u001b[36m⏺\u001b[0m 目录已加入文章页：',
  '  · 桌面端固定在右侧，滚动时高亮当前小节',
  '  · 移动端折叠为顶部按钮，点击展开',
  '  · 使用 nav + aria-label 保留无障碍语义',
  '',
  '\u001b[1m❯ 跑一下构建\u001b[0m',
  '  \u001b[2mBash\u001b[0m  npm run build',
  '  \u001b[32m✓\u001b[0m built in 1.28s',
  '',
  '\u001b[2m按 Esc 打断，输入继续\u001b[0m',
].join('\r\n');

const openCodeTranscript = [
  '\u001b[2m  OpenCode \u001b[0m\u001b[2m·\u001b[0m v1.18.34 \u001b[2m·\u001b[0m deepseek-v4.1-flash',
  '',
  '\u001b[1m› 汇总 acme-svc-order-gateway 里的接口与鉴权方式\u001b[0m',
  '',
  '\u001b[32m●\u001b[0m 检索 \u001b[1mroutes/*.ts\u001b[0m \u001b[2m·\u001b[0m 12 个路由',
  '\u001b[32m●\u001b[0m 鉴权走 \u001b[1mBearer\u001b[0m + 项目级 scope',
  '\u001b[32m●\u001b[0m 写入 \u001b[1mdocs/api-overview.md\u001b[0m',
  '',
  '\u001b[2m等待下一条输入\u001b[0m',
].join('\r\n');

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const chromeAgents = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  macos: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
};

/** R21: the timeline items the five phase scenes publish, so the stage title, the line
 *  under the timeline and the main button can be checked against one another. */
const acpPhaseItems = {
  user: { kind: 'message', id: 'ph-u1', role: 'user', text: '对照共享令牌，把工具栏间距改成令牌相加，并跑一次检查。', truncated: false, turnId: 'turn-1', subagent: null },
  agent: { kind: 'message', id: 'ph-m1', role: 'agent', text: '我先读工具栏样式与令牌定义，再改间距。', truncated: false, turnId: 'turn-1', subagent: null },
  form: { kind: 'elicitation', id: 'ph-el1', message: '发布前请补充版本信息。', toolCallId: null, decision: 'pending', requestId: 'ph-answer', turnId: 'turn-1', subagent: null,
    requestedSchema: { type: 'object', required: ['version'], properties: { version: { type: 'string', title: '版本号' } } } },
  approval: { kind: 'tool', id: 'tool:ph-1', callId: 'ph-1', title: '运行 npm run verify', toolKind: 'execute', status: 'pending', content: [], locations: [], rawInput: '{"command":"npm run verify"}', turnId: 'turn-1', subagent: null,
    permission: { requestId: 'ph-approval', turnId: 'turn-1', options: [{ optionId: 'once', name: '允许一次', kind: 'allow_once' }] } },
  end: { kind: 'turn', id: 'ph-end', turnId: 'turn-1', reason: 'end_turn' },
};

/** Window metadata makes the app detect a desktop window; macOS gets painted stand-ins for its lights. */
async function installWindowChrome(page, chrome) {
  await page.addInitScript((platform) => {
    const internals = window.__TAURI_INTERNALS__;
    if (internals) internals.metadata = { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } };
    if (platform !== 'macos') return;
    // trafficLightPosition { x: 18, y: 25 }: three 12px buttons, 20px apart, centred near 25px.
    addEventListener('DOMContentLoaded', () => {
      const lights = document.createElement('div');
      lights.setAttribute('aria-hidden', 'true');
      lights.style.cssText = 'position:fixed;z-index:2147483646;top:19px;left:18px;display:flex;gap:8px;pointer-events:none';
      for (const color of ['#ff5f57', '#febc2e', '#28c840']) {
        const dot = document.createElement('span');
        dot.style.cssText = `width:12px;height:12px;border-radius:50%;background:${color};box-shadow:inset 0 0 0 .5px rgb(0 0 0 / 18%)`;
        lights.append(dot);
      }
      document.body.append(lights);
    });
  }, chrome);
}

// The worktree file the diff-error scene cannot read; the page fixture repeats this literal.
const acpDiffMissing = 'docs/计划 (草稿)/missing.md';
async function install(page, initialTheme, empty = false, remoteState = null, promptFailure = null, directoryMode = null, writeRecovery = false, acpMode = null) {
  await page.addInitScript(({ theme, transcripts, blank, language, remoteState, promptFailure, directoryMode, writeRecovery, acpMode }) => {
    try { localStorage.setItem('cliora:language', language); } catch { /* the first document may not expose storage yet */ }
    const names = { codex: 'Codex', claude_code: 'Claude Code', grok: 'Grok', pi: 'Pi', open_code: 'OpenCode' };
    const facet = { state: 'available', reason: '' };
    const clockNow = Date.now; let clockOffset = 0; Date.now = () => clockNow() + clockOffset;
    const promptFixture = { fail: promptFailure === 'failed', reads: 0, failures: 0 };
    const now = Date.now();
    const projects = [
      { id: 'cliora', name: '栖点 · 桌面工具', path: 'C:\\Projects\\cliora', available: true, preferredTool: 'codex', lastOpened: 1790758800, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
      { id: 'site', name: '个人网站', path: 'C:\\Projects\\personal-site', available: true, preferredTool: 'claude_code', lastOpened: 1790738800, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
    ];
    const remoteTargets = [{ id: 'remote-prod', name: '测试远程主机', host: '212.60.153.19', port: 22, user: 'root', authMethod: 'key', identityFile: 'C:/Users/demo/.ssh/id_ed25519', sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: now, updatedAt: now }];
    if (writeRecovery) localStorage.setItem('cliora:remote-writes:v1', JSON.stringify([{ id: '6754f794-3c8a-4cb3-aec1-5f5dcb197b36', targetId: 'remote-prod', targetRevision: now, identity: 'synthetic', outcome: 'recovering', items: [{ path: '$HOME/.codex/config.toml', before: 'a'.repeat(64), after: 'b'.repeat(64), state: 'applying', observed: null }] }]));
    if (directoryMode === 'password') remoteTargets[0].authMethod = 'password';
    const directoryFixture = { failure: false, creates: 0, release: () => {} };
    const directoryReceipts = [];
    const remoteProjects = [{ id: 'remote-project', targetId: 'remote-prod', name: '远程 CLI 项目', path: '/srv/project', preferredTool: 'pi', updatedAt: now }];
    const sessions = blank ? [] : [
      { id: 's1', toolId: 'codex', projectId: 'cliora', directory: 'C:\\Projects\\cliora', mode: 'normal', running: true, exitCode: null, startedAt: now - 14 * 60 * 1000 },
      { id: 's2', toolId: 'claude_code', projectId: 'site', directory: 'C:\\Projects\\personal-site', mode: 'yolo', running: true, exitCode: null, startedAt: now - 3 * 60 * 1000 },
      { id: 's3', toolId: 'grok', projectId: null, directory: 'C:\\Projects\\acme-svc-order-billing', mode: 'normal', running: false, exitCode: 0, startedAt: now - 46 * 60 * 1000 },
      { id: 's4', toolId: 'open_code', projectId: null, directory: 'C:\\Projects\\acme-svc-order-gateway', mode: 'normal', running: true, exitCode: null, startedAt: now - 52 * 1000 },
    ];
    if (remoteState) {
      localStorage.setItem('cliora:remote-target', 'remote-prod');
      sessions.splice(0, sessions.length, ...['a', 'b', 'c'].map((letter, index) => ({
        id: `r${index + 1}`, toolId: 'pi', projectId: 'remote:remote-project', directory: '/srv/project',
        mode: 'normal', running: index > 0 || remoteState === 'connected' || remoteState === 'connecting',
        exitCode: index > 0 || remoteState === 'connected' || remoteState === 'connecting' ? null : remoteState === 'disconnected' ? 255 : 46,
        connectionState: index === 0 ? remoteState : 'connected', reattachable: index === 0 && ['unknown', 'disconnected'].includes(remoteState),
        remoteSessionId: `cliora-same-directory-${letter}`, startedAt: now - (index + 1) * 60000,
        remoteEndResult: index === 0 && remoteState === 'unknown' ? { outcome: 'unknown', stage: 'timeout', exitCode: null } : null,
      })));
      localStorage.setItem('cliora:workbench-selected', 'r1');
    }
    const bridge = { handlers: [], listens: {} };
    // The restore scenes are set from the test body, so they survive the reload that re-runs
    // this init script: the fixture lives in storage, not in a global.
    let restoreFixture = null;
    try { restoreFixture = JSON.parse(localStorage.getItem('capture:restore') ?? 'null'); } catch { /* optional */ }
    // One ACP conversation fixture. It is a snapshot plus ordered increments, exactly the
    // shape the shared host publishes (an ordered timeline); nothing here spawns an agent.
    const acpMessage = (id, role, text) => ({ kind: 'message', id, role, text, truncated: false, turnId: 'turn-1', subagent: null });
    const acpTool = (callId, title, toolKind, status, extra = {}) => ({
      kind: 'tool', id: 'tool:' + callId, callId, title, toolKind, status, content: [], locations: [], rawInput: null,
      turnId: 'turn-1', subagent: null, permission: null, ...extra,
    });
    const acpStyles = 'C:\\Projects\\cliora\\src\\features\\sessions\\SessionWorkbench.module.css';
    // The worktree file the diff-error scene cannot read (kept in step with the scene's own constant).
    const acpDiffMissing = 'docs/计划 (草稿)/missing.md';
    // T5 input scenes: 'composer' declares commands, modes, options, images and history;
    // 'login' waits for a login; 'form' waits on an elicitation form.
    // T6 scenes: 'empty' has not been asked anything yet; 'long' is a many-turn
    // conversation with Markdown; 'tools' shows each tool shape (diff, embedded terminal,
    // locations, a failure); 'yolo' runs in YOLO with its automatic approvals recorded;
    // 'disconnected' is a conversation whose agent process went away mid-turn.
    // 'access' waits on Cliora's own approval card for a read outside the session
    // directory, while an earlier session grant for writes shows as a revocable badge.
    // Timeline reading scenes: 'startup' folds what the agent said before the first
    // prompt into one line and names the agent once in the round; 'process' is a turn
    // still at work (compact steps, older ones folded, the current action on its last
    // line); 'process-done' is the same turn ended, folded into its summary with a failed
    // step listed and the reply after it.
    // Queue and picture scenes: 'queue' is a turn at work that prompts are queued behind
    // (the scene steps type them and push the host's later snapshots); 'images' is a
    // ready conversation whose earlier message was replayed without its picture data.
    // Long conversations (R13): 'large' is a screenshot of one, 'large-perf' and
    // 'large-perf-2x' the measured scenes (600 and 1200 finished rounds, 4204 and 8404
    // entries; the 2x timeline holds about 1.9M characters as the host counts them, just
    // under its 2M MAX_TIMELINE_CHARS budget). Each round has a diff and a command whose
    // output sits in a terminal; the host keeps the last 32 finished terminals and names
    // older ones as omitted. 'large-perf-ref' is the same page with only the open turn:
    // the heap reference before a large conversation exists. Each measured scene has two
    // small conversations that keep streaming in the background; the large one starts
    // hidden behind the first of them.
    const acpLargeRounds = acpMode === 'large' || acpMode === 'large-perf' ? 600 : acpMode === 'large-perf-2x' ? 1200 : 0;
    const acpPerf = acpMode === 'large-perf' || acpMode === 'large-perf-2x' || acpMode === 'large-perf-ref';
    const acpLargeScene = acpLargeRounds > 0 || acpPerf;
    const acpState = acpMode === 'starting' ? 'starting' : acpMode === 'stopping' ? 'stopping' : acpMode === 'permission' || acpMode === 'batch-approval' || acpMode === 'form' || acpMode === 'access' ? 'waiting_permission' : acpMode === 'login' ? 'auth_required'
      : acpMode === 'disconnected' ? 'closed' : acpMode === 'tools' || acpMode === 'process' || acpMode === 'queue' || acpMode === 'waited' || acpLargeScene ? 'running' : 'ready';
    const acpNativeId = acpMode === 'login' ? null : 'native-acp-1';
    const acpAuthError = acpMode === 'login' ? 'agent 要求先登录：没有找到有效的凭据' : null;
    const acpEnd = (turnId, reason = 'end_turn') => ({ kind: 'turn', id: turnId + '-end', turnId, reason });
    const acpTurnMessage = (id, role, text, turnId) => ({ ...acpMessage(id, role, text), turnId });
    const acpLong = () => {
      const topics = [
        ['工具栏的按钮间距从哪里来？', '来自 `SessionWorkbench.module.css` 里两处固定像素值：\n\n- 工具栏内边距 `padding: 6px 10px`\n- 按钮之间的 `gap: 6px`\n\n两处都没有走共享令牌。'],
        ['换成令牌之后会怎样？', '改成 `--space-1` 与 `--space-2` 相加：\n\n```css\n.toolbar {\n  padding: var(--space-1) calc(var(--space-1) + var(--space-2));\n  gap: calc(var(--space-1) + var(--space-0_5));\n}\n```\n\n深浅主题共用同一组令牌，不需要分别调整。'],
        ['窄窗口会不会溢出？', '| 宽度 | 改前 | 改后 |\n| --- | --- | --- |\n| 1360 | 正常 | 正常 |\n| 900 | 正常 | 正常 |\n| 720 | 横向溢出 4px | 正常 |\n\n720px 下原来多出的 4px 来自 gap 叠加。'],
        ['样式检查要怎么跑？', '运行 `node --test tests/native/style-tokens.test.mjs`。它会扫描所有 `*.module.css`，报告没有使用令牌的像素值。参考 [样式令牌说明](https://example.com/tokens)。'],
        ['顺便看看图标按钮的圆角？', '图标按钮用的是 `--radius-sm`，和输入框一致，这次不用改。'],
        ['最后汇总一下改动。', '1. 工具栏内边距与 gap 改为令牌相加；\n2. 样式检查通过，没有新的像素值；\n3. 720px 下不再横向溢出。\n\n可以提交了。'],
      ];
      // The boundary round (R7): one very long user message, with an unbroken path that
      // cannot wrap at a space, answered by a long code block with a line far wider than
      // the pane. Neither may widen the conversation; the block scrolls inside itself.
      const longPath = 'src/features/sessions/' + 'deeply-nested-module-directory/'.repeat(8) + 'SessionWorkbenchToolbarSpacing.module.css';
      const longQuestion = '请把下面这段需求完整读一遍再动手。'.repeat(3) + '\n\n'
        + Array.from({ length: 14 }, (_, index) => (index + 1) + '. 第 ' + (index + 1) + ' 条：工具栏、会话标签和输入卡的间距都要改用共享令牌，深浅主题与 720px 窄窗口下都不能横向溢出，也不能把按钮挤到第二行。').join('\n')
        + '\n\n涉及的文件路径是 ' + longPath + '，改完以后再跑一次样式检查。';
      const longCode = '```css\n' + Array.from({ length: 60 }, (_, index) => '.toolbar-' + index + ' { padding: var(--space-1) calc(var(--space-1) + var(--space-2)); gap: calc(var(--space-1) + var(--space-0_5)); }').join('\n')
        + '\n/* ' + 'one-unbroken-line-that-is-far-wider-than-any-pane-'.repeat(12) + ' */\n```';
      const longRound = [acpTurnMessage('u-long', 'user', longQuestion, 'turn-long'), acpTurnMessage('a-long', 'agent', '整理好的样式如下：\n\n' + longCode + '\n\n每条规则都只引用令牌。', 'turn-long'), acpEnd('turn-long')];
      return [...topics.flatMap(([question, answer], index) => {
        const turn = 'turn-' + (index + 1);
        return [acpTurnMessage('u' + index, 'user', question, turn), acpTurnMessage('a' + index, 'agent', answer, turn), acpEnd(turn)];
      }), ...longRound];
    };
    const acpLargePath = (index) => 'src/features/module-' + index + '/Toolbar.module.css';
    const acpLargeDiff = (index) => ({
      type: 'diff', path: acpLargePath(index), truncated: false,
      oldText: '.toolbar {\n  display: flex;\n  align-items: center;\n  padding: 6px 10px;\n  gap: 6px;\n  border-bottom: 1px solid #d0d7de;\n}\n\n.button {\n  height: 28px;\n  padding: 0 8px;\n  border-radius: 4px;\n}\n',
      newText: '.toolbar {\n  display: flex;\n  align-items: center;\n  padding: var(--space-1) calc(var(--space-1) + var(--space-2));\n  gap: var(--space-1_5);\n  border-bottom: 1px solid var(--border-subtle);\n}\n\n.button {\n  height: var(--control-height-sm);\n  padding: 0 var(--space-2);\n  border-radius: var(--radius-sm);\n}\n\n/* module-' + index + ': spacing now comes from the shared tokens. */\n',
    });
    const acpLargeOutput = (index) => '> cliora@0.5.0 build:module\n> vite build --filter module-' + index + '\n\n'
      + Array.from({ length: 8 }, (_, line) => 'transforming (' + (line + 1) * 37 + ') src/features/module-' + index + '/part-' + line + '.tsx\n').join('')
      + '✓ module-' + index + ' built in 1.' + (index % 10) + 's\n';
    const acpLargeTerminal = (index) => ({
      terminalId: 'term-' + index, command: 'npm run build:module -- --filter module-' + index, cwd: 'C:\\Projects\\cliora',
      output: acpLargeOutput(index), truncated: false, exitStatus: { exitCode: 0, signal: null }, released: true, subagent: null, agentOwned: false,
    });
    const acpLarge = (count) => {
      const items = [];
      for (let index = 1; index <= count; index += 1) {
        const turn = 'turn-' + index;
        const reply = '### 模块 ' + index + '\n\n检查通过。这一轮把 `module-' + index + '` 的间距改成令牌相加，并删除了写死的像素值：\n\n'
          + '- 工具栏内边距改为 `var(--space-1)` 与 `var(--space-2)` 相加\n- 按钮之间的 gap 改为 `var(--space-1_5)`\n- 深浅主题共用同一组令牌\n\n'
          + (index % 4 === 0 ? '```ts\nexport const spacing' + index + ' = { inline: 4, block: 8, gap: 6 } as const;\nexport function pad(value: number) {\n  return value + 1;\n}\n```\n\n' : '')
          + '| 宽度 | 改前 | 改后 |\n| --- | --- | --- |\n| 1360 | 正常 | 正常 |\n| 720 | 溢出 4px | 正常 |\n\n下一步继续处理模块 ' + (index + 1) + '，' + '保持每一处都使用共享令牌。'.repeat(8);
        items.push(
          acpTurnMessage('u' + index, 'user', '第 ' + index + ' 轮：检查模块 ' + index + ' 的样式，改用令牌并跑一次检查。' + '确认深浅主题与窄窗口都不溢出。'.repeat(4), turn),
          acpTurnMessage('th' + index, 'thought', '先读模块 ' + index + ' 的样式定义，找出写死的像素值，再跑样式检查。'.repeat(3), turn),
          { ...acpTool('x' + index, 'node --test tests/native/style-tokens.test.mjs --module ' + index, 'execute', 'completed', { rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}', content: [{ type: 'text', text: ('ok module-' + index + ' uses tokens\n').repeat(5), truncated: false }] }), turnId: turn },
          { ...acpTool('e' + index, '编辑 ' + acpLargePath(index), 'edit', 'completed', { locations: [{ path: acpLargePath(index), line: 1 }], content: [acpLargeDiff(index)] }), turnId: turn },
          { ...acpTool('b' + index, 'npm run build:module -- --filter module-' + index, 'execute', 'completed', { rawInput: '{"command":"npm run build:module -- --filter module-' + index + '"}', content: [{ type: 'terminal', terminalId: 'term-' + index }] }), turnId: turn },
          acpTurnMessage('a' + index, 'agent', reply, turn),
          acpEnd(turn),
        );
      }
      // The open turn: a diff and a command still running in a live terminal, then the
      // reply that streams. The measurement opens both steps and streams into both.
      const open = 'turn-open';
      items.push(
        acpTurnMessage('u' + (count + 1), 'user', '继续下一个模块。', open),
        { ...acpTool('live-edit', '编辑 ' + acpLargePath(count + 1), 'edit', 'completed', { locations: [{ path: acpLargePath(count + 1), line: 1 }], content: [acpLargeDiff(count + 1)] }), turnId: open },
        { ...acpTool('live-run', 'npm run build:module -- --filter module-' + (count + 1), 'execute', 'in_progress', { rawInput: '{"command":"npm run build:module -- --filter module-' + (count + 1) + '"}', content: [{ type: 'terminal', terminalId: 'term-live' }] }), turnId: open },
        acpTurnMessage('live', 'agent', '正在处理：', open),
      );
      return items;
    };
    // The host retains the last 32 finished terminals and names up to 1024 older ones.
    const acpLargeTerminals = (count) => [
      ...Array.from({ length: Math.min(32, count) }, (_, offset) => acpLargeTerminal(count - Math.min(32, count) + 1 + offset)),
      { terminalId: 'term-live', command: 'npm run build:module -- --filter module-' + (count + 1), cwd: 'C:\\Projects\\cliora', output: '> cliora@0.5.0 build:module\n', truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: false },
    ];
    const acpLargeOmitted = (count) => Array.from({ length: Math.max(0, Math.min(1024, count - 32)) }, (_, offset) => 'term-' + (Math.max(1, count - 32 - 1023) + offset));
    const acpStartup = () => [
      { ...acpMessage('s1', 'agent', '## Context\n\n- AGENTS.md\n- docs/requirements\n\n## Extensions\n\n- pi-acp-bridge 0.0.35\n- git-worktrees'), turnId: '' },
      acpMessage('m1', 'user', 'hi'),
      acpMessage('m2', 'thought', '用户在打招呼，简单回应并询问要做什么。'),
      acpMessage('m3', 'agent', '你好！要处理哪一部分？\n\n### 可以帮你\n\n- 修改工具栏样式\n- 跑一次样式检查'),
      acpEnd('turn-1'),
    ];
    const acpProcess = (done) => [
      acpMessage('m1', 'user', '把 R13 补进需求，然后跑一遍检查和构建。'),
      acpMessage('p0', 'thought', '先看需求文档的结构，确认 R13 放在哪里。'),
      acpTool('x0', 'git status --short', 'execute', 'completed', { rawInput: '{"command":"git status --short"}' }),
      acpMessage('p1', 'thought', '需要确认 R13 的编号没有被占用。'),
      acpTool('r0', '读取 docs/requirements/2026-11-28-ACP对话界面体验优化.md', 'read', 'completed', { locations: [{ path: 'docs/requirements/2026-11-28-ACP对话界面体验优化.md', line: 186 }] }),
      acpTool('x1', 'rg -n "R13" docs/requirements', 'execute', 'completed'),
      acpMessage('p2', 'thought', '编号没有冲突，可以直接追加。'),
      acpTool('e0', '编辑 docs/requirements/2026-11-28-ACP对话界面体验优化.md', 'edit', 'completed', { content: [{ type: 'diff', path: 'docs/requirements/2026-11-28-ACP对话界面体验优化.md', oldText: '### R14', newText: '### R13 超大会话的性能与内存\n\n### R14', truncated: false }] }),
      acpMessage('p3', 'agent', 'Now I\'ll add R13 to the requirement and run the checks.'),
      acpMessage('p4', 'thought', '写完后跑检查。'),
      acpTool('x2', 'node --test tests/native/acp-ui-model.test.mjs', 'execute', done ? 'failed' : 'completed', { content: done ? [{ type: 'text', text: '✖ buildSegments counts steps (2ms)\nℹ fail 1', truncated: false }] : [] }),
      acpTool('x3', 'npm run lint', 'execute', 'completed'),
      acpMessage('p5', 'thought', '最后构建一次。'),
      acpTool('x4', 'npm run build', 'execute', done ? 'completed' : 'in_progress', { rawInput: '{"command":"npm run build"}' }),
      ...(done ? [acpMessage('m9', 'agent', 'R13 已补进需求。构建通过，但 `acp-ui-model` 有 1 个用例失败，原因见上方失败的步骤。'), acpEnd('turn-1')] : []),
    ];
    const acpTools = () => [
      acpMessage('m1', 'user', '把工具栏间距改成令牌，跑一次样式检查，再看看还有哪些地方写死了像素。'),
      acpTool('t1', '读取 SessionWorkbench.module.css', 'read', 'completed', { locations: [{ path: acpStyles, line: 86 }, { path: 'D:\\shared\\tokens.css', line: 12 }] }),
      acpTool('t2', '搜索固定像素值', 'search', 'completed', { content: [{ type: 'text', text: 'src/features/sessions/SessionWorkbench.module.css:86  gap: 6px;\nsrc/features/sessions/SessionWorkbench.module.css:91  padding: 6px 10px;', truncated: false }] }),
      acpTool('t3', '编辑 SessionWorkbench.module.css', 'edit', 'completed', { locations: [{ path: acpStyles, line: 86 }], content: [{ type: 'diff', path: acpStyles,
        oldText: '.toolbar {\n  display: flex;\n  padding: 6px 10px;\n  gap: 6px;\n}', newText: '.toolbar {\n  display: flex;\n  padding: var(--space-1) calc(var(--space-1) + var(--space-2));\n  gap: calc(var(--space-1) + var(--space-0_5));\n}', truncated: false }] }),
      { kind: 'access', id: 'access-w1', accessKind: 'write', path: acpStyles, detail: null, decision: 'inside', requestId: null, turnId: 'turn-1', subagent: null, userPath: null,
        diff: { path: 'src/features/sessions/SessionWorkbench.module.css', oldText: '  gap: 6px;\n', newText: '  gap: calc(var(--space-1) + var(--space-0_5));\n', truncated: false, previousOmitted: false } },
      acpTool('t4', '获取样式令牌说明', 'fetch', 'failed', { rawInput: '{"url":"https://example.com/tokens"}', content: [{ type: 'text', text: '请求超时：30 秒内没有响应', truncated: false }] }),
      acpTool('t5', '运行样式检查', 'execute', 'completed', { rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}', content: [{ type: 'terminal', terminalId: 'term-1' }] }),
      acpMessage('m2', 'agent', '样式检查通过。还剩 `AcpConversation.module.css` 里一处 `margin: 3px`，接着处理。'),
      acpTool('t6', '运行 npm run build', 'execute', 'in_progress', { rawInput: '{"command":"npm run build"}', content: [{ type: 'terminal', terminalId: 'term-2' }] }),
    ];
    const acpTerminals = acpMode === 'tools' ? [
      { terminalId: 'term-1', command: 'node --test tests/native/style-tokens.test.mjs', cwd: 'C:\\Projects\\cliora', output: '✔ tokens are used for spacing (12ms)\n✔ no raw pixel values (8ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0\n', truncated: false, exitStatus: { exitCode: 0, signal: null }, released: true, subagent: null, agentOwned: false },
      { terminalId: 'term-2', command: 'npm run build', cwd: 'C:\\Projects\\cliora', output: '> cliora@0.5.0 build\n> tsc -b && vite build\n\nvite v6 building for production...\ntransforming (812) src/features/sessions/AcpConversation.tsx\n', truncated: false, exitStatus: null, released: false, subagent: null, agentOwned: false },
    ] : [];
    const acpYolo = () => [
      acpMessage('m1', 'user', '在 D:\\shared 下生成一份令牌报告，然后跑一次测试。'),
      acpTool('y1', '写入 D:\\shared\\tokens-report.md', 'edit', 'completed', { locations: [{ path: 'D:\\shared\\tokens-report.md', line: null }] }),
      { kind: 'access', id: 'access-y1', accessKind: 'write', path: 'D:\\shared\\tokens-report.md', detail: null, decision: 'yolo', requestId: null, diff: { path: 'D:\\shared\\tokens-report.md', oldText: null, newText: '# 令牌报告\n\n- 间距：全部使用令牌\n', truncated: false, previousOmitted: false }, turnId: 'turn-1', subagent: null, userPath: null },
      acpTool('y2', '运行 npm test', 'execute', 'completed', { rawInput: '{"command":"npm test"}' }),
      { kind: 'notice', id: 'n-yolo', level: 'info', code: 'yolo_allowed', text: '已自动允许：运行 npm test（允许一次）', turnId: 'turn-1' },
      { kind: 'access', id: 'access-y2', accessKind: 'read', path: 'D:\\shared\\tokens.css', detail: null, decision: 'yolo', requestId: null, diff: null, turnId: 'turn-1', subagent: null, userPath: null },
      acpMessage('m2', 'agent', '报告已写到 `D:\\shared\\tokens-report.md`，测试全部通过。'),
      acpEnd('turn-1'),
    ];
    const acpDisconnected = () => [
      acpMessage('m1', 'user', '把终端工具栏的间距改成令牌相加，并跑一次样式检查。'),
      acpMessage('m3', 'agent', '我先读工具栏样式和令牌定义，确认间距现在来自哪里。'),
      acpTool('c1', 'read_file', 'read', 'completed', { locations: [{ path: acpStyles, line: 86 }] }),
      acpTool('c3', 'run_command', 'execute', 'failed', { rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}' }),
      { kind: 'notice', id: 'n-exit', level: 'error', code: '', text: 'agent 进程已退出（退出码 1），连接已断开', turnId: 'turn-1' },
      acpEnd('turn-1', 'disconnected'),
    ];
    // The turn is still running: the approval card waits for an answer, so no turn end yet.
    const acpAccess = () => [
      acpMessage('m1', 'user', '对照 D:\\shared 里的共享令牌，把工具栏间距改成令牌相加，并写一份改动说明到 D:\\shared。'),
      acpMessage('m3', 'agent', '先把改动说明写到共享目录，再读取共享令牌定义核对间距。'),
      { kind: 'access', id: 'access-w1', accessKind: 'write', path: 'D:\\shared\\toolbar-notes.md', detail: null, decision: 'allowed_session', requestId: null, turnId: 'turn-1', subagent: null, userPath: null,
        diff: { path: 'D:\\shared\\toolbar-notes.md', oldText: null, newText: '# 工具栏间距\n\n- 改为 --space-1 与 --space-2 相加\n', truncated: false, previousOmitted: false } },
      acpTool('c1', 'read_file', 'read', 'completed', { locations: [{ path: acpStyles, line: 86 }] }),
      acpTool('c5', '读取 D:\\shared\\tokens.css', 'read', 'in_progress', { locations: [{ path: 'D:\\shared\\tokens.css', line: null }] }),
      { kind: 'access', id: 'access-r1', accessKind: 'read', path: 'D:\\shared\\tokens.css', detail: null, decision: 'pending', requestId: 'access-r1-request', diff: null, turnId: 'turn-1', subagent: null, userPath: null },
    ];
    const acpImages = () => [
      { ...acpTurnMessage('i0', 'user', '照着这张截图调整工具栏的间距。', 'turn-0'), attachments: [{ type: 'image', name: 'image/png', delivery: null }, { type: 'file', name: 'src/features/sessions/SessionWorkbench.module.css', delivery: 'link' }] },
      acpTurnMessage('i1', 'agent', '截图里按钮之间的间距是 6px，和令牌不一致。我改成 `--space-1_5`。', 'turn-0'),
      acpEnd('turn-0'),
    ];
    // R19: twenty models over four suppliers — enough that an open list carries group
    // headings, a filter field, a scrolled body and one current value to mark. The same
    // shape tests/ui/acpMock.ts gives the browser tests, so both read one list.
    const acpModels = [
      { value: 'opus-4-5', name: 'Claude Opus 4.5', description: '上一代旗舰', group: 'Anthropic' },
      { value: 'opus-5-5', name: 'Claude Opus 5.5', description: '当前旗舰', group: 'Anthropic' },
      { value: 'sonnet-4-5', name: 'Claude Sonnet 4.5', description: '速度与质量平衡', group: 'Anthropic' },
      { value: 'haiku-4', name: 'Claude Haiku 4', description: '最便宜', group: 'Anthropic' },
      { value: 'gpt-5', name: 'GPT-5', description: '通用', group: 'OpenAI' },
      { value: 'gpt-5-mini', name: 'GPT-5 mini', description: '便宜', group: 'OpenAI' },
      { value: 'gpt-5-codex', name: 'GPT-5 Codex', description: '写代码', group: 'OpenAI' },
      { value: 'gpt-4-1', name: 'GPT-4.1', description: '上一代', group: 'OpenAI' },
      { value: 'o3', name: 'o3', description: '推理', group: 'OpenAI' },
      { value: 'o4-mini', name: 'o4-mini', description: '快速推理', group: 'OpenAI' },
      { value: 'gemini-2-5-pro', name: 'Gemini 2.5 Pro', description: '长上下文', group: 'Google' },
      { value: 'gemini-2-5-flash', name: 'Gemini 2.5 Flash', description: '低延迟', group: 'Google' },
      { value: 'gemini-2-0-pro', name: 'Gemini 2.0 Pro', description: '稳定', group: 'Google' },
      { value: 'gemini-1-5-pro', name: 'Gemini 1.5 Pro', description: '旧版', group: 'Google' },
      { value: 'glm-4-6', name: 'GLM 4.6', description: '本地可用', group: 'Others' },
      { value: 'qwen-3', name: 'Qwen 3', description: '开源', group: 'Others' },
      { value: 'kimi-k2', name: 'Kimi K2', description: '长文', group: 'Others' },
      { value: 'deepseek-v3', name: 'DeepSeek V3', description: '便宜推理', group: 'Others' },
      { value: 'mistral-large', name: 'Mistral Large', description: '欧洲', group: 'Others' },
      { value: 'llama-4', name: 'Llama 4', description: '自托管', group: 'Others' },
    ];
    const acpSettingsConfig = {
      modes: null,
      options: [
        { id: 'model', name: 'Model', description: '这一轮使用的模型', category: 'model', type: 'select', currentValue: 'opus-5-5', options: acpModels },
        { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: '低', description: null, group: null }, { value: 'medium', name: '中', description: null, group: null }, { value: 'high', name: '高', description: null, group: null }] },
        { id: 'web', name: '联网搜索', description: null, category: null, type: 'boolean', currentValue: true, options: [] },
      ],
      models: null,
    };
    const acpMultiHunkOld = [
      '.toolbar {',
      '  display: flex;',
      '  padding: 6px 10px;',
      '  gap: 6px;',
      '}',
      '.spacer-1 { min-width: 0; }',
      '.spacer-2 { min-width: 0; }',
      '.spacer-3 { min-width: 0; }',
      '.spacer-4 { min-width: 0; }',
      '.spacer-5 { min-width: 0; }',
      '.spacer-6 { min-width: 0; }',
      '.menuItem {',
      '  height: 28px;',
      '  padding: 0 8px;',
      '}',
      '.spacer-7 { min-width: 0; }',
      '.spacer-8 { min-width: 0; }',
      '.spacer-9 { min-width: 0; }',
      '.spacer-10 { min-width: 0; }',
      '.spacer-11 { min-width: 0; }',
      '.spacer-12 { min-width: 0; }',
      '.batchBar {',
      '  border-radius: 4px;',
      '}',
    ].join('\n') + '\n';
    const acpMultiHunkNew = acpMultiHunkOld
      .replace('padding: 6px 10px;\n  gap: 6px;', 'padding: var(--space-1) var(--space-2_5);\n  gap: var(--space-1_5);')
      .replace('height: 28px;\n  padding: 0 8px;', 'height: var(--control-height-sm);\n  padding: 0 var(--space-2);')
      .replace('border-radius: 4px;', 'border-radius: var(--radius-sm);');
    const acpMultiHunkDiff = () => [
      acpMessage('m1', 'user', '把工作台样式里的三处像素值改成共享令牌。'),
      acpTool('dh1', '编辑 SessionWorkbench.module.css', 'edit', 'completed', {
        locations: [{ path: acpStyles, line: 3 }],
        content: [{ type: 'diff', path: acpStyles, oldText: acpMultiHunkOld, newText: acpMultiHunkNew, truncated: false }],
      }),
      acpMessage('m2', 'agent', '已完成三处样式令牌替换，可在 Diff 抽屉按 Hunk 逐处审阅。'),
      acpEnd('turn-1'),
    ];
    const acpEditResend = () => [
      { ...acpTurnMessage('u1', 'user', '第一轮：初始化路由与状态存储。', 'turn-1'), protocolBound: true },
      acpTurnMessage('a1', 'agent', '已完成路由初始化，并建立状态订阅。', 'turn-1'),
      acpEnd('turn-1'),
      { ...acpTurnMessage('u2', 'user', '第二轮：为新入口加上灰度开关。', 'turn-2'), protocolBound: true },
      acpTurnMessage('a2', 'agent', '已加上默认关闭的灰度开关。', 'turn-2'),
      acpEnd('turn-2'),
    ];
    const acpAutoApproveTimeline = () => [
      acpMessage('m1', 'user', '运行单元测试并检查工作台配置。'),
      acpMessage('m2', 'agent', '已按已保存的始终允许规则执行 `cargo test --lib`，所有测试通过。'),
      {
        kind: 'notice', id: 'n-rule-1', level: 'info', code: 'rule_allowed',
        text: '已按规则允许：运行 cargo test --lib（允许一次）', turnId: 'turn-1',
        rule: { id: 'rule-1', toolKind: 'execute', commandPrefix: 'cargo test', label: '以 cargo test 开头的命令' },
      },
      acpEnd('turn-1'),
    ];
    const acpBatchApproval = () => {
      const options = [
        { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
        { optionId: 'reject-once', name: '拒绝', kind: 'reject_once' },
      ];
      return [
        acpMessage('m1', 'user', '并发运行样式令牌检查、单元测试和类型构建。'),
        acpMessage('m2', 'agent', '即将执行 3 条检查命令，等待你的审批。'),
        acpTool('b1', '运行 node --test tests/native/style-tokens.test.mjs', 'execute', 'pending', {
          rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}',
          permission: { requestId: 'b1', turnId: 'turn-1', options },
        }),
        acpTool('b2', '运行 npm run test:unit', 'execute', 'pending', {
          rawInput: '{"command":"npm run test:unit"}',
          permission: { requestId: 'b2', turnId: 'turn-1', options },
        }),
        acpTool('b3', '运行 npm run build', 'execute', 'pending', {
          rawInput: '{"command":"npm run build"}',
          permission: { requestId: 'b3', turnId: 'turn-1', options },
        }),
      ];
    };
    const acpTimeline = acpMode === 'empty' || acpMode === 'starting' ? [] : acpLargeScene ? acpLarge(acpLargeRounds) : acpMode === 'long' ? acpLong() : acpMode === 'startup' ? acpStartup()
      : acpMode === 'process' || acpMode === 'process-done' || acpMode === 'queue' ? acpProcess(acpMode === 'process-done') : acpMode === 'tools' ? acpTools() : acpMode === 'yolo' ? acpYolo() : acpMode === 'disconnected' ? acpDisconnected() : acpMode === 'access' ? acpAccess()
        : acpMode === 'images' ? acpImages() : acpMode === 'diff-hunk' || acpMode === 'hunk-hover' ? acpMultiHunkDiff() : acpMode === 'edit-resend' ? acpEditResend() : acpMode === 'auto-approve' ? acpAutoApproveTimeline() : acpMode === 'batch-approval' ? acpBatchApproval() : acpMode === 'waited' ? [acpMessage('m1', 'user', '把终端工具栏的间距改成令牌相加，并跑一次样式检查。'), acpMessage('m2', 'agent', '我先读工具栏样式和令牌定义，确认间距现在来自哪里。')]
          : acpMode === 'resume' ? [acpMessage('m1', 'user', '继续上次的改动。'), acpMessage('m2', 'agent', '上次停在这里：工具栏间距已经改成令牌相加。'), acpEnd('turn-1')] : null;
    // The ternary's other arms stay literal so the contract test can read the fixture's
    // top-level keys; a bare identifier would be parsed as a key of the snapshot.
    const acpConfig = () => acpMode === 'settings' || acpMode === 'auto-approve' ? acpSettingsConfig : { modes: null, options: [], models: null };
    const acpFixture = acpMode ? [{
      id: 'acp1', toolId: 'codex', projectId: 'cliora', directory: 'C:\\Projects\\cliora', mode: acpMode === 'yolo' || acpMode === 'auto-approve' ? 'yolo' : 'normal', interaction: 'acp',
      state: acpState,
      nativeSessionId: acpNativeId, hasSshOwner: false, resume: acpMode === 'resume' ? 'loaded' : 'none', authError: acpAuthError,
      timeline: acpTimeline ?? [
        acpMessage('m1', 'user', '把终端工具栏的间距改成令牌相加，并跑一次样式检查。'),
        acpMessage('m2', 'thought', '先确认工具栏当前的间距来源，再改令牌，避免再写死像素值。'),
        acpMessage('m3', 'agent', '我先读工具栏样式和令牌定义，确认间距现在来自哪里。'),
        acpTool('c1', 'read_file', 'read', 'completed', { locations: [{ path: acpStyles, line: 86 }] }),
        acpTool('c2', 'edit_file', 'edit', 'completed', { content: [{ type: 'diff', path: acpStyles, oldText: 'gap: 6px;', newText: 'gap: var(--space-1_5);', truncated: false }] }),
        acpTool('c3', 'run_command', 'execute', acpMode === 'stopping' ? 'in_progress' : 'completed', { rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}' }),
        // The reply follows the turn's last tool call, after its folded work process.
        acpMessage('m4', 'agent', '间距来自两处固定像素值：工具栏内边距和按钮之间的 gap。改成 --space-1 与 --space-2 相加后，深浅主题与 760px 窄窗口都不再溢出。'),
        ...(acpMode === 'permission' ? [acpTool('c4', '运行 npm run verify', 'execute', 'pending', {
          rawInput: '{"command":"npm run verify","cwd":"C:\\\\Projects\\\\cliora"}',
          permission: {
            requestId: 'r1', turnId: 'turn-1',
            options: [
              { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
              { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
              { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
            ],
          },
        })] : []),
        // A turn still waiting on a card or stopping has not ended.
        ...(acpMode === 'stopping' || acpMode === 'form' || acpMode === 'permission' ? [] : [{ kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'end_turn' }]),
        ...(acpMode === 'form' ? [{
          kind: 'elicitation', id: 'e1', message: '发布前请补充版本信息。', toolCallId: null, decision: 'pending', requestId: 'q1', turnId: 'turn-1', subagent: null,
          requestedSchema: { type: 'object', required: ['version', 'channel'], properties: {
            version: { type: 'string', title: '版本号', description: '例如 0.5.0', minLength: 5 },
            channel: { type: 'string', title: '发布渠道', oneOf: [{ const: 'stable', title: '稳定版' }, { const: 'beta', title: '测试版' }] },
            notes: { type: 'array', title: '附带内容', items: { enum: ['更新日志', '迁移说明'] } },
            notify: { type: 'boolean', title: '完成后通知', default: true },
          } },
        }] : []),
      ],
      pending: acpMode === 'permission' ? ['r1'] : acpMode === 'batch-approval' ? ['b1', 'b2', 'b3'] : acpMode === 'form' ? ['q1'] : acpMode === 'access' ? ['access-r1-request'] : [],
      grants: acpMode === 'access' ? ['write'] : [],
      terminals: acpLargeScene ? acpLargeTerminals(acpLargeRounds) : acpTerminals,
      omittedTerminalIds: acpLargeScene ? acpLargeOmitted(acpLargeRounds) : [],
      plans: [],
      plan: acpLargeScene || acpMode === 'empty' || acpMode === 'starting' || acpMode === 'long' || acpMode === 'yolo' || acpMode === 'startup' || acpMode === 'process' || acpMode === 'process-done' || acpMode === 'queue' || acpMode === 'images' ? [] : acpMode === 'tools' ? [
        { content: '读取工具栏样式与令牌', priority: 'high', status: 'completed' },
        { content: '把固定像素换成令牌相加', priority: 'high', status: 'completed' },
        { content: '运行样式检查', priority: 'medium', status: 'completed' },
        { content: '处理剩余的写死像素', priority: 'medium', status: 'in_progress' },
        { content: '重新构建并截图核对', priority: 'low', status: 'pending' },
      ] : acpMode === 'access' ? [
        { content: '写改动说明到共享目录', priority: 'medium', status: 'completed' },
        { content: '读取共享令牌定义', priority: 'high', status: 'in_progress' },
        { content: '把固定像素换成令牌相加', priority: 'high', status: 'pending' },
      ] : [
        { content: '读取工具栏样式与令牌', priority: 'high', status: 'completed' },
        { content: '把固定像素换成令牌相加', priority: 'high', status: 'completed' },
        { content: '运行样式检查', priority: 'medium', status: acpMode === 'stopping' ? 'in_progress' : 'completed' },
      ],
      commands: acpMode === 'composer' || acpMode === 'context-notice' ? [
        { name: 'review', description: '审查当前改动', hint: null },
        { name: 'init', description: '生成 AGENTS.md', hint: '目录' },
        { name: 'compact', description: '压缩上下文，保留要点', hint: null },
      ] : [],
      config: acpMode === 'composer' ? {
        modes: { currentModeId: 'code', availableModes: [{ id: 'ask', name: '提问', description: null }, { id: 'code', name: '写代码', description: '可以改文件' }] },
        options: [
          { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: '低', description: null, group: null }, { value: 'medium', name: '中', description: null, group: null }, { value: 'high', name: '高', description: null, group: null }] },
          { id: 'web', name: '联网搜索', description: null, category: null, type: 'boolean', currentValue: true, options: [] },
        ],
        models: { currentModelId: 'gpt-5-codex', availableModels: [{ modelId: 'gpt-5-codex', name: 'GPT-5 Codex', description: null }, { modelId: 'gpt-5-mini', name: 'GPT-5 mini', description: null }] },
      } : acpConfig(),
      info: acpMode === 'empty' ? { title: null, updatedAt: null, usage: null }
        : { title: '工具栏间距改用令牌', updatedAt: null, usage: acpMode === 'context-notice' ? { used: 170000, size: 200000, cost: { amount: 0.082, currency: 'USD' } } : acpMode === 'tools' || acpMode === 'long' ? { used: 48200, size: 200000, cost: acpMode === 'tools' ? { amount: 0.0412, currency: 'USD' } : null } : null },
      agent: {
        protocolVersion: 1, agentInfo: { name: 'codex-acp', title: 'Codex', version: '0.1.0' },
        promptCapabilities: { image: acpMode === 'composer' || acpMode === 'images', audio: false, embeddedContext: acpMode === 'composer' },
        sessionCapabilities: { list: acpMode === 'composer' || acpMode === 'history', resume: acpMode === 'composer' || acpMode === 'history', delete: acpMode === 'composer' || acpMode === 'history', close: false, fork: acpMode === 'edit-resend' }, loadSession: acpMode === 'phases',
        authMethods: acpMode === 'login' ? [
          { id: 'chatgpt', name: 'ChatGPT 账号', description: '在浏览器里完成登录', type: 'agent' },
          { id: 'api-key', name: 'API 密钥', description: '设置 OPENAI_API_KEY 后重试', type: 'env_var' },
        ] : [],
        systemPrompt: { append: false, override: false },
      },
      connection: {
        preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: null,
        limits: ['v1ClientServices'],
      },
      foreground: { state: 'unknown', stopReason: null, insertion: { state: 'sent', messageId: 'm1', idempotencyKey: null } },
      background: { known: false, items: [] },
      media: [],
      diagnostics: acpMode === 'stopping' ? ['agent 标准错误：正在结束本轮（已脱敏）'] : acpMode === 'disconnected' ? ['agent 标准错误：unexpected EOF on stdin（已脱敏）'] : [],
      lastTurnReason: acpLargeScene || acpMode === 'starting' || acpMode === 'stopping' || acpMode === 'empty' || acpMode === 'tools' || acpMode === 'permission' || acpMode === 'access' || acpMode === 'process' || acpMode === 'queue' || acpMode === 'waited' ? '' : acpMode === 'disconnected' ? 'disconnected' : 'end_turn',
      endReason: acpMode === 'disconnected' ? 'exited' : '',
      seq: 24,
      services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
      transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
      queue: { items: [], paused: false, error: '' },
      suggestions: [],
      autoApprove: acpMode === 'auto-approve',
      autoApproveToggle: acpMode === 'auto-approve',
      stoppingSince: null,
    }, ...(acpMode === 'split' ? [{
      id: 'acp2', toolId: 'claude_code', projectId: 'site', directory: 'C:\\Projects\\personal-site', mode: 'yolo', interaction: 'acp',
      state: 'ready', nativeSessionId: 'native-acp-2', resume: 'none', authError: null,
      timeline: acpYolo(), pending: [], grants: [], terminals: [], plans: [], plan: [], commands: [],
      config: { modes: null, options: [], models: null },
      info: { title: '分屏 YOLO 对比会话', updatedAt: null, usage: { used: 24100, size: 200000, cost: null } },
      agent: {
        protocolVersion: 1, agentInfo: { name: 'claude-acp', title: 'Claude Code', version: '0.2.0' },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false }, loadSession: false, authMethods: [],
        systemPrompt: { append: false, override: false },
      },
      connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
      foreground: { state: 'unknown', stopReason: null, insertion: { state: 'sent', messageId: null, idempotencyKey: null } },
      background: { known: false, items: [] },
      media: [],
      diagnostics: [], lastTurnReason: 'end_turn', endReason: '', seq: 12,
      services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
      transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
      queue: { items: [], paused: false, error: '' },
      suggestions: [],
      autoApprove: true,
      autoApproveToggle: false,
      stoppingSince: null,
    }] : []), ...(acpPerf ? ['acp2', 'acp3'].map((id, index) => ({
      id, toolId: index ? 'claude_code' : 'pi', projectId: 'site', directory: 'C:\\Projects\\personal-site', mode: 'normal', interaction: 'acp',
      state: 'running', nativeSessionId: 'native-' + id, resume: 'none', authError: null,
      timeline: [acpTurnMessage(id + '-u', 'user', '后台会话：持续输出。', 'turn-1'), acpTurnMessage('bg-live', 'agent', '后台输出：', 'turn-1')],
      pending: [], grants: [], terminals: [], omittedTerminalIds: [], plans: [], plan: [], commands: [],
      config: { modes: null, options: [], models: null },
      info: { title: '后台会话 ' + (index + 1), updatedAt: null, usage: null },
      agent: {
        protocolVersion: 1, agentInfo: { name: 'bridge-acp', title: 'Bridge', version: '0.2.0' },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: false }, loadSession: false, authMethods: [],
        systemPrompt: { append: false, override: false },
      },
      connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
      foreground: { state: 'running', stopReason: null, insertion: { state: 'sent', messageId: null, idempotencyKey: null } },
      background: { known: false, items: [] },
      media: [],
      diagnostics: [], lastTurnReason: '', endReason: '', seq: 2,
      services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
      transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
      queue: { items: [], paused: false, error: '' },
      suggestions: [],
      autoApprove: false,
      autoApproveToggle: false,
      stoppingSince: null,
    })) : [])] : null;
    if (acpMode) {
      localStorage.setItem('cliora:workbench-selected', acpPerf ? 'acp2' : 'acp1');
      localStorage.setItem('cliora:remote-target', 'local');
      if (acpMode === 'launch-settings') {
        const isEn = String(language ?? '').toLowerCase().startsWith('en');
        localStorage.setItem('cliora:acp-config-catalog', JSON.stringify([{
          toolId: 'codex',
          protocol: 'v1',
          updatedAt: now,
          selectors: [
            { selector: 'mode', configId: 'agent-mode', options: [{ value: 'plan', name: isEn ? 'Plan' : '规划' }, { value: 'build', name: isEn ? 'Build' : '构建' }] },
            { selector: 'model', configId: 'model', options: [{ value: 'opus-5-5', name: 'Claude Opus 5.5' }, { value: 'gpt-5-codex', name: 'GPT-5 Codex' }] },
            { selector: 'thought_level', configId: 'effort', options: [{ value: 'low', name: isEn ? 'Low' : '低' }, { value: 'medium', name: isEn ? 'Medium' : '中' }, { value: 'high', name: isEn ? 'High' : '高' }] },
          ],
        }]));
      }
    }
    // R20/R21 knobs for the capture scenes, under the same names and meanings the UI
    // mock gives the browser tests (tests/ui/acpMock.ts): a read can be held, failed or
    // answered later, and `__acpReleaseFiles`/`__acpReleaseHistory` publish the answer.
    const acpFiles = { fail: null, truncated: false, hold: false, release: null };
    const acpHistory = { hold: false, fail: null, release: null };
    const acpLog = { prompts: [], cancels: [], fileQueries: [], historyReads: 0 };
    const acpFilePaths = [
      'src/main.ts', 'src/lib/native.ts', 'src/lib/other.ts', 'src/features/sessions/AcpConversation.tsx',
      'src/features/sessions/SessionWorkbench.tsx', 'src/features/sessions/acp/AcpComposer.tsx',
      'src/features/sessions/acp/AcpSettings.tsx', 'docs/guide.md', 'docs/verification/test-suite-performance.md', 'README.md',
    ];
    // The host's queue (src-tauri/src/acp/queue.rs), as tests/ui/acpMock.ts models it: it
    // lives with the session, every change publishes a snapshot, and when a turn ends the
    // host itself sends the head (into __acpLog.prompts) and drops it from the queue.
    const acpQueues = {};
    const acpSchedules = {};
    let acpQueueSeq = 0;
    const acpFind = (id) => acpFixture?.find((item) => item.id === id) ?? null;
    const acpQueueOf = (id) => acpQueues[id] ??= { items: [], paused: false, error: '' };
    const acpQueueView = (queue) => ({
      items: queue.items.map(({ id, text, labels, immediate, editing }) => ({ id, text, attachments: labels, ...(immediate ? { immediate } : {}), ...(editing ? { editing } : {}) })),
      paused: queue.paused, error: queue.error,
    });
    const acpPublish = (conversation) => {
      conversation.seq += 1;
      bridge.handlers[bridge.listens['cliora:acp-event']]?.({ payload: { sessionId: conversation.id, seq: conversation.seq, kind: 'snapshot', snapshot: JSON.parse(JSON.stringify(conversation)) } });
    };
    const acpPublishQueue = (id, next) => {
      const conversation = acpFind(id);
      if (!conversation) return;
      acpQueues[id] = next.items.length ? next : { items: [], paused: false, error: '' };
      conversation.queue = acpQueueView(acpQueues[id]);
      acpPublish(conversation);
    };
    const acpTurnEnds = (id) => (acpFind(id)?.timeline ?? []).filter((item) => item.kind === 'turn');
    const acpPauseQueue = (queue) => ({ ...queue, paused: true, items: queue.items.map(({ immediate, ...rest }) => rest) });
    const acpStepQueue = (id) => {
      const conversation = acpFind(id);
      if (!conversation) return;
      const turns = acpTurnEnds(id);
      const schedule = acpSchedules[id] ??= { handled: turns.at(-1)?.id ?? null, inFlight: undefined, sending: false, stopped: false };
      const live = !['closed', 'failed'].includes(conversation.state);
      const busy = ['running', 'stopping', 'waiting_permission'].includes(conversation.state);
      const login = conversation.state === 'auth_required';
      const idle = conversation.state === 'ready';
      const after = (handled) => { const at = turns.findIndex((turn) => turn.id === handled); return handled === null ? turns : turns.slice(at + 1); };
      if (schedule.inFlight !== undefined && (busy || after(schedule.inFlight).length)) schedule.inFlight = undefined;
      let reason = null;
      const fresh = after(schedule.handled);
      if (fresh.length && (idle || login || !live)) { schedule.handled = fresh.at(-1).id; reason = fresh.at(-1).reason ?? 'unknown'; schedule.stopped = false; }
      else if (schedule.stopped && idle) { reason = 'cancelled'; schedule.stopped = false; }
      const queue = acpQueueOf(id);
      if (!queue.items.length || !live) return;
      if (login) { if (!queue.paused) acpPublishQueue(id, acpPauseQueue(queue)); return; }
      const head = queue.items[0];
      if (reason && reason !== 'end_turn' && !(reason === 'cancelled' && head.immediate)) {
        if (!queue.paused || head.immediate) acpPublishQueue(id, acpPauseQueue(queue));
        return;
      }
      if (schedule.inFlight !== undefined || schedule.sending || !idle || head.editing) return;
      if (queue.paused && !head.immediate) return;
      schedule.inFlight = turns.at(-1)?.id ?? null;
      acpPublishQueue(id, { ...queue, items: queue.items.slice(1) });
      acpLog.prompts.push([id, head.text]);
    };
    const acpApplyQueue = (id, op = {}) => {
      const queue = acpQueueOf(id);
      const items = [...queue.items];
      let next = { ...queue, items };
      let taken = null;
      const index = items.findIndex((item) => item.id === op.id);
      if (op.op === 'add') {
        const entry = { id: 'queued-' + (++acpQueueSeq), text: op.text, attachments: op.attachments ?? [], labels: op.labels ?? [], ...(op.immediate ? { immediate: true } : {}) };
        next.items = op.immediate ? [entry, ...items.map(({ immediate, ...rest }) => rest)] : [...items, entry];
      } else if (op.op === 'update' && index >= 0) {
        const { editing, ...rest } = items[index];
        items[index] = { ...rest, text: op.text };
      } else if (op.op === 'edit') {
        next.items = items.map(({ editing, ...rest }) => rest.id === op.id ? { ...rest, editing: true } : rest);
      } else if (op.op === 'move' && index >= 0) {
        const target = index + (op.delta > 0 ? 1 : -1);
        if (target >= 0 && target < items.length) { const [entry] = items.splice(index, 1); items.splice(target, 0, entry); }
      } else if (op.op === 'remove' && index >= 0) {
        [taken] = items.splice(index, 1);
        if (!items.length) next = { items: [], paused: false, error: '' };
      } else if (op.op === 'sendNow' && index >= 0) {
        const [entry] = items.splice(index, 1);
        const { editing, ...rest } = entry;
        next.items = [{ ...rest, immediate: true }, ...items.map(({ immediate, ...item }) => item)];
      } else if (op.op === 'pause') next = acpPauseQueue(queue);
      else if (op.op === 'resume') next = { ...queue, paused: false, error: '' };
      acpPublishQueue(id, next);
      acpStepQueue(id);
      return { queue: acpQueueView(acpQueueOf(id)), taken: taken ? { id: taken.id, text: taken.text, attachments: taken.attachments, labels: taken.labels } : null };
    };
    Object.assign(window, {
      isTauri: true,
      __releaseRestore: null,
      __promptFixture: promptFixture,
      __directoryFixture: directoryFixture,
      __failRemotePrompts: () => { promptFixture.fail = true; clockOffset += 31000; },
      /** R19–R21 scene knobs, named as in tests/ui/acpMock.ts. */
      __acpFiles: acpFiles,
      __acpHistory: acpHistory,
      __acpLog: acpLog,
      __acpReleaseFiles: () => { const done = acpFiles.release; acpFiles.release = null; acpFiles.hold = false; done?.(); },
      __acpReleaseHistory: (reason) => { const done = acpHistory.release; acpHistory.release = null; acpHistory.hold = false; done?.(reason); },
      /** Moves the fixture's clock, so a long wait can be shown without waiting it out. */
      __acpAdvanceClock: (ms) => { clockOffset += Number(ms) || 0; },
      /** Replaces fields of one conversation and publishes it (the tests' own hook name). */
      __acpSessionState: (sessionId, patch = {}) => {
        const conversation = acpFixture?.find((item) => item.id === sessionId) ?? null;
        if (!conversation) return;
        Object.assign(conversation, patch, { seq: conversation.seq + 1 });
        bridge.handlers[bridge.listens['cliora:acp-event']]?.({ payload: { sessionId: conversation.id, seq: conversation.seq, kind: 'snapshot', snapshot: JSON.parse(JSON.stringify(conversation)) } });
        setTimeout(() => acpStepQueue(conversation.id), 0);
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback) => { bridge.handlers.push(callback); return bridge.handlers.length - 1; },
        invoke: async (command, args = {}) => {
          if (command === 'get_bootstrap' || command === 'set_theme' || command === 'set_language') {
            return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: command === 'set_theme' ? args.theme : theme, tool_icons: {}, remote_ssh_enabled: true, language }, tools: [] };
          }
          if (command === 'list_cli_adapters') return {
            // The start-failure and launch-settings scenes declare an ACP entry so the launcher offers ACP mode.
            registered: Object.keys(names).map((id) => ({ id, name: names[id], interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: true, projectModelOverride: false, launchForm: 'terminal', nativeConfig: facet, launch: facet, resume: facet, resources: facet, history: facet,
              ...(acpMode === 'start-failed' || acpMode === 'launch-settings' ? { acp: { state: 'supported', evidence: 'interactive', reason: '' } } : {}) })),
            managedIds: Object.keys(names), preservedUnknown: [],
          };
          if (command === 'list_projects') return projects;
          if (command === 'list_remote_targets') return remoteTargets;
          if (command === 'list_remote_projects') return remoteProjects;
          if (command === 'probe_remote_cli') return { targetId: args.targetId, toolId: args.toolId, executable: args.toolId === 'pi' ? 'pi' : args.toolId, installed: true, version: '0.164.0', detail: null };
          // Receipts are the SQLite side of a remote mkdir; this fixture keeps the same contract in memory.
          if (command === 'list_remote_directory_receipts') return directoryReceipts.map((item) => ({ ...item }));
          if (command === 'save_remote_directory_receipt') {
            const receipt = args.receipt;
            const index = directoryReceipts.findIndex((item) => item.id === receipt.id);
            if (index >= 0) directoryReceipts.splice(index, 1, receipt); else directoryReceipts.push(receipt);
            return null;
          }
          if (command === 'list_remote_directories') {
            if (directoryMode === 'loading') await new Promise(() => {});
            if (directoryFixture.failure) throw { message: 'Permission denied: directory requires read and search access', action: '检查远端目标目录和文件权限。' };
            return { parent: args.parent, items: ['/srv/project', '/srv/services', '/srv/tools'], truncated: false };
          }
          if (command === 'create_remote_directory') {
            directoryFixture.creates++;
            if (directoryMode?.startsWith('receipt-')) {
              await new Promise(resolve => { directoryFixture.release = resolve; });
              throw { code: 'remote_unknown', message: '远端可能已执行；结果尚未确认。', action: '核查原路径后再操作。', remote: { outcome: 'unknown' } };
            }
            return null;
          }
          if (command === 'save_remote_project') { const saved = { ...args.project, id: args.project.id || 'remote-created', updatedAt: Date.now() }; remoteProjects.splice(0, remoteProjects.length, ...remoteProjects.filter((item) => item.id !== saved.id), saved); return saved; }
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal', interaction: acpMode ? 'acp' : 'terminal' };
          // ACP conversations come from the shared host, not from the PTY list.
          if (command === 'list_acp_sessions') return acpFixture ? acpFixture.map((item) => ({ ...item })) : [];
          if (command === 'acp_session') return acpFixture?.find((item) => item.id === args.sessionId) ?? null;
          if (command === 'acp_dependency_installed') return true;
          // A closed conversation is gone from the host, as natively: nothing here keeps its data.
          if (command === 'acp_close' && acpFixture) {
            const index = acpFixture.findIndex((item) => item.id === args.sessionId);
            if (index >= 0) acpFixture.splice(index, 1);
            return null;
          }
          // What the scenes sent or stopped, so a screenshot can be checked against the
          // commands it claims to have produced (the queue's remaining entries, R20).
          if (command === 'acp_queue') return acpApplyQueue(args.sessionId, args.op);
          if (command === 'acp_prompt') { acpLog.prompts.push([args.sessionId, String(args.text ?? '')]); return null; }
          if (command === 'acp_cancel') {
            acpLog.cancels.push(args.sessionId);
            const turns = acpTurnEnds(args.sessionId);
            (acpSchedules[args.sessionId] ??= { handled: turns.at(-1)?.id ?? null, inFlight: undefined, sending: false, stopped: false }).stopped = true;
            return null;
          }
          if (command === 'acp_force_stop') {
            acpLog.cancels.push(args.sessionId);
            return null;
          }
          if (command === 'acp_respond_permission' || command === 'acp_respond_access' || command === 'acp_revoke_grants' || command === 'acp_kill_terminal' || command === 'acp_set_mode' || command === 'acp_set_config' || command === 'acp_close'
            || command === 'acp_authenticate' || command === 'acp_respond_elicitation' || command === 'acp_delete_native_session'
            || command === 'acp_respond_url_elicitation' || command === 'acp_open_elicitation_url' || command === 'acp_logout'
            || command === 'acp_cancel_work_item' || command === 'acp_cancel_request') return null;
          if (command === 'acp_outgoing_requests') return [];
          // A dropped picture: a tiny PNG the tray previews; one named "reading" stays
          // in the host's hands so the tray's reading state can be captured.
          if (command === 'acp_read_image' && String(args.path).includes('reading')) return new Promise(() => {});
          if (command === 'acp_read_image') return { name: String(args.path).split(/[\\/]/).pop(), mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', size: 70 };
          if (command === 'acp_read_workspace_image') return { name: String(args.path).split(/[\\/]/).pop(), mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', size: 70 };
          if (command === 'acp_media') return { mimeType: 'image/png', size: 70, dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' };
          // The file list answers the whole directory; the input narrows it as it is typed.
          // A read can be held, failed or cut short, so the list's own states are visible.
          if (command === 'acp_list_files') {
            acpLog.fileQueries.push([args.sessionId, args.query ?? '']);
            const answer = { files: acpFilePaths, truncated: acpFiles.truncated, source: 'git' };
            if (acpFiles.fail) throw { message: acpFiles.fail };
            if (acpFiles.hold) return new Promise((resolve) => { acpFiles.release = () => resolve(answer); });
            return answer;
          }
          // A stored endpoint row: the settings screen shows host, transport and
          // the credential reference, never a credential value.
          if (command === 'acp_endpoints') return [{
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
          }];
          if (command === 'list_acp_launch_presets') return [];
          if (command === 'save_acp_launch_preset') return { ...(args.draft || {}), id: args.draft?.id || 'preset-1', updatedAt: Date.now() };
          if (command === 'delete_acp_launch_preset') return null;
          if (command === 'acp_save_endpoint' || command === 'acp_delete_endpoint') return null;
          if (command === 'acp_test_endpoint') return {
            ok: false,
            transport: null,
            agent: null,
            protocolVersion: null,
            services: null,
            error: '端点证书不受系统信任，连接已中止',
            certificate: 'untrusted',
          };
          if (command === 'acp_start_endpoint') {
            const base = acpFixture?.[0];
            return base ? { ...base, id: 'endpoint-session', toolId: 'endpoint', projectId: null, directory: '', state: 'ready' } : null;
          }
          if (command === 'acp_reconnect') return acpFixture?.find((item) => item.id === args.sessionId) ?? null;
          if (command === 'acp_resume_session') return acpFixture?.find((item) => item.id === args.sessionId) ?? null;
          if (command === 'acp_worktree_changes') return { available: true, reason: null, branch: 'main', truncated: false, files: acpMode === 'diff-error' ? [
            { path: acpDiffMissing, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 4, deletions: 1 },
            { path: 'src/features/sessions/SessionWorkbench.module.css', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 3, deletions: 3 },
          ] : [] };
          // ADR-8: one file the host cannot read, so the drawer shows its error card.
          if (command === 'acp_worktree_file_diff' && acpMode === 'diff-error' && args.path === acpDiffMissing) throw { message: '目标文件不存在于 HEAD 或工作区' };
          if (command === 'acp_worktree_file_diff') return { path: String(args.path ?? ''), oldPath: null, change: 'modify', oldText: '', newText: '', isBinary: false, truncated: false };
          if (command === 'acp_checkpoints') return acpMode === 'hunk-hover'
            ? { available: true, reason: null, items: [{ turnId: 'turn-1', promptPreview: '把工作台样式里的三处像素值改成共享令牌。', createdAtMs: now - 60000, changedFiles: 1, paths: [acpStyles] }] }
            : { available: true, reason: null, items: [] };
          if (command === 'acp_preview_revert') return { turnId: String(args.turnId ?? ''), path: args.path ?? null, files: [], hasExternalConflicts: false };
          if (command === 'acp_revert_checkpoint') return { turnId: String(args.turnId ?? ''), restored: [], deleted: [], undoId: null };
          if (command === 'acp_review_file_diff') return acpMode === 'hunk-hover'
            ? { available: true, reason: null, path: String(args.path ?? acpStyles), baseText: acpMultiHunkOld, currentText: acpMultiHunkNew, baseRef: 'cp-turn-1', currentHash: 'sha256:capture-hunk-hover' }
            : { available: false, reason: 'not_found', path: String(args.path ?? ''), baseText: null, currentText: null, baseRef: '', currentHash: '' };
          if (command === 'acp_revert_hunk') return { status: 'unavailable', reason: 'not_found', path: String(args.path ?? ''), undoId: null };
          if (command === 'acp_undo_revert') return { status: 'expired', reason: null, paths: [] };
          if (command === 'acp_fork_session') return acpFixture?.find((item) => item.id === args.sessionId) ?? null;
          if (command === 'acp_export_markdown') return null;
          // Draft attachments (ADR-6): the gallery keeps none.
          if (command === 'acp_draft_attachments_get') return [];
          if (command === 'acp_draft_attachments_set') return null;
          if (command === 'acp_draft_attachments_delete') return null;
          if (command === 'acp_set_auto_approve') return null;
          if (command === 'acp_add_permission_rule') return null;
          if (command === 'acp_permission_rules_list') return [];
          if (command === 'acp_permission_rule_delete') return null;
          // A history read that can be held, failed and answered later: the dialog's own
          // reading, cancelled and failed states (R21) come from this one answer.
          if (command === 'acp_native_sessions') {
            acpLog.historyReads++;
            const listable = acpMode === 'composer' || acpMode === 'history';
            const answer = () => ({ sessions: listable ? [
              { nativeId: 'native-acp-1', title: '工具栏间距改用令牌', updatedAt: '2026-11-27T08:00:00Z', cwd: 'C:\\Projects\\cliora', current: true },
              { nativeId: 'native-acp-0', title: '修复登录后的恢复提示', updatedAt: '2026-11-26T09:30:00Z', cwd: 'C:\\Projects\\cliora', current: false },
              { nativeId: 'native-acp-x', title: null, updatedAt: '2026-11-20T16:05:00Z', cwd: 'C:\\Projects\\cliora', current: false },
            ] : [], nextCursor: listable ? 'page-1' : null });
            if (acpHistory.fail) throw { message: acpHistory.fail };
            if (acpHistory.hold) return new Promise((resolve, reject) => {
              acpHistory.release = (reason) => { if (reason) reject({ message: reason }); else resolve(answer()); };
            });
            return answer();
          }
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'window_start_dragging') return null;
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          // Saved records for the per-record restore scenes; absent means "nothing to restore".
          if (command === 'list_workbench_restore_sessions') return restoreFixture?.saved ?? [];
          if (command === 'restore_workbench_sessions') {
            const restored = {};
            const failures = [];
            const emit = (payload) => bridge.handlers[bridge.listens['cliora:workbench-restore']]?.({ payload: { restoreId: 'capture-restore', detail: null, candidates: [], session: null, ...payload } });
            for (const step of restoreFixture?.script ?? []) {
              if (step.event) {
                if (step.event.stage === 'restored') {
                  sessions.push(step.event.session);
                  restored[step.event.savedSessionId] = step.event.session.id;
                } else if (step.event.stage === 'failed') {
                  const saved = (restoreFixture?.saved ?? []).find((item) => item.id === step.event.savedSessionId);
                  failures.push({ session: saved, detail: step.event.detail ?? '', candidates: step.event.candidates ?? [] });
                }
                emit(step.event);
              }
              if (step.hold) await new Promise((resolve) => { window.__releaseRestore = resolve; });
            }
            return { restored, failures };
          }
          if (command === 'replay_workbench_session') return transcripts[args.sessionId] ?? transcripts.s1;
          if (command === 'workbench_git_context') return args.sessionId === 's1' ? { branch: 'feature/workbench-polish', commit: null, worktree: 'cliora-polish', repository: 'cliora' } : { branch: 'main', commit: null, worktree: null, repository: 'cliora' };
          if (command === 'git_worktrees') {
            if (window.__captureWorktreeReadFails) throw { message: '无法读取工作树列表：git status 失败', action: '检查仓库后重试。' };
            if (window.__captureManyWorktrees) return Array.from({ length: window.__captureManyWorktrees }, (_, index) => index === 1
              ? { name: 'cliora-polish', branch: 'feature/workbench-polish', path: '/repo/cliora-polish', current: true }
              : { name: 'cliora-wt-' + String(index).padStart(3, '0'), branch: (index % 3 ? 'feat/task-' : 'fix/issue-') + index, path: '/repo/worktrees/cliora-wt-' + String(index).padStart(3, '0'), current: false });
            return [
              { name: 'cliora', branch: 'main', path: '/repo/cliora', current: false },
              { name: 'cliora-polish', branch: 'feature/workbench-polish', path: '/repo/cliora-polish', current: true },
              { name: 'cliora-long', branch: 'feature/workbench-polish-with-a-long-branch-name', path: '/repo/cliora-long', current: false },
            ];
          }
          if (command === 'worktree_base_preview' || command === 'worktree_base_update') {
            if (command === 'worktree_base_update' && window.__captureBaseUpdateFails) throw { message: '更新远程基点失败：网络不可用', action: '重试或使用缓存基点。' };
            const base = args.base ?? null;
            const reference = base && base.kind === 'reference' ? base.reference : 'origin/main';
            const taskLine = String(args.taskText ?? '').trim().split(/\r?\n/).map((line) => line.trim()).find(Boolean);
            return { kind: (base && base.kind) || 'default', reference, commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', shortCommit: 'a1b2c3d',
              remote: 'origin', branch: reference.split('/').slice(1).join('/'), degraded: null, candidates: [], available: true, reason: null,
              // Same rule as native: the first task line, else the repository name.
              proposedBranch: taskLine ? taskLine.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') : 'cliora' };
          }
          if (command === 'worktree_status') {
            if ((window.__captureStatusFails ?? []).includes(args.directory)) throw { message: '无法读取工作树状态：git 返回非零退出码' };
            const preset = (window.__captureStatus ?? {})[args.directory];
            if (preset) return preset;
            if (args.directory === '/repo/cliora') return { worktreePath: args.directory, managed: false, environment: null, branch: 'main', headOid: null, uncommittedFiles: 2, state: 'ready', reason: null };
            return { worktreePath: args.directory, managed: true, environment: 'unprepared', branch: 'feature/workbench-polish', headOid: null, uncommittedFiles: 0, state: 'ready', reason: null };
          }
          if (command === 'list_worktree_ledger') return window.__captureLedger ?? [];
          if (command === 'worktree_prepare') return window.__capturePrepare ?? null;
          if (command === 'save_worktree_prepare') { window.__capturePrepare = args.command; return { mainCheckout: args.directory, command: args.command }; }
          if (command === 'worktree_default_base') return window.__captureDefaultBase ?? null;
          if (command === 'save_worktree_default_base') { window.__captureDefaultBase = args.reference || null; return { mainCheckout: args.directory, reference: args.reference }; }
          if (command === 'cleanup_worktree') return { removed: false, needsConfirmation: false, detail: '' };
          if (command === 'launch_cli') {
            const request = args.request ?? {};
            // A conversation that cannot start (R7): the host's reason, as the browser test's failLaunch gives it.
            if (acpMode === 'start-failed' && request.interaction !== 'terminal') throw { message: '无法以 ACP 对话启动：缺少 ACP 桥接（安装 acp-bridge 后重试）' };
            const operationId = request.worktree && request.worktree.operationId;
            const stage = (name, extra = {}) => {
              if (!operationId) return;
              bridge.handlers[bridge.listens['cliora:worktree-launch']]?.({ payload: { operationId, stage: name, worktreePath: null, branch: null, sessionId: null, error: null, ...extra } });
            };
            const directory = (request.worktree && request.worktree.retryDirectory) || 'C:\\Projects\\cliora-polish';
            for (const step of window.__worktreeScript ?? []) {
              if (step.event) stage(step.event.stage, { worktreePath: step.event.worktreePath ?? null, branch: step.event.branch ?? null, error: step.event.error ?? null });
              if (step.hold) await new Promise((resolve) => { window.__releaseWorktree = resolve; });
            }
            if (window.__worktreeScriptFail) throw { message: window.__worktreeScriptFail, action: '修正环境准备命令后重试。' };
            const id = 'launched-worktree';
            sessions.unshift({ id, toolId: request.toolId ?? 'codex', projectId: request.projectId ?? 'cliora', directory, mode: request.mode ?? 'normal', running: true, exitCode: null, startedAt: now });
            stage('succeeded', { worktreePath: directory, sessionId: id });
            return { toolId: request.toolId ?? 'codex', projectId: request.projectId ?? 'cliora', mode: request.mode ?? 'normal', terminal: 'workbench', status: 'session_started', sessionId: id };
          }
          if (command === 'write_workbench_session' || command === 'resize_workbench_session' || command === 'close_workbench_session') return null;
          if (command === 'list_remote_library_items') {
            if (args.kind !== 'prompt') return [];
            promptFixture.reads++;
            if (promptFixture.fail) { promptFixture.failures++; throw { message: 'Synthetic prompt permission failure' }; }
            return [{ id: 'remote-prompt', kind: 'prompt', title: '远程代码审查', body: '检查远程项目的改动并保留未提交内容。', category: '开发', projectId: null, version: 1, updatedAt: 1 }];
          }
          if (command === 'list_library_items') return args.kind === 'prompt' ? [
            { id: 'p1', kind: 'prompt', title: '代码审查', body: '检查代码变更是否正确、安全、易于维护。', category: '开发', projectId: null, version: 1, updatedAt: 1 },
            { id: 'p2', kind: 'prompt', title: '整理发布说明', body: '根据变更清单写一份简洁的发布说明。', category: '写作', projectId: null, version: 1, updatedAt: 1 },
            { id: 'p3', kind: 'prompt', title: '排查问题', body: '从可以重复出现的现象开始，提出假设并用最小实验验证。', category: '开发', projectId: null, version: 1, updatedAt: 1 },
          ] : [];
          if (command === 'plugin:event|listen') { bridge.listens[args.event] = args.handler; return args.handler; }
          if (command === 'plugin:event|unlisten') return null;
          if (command === 'list_history_sessions' || command === 'list_history_prices' || command === 'list_mcp_definitions' || command === 'list_skill_packages' || command === 'list_rule_placements' || command === 'list_portable_items' || command === 'list_accounts') return [];
          return null;
        },
      },
      __output: (sessionId, text) => {
        const bytes = new TextEncoder().encode(text);
        const data = btoa(String.fromCharCode(...bytes));
        bridge.handlers[bridge.listens['cliora:session-output']]?.({ payload: { sessionId, dataBase64: data } });
      },
      /** The host publishes a later snapshot of the first conversation (the queue and
       *  picture scenes): `patch` replaces fields, `items` are appended to its timeline. */
      __acpPush: (patch = {}, items = []) => {
        const conversation = acpFixture?.[0];
        if (!conversation) return;
        Object.assign(conversation, patch, { timeline: [...conversation.timeline, ...items], seq: conversation.seq + 1 });
        bridge.handlers[bridge.listens['cliora:acp-event']]?.({ payload: { sessionId: conversation.id, seq: conversation.seq, kind: 'snapshot', snapshot: JSON.parse(JSON.stringify(conversation)) } });
        setTimeout(() => acpStepQueue(conversation.id), 0);
      },
      /** One host event for an ACP conversation (the measured long-conversation scenes). */
      __acpEvent: (payload) => bridge.handlers[bridge.listens['cliora:acp-event']]?.({ payload }),
      /** A native (desktop) drop of paths at a CSS-pixel point. */
      __drop: (paths, point) => {
        const scale = window.devicePixelRatio || 1;
        bridge.handlers[bridge.listens['tauri://drag-drop']]?.({ payload: { type: 'drop', paths, position: { x: point.x * scale, y: point.y * scale } } });
      },
      __bell: (sessionId = 's4') => {
        const data = btoa('\u0007');
        bridge.handlers[bridge.listens['cliora:session-output']]?.({ payload: { sessionId, dataBase64: data } });
      },
    });
  }, { theme: initialTheme, transcripts: {
    s1: b64((process.env.CLIORA_CAPTURE_CLEAN === '1' ? [] : Array.from({ length: 70 }, (_, index) => '  \u001b[2m历史输出 ' + String(index + 1).padStart(2, '0') + ' · session replay preserved\u001b[0m')).join('\r\n') + '\r\n\u001b]0;⠋ 重构终端工作区与多会话交互体验\u0007' + transcript),
    s2: b64('\u001b]0;实现文章目录与移动端折叠\u0007' + claudeTranscript),
    s3: b64(finished),
    s4: b64(openCodeTranscript),
    r1: b64('\u001b]0;远程项目 · 独立会话 A\u0007\u001b[36mPi · synthetic SSH terminal\u001b[0m\r\n\r\n  工作目录 /srv/project\r\n  远端身份 cliora-same-directory-a\r\n\r\n  同一目录的其他会话独立运行，输入属于当前选中会话。\r\n\r\n> '),
    r2: b64('\u001b]0;远程项目 · 独立会话 B\u0007Pi · synthetic SSH terminal\r\n\r\n  工作目录 /srv/project\r\n  远端身份 cliora-same-directory-b\r\n\r\n> '),
    r3: b64('\u001b]0;远程项目 · 独立会话 C\u0007Pi · synthetic SSH terminal\r\n\r\n  工作目录 /srv/project\r\n  远端身份 cliora-same-directory-c\r\n\r\n> '),
  }, blank: empty, language: english ? 'en' : 'zh', remoteState, promptFailure, directoryMode, writeRecovery, acpMode });
}

/** The page's cumulative main-thread times, as CDP counts them (seconds). The difference
 *  across one measurement is what the client spent handling its events: script, layout and
 *  style work, including whatever the harness's dispatch cost inside the same tasks. */
async function mainThread(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map((item) => [item.name, item.value]));
}

/** Characters a timeline holds against the host's budget, counted as
 *  src-tauri/src/acp/timeline.rs `weight()` does (Unicode scalar values). */
function hostTimelineChars(timeline) {
  const chars = (text) => (text == null ? 0 : [...String(text)].length);
  return timeline.reduce((sum, item) => {
    if (item.kind === 'message') return sum + chars(item.text) + (item.attachments ?? []).reduce((total, label) => total + chars(label.name), 0);
    if (item.kind === 'tool') {
      return sum + chars(item.title) + chars(item.rawInput) + item.locations.reduce((total, location) => total + chars(location.path), 0)
        + item.content.reduce((total, content) => total + (content.type === 'text' ? chars(content.text)
          : content.type === 'diff' ? chars(content.path) + chars(content.oldText) + chars(content.newText)
            : content.type === 'terminal' ? chars(content.terminalId) : 0), 0);
    }
    if (item.kind === 'notice') return sum + chars(item.text);
    return sum;
  }, 0);
}

/**
 * The tool input the measurement streams (R24): a large write parameter, sized like the
 * largest the host keeps (MAX_RAW_INPUT_CHARS = 4 000 characters in
 * src-tauri/src/acp/timeline.rs). It arrives in fragments, each update carrying the input
 * accumulated so far, the way a host that replaces a call's input sends it.
 */
function syntheticWriteInput(rounds) {
  const rows = Array.from({ length: 44 }, (_, index) => '  { id: ' + index + ', label: \'行 ' + index + '\', spacing: \'var(--space-1)\' }');
  return JSON.stringify({ path: 'src/features/module-' + (rounds + 1) + '/Widget.tsx', mode: 'overwrite', content: 'export const rows = [\n' + rows.join(',\n') + ',\n];\n' });
}
/** How many updates the streamed write input arrives in. */
const WRITE_FRAGMENTS = 40;
/** A substring only the streamed write input holds, for counting it in the page. */
const WRITE_MARKER = '"mode":"overwrite"';
/**
 * The backlog scenarios (R24). The paced stream never queues more than one round, so
 * neither build shows a long task there; these two deliver a whole burst with no frame
 * between the events, which is what a host that stops and then reports a backlog costs.
 *
 * `FLOOD_ROUNDS` output updates for one finished command whose terminal is not the one on
 * screen: the frame that receives the backlog appends all of it and draws none of it, so
 * what is measured is the fold alone. Neither build reports a long task here: appending to
 * a terminal's output is a cons string, not a copy, so the backlog costs what its batches
 * cost, not what its text weighs.
 */
const FLOOD_ROUNDS = 3000;
/** The command the flood belongs to: a finished turn's terminal, off screen. */
const FLOOD_TERMINAL = 'term-600';
/** What each flooded update starts with; the round number follows it in parentheses. */
const FLOOD_TOKEN = '积压 (';
/** The reply chunk delivered after the flood: seeing it means the flood was folded. */
const FLOOD_MARKER = '〔积压完成〕';
/**
 * `TEXT_BURST_ROUNDS` of a reply chunk, a terminal line and a background chunk each: the
 * frame that receives the backlog also draws a body that grew by all of it, so this one
 * measures how far a bounded fold can go when the drawing itself is what is large.
 */
const TEXT_BURST_ROUNDS = 2000;

/**
 * The long-conversation measurement (R13, extended for R24), on the synthetic host only.
 * The large conversation starts hidden behind a small one. Recorded: the GC'd heap and
 * DOM after loading; how long switching to the large conversation takes until its latest
 * entry is laid out in view (and one more frame); the DOM and rendered entries then,
 * after its open turn's diff and live terminal are opened the way a reader would; the
 * latency from each of a sample of streamed events to the frame that shows it, and the
 * long tasks while it streams 200 reply chunks, 200 terminal lines and a large write
 * parameter in 40 fragments, one round every 16ms when the page keeps up, with two
 * background conversations streaming a chunk each as often; then the same four events per
 * round delivered with no frame between the events, and a backlog of one finished command's
 * output delivered the same way, in the three backlog scenarios above, each ended by a marker
 * that shows when the page had folded it; the main-thread task and
 * script time that streaming cost, apart from the harness's own dispatch time; whether
 * the final reply text, terminal lines and tool input are complete and appear once; and
 * the GC'd heap after closing it. Browser observations of a preview build, not native
 * WebView2 or long-duration leak acceptance; nothing here runs an agent, so inference,
 * network and disk time are absent by construction rather than measured as zero.
 */
async function measureLargeConversation(page, rounds) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const fixture = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('acp_session', { sessionId: 'acp1' }));
  const timelineChars = hostTimelineChars(fixture.timeline);
  const timelineEntries = fixture.timeline.length;
  const terminalsRetained = fixture.terminals.length;
  const terminalsOmitted = fixture.omittedTerminalIds.length;
  const sample = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const counters = await cdp.send('Memory.getDOMCounters');
    return {
      heapUsedMB: Math.round(metrics.find((item) => item.name === 'JSHeapUsedSize').value / 1048576 * 10) / 10,
      domNodes: counters.nodes,
      listeners: counters.jsEventListeners,
      renderedEntries: await page.locator('[data-pane-session="acp1"] [data-item-id]').count(),
    };
  };
  await page.waitForTimeout(500);
  const afterLoad = await sample();
  const switchMs = await page.evaluate(() => new Promise((resolve, reject) => {
    const tab = document.querySelector('[role="tab"][data-session-id="acp1"]');
    if (!tab) { reject(new Error('no tab for acp1')); return; }
    const started = performance.now();
    tab.click();
    const check = () => {
      const node = document.querySelector('[data-pane-session="acp1"] [data-item-id="live"]');
      const rect = node?.getBoundingClientRect();
      if (rect && rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight) {
        requestAnimationFrame(() => resolve(Math.round(performance.now() - started)));
        return;
      }
      if (performance.now() - started > 60000) { reject(new Error('acp1 did not render')); return; }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }));
  // Open the open turn's diff and running command, as a reader checking them would. A
  // build that already shows a step's body leaves it as it is.
  for (const id of ['tool:live-edit', 'tool:live-run']) {
    const toggle = page.locator(`[data-pane-session="acp1"] [data-item-id="${id}"] button[aria-expanded]`).first();
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  }
  await page.locator('[data-pane-session="acp1"] [data-item-id="tool:live-edit"] [data-op="insert"]').first().waitFor({ timeout: 30000 });
  await page.waitForTimeout(800);
  const shown = await sample();
  const openedBodies = await page.evaluate(() => ({
    diffLines: document.querySelectorAll('[data-pane-session="acp1"] [data-item-id="tool:live-edit"] [data-op]').length,
    terminalText: document.querySelector('[data-pane-session="acp1"] [data-item-id="tool:live-run"]')?.textContent?.includes('build:module') ?? false,
  }));
  const writeInput = syntheticWriteInput(rounds);
  const mainThreadBefore = await mainThread(cdp);
  const stream = await page.evaluate(async ({ writeInput: input, fragments, marker, burstRounds }) => {
    const tasks = [];
    const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) tasks.push(entry.duration); });
    observer.observe({ type: 'longtask' });
    const seq = { acp1: 1000, acp2: 1000, acp3: 1000 };
    const started = performance.now();
    let events = 0;
    let dispatchMs = 0;
    /** What the streaming write row holds in the middle of the stream. */
    let writeWhileStreaming = null;
    const latencies = { reply: [], terminal: [] };
    // How evenly the page kept its frames while all of that arrived: a reader notices the
    // pauses between frames before any single task passes 50ms.
    const frameGaps = [];
    let lastFrame = performance.now();
    let watching = true;
    const watchFrames = () => {
      const now = performance.now();
      frameGaps.push(now - lastFrame);
      lastFrame = now;
      if (watching) requestAnimationFrame(watchFrames);
    };
    requestAnimationFrame(watchFrames);
    const pending = [];
    const panel = () => document.querySelector('[data-pane-session="acp1"]');
    // Whether one entry of the large conversation shows a piece of text: the node's own
    // tail, so checking costs the same whatever the conversation holds.
    const shownIn = (id, token) => {
      const text = panel()?.querySelector('[data-item-id="' + id + '"]')?.textContent;
      return !!text && text.slice(-4096).includes(token);
    };
    // The frame that shows a just-sent event's text, counted from sending it. Reading the
    // node each frame is the measurement's own work and is the same in every build.
    const untilShown = (id, token, sentAt) => new Promise((resolve) => {
      const step = () => {
        if (shownIn(id, token)) { resolve(Math.round((performance.now() - sentAt) * 10) / 10); return; }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    // A tool update whose row leaves nothing to look for cannot be timed from outside:
    // whether a build draws the input or reports its progress is recorded separately
    // (writeWhileStreaming) and the input itself is checked once the call settles.
    const send = (event, latency) => {
      const at = performance.now();
      window.__acpEvent(event);
      dispatchMs += performance.now() - at;
      if (!latency) return;
      pending.push(untilShown(latency.id, latency.token, at).then((ms) => latencies[latency.kind].push(ms)));
    };
    const step = Math.ceil(input.length / fragments);
    // A fixed workload, so every build receives the same events: 200 rounds of a reply
    // chunk and a terminal line for the large conversation and a chunk for each
    // background one, one round every 16ms (about 60 per second) when it keeps up, plus a
    // large write parameter that arrives in `fragments` updates over the first 42 rounds.
    for (let round = 0; round < 200; round += 1) {
      const reply = '流式输出的一段文字，含 `code` 与 **强调**。〔r' + round + '〕';
      send({ sessionId: 'acp1', seq: seq.acp1++, kind: 'chunk', messageId: 'live', role: 'agent', text: reply, truncated: false, turnId: 'turn-open', subagent: null },
        round % 10 === 0 ? { id: 'live', token: '〔r' + round + '〕', kind: 'reply' } : null);
      send({ sessionId: 'acp1', seq: seq.acp1++, kind: 'terminalOutput', terminalId: 'term-live', text: 'transforming (' + (round + 1) + ') src/features/module-live/part-' + round + '.tsx\n', dropped: 0, truncated: false, exitStatus: null, released: false },
        round % 10 === 0 ? { id: 'tool:live-run', token: 'part-' + round + '.tsx', kind: 'terminal' } : null);
      for (const id of ['acp2', 'acp3']) send({ sessionId: id, seq: seq[id]++, kind: 'chunk', messageId: 'bg-live', role: 'agent', text: '后台输出。', truncated: false, turnId: 'turn-1', subagent: null });
      // The write parameter of another turn lives on its own: it is not folded into the
      // open turn's process, so the streaming reply keeps its place as the last reply. The
      // reader leaves its input folded: what a build draws for a write still arriving is
      // recorded, not forced open.
      if (round < fragments + 1) {
        const end = round === fragments ? input.length : Math.min(input.length, (round + 1) * step);
        send({
          sessionId: 'acp1', seq: seq.acp1++, kind: 'tool',
          call: {
            kind: 'tool', id: 'tool:live-write', callId: 'live-write', title: '写入 src/features/module-live/Widget.tsx', toolKind: 'edit',
            status: 'in_progress', content: [], locations: [], rawInput: input.slice(0, end), capabilities: [],
            turnId: 'turn-write', subagent: null, permission: null,
          },
        });
        if (round === 20) {
          const row = panel()?.querySelector('[data-item-id="tool:live-write"]');
          const text = row?.textContent ?? '';
          writeWhileStreaming = { jsonDrawn: text.includes(marker), rowChars: text.length, progress: !!row?.querySelector('[data-acp-raw-progress]') };
        }
      }
      events += 4 + (round < fragments + 1 ? 1 : 0);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    // The call settles: what it wrote is complete and shown once.
    send({
      sessionId: 'acp1', seq: seq.acp1++, kind: 'tool',
      call: {
        kind: 'tool', id: 'tool:live-write', callId: 'live-write', title: '写入 src/features/module-live/Widget.tsx', toolKind: 'edit',
        status: 'completed', content: [], locations: [], rawInput: input, capabilities: [], turnId: 'turn-write', subagent: null, permission: null,
      },
    });
    events += 1;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await Promise.all(pending);
    observer.disconnect();
    watching = false;
    const total = tasks.reduce((sum, value) => sum + value, 0);
    const gaps = frameGaps.slice(1);
    const spread = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      const at = (fraction) => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] * 10) / 10 : null;
      return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
    };
    const pacedTasks = tasks;
    return {
      seconds: Math.round((performance.now() - started) / 100) / 10, events, eventsPerSecond: Math.round(events / ((performance.now() - started) / 1000)),
      longTasks: pacedTasks.length, over50ms: pacedTasks.filter((value) => value > 50).length, longestMs: Math.round(Math.max(0, ...pacedTasks)), totalLongMs: Math.round(pacedTasks.reduce((sum, value) => sum + value, 0)),
      frames: { count: gaps.length, over32ms: gaps.filter((value) => value > 32).length, p95: spread(gaps).p95, max: Math.round(Math.max(0, ...gaps)) },
      harnessDispatchMs: Math.round(dispatchMs), latency: { reply: spread(latencies.reply), terminal: spread(latencies.terminal) },
      writeWhileStreaming,
    };
  }, { writeInput, fragments: WRITE_FRAGMENTS, marker: WRITE_MARKER });
  const mainThreadAfter = await mainThread(cdp);
  // ---- the backlog scenario (R24): every round of the same four events, no frame between
  // them, so one frame holds the whole backlog to fold. Measured on its own, with its own
  // main-thread reading, because a paced stream never queues more than one round.
  const burstBefore = await mainThread(cdp);
  const burst = await page.evaluate(async ({ floodRounds, floodTerminal, floodMarker, floodToken, textRounds }) => {
    const panel = () => document.querySelector('[data-pane-session="acp1"]');
    const bodyOf = (id) => panel()?.querySelector('[data-item-id="' + id + '"]')?.textContent ?? '';
    /** Long tasks and frame gaps for one phase, from just before its dispatch. */
    const watch = () => {
      const state = { tasks: [], gaps: [], last: performance.now(), watching: true };
      const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) state.tasks.push(entry.duration); });
      observer.observe({ type: 'longtask' });
      const step = () => {
        const now = performance.now();
        state.gaps.push(now - state.last);
        state.last = now;
        if (state.watching) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      return () => { observer.disconnect(); state.watching = false; return state; };
    };
    const spread = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      const at = (fraction) => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] * 10) / 10 : null;
      return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
    };
    /** Deliver every event of `rounds` with no frame between, then wait for the page to
     *  show all of it: until then the backlog is not folded. */
    const phase = async (rounds, perRound, send, drained, done) => {
      const stop = watch();
      const dispatchedAt = performance.now();
      for (let round = 0; round < rounds; round += 1) send(round);
      if (done) done();
      const dispatchMs = performance.now() - dispatchedAt;
      const drainStartedAt = performance.now();
      await new Promise((resolve) => {
        const step = () => {
          if (drained()) { resolve(); return; }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
      const drainMs = performance.now() - drainStartedAt;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const state = stop();
      const gaps = state.gaps.slice(1);
      return {
        rounds, events: rounds * perRound, dispatchMs: Math.round(dispatchMs), drainMs: Math.round(drainMs),
        longTasks: state.tasks.length, over50ms: state.tasks.filter((value) => value > 50).length,
        longestMs: Math.round(Math.max(0, ...state.tasks)), totalLongMs: Math.round(state.tasks.reduce((sum, value) => sum + value, 0)),
        frames: { count: gaps.length, over32ms: gaps.filter((value) => value > 32).length, p95: spread(gaps).p95, max: Math.round(Math.max(0, ...gaps)) },
      };
    };
    // Sequence numbers well above the paced ones, so the order guard accepts every event.
    let seq = 90000;
    // A host that stopped reporting and then delivered the backlog of one command: every
    // update goes to a terminal of a finished turn, which no visible row draws. Folding
    // each update appends to the output the terminal already holds; drawing nothing is what
    // makes this the fold alone. A reply chunk after the flood marks that it was folded.
    const flood = await phase(floodRounds, 1,
      (round) => {
        window.__acpEvent({ sessionId: 'acp1', seq: seq++, kind: 'terminalOutput', terminalId: floodTerminal, text: floodToken + (round + 1) + ') src/features/module-600/part-' + (round % 97) + '.tsx\n', dropped: 0, truncated: false, exitStatus: null, released: false });
      }, () => bodyOf('live').includes(floodMarker),
      () => {
        window.__acpEvent({ sessionId: 'acp1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: floodMarker, truncated: false, turnId: 'turn-open', subagent: null });
      });
    // Text as well as folding: every round adds markdown and a terminal line, so the frame
    // that receives the backlog also draws a body that grew by all of it.
    const lastTextToken = '〔b' + (textRounds - 1) + '〕';
    const text = await phase(textRounds, 4,
      (round) => {
        window.__acpEvent({ sessionId: 'acp1', seq: seq++, kind: 'chunk', messageId: 'live', role: 'agent', text: '突发到达的一段文字，含 `code` 与 **强调**。〔b' + round + '〕', truncated: false, turnId: 'turn-open', subagent: null });
        window.__acpEvent({ sessionId: 'acp1', seq: seq++, kind: 'terminalOutput', terminalId: 'term-live', text: 'burst (' + (round + 1) + ') src/features/module-live/line-' + round + '.tsx\n', dropped: 0, truncated: false, exitStatus: null, released: false });
        for (const id of ['acp2', 'acp3']) window.__acpEvent({ sessionId: id, seq: seq++, kind: 'chunk', messageId: 'bg-live', role: 'agent', text: '后台输出。', truncated: false, turnId: 'turn-1', subagent: null });
      }, () => bodyOf('live').slice(-65536).includes(lastTextToken));
    return { flood, text };
  }, { floodRounds: FLOOD_ROUNDS, floodTerminal: FLOOD_TERMINAL, floodMarker: FLOOD_MARKER, floodToken: FLOOD_TOKEN, textRounds: TEXT_BURST_ROUNDS });
  const burstAfter = await mainThread(cdp);
  burst.mainThread = {
    taskMs: Math.round((burstAfter.TaskDuration - burstBefore.TaskDuration) * 1000),
    scriptMs: Math.round((burstAfter.ScriptDuration - burstBefore.ScriptDuration) * 1000),
    layoutMs: Math.round((burstAfter.LayoutDuration - burstBefore.LayoutDuration) * 1000),
    styleMs: Math.round((burstAfter.RecalcStyleDuration - burstBefore.RecalcStyleDuration) * 1000),
  };
  // The final text and tool input: open the settled write the way a reader would and read
  // back what the page holds. The reply and the terminal are read where they stand.
  const writeRow = page.locator('[data-pane-session="acp1"] [data-item-id="tool:live-write"]');
  const writeToggle = writeRow.locator('button[aria-expanded]').first();
  if (await writeToggle.getAttribute('aria-expanded') === 'false') await writeToggle.click();
  const rawToggle = writeRow.locator('[data-acp-raw-input] button').first();
  if (await rawToggle.count() && await rawToggle.getAttribute('aria-expanded') === 'false') await rawToggle.click();
  const content = await page.evaluate(({ expected, rounds: total, marker, burstRounds: burstCount, floodMarker, floodToken }) => {
    const panel = document.querySelector('[data-pane-session="acp1"]');
    const text = (id) => panel?.querySelector('[data-item-id="' + id + '"]')?.textContent ?? '';
    const count = (hay, needle) => hay.split(needle).length - 1;
    const reply = text('live');
    const terminal = text('tool:live-run');
    let replyOnce = true;
    let replyInOrder = true;
    let previous = -1;
    for (let round = 0; round < total; round += 1) {
      const token = '〔r' + round + '〕';
      if (count(reply, token) !== 1) replyOnce = false;
      const at = reply.indexOf(token);
      if (at > previous) previous = at; else replyInOrder = false;
    }
    let terminalOnce = true;
    for (let round = 0; round < total; round += 1) if (count(terminal, 'part-' + round + '.tsx') !== 1) terminalOnce = false;
    // The burst wrote into the same two bodies: each of its tokens is there once, after the
    // paced ones and in the order it was sent.
    let burstOnce = true;
    let burstInOrder = true;
    for (let round = 0; round < burstCount; round += 1) {
      const token = '〔b' + round + '〕';
      if (count(reply, token) !== 1) burstOnce = false;
      const at = reply.indexOf(token);
      if (at > previous) previous = at; else burstInOrder = false;
    }
    let burstTerminalOnce = true;
    for (let round = 0; round < burstCount; round += 1) if (count(terminal, 'line-' + round + '.tsx') !== 1) burstTerminalOnce = false;
    // The flood folded into a terminal, never into the reply; the chunk sent after it
    // arrived once, which is also what told the phase the backlog was folded.
    const floodMarkerOnce = count(reply, floodMarker) === 1;
    const floodInReply = count(reply, floodToken);
    const pre = panel?.querySelector('[data-item-id="tool:live-write"] pre');
    return {
      replyEntries: total, replyOnce, replyInOrder, replyChars: reply.length,
      terminalOnce, terminalChars: terminal.length,
      burstEntries: burstCount, burstOnce, burstInOrder, burstTerminalOnce, floodMarkerOnce, floodInReply,
      writeExact: !!pre && pre.textContent === expected,
      writeChars: pre?.textContent?.length ?? 0, writeExpectedChars: expected.length,
      writeOccurrences: count(panel?.textContent ?? '', marker), writeLines: count(pre?.textContent ?? '', '\n'),
    };
  }, { expected: writeInput, rounds: 200, marker: WRITE_MARKER, burstRounds: TEXT_BURST_ROUNDS, floodMarker: FLOOD_MARKER, floodToken: FLOOD_TOKEN });
  // The oldest entries are unchanged by what streams into the newest: scroll back to the
  // first finished round and read its reply whole.
  let early = null;
  if (rounds > 0) {
    const log = page.locator('[data-pane-session="acp1"] [role="log"]');
    await log.evaluate((node) => { node.scrollTop = 0; });
    await page.locator('[data-pane-session="acp1"] [data-item-id="a1"]').first().waitFor({ timeout: 30000 });
    early = await page.evaluate(() => {
      const reply = document.querySelector('[data-pane-session="acp1"] [data-item-id="a1"]')?.textContent ?? '';
      const phrase = '保持每一处都使用共享令牌。';
      return { firstReplyChars: reply.length, firstReplyPhraseCount: reply.split(phrase).length - 1 };
    });
    await log.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  }
  const afterStream = await sample();
  const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
  await stage.getByRole('button', { name: copy('关闭并结束当前对话', 'Close and end this conversation'), exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: copy('结束进程', 'End process'), exact: true }).click();
  await page.locator('[data-pane-session="acp1"]').waitFor({ state: 'detached', timeout: 30000 });
  await page.waitForTimeout(500);
  const afterClose = await sample();
  await cdp.detach();
  return { synthetic: true, kind: 'browser-acp-large-conversation', rounds, entries: timelineEntries, timelineChars, terminalsRetained, terminalsOmitted, afterLoad, switchMs, shown, openedBodies, stream, burst,
    mainThread: { taskMs: Math.round((mainThreadAfter.TaskDuration - mainThreadBefore.TaskDuration) * 1000), scriptMs: Math.round((mainThreadAfter.ScriptDuration - mainThreadBefore.ScriptDuration) * 1000), layoutMs: Math.round((mainThreadAfter.LayoutDuration - mainThreadBefore.LayoutDuration) * 1000), styleMs: Math.round((mainThreadAfter.RecalcStyleDuration - mainThreadBefore.RecalcStyleDuration) * 1000) },
    content, early, afterStream, afterClose,
    nativePlatform: 'unverified', agentMs: 'not measured: the synthetic host runs no agent, no network and no disk',
    note: 'Browser preview with synthetic IPC; not native WebView2, CPU/memory or long-duration leak acceptance.' };
}

const manifest = [];
// Run-level failures (preview not ready, browser launch) are recorded here instead of crashing, so
// the manifest, gallery and README are always written and the exit code is 1.
const runErrors = [];
let browser = null;
// Measurements run alone; every other scene shares the browser with up to `pageJobs` others.
const measured = (name) => name.startsWith('workbench-remote-stream-') || name.startsWith('workbench-acp-large-perf');
function selected(name, theme, width) {
  if (curated && !measured(name)) {
    const scene = name.slice(0, -`-${theme}-${width}`.length);
    const index = defaultScenes.indexOf(scene);
    if (index === -1 || theme !== sceneTheme(themes, widths, width, index)) return false;
  }
  return onlyPatterns.some((pattern) => pattern.test(name));
}
// Scenes are independent pages (each opens its own context), so they run concurrently. The
// manifest keeps the order in which they were requested. CLIORA_WORKBENCH_PAGES=1 runs serially.
const pageJobsSetting = process.env.CLIORA_WORKBENCH_PAGES ?? '4';
if (!/^[1-9]\d*$/.test(pageJobsSetting)) throw new Error('CLIORA_WORKBENCH_PAGES must be a positive integer');
const pageJobs = Number(pageJobsSetting);
const running = new Set();
let requested = 0;
async function drain() {
  while (running.size) await Promise.race(running);
}
async function shot(...args) {
  const [name, theme, width] = args;
  if (!selected(name, theme, width)) return;
  const order = requested++;
  if (measured(name)) {
    await drain();
    await captureShot(order, ...args);
    return;
  }
  while (running.size >= pageJobs) await Promise.race(running);
  const job = captureShot(order, ...args).finally(() => running.delete(job));
  running.add(job);
}
async function openSessionRail(page) {
  const trigger = page.locator('[data-narrow-session-trigger]');
  if (await trigger.isVisible().catch(() => false)) {
    const popover = page.locator('[data-narrow-session-popover]');
    if (!(await popover.isVisible().catch(() => false))) {
      await trigger.click();
      await popover.waitFor();
    }
    return popover;
  }
  return page.getByRole('complementary', { name: copy('会话列表', 'Session list') });
}

async function selectSessionTab(page, sessionId) {
  const activePane = page.locator(`[data-pane-session="${sessionId}"]`);
  const tab = page.locator(`[role="tab"][data-session-id="${sessionId}"]`);
  const narrowTrigger = page.locator('[data-narrow-session-trigger]');
  await activePane.or(tab).or(narrowTrigger).first().waitFor({ timeout: 60000 });
  if (await activePane.isVisible().catch(() => false)) return;
  if (!(await tab.count()) && await narrowTrigger.isVisible().catch(() => false)) {
    await narrowTrigger.click();
    await page.locator('[data-narrow-session-popover]').waitFor();
  }
  await tab.waitFor({ state: 'attached', timeout: 60000 });
  if (await tab.getAttribute('aria-selected') !== 'true') {
    if (await tab.isVisible()) await tab.click();
    else await tab.evaluate((node) => node.click());
  }
  const popover = page.locator('[data-narrow-session-popover]');
  if (await popover.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden' }).catch(() => {});
  }
}

async function captureShot(order, name, theme, width, run, empty = false, remoteState = null, promptFailure = null, directoryMode = null, writeRecovery = false, chrome = null, acpMode = null) {
  const errors = [];
  let actionError = null;
  let overflow = null;
  let page = null;
  let resourceObservation = null;
  try {
    page = await browser.newPage({ viewport: { width, height: Math.max(720, Math.round(width * 0.66)) }, deviceScaleFactor: Number(process.env.CLIORA_CAPTURE_SCALE ?? 1), locale: process.env.CLIORA_CAPTURE_LOCALE ?? 'zh-CN', colorScheme: theme === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce', ...(chrome ? { userAgent: chromeAgents[chrome] } : {}) });
    page.on('pageerror', (error) => errors.push(String(error)));
    await install(page, theme, empty, remoteState, promptFailure, directoryMode, writeRecovery, acpMode);
    if (chrome) await installWindowChrome(page, chrome);
    await page.goto(previewUrl);
    const workbenchNav = page.getByRole('navigation', { name: copy('页面', 'Pages') }).getByRole('button', { name: copy('工作台', 'Workbench'), exact: true });
    await workbenchNav.waitFor();
    if (await workbenchNav.getAttribute('aria-current') !== 'page') await workbenchNav.click();
    if (acpMode) {
      const targetId = acpMode.startsWith('large-perf') ? 'acp2' : 'acp1';
      await selectSessionTab(page, targetId);
      // A conversation is a native panel, not an xterm: wait for its own content.
      const panel = page.locator(`[data-acp="true"][data-pane-session="${targetId}"]`);
      await panel.waitFor({ timeout: 60000 });
      await panel.locator(acpMode === 'empty' || acpMode === 'starting' ? '[data-acp-empty]' : '[data-role="agent"], [data-acp-process]').first().waitFor({ timeout: 60000 });
      // The input, the login panel, or the ended recovery banner standing in for it.
      await panel.locator('[data-acp-composer], [data-acp-auth], [data-acp-ended]').first().waitFor();
    } else if (remoteState) {
      await selectSessionTab(page, 'r1');
      if (remoteState === 'connected') await page.locator('.xterm-rows').filter({ hasText: 'synthetic SSH terminal' }).first().waitFor();
    } else if (empty) await page.locator('[data-empty="true"]').first().waitFor();
    else {
      // A narrow viewport may wrap and scroll the final prompt below the visible rows.
      // The test summary is printed near the end of the replay and stays in view.
      const transcript = width <= 760 ? /Playwright\s+61 passed/ : /等待下一条输入/;
      await expect(page.locator('.xterm-rows:visible').first()).toContainText(transcript, { timeout: 10000 });
    }
    if (run) resourceObservation = await run(page) ?? null;
    await settleCapture(page);
    const size = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    overflow = size.scroll > size.client ? size : null;
    await page.screenshot({ path: out + '/' + name + '.png', fullPage: false, animations: 'disabled' });
  } catch (error) {
    actionError = String(error?.message ?? error).split('\n')[0];
    console.error(name + ': ' + (error?.message ?? error));
  } finally { await page?.close().catch(() => {}); }
  manifest[order] = { name, theme, width, locale, pageErrors: errors, overflow, actionError, resourceObservation };
}

const option = (flag, fallback) => {
  const index = process.argv.indexOf(flag);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag);
  return value;
};
const themeOption = option('--theme', 'all');
if (!['all', 'light', 'dark'].includes(themeOption)) throw new Error('Invalid --theme; use all, light or dark');
const sizeOption = option('--size', '1360');
const compat640 = process.env.CLIORA_CAPTURE_640 === '1' || process.argv.includes('--compat-640');
const defaultWidths = compat640 ? [1360, 900, 720, 640] : [1360, 900, 720];
const widths = sizeOption === 'all' ? defaultWidths : [...new Set(sizeOption.split(',').map(Number))];
if (!widths.length || widths.some((width) => ![1360, 900, 720, 640].includes(width))) throw new Error('Invalid --size; use all|1360,900,720; 640 requires an explicit width or CLIORA_CAPTURE_640=1');

const themes = themeOption === 'all' ? ['light', 'dark'] : [themeOption];
// Routine desktop review: one example of each distinct primary surface. The
// exhaustive platform/error/large-list variants remain opt-in via --full/--only.
// R19–R21 (the conversation's controls) are part of that review: each named state they
// were asked for is one scene, and the pairs (failed/retried, reading/loaded,
// restored/faded, closed/open) are the reproduction-and-fix evidence R22 asks for.
const defaultScenes = ['workbench-active', 'workbench-acp-conversation', 'workbench-acp-permission', 'workbench-acp-tools', 'workbench-acp-more-menu', 'workbench-acp-diff-drawer', 'workbench-acp-diff-hunk', 'workbench-acp-diff-error', 'workbench-acp-context-chip', 'workbench-acp-context-notice', 'workbench-acp-launch-settings', 'workbench-acp-batch-approval', 'workbench-acp-slim', 'workbench-acp-narrow', 'workbench-endpoint-source', 'workbench-worktrees-many', 'workbench-ended', 'workbench-composer',
  'workbench-task-dialog', 'workbench-task-states', 'workbench-restore-mixed',
  'workbench-acp-settings-closed', 'workbench-acp-settings-menu', 'workbench-acp-settings-open', 'workbench-acp-settings-filter',
  'workbench-acp-files-match', 'workbench-acp-files-empty', 'workbench-acp-files-truncated', 'workbench-acp-files-failed', 'workbench-acp-files-retried', 'workbench-acp-reference',
  'workbench-acp-queue-actions', 'workbench-acp-queue-remaining', 'workbench-acp-primary-size',
  'workbench-acp-history-reading', 'workbench-acp-history-cancelled', 'workbench-acp-history-failed',
  'workbench-acp-resume-note', 'workbench-acp-resume-faded',
  'workbench-acp-phase-output', 'workbench-acp-phase-answer', 'workbench-acp-phase-approval', 'workbench-acp-phase-idle', 'workbench-acp-phase-disconnected', 'workbench-acp-waited',
  'workbench-remote-disconnected', 'workbench-empty'];
const curated = !process.argv.includes('--full') && !process.argv.includes('--only');
const onlyPatterns = option('--only', '*').split(',').map((pattern) => new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'));
try {
if (!previewReady) throw new Error('预览服务未就绪：' + previewUrl);
browser = await chromium.launch();
for (const theme of themes) {
for (const width of widths) {
  // The remote folder picker replaced the old "choose remote directory" form; these scenarios
  // drive the picker the workbench actually opens: long paths, permission failure, a slow
  // listing, and unresolved creation receipts.
  for (const directoryMode of ['key', 'password', 'permission', 'loading', 'receipt-unknown', 'receipt-inspected', 'receipt-multiple-top', 'receipt-multiple-end']) {
    await shot(`workbench-t5-directory-${directoryMode}-${theme}-${width}`, theme, width, async page => {
      const longName = index => index + '-' + 'long-unbroken-segment'.repeat(16);
      const session = page.locator('[data-workbench-launcher]');
      const picker = page.getByRole('dialog', { name: copy('选择远程文件夹', 'Choose a remote folder') });
      const receipt = picker.getByRole('region', { name: copy('目录创建结果', 'Directory creation results') });
      const newBtn = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
      await session.or(newBtn).first().waitFor();
      if (!(await session.isVisible())) await newBtn.click();
      await session.waitFor();
      await session.getByRole('button', { name: copy('工作目录 / 项目', 'Working directory / project'), exact: true }).click();
      await page.getByRole('button', { name: copy('选择其他文件夹…', 'Choose another folder…'), exact: true }).click();
      const typedPath = picker.getByRole('textbox', { name: copy('远程路径', 'Remote path'), exact: true });
      const goTo = async value => {
        await picker.getByRole('button', { name: copy('输入路径', 'Type a path'), exact: true }).click();
        await typedPath.fill(value);
        await typedPath.press('Enter');
      };
      const folders = picker.getByRole('listbox', { name: copy('已有目录', 'Existing directory') });
      const createFolder = async (name, expected) => {
        const input = picker.getByLabel(copy('新文件夹名称', 'New folder name'), { exact: true });
        if (!await input.isVisible()) await picker.getByRole('button', { name: copy('新建文件夹', 'New folder'), exact: true }).click();
        await input.fill(name);
        await picker.getByRole('button', { name: copy('在远端新建目录', 'Create directory remotely'), exact: true }).click();
        // Cancel the in-flight request, then let the fixture answer: the receipt must stay unresolved.
        await picker.getByRole('button', { name: copy('取消当前操作', 'Cancel current operation') }).click();
        await page.evaluate(() => window.__directoryFixture.release());
        await receipt.locator('article[data-outcome="unknown"]').nth(expected - 1).filter({ hasText: copy('结果不确定', 'Outcome unknown') }).waitFor();
      };
      const chosenTitle = async expected => {
        const trigger = session.getByRole('button', { name: copy('工作目录 / 项目', 'Working directory / project'), exact: true });
        const title = await trigger.getAttribute('title');
        if (!title || !title.includes(expected)) throw new Error('The chosen remote folder must stay in the launch summary: ' + title);
      };
      if (directoryMode === 'permission') {
        // A failed refresh keeps the last listing and states the reason.
        await page.evaluate(() => { window.__directoryFixture.failure = true; });
        await picker.getByRole('button', { name: copy('刷新目录', 'Refresh directories'), exact: true }).click();
        await picker.getByRole('status').filter({ hasText: 'Permission denied' }).waitFor();
        return null;
      }
      if (directoryMode === 'loading') {
        // A listing still in flight offers its own cancel instead of a frozen list.
        await picker.getByRole('button', { name: copy('取消当前操作', 'Cancel current operation') }).waitFor();
        return null;
      }
      if (directoryMode === 'key') {
        await folders.getByRole('option', { name: 'project' }).click();
        await picker.getByRole('button', { name: copy('选择此文件夹', 'Choose this folder'), exact: true }).click();
        await chosenTitle('/srv/project');
        return null;
      }
      // A long unbroken path has to stay editable and readable.
      await goTo('/srv/' + longName(0));
      if (directoryMode === 'password') {
        await folders.getByRole('option', { name: 'services' }).click();
        await picker.getByRole('button', { name: copy('选择此文件夹', 'Choose this folder'), exact: true }).click();
        await chosenTitle('/srv/services');
        return null;
      }
      if (directoryMode === 'receipt-unknown' || directoryMode === 'receipt-inspected') {
        await createFolder(longName(1), 1);
        if (directoryMode === 'receipt-inspected') {
          await receipt.getByRole('button', { name: copy('核查原路径', 'Inspect original path'), exact: true }).click();
          await receipt.getByText(copy('原路径当前是目录', 'The original path is currently a directory')).waitFor();
        }
        return null;
      }
      // Four unresolved receipts: the dialog scrolls, never widens, and never replays a create.
      for (let index = 1; index <= 4; index++) await createFolder(longName(index), index);
      const unknown = receipt.locator('article[data-outcome="unknown"]');
      if (await unknown.count() !== 4) throw new Error('Every cancelled create must keep an unresolved receipt');
      const last = unknown.last();
      await last.getByRole('button', { name: copy('核查原路径', 'Inspect original path'), exact: true }).click();
      await last.getByText(copy('原路径当前是目录', 'The original path is currently a directory')).waitFor();
      // Inspecting does not unlock the same path: it may already exist on the host.
      await picker.getByLabel(copy('新文件夹名称', 'New folder name'), { exact: true }).fill(longName(4));
      if (!await picker.getByRole('button', { name: copy('在远端新建目录', 'Create directory remotely'), exact: true }).isDisabled()) throw new Error('An unresolved path must stay blocked after inspection');
      if (!await session.locator('[data-launcher-submit]').isEnabled()) throw new Error('Existing receipts must not block the session action');
      const observation = await picker.evaluate(element => {
        const body = element.querySelector('.guide-dialog-body');
        // A long unbroken path must wrap inside its receipt instead of widening the dialog.
        const clipped = [...element.querySelectorAll('section article code')].filter((code) => code.scrollWidth > code.clientWidth + 1).length;
        const before = body.scrollTop;
        body.scrollTop = body.scrollHeight;
        const scrollable = body.scrollHeight > body.clientHeight;
        const reachedEnd = body.scrollTop > before;
        body.scrollTop = before;
        return { horizontalOverflow: body.scrollWidth > body.clientWidth, scrollable, reachedEnd, clipped, writes: window.__directoryFixture.creates };
      });
      if (observation.horizontalOverflow || observation.clipped || observation.writes !== 4) throw new Error('Long receipts must wrap without overflow or replay: ' + JSON.stringify(observation));
      if (observation.scrollable && !observation.reachedEnd) throw new Error('Receipts below the fold must be reachable by scrolling: ' + JSON.stringify(observation));
      await (directoryMode === 'receipt-multiple-end' ? last : receipt.locator('article').first()).scrollIntoViewIfNeeded();
      return observation;
    }, true, 'connected', null, directoryMode);
  }
  for (const failure of ['stale', 'failed']) for (const surface of ['composer', 'dialog']) {
    await shot(`workbench-remote-prompts-${surface}-${failure}-${theme}-${width}`, theme, width, async (page) => {
      const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
      if (surface === 'composer' || failure === 'stale') {
        await stage.getByRole('button', { name: copy('快捷输入', 'Quick input'), exact: true }).click();
      }
      if (failure === 'stale') {
        await stage.getByRole('button', { name: '远程代码审查', exact: true }).waitFor();
        await page.evaluate(() => window.__failRemotePrompts());
        if (surface === 'composer') {
          await stage.getByRole('region', { name: copy('多行输入与提示词投递', 'Multi-line input & library prompts') }).getByRole('textbox').fill('保留当前会话的输入草稿');
          const navigation = page.getByRole('navigation', { name: copy('页面', 'Pages') });
          await navigation.getByRole('button', { name: copy('首页', 'Home'), exact: true }).click();
          await navigation.getByRole('button', { name: copy('工作台', 'Workbench'), exact: true }).click();
        }
      }
      let area = stage.getByRole('region', { name: copy('多行输入与提示词投递', 'Multi-line input & library prompts') });
      if (surface === 'dialog') {
        await page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first().click();
        area = page.locator('[data-workbench-launcher]');
        await area.getByRole('textbox', { name: copy('初始提示词（可选）', 'Initial prompt (optional)') }).fill('保留新会话的初始提示词草稿');
      }
      await (failure === 'stale' ? area.getByTitle(copy('提示词刷新失败，当前显示上次成功读取的内容。', 'Prompt refresh failed. Showing the last successful prompts.'), { exact: true }) : area.getByText(copy('暂时无法读取此位置的提示词。', 'Could not read prompts from this location.'), { exact: true })).waitFor();
      await area.getByRole('button', { name: copy('重试提示词', 'Retry prompts'), exact: true }).waitFor();
      return page.evaluate(() => ({ ...window.__promptFixture }));
    }, false, 'connected', failure);
  }
  for (const state of ['connecting', 'connected', 'disconnected', 'unknown', 'remote_ended']) {
    await shot(`workbench-remote-${state}-${theme}-${width}`, theme, width, null, false, state);
  }
  await shot(`workbench-remote-write-recovery-${theme}-${width}`, theme, width, async page => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('写入恢复', 'Write recovery'), exact: true }).first().waitFor();
    await stage.getByRole('button', { name: copy('继续会话', 'Resume session'), exact: true }).waitFor();
  }, false, 'disconnected', null, null, true);
  // Stress measurements are independent of theme/viewport; opt in once.
  if (process.argv.includes('--performance') && theme === themes[0] && width === widths[0]) await shot(`workbench-remote-stream-${theme}-${width}`, theme, width, async page => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const snapshot = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      return { ...(await cdp.send('Memory.getDOMCounters')), metrics: Object.fromEntries(metrics.filter(item => ['JSHeapUsedSize', 'TaskDuration'].includes(item.name)).map(item => [item.name, item.value])),
        terminalCount: await page.locator('.xterm').count(), canvasCount: await page.locator('.xterm canvas').count() };
    };
    const before = await snapshot();
    const samples = [];
    for (let round = 0; round < 4; round++) {
      await page.evaluate(async round => {
        for (let batch = 0; batch < 40; batch++) {
          for (const id of ['r1', 'r2', 'r3']) window.__output(id, Array.from({ length: 128 }, (_, line) => `stream-${round}-${batch}-${line} ${'bounded terminal output '.repeat(5)}`).join('\r\n') + '\r\n');
          await new Promise(resolve => setTimeout(resolve, 16));
        }
      }, round);
      for (let index = 0; index < 9; index++) await selectSessionTab(page, `r${index % 3 + 1}`);
      await page.waitForTimeout(200);
      samples.push(await snapshot());
    }
    for (const id of ['r1', 'r2', 'r3']) {
      await selectSessionTab(page, id);
      const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
      await stage.getByRole('button', { name: copy('更多终端操作', 'More terminal actions'), exact: true }).click();
      await page.getByRole('menu', { name: copy('终端操作', 'Terminal actions') }).getByRole('menuitem', { name: copy('结束此会话', 'End this session'), exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: copy('结束进程', 'End process'), exact: true }).click();
    }
    await page.waitForTimeout(200);
    const afterClosed = await snapshot();
    await cdp.detach();
    return { synthetic: true, kind: 'browser-sustained-output', batches: 160, sessions: 3, rowsPerSession: 20480, switches: 36, before, samples, afterClosed,
      nativePlatform: 'unverified', note: 'Fixed workload observations; browser GC/DOM counters are not native CPU/memory or long-duration leak acceptance.' };
  }, false, 'connected');
  await shot('workbench-active-' + theme + '-' + width, theme, width);
  // An ACP conversation is a native chat pane, not a terminal: streaming text, tool cards
  // merged by call id, the turn's own result, and a stop that reports "stopping".
  // T6 adds a fresh session, a long Markdown conversation, the tool shapes, YOLO and a
  // disconnected agent.
  for (const mode of ['conversation', 'permission', 'stopping', 'tools', 'yolo', 'startup', 'process', 'process-done']) {
    await shot('workbench-acp-' + mode + '-' + theme + '-' + width, theme, width, null, false, null, null, null, false, null, mode);
  }
  // Boundary states (R7): each one still offers something to do. The scenes below assert at
  // least one visible, enabled button in the part of the page that carries the state; the
  // empty conversation is the exception, because typing into it is the action.
  const boundaryPanel = (page) => page.locator('[data-acp="true"][data-pane-session="acp1"]');
  await shot('workbench-acp-starting-' + theme + '-' + width, theme, width, async (page) => {
    const panel = boundaryPanel(page);
    await panel.locator('[data-acp-empty]').waitFor();
    return { state: 'starting', actions: await actionableButtons(panel, 'A conversation that is still connecting') };
  }, false, null, null, null, false, null, 'starting');
  await shot('workbench-acp-empty-' + theme + '-' + width, theme, width, async (page) => {
    const panel = boundaryPanel(page);
    await panel.locator('[data-acp-empty]').waitFor();
    const input = panel.getByRole('combobox', { name: copy('给 Codex 的消息', 'Message to Codex'), exact: true });
    if (!(await input.isEditable())) throw new Error('An empty conversation takes input');
    return { state: 'empty', editable: true };
  }, false, null, null, null, false, null, 'empty');
  // A very long user message and a very long code block: the pane keeps its width, the
  // block scrolls on its own, and the message stays readable from its first line.
  await shot('workbench-acp-long-' + theme + '-' + width, theme, width, async (page) => {
    const panel = boundaryPanel(page);
    const message = panel.locator('[data-item-id="u-long"]').first();
    const block = panel.locator('[data-item-id="a-long"] pre').first();
    await block.waitFor();
    const expand = message.locator('[data-acp-user-expand]');
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    const more = page.getByRole('region', { name: copy('当前会话', 'Current session') }).locator('[data-tool="more"]');
    if (await more.getAttribute('data-inspector-dot') !== null) throw new Error('The More button must not carry a persistent Inspector dot');
    const observation = await panel.evaluate((node) => {
      const log = node.querySelector('[role="log"]');
      const pre = node.querySelector('[data-item-id="a-long"] pre');
      const user = node.querySelector('[data-item-id="u-long"]');
      const paneRight = node.getBoundingClientRect().right;
      return {
        logOverflow: log ? log.scrollWidth - log.clientWidth : null,
        preScrolls: !!pre && pre.scrollWidth > pre.clientWidth,
        preInside: !!pre && pre.getBoundingClientRect().right <= paneRight + 1,
        userInside: !!user && user.getBoundingClientRect().right <= paneRight + 1,
        userCollapsed: user?.querySelector('[data-acp-user-text]')?.hasAttribute('data-collapsed') ?? false,
        userChars: user?.textContent?.length ?? 0,
      };
    });
    if (observation.logOverflow === null || observation.logOverflow > 1) throw new Error('A long message or block must not widen the conversation: ' + JSON.stringify(observation));
    if (!observation.preInside || !observation.userInside || !observation.userCollapsed) throw new Error('Long content stays inside the pane and the long prompt starts collapsed: ' + JSON.stringify(observation));
    await message.evaluate((node) => node.scrollIntoView({ block: 'start' }));
    observation.actions = (await actionableButtons(panel, 'A conversation with very long content')).length;
    return observation;
  }, false, null, null, null, false, null, 'long');
  // A disconnected agent that cannot be resumed: no "resume" is offered, and a new
  // conversation or a terminal in the same directory is.
  await shot('workbench-acp-disconnected-' + theme + '-' + width, theme, width, async (page) => {
    const ended = boundaryPanel(page).locator('[data-acp-ended]');
    await ended.waitFor();
    await expect(page.getByRole('button', { name: copy('继续会话', 'Resume session'), exact: true })).toHaveCount(0);
    const recover = ended.getByRole('button', { name: copy('在同一目录新开对话', 'New conversation in this directory'), exact: true })
      .or(ended.getByRole('button', { name: copy('改用终端启动', 'Open in terminal'), exact: true }));
    await expect(recover.first()).toBeVisible();
    await expect(recover.first()).toBeEnabled();
    return { state: 'disconnected', actions: await actionableButtons(ended, 'A disconnected conversation') };
  }, false, null, null, null, false, null, 'disconnected');
  // A conversation that fails to start (R7): the dialog keeps the host's reason and offers
  // a terminal in the same directory instead.
  await shot('workbench-acp-start-failed-' + theme + '-' + width, theme, width, async (page) => {
    const launcher = page.locator('[data-workbench-launcher]');
    const newBtn = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
    await launcher.or(newBtn).first().waitFor();
    if (!(await launcher.isVisible())) await newBtn.click();
    await launcher.waitFor();
    await launcher.locator('[data-launcher-submit]').click();
    const banner = launcher.locator('[data-launcher-error]').filter({ hasText: 'acp-bridge' });
    await banner.waitFor();
    const fallback = banner.getByRole('button', { name: copy('改用终端在此目录启动', 'Start a terminal in this directory'), exact: true });
    await expect(fallback).toBeVisible();
    await expect(fallback).toBeEnabled();
    return { state: 'start-failed', reason: (await banner.textContent()).trim().slice(0, 80), actions: await actionableButtons(banner, 'A failed start') };
  }, false, null, null, null, false, null, 'start-failed');
  // A 600-round conversation: only the rows near the bottom are rendered; the shot waits
  // for the last reply's Markdown to load.
  await shot('workbench-acp-large-' + theme + '-' + width, theme, width, async (page) => {
    await page.locator('[data-acp="true"][data-pane-session="acp1"] [data-item-id="a600"] h3').waitFor({ timeout: 30000 });
  }, false, null, null, null, false, null, 'large');
  // A long conversation measured (R13), once, like the remote stream: --performance.
  if (process.argv.includes('--performance') && theme === themes[0] && width === widths[0]) {
    for (const [mode, rounds] of [['large-perf-ref', 0], ['large-perf', 600], ['large-perf-2x', 1200]]) {
      await shot('workbench-acp-' + mode + '-' + theme + '-' + width, theme, width, (page) => measureLargeConversation(page, rounds), false, null, null, null, false, null, mode);
    }
  }
  await shot('workbench-acp-find-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('查找对话内容', 'Find in conversation'), exact: true }).click();
    await stage.getByRole('searchbox', { name: copy('在对话内容中查找…', 'Find in conversation…'), exact: true }).fill('令牌');
    await page.locator('[data-acp="true"][data-pane-session="acp1"] mark').first().waitFor();
  }, false, null, null, null, false, null, 'long');
  if (width >= 1360) await shot('workbench-acp-split-' + theme + '-' + width, theme, width, async (page) => {
    await page.locator('[data-session-id="acp2"]').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: copy('与 Codex 并排显示', 'Show beside Codex'), exact: true }).click();
    await page.locator('[data-acp="true"][data-pane-session="acp1"]').waitFor({ state: 'visible' });
    await page.locator('[data-acp="true"][data-pane-session="acp2"]').waitFor({ state: 'visible' });
  }, false, null, null, null, false, null, 'split');
  // Cliora's own approval card (not the agent's authorization card): a read outside the
  // session directory waits on 允许一次 / 本会话都允许 / 拒绝, and a write category already
  // granted for this session shows as a revocable shield in the input card.
  await shot('workbench-acp-access-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    const card = panel.locator('[data-card="access"][data-decision="pending"]');
    await card.waitFor();
    await panel.locator('[data-badge="grant"][data-grant="write"]').waitFor();
    await card.scrollIntoViewIfNeeded();
  }, false, null, null, null, false, null, 'access');
  // The edit card's diff sits above the live terminal: scroll back to it, which also
  // shows "back to latest" while the turn keeps running.
  await shot('workbench-acp-diff-' + theme + '-' + width, theme, width, async (page) => {
    const card = page.locator('[data-acp="true"][data-pane-session="acp1"] [data-item-id="tool:t3"]');
    // A completed call is folded; open it the way a user would.
    await card.locator('button[aria-expanded]').first().click();
    await card.locator('[data-op="insert"]').first().waitFor();
    await card.scrollIntoViewIfNeeded();
  }, false, null, null, null, false, null, 'tools');
  // R5: built-in Diff preview drawer opens side-by-side on wide panes and overlays at 720px with zero overflow.
  await shot('workbench-acp-diff-drawer-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    await panel.locator('[data-acp-process-files-link]').first().click();
    const drawer = panel.locator('[data-acp-diff-drawer]');
    await drawer.waitFor();
    await drawer.locator('[data-content="diff"]').first().waitFor();
  }, false, null, null, null, false, null, 'process-done');
  // R1/R7: expanded two-level stage `···` menu flips left near right edge without viewport clipping or overflow.
  await shot('workbench-acp-more-menu-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('更多终端操作', 'More terminal actions'), exact: true }).click();
    const rootMenu = page.locator('[data-workbench-menu="root"]');
    await rootMenu.waitFor();
    await expect.poll(async () => ((await rootMenu.boundingBox())?.x ?? -10000)).toBeGreaterThanOrEqual(4);
    await rootMenu.locator('[data-submenu-id="organize-and-view"]').click();
    const submenu = page.locator('[data-workbench-menu="submenu"][data-submenu-for="organize-and-view"]');
    await submenu.waitFor();
    await expect.poll(async () => ((await submenu.boundingBox())?.x ?? -10000)).toBeGreaterThanOrEqual(4);
    const rootBox = await rootMenu.boundingBox();
    const subBox = await submenu.boundingBox();
    const viewport = page.viewportSize();
    if (!rootBox || !subBox) throw new Error('Stage two-level menu box unavailable');
    if (rootBox.x < 4 || rootBox.x + rootBox.width > viewport.width - 4 || subBox.x < 4 || subBox.x + subBox.width > viewport.width - 4) {
      throw new Error('Stage two-level menu clipped horizontally: ' + JSON.stringify({ rootBox, subBox, viewport }));
    }
    if (subBox.y < 4 || subBox.y + subBox.height > viewport.height - 4) {
      throw new Error('Stage submenu clipped vertically: ' + JSON.stringify({ subBox, viewport }));
    }
    return { side: await submenu.getAttribute('data-submenu-side'), rootBox, subBox };
  }, false, null, null, null, false, null, 'conversation');
  // R6/R7: multi-hunk Diff drawer with Hunk navigation toolbar unclipped across 720px and 1360px.
  await shot('workbench-acp-diff-hunk-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    await panel.locator('[data-acp-process-files-link]').first().click();
    const drawer = panel.locator('[data-acp-diff-drawer]');
    await drawer.waitFor();
    const nav = drawer.locator('[data-diff-hunk-nav]');
    const counter = drawer.locator('[data-diff-hunk-counter]');
    await nav.waitFor();
    await expect(counter).toHaveText('1 / 3');
    await drawer.locator('[data-diff-hunk-next]').click();
    await expect(counter).toHaveText('2 / 3');
    const navBox = await nav.boundingBox();
    const viewport = page.viewportSize();
    if (!navBox || navBox.x < 0 || navBox.x + navBox.width > viewport.width + 1) {
      throw new Error('Diff Hunk navigation clipped: ' + JSON.stringify({ navBox, viewport }));
    }
    return { counter: (await counter.textContent()).trim(), navBox };
  }, false, null, null, null, false, null, 'diff-hunk');
  // Gap-closing gallery scenes (R1, R3, R4, R7, R9): hunk hover actions, expanded launcher
  // settings, inline edit-resend, context near-limit notice, and header auto-approve badge.
  await shot('workbench-acp-hunk-hover-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    await panel.locator('[data-acp-process-files-link]').first().click();
    const drawer = panel.locator('[data-acp-diff-drawer]');
    await drawer.waitFor();
    const net = drawer.locator('[data-acp-diff-net]');
    await net.waitFor();
    const firstHunk = net.locator('[data-diff-hunk-group]').first();
    await firstHunk.waitFor();
    await firstHunk.hover();
    const actions = firstHunk.locator('[data-diff-hunk-actions]');
    await expect(actions).toBeVisible();
    const box = await actions.boundingBox();
    const viewport = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > viewport.width + 1) {
      throw new Error('Diff hunk hover actions clipped: ' + JSON.stringify({ box, viewport }));
    }
    return { hunks: await net.locator('[data-diff-hunk-group]').count(), actionsBox: box };
  }, false, null, null, null, false, null, 'hunk-hover');
  await shot('workbench-acp-launch-settings-' + theme + '-' + width, theme, width, async (page) => {
    const launcher = page.locator('[data-workbench-launcher]');
    const newBtn = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
    await launcher.or(newBtn).first().waitFor();
    if (!(await launcher.isVisible())) await newBtn.click();
    await launcher.waitFor();
    const trigger = launcher.locator('[data-launcher-settings-trigger]');
    await trigger.waitFor();
    await trigger.click();
    const panel = launcher.locator('[data-launcher-settings-panel]');
    await expect(panel).toBeVisible();
    await panel.locator('[data-launcher-setting="model"]').selectOption('gpt-5-codex');
    await panel.locator('[data-launcher-setting="thought_level"]').selectOption('high');
    const box = await panel.boundingBox();
    const viewport = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > viewport.width + 1 || box.y < 0 || box.y + box.height > viewport.height + 1) {
      throw new Error('Launcher settings panel clipped: ' + JSON.stringify({ box, viewport }));
    }
    const overlap = await page.evaluate(() => {
      const p = document.querySelector('[data-launcher-settings-panel]')?.getBoundingClientRect();
      const input = document.querySelector('[data-launcher-input]')?.getBoundingClientRect();
      const submit = document.querySelector('[data-launcher-submit]')?.getBoundingClientRect();
      if (!p || !input || !submit) return null;
      const intersects = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
      return { hitsInput: intersects(p, input), hitsSubmit: intersects(p, submit) };
    });
    if (overlap && (overlap.hitsInput || overlap.hitsSubmit)) {
      throw new Error('Launcher settings panel occluded composer/submit: ' + JSON.stringify({ overlap, box, viewport }));
    }
    const scrollCheck = await panel.evaluate((node) => ({ scrollHeight: node.scrollHeight, clientHeight: node.clientHeight }));
    if (scrollCheck.scrollHeight > scrollCheck.clientHeight + 1) {
      throw new Error('Launcher settings panel clipped internally: ' + JSON.stringify({ scrollCheck, box, viewport }));
    }
    return { summary: (await trigger.textContent()).trim(), selects: await panel.locator('select').count(), box, overlap, scrollCheck };
  }, false, null, null, null, false, null, 'launch-settings');
  await shot('workbench-acp-edit-resend-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    const u2 = panel.locator('[data-item-id="u2"]');
    await u2.waitFor();
    await u2.hover();
    await u2.locator('[data-acp-edit-resend]').click();
    const editor = u2.locator('[data-acp-edit-input]');
    await expect(editor).toBeVisible();
    await editor.fill(copy('第二轮：改成按用户比例灰度，并保留总开关。', 'Turn 2: switch to percentage-based rollout and keep the master switch.'));
    const box = await editor.boundingBox();
    const viewport = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > viewport.width + 1) {
      throw new Error('Inline edit-resend input clipped: ' + JSON.stringify({ box, viewport }));
    }
    return { regenerateCount: await panel.locator('[data-acp-regenerate]').count(), box };
  }, false, null, null, null, false, null, 'edit-resend');
  // ADR-3 (R8): past the threshold the meter warns and a chip sits by the input; no full-width bar.
  await shot('workbench-acp-context-chip-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    const chip = panel.locator('[data-acp-context-chip]');
    await expect(chip).toBeVisible();
    await expect(panel.locator('[data-acp-context-popover]')).toHaveCount(0);
    const box = await chip.boundingBox();
    const viewport = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > viewport.width + 1) {
      throw new Error('Context chip clipped: ' + JSON.stringify({ box, viewport }));
    }
    return { chip: (await chip.textContent()).trim(), expanded: await chip.getAttribute('aria-expanded'), box };
  }, false, null, null, null, false, null, 'context-notice');
  // The chip opens a popover holding the two ways forward: compact, or a new session with a summary.
  await shot('workbench-acp-context-notice-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    const chip = panel.locator('[data-acp-context-chip]');
    await expect(chip).toBeVisible();
    await chip.click();
    const popover = panel.locator('[data-acp-context-popover]');
    await expect(popover).toBeVisible();
    await expect(popover.locator('[data-acp-context-compact]')).toBeVisible();
    await expect(popover.locator('[data-acp-context-summary]')).toBeVisible();
    const box = await popover.boundingBox();
    const viewport = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > viewport.width + 1 || box.y < 0 || box.y + box.height > viewport.height + 1) {
      throw new Error('Context popover clipped: ' + JSON.stringify({ box, viewport }));
    }
    return { text: (await popover.textContent()).replace(/\s+/g, ' ').trim(), expanded: await chip.getAttribute('aria-expanded'), box };
  }, false, null, null, null, false, null, 'context-notice');
  // ADR-8 (R11): a worktree file the host cannot read shows one error card with the host's reason,
  // the path and the follow-up actions, inside the changes drawer.
  await shot('workbench-acp-diff-error-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    await page.locator('[data-tool="inspector"]:visible').first().click();
    const inspector = panel.locator('[data-acp-inspector]');
    await inspector.waitFor();
    await inspector.locator('[data-acp-inspector-tab="changes"]').click();
    // The conversation's own edits are listed first; the unreadable file is in the worktree scope.
    const worktreeScope = inspector.locator('[data-acp-inspector-files-scope="worktree"]');
    if (await worktreeScope.isVisible().catch(() => false)) await worktreeScope.click();
    await inspector.locator(`[data-acp-inspector-file="${acpDiffMissing}"]`).click();
    const card = inspector.locator('[data-acp-diff-drawer] [data-acp-diff-error-card]');
    await expect(card).toBeVisible();
    await expect(card.locator('[data-acp-diff-error-retry]')).toBeVisible();
    await expect(card.locator('[data-acp-diff-error-copy]')).toBeVisible();
    const box = await card.boundingBox();
    const viewport = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > viewport.width + 1) {
      throw new Error('Diff error card clipped: ' + JSON.stringify({ box, viewport }));
    }
    return {
      reason: (await card.locator('[data-acp-diff-error-reason]').textContent()).trim(),
      path: (await card.locator('[data-acp-diff-error-path]').textContent()).trim(),
      box,
    };
  }, false, null, null, null, false, null, 'diff-error');
  await shot('workbench-acp-auto-approve-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    const badge = stage.locator('[data-acp-auto-approve-badge]');
    await expect(badge).toBeVisible();
    const ruleRow = panel.locator('[data-code="rule_allowed"]');
    await ruleRow.waitFor();
    await ruleRow.getByRole('button').first().click();
    await expect(ruleRow.locator('[data-auto-approve-basis]')).toBeVisible();
    const badgeBox = await badge.boundingBox();
    const viewport = page.viewportSize();
    if (!badgeBox || badgeBox.x < 0 || badgeBox.x + badgeBox.width > viewport.width + 1) {
      throw new Error('Auto-approve header badge clipped: ' + JSON.stringify({ badgeBox, viewport }));
    }
    return { badge: (await badge.textContent()).trim(), basis: (await ruleRow.locator('[data-auto-approve-basis]').textContent()).trim(), badgeBox };
  }, false, null, null, null, false, null, 'auto-approve');
  // R5/R7: concurrent one-time tool permissions batch approval bar unclipped across 720px and 1360px.
  await shot('workbench-acp-batch-approval-' + theme + '-' + width, theme, width, async (page) => {
    const panel = page.locator('[data-acp="true"][data-pane-session="acp1"]');
    const batchBar = panel.locator('[data-acp-batch-bar]');
    await batchBar.waitFor();
    await expect(batchBar).toHaveAttribute('data-batch-count', '3');
    const allowBtn = batchBar.locator('[data-acp-batch-allow]');
    const rejectBtn = batchBar.locator('[data-acp-batch-reject]');
    await allowBtn.waitFor();
    await rejectBtn.waitFor();
    const barBox = await batchBar.boundingBox();
    const viewport = page.viewportSize();
    if (!barBox || barBox.x < 0 || barBox.x + barBox.width > viewport.width + 1) {
      throw new Error('Batch approval bar clipped: ' + JSON.stringify({ barBox, viewport }));
    }
    return {
      count: await batchBar.getAttribute('data-batch-count'),
      allow: (await allowBtn.textContent()).trim(),
      reject: (await rejectBtn.textContent()).trim(),
      barBox,
    };
  }, false, null, null, null, false, null, 'batch-approval');
  // The conversation keeps its composer and message order at the narrowest supported width.
  if (width <= 720) await shot('workbench-acp-narrow-' + theme + '-' + width, theme, width, null, false, null, null, null, false, null, 'conversation');
  if (width <= 720) await shot('workbench-acp-narrow-switcher-' + theme + '-' + width, theme, width, async (page) => {
    await page.locator('[data-narrow-session-trigger]').click();
    await page.locator('[data-narrow-session-popover]').waitFor();
  }, false, null, null, null, false, null, 'split');
  if (width >= 1360) await shot('workbench-acp-slim-' + theme + '-' + width, theme, width, async (page) => {
    await page.getByRole('button', { name: copy('折叠侧栏', 'Collapse sidebar'), exact: true }).click();
    await expect(page.locator('.shell')).toHaveAttribute('data-sidebar-collapsed', 'true');
  }, false, null, null, null, false, null, 'conversation');
  // The input and session controls: selectors (folded into "⋯" when narrow), the `/`
  // menu, an attached image with the `@` file menu, the login panel, a form and history.
  const acpPanel = (page) => page.locator('[data-acp="true"][data-pane-session="acp1"]');
  const acpInput = (page) => acpPanel(page).getByRole('combobox', { name: copy('给 Codex 的消息', 'Message to Codex'), exact: true });
  await shot('workbench-endpoint-source-' + theme + '-' + width, theme, width, async (page) => {
    const launcher = page.locator('[data-workbench-launcher]');
    const newBtn = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
    await launcher.or(newBtn).first().waitFor();
    if (!(await launcher.isVisible())) await newBtn.click();
    await launcher.waitFor();
    await launcher.locator('[data-launcher-advanced]').click();
    const drawer = launcher.locator('[data-launcher-advanced-drawer]');
    await drawer.locator('#adv-tab-protocol').click();
    await drawer.locator('[data-endpoint-option="endpoint-1"]').click();
    await drawer.locator('[data-endpoint-source-hint]').waitFor();
  }, false, null, null, null, false, null, 'conversation');
  await shot('workbench-acp-composer-' + theme + '-' + width, theme, width, async (page) => {
    if (width <= 720) {
      await acpPanel(page).getByRole('button', { name: copy('会话设置', 'Session settings'), exact: true }).click();
      await acpPanel(page).getByRole('group', { name: copy('会话设置', 'Session settings'), exact: true }).waitFor();
    }
  }, false, null, null, null, false, null, 'composer');
  // 显示设置 for a conversation (R16): the panel names the kind of session it describes,
  // states that 光标闪烁 belongs to terminals, and offers the size the reply and the
  // draft share — one preference, applied live without reopening the session.
  await shot('workbench-acp-display-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('更多终端操作', 'More terminal actions'), exact: true }).click();
    await page.locator('[data-workbench-menu="root"] [data-submenu-id="organize-and-view"]').click();
    await page.locator('[data-workbench-menu="submenu"][data-submenu-for="organize-and-view"]').getByRole('menuitem', { name: copy('阅读与终端外观', 'Reading & terminal display'), exact: true }).click();
    await page.getByRole('dialog', { name: copy('会话显示', 'Conversation appearance') }).waitFor();
  }, false, null, null, null, false, null, 'conversation');
  await shot('workbench-acp-slash-' + theme + '-' + width, theme, width, async (page) => {
    await acpInput(page).click();
    await acpInput(page).pressSequentially('/');
    await acpPanel(page).locator('[data-acp-menu="commands"]').waitFor();
  }, false, null, null, null, false, null, 'composer');
  await shot('workbench-acp-attach-' + theme + '-' + width, theme, width, async (page) => {
    const input = acpInput(page);
    await input.click();
    await input.evaluate((node) => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(png), (char) => char.charCodeAt(0))], 'toolbar.png', { type: 'image/png' }));
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    await acpPanel(page).locator('[data-attachment="image"]').waitFor();
    await input.pressSequentially(copy('对照截图检查 @Sess', 'Compare with the screenshot @Sess'));
    await acpPanel(page).locator('[data-acp-menu="files"] [role="option"]').first().waitFor();
  }, false, null, null, null, false, null, 'composer');
  // A desktop drop delivers paths: the image is read by the host and previewed like a
  // pasted one, a text file becomes a file chip, and a slow read shows as reading. A
  // native drop needs the desktop webview, so this scene uses the Windows frame.
  await shot('workbench-acp-drop-' + theme + '-' + width, theme, width, async (page) => {
    await acpPanel(page).waitFor();
    const box = await acpPanel(page).boundingBox();
    await page.evaluate((point) => window.__drop(['C:/Projects/cliora/docs/toolbar.png', 'C:/Projects/cliora/notes.md', 'C:/Projects/cliora/docs/reading-layout.png'], point),
      { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await acpPanel(page).locator('[data-attachment="image"]').waitFor();
    await acpPanel(page).locator('[data-attachment="reading"]').waitFor();
  }, false, null, null, null, false, 'windows', 'composer');
  // The queue (R11): prompts typed while a turn works wait above the input card, the one
  // sent with Ctrl+Enter first ("next after stop"); a failed turn pauses the queue until
  // "continue sending"; prompts still queued when the conversation ends stay readable.
  const queuePrompts = async (page, texts) => {
    const input = acpInput(page);
    await acpPanel(page).locator('[data-acp-composer]').waitFor();
    for (const text of texts) {
      await input.fill(text);
      await input.press('Enter');
    }
    await acpPanel(page).locator('[data-acp-queue-item]').nth(texts.length - 1).waitFor();
  };
  await shot('workbench-acp-queue-' + theme + '-' + width, theme, width, async (page) => {
    await queuePrompts(page, [copy('构建通过后，把 R13 的验收也补进测试计划。', 'Once the build passes, add the R13 acceptance to the test plan.'), copy('顺便检查一下 720px 下的输入卡。', 'Also check the input card at 720px.')]);
    await acpInput(page).fill(copy('先停一下，R13 的编号写错了，应当是 R12。', 'Stop for a moment: R13 is misnumbered, it should be R12.'));
    await acpInput(page).press('ControlOrMeta+Enter');
    await acpPanel(page).locator('[data-acp-queue-item][data-immediate]').waitFor();
  }, false, null, null, null, false, null, 'queue');
  await shot('workbench-acp-queue-paused-' + theme + '-' + width, theme, width, async (page) => {
    await queuePrompts(page, [copy('构建通过后，把 R13 的验收也补进测试计划。', 'Once the build passes, add the R13 acceptance to the test plan.')]);
    await page.evaluate(() => window.__acpPush({ state: 'ready', lastTurnReason: 'failed' }, [{ kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'failed' }]));
    await acpPanel(page).locator('[data-acp-queue-paused]').waitFor();
    // The failed turn sent nothing: the entry waits until "continue sending".
    const prompts = await page.evaluate(() => window.__acpLog.prompts.length);
    if (prompts) throw new Error('A failed turn must not send the queue: ' + prompts);
    return { state: 'queue-paused', prompts, actions: await actionableButtons(acpPanel(page).locator('[data-acp-queue]'), 'A paused queue') };
  }, false, null, null, null, false, null, 'queue');
  await shot('workbench-acp-queue-unsent-' + theme + '-' + width, theme, width, async (page) => {
    await queuePrompts(page, [copy('构建通过后，把 R13 的验收也补进测试计划。', 'Once the build passes, add the R13 acceptance to the test plan.'), copy('顺便检查一下 720px 下的输入卡。', 'Also check the input card at 720px.')]);
    await page.evaluate(() => window.__acpPush({ state: 'closed', endReason: 'exited' }));
    await acpPanel(page).locator('[data-acp-unsent]').waitFor();
    await acpPanel(page).locator('[data-acp-ended]').waitFor();
    return {
      state: 'queue-unsent',
      unsent: await acpPanel(page).locator('[data-acp-unsent]').getByRole('button').count(),
      actions: await actionableButtons(acpPanel(page).locator('[data-acp-unsent], [data-acp-ended]'), 'A conversation that ended with prompts queued'),
    };
  }, false, null, null, null, false, null, 'queue');
  // A draft typed before the conversation ended is not lost with the input card: the ended
  // bar says what it still holds, and the one action that needs no live session can copy it.
  await shot('workbench-acp-ended-draft-' + theme + '-' + width, theme, width, async (page) => {
    await acpPanel(page).locator('[data-acp-composer]').waitFor();
    await acpInput(page).fill(copy('还没发出去：把 720px 下的输入卡也截一张。', 'Not sent yet: also capture the input card at 720px.'));
    await page.evaluate(() => window.__acpPush({ state: 'closed', endReason: 'exited' }));
    const draft = acpPanel(page).locator('[data-acp-ended-draft]');
    await draft.waitFor();
    return {
      state: 'ended-draft',
      draft: (await draft.textContent()).replace(/\s+/g, ' ').trim().slice(0, 80),
      actions: await actionableButtons(acpPanel(page).locator('[data-acp-ended]'), 'A conversation that ended with a draft'),
    };
  }, false, null, null, null, false, null, 'composer');
  // Pictures in the person's messages (R12): a sent pasted PNG and a dropped photo.jpg
  // as thumbnails; the earlier, replayed message has no picture data and shows a named
  // placeholder instead of the media type.
  await shot('workbench-acp-images-' + theme + '-' + width, theme, width, async (page) => {
    const input = acpInput(page);
    await acpPanel(page).locator('[data-acp-image-placeholder]').waitFor();
    await input.click();
    await input.evaluate((node) => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
      const pasted = new DataTransfer();
      pasted.items.add(new File([bytes], '', { type: 'image/png' }));
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: pasted, bubbles: true, cancelable: true }));
      const dropped = new DataTransfer();
      dropped.items.add(new File([bytes], 'photo.jpg', { type: 'image/jpeg' }));
      node.dispatchEvent(new DragEvent('dragover', { dataTransfer: dropped, bubbles: true, cancelable: true }));
      node.dispatchEvent(new DragEvent('drop', { dataTransfer: dropped, bubbles: true, cancelable: true }));
    });
    await acpPanel(page).locator('[data-attachment="image"]').nth(1).waitFor();
    await input.fill(copy('这两张是改完后的效果，对比一下。', 'These two show the result; compare them.'));
    await input.press('Enter');
    await acpPanel(page).locator('[data-attachment="image"]').first().waitFor({ state: 'detached' });
    await page.evaluate((text) => window.__acpPush({ state: 'running' }, [{ kind: 'message', id: 'turn-2-user', role: 'user', text, truncated: false, turnId: 'turn-2', subagent: null,
      attachments: [{ type: 'image', name: 'image/png', delivery: null }, { type: 'image', name: 'image/jpeg', delivery: null }] }]), copy('这两张是改完后的效果，对比一下。', 'These two show the result; compare them.'));
    const thumbs = acpPanel(page).locator('[data-item-id="turn-2-user"] [data-acp-image-thumb] img');
    await thumbs.nth(1).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-acp-image-thumb] img')].every((node) => node.complete && node.naturalWidth > 0));
  }, false, null, null, null, false, null, 'images');
  await shot('workbench-acp-login-' + theme + '-' + width, theme, width, async (page) => {
    const auth = acpPanel(page).locator('[data-acp-auth]');
    await auth.waitFor();
    return { state: 'login', actions: await actionableButtons(auth, 'A conversation that needs a login') };
  }, false, null, null, null, false, null, 'login');
  await shot('workbench-acp-form-' + theme + '-' + width, theme, width, async (page) => {
    const form = acpPanel(page).locator('[data-card="elicitation"]');
    await form.waitFor();
    await form.getByRole('button', { name: copy('提交', 'Submit'), exact: true }).click();
    await form.getByRole('alert').first().waitFor();
    await form.scrollIntoViewIfNeeded();
  }, false, null, null, null, false, null, 'form');
  // History opens from the pane's "⋯" menu; the conversation itself has no entry for it.
  const openAcpHistory = async (page) => {
    await acpPanel(page).locator('[data-acp-composer]').waitFor();
    await page.getByRole('button', { name: copy('更多终端操作', 'More terminal actions') }).click();
    await page.getByRole('menuitem', { name: copy('历史会话…', 'Session history…'), exact: true }).click();
  };
  await shot('workbench-acp-history-' + theme + '-' + width, theme, width, async (page) => {
    await openAcpHistory(page);
    await page.locator('[data-acp-history] [data-native-id]').first().waitFor();
  }, false, null, null, null, false, null, 'composer');
  // An agent without session listing: the reason, and a new conversation instead.
  await shot('workbench-acp-history-unsupported-' + theme + '-' + width, theme, width, async (page) => {
    await openAcpHistory(page);
    await page.locator('[data-acp-history-unsupported]').waitFor();
  }, false, null, null, null, false, null, 'conversation');
  /** The compact menu at 720px, then the model list from it; a wide pane opens the same
   *  list straight from its own button. */
  const openAcpSettingList = async (page) => {
    const panel = acpPanel(page);
    if (width <= 720) {
      await panel.getByRole('button', { name: copy('会话设置', 'Session settings'), exact: true }).click();
      await panel.getByRole('group', { name: copy('会话设置', 'Session settings'), exact: true }).waitFor();
    }
    await panel.getByRole('button', { name: copy('模型', 'Model'), exact: true }).click();
    const picker = panel.locator('[data-acp-picker="config:model"]');
    const list = panel.getByRole('listbox', { name: copy('模型', 'Model'), exact: true });
    await picker.waitFor();
    await list.getByRole('option').first().waitFor();
    return { picker, list };
  };
  // R19, closed: the value buttons the pane shows at rest. What the old control was is the
  // reproduction — a system <select>, whose highlight and popup the page cannot theme; the
  // fixed state is the app's own buttons and list, so this scene counts the selects and
  // reads the part of each name a narrow button keeps.
  await shot('workbench-acp-settings-closed-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    await panel.locator('[data-acp-settings]').waitFor();
    const observation = await panel.evaluate((node) => {
      const root = node.querySelector('[data-acp-settings]');
      const triggers = [...root.querySelectorAll('button[data-setting]')].map((button) => ({
        setting: button.getAttribute('data-setting'),
        value: button.getAttribute('data-value'),
        shown: button.querySelector('span')?.textContent?.trim() ?? '',
        full: button.getAttribute('title'),
      }));
      const summary = root.querySelector('[data-summary]');
      return {
        shape: root.getAttribute('data-acp-settings'),
        systemSelects: node.querySelectorAll('select').length,
        triggers,
        summary: summary ? { label: summary.getAttribute('aria-label'), title: summary.getAttribute('title'), text: summary.textContent.trim() } : null,
      };
    });
    if (observation.systemSelects) throw new Error('A selector fell back to a system select: ' + JSON.stringify(observation));
    if (width > 720 && observation.triggers.length < 2) throw new Error('A wide pane shows its selectors inline: ' + JSON.stringify(observation));
    if (width <= 720 && !observation.summary) throw new Error('A narrow pane folds the selectors into one named menu: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'settings');
  // R19, the folded menu (720px): one named button, and the rows it opens.
  if (width <= 720) await shot('workbench-acp-settings-menu-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const root = panel.locator('[data-acp-settings="menu"]');
    await root.waitFor();
    const more = panel.getByRole('button', { name: copy('会话设置', 'Session settings'), exact: true });
    await more.click();
    const menu = panel.getByRole('group', { name: copy('会话设置', 'Session settings'), exact: true });
    await menu.waitFor();
    const rows = [...new Set(await menu.locator('[data-setting]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-setting'))))];
    if (rows.length < 3) throw new Error('The menu names every setting: ' + JSON.stringify(rows));
    return { expanded: await more.getAttribute('aria-expanded'), shape: await root.getAttribute('data-acp-settings'), rows, summary: await more.getAttribute('aria-label') };
  }, false, null, null, null, false, null, 'settings');
  // R19, open: twenty models in four supplier groups, the current one marked, a filter, and
  // a list that is placed inside the window and scrolls in its own room instead of leaving it.
  await shot('workbench-acp-settings-open-' + theme + '-' + width, theme, width, async (page) => {
    const { picker, list } = await openAcpSettingList(page);
    await list.getByRole('option').nth(19).waitFor();
    const observation = await picker.evaluate((node) => {
      const list = node.querySelector('[role="listbox"]');
      const box = node.getBoundingClientRect();
      const options = [...node.querySelectorAll('[role="option"]')];
      return {
        placement: node.getAttribute('data-placement'),
        options: options.length,
        groups: [...node.querySelectorAll('p[role="presentation"]')].map((item) => item.textContent.trim()),
        current: options.filter((option) => option.getAttribute('aria-selected') === 'true').map((option) => option.textContent.trim()),
        filterable: !!node.querySelector('input[role="combobox"]'),
        maxHeight: node.style.maxHeight,
        insideWindow: box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth + 1 && box.bottom <= window.innerHeight + 1,
        box: { width: Math.round(box.width), height: Math.round(box.height) },
        scrolls: list.scrollHeight > list.clientHeight + 1,
        systemSelects: document.querySelectorAll('[data-acp="true"] select').length,
      };
    });
    if (observation.options !== 20) throw new Error('The list holds every declared model: ' + JSON.stringify(observation));
    if (observation.groups.length !== 4) throw new Error('The list groups by the declared supplier: ' + JSON.stringify(observation.groups));
    if (observation.current.length !== 1) throw new Error('Exactly one option is marked current: ' + JSON.stringify(observation.current));
    if (!observation.filterable) throw new Error('Twenty options come with a filter');
    if (!observation.insideWindow) throw new Error('The list must stay inside the window: ' + JSON.stringify(observation));
    if (!observation.scrolls) throw new Error('Twenty options must scroll inside their own room: ' + JSON.stringify(observation));
    if (observation.systemSelects) throw new Error('The list is not a system select: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'settings');
  // R19, filtered: typing narrows at once and marks what matched; a name that matches
  // nothing says so, and the filter itself is where the text goes.
  await shot('workbench-acp-settings-filter-' + theme + '-' + width, theme, width, async (page) => {
    const { picker, list } = await openAcpSettingList(page);
    const filter = picker.getByRole('combobox', { name: copy('筛选模型', 'Filter Model'), exact: true });
    await filter.fill('son');
    const sonnet = list.getByRole('option').filter({ hasText: 'Claude Sonnet 4.5' });
    await sonnet.waitFor();
    const observation = {
      filtered: await list.getByRole('option').count(),
      mark: await sonnet.locator('mark').textContent(),
      empty: '',
    };
    await filter.fill('zzz');
    const empty = picker.getByRole('status');
    await empty.waitFor();
    observation.empty = (await empty.textContent()).trim();
    // Back to the match for the picture: the mark is the state worth reviewing.
    await filter.fill('son');
    await sonnet.waitFor();
    if (observation.filtered !== 1 || observation.mark !== 'Son') throw new Error('The filter narrows to one marked row: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'settings');
  // R20: the `@` list answers as it is typed — folders to walk and files to attach, with the
  // typed characters marked. The list is the app's own, above the input and inside the pane.
  const acpFileMenu = async (page, text) => {
    const input = acpInput(page);
    await acpPanel(page).locator('[data-acp-composer]').waitFor();
    await input.click();
    await input.fill(text);
    const menu = acpPanel(page).locator('[data-acp-menu="files"]');
    await menu.waitFor();
    return menu;
  };
  const acpFileRows = (menu) => menu.evaluate((node) => ({
    rows: [...node.querySelectorAll('[role="option"]')].map((row) => ({
      label: row.textContent.trim(), kind: row.getAttribute('data-mention-kind'), path: row.getAttribute('data-mention-path'),
      title: row.getAttribute('title'),
      mark: row.querySelector('mark')?.textContent ?? null,
    })),
    head: node.querySelector('p')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    systemSelects: document.querySelectorAll('[data-acp="true"] select').length,
  }));
  await shot('workbench-acp-files-match-' + theme + '-' + width, theme, width, async (page) => {
    const menu = await acpFileMenu(page, '看看 @src/li');
    await menu.getByRole('option').first().waitFor();
    const observation = await acpFileRows(menu);
    if (!observation.rows.some((row) => row.kind === 'directory') || !observation.rows.some((row) => row.kind === 'file')) {
      throw new Error('Files and folders are told apart: ' + JSON.stringify(observation.rows));
    }
    if (!observation.rows.some((row) => row.mark)) throw new Error('The typed characters are marked: ' + JSON.stringify(observation.rows));
    // ADR-7: rows carry their path in data-mention-path; a native title tooltip would cover the preview.
    if (observation.rows.some((row) => !row.path || row.title !== null)) throw new Error('Rows expose data-mention-path and no title: ' + JSON.stringify(observation.rows));
    return observation;
  }, false, null, null, null, false, null, 'files');
  // R20: no match is a state with a way forward, and the draft it was typed into stays put.
  await shot('workbench-acp-files-empty-' + theme + '-' + width, theme, width, async (page) => {
    const menu = await acpFileMenu(page, '看看 @zzzz');
    const empty = menu.locator('[data-acp-files-empty]');
    await empty.waitFor();
    const observation = { text: (await empty.textContent()).replace(/\s+/g, ' ').trim(), draft: await acpInput(page).inputValue() };
    if (!observation.text) throw new Error('The empty list says why it is empty');
    if (!observation.draft.includes('@zzzz')) throw new Error('A failed lookup keeps the draft: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'files');
  // R20: a host that only listed part of a large directory says so, in the head and in the
  // empty row, instead of pretending the directory holds nothing.
  await shot('workbench-acp-files-truncated-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__acpFiles.truncated = true; });
    const menu = await acpFileMenu(page, '看看 @src/zzzz');
    const empty = menu.locator('[data-acp-files-empty]');
    await empty.waitFor();
    const observation = await acpFileRows(menu);
    observation.empty = (await empty.textContent()).replace(/\s+/g, ' ').trim();
    if (!observation.head.includes(copy('文件较多', 'Many files')) || !observation.empty.includes(copy('文件较多', 'Many files'))) {
      throw new Error('A cut-short listing says it listed only part: ' + JSON.stringify(observation));
    }
    return observation;
  }, false, null, null, null, false, null, 'files');
  // R20, reproduced then fixed: a read that fails (the case the report showed as a list that
  // simply stayed empty) names the reason and offers a retry that keeps the query.
  await shot('workbench-acp-files-failed-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__acpFiles.fail = '目录不可读：权限不足'; });
    const menu = await acpFileMenu(page, '看看 @src/main');
    const alert = menu.getByRole('alert');
    await alert.waitFor();
    const retry = menu.getByRole('button', { name: copy('重试', 'Retry'), exact: true });
    await retry.waitFor();
    const observation = { alert: (await alert.textContent()).replace(/\s+/g, ' ').trim(), retry: (await retry.textContent()).trim(), draft: await acpInput(page).inputValue(), rows: await menu.getByRole('option').count() };
    if (observation.rows) throw new Error('A failed read lists nothing rather than stale rows: ' + JSON.stringify(observation));
    if (!observation.draft.includes('@src/main')) throw new Error('The failed read keeps the query it was retrying: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'files');
  await shot('workbench-acp-files-retried-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__acpFiles.fail = '目录不可读：权限不足'; });
    const menu = await acpFileMenu(page, '看看 @src/main');
    const retry = menu.getByRole('button', { name: copy('重试', 'Retry'), exact: true });
    await retry.waitFor();
    // The host recovers, and the same retry button reads the list again.
    await page.evaluate(() => { window.__acpFiles.fail = null; });
    await retry.click();
    await menu.getByRole('option').first().waitFor();
    const observation = await acpFileRows(menu);
    observation.draft = await acpInput(page).inputValue();
    observation.reads = await page.evaluate(() => window.__acpLog.fileQueries.length);
    if (!observation.rows.length) throw new Error('The retry lists what the read now returns: ' + JSON.stringify(observation));
    if (!observation.draft.includes('@src/main')) throw new Error('The retry keeps the query: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'files');
  // R20: a chosen file syncs with its draft `@` reference, while a typed unattached `@path`
  // appears as a removable reference chip below the tray.
  await shot('workbench-acp-reference-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const input = acpInput(page);
    const menu = await acpFileMenu(page, '看看 @src/li');
    await menu.getByRole('option', { name: 'src/lib/native.ts', exact: true }).click();
    await panel.locator('[data-attachment="file"]').waitFor();
    await input.fill('看看 @src/lib/native.ts 与 @README.md ');
    const chip = panel.locator('[data-acp-references] [data-reference]').first();
    await chip.waitFor();
    const observation = {
      draft: await input.inputValue(),
      attachments: await panel.locator('[data-attachment="file"]').count(),
      chips: await panel.locator('[data-acp-references] [data-reference]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-reference'))),
      remove: await chip.getByRole('button').getAttribute('aria-label'),
    };
    if (observation.attachments !== 1) throw new Error('The chosen file stays attached: ' + JSON.stringify(observation));
    if (!observation.remove.includes('README.md')) throw new Error('The loose reference chip names the file it removes: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'files');
  // R20: a prompt typed while the turn runs waits in one ordered list, and every entry can be
  // moved, edited, deleted or sent now; the first and last entries say where they cannot go.
  await shot('workbench-acp-queue-actions-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const input = acpInput(page);
    await panel.locator('[data-acp-composer]').waitFor();
    for (const text of ['第一件：把间距改成令牌。', '第二件：补一条样式检查。', '第三件：整理截图。']) {
      await input.fill(text);
      await input.press('Enter');
    }
    const queue = panel.locator('[data-acp-queue]');
    await queue.locator('[data-acp-queue-item]').nth(2).waitFor();
    const observation = await queue.evaluate((node) => ({
      hint: node.querySelector('[data-acp-queue-hint]')?.textContent?.trim() ?? '',
      items: [...node.querySelectorAll('[data-acp-queue-item]')].map((item) => ({
        text: item.querySelector('[title]')?.getAttribute('title') ?? '',
        actions: [...item.querySelectorAll('button')].map((button) => ({ name: button.getAttribute('aria-label') ?? '', disabled: button.disabled })),
      })),
    }));
    if (observation.items.length !== 3) throw new Error('Every queued prompt keeps its own row: ' + JSON.stringify(observation));
    for (const item of observation.items) {
      const names = item.actions.map((action) => action.name).join(' | ');
      for (const verb of [copy('编辑：', 'Edit: '), copy('立即发送：', 'Send now: '), copy('删除：', 'Delete: ')]) {
        if (!names.includes(verb)) throw new Error('A queue row offers ' + verb + ': ' + names);
      }
      if (item.actions.length !== 3) throw new Error('A queue row keeps exactly 3 compact actions: ' + names);
    }
    return observation;
  }, false, null, null, null, false, null, 'queue');
  // R20: "send now" stops the running turn and sends that one entry; the rest stay queued.
  await shot('workbench-acp-queue-remaining-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const input = acpInput(page);
    await panel.locator('[data-acp-composer]').waitFor();
    for (const text of ['先补样式检查。', '这条要立刻发送。']) {
      await input.fill(text);
      await input.press('Enter');
    }
    const queue = panel.locator('[data-acp-queue]');
    await queue.locator('[data-acp-queue-item]').nth(1).waitFor();
    await queue.getByRole('button', { name: copy('立即发送：这条要立刻发送。', 'Send now: 这条要立刻发送。'), exact: true }).click();
    await page.waitForFunction(() => (window.__acpLog?.cancels ?? []).length > 0);
    // The stopped turn ends: exactly the marked entry goes out, once.
    await page.evaluate(() => window.__acpPush({ state: 'ready', lastTurnReason: 'cancelled' }, [{ kind: 'turn', id: 'turn-1-end', turnId: 'turn-1', reason: 'cancelled' }]));
    await page.waitForFunction(() => (window.__acpLog?.prompts ?? []).length > 0);
    // The host drops the sent entry in the same snapshot; wait for the list to show it.
    await expect(queue.locator('[data-acp-queue-item]')).toHaveCount(1);
    const observation = {
      prompts: await page.evaluate(() => window.__acpLog.prompts.map(([, text]) => text)),
      waiting: await queue.locator('[data-acp-queue-item]').evaluateAll((nodes) => nodes.map((node) => node.querySelector('[title]')?.getAttribute('title') ?? '')),
      hint: await queue.locator('[data-acp-queue-hint]').textContent(),
    };
    if (observation.prompts.length !== 1 || observation.prompts[0] !== '这条要立刻发送。') throw new Error('Only the marked entry is sent: ' + JSON.stringify(observation));
    if (observation.waiting.length !== 1 || observation.waiting[0] !== '先补样式检查。') throw new Error('The rest stay queued: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'queue');
  // R20: Stop and Send are one target — the same width, height and place in the card — so the
  // button does not have to be recognised by its icon. Both are measured on one page.
  await shot('workbench-acp-primary-size-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const primary = panel.locator('[data-acp-primary]');
    await primary.waitFor();
    const stop = await primary.locator('button').first().boundingBox();
    const stopPhase = await primary.getAttribute('data-phase');
    await page.evaluate(() => window.__acpSessionState('acp1', { state: 'ready', pending: [], lastTurnReason: 'end_turn' }));
    await expect(primary).toHaveAttribute('data-phase', 'idle');
    const send = await primary.locator('button').first().boundingBox();
    // Back to the working turn for the picture: the pair was measured, not posed.
    await page.evaluate(() => window.__acpSessionState('acp1', { state: 'running', pending: [], lastTurnReason: '' }));
    await expect(primary).toHaveAttribute('data-phase', 'output');
    const same = Math.abs(stop.height - send.height) <= 1 && Math.abs(stop.width - send.width) <= 2;
    if (!same || Math.abs(stop.x - send.x) > 2) throw new Error('Stop and Send must be one target: ' + JSON.stringify({ stop, send }));
    return { stop: { w: Math.round(stop.width), h: Math.round(stop.height) }, send: { w: Math.round(send.width), h: Math.round(send.height) }, stopPhase, same };
  }, false, null, null, null, false, null, 'queue');
  // R21: a history read that is slow shows list-shaped placeholder rows, names the agent and
  // the host it is reading from, and can be given up on. The reproduced problem was a dialog
  // that only said "正在读取…" and jumped to a full list when the answer landed.
  await shot('workbench-acp-history-reading-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__acpHistory.hold = true; });
    await openAcpHistory(page);
    const dialog = page.getByRole('dialog', { name: copy('Codex 的历史会话', 'Codex session history') });
    const reading = dialog.locator('[data-acp-history-reading]');
    await reading.waitFor();
    const rows = dialog.locator('[data-acp-history-skeleton] li');
    await rows.first().waitFor();
    const observation = {
      note: (await reading.textContent()).replace(/\s+/g, ' ').trim(),
      rows: await rows.count(),
      cancel: (await reading.getByRole('button', { name: copy('取消读取', 'Cancel reading'), exact: true }).textContent()).trim(),
      listReady: await dialog.locator('[data-native-id]').count(),
      conversationState: await acpPanel(page).locator('[data-acp-state]').getAttribute('data-acp-state'),
    };
    if (observation.rows < 3) throw new Error('Reading shows rows shaped like the list that is coming: ' + JSON.stringify(observation));
    if (observation.listReady) throw new Error('A held read shows no rows yet: ' + JSON.stringify(observation));
    if (!observation.note.includes('Codex') || !observation.note.includes(copy('本机', 'this machine'))) throw new Error('The read names the agent and the host: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'history');
  // R21: giving up on a slow read leaves the conversation alone, and the late answer is dropped.
  await shot('workbench-acp-history-cancelled-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__acpHistory.hold = true; });
    await openAcpHistory(page);
    const dialog = page.getByRole('dialog', { name: copy('Codex 的历史会话', 'Codex session history') });
    const reading = dialog.locator('[data-acp-history-reading]');
    await reading.waitFor();
    await reading.getByRole('button', { name: copy('取消读取', 'Cancel reading'), exact: true }).click();
    const cancelled = dialog.locator('[data-acp-history-cancelled]');
    await cancelled.waitFor();
    await page.evaluate(() => window.__acpReleaseHistory());
    const observation = {
      note: (await cancelled.textContent()).replace(/\s+/g, ' ').trim(),
      rows: await dialog.locator('[data-native-id]').count(),
      retry: (await cancelled.getByRole('button', { name: copy('重试', 'Retry'), exact: true }).textContent()).trim(),
      conversationState: await acpPanel(page).locator('[data-acp-state]').getAttribute('data-acp-state'),
    };
    if (observation.rows) throw new Error('The late answer must not fill a cancelled dialog: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'history');
  // R21: a read that fails names the reason and offers the same retry, without closing.
  await shot('workbench-acp-history-failed-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__acpHistory.hold = true; });
    await openAcpHistory(page);
    const dialog = page.getByRole('dialog', { name: copy('Codex 的历史会话', 'Codex session history') });
    await dialog.locator('[data-acp-history-reading]').waitFor();
    await page.evaluate(() => window.__acpReleaseHistory('读取本机会话超时'));
    const alert = dialog.getByRole('alert');
    await alert.waitFor();
    const observation = { alert: (await alert.textContent()).replace(/\s+/g, ' ').trim(), retry: (await alert.getByRole('button', { name: copy('重试', 'Retry'), exact: true }).textContent()).trim() };
    if (!observation.alert.includes('读取本机会话超时')) throw new Error('The failure keeps the host\'s reason: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'history');
  // R21: the one-shot restore note reads with the conversation, above the input card — and
  // the next state shows it gone once the conversation moves on, so it is not a fixture of
  // the composer.
  await shot('workbench-acp-resume-note-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const note = panel.locator('[data-resume="loaded"]');
    await note.waitFor();
    const noteBox = await note.boundingBox();
    const cardBox = await panel.locator('[data-acp-composer-card]').boundingBox();
    const observation = {
      text: (await note.textContent()).replace(/\s+/g, ' ').trim(),
      aboveInput: noteBox.y + noteBox.height <= cardBox.y + 1,
      dismiss: (await note.locator('[data-acp-resume-dismiss]').getAttribute('aria-label') ?? ''),
    };
    if (!observation.aboveInput) throw new Error('The restore note sits above the input card, not inside it: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'resume');
  await shot('workbench-acp-resume-faded-' + theme + '-' + width, theme, width, async (page) => {
    const note = acpPanel(page).locator('[data-resume="loaded"]');
    await note.waitFor();
    await page.evaluate(() => window.__acpPush({ state: 'running' }, [{ kind: 'message', id: 'm3', role: 'agent', text: '继续做：先把样式检查跑一遍。', truncated: false, turnId: 'turn-2', subagent: null }]));
    await note.waitFor({ state: 'detached', timeout: 5000 });
    return { faded: true, note: await acpPanel(page).locator('[data-resume]').count() };
  }, false, null, null, null, false, null, 'resume');
  // R21: one phase per moment, worded the same at the top, under the timeline and on the
  // main button, so no surface can contradict another.
  const acpPhaseCheck = async (page, expected) => {
    const panel = acpPanel(page);
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    const primary = panel.locator('[data-acp-primary]');
    const status = panel.locator('[data-acp-status]');
    await expect(stage.locator('[data-stage-icon]')).toHaveAttribute('title', new RegExp(expected.stage));
    const askDockPresent = await panel.locator('[data-acp-ask-dock]').count() > 0;
    const observation = {
      stage: expected.stage,
      phase: await primary.count() ? await primary.getAttribute('data-phase') : null,
      line: await status.count() ? (await status.textContent()).replace(/\s+/g, ' ').trim() : null,
      linePhase: await status.count() ? await status.getAttribute('data-acp-status') : null,
      askDockPresent,
      button: await primary.count() ? ((await primary.locator('button').first().textContent()) ?? '').trim() : null,
    };
    if (observation.phase !== expected.phase) throw new Error('The main button must act on ' + expected.phase + ': ' + JSON.stringify(observation));
    if (expected.linePhase !== undefined && !askDockPresent && observation.linePhase !== expected.linePhase) throw new Error('The timeline line must read ' + expected.linePhase + ': ' + JSON.stringify(observation));
    if (!observation.button.includes(expected.button)) throw new Error('The main button must read ' + expected.button + ': ' + JSON.stringify(observation));
    return observation;
  };
  await shot('workbench-acp-phase-output-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate((items) => window.__acpSessionState('acp1', { state: 'running', pending: [], lastTurnReason: '', timeline: [items.user, items.agent] }), acpPhaseItems);
    return acpPhaseCheck(page, { stage: copy('正在输出', 'Output active'), phase: 'output', linePhase: 'output', button: copy('停止', 'Stop') });
  }, false, null, null, null, false, null, 'phases');
  await shot('workbench-acp-phase-answer-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate((items) => window.__acpSessionState('acp1', { state: 'waiting_permission', pending: [items.form.requestId], lastTurnReason: '', timeline: [items.user, items.form] }), acpPhaseItems);
    return acpPhaseCheck(page, { stage: copy('等待回答', 'Waiting for your answer'), phase: 'waiting_answer', linePhase: 'waiting_answer', button: copy('停止', 'Stop') });
  }, false, null, null, null, false, null, 'phases');
  await shot('workbench-acp-phase-approval-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate((items) => window.__acpSessionState('acp1', { state: 'waiting_permission', pending: [items.approval.permission.requestId], lastTurnReason: '', timeline: [items.user, items.approval] }), acpPhaseItems);
    return acpPhaseCheck(page, { stage: copy('等待批准', 'Waiting for approval'), phase: 'waiting_permission', linePhase: 'waiting_permission', button: copy('停止', 'Stop') });
  }, false, null, null, null, false, null, 'phases');
  await shot('workbench-acp-phase-idle-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate((items) => window.__acpSessionState('acp1', { state: 'ready', pending: [], lastTurnReason: 'end_turn', timeline: [items.user, items.agent, items.end] }), acpPhaseItems);
    return acpPhaseCheck(page, { stage: copy('等待输入', 'Idle'), phase: 'idle', linePhase: undefined, button: copy('发送', 'Send') });
  }, false, null, null, null, false, null, 'phases');
  await shot('workbench-acp-phase-disconnected-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate((items) => window.__acpSessionState('acp1', { state: 'closed', endReason: 'exited', pending: [], lastTurnReason: 'disconnected', timeline: [items.user, items.agent] }), acpPhaseItems);
    const panel = acpPanel(page);
    await panel.locator('[data-acp-ended]').waitFor();
    await expect(panel.getByRole('button', { name: copy('继续会话', 'Resume session'), exact: true })).toBeVisible();
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await expect(stage.locator('[data-stage-icon]')).toHaveAttribute('title', new RegExp(copy('已结束', 'Ended')));
    const observation = {
      stage: copy('已结束', 'Ended'),
      phase: await panel.locator('[data-acp-primary]').count(),
      line: await panel.locator('[data-acp-status]').count(),
      ended: (await panel.locator('[data-acp-ended]').textContent()).replace(/\s+/g, ' ').trim().slice(0, 80),
    };
    if (observation.phase || observation.line) throw new Error('An ended conversation has no live controls to contradict it: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'phases');
  // R21: a wait that lasts says how long it has waited (the fixture's clock moves so the
  // figure is reachable without waiting a minute for the picture).
  await shot('workbench-acp-waited-' + theme + '-' + width, theme, width, async (page) => {
    const panel = acpPanel(page);
    const status = panel.locator('[data-acp-status]');
    await status.waitFor();
    await expect(status).toHaveAttribute('data-acp-status', 'output');
    await page.evaluate(() => window.__acpAdvanceClock(62_000));
    const waited = panel.locator('[data-acp-waited]');
    await waited.waitFor({ timeout: 5000 });
    const observation = { line: (await status.textContent()).replace(/\s+/g, ' ').trim(), waited: (await waited.textContent()).trim() };
    if (!/(1\s*分|1m)/.test(observation.waited)) throw new Error('A long wait names the minutes it has waited: ' + JSON.stringify(observation));
    return observation;
  }, false, null, null, null, false, null, 'waited');
  // The task comes first; the context it will use is a compact summary under it, and the
  // worktree base, branch and setup command stay folded until they are needed.
  await shot('workbench-task-dialog-' + theme + '-' + width, theme, width, async (page) => {
    const launcher = page.locator('[data-workbench-launcher]');
    const newBtn = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
    await launcher.or(newBtn).first().waitFor();
    if (!(await launcher.isVisible())) await newBtn.click();
    await launcher.waitFor();
    await launcher.getByRole('button', { name: copy('工作目录 / 项目', 'Working directory / project'), exact: true }).click();
    await page.getByRole('option', { name: /栖点/ }).click();
    await launcher.getByRole('textbox', { name: copy('初始提示词（可选）', 'Initial prompt (optional)') }).fill('feat: 结算流程');
    await launcher.locator('[data-launcher-place]').getByRole('radio', { name: /Worktree/i }).click();
    await launcher.locator('[data-launcher-advanced]').waitFor();
  });
  // Four task states from real evidence: an approval screen, a marked round, background work
  // and a row the user moved out of the way. Nothing here is a completion claim.
  await shot('workbench-task-states-' + theme + '-' + width, theme, width, async (page) => {
    const rail = await openSessionRail(page);
    await rail.locator('[role="tab"][data-session-id="s2"]').click();
    await page.evaluate(() => window.__output('s1', '\x1b[2J\x1b[H' + '\r\n'.repeat(40) + [
      'Would you like to run the following command?',
      '',
      '  $ npm run build',
      '',
      '\u203a 1. Yes, proceed (y)',
      '  2. Yes, and do not ask again',
      '  3. No, and tell Codex what to do differently (esc)',
    ].join('\r\n')));
    await openSessionRail(page);
    await page.locator('[data-drag-id="s1"][data-task="needsYou"]').waitFor();
    // Marking and moving to the background arrange the list, so they live on the row's menu.
    const taskMenu = async (id) => {
      await openSessionRail(page);
      await page.locator(`[data-drag-id="${id}"] [data-session-id="${id}"]`).click({ button: 'right' });
      return page.getByRole('menu', { name: new RegExp(copy('会话操作', 'session actions')) });
    };
    await selectSessionTab(page, 's2');
    await (await taskMenu('s2')).getByRole('menuitem', { name: copy('标记待审阅', 'Mark for review'), exact: true }).click();
    await openSessionRail(page);
    await page.locator('[data-drag-id="s2"][data-task="readyReview"]').waitFor();
    await selectSessionTab(page, 's4');
    await (await taskMenu('s4')).getByRole('menuitem', { name: copy('收起为后台', 'Move to background'), exact: true }).click();
    await openSessionRail(page);
    await page.locator('[data-group="collapsed"]').waitFor({ state: 'attached' });
  });
  await shot('workbench-worktrees-' + theme + '-' + width, theme, width, async (page) => {
    // One git chip in the status line; its menu opens a new session in another checkout.
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: new RegExp(copy('在工作树中新开会话', 'Open a session in a worktree')) }).click();
    await page.getByRole('menu', { name: copy('在工作树中新开会话', 'Open a session in a worktree') }).waitFor();
  });
  const openWorktreeDialog = async (page, promptText = '') => {
    const launcher = page.locator('[data-workbench-launcher]');
    const newBtn = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
    await launcher.or(newBtn).first().waitFor();
    if (!(await launcher.isVisible())) await newBtn.click();
    await launcher.waitFor();
    await launcher.getByRole('button', { name: copy('工作目录 / 项目', 'Working directory / project'), exact: true }).click();
    await page.getByRole('option', { name: /栖点/ }).click();
    await launcher.locator('[data-launcher-place]').getByRole('radio', { name: /Worktree/i }).click();
    if (promptText) {
      await launcher.getByRole('textbox', { name: copy('初始提示词（可选）', 'Initial prompt (optional)') }).fill(promptText);
    }
    await launcher.locator('[data-launcher-advanced]').click();
    const drawer = launcher.locator('[data-launcher-advanced-drawer]');
    await drawer.waitFor({ state: 'visible' });
    return { launcher, drawer };
  };
  // A new worktree: the repository default and its short commit are visible, and the
  // base, branch and setup command are edited in place.
  await shot('workbench-worktree-new-' + theme + '-' + width, theme, width, async page => {
    const { drawer } = await openWorktreeDialog(page, 'feat: 结算流程');
    await drawer.locator('code').filter({ hasText: 'origin/main' }).first().waitFor();
    await drawer.locator('code[data-source="proposed"]').filter({ hasText: 'feat' }).first().waitFor();
    await drawer.getByRole('button', { name: copy('更改基点', 'Change base'), exact: true }).click();
    await drawer.getByLabel(copy('基点 ref', 'Base ref'), { exact: true }).fill('origin/develop');
    await drawer.getByLabel(copy('基点 ref', 'Base ref'), { exact: true }).press('Enter');
    await drawer.locator('code').filter({ hasText: 'origin/develop' }).first().waitFor();
    await drawer.getByLabel(copy('准备命令', 'Setup command'), { exact: true }).fill('npm ci');
  });
  // Environment setup failed: the worktree is kept and the retry stays in that directory.
  await shot('workbench-worktree-preparing-failed-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate(() => {
      window.__worktreeScript = [
        { event: { stage: 'creating' } },
        { event: { stage: 'preparing', worktreePath: 'C:\\Projects\\cliora-polish', branch: 'feat/checkout-flow' } },
        { event: { stage: 'failed', worktreePath: 'C:\\Projects\\cliora-polish', branch: 'feat/checkout-flow', error: '环境准备失败：npm ci 退出码 1' } },
      ];
      window.__worktreeScriptFail = '环境准备失败：npm ci 退出码 1';
      window.__capturePrepare = 'npm ci';
    });
    const { launcher, drawer } = await openWorktreeDialog(page, 'feat: 结算流程');
    await drawer.locator('code').filter({ hasText: 'origin/main' }).first().waitFor();
    await drawer.getByRole('button', { name: copy('关闭', 'Close'), exact: true }).click();
    await launcher.locator('[data-launcher-submit]').click();
    await page.locator('[data-worktree-op][data-stage="failed"]').waitFor();
    await page.getByRole('button', { name: copy('重试准备', 'Retry setup'), exact: true }).waitFor();
  });
  // Menu status: real changes and an unread status kept unknown.
  await shot('workbench-worktree-status-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate(() => { window.__captureStatusFails = ['/repo/cliora-long']; });
    await page.getByRole('button', { name: new RegExp(copy('在工作树中新开会话', 'Open a session in a worktree')) }).click();
    const menu = page.getByRole('menu', { name: copy('在工作树中新开会话', 'Open a session in a worktree') });
    await menu.waitFor();
    await menu.getByRole('menuitem', { name: copy('重试状态', 'Retry status'), exact: true }).waitFor();
  });
  // A failed list read is an error with a retry, not an empty repository.
  await shot('workbench-worktree-list-failed-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate(() => { window.__captureWorktreeReadFails = true; });
    await page.getByRole('button', { name: new RegExp(copy('在工作树中新开会话', 'Open a session in a worktree')) }).click();
    const menu = page.getByRole('menu', { name: copy('在工作树中新开会话', 'Open a session in a worktree') });
    await menu.getByRole('alert').waitFor();
    await menu.getByRole('menuitem', { name: copy('重试读取', 'Read again'), exact: true }).waitFor();
  });
  // Worktree management is a dialog: cleanup first, then the repository setup command.
  const openWorktreeSetup = async (page) => {
    await page.getByRole('button', { name: copy('更多终端操作', 'More terminal actions') }).click();
    await page.locator('[data-workbench-menu="root"] [data-submenu-id="directory-and-code"]').click();
    await page.locator('[data-workbench-menu="submenu"][data-submenu-for="directory-and-code"]').getByRole('menuitem', { name: new RegExp(copy('管理工作树', 'Manage worktrees')) }).click();
    const setup = page.getByRole('dialog', { name: copy('管理工作树', 'Manage worktrees') });
    await setup.waitFor();
    return setup;
  };
  await shot('workbench-worktree-setup-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate(() => {
      window.__captureLedger = [
        { mainCheckout: 'C:\\Projects\\cliora', worktreePath: 'C:\\Projects\\cliora-checkout-flow', branch: 'feat/checkout-flow', environment: 'prepared' },
        { mainCheckout: 'C:\\Projects\\cliora', worktreePath: 'C:\\Projects\\cliora-very-long-worktree-folder-name-for-layout', branch: 'fix/a-very-long-branch-name-that-should-truncate-cleanly', environment: 'unprepared' },
      ];
    });
    await openWorktreeSetup(page);
  });
  // Hundreds of worktrees: the menu filters and shows a bounded slice; the dialog opens on this
  // project, pages its list and groups every project by repository.
  await shot('workbench-worktrees-many-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { window.__captureManyWorktrees = 240; });
    await page.getByRole('button', { name: new RegExp(copy('在工作树中新开会话', 'Open a session in a worktree')) }).click();
    const menu = page.getByRole('menu', { name: copy('在工作树中新开会话', 'Open a session in a worktree') });
    await menu.getByRole('searchbox').fill('fix 12');
    await menu.getByRole('menuitemradio').nth(1).waitFor();
  });
  const manyLedger = () => {
    const rows = [];
    for (let index = 0; index < 140; index++) rows.push({ mainCheckout: 'C:\\Projects\\cliora', worktreePath: 'C:\\Projects\\.worktrees\\cliora-' + index, branch: (index % 4 ? 'feat/task-' : 'fix/issue-') + index, environment: index % 2 ? 'prepared' : 'unprepared' });
    for (let index = 0; index < 90; index++) rows.push({ mainCheckout: index % 2 ? 'C:\\Projects\\personal-site' : 'D:\\work\\acme-svc-order', worktreePath: 'C:\\Projects\\.worktrees\\other-' + index, branch: 'feat/other-' + index, environment: 'prepared' });
    return rows;
  };
  await shot('workbench-worktree-setup-many-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate((rows) => { window.__captureLedger = rows; }, manyLedger());
    const setup = await openWorktreeSetup(page);
    await setup.getByRole('radio', { name: new RegExp(copy('栖点', 'Cliora')) }).waitFor();
  });
  await shot('workbench-worktree-setup-all-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate((rows) => { window.__captureLedger = rows; }, manyLedger());
    const setup = await openWorktreeSetup(page);
    await setup.getByRole('radio', { name: new RegExp(copy('全部项目', 'All projects')) }).click();
    await setup.getByRole('searchbox').fill('other-1');
  });
  // Cleanup refused because a running session still uses that checkout.
  await shot('workbench-worktree-cleanup-running-' + theme + '-' + width, theme, width, async page => {
    await page.evaluate(() => {
      window.__captureLedger = [{ mainCheckout: 'C:\\Projects\\cliora', worktreePath: 'C:\\Projects\\cliora', branch: 'feature/workbench-polish', environment: 'unprepared' }];
    });
    const setup = await openWorktreeSetup(page);
    await setup.getByRole('button', { name: /清理 feature\/workbench-polish|Remove feature\/workbench-polish/ }).click();
    await setup.getByRole('alert').waitFor();
  });
  // Saved records come first: their own rows and the new-session entry are on screen before
  // any session exists, and each finished record replaces only its own row.
  const savedRestores = [
    { id: 'saved-codex', toolId: 'codex', projectId: 'cliora', directory: 'C:\\Projects\\cliora', mode: 'normal', startedAt: Date.now() - 3 * 60000, stoppedAt: Date.now() - 60000, nativeId: 'native-codex', accountId: null, contextId: null },
    { id: 'saved-claude', toolId: 'claude_code', projectId: 'site', directory: 'C:\\Projects\\personal-site', mode: 'normal', startedAt: Date.now() - 9 * 60000, stoppedAt: Date.now() - 4 * 60000, nativeId: 'native-claude', accountId: null, contextId: null },
    { id: 'saved-grok', toolId: 'grok', projectId: null, directory: 'C:\\Projects\\acme-svc-order-billing', mode: 'normal', startedAt: Date.now() - 26 * 60000, stoppedAt: Date.now() - 12 * 60000, nativeId: null, accountId: null, contextId: null },
  ];
  const openRestoreScene = async (page, script) => {
    await page.evaluate(({ saved, script }) => localStorage.setItem('capture:restore', JSON.stringify({ saved, script })), { saved: savedRestores, script });
    // The fixture is read by the init script, so the reload is what installs it.
    await page.reload();
    const workbenchNav = page.getByRole('navigation', { name: copy('页面', 'Pages') }).getByRole('button', { name: copy('工作台', 'Workbench'), exact: true });
    await workbenchNav.waitFor();
    if (await workbenchNav.getAttribute('aria-current') !== 'page') await workbenchNav.click();
    const row = page.locator('[data-restore-row]').first();
    const narrowTrigger = page.locator('[data-narrow-session-trigger]');
    await row.or(narrowTrigger).first().waitFor();
    if (!(await row.isVisible().catch(() => false)) && await narrowTrigger.isVisible().catch(() => false)) {
      await openSessionRail(page);
    }
    await row.waitFor();
  };
  // Objective layout evidence for the rows: each row stays inside the stage, its actions keep a
  // real target size, and no copy is clipped by the row.
  const measureRestoreRows = (page) => page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-restore-row]')];
    const queue = document.querySelector('[data-restore-queue]');
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return { w: Math.round(rect.width), h: Math.round(rect.height) };
    };
    const clippedCopy = rows.flatMap((row) => {
      const stage = row.querySelectorAll('p');
      const copy = row.querySelector('[class*="restoreRowCopy"]');
      const rowRect = row.getBoundingClientRect();
      return [
        ...[...stage].filter((node) => node.scrollHeight > node.clientHeight + 1).map(() => 'stage-text'),
        ...(copy && copy.getBoundingClientRect().right > rowRect.right + 1 ? ['copy-past-row'] : []),
      ];
    });
    // Vertical evidence: the queue box stays inside the stage and its own scroll reaches the last
    // row, so no record is permanently cut off however many are saved.
    let vertical = null;
    if (queue && rows.length) {
      const queueRect = queue.getBoundingClientRect();
      const stageRect = queue.closest('section').getBoundingClientRect();
      const hiddenBeforeScroll = rows.filter((row) => row.getBoundingClientRect().bottom > queueRect.bottom + 1).length;
      const before = queue.scrollTop;
      queue.scrollTop = queue.scrollHeight;
      const lastRect = rows[rows.length - 1].getBoundingClientRect();
      const scrolledRect = queue.getBoundingClientRect();
      vertical = {
        records: rows.length,
        clientHeight: queue.clientHeight,
        scrollHeight: queue.scrollHeight,
        scrollRange: queue.scrollHeight - queue.clientHeight,
        hiddenBeforeScroll,
        reachedEnd: queue.scrollTop > 0,
        lastRowVisibleAtEnd: lastRect.bottom <= scrolledRect.bottom + 1 && lastRect.top >= scrolledRect.top - 1,
        insideStage: queueRect.bottom <= stageRect.bottom + 1 && queueRect.top >= stageRect.top - 1,
        focusable: queue.tabIndex >= 0,
      };
      queue.scrollTop = before;
    }
    return {
      rows: rows.map((row) => ({ stage: row.getAttribute('data-stage'), size: box(row) })),
      actions: rows.flatMap((row) => [...row.querySelectorAll('button')].map((button) => ({ label: button.textContent?.trim() ?? '', size: box(button) }))),
      clippedCopy,
      vertical,
      page: { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
    };
  });
  await shot('workbench-restore-queue-' + theme + '-' + width, theme, width, async (page) => {
    await openRestoreScene(page, [
      { event: { savedSessionId: 'saved-claude', stage: 'discovering' } },
      { event: { savedSessionId: 'saved-grok', stage: 'starting' } },
      { hold: true },
    ]);
    return measureRestoreRows(page);
  }, true);
  // 14 saved records: more than fits, so the queue must scroll instead of cutting the last rows.
  const manyRestores = Array.from({ length: 14 }, (_, index) => ({
    id: 'saved-' + (index + 1), toolId: 'codex', projectId: null, directory: 'C:\\Projects\\workspace-' + (index + 1),
    mode: 'normal', startedAt: Date.now() - (index + 1) * 60000, stoppedAt: Date.now() - index * 60000, nativeId: null, accountId: null, contextId: null,
  }));
  await shot('workbench-restore-many-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(({ saved }) => localStorage.setItem('capture:restore', JSON.stringify({
      saved,
      // Every record failed, so even the last row carries its own retry.
      script: saved.map((item) => ({ event: { savedSessionId: item.id, stage: 'failed', detail: '原会话已被删除，无法继续' } })),
    })), { saved: manyRestores });
    await page.reload();
    await page.getByRole('navigation', { name: copy('页面', 'Pages') }).getByRole('button', { name: copy('工作台', 'Workbench'), exact: true }).click();
    await page.locator('[data-restore-row="saved-14"]').waitFor({ state: 'attached' });
    return measureRestoreRows(page);
  }, true);
  await shot('workbench-restore-mixed-' + theme + '-' + width, theme, width, async (page) => {
    await openRestoreScene(page, [
      { event: { savedSessionId: 'saved-codex', stage: 'restored', session: { id: 'back-codex', toolId: 'codex', projectId: 'cliora', directory: 'C:\\Projects\\cliora', mode: 'normal', running: true, exitCode: null, startedAt: Date.now() } } },
      { event: { savedSessionId: 'saved-claude', stage: 'failed', detail: copy('原会话已被删除，无法继续', 'The original session was deleted.'), candidates: [] } },
      { event: { savedSessionId: 'saved-grok', stage: 'starting' } },
      { hold: true },
    ]);
    await openSessionRail(page);
    await page.locator('[data-session-id="back-codex"]').waitFor();
    return measureRestoreRows(page);
  }, true);
  await shot('workbench-ended-' + theme + '-' + width, theme, width, async page => {
    // Objective layout evidence: clipped text, toolbar overflow, muted-copy contrast and the
    // ended state's affordances.
    const stageLabel = copy('当前会话', 'Current session');
    const measure = () => page.evaluate((stageLabel) => {
      const size = (element) => element ? { w: Math.round(element.getBoundingClientRect().width), h: Math.round(element.getBoundingClientRect().height) } : null;
      const fits = (element) => ({ partial: element.scrollWidth > element.clientWidth + 1, scroll: element.scrollWidth, client: element.clientWidth });
      const channel = (value) => {
        const match = value.match(/^rgba?\(([^)]+)\)$/);
        if (!match) return null;
        const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
        return parts.length >= 3 ? { rgb: parts.slice(0, 3), alpha: parts.length > 3 ? parts[3] : 1 } : null;
      };
      // Walk up to the first surface that actually paints, so a transparent row still resolves.
      const backdrop = (element) => {
        for (let node = element; node; node = node.parentElement) {
          const paint = channel(getComputedStyle(node).backgroundColor);
          if (paint && paint.alpha > 0.55) return paint.rgb;
        }
        return [255, 255, 255];
      };
      const luminance = (rgb) => {
        const [r, g, b] = rgb.map((value) => {
          const scaled = value / 255;
          return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const contrast = (label, element) => {
        if (!element) return { label, ratio: null };
        const paint = channel(getComputedStyle(element).color);
        if (!paint) return { label, ratio: null };
        const front = luminance(paint.rgb);
        const back = luminance(backdrop(element));
        return { label, ratio: Math.round(((Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05)) * 100) / 100, size: getComputedStyle(element).fontSize };
      };
      const tabs = [...document.querySelectorAll('[role="tab"][data-session-id]')];
      const selected = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') ?? tabs[0] ?? null;
      const plain = tabs.find((tab) => tab !== selected) ?? null;
      const rail = document.querySelector('aside[aria-label]');
      const stage = document.querySelector('section[aria-label="' + stageLabel + '"]');
      const toolbar = stage ? stage.querySelector('[role="toolbar"]') : null;
      const bar = toolbar ? toolbar.closest('header') : null;
      const barBox = bar ? bar.getBoundingClientRect() : null;
      const buttons = toolbar ? [...toolbar.querySelectorAll('button')] : [];
      const outside = barBox ? buttons.filter((button) => { const box = button.getBoundingClientRect(); return box.width > 0 && (box.right > barBox.right + 1 || box.left < barBox.left - 1 || box.top < barBox.top - 1 || box.bottom > barBox.bottom + 1); }).length : null;
      const status = stage ? stage.querySelector('footer') : null;
      const rows = tabs.map((tab) => {
        const title = tab.querySelector('strong');
        const meta = [...tab.querySelectorAll('[data-tone]')]
          .flatMap((node) => [...node.querySelectorAll('span')])
          .filter((span) => span.children.length === 0 && /[\u4e00-\u9fa5A-Za-z]/.test(span.textContent))[0];
        return {
          id: tab.dataset.sessionId,
          title: title ? fits(title) : null,
          state: meta ? { text: meta.textContent.trim(), ...fits(meta) } : null,
          row: size(tab),
        };
      });
      return {
        page: { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
        rail: size(rail),
        header: size(bar),
        toolbarButtons: buttons.length,
        toolbarClipped: outside,
        statusOverflow: status ? status.scrollWidth > status.clientWidth + 1 : null,
        rows,
        contrast: [
          contrast('rail-title-selected', selected?.querySelector('strong') ?? null),
          contrast('rail-title', plain?.querySelector('strong') ?? null),
          contrast('rail-place', plain?.querySelector('[class*="sessionPlace"]') ?? null),
          contrast('rail-meta', plain?.querySelector('[class*="sessionMeta"] span') ?? null),
          contrast('stage-title', stage?.querySelector('h2') ?? null),
          contrast('stage-sub', stage?.querySelector('header p, header span') ?? null),
          contrast('status-bar', status ?? null),
        ].filter((item) => item.ratio != null),
      };
    }, stageLabel);
    const running = await measure();
    // A confirmed-ended session keeps a recovery action and offers no input surface.
    await selectSessionTab(page, 's3');
    await page.getByRole('button', { name: copy('重新启动', 'Restart'), exact: true }).waitFor();
    const ended = await page.evaluate(({ label, stageLabel }) => {
      const visible = (element) => element.getBoundingClientRect().height > 0;
      const stage = document.querySelector('section[aria-label="' + stageLabel + '"]');
      const buttons = stage ? [...stage.querySelectorAll('button')] : [];
      const restart = buttons.filter((button) => button.textContent.trim() === label);
      return {
        restartVisible: restart.some(visible),
        visibleButtons: buttons.filter(visible).length,
        labels: buttons.filter(visible).map((button) => button.textContent.trim()).filter(Boolean).slice(0, 12),
        endedBar: (stage ? [...stage.querySelectorAll('footer')].map((footer) => (footer.innerText ?? '').replace(/\s+/g, ' ').slice(0, 80)) : []),
      };
    }, { label: copy('重新启动', 'Restart'), stageLabel: copy('当前会话', 'Current session') });
    return { running, ended };
  });
  await shot('workbench-activity-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => window.__output('s1', 'live output contrast\r\n'));
    await page.locator('[data-stage-icon] [data-activity-slot="stage"][data-activity-icon="live"]').waitFor();
    if (width > 760) await page.locator('[data-activity-slot="rail"][data-activity-icon="idle"]').first().waitFor();
  });
  await shot('workbench-scrolled-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    const screenBox = await stage.locator('.xterm-screen:visible').boundingBox();
    await page.mouse.move(screenBox.x + screenBox.width / 2, screenBox.y + screenBox.height / 2);
    await page.mouse.wheel(0, -480);
    await stage.getByRole('button', { name: copy('回到最新输出', 'Jump to latest output'), exact: true }).waitFor({ state: 'visible' });
    const box = await stage.locator('.xterm-scrollable-element:visible').boundingBox();
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
  });
  await shot('workbench-appearance-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('更多终端操作', 'More terminal actions'), exact: true }).click();
    await page.locator('[data-workbench-menu="root"] [data-submenu-id="organize-and-view"]').click();
    await page.locator('[data-workbench-menu="submenu"][data-submenu-for="organize-and-view"]').getByRole('menuitem', { name: copy('阅读与终端外观', 'Reading & terminal display'), exact: true }).click();
  });
  await shot('workbench-composer-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('快捷输入', 'Quick input'), exact: true }).click();
    await stage.getByRole('textbox', { name: /编写多行内容|Compose multi-line/ }).fill('review the diff and summarise the risk in one paragraph');
    await stage.getByRole('button', { name: copy('查找输出', 'Find in output'), exact: true }).click();
    await stage.getByRole('searchbox', { name: copy('在终端输出中查找…', 'Find in terminal output…') }).fill('SessionWorkbench');
  });
  // Pre-edit text only: the system candidate list is drawn by the OS IME and never appears in a browser capture.
  await shot('workbench-preedit-' + theme + '-' + width, theme, width, async (page) => {
    const input = page.locator('.xterm-helper-textarea:visible');
    await input.waitFor({ state: 'attached', timeout: 20000 });
    await input.focus();
    await input.evaluate((node) => {
      node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      node.value += 'sheng ji';
      node.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'sheng ji', bubbles: true }));
    });
  });
  await shot('workbench-dialog-' + theme + '-' + width, theme, width, async (page) => {
    await page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first().click();
    await page.locator('[data-workbench-launcher]').waitFor();
  });
  await shot('workbench-remote-dialog-' + theme + '-' + width, theme, width, async (page) => {
    const host = page.getByRole('button', { name: new RegExp('^' + copy('运行位置', 'Runs on')) }).first();
    if (await host.count()) {
      await host.click();
      await page.getByRole('menuitemradio', { name: /测试远程主机/ }).click();
    }
    const launcher = page.locator('[data-workbench-launcher]');
    if (!await launcher.isVisible()) {
      const railNew = page.getByRole('button', { name: copy('新建会话', 'New session'), exact: true }).first();
      await railNew.click();
    }
    await launcher.waitFor();
  });
  await shot('workbench-attention-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => window.__bell());
    await selectSessionTab(page, 's2');
  });
  // The temporary look over a waiting session: the cover names the session, its CLI and its state.
  await shot('workbench-peek-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => window.__bell('s2'));
    // The look opens from the row menu; the stage bar keeps only the compact waiting jump.
    await openSessionRail(page);
    await page.locator('[data-drag-id="s2"]').hover();
    await page.getByRole('button', { name: copy('Claude Code 会话操作', 'Claude Code session actions'), exact: true }).click();
    await page.getByRole('menu', { name: copy('Claude Code 会话操作', 'Claude Code session actions'), exact: true })
      .getByRole('menuitem', { name: copy('临时查看', 'Peek'), exact: true }).click();
    await page.getByRole('dialog', { name: copy('临时查看', 'Peek') }).waitFor();
  });
  await shot('workbench-focus-' + theme + '-' + width, theme, width, async (page) => {
    await page.getByRole('region', { name: copy('当前会话', 'Current session') }).getByRole('button', { name: copy('专注模式（隐藏侧栏）', 'Focus mode (hide sidebar)') }).click();
  });
  if (width >= 1360) await shot('workbench-split-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('分屏', 'Split view'), exact: true }).click();
    await page.getByRole('tab', { name: /Claude Code/ }).click();
    await page.evaluate(() => window.__output('s1', 'live split output\r\n'));
    await page.locator('[data-activity-slot="pane"][data-activity-icon="live"]').waitFor();
    await page.locator('[data-activity-slot="pane"][data-activity-icon="idle"]').waitFor();
  });
  if (width >= 1360) await shot('workbench-slim-' + theme + '-' + width, theme, width, async (page) => {
    // The session list lives in the app sidebar; folding the sidebar leaves one icon rail.
    await page.getByRole('button', { name: copy('折叠侧栏', 'Collapse sidebar'), exact: true }).click();
    await page.evaluate(() => window.__output('s1', 'live compact output\r\n'));
    await page.locator('[data-activity-slot="rail"][data-activity-icon="live"]').waitFor();
    await page.evaluate(() => window.__bell());
  });
  // Desktop window frames. A per-shot platform makes the app draw its native title bar: the caption
  // buttons on Windows and Linux, the band and brand row beside the traffic lights on macOS (the
  // lights are native, so the capture paints stand-ins at the configured trafficLightPosition).
  if (width >= 900) for (const chrome of ['windows', 'linux', 'macos']) {
    await shot(`workbench-chrome-${chrome}-` + theme + '-' + width, theme, width, async (page) => {
      await page.locator('[data-window-titlebar]').waitFor();
    }, false, null, null, null, false, chrome);
    await shot(`workbench-chrome-${chrome}-slim-` + theme + '-' + width, theme, width, async (page) => {
      await page.getByRole('button', { name: copy('折叠侧栏', 'Collapse sidebar'), exact: true }).click();
    }, false, null, null, null, false, chrome);
    await shot(`workbench-chrome-${chrome}-home-` + theme + '-' + width, theme, width, async (page) => {
      await page.getByRole('navigation', { name: copy('页面', 'Pages') }).getByRole('button', { name: copy('首页', 'Home'), exact: true }).click();
    }, false, null, null, null, false, chrome);
    await shot(`workbench-chrome-${chrome}-empty-` + theme + '-' + width, theme, width, async () => {}, true, null, null, null, false, chrome);
  }
  // macOS overlay title bar: the folded sidebar sits under the traffic lights (drawn natively, so
  // only the band and the column width show here) and stays as narrow as on other platforms.
  if (width >= 1360) await shot('workbench-slim-macos-' + theme + '-' + width, theme, width, async (page) => {
    await page.evaluate(() => { document.documentElement.dataset.native = 'macos'; });
    await page.getByRole('button', { name: copy('折叠侧栏', 'Collapse sidebar'), exact: true }).click();
    await page.evaluate(() => window.__output('s1', 'live compact output\r\n'));
    await page.locator('[data-activity-slot="rail"][data-activity-icon="live"]').waitFor();
  });
  await shot('workbench-shortcuts-' + theme + '-' + width, theme, width, async (page) => {
    const stage = page.getByRole('region', { name: copy('当前会话', 'Current session') });
    await stage.getByRole('button', { name: copy('更多终端操作', 'More terminal actions'), exact: true }).click();
    await page.locator('[data-workbench-menu="root"] [data-submenu-id="organize-and-view"]').click();
    await page.locator('[data-workbench-menu="submenu"][data-submenu-for="organize-and-view"]').getByRole('menuitem', { name: copy('键盘快捷键', 'Keyboard shortcuts'), exact: true }).click();
    await page.getByRole('dialog', { name: copy('键盘快捷键', 'Keyboard shortcuts') }).waitFor();
  });
  await shot('workbench-empty-' + theme + '-' + width, theme, width, null, true);
}
}
await drain();
} catch (error) {
  runErrors.push(String(error?.message ?? error).split('\n')[0]);
  console.error(runErrors[runErrors.length - 1]);
} finally {
  await drain();
  await browser?.close().catch(() => {});
}

const failed = manifest.filter((item) => item.pageErrors.length || item.overflow || item.actionError);
fs.writeFileSync(out + '/capture-workbench-manifest.json', JSON.stringify({ generatedAt: new Date().toISOString(), synthetic: true, acceptance, previewUrl, locale, imageCount: manifest.length, success: failed.length === 0 && runErrors.length === 0, runErrors, shots: manifest }, null, 2));

const cards = manifest.map((item) => '    <figure><a href="' + item.name + '.png"><img src="' + item.name + '.png" loading="lazy" alt="' + item.name + '"></a><figcaption>' + item.name + '</figcaption></figure>').join('\n');
fs.writeFileSync(out + '/index.html', [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>Cliora 工作台捕获</title><style>',
  'body{margin:0;padding:24px;background:#0f1511;color:#e8f0e9;font:13px/1.5 "Segoe UI","Microsoft YaHei",sans-serif}',
  'h1{font-size:18px;margin:0 0 4px}p{margin:0 0 20px;color:#9aa89f}',
  '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:16px}',
  'figure{margin:0;background:#161f19;border:1px solid #26332a;border-radius:12px;overflow:hidden}',
  'img{display:block;width:100%;height:auto}figcaption{padding:8px 10px;font-family:Consolas,monospace;font-size:11px;color:#9aa89f}',
  '</style></head><body><h1>Cliora 工作台捕获</h1><p>合成 IPC 数据，仅用于界面检查，不构成原生平台验收。共 ' + manifest.length + ' 张。</p><p>' + acceptanceNote + '</p><div class="grid">',
  cards,
  '</div></body></html>',
].join('\n'));

const rows = manifest.map((item) => '| ' + item.name + ' | ' + item.theme + ' | ' + item.width + ' | ' + (item.pageErrors.length ? '页面错误' : '—') + ' | ' + (item.overflow ? '横向溢出' : '—') + ' | ' + (item.actionError ? '步骤失败' : '—') + ' |').join('\n');
fs.writeFileSync(out + '/README.md', [
  '# 工作台捕获',
  '',
  '[浏览图片画廊](index.html) · [机器可读清单](capture-workbench-manifest.json)',
  '',
  '捕获工作台的长标题会话栏、Git 分支与工作树切换菜单、live/idle 活动图标对照、分屏与精简栏、终端画布与滚动条、显示偏好、快捷输入与查找、已结束提示、新建会话对话框、远程主机与远程文件夹选择器（长路径、权限失败、读取中、未决创建回执）和空状态。workbench-ended 场景同时记录标题截断宽度、工具条裁切、对比度与已结束会话的恢复入口。覆盖浅色与深色主题、1360 / 900 / 640 三档宽度，并以减少动效检查静态形状差异。ACP 会话设置（`workbench-acp-settings-*`）、`@` 文件引用与队列（`workbench-acp-files-*`、`workbench-acp-reference-*`、`workbench-acp-queue-*`、`workbench-acp-primary-size`）、历史读取与恢复提示及五态状态一致性（`workbench-acp-history-*`、`workbench-acp-resume-*`、`workbench-acp-phase-*`、`workbench-acp-waited`）的场景各自记录一份界面观察：系统 `<select>` 的数量、列表的放置与限高、过滤后的唯一匹配、失败与重试的往返、引用 chip 与队列剩余条目、占位行的形态、五态下顶部／时间线／按钮的同一取值，以及长等待的时长文案。',
  '',
  '执行：',
  '',
  '```sh',
  'CLIORA_PREVIEW_URL=http://127.0.0.1:14736 node scripts/capture-workbench.mjs',
  '```',
  '',
  '`--theme all|light|dark`、`--size all|1360,900,720`（640 需显式指定或 CLIORA_CAPTURE_640=1）和 `--only "workbench-remote-*"` 可缩小范围；`CLIORA_CAPTURE_OUT` 指定输出目录，`CLIORA_CAPTURE_LOCALE=en-US` 捕获英文界面并写入独立目录。预览服务器需运行当前 frontend build。远程连接状态覆盖连接中、已连接、断开、未知和远端结束；`--only "workbench-remote-prompts-*"` 捕获快捷输入与新建会话提示词读取失败、旧成功陈旧标记及重试入口，保留输入草稿；`--performance` 仅在首个主题/尺寸执行一次 stream 压力场景，在三会话持续输出和切换后记录 GC 后 heap、DOM/listener、CPU task duration 等浏览器观察，并对长 ACP 对话（600 与 1200 轮，含 diff 与终端输出，2× 约 1.92M 宿主字符；另有只含进行中一轮的参照场景，`workbench-acp-large-perf*`）记录 DOM、切换后首次渲染时间、流式期间长任务、事件到最新内容可见的帧延迟、主线程 task/script/layout 时间、大段写入参数的工具流与关闭后的 GC 后 heap，并核对最终回复、终端行与工具输入逐字完整且仅出现一次；均不构成原生或长时间泄漏验收。',
  '',
  '终端文本、项目与提示词均为合成数据。' + acceptanceNote + '真实登录与计费也未验证。',
  '',
  '| 图片 | 主题 | 宽度 | 页面错误 | 溢出 | 步骤 |',
  '| --- | --- | --- | --- | --- | --- |',
  rows,
  '',
].join('\n'));
console.log(JSON.stringify({ shots: manifest.length, failed, runErrors, acceptance }, null, 2));
if (failed.length || runErrors.length) process.exitCode = 1;

if (!failed.length && !runErrors.length) prunePrevious(manifest.map(item => item.name + '.png'));
