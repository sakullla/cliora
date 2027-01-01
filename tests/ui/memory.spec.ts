import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openCli } from './cli-switcher';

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
          if (command === 'scan_installed_tools_fast') return [];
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

test('disabling a CLI keeps a memory draft when declined or rejected, and unrelated switches leave it alone', async ({ page }) => {
  await install(page);
  await page.addInitScript(() => {
    const win = window as any;
    const ipc = win.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    win.managedWrites = [];
    ipc.invoke = async (command: string, args: any) => {
      if (command !== 'set_registered_managed_tools') return invoke(command, args);
      win.managedWrites.push(args.managedIds);
      if (!args.managedIds.includes('alpha')) throw { message: '没有写入工具偏好的权限' };
      return { ...await invoke('list_cli_adapters', {}), managedIds: args.managedIds };
    };
  });
  await openMemory(page);
  await editEntry(page, 'a-note');
  await editor(page).fill('this is a local draft');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  await page.locator('[data-category=tools]').click();
  const tools = page.locator('#settings-managed');
  const active = tools.locator('[data-managed-id="alpha"] [role=switch]');
  const other = tools.locator('[data-managed-id="beta"] [role=switch]');
  const dialog = page.getByRole('dialog', { name: '放弃未保存修改？' });
  const writes = () => page.evaluate(() => (window as any).managedWrites);
  await other.click();
  await expect(other).not.toBeChecked();
  await expect(dialog).toHaveCount(0);
  await active.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await writes()).toHaveLength(1);
  await expect(active).toBeChecked();
  await active.click();
  await dialog.getByRole('button', { name: '放弃修改' }).click();
  await expect(tools.getByRole('alert')).toContainText('没有写入工具偏好的权限');
  await expect(active).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(editor(page)).toHaveText('this is a local draft');
  expect(await writes()).toHaveLength(2);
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


test('cross-CLI search reuses the current store and copying rechecks the exact destination after a second change', async ({ page }) => {
  await install(page);
  await openMemory(page);
  const alphaReads = async () => (await memoryCalls(page)).filter(call => call.command === 'list_all_memories' && call.args.toolId === 'alpha').length;
  const before = await alphaReads();
  await page.getByRole('radio', { name: '全部 CLI' }).click();
  const search = page.getByLabel('搜索记忆', { exact: true });
  await search.fill('from-');
  await expect(entryButton(page, 'beta-note')).toBeVisible();
  await expect(entryButton(page, 'a-note')).toBeVisible();
  expect(await alphaReads()).toBe(before);
  await entryButton(page, 'beta-note').click();
  await expect(reader(page).getByRole('region', { name: '记忆正文' })).toContainText('from-beta');
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    let revision = 1;
    const writes: unknown[] = [];
    Object.assign(window, { copyWrites: writes });
    api.invoke = async (cmd: string, args: any) => {
      if (cmd === 'read_memory' && args.missingOk) {
        if (revision++ === 1) throw new Error('目标文件无法读取');
        return { id: args.id, text: revision === 3 ? 'first target' : 'second target' };
      }
      if (cmd === 'save_memory') {
        writes.push(args.request);
        if (writes.length === 1) throw new Error('记忆已被外部修改，请重新核对差异后重试');
        return { id: args.request.id, text: args.request.text, fingerprint: 'written' };
      }
      return invoke(cmd, args);
    };
  });
  const writes = () => page.evaluate(() => (window as any).copyWrites);
  await page.locator('[data-memory-copy-cli]').click();
  const copy = page.locator('[data-memory-copy-dialog]');
  const panel = page.getByRole('dialog');
  const submit = panel.getByRole('button', { name: '复制写入' });
  await expect(copy).toContainText('Gamma');
  await expect(panel).toHaveAttribute('data-size', 'medium');
  await submit.click();
  await expect(copy.getByRole('alert')).toContainText('目标文件无法读取');
  expect(await writes()).toEqual([]);
  await submit.click();
  await expect(panel).toHaveAttribute('data-size', 'wide');
  await expect(copy).toContainText('first target');
  expect(await writes()).toEqual([]);
  await panel.getByRole('button', { name: '确认覆盖目标记忆' }).click();
  await expect(copy).toContainText('second target');
  await expect(copy).toContainText('目标内容在确认前又有变化');
  await panel.getByRole('button', { name: '确认覆盖目标记忆' }).click();
  await expect(copy).toContainText('已将「Beta note」复制到 Alpha');
  await panel.getByRole('button', { name: '完成' }).click();
  await expect(copy).toHaveCount(0);
  await expect(page.locator('[data-memory-copy-cli]')).toBeFocused();
  expect(await writes()).toMatchObject(['first target', 'second target'].map(baseline => ({
    id: 'beta-note', baseline, expectedExists: true, confirmExternal: true,
    copySource: { id: 'beta-note', target: { toolId: 'beta' } }, target: { toolId: 'alpha' }, text: 'from-beta',
  })));
});

test('non-conflicting cross-CLI copy completes in one step and the layered toolbar fits cleanly', async ({ page }) => {
  await install(page);
  await openMemory(page);
  // Layered toolbar places filters below the search/actions row with no horizontal overflow.
  for (const width of [1360, 900]) {
    await page.setViewportSize({ width, height: 800 });
    const head = page.locator('[data-layered]');
    await expect(head).toBeVisible();
    const layout = await head.evaluate((node) => {
      const search = node.querySelector('input[type="search"]')?.getBoundingClientRect();
      const filter = node.querySelector('[aria-label="筛选来源"]')?.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        layered: !!search && !!filter && filter.top >= search.bottom - 1,
      };
    });
    expect(layout.overflow).toBeLessThanOrEqual(0);
    expect(layout.layered).toBe(true);
  }
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.getByRole('radio', { name: '全部 CLI' }).click();
  await entryButton(page, 'beta-note').click();
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    const writes: unknown[] = [];
    Object.assign(window, { directCopyWrites: writes });
    api.invoke = async (cmd: string, args: any) => {
      if (cmd === 'read_memory' && args.missingOk) return null;
      if (cmd === 'save_memory') {
        writes.push(args.request);
        return { id: args.request.id, path: '/mock/alpha/fresh-note.md', text: args.request.text, fingerprint: 'fp-fresh' };
      }
      return invoke(cmd, args);
    };
  });
  await page.locator('[data-memory-copy-cli]').click();
  const panel = page.getByRole('dialog');
  await panel.getByLabel('目标文件名').fill('fresh-note');
  await panel.getByRole('button', { name: '复制写入' }).click();
  await expect(panel).toContainText('已将「Beta note」复制到 Alpha');
  await expect(panel.locator('[data-write-preview]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).directCopyWrites)).toMatchObject([{
    id: 'fresh-note', baseline: '', expectedExists: false, confirmExternal: false,
    copySource: { id: 'beta-note', target: { toolId: 'beta' } }, target: { toolId: 'alpha' }, text: 'from-beta',
  }]);
  await panel.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('[data-memory-copy-cli]')).toBeFocused();
});
