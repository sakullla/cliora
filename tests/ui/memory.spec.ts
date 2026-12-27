import { type Page } from '@playwright/test';
import { expect, freshPage, test } from './sharedPage';
import { openCli } from './cli-switcher';
import { expectReadable } from './text-fit';
import { expectToastClear } from './toastCover';

type MemoryTargetArgs = { toolId?: string; scope?: string; projectPath?: string | null; contextId?: string | null; storeDirectory?: string };
type MemoryCall = { command: string; args: { toolId?: string; target?: MemoryTargetArgs; request?: { target?: MemoryTargetArgs; id?: string | null; text?: string; baseline?: string; confirmExternal?: boolean; enabled?: boolean }; id?: string; requests?: { target: MemoryTargetArgs; id: string }[]; groupId?: string; enabled?: boolean } };

const readOnlyLimitation = '只读存储，不能新建、编辑、删除或启停';

const alphaGlobalStore = 'C:/home/.alpha/memory';
const alphaAStore = 'C:/home/.alpha/projects/a';
const alphaBStore = 'C:/home/.alpha/projects/b';
const betaStore = 'C:/home/.beta/memory';
const epsilonStores = ['C:/home/.epsilon/projects/one/memory', 'C:/home/.epsilon/projects/two/memory'];

function memoryCalls(page: Page) {
  return page.evaluate(() => (window as unknown as { __memory: { calls: MemoryCall[] } }).__memory.calls);
}

async function setMode(page: Page, mode: string) {
  await page.evaluate(value => { (window as unknown as { __memory: { mode: string } }).__memory.mode = value; }, mode);
}

async function install(page: Page, options: { catalog?: 'none' | 'session' | 'memory'; suggestion?: string | null; mode?: string; copies?: number; backend?: 'local' | 'off' | 'hindsight' | 'mnemopi' | 'sharpshooter' | 'future-backend'; zetaFailure?: string } = {}) {
  const catalog = options.catalog ?? 'memory';
  const suggestion = options.suggestion === undefined ? 'C:/A' : options.suggestion;
  const copies = options.copies ?? 0;
  const backend = options.backend ?? null;
  const zetaFailure = options.zetaFailure ?? null;
  const storePaths = { alphaGlobal: alphaGlobalStore, alphaA: alphaAStore, alphaB: alphaBStore, beta: betaStore, epsilon: epsilonStores };
  await page.addInitScript(({ catalog: kind, suggestion: suggested, mode, stores, copies, backend: initialBackend, zetaFailure: zetaFailureReason }) => {
    const state = {
      mode,
      backend: initialBackend as string | null,
      reads: 0,
      deleted: [] as string[],
      texts: {
        'a-note': 'from-a', 'b-note': 'from-b', 'beta-note': 'from-beta', 'global-note': 'from-global', 'one-note': 'from-one', 'two-note': 'from-two',
        ...Object.fromEntries(Array.from({ length: copies }, (_, index) => [`copy-${index}`, `---\nname: Requirement docs new not revise ${index}\ndescription: 延续已关闭 workflow 的需求时新建独立需求文档，不复用旧编号，避免和已发布的需求混在一起。\ntype: ${['user', 'feedback', 'project', 'reference'][index % 4]}\nmodified: 2026-10-${String((index % 20) + 1).padStart(2, '0')}T08:00:00Z\n---\n\n本机 Windows 宿主机跑不了 player 真实子进程测试用例。\n`])),
      } as Record<string, string>,
      fingerprints: {} as Record<string, string>,
      failSource: null as string | null,
      calls: [] as MemoryCall[],
    };
    (window as unknown as { __memory: typeof state }).__memory = state;
    // The suggestion is the stored workspace context of the project-only CLI (delta).
    if (suggested) localStorage.setItem('cliora:workspace-context', JSON.stringify({ delta: { scope: 'project', projectPath: suggested, resource: 'config' }, ...(initialBackend || zetaFailureReason ? { zeta: { scope: 'project', projectPath: suggested, resource: 'config' } } : {}) }));
    else localStorage.removeItem('cliora:workspace-context');
    const full = ['list', 'open', 'create', 'edit', 'delete', 'master_switch', 'item_enable'];
    const base = (id: string, name: string, memory?: unknown) => ({
      id, name, interfaceFormats: [], projectModelOverride: false, yoloAvailable: false, launchForm: 'terminal',
      nativeConfig: { state: 'available', reason: '' }, launch: { state: 'planned', reason: '' }, resume: { state: 'planned', reason: '' },
      resources: { state: 'planned', reason: '' }, history: { state: 'planned', reason: '' },
      management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false, ...(memory ? { memory } : {}) },
    });
    const registered = kind === 'none'
      ? [base('codex', 'Codex')]
      : kind === 'session'
        ? [base('gamma', 'Gamma')]
        : [
          base('alpha', 'Alpha', { scope: { global: true, project: true }, targets: ['project'], operations: full }),
          base('beta', 'Beta', { scope: { global: true, project: false }, targets: [], operations: ['list', 'open'], limitation: '只读存储，不能新建、编辑、删除或启停' }),
          base('gamma', 'Gamma'),
          base('delta', 'Delta', { scope: { global: false, project: true }, targets: ['project'], operations: full }),
          base('epsilon', 'Epsilon', { scope: { global: false, project: true }, targets: ['project'], operations: ['list', 'open', 'create', 'edit', 'delete', 'master_switch'] }),
          ...(initialBackend || zetaFailureReason ? [base('zeta', 'Zeta', { scope: { global: false, project: true }, targets: ['project'], operations: ['list', 'open', 'create', 'edit', 'master_switch'], limitation: 'OMP 记忆按项目存放；只有 memory.backend=local 时提供本机 Markdown 管理。' })] : []),
        ];
    const ids = registered.map(item => item.id);
    const workspace = () => ({
      effectiveContextId: null,
      probe: { selectedPath: null, installations: [], nativeFiles: [], nativeWrites: { state: 'unknown', reason: '' }, interfaceFormats: [], installUrl: '', upgradeHint: '', dependencies: [], installCommand: null, upgradeCommand: null, providerPresets: [] },
      profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null,
    });
    const off = () => state.mode === 'master-off';
    const entry = (id: string, store: string, sourceLabel: string, target: Record<string, unknown>) => ({
      id, path: `${store}/${id}.md`, enabled: true, fingerprint: state.fingerprints[id] ?? `fp-${id}`, sourceLabel, target, inUse: !off(), detail: off() ? '记忆当前未使用' : '',
    });
    const summarize = (entries: ReturnType<typeof entry>[], labels: [string, string, Record<string, unknown>][]) => labels.map(([label, directory, target]) => ({
      label, directory, target, inUse: !off(), detail: off() ? '记忆当前未使用' : '', entryCount: entries.filter(item => item.target === target).length,
    }));
    const aggregateFor = (toolId: string) => {
      if (toolId === 'beta') {
        const target = { toolId: 'beta', scope: 'global', projectPath: null, storeDirectory: stores.beta };
        const entries = [entry('beta-note', stores.beta, '全局', target)];
        return { toolId, failedSources: [], entries, stores: summarize(entries, [['全局', stores.beta, target]]), switchShared: false };
      }
      if (toolId === 'epsilon') {
        const one = { toolId: 'epsilon', scope: 'project', projectPath: null, storeDirectory: stores.epsilon[0] };
        const two = { toolId: 'epsilon', scope: 'project', projectPath: null, storeDirectory: stores.epsilon[1] };
        const entries = [entry('one-note', stores.epsilon[0], 'C:\\Work\\one', one), entry('two-note', stores.epsilon[1], 'C:\\Work\\two', two)];
        const three = { toolId: 'epsilon', scope: 'project', projectPath: null, storeDirectory: 'C:/home/.epsilon/projects/three/memory' };
        return { toolId, failedSources: [], entries, stores: summarize(entries, [['C:\\Work\\one', stores.epsilon[0], one], ['C:\\Work\\two', stores.epsilon[1], two], ['C:\\Work\\three', 'C:/home/.epsilon/projects/three/memory', three]]), switchShared: true };
      }
      if (toolId === 'zeta') {
        const backend = state.backend ?? 'hindsight';
        const bankNote = '；本机仍有 1 个项目的 local Markdown 记忆文件，当前后端不读取，Cliora 不删除或重建';
        const storage = backend === 'local'
          ? '本机 Markdown（MEMORY.md、memory_summary.md、learned.md）'
          : backend === 'off'
            ? '原生默认 off；本机 Markdown 文件保留但 OMP 不读取'
            : backend === 'mnemopi'
              ? '本机 Mnemopi SQLite 数据库；不读取本机 Markdown 记忆文件'
              : backend === 'sharpshooter'
                ? '按项目的 Sharpshooter 决策文件与队列；不读取 MEMORY.md 记忆族'
                : backend === 'future-backend'
                  ? '未核实后端；OMP 18.20.2 忽略该值并使用默认 off'
                  : '远程 Hindsight bank（另含 hindsight-outbox 投递队列）；本机 Markdown 文件不参与';
        const localDetail = `当前后端：local（${storage}）；OMP 直接读取 MEMORY.md、memory_summary.md 与 learned.md，Cliora 对这些文件的编辑会写回原文件；只管理这三个文件，不编辑生成的 skills/，也不提供删除或单条启停；本机有 1 个项目的 local Markdown 记忆文件`;
        const detail = backend === 'future-backend'
          ? `memory.backend 为未核实值 future-backend；OMP 18.20.2 会忽略并使用默认 off，Cliora 保留原值不改写；选择“开”会被拒绝，请先在 OMP 原生配置中修复${bankNote}`
          : backend === 'local'
            ? localDetail
            : backend === 'off'
              ? `当前后端：off（${storage}）；Cliora 不把磁盘上的旧 Markdown 文件当作当前记忆${bankNote}`
              : `当前后端：${backend}（${storage}）；该数据由 OMP 原生后端管理，Cliora 不展示为本地 Markdown；记忆界面的开关只写 local/off，选择“开”会替换当前值${bankNote}`;
        if (zetaFailureReason) return { toolId, failedSources: [{ label: 'OMP 记忆根目录无法枚举', reason: zetaFailureReason }], entries: [], stores: [], switchShared: true, switchGroups: [{ id: 'memory.backend', scope: 'project', enabled: true, detail: localDetail }] };
        if (backend !== 'local') return { toolId, failedSources: [], entries: [], stores: [], switchShared: true, switchGroups: [{ id: 'memory.backend', scope: 'project', enabled: false, detail }] };
        const target = { toolId: 'zeta', scope: 'project', projectPath: 'C:/A', storeDirectory: 'C:/home/.omp/agent/memories/--c--a--' };
        const entries = ['learned', 'memory_summary'].map(id => entry(id, 'C:/home/.omp/agent/memories/--c--a--', '--c--a--', target));
        return { toolId, failedSources: [], entries, stores: summarize(entries, [['--c--a--', 'C:/home/.omp/agent/memories/--c--a--', target]]).map(store => ({ ...store, inUse: true, detail: '' })), switchShared: true, switchGroups: [{ id: 'memory.backend', scope: 'project', enabled: true, detail }] };
      }
      if (toolId !== 'alpha') return { toolId, failedSources: [], entries: [], stores: [], switchShared: false };
      const globalTarget = { toolId: 'alpha', scope: 'global', projectPath: null, storeDirectory: stores.alphaGlobal };
      const aTarget = { toolId: 'alpha', scope: 'project', projectPath: 'C:/A', storeDirectory: stores.alphaA };
      const bTarget = { toolId: 'alpha', scope: 'project', projectPath: 'C:/B', storeDirectory: stores.alphaB };
      const entries = [
        entry('global-note', stores.alphaGlobal, '全局', globalTarget),
        entry('a-note', stores.alphaA, '项目 · 栖点 A', aTarget),
        entry('b-note', stores.alphaB, '项目 · 栖点 B', bTarget),
        ...Array.from({ length: copies }, (_, index) => entry(`copy-${index}`, stores.alphaA, '项目 · 栖点 A', aTarget)),
      ].filter(item => !state.deleted.includes(item.id));
      const failedSources = state.failSource ? [{ label: state.failSource, reason: '项目目录不存在或无法访问' }] : [];
      return { toolId, entries, failedSources, stores: summarize(entries, [['全局', stores.alphaGlobal, globalTarget], ['项目 · 栖点 A', stores.alphaA, aTarget], ['项目 · 栖点 B', stores.alphaB, bTarget]]), switchShared: false };
    };
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: MemoryCall['args'] = {}) => {
          state.calls.push({ command, args });
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ids, theme: 'system', tool_icons: {} }, tools: registered.map(item => ({ id: item.id, name: item.name })) };
          if (command === 'list_cli_adapters') return { registered, managedIds: ids, preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
          if (command === 'get_registered_tool_workspace' || command === 'get_registered_tool_context') return workspace();
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_all_memories') return aggregateFor(args.toolId ?? '');
          if (command === 'read_memories') return (args.requests ?? []).map(({ id }) => ({ document: state.mode === 'read-fail' ? null : { id, path: `${id}.md`, text: state.texts[id] ?? 'hello', fingerprint: state.fingerprints[id] ?? `fp-${id}`, enabled: true, inUse: !off(), detail: '' }, error: state.mode === 'read-fail' ? 'read failed' : null }));
          if (command === 'read_memory') {
            state.reads += 1;
            if (state.mode === 'read-fail') throw new Error('无法读取记忆，请重试');
            const id = args.id ?? '';
            const fingerprint = state.mode === 'fingerprint' ? `external-${state.reads}` : (state.fingerprints[id] ?? `fp-${id}`);
            return { id, path: `${id}.md`, text: state.texts[id] ?? 'hello', fingerprint, enabled: true, inUse: !off(), detail: off() ? '记忆当前未使用' : '' };
          }
          if (command === 'save_memory') {
            if (state.mode === 'save-fail') throw new Error('无法保存记忆，请重试');
            if (state.mode === 'external-error' && !args.request?.confirmExternal) throw new Error('记忆已被外部修改，确认后才会写入，请重试');
            const id = args.request?.id ?? '';
            const text = args.request?.text ?? '';
            state.texts[id] = text;
            state.fingerprints[id] = 'fp-saved';
            return { id, path: `${id}.md`, text, fingerprint: 'fp-saved', enabled: true, inUse: true, detail: '' };
          }
          if (command === 'delete_memory') {
            if (state.mode === 'delete-fail') throw new Error('无法删除记忆，请重试');
            if (args.request?.id) state.deleted.push(args.request.id);
            return null;
          }
          if (command === 'set_memory_enabled') return null;
          if (command === 'set_memory_switch_group') {
            if (args.groupId === 'memory.backend') {
              if ((state.backend ?? 'hindsight') === 'future-backend' && args.enabled) throw new Error('memory.backend 为未核实值 future-backend；Cliora 不会覆盖未知值，请先在 OMP 原生配置中修复');
              state.backend = args.enabled ? 'local' : 'off';
            }
            return null;
          }
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return () => {};
          return null;
        },
      },
    });
  }, { catalog, suggestion, mode: options.mode ?? 'normal', stores: storePaths, copies, backend, zetaFailure });
}


async function openWorkspace(page: Page) {
  await page.goto('/');
  await expect(page.getByText('正在读取本机设置')).toBeHidden();
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('heading', { name: '工具' })).toBeVisible();
}

async function openMemory(page: Page, tool = 'Alpha') {
  await openWorkspace(page);
  if (tool !== 'Alpha') await openCli(page, tool);
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(page.getByRole('region', { name: '记忆' })).toBeVisible();
}

const entryButton = (page: Page, id: string) => page.getByRole('navigation', { name: '记忆列表' }).locator(`button[data-entry-id="${id}"]`);
const reader = (page: Page) => page.getByRole('article');
const editor = (page: Page) => page.getByRole('textbox', { name: '记忆正文' });
async function editEntry(page: Page, id: string) {
  await entryButton(page, id).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page)).toBeVisible();
}

test('the memory tab stays out of the workspace and navigation when no CLI declares it', async ({ page }) => {
  await install(page, { catalog: 'none', suggestion: null });
  await openWorkspace(page);
  await expect(page.getByRole('tab', { name: '记忆', exact: true })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记忆', exact: true })).toHaveCount(0);
});

test('the memory list leads with title, summary, and user or project scope', async ({ page }) => {
  await install(page);
  await openMemory(page);
  const region = page.getByRole('region', { name: '记忆' });
  const list = page.getByRole('navigation', { name: '记忆列表' });
  const global = entryButton(page, 'global-note');
  const projectA = entryButton(page, 'a-note');
  const projectB = entryButton(page, 'b-note');
  await expect(list.getByRole('button')).toHaveCount(3);
  await expect(global).toContainText('Global note');
  await expect(global).toContainText('from-global');
  await expect(global).toContainText('用户');
  await expect(global).not.toContainText('global-note.md');
  await expect(global).not.toContainText(alphaGlobalStore);
  await expect(projectA).toContainText('A note');
  await expect(projectA).toContainText('from-a');
  await expect(projectA).toContainText('项目');
  await expect(projectA).not.toContainText('a-note.md');
  await expect(projectA).not.toContainText(alphaAStore);
  await expect(projectB).toContainText('B note');
  await expect(projectB).toContainText('from-b');
  await expect(projectB).toContainText('项目');
  await page.getByRole('button', { name: '筛选来源' }).click();
  await page.getByRole('option', { name: /项目 · 栖点 B/ }).click();
  await expect(projectB).toBeVisible();
  await expect(global).toHaveCount(0);
  await expect(projectA).toHaveCount(0);
  await page.getByRole('button', { name: '筛选来源' }).click();
  await page.getByRole('option', { name: '全部来源' }).click();
  await expect(global).toBeVisible();
  // The workspace scope selector is hidden on this tab; no account selector either.
  await expect(page.getByRole('button', { name: '配置范围' })).toBeHidden();
  await expect(region.getByText(/账号/)).toHaveCount(0);
  await expect(region.getByText('3 条 · 3 个来源')).toBeVisible();
  expect((await memoryCalls(page)).filter(call => call.command === 'list_all_memories').every(call => call.args.toolId === 'alpha')).toBe(true);

  // A CLI without a verified memory declaration never offers the tab.
  await openCli(page, 'Gamma');
  await expect(page.getByRole('tab', { name: '记忆', exact: true })).toHaveCount(0);

  // A read-only CLI lists and reads but hides every write control.
  await openCli(page, 'Beta');
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await expect(page.getByTitle(readOnlyLimitation)).toBeVisible();
  await expect(region.getByRole('heading', { name: '记忆', exact: true })).toHaveCount(0);
  await expect(region.getByText(/跨会话保留/)).toHaveCount(0);
  await expect(entryButton(page, 'beta-note')).toContainText('Beta note');
  await expect(entryButton(page, 'beta-note')).toContainText('from-beta');
  await expect(entryButton(page, 'beta-note')).toContainText('用户');
  await expect(entryButton(page, 'beta-note')).not.toContainText('beta-note.md');
  await expect(page.getByRole('button', { name: '新建记忆' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /删除/ })).toHaveCount(0);
  await expect(page.getByRole('switch')).toHaveCount(0);
  await entryButton(page, 'beta-note').click();
  await expect(reader(page).getByRole('region', { name: '记忆正文' })).toContainText('from-beta');
  // The document states the reason in one strip instead of a badge repeating it.
  await expect(reader(page).getByText(`只读来源：${readOnlyLimitation}`)).toBeVisible();
  await expect(reader(page).getByText('只读', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存记忆' })).toHaveCount(0);
  // The shared header close returns to the list with focus on the entry it came from.
  await reader(page).getByRole('button', { name: '关闭详情', exact: true }).click();
  await expect(reader(page)).toHaveCount(0);
  await expect(entryButton(page, 'beta-note')).toBeFocused();
});

test('a failed source is noted inline and does not block the other stores', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await page.evaluate(() => { (window as unknown as { __memory: { failSource: string } }).__memory.failSource = '项目 · 缺失'; });
  await page.getByRole('button', { name: '刷新记忆' }).click();
  await expect(page.getByText('来源「项目 · 缺失」暂时无法读取：项目目录不存在或无法访问。其余来源不受影响。')).toBeVisible();
  await expect(entryButton(page, 'a-note')).toBeVisible();
  await expect(entryButton(page, 'b-note')).toBeVisible();
  await expect(entryButton(page, 'global-note')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('open, edit, and save carry the entry target and only affect that store', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await entryButton(page, 'a-note').click();
  await expect(reader(page).getByRole('region', { name: '记忆正文' })).toContainText('from-a');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(editor(page)).toHaveText('from-a');
  await expect(page.getByRole('button', { name: '保存记忆' })).toBeDisabled();
  await editor(page).fill('edited-a');
  await expect(page.getByText('有未保存的更改')).toBeVisible();
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'save_memory').length).toBe(1);
  const saved = (await memoryCalls(page)).filter(call => call.command === 'save_memory');
  expect(saved[0].args.request).toMatchObject({ id: 'a-note', text: 'edited-a', baseline: 'from-a', confirmExternal: false, target: { toolId: 'alpha', scope: 'project', projectPath: 'C:/A', storeDirectory: alphaAStore } });
  // Saving returns to reading with the saved text.
  await expect(reader(page).getByRole('region', { name: '记忆正文' })).toContainText('edited-a');
  await expect(editor(page)).toHaveCount(0);
  // The aggregate reload keeps the other stores listed and untouched.
  await entryButton(page, 'b-note').click();
  await expect(reader(page)).toContainText('from-b');
  expect((await memoryCalls(page)).some(call => ['save_configuration_draft', 'begin_configuration_draft', 'update_configuration_draft', 'apply_registered_native_profile', 'apply_common_configuration', 'reapply_account_profile'].includes(call.command))).toBe(false);
  const lists = (await memoryCalls(page)).filter(call => call.command === 'list_all_memories');
  expect(lists.length).toBeGreaterThan(1);
  expect(lists.every(call => call.args.toolId === 'alpha')).toBe(true);
});

for (const english of [false, true]) test(`a save notice leaves every control free for the next save (${english ? 'English' : 'Chinese'})`, async ({ page }) => {
  await install(page);
  await page.setViewportSize({ width: 720, height: 780 });
  if (english) await page.addInitScript(() => {
    localStorage.setItem('cliora:language', 'en');
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = async (command: string, args: unknown) => {
      if (command !== 'set_language') return invoke(command, args);
      const bootstrap = await invoke('get_bootstrap');
      return { ...bootstrap, preferences: { ...bootstrap.preferences, language: 'en' } };
    };
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: english ? 'Pages' : '页面' }).getByRole('button', { name: english ? 'Tools' : '工具' }).click();
  await page.getByRole('tab', { name: english ? 'Memory' : '记忆', exact: true }).click();
  await page.locator('button[data-entry-id="a-note"]').click();
  const edit = page.getByRole('button', { name: english ? 'Edit' : '编辑', exact: true });
  const save = page.getByRole('button', { name: english ? 'Save memory' : '保存记忆' });
  const text = page.getByRole('textbox', { name: english ? 'Memory text' : '记忆正文' });
  // Tall enough for the editor to reach the bottom, where the save button and the notice used to meet.
  for (const round of [1, 2]) {
    await edit.click();
    if (round === 2) await expectToastClear(page);
    await text.fill(`${'line\n'.repeat(40)}round ${round}`);
    // The first notice is still up while the second save is pressed.
    if (round === 2) await expectToastClear(page);
    await save.click();
    await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'save_memory').length).toBe(round);
    await expect(page.locator('.toast[role="status"]')).toBeVisible();
    await expectToastClear(page);
    if (round === 1 && !english) {
      // Check the same live notice as the window grows, then exercise the second save at minimum width.
      for (const width of [1160, 1920, 720]) {
        await page.setViewportSize({ width, height: 780 });
        await expectToastClear(page);
      }
    }
  }
});

test('a notice waits while the pointer or the focus is on it, keeps its place, and then leaves by itself', freshPage('page.clock'), async ({ page }) => {
  await page.clock.install();
  await install(page);
  await openMemory(page);
  await editEntry(page, 'a-note');
  await editor(page).fill('edited-a');
  await page.getByRole('button', { name: '保存记忆' }).click();
  const notice = page.locator('.toast[role="status"]');
  await expect(notice).toContainText('已保存');
  await page.clock.runFor(200);
  await notice.hover();
  const place = await notice.boundingBox();
  await page.setViewportSize({ width: 1270, height: 715 });
  await page.clock.runFor(20_000);
  await expect(notice).toBeVisible();
  expect((await notice.boundingBox())!.width).toBe(place!.width);
  await page.mouse.move(2, 2);
  await notice.getByRole('button', { name: '关闭提示' }).focus();
  await page.clock.runFor(20_000);
  await expect(notice).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.clock.runFor(4_000);
  await expect(notice).toHaveCount(0);
});

test('a notice makes way for a control that appears under it, and lets presses through when there is no room', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await editEntry(page, 'a-note');
  await editor(page).fill('edited-a');
  await page.getByRole('button', { name: '保存记忆' }).click();
  const notice = page.locator('.toast[role="status"]');
  await expect(notice).toBeVisible();
  // The pointer still rests where the save button was; the notice does not come up under it.
  expect(await notice.evaluate((node) => node.matches(':hover'))).toBe(false);
  const cover = (box: { x: number; y: number; width: number; height: number }) => page.evaluate((rect) => {
    document.querySelector('[data-late-control]')?.remove();
    const button = document.createElement('button');
    button.dataset.lateControl = '';
    button.textContent = 'late control';
    button.style.cssText = `position:fixed;left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px;`;
    document.body.append(button);
  }, box);
  await cover((await notice.boundingBox())!);
  await expectToastClear(page);
  await cover({ x: 0, y: 0, ...page.viewportSize()! });
  await expect(page.locator('[data-toast-crowded]')).toHaveCount(1);
  expect(await notice.locator('.toast-text').evaluate((node) => {
    const box = node.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.hasAttribute('data-late-control');
  })).toBe(true);
  // Its own close button still works.
  await notice.getByRole('button', { name: '关闭提示' }).click();
  await expect(notice).toHaveCount(0);
});

test('unsaved edits ask once before switching to another entry', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await editEntry(page, 'a-note');
  await editor(page).fill('draft-a');
  await entryButton(page, 'b-note').click();
  await expect(page.getByRole('heading', { name: '放弃未保存的更改？' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.getByRole('button', { name: '取消' }).click();
  // Cancelling restores the original entry with its draft, not the clicked one.
  await expect(editor(page)).toHaveText('draft-a');
  await expect(entryButton(page, 'a-note')).toHaveAttribute('aria-current', 'true');
  await entryButton(page, 'b-note').click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.getByRole('button', { name: '放弃更改' }).click();
  await expect(reader(page)).toContainText('from-b');
  expect((await memoryCalls(page)).some(call => call.command === 'save_memory')).toBe(false);
});

test('delete asks for confirmation and cancel leaves the entry', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await entryButton(page, 'a-note').click();
  await page.getByRole('button', { name: '删除 a-note' }).click();
  await expect(page.getByRole('heading', { name: '删除记忆' })).toBeVisible();
  await page.getByRole('button', { name: '取消' }).click();
  await expect(entryButton(page, 'a-note')).toBeVisible();
  expect((await memoryCalls(page)).some(call => call.command === 'delete_memory')).toBe(false);
  await page.getByRole('button', { name: '删除 a-note' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(entryButton(page, 'a-note')).toHaveCount(0);
  const deleted = (await memoryCalls(page)).filter(call => call.command === 'delete_memory');
  expect(deleted).toHaveLength(1);
  expect(deleted[0].args.request).toMatchObject({ id: 'a-note', baseline: 'from-a', target: { toolId: 'alpha', scope: 'project', projectPath: 'C:/A', storeDirectory: alphaAStore } });
  await expect(entryButton(page, 'b-note')).toBeVisible();
});

test('an external fingerprint or save error waits for confirmation before writing', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await editEntry(page, 'a-note');
  await editor(page).fill('page-text');
  await setMode(page, 'fingerprint');
  await page.getByRole('button', { name: '保存记忆' }).click();
  const conflictDialog = page.getByRole('dialog', { name: '记忆已被外部修改' });
  await expect(conflictDialog).toBeVisible();
  const diffTable = conflictDialog.getByRole('table', { name: '逐行差异' });
  await expect(diffTable).toBeVisible();
  await expect(diffTable).toContainText('from-a');
  await expect(diffTable).toContainText('page-text');
  expect((await memoryCalls(page)).some(call => call.command === 'save_memory')).toBe(false);
  await conflictDialog.getByRole('button', { name: '取消' }).click();
  await expect(editor(page)).toHaveText('page-text');
  expect((await memoryCalls(page)).some(call => call.command === 'save_memory')).toBe(false);
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect(conflictDialog.getByRole('table', { name: '逐行差异' })).toBeVisible();
  await conflictDialog.getByRole('button', { name: '确认写入' }).click();
  await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'save_memory').length).toBe(1);
  expect((await memoryCalls(page)).find(call => call.command === 'save_memory')?.args.request).toMatchObject({ text: 'page-text', confirmExternal: true, target: { storeDirectory: alphaAStore } });

  await setMode(page, 'external-error');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).fill('page-text-again');
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect(conflictDialog).toBeVisible();
  await expect(conflictDialog.getByRole('table', { name: '逐行差异' })).toBeVisible();
  await expect(conflictDialog.getByRole('table', { name: '逐行差异' })).toContainText('page-text');
  await expect(conflictDialog.getByRole('table', { name: '逐行差异' })).toContainText('page-text-again');
  const rejected = (await memoryCalls(page)).filter(call => call.command === 'save_memory' && call.args.request?.text === 'page-text-again');
  expect(rejected).toHaveLength(1);
  expect(rejected[0].args.request?.confirmExternal).toBe(false);
  expect(await page.evaluate(() => (window as unknown as { __memory: { texts: Record<string, string> } }).__memory.texts['a-note'])).toBe('page-text');
  await page.getByRole('button', { name: '确认写入' }).click();
  await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'save_memory' && call.args.request?.confirmExternal === true && call.args.request?.text === 'page-text-again').length).toBe(1);
});

test('failed read, save, and delete show the error and a retry', async ({ page }) => {
  await install(page, { mode: 'read-fail' });
  await openMemory(page);
  // Silent summaries: per-entry body reads fail without surfacing an error.
  await expect(entryButton(page, 'a-note')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await entryButton(page, 'a-note').click();
  await expect(page.getByRole('alert')).toContainText('无法读取记忆，请重试');
  await setMode(page, 'normal');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(reader(page)).toContainText('from-a');

  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).fill('retry-save');
  await setMode(page, 'save-fail');
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect(page.getByRole('alert')).toContainText('无法保存记忆，请重试');
  await setMode(page, 'normal');
  const failedSaves = (await memoryCalls(page)).filter(call => call.command === 'save_memory').length;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'save_memory' && call.args.request?.text === 'retry-save').length).toBe(failedSaves + 1);

  await setMode(page, 'delete-fail');
  await page.getByRole('button', { name: '删除 a-note' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('无法删除记忆，请重试');
  await expect(entryButton(page, 'a-note')).toBeVisible();
  await setMode(page, 'normal');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(entryButton(page, 'a-note')).toHaveCount(0);
});

test('per-store switches stay readable when off and switch writes carry the store target', async ({ page }) => {
  await install(page, { mode: 'master-off' });
  await openMemory(page);
  const toolbar = page.getByRole('group', { name: '记忆开关' });
  // The switch states that a store is off; no badge repeats it, and the reason stays on the row.
  await expect(toolbar.getByText('未使用', { exact: true })).toHaveCount(0);
  await expect(toolbar.locator('[data-state="off"][title="记忆当前未使用"]').first()).toBeVisible();
  await expect(toolbar.getByRole('switch', { name: '全局 · 记忆总开关' })).toHaveAttribute('aria-checked', 'false');
  // Keyboard and screen-reader users reach the reason through the switch's description.
  await expect(toolbar.getByRole('switch', { name: '全局 · 记忆总开关' })).toHaveAccessibleDescription('记忆当前未使用');
  await expect(page.getByRole('navigation', { name: '记忆列表' }).getByRole('switch')).toHaveCount(0);
  await expect(page.getByRole('switch', { name: '项目 · 栖点 A · 记忆总开关' })).toHaveAttribute('aria-checked', 'false');
  await entryButton(page, 'a-note').click();
  await expect(reader(page)).toContainText('from-a');

  await page.getByRole('switch', { name: '全局 · 记忆总开关' }).click();
  await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'set_memory_enabled').length).toBe(1);
  const master = (await memoryCalls(page)).filter(call => call.command === 'set_memory_enabled');
  expect(master[0].args.request).toMatchObject({ id: null, enabled: true, target: { toolId: 'alpha', scope: 'global', projectPath: null, storeDirectory: alphaGlobalStore } });

  await entryButton(page, 'b-note').click();
  await page.getByRole('switch', { name: '启用 b-note' }).click();
  await expect.poll(async () => (await memoryCalls(page)).filter(call => call.command === 'set_memory_enabled' && call.args.request?.id === 'b-note').length).toBe(1);
  const item = (await memoryCalls(page)).find(call => call.command === 'set_memory_enabled' && call.args.request?.id === 'b-note');
  expect(item?.args.request).toMatchObject({ enabled: false, target: { scope: 'project', projectPath: 'C:/B', storeDirectory: alphaBStore } });
});

test('create picks a destination and states the write location', async ({ page }) => {
  await install(page);
  await openMemory(page);
  await page.getByRole('button', { name: '新建记忆' }).click();
  const form = page.getByRole('form', { name: '新建记忆' });
  await expect(form.getByText('写入位置：全局')).toBeVisible();
  await expect(form.getByRole('button', { name: '保存记忆' })).toBeDisabled();
  await form.getByRole('textbox', { name: '文件名' }).fill('bad name');
  await expect(form.getByText('文件名只能使用字母、数字、连字符和下划线')).toBeVisible();
  await form.getByRole('textbox', { name: '文件名' }).fill('created-note');
  await editor(page).fill('created-body');
  await form.getByRole('button', { name: '保存记忆' }).click();
  await expect.poll(async () => (await memoryCalls(page)).some(call => call.command === 'save_memory' && call.args.request?.id === 'created-note')).toBe(true);
  const saved = (await memoryCalls(page)).find(call => call.command === 'save_memory' && call.args.request?.id === 'created-note');
  expect(saved?.args.request).toMatchObject({ baseline: '', confirmExternal: false, target: { toolId: 'alpha', scope: 'global', projectPath: null, storeDirectory: alphaGlobalStore } });

  // Another existing store can be chosen as the destination.
  await page.getByRole('button', { name: '新建记忆' }).click();
  await page.getByRole('button', { name: '写入到' }).click();
  await page.getByRole('option', { name: /项目 · 栖点 B/ }).click();
  await page.getByRole('textbox', { name: '文件名' }).fill('b-created');
  await page.getByRole('form', { name: '新建记忆' }).getByRole('button', { name: '保存记忆' }).click();
  await expect.poll(async () => (await memoryCalls(page)).some(call => call.command === 'save_memory' && call.args.request?.id === 'b-created')).toBe(true);
  expect((await memoryCalls(page)).find(call => call.command === 'save_memory' && call.args.request?.id === 'b-created')?.args.request).toMatchObject({ target: { scope: 'project', projectPath: 'C:/B', storeDirectory: alphaBStore } });

  // A project-only CLI without stores falls back to the stored configuration project.
  await openCli(page, 'Delta');
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '新建记忆' }).first().click();
  await expect(page.getByText('写入位置：C:/A')).toBeVisible();
  await page.getByRole('textbox', { name: '文件名' }).fill('delta-note');
  await editor(page).fill('delta-body');
  await page.getByRole('form', { name: '新建记忆' }).getByRole('button', { name: '保存记忆' }).click();
  await expect.poll(async () => (await memoryCalls(page)).some(call => call.command === 'save_memory' && call.args.request?.id === 'delta-note')).toBe(true);
  const deltaSaved = (await memoryCalls(page)).find(call => call.command === 'save_memory' && call.args.request?.id === 'delta-note');
  expect(deltaSaved?.args.request).toMatchObject({ target: { toolId: 'delta', scope: 'project', projectPath: 'C:/A' } });
  expect(deltaSaved?.args.request?.target).not.toHaveProperty('storeDirectory');
});

test('a project-only CLI without a configured project disables create and explains why', async ({ page }) => {
  await install(page, { suggestion: null });
  await openMemory(page, 'Delta');
  await expect(page.getByRole('button', { name: '新建记忆' })).toBeDisabled();
  await expect(page.getByText('暂无可写入的位置：Delta 在本机还没有记忆来源，也没有可用的项目。')).toBeVisible();
  expect((await memoryCalls(page)).some(call => call.command === 'save_memory')).toBe(false);
});


type BatchProbe = {
  calls: number; bodies: number; focusedReads: number; active: number; peak: number; lists: number;
  revision: number; changed: number; hold: boolean; releases: (() => void)[];
  failId: string | null; saved: Record<string, string>;
};
async function installBatchProbe(page: Page, count = 1000, previews = 0) {
  await install(page);
  await page.addInitScript(({ count, previews }) => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const original = internals.invoke;
    const probe: BatchProbe = { calls: 0, bodies: 0, focusedReads: 0, active: 0, peak: 0, lists: 0, revision: 0, changed: 0, hold: false, releases: [], failId: null, saved: {} };
    (window as unknown as { __batch: BatchProbe }).__batch = probe;
    const target = (store: number) => ({ toolId: 'alpha', scope: 'global', projectPath: null, storeDirectory: `C:/perf/${store}` });
    const number = (id: string) => Number(id.replace('entry-', ''));
    const fingerprint = (id: string) => probe.saved[id] ?? (number(id) < probe.changed ? `changed-${probe.revision}` : `fp-${id}`);
    const document = (id: string, store: unknown) => ({ id, path: `${store}/${id}.md`, text: probe.saved[id] ?? `---\nname: Memo ${number(id)}\ntype: ${number(id) % 2 ? 'project' : 'user'}\n---\nBody ${id} ${fingerprint(id)}`, fingerprint: fingerprint(id), enabled: true, inUse: true, detail: '' });
    internals.invoke = async (command, args = {}) => {
      if (command === 'list_all_memories' && args.toolId === 'alpha') {
        probe.lists++;
        const entries = Array.from({ length: count }, (_, index) => ({ id: `entry-${index}`, path: `C:/perf/${Math.floor(index / 100)}/entry-${index}.md`, enabled: true, fingerprint: fingerprint(`entry-${index}`), sourceLabel: `Store ${Math.floor(index / 100)}`, target: target(Math.floor(index / 100)), inUse: true, detail: '', previewText: index < previews ? document(`entry-${index}`, `C:/perf/${Math.floor(index / 100)}`).text : undefined }));
        const stores = Array.from({ length: Math.ceil(count / 100) }, (_, index) => ({ label: `Store ${index}`, directory: `C:/perf/${index}`, target: target(index), inUse: true, detail: '', entryCount: entries.filter(entry => entry.target.storeDirectory === target(index).storeDirectory).length }));
        return { toolId: 'alpha', entries, stores, failedSources: [], switchShared: false };
      }
      if (command === 'read_memories') {
        probe.calls++; probe.active++; probe.peak = Math.max(probe.peak, probe.active);
        const requests = args.requests as { id: string; target: { storeDirectory: string } }[];
        probe.bodies += requests.length;
        const results = requests.map(request => request.id === probe.failId ? { document: null, error: 'fixture body unavailable' } : { document: document(request.id, request.target.storeDirectory), error: null });
        if (probe.hold) await new Promise<void>(resolve => probe.releases.push(resolve));
        else await Promise.resolve();
        probe.active--;
        return results;
      }
      if (command === 'read_memory' && (args.target as { toolId?: string })?.toolId === 'alpha') { probe.focusedReads++; return document(args.id as string, (args.target as { storeDirectory: string }).storeDirectory); }
      if (command === 'save_memory') {
        const request = args.request as { id: string; text: string; target: { storeDirectory: string } };
        probe.saved[request.id] = request.text;
        return document(request.id, request.target.storeDirectory);
      }
      return original(command, args);
    };
  }, { count, previews });
}
const batchState = (page: Page) => page.evaluate(() => {
  const value = (window as unknown as { __batch: BatchProbe }).__batch;
  return { calls: value.calls, bodies: value.bodies, focusedReads: value.focusedReads, active: value.active, peak: value.peak, lists: value.lists };
});

test('entries beyond the preview budget still load through bounded batches', async ({ page }) => {
  await installBatchProbe(page, 100, 60);
  await openMemory(page);
  await expect(entryButton(page, 'entry-99')).toContainText('Memo 99');
  expect(await batchState(page)).toMatchObject({ calls: 2, bodies: 40, peak: 2, lists: 1 });
});

test('late batches cannot overwrite refreshed or saved bodies; failed entries can retry', async ({ page }) => {
  await installBatchProbe(page, 100);
  await page.addInitScript(() => { (window as unknown as { __batch: BatchProbe }).__batch.hold = true; });
  await openMemory(page);
  await expect.poll(async () => (await batchState(page)).active).toBe(2);
  // A focused open bypasses the batch queue.
  await entryButton(page, 'entry-0').click();
  await expect(reader(page)).toContainText('fp-entry-0');
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).fill('saved fresh body');
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect(reader(page)).toContainText('saved fresh body');
  await page.evaluate(() => {
    const p = (window as unknown as { __batch: BatchProbe }).__batch;
    p.hold = false; p.failId = 'entry-1';
    p.releases.splice(0).forEach(release => release());
  });
  await expect.poll(async () => (await batchState(page)).active).toBe(0);
  await expect(reader(page)).toContainText('saved fresh body');
  expect((await batchState(page)).peak).toBe(2);
  await expect(page.getByRole('status').filter({ hasText: '搜索结果可能不完整' })).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __batch: BatchProbe }).__batch.failId = null; });
  await page.getByRole('button', { name: '重试正文读取', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '搜索结果可能不完整' })).toHaveCount(0);
  await expect(entryButton(page, 'entry-1')).toContainText('Memo 1');
});

test('refresh preserves drafts and switching tools ignores old queued batches', async ({ page }) => {
  await installBatchProbe(page, 100);
  await openMemory(page);
  await expect.poll(async () => (await batchState(page)).bodies).toBe(100);
  await expect.poll(async () => (await batchState(page)).active).toBe(0);
  await entryButton(page, 'entry-0').click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).fill('unsaved draft');
  await page.evaluate(() => { const p = (window as unknown as { __batch: BatchProbe }).__batch; p.changed = 100; p.revision = 2; p.hold = true; });
  await page.getByRole('button', { name: '刷新记忆' }).click();
  await expect.poll(async () => (await batchState(page)).active).toBe(2);
  await page.evaluate(() => { const p = (window as unknown as { __batch: BatchProbe }).__batch; p.hold = false; p.releases.splice(0).forEach(release => release()); });
  await expect.poll(async () => (await batchState(page)).active).toBe(0);
  await expect(editor(page)).toContainText('unsaved draft');
  await page.getByRole('button', { name: '撤销修改', exact: true }).click();
  await page.getByRole('button', { name: '放弃更改', exact: true }).click();
  await page.evaluate(() => { const p = (window as unknown as { __batch: BatchProbe }).__batch; p.revision = 3; p.hold = true; });
  await page.getByRole('button', { name: '刷新记忆' }).click();
  await expect.poll(async () => (await batchState(page)).active).toBe(2);
  await openCli(page, 'Beta');
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await page.evaluate(() => { const p = (window as unknown as { __batch: BatchProbe }).__batch; p.hold = false; p.releases.splice(0).forEach(release => release()); });
  await expect.poll(async () => (await batchState(page)).active).toBe(0);
  await expect(entryButton(page, 'beta-note')).toBeVisible();
  await expect(entryButton(page, 'entry-0')).toHaveCount(0);
});

test('OMP reports a non-local memory backend without offering Markdown entries', async ({ page }) => {
  await install(page, { backend: 'hindsight' });
  await openMemory(page, 'Zeta');
  // The native backend value and its boundary are visible, and the generic
  // empty state is not dressed up as an editable Markdown family.
  await expect(page.getByText(/当前后端：hindsight/)).toBeVisible();
  await expect(page.getByText(/hindsight-outbox/)).toBeVisible();
  await expect(page.getByText(/不展示为本地 Markdown/)).toBeVisible();
  await expect(page.getByText(/本机仍有 1 个项目的 local Markdown 记忆文件/)).toBeVisible();
  // The generic "no memory yet" copy would be false while local files still exist on disk.
  await expect(page.getByText('还没有记忆')).toHaveCount(0);
  await expect(page.getByText(/本机还没有已落盘的记忆条目/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '新建记忆' })).toHaveCount(0);
  await expect(entryButton(page, 'memory_summary')).toHaveCount(0);
  // Selecting the managed local backend shows the real native files.
  await page.getByRole('combobox', { name: '所有项目记忆' }).selectOption('on');
  await expect(entryButton(page, 'memory_summary')).toBeVisible();
  await expect(page.getByText(/当前后端：local/)).toBeVisible();
  // The local family reports its readable/writable state, not the remote
  // backends' "not local Markdown / not read / will be replaced" clauses.
  await expect(page.getByText(/OMP 直接读取 MEMORY\.md/)).toBeVisible();
  await expect(page.getByText(/编辑会写回原文件/)).toBeVisible();
  await expect(page.getByText(/本机有 1 个项目的 local Markdown 记忆文件/)).toBeVisible();
  for (const forbidden of ['不展示为本地 Markdown', '当前后端不读取', '会替换当前值']) {
    await expect(page.getByText(forbidden, { exact: false })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: '新建记忆' })).toBeEnabled();
  const calls = await memoryCalls(page);
  expect(calls.some(call => call.command === 'set_memory_switch_group' && call.args.groupId === 'memory.backend' && call.args.enabled === true)).toBe(true);
  // Turning the managed backend off hides the Markdown write entry again but
  // keeps the state visible.
  await page.getByRole('combobox', { name: '所有项目记忆' }).selectOption('off');
  await expect(page.getByText(/当前后端：off/)).toBeVisible();
  await expect(page.getByRole('button', { name: '新建记忆' })).toHaveCount(0);
});


test('an OMP backend Cliora does not know is reported as it is instead of an empty memory family', async ({ page }) => {
  await install(page, { backend: 'future-backend' });
  await openMemory(page, 'Zeta');
  await expect(page.getByText(/未核实值 future-backend/)).toBeVisible();
  await expect(page.getByText(/保留原值不改写/)).toBeVisible();
  await expect(page.getByText('还没有记忆')).toHaveCount(0);
  await expect(page.getByText(/本机还没有已落盘的记忆条目/)).toHaveCount(0);
  await expect(page.getByText(/本机仍有 1 个项目的 local Markdown 记忆文件/)).toBeVisible();
  await expect(page.getByRole('button', { name: '新建记忆' })).toHaveCount(0);
});


for (const conflict of ['write'] as const) test(`cancelling ${conflict} conflict preserves pending background bodies`, async ({ page }) => {
  await installBatchProbe(page, 100);
  await page.addInitScript(() => { (window as unknown as { __batch: BatchProbe }).__batch.hold = true; });
  await openMemory(page);
  await expect.poll(async () => (await batchState(page)).active).toBe(2);
  await entryButton(page, 'entry-0').click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await editor(page).fill('draft must survive cancellation');
  if (conflict === 'preflight') {
    await page.evaluate(() => { const p = (window as unknown as { __batch: BatchProbe }).__batch; p.changed = 1; p.revision = 1; });
  } else {
    await page.evaluate(() => {
      const api = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__;
      const original = api.invoke;
      api.invoke = async (command, args) => { if (command === 'save_memory') throw new Error('记忆已被外部修改'); return original(command, args); };
    });
  }
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect(page.getByRole('heading', { name: '记忆已被外部修改' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(editor(page)).toContainText('draft must survive cancellation');
  await page.evaluate(() => { const p = (window as unknown as { __batch: BatchProbe }).__batch; p.hold = false; p.releases.splice(0).forEach(release => release()); });
  await expect(entryButton(page, 'entry-99')).toContainText('Memo 99');
  await page.getByRole('searchbox', { name: '搜索记忆' }).fill('Body entry-99');
  await expect(page.getByText('1 / 100 条')).toBeVisible();
  expect(await page.evaluate(() => Object.keys((window as unknown as { __batch: BatchProbe }).__batch.saved))).toHaveLength(0);
});

test('a long memory keeps the body in view while the list and toolbar stay put', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await install(page);
  await page.addInitScript(() => {
    const clips: string[] = [];
    (window as unknown as { __clips: string[] }).__clips = clips;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { clips.push(value); } } });
  });
  await openWorkspace(page);
  await page.evaluate(() => {
    const texts = (window as unknown as { __memory: { texts: Record<string, string> } }).__memory.texts;
    const body = Array.from({ length: 36 }, (_, index) => `第 ${index + 1} 段。记忆正文需要长过阅读区，滚动后后续段落进入视野，列表和工具栏留在原位。`).join('\n\n');
    texts['a-note'] = `---\nname: Long note\ndescription: "摘要只留在列表"\ntype: project\n---\n\n${body}\n\n段落末尾标记\n`;
  });
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  const list = page.getByRole('navigation', { name: '记忆列表' });
  const article = reader(page);
  const bodyRegion = article.getByRole('region', { name: '记忆正文' });
  await expect(entryButton(page, 'a-note')).toContainText('摘要只留在列表');
  await entryButton(page, 'a-note').click();
  await expect(article.getByRole('heading', { name: 'Long note' })).toBeVisible();
  await expect(bodyRegion.locator('p').filter({ hasText: '第 1 段' })).toBeVisible();
  await expect(bodyRegion).not.toContainText('摘要只留在列表');
  await expect(article.getByText('a-note.md')).toHaveCount(0);
  const placed = await page.evaluate(() => {
    const listNode = document.querySelector('[aria-label="记忆列表"]') as HTMLElement;
    const articleNode = document.querySelector('article') as HTMLElement;
    const header = articleNode.querySelector('h3')!.parentElement!.getBoundingClientRect();
    const region = articleNode.querySelector('[aria-label="记忆正文"]')!.getBoundingClientRect();
    const listBox = listNode.getBoundingClientRect();
    const articleBox = articleNode.getBoundingClientRect();
    const toolbar = document.querySelector('[aria-label="记忆工具栏"]') as HTMLElement;
    const content = document.querySelector('.content') as HTMLElement;
    return {
      sideBySide: listBox.right <= articleBox.left + 2 && articleBox.top < listBox.bottom && listBox.top < articleBox.bottom,
      bodyTaller: region.height > header.height,
      scrollTop: content.scrollTop,
      toolbarTop: toolbar.getBoundingClientRect().top,
      listTop: listBox.top,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  expect(placed.sideBySide).toBe(true);
  expect(placed.bodyTaller).toBe(true);
  expect(placed.scrollTop).toBe(0);
  expect(placed.overflow).toBe(false);
  const shownInBody = (label: string) => bodyRegion.getByText(label).evaluate(node => {
    const region = node.closest('[role="region"]')!.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return Math.min(box.bottom, region.bottom) - Math.max(box.top, region.top);
  });
  expect(await shownInBody('段落末尾标记')).toBeLessThanOrEqual(0);
  await bodyRegion.evaluate(node => { node.scrollTop = node.scrollHeight; });
  expect(await shownInBody('段落末尾标记')).toBeGreaterThan(12);
  const after = await page.evaluate(() => {
    const listNode = document.querySelector('[aria-label="记忆列表"]') as HTMLElement;
    const toolbar = document.querySelector('[aria-label="记忆工具栏"]') as HTMLElement;
    const content = document.querySelector('.content') as HTMLElement;
    return {
      scrollTop: content.scrollTop,
      fits: content.scrollHeight <= content.clientHeight + 1,
      toolbarTop: toolbar.getBoundingClientRect().top,
      listTop: listNode.getBoundingClientRect().top,
    };
  });
  expect(after.scrollTop).toBe(0);
  expect(after.fits).toBe(true);
  expect(Math.abs(after.toolbarTop - placed.toolbarTop)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.listTop - placed.listTop)).toBeLessThanOrEqual(1);

  await article.getByRole('button', { name: /属性/ }).click();
  await expect(article.getByText('a-note.md')).toBeVisible();
  await expect(article.getByRole('button', { name: '复制文件路径' })).toBeVisible();
  await article.getByRole('button', { name: '复制文件路径' }).click();
  await expect(page.getByText('已复制文件路径')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __clips: string[] }).__clips)).toContain(`${alphaAStore}/a-note.md`);
  const opened = await article.evaluate(node => {
    const header = node.querySelector('h3')!.parentElement!.getBoundingClientRect().height;
    const panel = node.querySelector('[data-memory-path]')!.getBoundingClientRect().height;
    const regionNode = node.querySelector('[aria-label="记忆正文"]') as HTMLElement;
    regionNode.scrollTop = 0;
    const region = regionNode.getBoundingClientRect();
    const prose = [...regionNode.querySelectorAll('p')].reduce((sum, item) => {
      const box = item.getBoundingClientRect();
      return sum + Math.max(0, Math.min(box.bottom, region.bottom) - Math.max(box.top, region.top));
    }, 0);
    return { header, panel, body: region.height, prose };
  });
  expect(opened.body).toBeGreaterThan(opened.header);
  expect(opened.body).toBeGreaterThan(opened.panel);
  expect(opened.prose).toBeGreaterThan(48);
  await article.getByRole('button', { name: /属性/ }).click();

  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(article.locator('.code-editor')).toBeVisible();
  const editing = await article.evaluate(node => {
    const header = node.querySelector('h3')!.parentElement!.getBoundingClientRect().height;
    const editor = node.querySelector('.code-editor')!.getBoundingClientRect();
    const save = [...node.querySelectorAll('button')].find(button => button.textContent?.includes('保存记忆'))!.getBoundingClientRect();
    const articleBox = node.getBoundingClientRect();
    return { header, editor: editor.height, saveVisible: save.top >= editor.bottom - 12 && save.bottom <= articleBox.bottom + 1 };
  });
  expect(editing.editor).toBeGreaterThan(editing.header);
  expect(editing.saveVisible).toBe(true);
  const saved = `---\nname: Long note\ndescription: "摘要只留在列表"\ntype: project\n---\n\n${Array.from({ length: 24 }, (_, index) => `保存后的第 ${index + 1} 段。`).join('\n\n')}\n\n已保存的正文`;
  await editor(page).fill(saved);
  await page.getByRole('button', { name: '保存记忆' }).click();
  await expect(bodyRegion).toContainText('已保存的正文');
  await expect(editor(page)).toHaveCount(0);

  await page.setViewportSize({ width: 640, height: 900 });
  await expect(list).toBeHidden();
  await expect(page.getByRole('button', { name: '返回列表' })).toBeVisible();
  await expect(page.getByRole('searchbox', { name: '搜索记忆' })).toBeHidden();
  await expect(article.getByRole('heading', { name: 'Long note' })).toBeVisible();
  // The narrow container styles and useFillHeight's ResizeObserver/RAF do not
  // finish together. Scroll once only after the reader's allocated space settles;
  // waiting for the marker itself would hide an actual clipping regression.
  await bodyRegion.evaluate(async node => {
    const region = node as HTMLElement;
    const article = region.closest('article')!;
    const content = region.closest('.content')!;
    const deadline = performance.now() + 5000;
    let previous = '';
    let stable = 0;
    for (let frame = 0; frame < 120 && performance.now() < deadline; frame += 1) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const boxes = [region, article, content].map(element => element.getBoundingClientRect());
      const geometry = JSON.stringify([boxes.map(box => [box.x, box.y, box.width, box.height]), region.clientHeight, region.scrollHeight]);
      stable = boxes.every(box => box.width > 0 && box.height > 0) && geometry === previous ? stable + 1 : 0;
      if (stable >= 3) return;
      previous = geometry;
    }
    throw new Error('Memory reader geometry did not settle after resizing');
  });
  expect(await shownInBody('已保存的正文')).toBeLessThanOrEqual(0);
  await bodyRegion.evaluate(node => { node.scrollTop = node.scrollHeight; });
  expect(await shownInBody('已保存的正文')).toBeGreaterThan(12);
  const narrow = await article.evaluate(node => {
    const heading = node.querySelector('h3')!.getBoundingClientRect();
    const region = node.querySelector('[aria-label="记忆正文"]')!.getBoundingClientRect();
    return {
      headingSeen: heading.top >= 0 && heading.bottom <= window.innerHeight && heading.width > 24,
      bodyMain: region.height > heading.height * 2,
      pageScroll: (document.querySelector('.content') as HTMLElement).scrollTop,
    };
  });
  expect(narrow.headingSeen).toBe(true);
  expect(narrow.bodyMain).toBe(true);
  expect(narrow.pageScroll).toBe(0);
  await article.getByRole('button', { name: /属性/ }).click();
  await expect(article.getByText('a-note.md')).toBeVisible();
  const squeezed = await article.evaluate(node => {
    const region = node.querySelector('[aria-label="记忆正文"]')!.getBoundingClientRect().height;
    const panel = node.querySelector('[data-memory-path]')!.getBoundingClientRect().height;
    return { region, panel };
  });
  expect(squeezed.region).toBeGreaterThan(squeezed.panel);
  expect(squeezed.region).toBeGreaterThan(120);
  const overflows = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(await overflows()).toBe(false);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  expect(await overflows()).toBe(false);
  await page.setViewportSize({ width: 1360, height: 900 });
  expect(await overflows()).toBe(false);
  await page.setViewportSize({ width: 640, height: 900 });
  await page.getByRole('button', { name: '返回列表' }).click();
  await expect(list).toBeVisible();
  await expect(article).toBeHidden();
  await expect(page.getByRole('searchbox', { name: '搜索记忆' })).toBeVisible();
});

test('memory rows align dates on the right, keep one chip per meaning and never clip the count', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await install(page, { copies: 4 });
  await openWorkspace(page);
  // A user-type memory in the user store would otherwise read "用户 用户".
  await page.evaluate(() => {
    const memory = (window as unknown as { __memory: { texts: Record<string, string> } }).__memory;
    memory.texts['global-note'] = '---\nname: Global note\ndescription: 短\ntype: user\nmodified: 2026-10-02T08:00:00Z\n---\n\nfrom-global';
  });
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  const global = entryButton(page, 'global-note');
  await expect(global).toContainText('Global note');
  await expect(global.getByText('用户', { exact: true })).toHaveCount(1);
  // A project store keeps both the type and the scope.
  await expect(entryButton(page, 'copy-0').getByText('用户', { exact: true })).toHaveCount(1);
  await expect(entryButton(page, 'copy-0')).toContainText('项目');
  // Dates end on one right edge whatever the summary length.
  await expect(global.locator('time')).toBeVisible();
  const edges = await page.getByRole('navigation', { name: '记忆列表' }).evaluate(list => [...list.querySelectorAll('button[data-entry-id]')]
    .map(row => { const time = row.querySelector('time'); return time ? { row: row.getBoundingClientRect().right, time: time.getBoundingClientRect().right } : null; })
    .filter((value): value is { row: number; time: number } => value !== null));
  expect(edges.length).toBeGreaterThanOrEqual(2);
  for (const edge of edges) expect(Math.abs(edge.time - edges[0].time)).toBeLessThanOrEqual(1);
  // The count is never cut to an ellipsis, also at the narrow desktop width.
  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 900 });
    const count = page.getByRole('region', { name: '记忆' }).getByText('7 条 · 3 个来源', { exact: true });
    await expect(count).toBeVisible();
    expect(await count.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
});

test('a memory list that cannot be read is an error with a retry, not an empty list', async ({ page }) => {
  await install(page);
  await openWorkspace(page);
  await page.evaluate(() => {
    const internals = (window as any).__TAURI_INTERNALS__;
    const original = internals.invoke;
    (window as any).failReads = true;
    internals.invoke = async (command: string, args: Record<string, any> = {}) => {
      if (command === 'list_all_memories' && (window as any).failReads) throw { message: '记忆目录无法读取' };
      return original(command, args);
    };
  });
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  const memory = page.getByRole('region', { name: '记忆' });
  const failure = memory.getByRole('alert');
  await expect(failure).toHaveCount(1);
  await expect(failure).toHaveAttribute('data-state', 'error');
  await expect(failure).toContainText('记忆目录无法读取');
  await page.evaluate(() => { (window as any).failReads = false; });
  await failure.getByRole('button', { name: '重试' }).click();
  await expect(entryButton(page, 'a-note')).toBeVisible();
  await expect(memory.getByRole('alert')).toHaveCount(0);
});

test('long memory titles and summaries stay readable in the list and the reader', async ({ page }) => {
  await install(page, { copies: 4 });
  await openMemory(page);
  await entryButton(page, 'copy-0').click();
  for (const width of [720, 900, 1160]) {
    await page.setViewportSize({ width, height: 900 });
    await expectReadable(page.locator('[data-tools-page]'), `${width}px`, { ignore: '.cm-editor, pre, code' });
  }
});
