import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

// The library as one list; from about 1100px it stands beside the open entry (library-tags and library-rules cover that).
test.beforeEach(({ page }) => page.setViewportSize({ width: 1104, height: 720 }));

test.beforeEach(async ({ page }) => { await page.addInitScript(() => { (window as any).__promptLegacyWorkspaces = true; }); await page.addInitScript(installPromptFixtureBridge); });

test('library category is edited and filtered as tags', async ({ page }) => {
  await page.addInitScript(() => {
    const library = [{ id: 'rule-1', kind: 'rule', title: '已有规则', body: '正文', category: '开发,写作', projectId: null, version: 1, updatedAt: 1 }];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'list_rule_placements') return [];
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_library_items') return library.filter((item) => item.kind === args.kind);
          if (command === 'save_library_item') {
            const draft = args.draft;
            const item = { ...draft, id: draft.id ?? `item-${library.length + 1}`, version: (draft.expectedVersion ?? 0) + 1, updatedAt: 1, projectId: draft.projectId ?? null };
            const index = library.findIndex((old) => old.id === item.id);
            if (index < 0) library.push(item); else library[index] = item;
            return item;
          }
          if (command === 'read_native_rule') return { text: '', path: '' };
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('tab', { name: '长期规则' }).click();
  const firstCard = page.locator('li[data-library-id]').filter({ has: page.getByRole('button', { name: '已有规则', exact: true }) });
  await expect(firstCard).toContainText('#开发');
  await expect(firstCard).toContainText('#写作');
  await page.getByRole('button', { name: '新建规则' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('标题')).toBeVisible();
  await expect(dialog.getByLabel('分类')).toHaveCount(0);
  // Known tags open from the field and add with one click.
  await expect(page.getByRole('option')).toHaveCount(0);
  await dialog.getByLabel('添加标签').click();
  await dialog.getByRole('option', { name: '#开发', exact: true }).click();
  // Focus draws one ring: on the tag field's frame, not a second one on the input inside it.
  await dialog.getByLabel('添加标签').focus();
  const rings = await dialog.getByLabel('添加标签').evaluate((input) => {
    const ring = (el: Element) => { const style = getComputedStyle(el); return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0; };
    return { input: ring(input), frame: ring(input.closest('[data-field-frame]')!) };
  });
  expect(rings).toEqual({ input: false, frame: true });
  await dialog.getByLabel('添加标签').fill('文档');
  await dialog.getByLabel('添加标签').press('Enter');
  await expect(dialog.getByRole('button', { name: '移除标签 开发', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '移除标签 文档', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '移除标签 开发', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '移除标签 开发', exact: true })).toHaveCount(0);
  await dialog.getByLabel('标题').fill('发布检查');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: '发布检查' })).toBeVisible();
  const savedCard = page.locator('li[data-library-id]').filter({ has: page.getByRole('button', { name: '发布检查', exact: true }) });
  await expect(savedCard).toContainText('#文档');
  await savedCard.getByRole('button', { name: '发布检查', exact: true }).click();
  const savedDetail = page.getByRole('article', { name: '发布检查 的详情', exact: true });
  await expect(savedDetail.getByRole('group', { name: '发布检查 的 CLI · 全局', exact: true })).toBeVisible();
  await expect(savedDetail.getByRole('button', { name: '复制全文', exact: true })).toBeVisible();
  // The selected tab already names the section: no repeated description line under the tabs.
  await expect(page.getByRole('tab', { name: /长期规则/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('保存长期约定，并按全局或项目范围写入当前 CLI。')).toHaveCount(0);
  await page.getByRole('button', { name: '标签筛选' }).click();
  await page.getByRole('option', { name: '写作' }).click();
  await expect(page.getByRole('button', { name: '已有规则' })).toBeVisible();
  await expect(page.getByRole('button', { name: '发布检查' })).toHaveCount(0);
  // Ordinary reading does not reset the active filter; Escape returns to the same card title.
  const existing = page.getByRole('button', { name: '已有规则', exact: true });
  await existing.click();
  await expect(page.getByRole('dialog', { name: '修改规则' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(existing).toBeFocused();
  await expect(page.getByRole('button', { name: '标签筛选' })).toContainText('写作');
  await expect(page.getByRole('button', { name: '发布检查' })).toHaveCount(0);
});

/** One stored prompt; the first prompt read (the tab count read) fails once and the MCP count read fails until cleared. */

test('library prompt editor commits pending tag text on save and cards support duplicate and delete', async ({ page }) => {
  await page.addInitScript(() => {
    const library: Array<Record<string, any>> = [
      { id: 'prompt-1', kind: 'prompt', title: '架构评审', body: '检查分层边界', category: '架构', projectId: null, version: 1, updatedAt: 1790758800 },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects' || command === 'list_rule_placements' || command === 'list_mcp_definitions' || command === 'list_skill_packages') return [];
          if (command === 'get_launch_settings') return { selected: 'workbench', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_library_items') return library.filter((item) => item.kind === args.kind);
          if (command === 'save_library_item') {
            const draft = args.draft;
            const saved = { ...draft, id: draft.id ?? `item-${library.length + 1}`, version: (draft.expectedVersion ?? 0) + 1, updatedAt: 1790759000, projectId: draft.projectId ?? null };
            const index = library.findIndex((entry) => entry.id === saved.id);
            if (index < 0) library.push(saved); else library[index] = saved;
            return saved;
          }
          if (command === 'delete_library_item') {
            const index = library.findIndex((entry) => entry.id === args.id);
            if (index >= 0) library.splice(index, 1);
            return null;
          }
          return null;
        },
      },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库' }).click();
  await page.getByRole('button', { name: '新建提示词' }).click();
  const dialog = page.getByRole('dialog', { name: '新建提示词' });
  await dialog.getByLabel('标题').fill('测试提示词');
  // Typing a tag without pressing Enter still saves that tag when clicking Save.
  await dialog.getByLabel('添加标签').fill('测试,回归');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog).toHaveCount(0);
  const createdCard = page.locator('li[data-library-id]').filter({ has: page.getByRole('button', { name: '测试提示词', exact: true }) });
  await expect(createdCard).toContainText('#测试');
  await expect(createdCard).toContainText('#回归');

  // Duplicate and delete directly from the card's row menu.
  await createdCard.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menu', { name: '更多操作' }).getByRole('menuitem', { name: '创建副本' }).click();
  const copyCard = page.locator('li[data-library-id]').filter({ has: page.getByRole('button', { name: '测试提示词 副本', exact: true }) });
  await expect(copyCard).toBeVisible();
  await copyCard.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menu', { name: '更多操作' }).getByRole('menuitem', { name: '删除' }).click();
  await page.getByRole('dialog', { name: '删除资料' }).getByRole('button', { name: '删除资料' }).click();
  await expect(copyCard).toHaveCount(0);
});

/** Three prompts over two projects and two tags, filtered by the native query like `library::list`:
 *  a keyword matches the title, the body or the tags, so a body-only match must narrow the list. */

/** Prompts, rules, MCP and Skill with enough fictional rows to compare, or every read failing. */
async function openFullLibrary(page: Page, { fail = false } = {}) {
  await page.addInitScript(({ fail }) => {
    const long = 'example-long-name-without-any-break-'.repeat(4);
    const item = (kind: string, index: number) => ({ id: `${kind}-${index}`, kind, title: index === 1 ? `${kind} ${long}` : `${kind} item ${index}`, body: index === 1 ? `${long}\n`.repeat(60) : `${kind} body ${index}`, category: index === 1 ? `${long},beta` : 'alpha,beta', projectId: null, version: 1, updatedAt: 1790758800 });
    const rows = ['prompt', 'rule'].flatMap((kind) => Array.from({ length: 12 }, (_, index) => item(kind, index)));
    const mcp = Array.from({ length: 12 }, (_, index) => ({ id: `mcp-${index}`, name: index === 1 ? long : `mcp-item-${index}`, transport: 'stdio', command: 'example-server', args: index === 1 ? [long, long] : ['--port', '1'], cwd: '', url: '', env: { EXAMPLE_TOKEN: 'fixture-env-value' }, headers: {}, inLibrary: true, version: 1 }));
    const skills = Array.from({ length: 12 }, (_, index) => ({ id: `skill-${index}`, name: index === 1 ? long : `skill-item-${index}`, description: `${long} description`, compatibility: null, source: '/work/example/skill', digest: 'd', fileCount: 2, updatedAt: 1790758800, inLibrary: true }));
    const facet = { state: 'available', reason: '' };
    const tools = Array.from({ length: 8 }, (_, index) => ({ id: `tool_${index}`, name: `Example CLI ${index}`, interfaceFormats: [], nativeConfig: facet, resources: facet, management: { accounts: false, mcp: true, skills: true, agents: false, plugins: false, projectPlugins: false, rules: { global: true, project: false, catalog: false, globalReason: '', projectReason: '' } } }));
    Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: { transformCallback: () => 1, invoke: async (command: string, args: Record<string, any> = {}) => {
      if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: tools.map((tool) => tool.id), theme: 'light' }, tools: tools.map(({ id, name }) => ({ id, name })) };
      if (command === 'list_cli_adapters') return { registered: tools, managedIds: tools.map((tool) => tool.id), preservedUnknown: [] };
      if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
      if (command === 'get_tray_status') return { available: false, error: null };
      if (fail && ['list_library_items', 'list_mcp_definitions', 'list_skill_packages'].includes(command)) throw { message: 'example read denied' };
      if (command === 'list_library_items') return rows.filter((row) => row.kind === args.kind);
      if (command === 'list_mcp_definitions') return structuredClone(mcp);
      if (command === 'list_skill_packages') return structuredClone(skills);
      if (command.startsWith('list_')) return [];
      return command.startsWith('plugin:event|') ? 1 : null;
    } } });
  }, { fail });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
  return page.getByRole('region', { name: '资料库内容' });
}

for (const [tab, create] of [['提示词', '新建提示词'], ['长期规则', '新建规则']]) {
  test(`the ${tab} editor keeps the caret and undo history when expanded in a short window`, async ({ page }) => {
    await page.setViewportSize({ width: 720, height: 480 });
    const library = await openFullLibrary(page);
    await library.getByRole('tab', { name: tab, exact: true }).click();
    await page.getByRole('button', { name: create, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: create });
    const title = dialog.getByRole('textbox', { name: '标题', exact: true });
    const editor = dialog.getByRole('textbox', { name: '资料正文' });
    const expand = dialog.getByRole('button', { name: '放大正文编辑区' });
    const editName = dialog.getByRole('button', { name: '修改标题' });
    const save = dialog.locator('[data-dialog-save]');
    await expand.click();
    await expect(editName).toHaveText('填写标题后即可保存');
    await expect(save).toBeDisabled();
    await editName.click();
    await expect(title).toBeFocused();
    await title.fill('标题'.repeat(75));
    await editor.click();
    await page.keyboard.insertText('one two');
    await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Shift+ArrowLeft' : 'Control+Shift+ArrowLeft');
    await expand.click();
    await expect(editor).toBeFocused();
    await expect(save).toBeEnabled();
    await expect(save).toBeInViewport({ ratio: 1 });
    await expect(editor).toBeInViewport();
    expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.insertText('three');
    const body = () => editor.evaluate(field => field instanceof HTMLTextAreaElement ? field.value : field.textContent);
    await expect.poll(body).toBe('one three');
    await page.keyboard.press('Escape');
    await expect(title).toHaveValue('标题'.repeat(75));
    await expect(editor).toBeFocused();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(body).toBe('one two');
    await expect(save).toBeInViewport({ ratio: 1 });
  });
}

test('library sections stand beside their detail and never overflow from 720 to 1920px at every density', async ({ page }) => {
  const library = await openFullLibrary(page);
  for (const width of [720, 1160, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of ['提示词', '长期规则', 'MCP', 'Skill']) {
      const label = `${tab} ${width}`;
      await library.getByRole('tab', { name: tab, exact: true }).click();
      await expect(library.locator('[data-library-id], [data-mcp-id], [data-skill-id]')).toHaveCount(12);
      await expect(library.locator('[data-library-split]'), label).toHaveCount(1);
      // The second row has the long name; clicking the current row again would open its editor.
      const second = library.locator('[data-list-row] > button').nth(1);
      if (await second.getAttribute('aria-current') !== 'true') await second.click();
      await expect(second).toHaveAttribute('aria-current', 'true');
      const seen = await page.evaluate(() => ['compact', 'standard', 'relaxed'].map((density) => {
        document.documentElement.dataset.density = density;
        const over = (node: Element) => node.scrollWidth - node.clientWidth;
        const parts = [document.documentElement, ...document.querySelectorAll('main.content, [data-library-split], [data-library-detail], [data-library-detail-body]')];
        const node = document.querySelector('[data-library-split]');
        const fits = Math.max(...parts.map(over)) <= 1;
        if (!node) return { density, fits };
        const rows = [...node.querySelectorAll('li:has(> [data-list-row])')].map((row) => Math.round(row.getBoundingClientRect().height));
        const list = node.querySelector('ul')!.parentElement!.getBoundingClientRect();
        const detail = node.querySelector('[data-library-detail]')!.getBoundingClientRect();
        return { density, fits, low: new Set(rows).size === 1 && rows[0] <= (density === 'relaxed' ? 66 : 60), beside: detail.left >= list.right && Math.abs(detail.top - list.top) < 12, wider: detail.width > list.width, inView: detail.bottom <= innerHeight, right: detail.right <= innerWidth };
      }));
      expect(seen, label).toEqual(['compact', 'standard', 'relaxed'].map((density) => ({ density, fits: true, low: true, beside: true, wider: true, inView: true, right: true })));
    }
  }
});

