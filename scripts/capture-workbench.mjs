/** Redesigned Workbench & Chat/ACP synthetic-IPC captures; never native platform acceptance. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { installPromptFixtureBridge } from './capture-prompt-fixtures.mjs';
import {
  browserLocale, captureLanguage, captureText, captureViewport, findOverflow, isMainModule, localeOut, localeSuffix, openPage, parseCaptureArgs, planSkips, planTasks,
  previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
  chooseGridLayout,
} from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const ptyTranscript = [
  '\u001b[2m  Codex CLI \u001b[0m\u001b[2m·\u001b[0m v0.160.0 \u001b[2m·\u001b[0m model \u001b[1mgpt-6-astra\u001b[0m',
  '',
  '\u001b[1m› 请梳理当前项目的模块结构，并运行单元测试确认没有回归。\u001b[0m',
  '',
  '\u001b[32m●\u001b[0m 读取 \u001b[1msrc/features/sessions/SessionWorkbench.tsx\u001b[0m',
  '\u001b[32m●\u001b[0m 运行 \u001b[1mnpm run test:unit\u001b[0m',
  '  \u001b[2m✓ Node tests\u001b[0m      592 passed \u001b[2m(2.4s)\u001b[0m',
  '  \u001b[2m✓ TypeScript\u001b[0m       no errors',
  '',
  '\u001b[32m✓\u001b[0m 构建与检查已完成，等待下一条输入\u001b[2m▌\u001b[0m',
].join('\r\n');

const claudeTranscript = [
  '\u001b[2m  Claude Code \u001b[0m\u001b[2m·\u001b[0m claude-sonnet-4-6',
  '',
  '\u001b[1m❯ 帮我把文章页加上目录，并保持窄屏可折叠。\u001b[0m',
  '\u001b[36m⏺\u001b[0m 已更新 `src/components/Toc.astro` (+42 −0) 并通过 `npm run build`。',
].join('\r\n');

const acpDiffMissing = 'docs/计划 (草稿)/missing.md';

/** Two hunks far enough apart to stay separate: one changed value near the top, one added token further down. */
const reviewTokensOld = [
  ':root {',
  '  --space-1: 6px;',
  '  --space-2: 8px;',
  '  --space-3: 12px;',
  '  --space-4: 16px;',
  '  --space-5: 20px;',
  '  --space-6: 24px;',
  '  --radius-sm: 4px;',
  '  --radius: 6px;',
  '  --radius-lg: 10px;',
  '  --fast: 120ms;',
  '  --ease: cubic-bezier(.2, 0, 0, 1);',
  '}',
  '',
].join('\n');
const reviewTokensNew = reviewTokensOld
  .replace('  --space-1: 6px;', '  --space-1: 4px;')
  .replace('  --radius-lg: 10px;\n', '  --radius-lg: 10px;\n  --radius-xl: 14px;\n');

/** Paint macOS traffic-light stand-ins matching tauri.conf.json trafficLightPosition { x: 14, y: 20 } on 40px chrome. */
export async function installMacosChrome(page) {
  await page.addInitScript(() => {
    const internals = window.__TAURI_INTERNALS__;
    if (internals) internals.metadata = { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } };
    addEventListener('DOMContentLoaded', () => {
      document.documentElement.dataset.native = 'macos';
      const lights = document.createElement('div');
      lights.setAttribute('aria-hidden', 'true');
      lights.setAttribute('data-capture-macos-lights', '');
      // trafficLightPosition { x: 14, y: 20 }: three 12px circles, 8px apart, centered vertically at y = 20 (top: 14px).
      lights.style.cssText = 'position:fixed;z-index:2147483646;top:14px;left:14px;display:flex;gap:8px;pointer-events:none';
      for (const color of ['#ff5f57', '#febc2e', '#28c840']) {
        const dot = document.createElement('span');
        dot.style.cssText = `width:12px;height:12px;border-radius:50%;background:${color};box-shadow:inset 0 0 0 .5px rgb(0 0 0 / 18%)`;
        lights.append(dot);
      }
      document.body.append(lights);
    });
  });
}

export async function installWorkbenchFixture(page, { theme, empty = false, acpMode = null, remoteState = null, prompts = false, locale = 'zh-CN' }) {
  const transcripts = { s1: b64(ptyTranscript), s2: b64(claudeTranscript), r1: b64(ptyTranscript) };
  await page.addInitScript(({ theme, transcripts, blank, language, acpMode, remoteState, prompts, acpDiffMissing, reviewTokensOld, reviewTokensNew }) => {
    try { localStorage.setItem('cliora:language', language); } catch { /* ignore */ }
    const names = { codex: 'Codex', claude_code: 'Claude Code', grok: 'Grok', pi: 'Pi', open_code: 'OpenCode' };
    const facet = { state: 'available', reason: '' };
    const now = Date.now();
    const projects = [
      { id: 'cliora', name: '栖点 · 桌面工具', path: 'C:\\Projects\\cliora', available: true, preferredTool: 'codex', lastOpened: 1790758800, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
      { id: 'site', name: '个人网站', path: 'C:\\Projects\\personal-site', available: true, preferredTool: 'claude_code', lastOpened: 1790738800, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} },
    ];
    const remoteTargets = [{ id: 'remote-prod', name: '测试远程主机', host: '212.60.153.19', port: 22, user: 'root', authMethod: 'key', identityFile: 'C:/Users/demo/.ssh/id_ed25519', sshConfig: null, defaultPath: '/srv', enabled: true, createdAt: now, updatedAt: now }];
    const remoteProjects = [{ id: 'remote-project', targetId: 'remote-prod', name: '远程 CLI 项目', path: '/srv/project', preferredTool: 'pi', updatedAt: now }];
    const sessions = blank || acpMode ? [] : [
      { id: 's1', toolId: 'codex', projectId: 'cliora', directory: 'C:\\Projects\\cliora', mode: 'normal', running: true, exitCode: null, startedAt: now - 14 * 60 * 1000 },
      { id: 's2', toolId: 'claude_code', projectId: 'site', directory: 'C:\\Projects\\personal-site', mode: 'yolo', running: true, exitCode: null, startedAt: now - 3 * 60 * 1000 },
      { id: 's3', toolId: 'grok', projectId: null, directory: 'C:\\Projects\\acme-svc-order-billing', mode: 'normal', running: false, exitCode: 0, startedAt: now - 46 * 60 * 1000 },
    ];
    if (remoteState) {
      localStorage.setItem('cliora:remote-target', 'remote-prod');
      sessions.splice(0, sessions.length, {
        id: 'r1', toolId: 'pi', projectId: 'remote:remote-project', directory: '/srv/project',
        mode: 'normal', running: false, exitCode: 255, connectionState: remoteState,
        reattachable: remoteState === 'disconnected', remoteSessionId: 'cliora-remote-a', startedAt: now - 120000, remoteEndResult: null,
      });
      localStorage.setItem('cliora:workbench-selected', 'r1');
    }
    const bridge = { handlers: [], listens: {} };
    const acpStyles = 'C:\\Projects\\cliora\\src\\features\\sessions\\SessionWorkbench.module.css';
    const acpMessage = (id, role, text, turnId = 'turn-1') => ({ kind: 'message', id, role, text, truncated: false, turnId, subagent: null });
    const acpTool = (callId, title, toolKind, status, extra = {}) => ({
      kind: 'tool', id: 'tool:' + callId, callId, title, toolKind, status, content: [], locations: [], rawInput: null,
      turnId: 'turn-1', subagent: null, permission: null, ...extra,
    });
    const acpEnd = (turnId = 'turn-1', reason = 'end_turn') => ({ kind: 'turn', id: turnId + '-end', turnId, reason });
    // A prompt the agent acknowledged by id, so the conversation can fork there (回到此处).
    const acpPrompt = (id, text, turnId) => ({ ...acpMessage(id, 'user', text, turnId), protocolBound: true });
    const reviewPath = 'C:\\Projects\\cliora\\src\\styles\\tokens.css';
    const sampleOld = '.toolbar {\n  display: flex;\n  padding: 6px 10px;\n  gap: 6px;\n}\n';
    const sampleNew = '.toolbar {\n  display: flex;\n  padding: var(--space-1) var(--space-2_5);\n  gap: var(--space-1_5);\n}\n';
    const permOptions = [
      { optionId: 'allow-once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'allow-always', name: '总是允许', kind: 'allow_always' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ];
    const acpState = acpMode === 'permission' || acpMode === 'permission-diff' || acpMode === 'batch-approval' || acpMode === 'elicitation' || acpMode === 'access' ? 'waiting_permission'
      : acpMode === 'auth' ? 'auth_required'
        : acpMode === 'ended' ? 'closed'
          : acpMode === 'queue' || acpMode === 'subagents' ? 'running' : 'ready';
    const acpTimelineByMode = () => {
      if (acpMode === 'batch-approval') return [
        acpMessage('m1', 'user', '并发运行样式令牌检查、单元测试和类型构建。'),
        acpMessage('m2', 'agent', '即将执行 3 条检查命令，等待你的审批。'),
        acpTool('b1', '运行 node --test tests/native/style-tokens.test.mjs', 'execute', 'pending', { rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}', permission: { requestId: 'b1', turnId: 'turn-1', options: permOptions } }),
        acpTool('b2', '运行 npm run test:unit', 'execute', 'pending', { rawInput: '{"command":"npm run test:unit"}', permission: { requestId: 'b2', turnId: 'turn-1', options: permOptions } }),
        acpTool('b3', '运行 npm run build', 'execute', 'pending', { rawInput: '{"command":"npm run build"}', permission: { requestId: 'b3', turnId: 'turn-1', options: permOptions } }),
      ];
      if (acpMode === 'access') return [
        acpMessage('m1', 'user', '对照共享目录的令牌定义，核对工具栏间距。'),
        acpTool('a1', '读取 D:\\shared\\tokens.css', 'read', 'in_progress', { locations: [{ path: 'D:\\shared\\tokens.css', line: null }] }),
        { kind: 'access', id: 'access-r1', accessKind: 'read', path: 'D:\\shared\\tokens.css', detail: null, decision: 'pending', requestId: 'access-r1-request', diff: null, turnId: 'turn-1', subagent: null, userPath: null },
      ];
      if (acpMode === 'ended') return [
        acpMessage('m1', 'user', '把工作台样式里的固定像素改成共享令牌，并运行测试。'),
        acpTool('e1', '运行 npm run test:unit', 'execute', 'failed', { rawInput: '{"command":"npm run test:unit"}' }),
        { kind: 'notice', id: 'n-exit', level: 'error', code: '', text: 'agent 进程已退出（退出码 1），连接已断开', turnId: 'turn-1' },
        acpEnd('turn-1', 'disconnected'),
      ];
      if (acpMode === 'review') return [
        acpMessage('m1', 'user', '把间距令牌改成 4px 栅格，并补一个更大的圆角档。'),
        acpTool('r1', '编辑 tokens.css', 'edit', 'completed', { locations: [{ path: reviewPath, line: 2 }], content: [{ type: 'diff', path: reviewPath, oldText: reviewTokensOld, newText: reviewTokensNew, truncated: false }] }),
        acpMessage('m2', 'agent', '`--space-1` 改为 4px，并在 `--radius-lg` 之后加入 `--radius-xl: 14px`。'),
        acpEnd('turn-1'),
      ];
      if (acpMode === 'rewind') return [
        acpPrompt('u1', '把工作台工具栏的固定像素间距改成共享令牌。', 'turn-1'),
        acpTool('t1', '编辑 SessionWorkbench.module.css', 'edit', 'completed', { turnId: 'turn-1', locations: [{ path: acpStyles, line: 86 }], content: [{ type: 'diff', path: acpStyles, oldText: sampleOld, newText: sampleNew, truncated: false }] }),
        acpMessage('m1', 'agent', '工具栏的 padding 与 gap 已改用 `--space-1` 和 `--space-2_5`。', 'turn-1'),
        acpEnd('turn-1'),
        acpPrompt('u2', '补一条 720px 下工具栏不溢出的回归测试。', 'turn-2'),
        acpTool('t2', '运行 npx playwright test workbench-toolbar', 'execute', 'failed', { turnId: 'turn-2', rawInput: '{"command":"npx playwright test workbench-toolbar"}' }),
        acpMessage('m2', 'agent', '新用例在 720px 下失败：右侧三个按钮超出工具栏 4px。', 'turn-2'),
        acpEnd('turn-2', 'cancelled'),
        acpPrompt('u3', '先把 gap 收紧到 `--space-1_5`，再跑一次。', 'turn-3'),
        acpTool('t3', '编辑 SessionWorkbench.module.css', 'edit', 'completed', { turnId: 'turn-3', locations: [{ path: acpStyles, line: 88 }], content: [{ type: 'diff', path: acpStyles, oldText: sampleNew, newText: sampleNew.replace('gap: var(--space-1_5);', 'gap: var(--space-1);'), truncated: false }] }),
        acpMessage('m3', 'agent', '收紧后 720px 与 1360px 下用例均通过。', 'turn-3'),
        acpEnd('turn-3'),
      ];
      if (acpMode === 'subagents') {
        const sub = (id, extra = {}) => ({
          kind: 'subagent', id: 'sub:' + id, sessionId: id, parent: null, title: null, description: null, state: 'running', stopReason: null,
          summary: '', cwd: null, additionalDirectories: null, capabilities: ['cancel'], plan: [], config: [], usage: null, turnId: 'turn-1', ...extra,
        });
        const done = { state: 'completed', stopReason: 'end_turn' };
        return [
          acpMessage('m1', 'user', '并行核对滚动补偿、工具页密度和手机端会话页，最后汇总结论。'),
          acpMessage('m2', 'agent', '已拆成 14 个子任务并行处理。'),
          sub('d1', { ...done, title: '审查滚动补偿与虚拟列表', summary: '{"context_type":"worker","status":"completed","summary":"补偿规则已核对"}' }),
          sub('r1', { title: '重做工具页配置卡片并核对双额度在窄窗口中的排列方式', summary: '正在核对 720px 下两个额度的并排宽度' }),
          sub('d2', { ...done, summary: '{"files":3,"ok":true}', description: '统计改动文件。只读。' }),
          sub('d3', { ...done }),
          sub('r2', { title: '子任务', description: '梳理历史会话弹窗的键盘操作。完成后写结论。' }),
          ...Array.from({ length: 7 }, (_, index) => sub('d' + (index + 4), { ...done, title: '检查模块 ' + (index + 1), summary: '通过' })),
          sub('bad', { title: '构建手机端', state: 'failed', summary: '{"status":"failed","error":"缺少依赖，构建未完成"}' }),
          sub('r4', {}),
        ];
      }
      if (acpMode === 'queue') return [
        acpMessage('m1', 'user', '先检查工作台所有 CSS 文件并替换硬编码间距。'),
        acpMessage('m2', 'thought', '正在遍历 src/features/sessions 下的样式模块。'),
        acpTool('q1', '运行 npm run build', 'execute', 'in_progress', { rawInput: '{"command":"npm run build"}' }),
      ];
      return [
        acpMessage('m1', 'user', '把工作台工具栏的固定像素间距改成共享令牌，并跑一次样式与对比度检查。'),
        acpMessage('m2', 'thought', '先读取 SessionWorkbench.module.css，核对 padding 和 gap 是否引用了 tokens.css。'),
        acpTool('c1', '读取 SessionWorkbench.module.css', 'read', 'completed', { locations: [{ path: acpStyles, line: 86 }] }),
        acpTool('c2', '编辑 SessionWorkbench.module.css', 'edit', 'completed', { locations: [{ path: acpStyles, line: 86 }], content: [{ type: 'diff', path: acpStyles, oldText: sampleOld, newText: sampleNew, truncated: false }] }),
        acpTool('c3', '运行 style-tokens 检查', 'execute', 'completed', { rawInput: '{"command":"node --test tests/native/style-tokens.test.mjs"}', content: [{ type: 'terminal', terminalId: 'term-1' }] }),
        acpMessage('m3', 'agent', acpMode === 'permission'
          ? '已完成工具栏间距的共享令牌替换，接下来运行完整验证确认深浅主题与窄屏无回归。'
          : '已完成替换并通过检查：\n\n| 宽度 | 改前 | 改后 |\n| --- | --- | --- |\n| 1360px | 正常 | 正常 |\n| 720px | 溢出 4px | 正常 |\n\n```css\n.toolbar {\n  padding: var(--space-1) var(--space-2_5);\n  gap: var(--space-1_5);\n}\n```\n\n深浅主题与窄屏下均无横向溢出。'),
        ...(acpMode === 'permission' ? [acpTool('c4', '运行 npm run verify', 'execute', 'pending', { rawInput: '{"command":"npm run verify"}', permission: { requestId: 'r1', turnId: 'turn-1', options: permOptions, ruleCandidate: { toolKind: 'execute', commandPrefix: 'npm run verify', label: '以 npm run verify 开头的命令' } } })] : []),
        ...(acpMode === 'permission-diff' ? [acpTool('c4', '编辑 SessionWorkbench.module.css', 'edit', 'pending', { locations: [{ path: acpStyles, line: 86 }], content: [{ type: 'diff', path: acpStyles, oldText: sampleOld, newText: sampleNew, truncated: false }], permission: { requestId: 'r1', turnId: 'turn-1', options: permOptions } })] : []),
        ...(acpMode === 'elicitation' ? [{
          kind: 'elicitation', id: 'el-1', message: '发布前请补充版本与渠道信息。', toolCallId: null, decision: 'pending', requestId: 'q1', turnId: 'turn-1', subagent: null,
          requestedSchema: {
            type: 'object', required: ['version', 'channel'],
            properties: {
              version: { type: 'string', title: '版本号', description: '例如 0.5.0', minLength: 5 },
              channel: { type: 'string', title: '发布渠道', oneOf: [{ const: 'stable', title: '稳定版' }, { const: 'beta', title: '测试版' }] },
              notify: { type: 'boolean', title: '完成后通知', default: true },
            },
          },
        }] : []),
        ...(acpMode === 'permission' || acpMode === 'permission-diff' || acpMode === 'elicitation' ? [] : [acpEnd('turn-1')]),
      ];
    };
    const acpConfigObj = {
      modes: { currentModeId: 'code', availableModes: [{ id: 'ask', name: '提问', description: null }, { id: 'code', name: '写代码', description: '可修改文件' }] },
      options: [
        { id: 'effort', name: '思考强度', description: null, category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: '低', description: null, group: null }, { value: 'medium', name: '中', description: null, group: null }, { value: 'high', name: '高', description: null, group: null }] },
      ],
      models: { currentModelId: 'gpt-5-codex', availableModels: [{ modelId: 'gpt-5-codex', name: 'GPT-5 Codex', description: null }, { modelId: 'opus-5-5', name: 'Claude Opus 5.5', description: null }] },
    };
    const acpQueueObj = acpMode === 'queue'
      ? { items: [{ id: 'q-1', text: '完成后顺便跑一遍 npm run test:unit', attachments: [] }, { id: 'q-2', text: '汇总本轮所有改动并生成提交说明', attachments: [] }], paused: false, error: '' }
      : { items: [], paused: false, error: '' };
    const acpNativeId = acpMode === 'auth' ? null : 'native-acp-1';
    const acpAuthError = acpMode === 'auth' ? 'Agent 需要先登录：未检测到有效凭据' : null;
    // Keep all top-level keys of AcpSessionSnapshot literal for tests/native/acp-contract.test.mjs.
    const acpFixture = acpMode ? [{
      id: 'acp1', toolId: 'codex', projectId: 'cliora', directory: 'C:\\Projects\\cliora', mode: 'normal', interaction: 'acp',
      state: acpState, nativeSessionId: acpNativeId, hasSshOwner: false, resume: 'none',
      authError: acpAuthError,
      timeline: acpTimelineByMode(),
      pending: acpMode === 'permission' || acpMode === 'permission-diff' ? ['r1'] : acpMode === 'batch-approval' ? ['b1', 'b2', 'b3'] : acpMode === 'elicitation' ? ['q1'] : acpMode === 'access' ? ['access-r1-request'] : [],
      grants: acpMode === 'access' ? ['write'] : [],
      terminals: [{ terminalId: 'term-1', command: 'node --test tests/native/style-tokens.test.mjs', cwd: 'C:\\Projects\\cliora', output: '✔ tokens are used for spacing (12ms)\n✔ no hardcoded colors or radii (8ms)\nℹ pass 2 · fail 0\n', truncated: false, exitStatus: { exitCode: 0, signal: null }, released: true, subagent: null, agentOwned: false }],
      omittedTerminalIds: [],
      plans: [],
      plan: [
        { content: '读取工具栏样式与令牌', priority: 'high', status: 'completed' },
        { content: '替换写死像素为共享令牌', priority: 'high', status: 'completed' },
        { content: '运行样式与对比度检查', priority: 'medium', status: 'completed' },
      ],
      commands: [
        { name: 'review', description: '审查当前工作区改动', hint: null },
        { name: 'compact', description: '压缩上下文，保留要点', hint: null },
        { name: 'init', description: '生成或更新 AGENTS.md', hint: '目录' },
        { name: 'status', description: '查看当前会话与上下文占用', hint: null },
      ],
      config: acpConfigObj,
      info: { title: '工具栏间距改用共享令牌', updatedAt: null, usage: { used: acpMode === 'commands' ? 168000 : 48200, size: 200000, cost: { amount: 0.0412, currency: 'USD' } } },
      agent: {
        protocolVersion: 1, agentInfo: { name: 'codex-acp', title: 'Codex', version: '0.2.0' },
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: true, resume: true, delete: true, close: false, fork: true }, loadSession: false,
        authMethods: acpMode === 'auth' ? [
          { id: 'chatgpt', name: 'ChatGPT 账号', description: '在浏览器中完成授权登录', type: 'agent' },
          { id: 'api-key', name: 'API 密钥', description: '设置 OPENAI_API_KEY 后重试', type: 'env_var' },
        ] : [],
        systemPrompt: { append: false, override: false },
      },
      connection: { preference: 'v1', requested: 1, version: 1, generation: 1, transport: 'stdio', target: 'local', downgrade: null, limits: [] },
      foreground: { state: 'unknown', stopReason: null, insertion: { state: 'sent', messageId: 'm1', idempotencyKey: null } },
      background: { known: false, items: [] },
      media: [],
      diagnostics: acpMode === 'ended' ? ['agent stderr: unexpected EOF on stdin (redacted)'] : [],
      lastTurnReason: acpMode === 'ended' ? 'disconnected' : acpMode === 'queue' || acpMode === 'subagents' ? '' : 'end_turn',
      endReason: acpMode === 'ended' ? 'exited' : '',
      seq: 24,
      services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
      transport: { kind: 'stdio', target: 'local', name: null, host: null, scheme: null, secure: null, auth: 'none', generation: 1, phase: 'ready', error: null },
      queue: acpQueueObj,
      suggestions: acpMode === 'suggestions' ? [
        { label: '运行完整验证', prompt: '运行 npm run verify，确认深浅主题与窄屏无回归' },
        { label: '写提交说明', prompt: '为本轮间距令牌替换写一段提交说明' },
        { label: '检查其它样式', prompt: '找出 src/features 下仍在写死像素间距的样式文件' },
      ] : [],
      autoApprove: false,
      autoApproveToggle: true,
      permissionProfile: 'manual',
      permissionProfileLocked: false,
      stoppingSince: null,
    }] : null;
    if (acpMode) {
      localStorage.setItem('cliora:workbench-selected', 'acp1');
      localStorage.setItem('cliora:workbench-selected:local', 'acp1');
      localStorage.setItem('cliora:remote-target', 'local');
    } else if (!remoteState) {
      localStorage.setItem('cliora:remote-target', 'local');
      if (!blank) {
        localStorage.setItem('cliora:workbench-selected', 's1');
        localStorage.setItem('cliora:workbench-selected:local', 's1');
      }
    }
    // 39 long paths under one long branch name: what the Git panel has to stay readable with.
    const gitBranch = 'feat/2026-12-22-conversation-scroll-and-interface-density';
    const gitFiles = Array.from({ length: 39 }, (_, index) => `src/features/sessions/acp/panels/delivery/section-${index % 4}/InspectorPanelSection${String(index + 1).padStart(2, '0')}.tsx`);
    const gitStaged = new Set(gitFiles.slice(0, 3));
    const gitFile = (path) => ({ path, code: 'M', origPath: null });
    const nativeSessions = Array.from({ length: 24 }, (_, index) => ({
      nativeId: 'native-history-' + index, cwd: index % 5 === 4 ? 'C:\\Projects\\cliora-worktrees\\feat-density' : 'C:\\Projects\\cliora',
      title: ['修复长对话滚动跳位', '工具页配置卡片改为紧凑布局', '核对历史会话弹窗的键盘操作', '整理 Git 面板的长路径显示', null][index % 5], updatedAt: new Date(now - index * 5400000).toISOString(), current: index === 0,
    }));
    const quickPrompts = ['代码审查', '补充测试', '解释这段输出', '整理提交说明', '检查窄屏布局', '列出剩余风险', '生成发布说明', '核对中英文文案'].map((title, index) => ({ id: 'quick-' + index, kind: 'prompt', title, body: title + '：先说明结论，再给出依据。', category: '开发', projectId: null, version: 1, updatedAt: 8 - index }));
    const acpFiles = [
      'README.md',
      'package.json',
      'src/features/sessions/SessionWorkbench.tsx',
      'src/features/sessions/SessionWorkbench.module.css',
      'src/features/sessions/AcpConversation.tsx',
      'src/features/sessions/acp/AcpComposer.tsx',
      'src/styles/tokens.css',
      'src/styles/shell.css',
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (cb) => { bridge.handlers.push(cb); return bridge.handlers.length - 1; },
        invoke: async (command, args = {}) => {
          if (['get_bootstrap', 'set_theme', 'set_language'].includes(command)) {
            return { preferences: { schema_version: 1, managed_tools: Object.keys(names), theme: command === 'set_theme' ? args.theme : theme, tool_icons: {}, remote_ssh_enabled: true, language }, tools: [] };
          }
          if (command === 'list_cli_adapters') {
            return {
              registered: Object.keys(names).map((id) => ({
                id, name: names[id], interfaceFormats: [], yoloAvailable: true, resumeLatestAvailable: true, projectModelOverride: false,
                launchForm: 'terminal', nativeConfig: facet, launch: facet, resume: facet, resources: facet, history: facet,
                acp: { state: 'supported', evidence: 'interactive', reason: '' },
              })),
              managedIds: Object.keys(names), preservedUnknown: [],
            };
          }
          if (command === 'list_projects') return projects;
          if (command === 'list_remote_targets') return remoteTargets;
          if (command === 'list_remote_projects') return remoteProjects;
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [{ id: 'workbench', label: '工作台', available: true }], cliMode: 'normal', projectMode: 'normal', interaction: acpMode ? 'acp' : 'terminal' };
          if (command === 'list_acp_sessions') return acpFixture ? acpFixture.map((item) => ({ ...item })) : [];
          if (command === 'acp_events_ack') return null;
          if (command === 'acp_session') return acpFixture?.find((item) => item.id === args.sessionId) ?? null;
          if (command === 'acp_dependency_installed') return true;
          if (command === 'acp_dependency_probe') return { status: 'installed', packageName: '', executable: String(args.toolId ?? ''), path: '/usr/local/bin/acp-bridge', version: '1.0.0', managed: true, obsoletePackage: null, obsoletePath: null, detail: null };
          if (command === 'acp_dependency_latest_version') return '1.0.0';
          if (command === 'acp_close') return null;
          if (command === 'acp_queue') return { queue: acpQueueObj, taken: null };
          if (command === 'acp_prompt') return null;
          if (command === 'acp_cancel') return null;
          if (command === 'acp_force_stop') return null;
          if (command === 'acp_respond_permission') return null;
          if (command === 'acp_respond_access') return null;
          if (command === 'acp_revoke_grants') return null;
          if (command === 'acp_kill_terminal') return null;
          if (command === 'acp_set_mode') return null;
          if (command === 'acp_set_config') return null;
          if (command === 'acp_authenticate') return null;
          if (command === 'acp_respond_elicitation') return null;
          if (command === 'acp_delete_native_session') return null;
          if (command === 'acp_respond_url_elicitation') return null;
          if (command === 'acp_open_elicitation_url') return null;
          if (command === 'acp_logout') return null;
          if (command === 'acp_cancel_work_item') return null;
          if (command === 'acp_cancel_request') return null;
          if (command === 'acp_compact') return null;
          if (command === 'acp_load_subagent_history') return { sessionId: String(args.childSessionId ?? ''), items: [], truncated: false, totalItems: 0, nextOffset: null, error: null };
          if (command === 'acp_outgoing_requests') return [];
          if (command === 'acp_read_image') return { name: 'shot.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', size: 70 };
          if (command === 'acp_read_workspace_image') return { name: 'shot.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', size: 70 };
          if (command === 'acp_media') return { mimeType: 'image/png', size: 70, dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' };
          if (command === 'acp_list_files') return { files: acpFiles, truncated: false, source: 'git' };
          if (command === 'acp_endpoints') return [];
          if (command === 'list_acp_launch_presets') return [];
          if (command === 'save_acp_launch_preset') return { ...(args.draft || {}), id: 'preset-1', updatedAt: now };
          if (command === 'delete_acp_launch_preset') return null;
          if (command === 'acp_save_endpoint') return null;
          if (command === 'acp_delete_endpoint') return null;
          if (command === 'acp_test_endpoint') return { ok: true, transport: null, agent: null, protocolVersion: 1, services: null, error: null, certificate: null };
          if (command === 'acp_test_endpoint_draft') return { ok: true, transport: null, agent: null, protocolVersion: 1, services: null, error: null, certificate: null };
          if (command === 'acp_start_endpoint') return acpFixture?.[0] ?? null;
          if (command === 'acp_reconnect') return acpFixture?.[0] ?? null;
          if (command === 'acp_resume_session') return acpFixture?.[0] ?? null;
          if (command === 'acp_worktree_changes' && acpMode === 'git') return { available: true, reason: null, branch: gitBranch, truncated: false, files: gitFiles.map((path, index) => ({ path, oldPath: null, status: 'modify', staged: gitStaged.has(path), unstaged: !gitStaged.has(path), additions: 4 + index * 3 % 40, deletions: index % 7 })) };
          if (command === 'git_delivery_status') return acpMode !== 'git' ? null : {
            indexRevision: 'i', worktreeRevision: 'w', available: true, reason: null, repoRoot: 'C:\\Projects\\cliora', branch: gitBranch,
            detachedHead: false, headOid: '1'.repeat(40), upstream: null, remoteName: 'origin', remoteUrl: 'https://example.com/cliora.git', ahead: 2, behind: 0,
            inProgressOp: null, isLinkedWorktree: true, mainCheckout: 'C:\\Projects\\cliora', defaultBaseBranch: 'main',
            stagedFiles: gitFiles.filter((path) => gitStaged.has(path)).map(gitFile), unstagedFiles: gitFiles.filter((path) => !gitStaged.has(path)).map(gitFile),
            untrackedFiles: [], conflictedFiles: [], recentCommits: [], prCli: null, webPrUrl: null,
          };
          if (command === 'git_delivery_draft_commit') return { title: 'feat: 收紧 Git 面板并固定提交栏', body: '文件名优先显示，完整路径保留在提示中。', promptForAgent: '请润色提交说明' };
          if (command === 'workspace_list_tree') {
            const base = args.relativePath ? String(args.relativePath) + '/' : '';
            const names = { '': ['docs/', 'scripts/', 'src/', 'tests/', 'AGENTS.md', 'index.html', 'package.json', 'README.md', 'tsconfig.json', 'vite.config.ts'], 'src/': ['adapters/', 'components/', 'features/', 'lib/', 'styles/', 'App.tsx', 'main.tsx', 'a-rather-long-file-name-that-needs-truncation-in-a-narrow-panel.module.css'] }[base] ?? [];
            const entries = names.map((entry) => entry.endsWith('/') ? { name: entry.slice(0, -1), path: base + entry.slice(0, -1), kind: 'dir', sizeBytes: null, hasChildren: true } : { name: entry, path: base + entry, kind: 'file', sizeBytes: 2048, hasChildren: null });
            return { root: 'C:\\Projects\\cliora', relativePath: String(args.relativePath ?? ''), entries, truncated: false, showHidden: Boolean(args.showHidden) };
          }
          if (command === 'acp_worktree_changes') {
            return {
              available: true, reason: null, branch: 'feat/workbench-redesign', truncated: false,
              files: acpMode === 'diff-error'
                ? [{ path: acpDiffMissing, oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 4, deletions: 1 }]
                : [
                  { path: 'src/features/sessions/SessionWorkbench.module.css', oldPath: null, status: 'modify', staged: false, unstaged: true, additions: 2, deletions: 2 },
                  { path: 'src/styles/shell.css', oldPath: null, status: 'modify', staged: true, unstaged: false, additions: 6, deletions: 4 },
                ],
            };
          }
          if (command === 'acp_worktree_file_diff' && acpMode === 'diff-error' && args.path === acpDiffMissing) throw { message: '目标文件不存在于 HEAD 或工作区' };
          if (command === 'acp_worktree_file_diff') return { path: String(args.path ?? ''), oldPath: null, change: 'modify', oldText: sampleOld, newText: sampleNew, isBinary: false, truncated: false };
          if (command === 'acp_checkpoints' && acpMode === 'review') return { available: true, reason: null, items: [{ turnId: 'turn-1', promptPreview: '把间距令牌改成 4px 栅格', createdAtMs: now - 60000, changedFiles: 1, paths: [reviewPath] }] };
          if (command === 'acp_checkpoints' && acpMode === 'rewind') {
            return { available: true, reason: null, items: ['turn-1', 'turn-2', 'turn-3'].map((turnId, index) => ({ turnId, promptPreview: turnId, createdAtMs: now - (3 - index) * 60000, changedFiles: index === 1 ? 0 : 1, paths: index === 1 ? [] : [acpStyles] })) };
          }
          if (command === 'acp_checkpoints') return { available: true, reason: null, items: [{ turnId: 'turn-1', promptPreview: '把工具栏间距改成共享令牌', createdAtMs: now - 60000, changedFiles: 1, paths: [acpStyles] }] };
          if (command === 'acp_preview_revert' && acpMode === 'rewind') {
            return { turnId: String(args.turnId ?? ''), path: args.path ?? null, files: [{ path: acpStyles, action: 'restore', externalModified: false }, { path: 'C:\\Projects\\cliora\\tests\\ui\\workbench-toolbar.spec.ts', action: 'delete', externalModified: false }], hasExternalConflicts: false };
          }
          if (command === 'acp_preview_revert') return { turnId: String(args.turnId ?? ''), path: args.path ?? null, files: [], hasExternalConflicts: false };
          if (command === 'acp_revert_checkpoint') return { turnId: String(args.turnId ?? ''), restored: [], deleted: [], undoId: null };
          if (command === 'acp_review_file_diff' && acpMode === 'review') return { available: true, reason: null, path: String(args.path ?? reviewPath), baseText: reviewTokensOld, currentText: reviewTokensNew, baseRef: 'cp-turn-1', currentHash: 'sha256:capture-review' };
          if (command === 'acp_review_file_diff') return { available: true, reason: null, path: String(args.path ?? acpStyles), baseText: sampleOld, currentText: sampleNew, baseRef: 'cp-turn-1', currentHash: 'sha256:capture' };
          if (command === 'acp_revert_hunk') return { status: 'unavailable', reason: 'not_found', path: String(args.path ?? ''), undoId: null };
          if (command === 'acp_undo_revert') return { status: 'expired', reason: null, paths: [] };
          if (command === 'acp_fork_session') return acpFixture?.[0] ?? null;
          if (command === 'acp_side_question') return { supported: true, question: String(args.question ?? ''), answer: 'Side answer', thought: null, truncated: false, latencyMs: 40, notice: null };
          if (command === 'acp_export_markdown') return null;
          if (command === 'acp_draft_attachments_get') return [];
          if (command === 'acp_draft_attachments_set') return null;
          if (command === 'acp_draft_attachments_delete') return null;
          if (command === 'acp_set_auto_approve') return null;
          if (command === 'acp_set_permission_profile') return null;
          if (command === 'acp_config_catalog_list') return [];
          if (command === 'acp_config_catalog_record') return true;
          if (command === 'acp_config_catalog_import') return [];
          if (command === 'acp_custom_agents_list') return [];
          if (command === 'acp_custom_agents_enabled') return [];
          if (command === 'acp_custom_agent_save') return args.agent ? {
            ...args.agent,
            env: (args.agent.env ?? []).map((row, index) => Object.hasOwn(args.secretValues ?? {}, row.key)
              ? { key: row.key, credentialReference: 'acp-custom-env-mock-' + index } : row),
          } : null;
          if (command === 'acp_custom_agent_delete') return null;
          if (command === 'acp_custom_agent_store_secret') return 'acp-custom-env-capture';
          if (command === 'acp_custom_agent_test') return { ok: true, agentName: 'Mock', agentVersion: '1.0.0', protocolVersion: 1, capabilities: null, error: null, diagnostics: [] };
          if (command === 'acp_start_custom_agent') return acpFixture ? acpFixture[0] : null;
          if (command === 'acp_registry_sources') return [];
          if (command === 'acp_registry_save_source') return [];
          if (command === 'acp_registry_delete_source') return [];
          if (command === 'acp_registry_fetch') return { entries: [], sources: [], fromCache: true, cachedAt: null, warnings: [] };
          if (command === 'acp_registry_install_agent') return args.entry || null;
          if (command === 'acp_add_permission_rule') return null;
          if (command === 'acp_permission_rules_list') return [];
          if (command === 'acp_permission_rule_delete') return null;
          if (command === 'acp_native_sessions') return acpMode === 'conversation' ? { sessions: nativeSessions, nextCursor: 'page-2' } : { sessions: [], nextCursor: null };
          if (command === 'window_start_dragging') return null;
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_workbench_sessions') return sessions.map((item) => ({ ...item }));
          if (command === 'list_workbench_restore_sessions') return [];
          if (command === 'replay_workbench_session') return transcripts[args.sessionId] ?? transcripts.s1;
          if (command === 'workbench_git_context') return { branch: 'feat/workbench-redesign', commit: null, worktree: 'cliora-polish', repository: 'cliora' };
          if (command === 'git_worktrees') return [{ name: 'cliora', branch: 'main', path: '/repo/cliora', current: false }, { name: 'cliora-polish', branch: 'feat/workbench-redesign', path: '/repo/cliora-polish', current: true }];
          if (command === 'worktree_status') return { worktreePath: args.directory, managed: true, environment: null, branch: 'feat/workbench-redesign', headOid: null, uncommittedFiles: 1, state: 'ready', reason: null };
          if (command === 'resize_workbench_session') {
            // ConPTY repaints the screen after a resize, and xterm does not reflow under ConPTY
            // (windowsPty). Without this repaint a pane narrowed by a split keeps the lines cut at
            // the old width; that cut is a fixture artifact, not product behavior.
            const raw = transcripts[args.sessionId];
            if (raw) {
              clearTimeout(bridge.repaint?.[args.sessionId]);
              bridge.repaint = bridge.repaint ?? {};
              const text = new TextDecoder().decode(Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0)));
              bridge.repaint[args.sessionId] = setTimeout(() => window.__output(args.sessionId, '\u001b[H\u001b[2J\u001b[3J' + text), 30);
            }
            return null;
          }
          if (['write_workbench_session', 'close_workbench_session', 'close_companion_terminal'].includes(command)) return null;
          if (command === 'save_worktree_copy_files') return { mainCheckout: String(args.directory ?? ''), paths: Array.isArray(args.paths) ? args.paths : [] };
          if (command === 'resolve_git_roots') return {};
          if (command === 'list_companion_terminals') return [];
          if (command === 'worktree_copy_files') return [];
          if (command === 'workspace_list_files') return { files: acpFiles, truncated: false, source: 'git' };
          if (command === 'workspace_git_changes') return { available: true, reason: null, branch: 'feat/workbench-redesign', files: [], truncated: false };
          if (command === 'inspect_worktree_cleanup') {
            return { managed: true, worktreePath: String(args.worktreePath ?? ''), mainCheckout: 'C:\\Projects\\cliora', branch: 'feat/workbench-redesign', missing: false, otherRunningSessions: [], dirtyFiles: [], unmergedCommits: [], cleanAndMerged: true, detail: null };
          }
          if (command === 'list_library_items' && prompts) return args.kind === 'prompt' ? quickPrompts : [];
          if (command === 'list_library_items') return args.kind === 'prompt' ? [{ id: 'p1', kind: 'prompt', title: '代码审查', body: '检查代码变更是否正确、安全、易于维护。', category: '开发', projectId: null, version: 1, updatedAt: 1 }] : [];
          if (command === 'plugin:event|listen') {
            bridge.listens[args.event] = [...(bridge.listens[args.event] ?? []), args.handler];
            return args.handler;
          }
          if (command === 'plugin:event|unlisten') {
            if (args.event && typeof args.eventId === 'number') {
              bridge.listens[args.event] = (bridge.listens[args.event] ?? []).filter((id) => id !== args.eventId);
            }
            return null;
          }
          if (['list_history_sessions', 'list_history_prices', 'list_mcp_definitions', 'list_skill_packages', 'list_rule_placements', 'list_portable_items', 'list_accounts', 'list_worktree_ledger', 'list_remote_library_items'].includes(command)) return [];
          return null;
        },
      },
      __output: (sessionId, text) => {
        const bytes = new TextEncoder().encode(text);
        const data = btoa(String.fromCharCode(...bytes));
        for (const id of bridge.listens['cliora:session-output'] ?? []) {
          bridge.handlers[id]?.({ payload: { sessionId, dataBase64: data } });
        }
      },
    });
  }, { theme, transcripts, blank: empty, language: String(locale).toLowerCase().startsWith('en') ? 'en' : 'zh', acpMode, remoteState, prompts, acpDiffMissing, reviewTokensOld, reviewTokensNew });
}

/** Throw when a control sits outside its card or a row scrolls: the clipping the scene exists to rule out. */
async function assertInside(page, cardSelector, controlSelectors, rowSelector) {
  const problems = await page.evaluate(({ cardSelector, controlSelectors, rowSelector }) => {
    const card = document.querySelector(cardSelector)?.getBoundingClientRect();
    if (!card) return [`missing ${cardSelector}`];
    const out = [];
    for (const selector of controlSelectors) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      if (!box || !box.width) out.push(`missing ${selector}`);
      else if (box.left < card.left - 0.5 || box.right > card.right + 0.5 || box.top < card.top - 0.5 || box.bottom > card.bottom + 0.5) out.push(`${selector} outside ${cardSelector}`);
    }
    const row = document.querySelector(rowSelector);
    if (row && row.scrollWidth > row.clientWidth + 1) out.push(`${rowSelector} scrolls (${row.scrollWidth}>${row.clientWidth})`);
    return out;
  }, { cardSelector, controlSelectors, rowSelector });
  if (problems.length) throw new Error(problems.join('; '));
}

export const workbenchScenes = [
  { name: 'workbench-launcher', title: '工作台 · 居中直接输入启动器', state: 'empty direct-prompt launcher', empty: true, run: async (page, { t }) => { await page.locator('[data-workbench-launcher]').waitFor(); } },
  { name: 'workbench-acp-conversation', title: 'Chat/ACP · 阅读优先主对话与折叠过程胶囊', state: 'conversation-first column + folded process pill', acpMode: 'conversation', run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"] table').waitFor(); await page.locator('[data-acp-process]').first().waitFor(); } },
  {
    name: 'workbench-acp-process-expanded', title: 'Chat/ACP · 展开思考/工具/Diff/终端过程', state: 'expanded process pill with inline diff & terminal', acpMode: 'conversation',
    run: async (page, { t }) => {
      await page.locator('[data-acp-body="acp1"] table').waitFor();
      const proc = page.locator('[data-acp-process]').first();
      await proc.locator('button').first().click();
      const editToggle = proc.locator('button[aria-expanded]').filter({ hasText: '编辑 SessionWorkbench.module.css' }).first();
      await editToggle.waitFor();
      if (await editToggle.getAttribute('aria-expanded') !== 'true') await editToggle.click();
      const termToggle = proc.locator('button[aria-expanded]').filter({ hasText: '运行 style-tokens 检查' }).first();
      if (await termToggle.count() && await termToggle.getAttribute('aria-expanded') !== 'true') await termToggle.click();
      await proc.getByText('pass 2').first().waitFor();
    },
  },
  {
    name: 'workbench-acp-composer-mentions', title: 'Chat/ACP · 现代输入卡与单栏 @ 上下文补全', state: 'floating composer + @ file mentions', acpMode: 'conversation',
    run: async (page, { t }) => {
      await page.locator('[data-acp-body="acp1"] table').waitFor();
      const input = page.locator('[data-acp-input-wrap] textarea');
      await input.waitFor();
      await input.fill('@');
      const menu = page.locator('[data-acp-menu="files"]');
      await menu.waitFor();
      await menu.locator('[role="listbox"]:not([aria-busy="true"])').waitFor();
      await menu.locator('[data-mention-kind="file"]').first().waitFor();
    },
  },
  { name: 'workbench-acp-composer-commands', title: 'Chat/ACP · 斜杠命令与高上下文用量环', state: 'composer / slash commands + context ring', acpMode: 'commands', run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"] table').waitFor(); const input = page.locator('[data-acp-input-wrap] textarea'); await input.waitFor(); await input.fill('/'); await page.locator('[data-acp-menu="commands"]').waitFor(); } },
  { name: 'workbench-acp-permission', title: 'Chat/ACP · 权限审批阻塞聚焦卡', state: 'layer-1 permission approval card', acpMode: 'permission', run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"]').waitFor(); await page.locator('[data-acp-ask-dock]').waitFor(); } },
  { name: 'workbench-acp-permission-diff', title: 'Chat/ACP · 编辑权限审批内联 Diff 预览卡', state: 'layer-1 edit permission card with default inline diff preview', acpMode: 'permission-diff', run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"]').waitFor(); await page.locator('[data-acp-ask-dock]').waitFor(); await page.locator('[data-permission-preview] [data-permission-diff-toggle]').waitFor(); } },
  { name: 'workbench-acp-batch-approval', title: 'Chat/ACP · 多项并发权限批量审批', state: 'layer-1 batch approval dock', acpMode: 'batch-approval', run: async (page, { t }) => { await page.locator('[data-acp-ask-dock]').waitFor(); } },
  { name: 'workbench-acp-access', title: 'Chat/ACP · 工作区外文件访问授权卡', state: 'layer-1 out-of-workspace access card', acpMode: 'access', run: async (page, { t }) => { await page.locator('[data-acp-ask-dock]').waitFor(); } },
  { name: 'workbench-acp-elicitation', title: 'Chat/ACP · Agent 表单提问阻塞卡', state: 'layer-1 elicitation form dock', acpMode: 'elicitation', run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"] table').waitFor(); await page.locator('[data-acp-ask-dock]').waitFor(); } },
  { name: 'workbench-acp-auth', title: 'Chat/ACP · CLI 登录鉴权卡', state: 'layer-1 auth required panel', acpMode: 'auth', run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"] table').waitFor(); await page.locator('[data-acp-auth]').waitFor(); } },
  { name: 'workbench-acp-ended', title: 'Chat/ACP · 会话断开与恢复条', state: 'ended/disconnected recovery bar', acpMode: 'ended', run: async (page, { t }) => { await page.locator('[data-acp-state="closed"]').waitFor(); } },
  // The menus that hold what the cards and the toolbar no longer show: one click, everything readable.
  { name: 'workbench-acp-approval-more', title: 'Chat/ACP · 审批卡的更多菜单', state: 'approval card more menu open', acpMode: 'permission', run: async (page) => { await page.locator('[data-permission-more]').click(); await page.locator('[data-permission-always-rule]').waitFor(); } },
  { name: 'workbench-acp-auth-more', title: 'Chat/ACP · 登录卡的其他方式', state: 'auth card more menu open', acpMode: 'auth', run: async (page) => { await page.locator('[data-acp-auth-more]').click(); await page.locator('[data-acp-login-terminal]').waitFor(); } },
  { name: 'workbench-acp-ended-more', title: 'Chat/ACP · 结束卡的其他操作', state: 'ended card more menu open', acpMode: 'ended', run: async (page) => { await page.locator('[data-acp-ended-more]').click(); await page.locator('[data-acp-ended-diagnostics]').waitFor(); } },
  {
    name: 'workbench-acp-diff-more', title: 'Chat/ACP · 差异视图的更多菜单', state: 'one toolbar row, its more menu open', acpMode: 'review',
    run: async (page) => {
      await page.locator('[data-tool="inspector"]').click();
      await page.locator('[data-acp-inspector-file]').first().click();
      const drawer = page.locator('[data-acp-diff-drawer]');
      await drawer.locator('[data-diff-hunk-group="1"]').waitFor();
      await drawer.locator('[data-acp-diff-drawer-more]').click();
      await page.locator('[data-acp-diff-more-item="copy-path"]').waitFor();
    },
  },
  {
    name: 'workbench-acp-plan-more', title: 'Chat/ACP · 从更多查看已完成的计划', state: 'finished plan opened from the title bar menu', acpMode: 'conversation',
    run: async (page) => {
      await page.locator('[data-acp-body="acp1"] table').waitFor();
      await page.locator('[data-tool="more"]').click();
      await page.locator('[data-acp-menu-plan]').click();
      await page.locator('[data-acp-plan-anchor] details[open]').waitFor();
    },
  },
  { name: 'workbench-acp-queue', title: 'Chat/ACP · 运行中排队与单行状态微条', state: 'running turn + layer-2 calm status/queue bar', acpMode: 'queue', run: async (page, { t }) => { await page.locator('[data-acp-state="running"]').waitFor(); await page.locator('[data-acp-queue]').waitFor(); } },
  { name: 'workbench-acp-diff-drawer', title: 'Chat/ACP · 变更与 Diff 审查抽屉', state: 'focused changes & diff review drawer', acpMode: 'conversation', run: async (page, { t }) => { await page.locator('[data-tool="inspector"]').click(); await page.locator('[data-acp-inspector]').waitFor(); const firstFile = page.locator('[data-acp-inspector-file]').first(); if (await firstFile.count()) { await firstFile.click(); await page.locator('[data-acp-diff-drawer]').waitFor(); } } },
  { name: 'workbench-acp-diff-error', title: 'Chat/ACP · Diff 读取失败清晰错误态', state: 'diff drawer file read error card', acpMode: 'diff-error', run: async (page, { t }) => { await page.locator('[data-tool="inspector"]').click(); await page.locator('[data-acp-inspector]').waitFor(); const scope = page.locator('[data-acp-inspector-scopes]').getByRole('radio', { name: /工作树|Git|worktree/i }).first(); if (await scope.count()) await scope.click(); await page.locator(`[data-acp-inspector-file="${acpDiffMissing}"]`).click(); await page.locator('[data-acp-diff-error-card]').waitFor(); } },
  { name: 'workbench-active', title: '工作台 · 活跃 PTY 终端与项目分组会话栏', state: 'active PTY session & project-grouped rail', fixedTheme: 'dark', run: async (page, { t }) => { await page.locator('.xterm-screen').first().waitFor(); } },
  {
    name: 'workbench-split', title: '工作台 · 双窗格分屏协作', state: 'split pane workbench',
    wideOnly: { minWidth: 1024, reason: '分屏只在工作台框体宽度 ≥860px 时展开（SessionWorkbench splitRoom），窄于此时会自动收起；720px 窗口没有分屏形态可截' },
    run: async (page, { t }) => {
      await chooseGridLayout(page, '2h');
      await page.getByRole('tab', { name: /Claude Code/ }).click();
      const screens = page.locator('.xterm-screen');
      await screens.nth(1).waitFor();
      // The right pane is narrower than the replayed transcript: wait for the repaint at its own width.
      await page.waitForFunction(() => [...document.querySelectorAll('.xterm-rows')].some((rows) => /npm run build/.test(rows.textContent ?? '')));
      // The click left the pointer on the rail row; move it off so the shot shows the row at rest.
      await page.mouse.move(0, 0);
    },
  },
  {
    name: 'workbench-macos-folded', title: 'macOS 原生顶栏 (40px) 与折叠的侧栏', state: 'macOS {x:14,y:20} traffic lights + 40px chrome + 76px macOS folded sidebar',
    acpMode: 'conversation', macos: true,
    wideOnly: { minWidth: 761, reason: '窗口 ≤760px 时导航改为单行顶栏，会话列表收进标题栏的切换器（shell.css 窄屏布局），侧栏只存在于宽屏' },
    run: async (page, { t }) => {
      await page.locator('[data-acp-body="acp1"] table').waitFor();
      await page.getByRole('button', { name: t('折叠侧栏'), exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.shell')?.getAttribute('data-sidebar-collapsed') === 'true');
      const geometry = await page.evaluate(() => {
        const sidebar = document.querySelector('.sidebar')?.getBoundingClientRect();
        const stageBar = document.querySelector('[data-window-titlebar]')?.getBoundingClientRect();
        const lights = document.querySelector('[data-capture-macos-lights]')?.getBoundingClientRect();
        const firstTitlebarInteractive = document.querySelector('[data-window-titlebar] button, [data-window-titlebar] [data-stage-title]')?.getBoundingClientRect();
        return {
          native: document.documentElement.dataset.native ?? '',
          sidebarW: sidebar ? Math.round(sidebar.width) : 0,
          chromeH: stageBar ? Math.round(stageBar.height) : 0,
          lightsRight: lights ? Math.round(lights.right) : 0,
          titleLeft: firstTitlebarInteractive ? Math.round(firstTitlebarInteractive.left) : 0,
        };
      });
      const expectedW = geometry.native === 'macos' ? 76 : 56;
      if (geometry.sidebarW !== expectedW) throw new Error(`Expected the ${expectedW}px folded sidebar, got ${geometry.sidebarW}px`);
      if (geometry.chromeH > 42 || geometry.chromeH < 38) throw new Error(`Expected 40px chrome height, got ${geometry.chromeH}px`);
      if (geometry.titleLeft < geometry.lightsRight + 4) throw new Error(`macOS traffic lights (${geometry.lightsRight}px) overlap titlebar content (${geometry.titleLeft}px)`);
    },
  },
  { name: 'workbench-acp-narrow', title: 'Chat/ACP · 720px 窄屏工作台适配', state: '720px minimum desktop width', acpMode: 'conversation', fixedWidth: 720, run: async (page, { t }) => { await page.locator('[data-acp-body="acp1"] table').waitFor(); } },
  {
    name: 'workbench-acp-suggestions', title: 'Chat/ACP · 建议下一句芯片（Tab 采纳）', state: 'agent-published follow-up suggestions above the composer', acpMode: 'suggestions',
    run: async (page, { t }) => {
      const body = page.locator('[data-acp-body="acp1"]');
      await body.locator('table').waitFor();
      await body.locator('[data-acp-suggestions] [data-acp-suggestion]').nth(2).waitFor();
    },
  },
  {
    name: 'workbench-acp-detail', title: 'Chat/ACP · 详细过程开启（Ctrl+O）', state: 'Ctrl+O detailed process: process, thoughts and tool steps open', acpMode: 'conversation',
    run: async (page, { t }) => {
      const body = page.locator('[data-acp-body="acp1"]');
      await body.locator('table').waitFor();
      await page.locator('[data-acp-input-wrap] textarea').focus();
      await page.keyboard.press('Control+o');
      await page.waitForFunction(() => document.querySelector('[data-acp-body="acp1"]')?.hasAttribute('data-acp-detail'));
      await body.getByText('pass 2').first().waitFor();
      await page.locator('[data-acp-input-wrap] textarea').blur();
    },
  },
  {
    name: 'workbench-acp-review-comments', title: 'Chat/ACP · Diff 审阅：保留 Hunk 与行级批注', state: 'first hunk kept and folded, line comment on the second, send-all bar', acpMode: 'review',
    run: async (page, { t }) => {
      await page.locator('[data-tool="inspector"]').click();
      await page.locator('[data-acp-inspector]').waitFor();
      await page.locator('[data-acp-inspector-file]').first().click();
      const drawer = page.locator('[data-acp-diff-drawer]');
      await drawer.locator('[data-diff-hunk-group="1"]').waitFor();
      await drawer.locator('[data-diff-hunk-group="0"] [data-diff-hunk-keep]').click();
      await drawer.locator('[data-diff-hunk-group="0"][data-folded="true"]').waitFor();
      const row = drawer.locator('[data-diff-hunk-group="1"] [data-op="insert"]').first();
      await row.hover();
      await row.locator('[data-diff-comment-add]').click();
      const input = drawer.locator('[data-diff-comment-input]');
      await input.fill('新增的 --radius-xl 还没有使用方，先确认是否需要。');
      await input.press('Control+Enter');
      await drawer.locator('[data-diff-comment-card]').waitFor();
      await drawer.locator('[data-acp-diff-comments-count]').waitFor();
      await page.mouse.move(0, 0);
    },
  },
  {
    name: 'workbench-acp-rewind', title: 'Chat/ACP · 回到此处（代码与对话）', state: 'rewind dialog: both / code / conversation with file preview', acpMode: 'rewind',
    run: async (page, { t }) => {
      const message = page.locator('[data-acp-body="acp1"] [data-item-id="u2"]');
      await message.waitFor();
      await message.hover();
      await message.locator('[data-acp-rewind]').click();
      const dialog = page.locator('[data-acp-rewind-dialog]');
      await dialog.locator('[data-acp-rewind-files]').getByText('workbench-toolbar.spec.ts').waitFor();
    },
  },
  {
    name: 'workbench-acp-steps', title: 'Chat/ACP · 步骤与子代理抽屉', state: '2-view right drawer: steps and subagent inspection', acpMode: 'conversation',
    run: async (page) => {
      await page.locator('[data-acp-body="acp1"] table').waitFor();
      await page.locator('[data-acp-body="acp1"] [data-acp-process-inspect]').first().click();
      await page.locator('[data-acp-inspector] [data-acp-steps-inspector]').waitFor();
    },
  },
  {
    name: 'workbench-acp-running-draft', title: 'Chat/ACP · 720px 运行中带草稿的动作行', state: 'running turn + draft: 排队发送 / 切换模式 / 停止 inside the card', acpMode: 'queue', fixedWidth: 720,
    run: async (page, { t }) => {
      await page.locator('[data-acp-state="running"]').waitFor();
      await page.locator('[data-acp-input-wrap] textarea').fill('完成后把失败用例单独列出来');
      const card = '[data-acp-body="acp1"] [data-acp-composer-card]';
      await page.locator(`${card} [data-acp-enqueue]`).waitFor();
      await assertInside(page, card, [`${card} [data-acp-enqueue]`, `${card} [data-acp-primary] button[data-variant="stop"]`], `${card} [data-acp-actions-row]`);
    },
  },
  {
    name: 'workbench-acp-subagents', title: 'Chat/ACP · 并行子任务（失败置顶、已完成收起）', state: '14 parallel subagents: failed and running rows first, completed ones in one line', acpMode: 'subagents',
    run: async (page) => { await page.locator('[data-acp-subagent-done-toggle="10"]').waitFor(); },
  },
  {
    name: 'workbench-acp-subagents-open', title: 'Chat/ACP · 并行子任务展开已完成', state: 'completed subagents listed, row details icon on hover', acpMode: 'subagents',
    run: async (page) => {
      await page.locator('[data-acp-subagent-done-toggle="10"]').click();
      await page.locator('[data-acp-subagent="r1"]').hover();
    },
  },
  {
    name: 'workbench-acp-history', title: 'Chat/ACP · 历史会话', state: 'native session history grouped by directory, search and footer fixed', acpMode: 'conversation',
    run: async (page, { t }) => {
      await page.locator('[data-tool="more"]').click();
      await page.locator('[data-workbench-menu="root"]').getByRole('menuitem', { name: t.contains('历史会话') }).click();
      await page.locator('dialog[open] [data-native-id]').nth(20).waitFor();
    },
  },
  {
    name: 'workbench-quick-input', title: '工作台 · 终端快捷输入', state: 'quick input: target, prompts, 更多 and search in one line', prompts: true, fixedTheme: 'dark',
    run: async (page, { t }) => {
      await page.locator('.xterm-screen').first().waitFor();
      await page.locator('[data-stage-quick-input]').click();
      await page.getByRole('region', { name: t('多行输入与提示词投递') }).getByRole('textbox').fill('先核对滚动用例\n再运行 npm run verify\n最后列出失败项');
    },
  },
];

export async function runWorkbenchCapture({ browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = 'zh', invocation = 'node scripts/capture-workbench.mjs' }) {
  const language = captureLanguage(locale);
  const t = await captureText(language);
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, 'capture-workbench-manifest.json');
  const tasks = planTasks(workbenchScenes, { themes, widths, full, only });
  const skipped = planSkips(workbenchScenes, { widths, only });
  const scale = Math.max(1, Number(process.env.CLIORA_CAPTURE_SCALE ?? '1') || 1);
  const shots = [];
  const failures = [];
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: shotName, scenario: scene.name, title: scene.title, file, theme, width, locale: language, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let context = null;
    let page = null;
    try {
      context = await browser.newContext({
        viewport: captureViewport(width, width <= 760 ? 860 : 940),
        deviceScaleFactor: scale,
        locale: browserLocale(language),
        colorScheme: theme,
        reducedMotion: 'reduce',
        ...(scene.macos ? { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' } : {}),
      });
      page = await context.newPage();
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await installWorkbenchFixture(page, { theme, empty: !!scene.empty, acpMode: scene.acpMode ?? null, remoteState: scene.remoteState ?? null, prompts: !!scene.prompts, locale: browserLocale(language) });
      await page.addInitScript(installPromptFixtureBridge);
      if (scene.macos) await installMacosChrome(page);
      await page.goto(url);
      await page.getByText(t('正在读取本机设置')).waitFor({ state: 'hidden' }).catch(() => {});
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await openPage(page, t, '工作台');
      await scene.run(page, { theme, width, t });
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: shotName, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow) failures.push({ type: 'overflow', name: shotName, theme, width, over });
    } catch (error) {
      const message = String(error?.message ?? error).split('\n').slice(0, 3).join(' | ');
      shot.actionError = message;
      failures.push({ type: 'scenario', name: shotName, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
      await context?.close().catch(() => {});
    }
  });
  return writeGallery(out, {
    title: '工作台与 Chat/ACP 捕获',
    manifestName: 'capture-workbench-manifest.json',
    description: '覆盖启动器、对话主栏、过程胶囊与 Ctrl+O 详细过程、并行子任务、历史会话、Git 与文件面板、终端快捷输入、输入卡与建议下一句、阻塞卡、Diff 抽屉（保留 Hunk 与批注）、回到此处、PTY 分屏、macOS 折叠会话面板与 720px 窄屏。',
    invocation,
    shots,
    failures,
    skipped,
    prune,
    locale: language,
  });
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCaptureArgs(process.argv.slice(2));
  if (parsed.list) { console.log(workbenchScenes.map((s) => s.name).join('\n')); process.exit(0); }
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/ui-workbench'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = await chromium.launch();
    for (const locale of resolveCaptureLocales(process.argv.slice(2))) {
      const manifest = await runWorkbenchCapture({ browser, url: server.url, out: localeOut(out, locale), ...parsed, locale, invocation: ['node', 'scripts/capture-workbench.mjs', ...process.argv.slice(2)].join(' ') });
      console.log(JSON.stringify({ out: localeOut(out, locale), locale, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
      if (!manifest.success) process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
