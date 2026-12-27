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
        if (command === 'list_history_sessions') { control.filters.push(args.filter); return structuredClone(records); }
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
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
  await expect(page.getByLabel('会话正文')).toBeVisible();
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

