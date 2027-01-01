import { expect, test } from './sharedPage';

test('large session lists render progressively and keyboard End reaches the final record', { tag: '@integration' }, async ({ page }) => {
  await page.evaluate(() => {
    const records = (window as any).__readerRecords;
    for (let i = 0; i < 1000; i++) records.push({ ...records[0], id: `large-${i}`, title: `历史会话 ${i}`, updatedAt: 1700000000000 - i });
  });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const rows = page.locator('main').getByLabel('会话列表').locator('button[data-session-id]');
  await expect(rows).toHaveCount(80);
  await rows.first().focus();
  await page.keyboard.press('End');
  await expect(page.locator('[data-session-id="large-999"]')).toBeFocused();
  await expect(page.getByRole('heading', { name: '历史会话 999', exact: true })).toBeVisible();
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const control = { failDetail: false, copied: [] as string[], filters: [] as Array<Record<string, unknown>> };
    const messages = [
      { id: 'm1', role: 'user', text: '请检查缓存策略', timestamp: 1790668800000 },
      { id: 'm2', role: 'assistant', text: '## 检查结果\n\n**缓存**可以复用。[说明](https://example.test/cache)\n\n```typescript\nconst cached = true;\n```\n\n| 项目 | 状态 |\n| --- | --- |\n| 缓存 | 正常 |\n\n![外部图片](https://example.test/private.png)\n\n<script>window.__unsafe = true</script>', timestamp: 1790668801000 },
      { id: 'm3', role: 'user', text: '请补充回归测试', timestamp: 1790668802000 },
      { id: 'm4', role: 'assistant', text: '缓存回归测试通过。\n' + '长消息中的内容需要保留。'.repeat(200) + '\nEND_OF_MESSAGE', timestamp: 1790668803000 },
    ];
    const records = [
      { id: 'a', toolId: 'codex', nativeId: 'a', title: '检查缓存策略', cwd: 'C:\\demo', model: 'gpt-6-astra', projectId: null, startedAt: 1790668800000, updatedAt: 1790668800000, favorite: false, partial: false, stale: false, messageCount: 4, usageCount: 1 },
      { id: 'b', toolId: 'codex', nativeId: 'b', title: '完善文档', cwd: 'C:\\demo', model: null, projectId: null, startedAt: 1790668700000, updatedAt: 1790668700000, favorite: false, partial: false, stale: false, messageCount: 20, usageCount: 0 },
    ];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { control.copied.push(value); } } });
    Object.assign(window, {
      isTauri: true, __reader: control, __readerRecords: records, __readerMessages: messages,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'system' }, tools: [{ id: 'codex', name: 'Codex' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', yoloAvailable: false, history: { state: 'available', reason: '' }, association: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
        if (command === 'list_projects' || command === 'list_history_prices' || command === 'refresh_history') return [];
        if (command === 'list_history_sessions') {
          control.filters.push(args.filter);
          if (args.filter.search === '正文') return structuredClone(records.filter(item => item.id === 'b'));
          return structuredClone(records);
        }
        if (command === 'history_search_previews') {
          const state = window as any;
          (state.__previewRequests ??= []).push({ ids: args.ids, query: args.query });
          if (state.__holdPreview === args.query) await new Promise(resolve => { state.__releasePreview = resolve; });
          return args.ids.flatMap((sessionId: string) => {
            const message = (sessionId === 'a' ? messages : [{ id: 'm1', text: '文档正文' }]).find(item => item.text.includes(args.query));
            if (!message) return [];
            const index = message.text.indexOf(args.query);
            return [{ sessionId, messageId: message.id, before: message.text.slice(Math.max(0, index - 10), index), hit: args.query, after: message.text.slice(index + args.query.length, index + args.query.length + 48) }];
          });
        }
        if (command === 'get_history_session') {
          if (control.failDetail) { control.failDetail = false; throw new Error('读取暂时失败'); }
          const extra = (window as typeof window & { __readerAssociation?: { usage?: unknown[]; children?: unknown[] } }).__readerAssociation;
          return structuredClone({ session: records.find((item) => item.id === args.id), messages: args.id === 'a' ? messages : [{ ...messages[0], text: '文档正文' }], usage: args.id === 'a' ? extra?.usage ?? [] : [], children: args.id === 'a' ? extra?.children ?? [] : [], resumeReason: null });
        }
        if (command === 'copy_history_resume_command') return `codex resume ${args.id}`;
        if (command === 'get_tray_status') return { available: false, error: null };
        return null;
      } },
    });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录', exact: true }).click();
  await expect(page.getByLabel('会话正文')).toBeVisible();
});

test('wrapped history shows the actual question and finds the original attached context on demand', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 930 });
  const question = '检查缓存失效后是否会自动重试';
  const original = '<USER_REQUEST>\n' + question + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n'
    + 'fixture context\n'.repeat(220) + 'context-marker\n</ADDITIONAL_METADATA>';
  await page.evaluate(text => {
    const state = window as any;
    state.__readerRecords[0].toolId = 'antigravity';
    state.__readerMessages[0].text = text;
  }, original);
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const reader = page.getByLabel('会话正文');
  const prompt = reader.locator('[data-message-id="m1"]');
  const outline = page.locator('[data-outline-id="m1"]');
  await expect(prompt).toContainText(question);
  await expect(prompt).not.toContainText('<USER_REQUEST>');
  await expect(outline).toContainText(question);
  await expect(outline).not.toContainText('ADDITIONAL_METADATA');
  const copy = prompt.getByRole('button', { name: /复制这条消息|已复制/ });
  await copy.click();
  await expect.poll(() => page.evaluate(() => (window as any).__reader.copied.at(-1))).toBe(question);
  const toggle = prompt.locator('[data-prompt-original]');
  await toggle.click();
  await expect(prompt).toContainText('context-marker');
  await copy.click();
  await expect.poll(() => page.evaluate(() => (window as any).__reader.copied.at(-1))).toBe(original);
  await toggle.click();
  await reader.getByRole('button', { name: '查找本会话' }).click();
  const input = reader.locator('[data-reader-query]');
  await input.fill('context-marker');
  await expect(prompt.locator('mark')).toBeInViewport();
  await expect(toggle).toBeDisabled();
  await input.fill('重试');
  await expect(prompt.locator('mark')).toHaveText('重试');
  await expect(prompt).not.toContainText('context-marker');
});

test('reader renders Markdown, copies code, expands full messages and preserves raw text', async ({ page }) => {
  const reader = page.getByLabel('会话正文');
  await expect(reader.getByRole('heading', { name: '检查结果' })).toBeVisible();
  const link = reader.getByRole('link', { name: '说明' });
  await expect(link).toHaveAttribute('href', 'https://example.test/cache');
  await expect.poll(() => link.evaluate((node) => getComputedStyle(node).userSelect)).toBe('text');
  await link.click();
  expect(await page.evaluate(() => (window as typeof window & { __reader: { copied: string[] } }).__reader.copied)).toEqual(['https://example.test/cache']);
  await expect(reader.getByRole('table')).toBeVisible();
  await expect(reader.locator('img[src^="http"]')).toHaveCount(0);
  await expect(reader.getByText('图片：外部图片')).toBeVisible();
  expect(await page.evaluate(() => (window as typeof window & { __unsafe?: boolean }).__unsafe)).toBeUndefined();
  await reader.getByRole('button', { name: '复制代码', exact: true }).click();
  expect(await page.evaluate(() => (window as typeof window & { __reader: { copied: string[] } }).__reader.copied.at(-1))).toBe('const cached = true;\n');
  await reader.getByRole('button', { name: /^展开全文/ }).click();
  await expect(reader.getByText(/END_OF_MESSAGE/)).toBeVisible();
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('checkbox', { name: '显示原文', exact: true }).click();
  await expect(reader.getByRole('heading', { name: '检查结果' })).toHaveCount(0);
  await expect(reader).toContainText('## 检查结果');
});

test('find navigates matching messages, questions filter preserves context and latest reaches the end', async ({ page }) => {
  const reader = page.getByLabel('会话正文');
  await expect(reader.getByRole('textbox', { name: '查找本会话' })).toBeHidden();
  await reader.getByRole('button', { name: '查找本会话' }).click();
  await reader.getByRole('textbox', { name: '查找本会话' }).fill('缓存');
  const clearFind = reader.getByRole('button', { name: '清空会话内查找' });
  const findBox = await clearFind.boundingBox();
  expect(findBox!.width).toBeGreaterThanOrEqual(32);
  expect(findBox!.height).toBeGreaterThanOrEqual(32);
  await expect(reader.getByRole('status')).toHaveText('1 / 3 条');
  await expect(reader.locator('[data-current-match]')).toHaveAttribute('data-message-id', 'm1');
  await page.keyboard.press('Enter');
  await expect(reader.locator('[data-current-match]')).toHaveAttribute('data-message-id', 'm2');
  await expect(reader.locator('mark')).toHaveCount(4);
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('checkbox', { name: '只看提问' }).click();
  await expect(reader.locator('article')).toHaveCount(2);
  await expect(reader.getByRole('status')).toHaveText('1 / 1 条');
  await reader.getByRole('textbox', { name: '查找本会话' }).fill('不存在的词');
  await expect(reader.getByRole('status')).toHaveText('无匹配');
  await expect(reader.getByRole('button', { name: '下一条匹配' })).toBeDisabled();
  await reader.getByRole('button', { name: '清空会话内查找' }).click();
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('checkbox', { name: '只看提问' }).click();
  await reader.getByRole('button', { name: '最新', exact: true }).click();
  await expect(reader.locator('article').last()).toBeInViewport();
  await page.getByRole('textbox', { name: '搜索会话' }).fill('缓存');
  const searchBox = await page.getByRole('button', { name: '清空搜索' }).boundingBox();
  expect(searchBox!.width).toBeGreaterThanOrEqual(22);
  expect(searchBox!.height).toBeGreaterThanOrEqual(22);
});

test('finding in a reply preserves Markdown, safe links and the original code under marks', async ({ page }) => {
  const reader = page.getByLabel('会话正文');
  await reader.locator('[data-reader-find]').click();
  const input = reader.getByRole('textbox', { name: '查找本会话' });
  const current = reader.locator('[data-current-match]');
  await input.fill('CACHED');
  await expect(current.locator('pre code mark')).toHaveText('cached');
  await expect(current.getByRole('table')).toBeVisible();
  await expect(current.getByRole('link', { name: '说明' })).toHaveAttribute('href', 'https://example.test/cache');
  await current.getByRole('button', { name: '复制代码', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__reader.copied.at(-1))).toBe('const cached = true;\n');
  await input.fill('缓存');
  await expect(reader.locator('strong mark')).toHaveText('缓存');
  await expect(reader.locator('table mark')).toHaveText('缓存');
  await input.fill('private.png');
  await expect(current.locator('mark')).toHaveText('private.png');
  await expect(current.locator('img,script')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__unsafe)).toBeUndefined();
  await expect(reader.getByRole('button', { name: /^展开全文/ })).toBeVisible();
  await input.press('Escape');
  await expect(reader.getByRole('table')).toBeVisible();
  await expect(reader.locator('[data-reader-find]')).toBeFocused();
});

test('multi-thousand-prompt session virtualizes transcript and outline, supports #turn jump, keyword filter and image chip cleanup', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.evaluate(() => {
    const msgs: Array<{ id: string; role: string; text: string; timestamp: number }> = [];
    const base = 1790668800000;
    for (let i = 1; i <= 3000; i++) {
      const promptText = i === 3
        ? '<image name=[Image #1] path="C:\\Temp\\clip-3.png">\n</image>\n[Image #1]\n检查截图布局'
        : i === 2450
          ? '定位第 2450 轮的性能回归问题'
          : `第 ${i} 轮提问：验证长会话阅读与目录跳转体验`;
      msgs.push({ id: `u-${i}`, role: 'user', text: promptText, timestamp: base + i * 2000 });
      msgs.push({ id: `a-${i}`, role: 'assistant', text: `第 ${i} 轮回复：已完成检查并输出结论。`, timestamp: base + i * 2000 + 1000 });
    }
    const records = (window as any).__readerRecords;
    records[0] = { ...records[0], title: '三千轮超长会话测试', messageCount: msgs.length, partial: true };
    const origMessages = (window as any).__readerMessages;
    origMessages.length = 0;
    origMessages.push(...msgs);
  });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  await expect(page.getByRole('heading', { name: '三千轮超长会话测试', exact: true })).toBeVisible();

  const reader = page.getByLabel('会话正文');
  await expect(reader).toHaveAttribute('data-virtual', 'true');
  // Transcript DOM stays tightly bounded instead of mounting 6,000 message articles.
  const mountedArticles = await reader.locator('article').count();
  expect(mountedArticles).toBeGreaterThan(4);
  expect(mountedArticles).toBeLessThan(120);

  // Right rail defaults to full-height Questions outline with 3,000 turns virtualized.
  const outlineNav = page.getByRole('navigation', { name: '提问目录' });
  await expect(outlineNav).toBeVisible();
  const outlineItems = await outlineNav.locator('[data-outline-id]').count();
  expect(outlineItems).toBeGreaterThan(5);
  expect(outlineItems).toBeLessThan(90);

  // Image tag boilerplate is cleaned in both outline and rendered user bubble.
  await expect(outlineNav.locator('[data-outline-id="u-3"]')).toContainText('[图片 · Image #1] 检查截图布局');
  await expect(reader.locator('[data-message-id="u-3"]')).toContainText('Image #1');
  await expect(reader.locator('[data-message-id="u-3"]')).not.toContainText('<image name=');

  // Direct #turn jump navigates straight to turn #2450, mounts it into viewport, and locks outline highlight on #2450.
  const filterInput = outlineNav.getByRole('textbox', { name: '筛选提问或输入序号跳转' });
  await filterInput.fill('#2450');
  await filterInput.press('Enter');
  await expect(reader.locator('[data-message-id="u-2450"]')).toBeVisible();
  await expect(reader.locator('[data-message-id="u-2450"]')).toContainText('定位第 2450 轮的性能回归问题');
  await expect(outlineNav.locator('[data-outline-id="u-2450"]')).toHaveAttribute('aria-current', 'location');

  // Keyword filter narrows 3,000 prompts cleanly and switches to Session details tab on demand.
  await filterInput.fill('性能回归');
  await expect(outlineNav.locator('[data-outline-id]')).toHaveCount(1);
  await expect(outlineNav.locator('[data-outline-id="u-2450"]')).toBeVisible();

  await page.getByRole('tab', { name: '会话信息' }).click();
  await expect(page.getByText('原始记录不完整或最近读取失败；仅展示已索引的内容。')).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).resolves.toBe(true);
});

test('record search reveals a matching passage, then restores the position and original reading options', async ({ page }) => {
  const input = page.getByRole('textbox', { name: '搜索会话' });
  const reader = page.getByLabel('会话正文');
  const row = page.locator('[data-session-id="a"]');
  await reader.locator('[data-reader-more] > summary').click();
  await reader.getByRole('checkbox', { name: '只看提问' }).check();
  await reader.locator('[data-reader-more] > summary').click();
  await expect(reader.locator('article')).toHaveCount(2);

  await input.fill('END_OF_MESSAGE');
  await expect(row.locator('mark')).toHaveText('END_OF_MESSAGE');
  await expect(reader.getByRole('textbox', { name: '查找本会话' })).toHaveCount(0);
  await input.press('ArrowDown');
  await expect(row).toBeFocused();
  await row.press('Enter');
  await expect(reader.locator('[data-current-match] mark')).toBeInViewport();
  await expect(reader.locator('[data-current-match]')).toHaveAttribute('data-message-id', 'm4');
  await reader.getByRole('button', { name: '返回原阅读位置' }).click();
  await expect(reader.locator('article')).toHaveCount(2);
  await expect(reader.locator('[data-message-id="m1"]')).toBeInViewport();
  await expect(input).toHaveValue('END_OF_MESSAGE');
  await expect(reader.locator('[data-reader-find]')).toBeFocused();
});

test('Enter while results are pending opens the requested record and ignores late previews', async ({ page }) => {
  const input = page.getByRole('textbox', { name: '搜索会话' });
  await page.evaluate(() => { (window as any).__holdPreview = '回归测试'; });
  await input.fill('回归测试');
  await expect.poll(() => page.evaluate(() => typeof (window as any).__releasePreview)).toBe('function');
  await input.fill('正文');
  await input.press('Enter');
  await expect(page.locator('[data-session-id="b"]')).toBeFocused();
  await expect(page.getByRole('heading', { name: '完善文档' })).toBeVisible();
  await expect(page.locator('[data-session-id="b"] mark')).toHaveText('正文');
  await page.evaluate(() => (window as any).__releasePreview());
  const find = page.getByRole('textbox', { name: '查找本会话' });
  await expect(find).toHaveValue('正文');
  await find.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })));
  await find.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(page.locator('[data-session-id] mark')).toHaveText('正文');
  await input.fill('检查缓存');
  await expect(page.locator('[data-session-id="a"] strong mark')).toHaveText('检查缓存');
  expect(await page.evaluate(() => (window as any).__previewRequests.filter(({ query }: any) => query === '检查缓存').flatMap(({ ids }: any) => ids))).not.toContain('a');
});

test('off-screen records do not load preview bodies and a deep result jumps in the virtual reader', async ({ page }) => {
  await page.evaluate(() => {
    const state = window as any;
    const messages = state.__readerMessages;
    const records = state.__readerRecords;
    for (let i = 0; i < 350; i++) {
      records.push({ ...records[0], id: `many-${i}`, title: `历史会话 ${i}`, updatedAt: 1600000000000 - i });
      messages.push({ id: `long-${i}`, role: i % 2 ? 'user' : 'assistant', text: i === 303 ? '注意蓝色灯塔的位置' : `核对 ${i}`, timestamp: 1790668810000 + i * 1000 });
    }
  });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  await expect(page.getByLabel('会话正文')).toHaveAttribute('data-virtual', 'true');
  const input = page.getByRole('textbox', { name: '搜索会话' });
  await input.fill('蓝色灯塔');
  const row = page.locator('[data-session-id="a"]');
  await expect(row.locator('mark')).toHaveText('蓝色灯塔');
  const ids = await page.evaluate(() => (window as any).__previewRequests.flatMap(({ ids }: any) => ids));
  expect(ids.length).toBeLessThan(36);
  expect(ids).not.toContain('many-70');
  await row.click();
  const mark = page.locator('[data-message-id="long-303"] mark');
  await expect(mark).toBeInViewport({ ratio: .99 });
  await input.press('Escape');
  await expect(page.locator('[data-message-id="m1"]')).toBeInViewport();
  await expect(page.locator('[data-session-id] mark')).toHaveCount(0);
});


test('question search finds long prompts, steps between matches and works in the narrow menu', async ({ page }) => {
  await page.setViewportSize({ width: 1540, height: 840 });
  await page.evaluate(() => {
    const messages = (window as any).__readerMessages;
    for (let index = 3; index <= 215; index++) {
      messages.push({
        id: `q-${index}`, role: 'user', timestamp: 1790668810000 + 1000 * index,
        text: [20, 150].includes(index) ? '很长的背景资料。'.repeat(48) + `检查异步中断 ${index}` : `核对页面 ${index}`,
      });
    }
  });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const reader = page.getByLabel('会话正文');
  const input = page.getByRole('textbox', { name: '筛选提问或输入序号跳转' });
  const outline = page.getByRole('navigation', { name: '提问目录' });
  await input.fill('异步中断');
  await expect(outline.locator('mark')).toHaveText(['异步中断', '异步中断']);
  await input.evaluate(node => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })));
  await expect(input).toBeFocused();
  await expect(reader.locator('[data-message-id="m1"]')).toBeInViewport();
  await input.press('Enter');
  await expect(reader.locator('[data-message-id="q-20"]')).toBeInViewport();
  await outline.getByRole('button', { name: '跳到下一条提问' }).click();
  await expect(reader.locator('[data-message-id="q-150"]')).toBeInViewport();
  await expect(outline.getByRole('button', { name: '跳到下一条提问' })).toBeDisabled();
  await input.press('ArrowDown');
  await expect(outline.locator('[data-outline-index="20"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(input).toBeFocused();
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await expect(outline.locator('[data-outline-index="150"]')).toBeInViewport();
  await input.press('ArrowDown');
  await expect(outline.locator('[data-outline-index="1"]')).toBeFocused();
  await page.keyboard.press('End');
  await expect(outline.locator('[data-outline-index="215"]')).toBeFocused();
  await expect(outline.locator('[data-outline-index="215"]')).toBeInViewport({ ratio: .99 });
  await page.keyboard.press('Home');
  await expect(outline.locator('[data-outline-index="1"]')).toBeFocused();
  await page.setViewportSize({ width: 1120, height: 580 });
  const more = reader.locator('[data-reader-more] > summary');
  await more.click();
  await reader.getByRole('button', { name: '提问目录' }).click();
  await input.fill('#88');
  await expect(reader.locator('[data-outline-index="88"]')).toBeVisible();
  await input.press('Enter');
  await expect(more).toBeFocused();
  await expect(input).toBeHidden();
  await expect(reader.locator('[data-message-id="q-88"]')).toBeInViewport();
});


test('leaving a search hit restores a deep reading anchor before and after switching sessions', async ({ page }) => {
  await page.setViewportSize({ width: 1520, height: 808 });
  await page.evaluate(() => {
    const messages = (window as any).__readerMessages;
    for (let index = 3; index <= 520; index++) {
      messages.push({
        id: `q-${index}`, role: 'user', timestamp: 1790668810000 + 1000 * index,
        text: index === 20 ? '寻找橘色的标记' : `第 ${index} 项复查`,
      }, {
        id: `r-${index}`, role: 'assistant', timestamp: 1790668810050 + 1000 * index,
        text: '### 当前检查结果\n\n' + '- 核对读取逻辑\n'.repeat(2 + index % 8),
      });
    }
  });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const reader = page.getByLabel('会话正文');
  const input = page.getByRole('textbox', { name: '筛选提问或输入序号跳转' });
  await input.fill('#387');
  await input.press('Enter');
  const question = reader.locator('[data-message-id="q-387"]');
  await expect(question).toBeInViewport({ ratio: .99 });
  const offset = () => question.evaluate(el => el.getBoundingClientRect().top - document.querySelector('[data-reader-bar]')!.getBoundingClientRect().bottom);
  await expect.poll(offset).toBeGreaterThanOrEqual(0);
  const top = await offset();

  const search = page.getByRole('textbox', { name: '搜索会话' });
  await search.fill('橘色');
  await expect(page.locator('[data-session-id="a"] mark')).toHaveText('橘色');
  await search.press('Enter');
  await expect(reader.locator('[data-current-match] mark')).toBeInViewport();
  await reader.getByRole('button', { name: '返回原阅读位置' }).click();
  await expect(question).toBeInViewport({ ratio: .99 });
  await expect.poll(async () => Math.abs(await offset() - top)).toBeLessThan(4);
  await search.press('Escape');
  await page.locator('[data-session-id="b"]').click();
  await expect(page.getByRole('heading', { name: '完善文档' })).toBeVisible();
  await page.locator('[data-session-id="a"]').click();
  await expect(question).toBeInViewport({ ratio: .99 });
  await expect.poll(async () => Math.abs(await offset() - top)).toBeLessThan(4);
});


test('narrow reader keeps find accessible by keyboard and fits the More menu below the title', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await page.locator('[data-session-id="a"]').click();
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toBeHidden();
  await page.keyboard.press('Control+f');
  const input = page.getByRole('textbox', { name: '查找本会话' });
  await expect(input).toBeFocused();
  await input.fill('缓存');
  await input.press('Enter');
  await page.keyboard.press('Control+f');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('缓存');
  const menu = page.locator('[data-reader-more] > div');
  const toggle = page.locator('[data-reader-more] > summary');
  await toggle.click();
  await expect(menu).toBeInViewport({ ratio: .99 });
  await expect.poll(() => menu.evaluate(el => {
    const reader = el.closest('[data-reader-root]')!.parentElement!;
    return reader.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
  })).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await page.getByRole('button', { name: '← 返回会话列表' }).click();
  await page.keyboard.press('Control+f');
  await expect(page.getByRole('textbox', { name: '搜索会话' })).toBeFocused();
});

test('knowledge drafts preserve references, redact credentials and retain the conclusion of long Skill notes', async ({ page }) => {
  const reference = '{{cliora-secret:11111111-1111-4111-8111-111111111111}}';
  await page.evaluate(reference => {
    const win = window as any;
    const api = win.__TAURI_INTERNALS__;
    const invoke = api.invoke;
    win.__readerMessages[0].text = 'Check rollout ' + reference + '\nAuthorization: Bearer hidden-canary\n' + '日志'.repeat(3600) + '\nFinal result ✅';
    win.__savedDrafts = [];
    api.invoke = async (cmd: string, args: any) => {
      if (cmd === 'list_skill_packages') return [];
      if (cmd === 'save_prompt' || cmd === 'save_skill_draft') {
        win.__savedDrafts.push(args);
        return {};
      }
      return invoke(cmd, args);
    };
  }, reference);
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const first = page.locator('[data-message-id="m1"]').first();
  await expect(first).toContainText('Check rollout');
  await first.locator('[data-distill-action="skill"]').click();
  const skill = page.locator('[data-distill-dialog="skill"]');
  const body = skill.locator('[data-distill-body]');
  await expect(skill.locator('[data-distill-masked]')).toBeVisible();
  await expect(body).toHaveValue(/Final result ✅/);
  expect(await body.inputValue()).toContain(reference);
  expect(await body.inputValue()).not.toContain('hidden-canary');
  await skill.locator('[data-distill-skill-name]').fill('rollout-check');
  await expect(body).toHaveValue(/name: rollout-check/);
  await page.locator('[data-distill-save]').click();
  await page.getByRole('button', { name: '留在这里' }).click();
  await expect(skill).toHaveCount(0);
  await expect(first.locator('[data-distill-action="skill"]')).toBeFocused();
  await first.locator('[data-distill-action="prompt"]').click();
  const prompt = page.locator('[data-distill-dialog="prompt"]');
  await expect(prompt.locator('[data-distill-tags]')).toHaveValue('Codex');
  await page.locator('[data-distill-save]').click();
  await page.getByRole('button', { name: '留在这里' }).click();
  await expect(prompt).toHaveCount(0);
  await expect(first.locator('[data-distill-action="prompt"]')).toBeFocused();
  const drafts = await page.evaluate(() => (window as any).__savedDrafts);
  expect(drafts).toHaveLength(2);
  expect(drafts[0].content).toContain('name: rollout-check');
  expect(drafts[1].draft.body).toContain(reference);
  expect(JSON.stringify(drafts)).not.toContain('hidden-canary');
});

test('local indexing pauses, retries, and refreshes the active search once complete', async ({ page }) => {
  await page.evaluate(() => {
    const win = window as any;
    const previous = win.__TAURI_INTERNALS__.invoke;
    let stage = 'initial';
    win.__indexStarts = 0;
    win.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'cancel_history_fts_backfill') stage = 'paused';
      else if (command === 'start_history_fts_backfill') {
        win.__indexStarts += 1;
        stage = win.__indexStarts === 1 ? 'active' : win.__indexStarts === 2 ? 'failed' : 'complete';
      } else if (command !== 'get_history_fts_backfill_progress') return previous(command, args);
      return { running: stage === 'active', cancelled: stage === 'paused', complete: stage === 'complete',
        error: stage === 'failed' ? 'temporary' : null, indexedTotal: stage === 'complete' ? 2 : 1, sessionTotal: 2 };
    };
  });
  await page.getByRole('button', { name: '刷新本机记录' }).click();
  const bar = page.locator('[data-fts-backfill-bar]');
  await bar.getByRole('button', { name: '暂停索引' }).click();
  await expect(bar).toContainText('已暂停索引');
  await page.getByRole('textbox', { name: '搜索会话' }).fill('正文');
  await expect(page.locator('[data-session-id="a"]')).toHaveCount(0);
  await bar.getByRole('button', { name: '继续索引' }).click();
  await expect(bar).toContainText('索引构建失败');
  const requests = () => page.evaluate(() => (window as any).__reader.filters.filter((f: any) => f.search === '正文').length);
  const before = await requests();
  await bar.getByRole('button', { name: '继续索引' }).click();
  await expect(bar).toHaveCount(0);
  await expect.poll(requests).toBe(before + 1);
  expect(await page.evaluate(() => (window as any).__indexStarts)).toBe(3);
});
