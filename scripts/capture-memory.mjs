/** Synthetic memory screens (工具 → 记忆) for visual inspection; never platform acceptance evidence. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  browserLocale, captureLanguage, captureText, captureViewport, findOverflow, isMainModule, localeOut, localeSuffix, openCli, parseCaptureArgs, planTasks,
  previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
} from './capture-ready.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();
const doc = (name, description, type, daysAgo, body) => `---\nname: ${name}\ndescription: "${description}"\nmetadata:\n  node_type: memory\n  type: ${type}\n  originSessionId: 0f6c2a5e-8f0b-4f61-9a43-2d1b6f0c11aa\n  modified: ${iso(daysAgo)}\n---\n\n${body}\n`;

export const fixtures = {
  qoder_cn: {
    name: 'Qoder CN', switchShared: false, nativeFileNames: true,
    switchGroups: [
      { id: 'autoMemoryUserScopeEnabled', scope: 'global', enabled: null, detail: '跟随原生默认，当前生效状态未知' },
      { id: 'autoMemoryEnabled', scope: 'project', enabled: null, detail: '跟随原生默认，当前生效状态未知' },
    ],
    management: { scope: { global: true, project: true }, targets: ['project'], operations: ['list', 'open', 'create', 'edit', 'delete', 'master_switch'], limitation: '用户和项目记忆分别使用用户设置中的原生开关；原生不支持单条启停。' },
    stores: [
      { label: '用户记忆', scope: 'global', directory: 'C:/Users/dev/.qoder-cn/memory', inUse: false, entries: { preferences: doc('用户偏好', '简洁回答，使用中文', 'user', 1, '项目说明与提交记录采用中文。') } },
      { label: 'C--Users-dev-project-cliora', scope: 'project', directory: 'C:/Users/dev/.qoder-cn/projects/C--Users-dev-project-cliora/memory', inUse: false, entries: { architecture: doc('项目架构', '原生适配器与共享服务边界', 'project', 2, '配置、记忆目录和协议由适配器提供，共享事务服务负责安全写入。') } },
    ],
  },
  // Keys are registry ids: the page resolves the CLI icon from them.
  claude_code: {
    name: 'Claude Code', switchShared: true,
    management: { scope: { global: false, project: true }, targets: ['project'], operations: ['list', 'open', 'create', 'edit', 'delete', 'master_switch'], limitation: 'Claude Code 无单条记忆启停；总开关映射用户级 settings.json 的 autoMemoryEnabled。' },
    stores: [
      {
        label: 'C:\\Users\\dev\\project\\cliora', directory: 'C:/Users/dev/.claude/projects/C--Users-dev-project-cliora/memory', entries: {
          user_profile: doc('user-profile', 'User works in Chinese, terse directives, expects autonomous problem solving', 'user', 2, 'The user communicates in Chinese with short, high-level directives.\n\n- Prefers **autonomous decisions**\n- Expects verification evidence with every change'),
          'release-ritual': doc('release-ritual', '五处版本文件→chore 提交→push main→vX.Y.Z tag；已发布 tag 不移动', 'project', 5, '## 发布流程\n\n1. 同步五处版本文件\n2. 提交 `chore: release vX.Y.Z`\n3. 推送 main 后打 tag\n\nRelated: [[linux-build-server]] · [[missing-note]]'),
          feedback_requirement_docs: doc('requirement-docs-new-not-revise', '延续已关闭 workflow 的需求时新建独立需求文档', 'feedback', 1, '对已关闭 workflow 交付的需求做后续强化时，新建独立需求文档。'),
          'linux-build-server': doc('linux-build-server', 'Debian 13 构建机；GUI 冒烟需要 DBus+Xvfb', 'reference', 12, '构建机 Debian 13。\n\n```bash\nxvfb-run -a dbus-run-session ./cliora\n```'),
        },
      },
      { label: 'C:\\Users\\dev\\project\\empty-store', directory: 'C:/Users/dev/.claude/projects/C--Users-dev-project-empty-store/memory', entries: {} },
    ],
  },
  alpha: {
    name: 'Alpha', switchShared: false,
    management: { scope: { global: true, project: true }, targets: ['project'], operations: ['list', 'open', 'create', 'edit', 'delete', 'master_switch', 'item_enable'] },
    stores: [
      { label: '全局', directory: 'C:/Users/dev/.alpha/memory', scope: 'global', entries: { 'coding-style': '# Coding style\n\nTwo-space indentation, single quotes.', 'commit-format': 'Use `fix:` and `feat:` prefixes.' } },
      { label: '项目 · 栖点', directory: 'C:/Users/dev/.alpha/projects/cliora', projectPath: 'C:/Projects/cliora', inUse: false, entries: { 'adapter-rules': 'Adapters stay under the two adapter roots.' } },
    ],
    disabled: ['commit-format'],
  },
  beta: {
    name: 'Beta', switchShared: false,
    management: { scope: { global: true, project: false }, targets: [], operations: ['list', 'open'], limitation: '只读存储，不能新建、编辑、删除或启停' },
    stores: [{ label: '全局', directory: 'C:/Users/dev/.beta/memory', scope: 'global', entries: { 'beta-note': '# Beta note\n\nRead-only memory written by the CLI.' } }],
  },
  delta: {
    name: 'Delta', switchShared: true,
    management: { scope: { global: false, project: true }, targets: ['project'], operations: ['list', 'open', 'create', 'edit', 'delete', 'master_switch'] },
    stores: [],
  },
};

export function installMock(seed) {
  const state = { ...seed, off: seed.off ?? false };
  const tools = Object.keys(state.fixtures);
  const registered = tools.map((id) => ({ id, name: state.fixtures[id].name, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false, launchForm: 'terminal', nativeConfig: { state: 'available', reason: '' }, launch: { state: 'planned', reason: '' }, resume: { state: 'planned', reason: '' }, resources: { state: 'planned', reason: '' }, history: { state: 'planned', reason: '' }, management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false, memory: state.fixtures[id].management } }));
  const targetOf = (toolId, store) => ({ toolId, scope: store.scope ?? 'project', projectPath: store.projectPath ?? null, storeDirectory: store.directory });
  const aggregate = (toolId) => {
    const fixture = state.fixtures[toolId];
    const entries = [];
    const stores = [];
    for (const store of (state.emptyQoder && toolId === 'qoder_cn' ? [] : fixture.stores)) {
      const inUse = state.off && fixture.switchShared ? false : store.inUse ?? true;
      const detail = inUse ? '' : '记忆当前未使用';
      const target = targetOf(toolId, store);
      stores.push({ label: store.label, directory: store.directory, target, inUse, detail, entryCount: Object.keys(store.entries).length });
      for (const id of Object.keys(store.entries)) entries.push({ id, path: `${store.directory}/${id}.md`, enabled: !(fixture.disabled ?? []).includes(id), fingerprint: state.unreadable === id ? '' : `fp-${id}`, readError: state.unreadable === id ? '文件暂时被其它进程独占，请重试' : undefined, sourceLabel: store.label, target, inUse, detail });
    }
    return { toolId, entries, failedSources: [], stores, switchShared: fixture.switchShared, switchGroups: fixture.switchGroups, nativeFileNames: fixture.nativeFileNames };
  };
  const find = (target, id) => state.fixtures[target.toolId].stores.find((store) => store.directory === target.storeDirectory)?.entries[id];
  Object.assign(window, {
    isTauri: true,
    __TAURI_INTERNALS__: {
      invoke: async (command, args = {}) => {
        if (command === 'get_bootstrap' || command === 'set_theme') return { preferences: { schema_version: 1, managed_tools: tools, theme: state.theme, tool_icons: {} }, tools: registered.map((item) => ({ id: item.id, name: item.name, installation: 'not_checked', configuration: 'not_checked' })) };
        if (command === 'list_cli_adapters') return { registered, managedIds: tools, preservedUnknown: [] };
        if (command === 'list_projects') return [{ id: 'cliora', name: '栖点', path: 'C:\\Users\\dev\\project\\cliora', available: true, preferredTool: null, lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {} }];
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_registered_tool_workspace' || command === 'get_registered_tool_context') return { effectiveContextId: null, probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], installUrl: '', upgradeHint: '', dependencies: [], installCommand: null, upgradeCommand: null, providerPresets: [] }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'list_all_memories') return aggregate(args.toolId);
        if (command === 'read_memories') return args.requests.map(({ target, id }) => state.unreadable === id ? { document: null, error: '文件暂时被其它进程独占，请重试' } : ({ document: { id, path: `${target.storeDirectory}/${id}.md`, text: find(target, id) ?? '', fingerprint: `fp-${id}`, enabled: true, inUse: true, detail: '' }, error: null }));
        if (command === 'read_memory') { const text = find(args.target, args.id) ?? ''; return { id: args.id, path: `${args.target.storeDirectory}/${args.id}.md`, text, fingerprint: `fp-${args.id}`, enabled: true, inUse: true, detail: '' }; }
        if (['save_memory', 'delete_memory', 'set_memory_enabled'].includes(command)) return null;
        if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
        return null;
      },
    },
  });
}

export const memoryScenarios = [
  { name: 'claude-overview', daily: true, tool: 'Claude Code', state: 'grouped memory overview' },
  { name: 'claude-edit', daily: true, tool: 'Claude Code', state: 'editing memory document', run: async (page, { t }) => { await page.getByRole('button', { name: /User profile/i }).first().click(); await page.getByRole('button', { name: t('编辑'), exact: true }).click(); await page.getByRole('textbox', { name: t('记忆正文') }).click(); await page.keyboard.press('End'); await page.keyboard.type(' 已编辑'); } },
  { name: 'qoder-partial-read', daily: true, tool: 'Qoder CN', state: 'partial read error preserved', seed: { unreadable: 'architecture' } },
  { name: 'read-only', daily: true, tool: 'Beta', state: 'read-only memory store', run: async (page, { t }) => { await page.getByRole('button', { name: /Beta note|beta-note/i }).first().click(); } },
  { name: 'engine-switches', tool: 'Alpha', state: 'per-item enable switches', run: async (page, { t }) => { await page.getByRole('button', { name: /Commit format/i }).click(); } },
  { name: 'claude-filter', tool: 'Claude Code', state: 'filtered by feedback type', run: async (page, { t }) => { await page.getByRole('button', { name: t('反馈'), exact: true }).click(); } },
  { name: 'claude-off', tool: 'Claude Code', state: 'master switch off', seed: { off: true } },
  { name: 'empty', tool: 'Delta', state: 'empty memory store' },
];

export async function runMemoryCapture({ browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = 'zh', invocation = 'node scripts/capture-memory.mjs' }) {
  const language = captureLanguage(locale);
  const t = await captureText(language);
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, 'capture-memory-manifest.json');
  const pool = !only && !full ? memoryScenarios.filter((s) => s.daily) : memoryScenarios;
  const tasks = planTasks(pool, { themes, widths, full, only });
  const shots = [];
  const failures = [];
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, file, theme, width, locale: language, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({ viewport: captureViewport(width, 940), locale: browserLocale(language), colorScheme: theme, reducedMotion: 'reduce' });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await page.addInitScript(installMock, { fixtures, theme, ...(scene.seed ?? {}) });
      await page.goto(url);
      await openCli(page, scene.tool, t);
      await page.getByRole('tab', { name: t('记忆'), exact: true }).click();
      await page.getByRole('button', { name: t('刷新记忆'), exact: true }).waitFor();
      await scene.run?.(page, { t });
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
    } catch (error) {
      const message = String(error?.message ?? error).split('\n')[0];
      shot.actionError = message;
      failures.push({ type: 'scenario', name: scene.name, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
    }
  });
  return writeGallery(out, {
    title: '记忆管理捕获',
    manifestName: 'capture-memory-manifest.json',
    description: '合成 IPC 记忆分组、编辑、部分读取失败、只读与开关状态。',
    invocation,
    shots,
    failures,
    prune,
    locale: language,
  });
}

if (isMainModule(import.meta.url)) {
  const parsed = parseCaptureArgs(process.argv.slice(2));
  if (parsed.list) { console.log(memoryScenarios.map((s) => s.name).join('\n')); process.exit(0); }
  const out = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/ui-memory'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = await chromium.launch();
    for (const locale of resolveCaptureLocales(process.argv.slice(2))) {
      const manifest = await runMemoryCapture({ browser, url: server.url, out: localeOut(out, locale), ...parsed, locale, invocation: ['node', 'scripts/capture-memory.mjs', ...process.argv.slice(2)].join(' ') });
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
