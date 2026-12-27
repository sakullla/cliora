import type { Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { agentMessage, installAcpMock, openWorkbench as openAcpWorkbench, snapshot } from './acpMock';
import { installConfigurationWorkspace } from './configuration-workspace-fixture';
import { openHome } from './loadApp';
import { expect, freshPage, test } from './sharedPage';
import { installPlatformFixture, openWorkbench } from './workbenchMock';

const KEY = 'cliora:interface-density';
const sizesOf = {
  compact: { control: 28, small: 24, row: 30, menuItem: 26, rowPad: 10, cardPad: 12 },
  standard: { control: 36, small: 30, row: 44, menuItem: 34, rowPad: 14, cardPad: 18 },
  relaxed: { control: 40, small: 34, row: 50, menuItem: 38, rowPad: 16, cardPad: 22 },
} as const;
type Density = keyof typeof sizesOf;
const densities = Object.keys(sizesOf) as Density[];

const densityOf = (page: Page) => page.locator('html').getAttribute('data-density');

async function openSettings(page: Page) {
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  return page.getByRole('dialog', { name: '设置' });
}

const nextFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Moves the window to another display. Chromium's emulation reports it to the page only together with a size change. */
async function setDisplay(page: Page, screenHeight: number, width: number, deviceScaleFactor = 1) {
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setDeviceMetricsOverride', { width, height: 720, deviceScaleFactor, mobile: false, screenWidth: Math.round(screenHeight * 16 / 9), screenHeight });
  await nextFrames(page);
}

test('settings offers four choices, finds them by search, applies at once and keeps the choice', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  // The default is automatic; the test display has one device pixel per CSS pixel and is not tall.
  expect(await densityOf(page)).toBe('standard');
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();

  const settings = await openSettings(page);
  const choice = settings.getByRole('radiogroup', { name: '界面密度' });
  await expect(choice.getByRole('radio')).toHaveText(['自动', '紧凑', '标准', '宽松']);
  await expect(choice.getByRole('radio', { name: '自动' })).toHaveAttribute('aria-checked', 'true');
  await expect(settings.locator('#settings-density')).toContainText('当前为标准');

  for (const query of ['界面密度', '1080p', 'density']) {
    await settings.getByRole('searchbox', { name: '搜索设置' }).fill(query);
    await expect(settings.getByRole('region', { name: '设置搜索结果' }).getByText('界面密度', { exact: true })).toBeVisible();
  }
  await settings.getByRole('searchbox', { name: '搜索设置' }).fill('界面密度');
  await settings.getByRole('searchbox', { name: '搜索设置' }).press('Enter');
  await expect(settings.locator('#settings-interface')).toHaveAttribute('data-flash-anchor', 'true');

  await choice.getByRole('radio', { name: '宽松' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  await expect(settings.locator('#settings-density')).not.toContainText('当前为');
  // Keyboard moves and selects like every other segmented control.
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('html')).toHaveAttribute('data-density', 'standard');

  await page.reload();
  await expect(page.getByRole('navigation', { name: '页面' })).toBeVisible();
  expect(await densityOf(page)).toBe('standard');
});

test('the density is on the document before the first element is rendered', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.addInitScript((key) => {
    localStorage.setItem(key, 'relaxed');
    new MutationObserver((_, observer) => {
      if (!document.getElementById('root')?.firstElementChild) return;
      (window as any).__densityAtFirstRender = document.documentElement.dataset.density ?? 'missing';
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  }, KEY);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: '页面' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__densityAtFirstRender)).toBe('relaxed');
});

test('automatic follows the height of the screen and never picks compact, a manual choice does not, and other windows follow the choice', freshPage('display emulation and a second page'), async ({ page, context }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-density', 'standard');
  await setDisplay(page, 1440, 1281);
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  // Low pixel ratios are no reason for compact any more.
  await setDisplay(page, 1080, 1280, 1.25);
  await expect(page.locator('html')).toHaveAttribute('data-density', 'standard');
  // A webview that reports nothing at all is caught when the window is used again.
  await setDisplay(page, 1600, 1280, 2);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  await setDisplay(page, 1439, 1281);
  await expect(page.locator('html')).toHaveAttribute('data-density', 'standard');

  const other = await context.newPage();
  await installConfigurationWorkspace(other, 'codex');
  await other.goto('/');
  const settings = await openSettings(other);
  await settings.getByRole('radiogroup', { name: '界面密度' }).getByRole('radio', { name: '紧凑' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  await setDisplay(page, 1440, 1280);
  expect(await densityOf(page)).toBe('compact');
  await settings.getByRole('radiogroup', { name: '界面密度' }).getByRole('radio', { name: '自动' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
});

test('changing density keeps the conversation, its scroll position and the draft', freshPage('display emulation'), async ({ page }) => {
  await installAcpMock(page, {
    conversations: [snapshot({ id: 'a1', timeline: Array.from({ length: 40 }, (_, index) => agentMessage(`m${index}`, `第 ${index} 段回复。${'内容'.repeat(60)}`)) })],
  });
  await openAcpWorkbench(page);
  const draft = page.locator('[data-acp-body="a1"] [data-acp-input-wrap] textarea');
  await draft.fill('还没写完的草稿');
  await draft.evaluate((node: HTMLTextAreaElement) => { node.setSelectionRange(2, 4); (window as any).__draftNode = node; });
  const message = page.locator('[data-acp-body="a1"]').getByText('第 20 段回复', { exact: false }).first();
  // Scroll up by hand to read an earlier part.
  await page.locator('[data-acp-body="a1"]').getByText('第 39 段回复', { exact: false }).first().hover();
  await expect.poll(async () => {
    if (await message.count() && await message.evaluate((node) => { const box = node.getBoundingClientRect(); return box.top > 60 && box.top < 500; })) return true;
    await page.mouse.wheel(0, -160);
    return false;
  }, { intervals: [40], timeout: 15_000 }).toBe(true);
  const before = (await message.boundingBox())!.y;

  await setDisplay(page, 1440, 1281);
  await expect(page.locator('html')).toHaveAttribute('data-density', 'relaxed');
  await expect(draft).toHaveValue('还没写完的草稿');
  expect(await draft.evaluate((node: HTMLTextAreaElement) => ({ same: node === (window as any).__draftNode, start: node.selectionStart, end: node.selectionEnd, focused: document.activeElement === node }))).toEqual({ same: true, start: 2, end: 4, focused: true });
  await expect.poll(async () => Math.abs((await message.boundingBox())!.y - before)).toBeLessThan(40);
});

test('changing density keeps the terminal and settles on one grid', freshPage('terminal geometry'), async ({ page }) => {
  await installPlatformFixture(page);
  await page.addInitScript(() => {
    localStorage.setItem('cliora:workbench-font-size', '16');
    localStorage.setItem('cliora:workbench-density', 'relaxed');
  });
  await openWorkbench(page);
  const text = page.locator('.xterm-accessibility-tree').first();
  const screen = page.locator('.xterm-screen:visible');
  let settled = '';
  await expect.poll(async () => {
    const now = JSON.stringify(await screen.boundingBox());
    const stable = now === settled;
    settled = now;
    return stable;
  }, { intervals: [150] }).toBe(true);
  await page.evaluate(() => { (window as any).__terminalNode = document.querySelector('.xterm'); (window as any).__resizes.length = 0; });

  for (const density of ['relaxed', 'standard', 'compact'] as const) {
    await page.evaluate(() => { (window as any).__resizes.length = 0; });
    // What another window's change delivers; the pixel ratio, and with it the glyph grid, stays put.
    await page.evaluate(([key, value]) => {
      localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
    }, [KEY, density]);
    await expect(page.locator('html')).toHaveAttribute('data-density', density);
    // Deliberate window: a second, late resize would make the CLI redraw twice.
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => (window as any).__resizes.length), density).toBeLessThanOrEqual(1);
  }
  expect(await page.evaluate(() => (window as any).__terminalNode === document.querySelector('.xterm'))).toBe(true);
  await expect(text).toContainText('codex-ready');
  expect(await page.evaluate(() => ({ size: localStorage.getItem('cliora:workbench-font-size'), line: localStorage.getItem('cliora:workbench-density') }))).toEqual({ size: '16', line: 'relaxed' });
});

test('page text stays at 12px or more at the compact density', async ({ page }) => {
  await installConfigurationWorkspace(page, 'codex');
  await page.goto('/');
  const small = () => page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const found: string[] = [];
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement!;
      if (!walker.currentNode.textContent!.trim() || !parent.checkVisibility()) continue;
      const size = parseFloat(getComputedStyle(parent).fontSize);
      if (size < 12) found.push(`${size}px ${parent.className} ${walker.currentNode.textContent!.trim().slice(0, 30)}`);
    }
    return found;
  });
  await openHome(page);
  expect(await small()).toEqual([]);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具', exact: true }).click();
  await expect(page.getByRole('button', { name: '新建配置', exact: true })).toBeVisible();
  expect(await small()).toEqual([]);
  await openSettings(page);
  expect(await small()).toEqual([]);
});

/** The shared components on one page, built from source: most have no page of their own to be seen on. */
async function buildGallery() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const entry = 'virtual:density-gallery.tsx';
  const source = `
    import { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import '/src/i18n';
    import '/src/style.css';
    import { Icon } from '/src/components/Icon';
    import { RowMenu } from '/src/components/RowMenu';
    import { StatusBanner } from '/src/components/StatusBanner';
    import { Badge, Button, Card, FilterChip, FoldButton, IconButton, InlineMeta, ListRow, SearchField, Segmented, StatePanel, StatusBadge, Tabs, tabPanelProps } from '/src/components/ui';
    function Gallery() {
      const [tab, setTab] = useState('one');
      const [opened, setOpened] = useState('');
      const [folded, setFolded] = useState(true);
      const actions = (name) => <><IconButton size="sm" aria-label={name + ' 收藏'} icon={<Icon name="star" size={16} />} /><RowMenu label={name + ' 更多'}><button role="menuitem">重命名</button><button role="menuitem" data-danger="true">删除</button></RowMenu></>;
      return <main style={{ display: 'grid', gap: 12, width: 480, height: '100vh', overflow: 'auto' }}>
        <div data-part="buttons" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button variant="primary" icon={<Icon name="plus" size={13} />}>主操作</Button><Button>次要</Button><Button variant="ghost">弱化</Button><Button size="sm">小</Button>
        </div>
        <div data-part="fields" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><SearchField label="搜索" value="" onChange={() => {}} /><Segmented label="视图" value="a" onChange={() => {}} options={[{ value: 'a', label: '列表' }, { value: 'b', label: '网格' }]} /><Segmented size="sm" label="排序" value="a" onChange={() => {}} options={[{ value: 'a', label: '最近' }, { value: 'b', label: '名称' }]} /></div>
        <div data-part="tags" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Badge>标签</Badge><Badge tone="accent" dot data-accent-dot-sample="">重点</Badge><StatusBadge domain="session" state="error" /><StatusBadge domain="session" state="idle" /><StatusBadge domain="session" state="working" /><FilterChip>筛选</FilterChip><FilterChip active count={3}>已选</FilterChip></div>
        <div data-part="cards" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}><Card><strong>卡片</strong><span>说明文字</span></Card><Card selected><strong>已选卡片</strong><span>说明文字</span></Card></div>
        <div data-part="fold"><p>一段很长的回复。</p><FoldButton expanded={!folded} onClick={() => setFolded(!folded)}>{folded ? '展开内容' : '收起内容'}</FoldButton></div>
        <StatusBanner tone="success" onDismiss={() => {}}>已保存</StatusBanner><StatusBanner tone="warning">需要处理</StatusBanner><StatusBanner tone="error" action={<Button size="sm">重试</Button>}>没有保存</StatusBanner>
        <Tabs label="分区" idBase="g" value={tab} onChange={setTab} options={[{ value: 'one', label: '改动', count: 12, icon: <Icon name="file" size={14} /> }, { value: 'two', label: '步骤' }, { value: 'off', label: '停用', disabled: true }, { value: 'three', label: '子代理' }]} />
        <div {...tabPanelProps('g', tab)}>面板 {tab}</div>
        <div style={{ width: 280 }} data-part="rows">
          <ListRow title="一个名字很长很长很长很长很长很长很长很长的仓库" meta={<InlineMeta items={['main', null, { content: '/Users/dev/work/deep/nested/path/of/a/repository', mono: true, shrink: true }, '3 天前']} />} leading={<Icon name="folder" size={16} />} actions={actions('甲')} onOpen={() => setOpened('甲')} openLabel="打开甲" />
          <ListRow title="已选中" selected trailing={<span>12</span>} actions={actions('乙')} onOpen={() => setOpened('乙')} />
          <ListRow title="纯文本" />
        </div>
        <output>{opened}</output>
        {['empty', 'no-results', 'error', 'stale', 'offline'].map((state) => <StatePanel key={state} state={state} detail="原因与仍可用的内容" action={<Button size="sm">下一步</Button>} />)}
        {['loading', 'error', 'stale', 'offline'].map((state) => <StatePanel key={state} layout="inline" state={state} detail="原因与仍可用的内容" action={<Button size="sm">重试</Button>} />)}
        <StatePanel state="loading" rows={3} className="loading-sample" />
      </main>;
    }
    createRoot(document.getElementById('root')).render(<Gallery />);
  `;
  const result = await build({
    root, configFile: false, logLevel: 'error', publicDir: false,
    plugins: [{
      name: 'density-gallery',
      resolveId: (id) => (id === entry ? `${root}${entry.replace('virtual:', '__')}` : undefined),
      load: (id) => (id.endsWith('__density-gallery.tsx') ? source : undefined),
    }],
    build: { write: false, cssCodeSplit: false, minify: false, target: 'es2022', rolldownOptions: { input: entry, output: { format: 'iife', codeSplitting: false } } },
  });
  const output = (Array.isArray(result) ? result : [result]).flatMap((item) => ('output' in item ? item.output : []));
  const script = output.map((item) => (item.type === 'chunk' ? item.code : '')).join('\n');
  const style = output.map((item) => (item.type === 'asset' && item.fileName.endsWith('.css') ? String(item.source) : '')).join('\n');
  return { script, style };
}

test('shared components keep one shape per density in both themes, with reachable row actions and complete states', freshPage('touch emulation'), async ({ page }) => {
  const { script, style } = await buildGallery();
  await page.route('**/__density-gallery', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="/__density-gallery.css"></head><body><div id="root"></div><script src="/__density-gallery.js"></script></body></html>' }));
  await page.route('**/__density-gallery.js', (route) => route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script }));
  await page.route('**/__density-gallery.css', (route) => route.fulfill({ contentType: 'text/css; charset=utf-8', body: style }));
  await page.goto('/__density-gallery');
  await expect(page.locator('[data-list-row]')).toHaveCount(3);

  const measured: Record<string, Record<string, number>> = {};
  for (const density of densities) for (const theme of ['light', 'dark']) {
    await page.evaluate(([d, t]) => { document.documentElement.dataset.density = d; document.documentElement.dataset.theme = t; }, [density, theme]);
    const label = `${density} ${theme}`;
    measured[label] = await page.evaluate(() => {
      const height = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().height;
      const pad = (node: Element) => parseFloat(getComputedStyle(node).paddingLeft);
      return {
        button: height('[data-part="buttons"] button'),
        small: height('[data-part="buttons"] button[data-size="sm"]'),
        search: height('[data-part="fields"] .search-field'),
        segmented: height('[data-part="fields"] [role="radiogroup"]'),
        segmentedSmall: height('[data-part="fields"] [role="radiogroup"][aria-label="排序"]'),
        badge: height('[data-part="tags"] > span'),
        row: height('[data-list-row]:last-child'),
        cardPad: pad(document.querySelector('[data-card]')!),
        rowPad: pad(document.querySelector('[data-list-row]')!.firstElementChild!),
        twoLine: height('[data-list-row][data-two-line]'),
        skeleton: height('.skeleton-line'),
      };
    });
    const sizes = measured[label];
    const wanted = sizesOf[density];
    expect(sizes.button, label).toBe(wanted.control);
    expect(sizes.search, label).toBe(wanted.control);
    expect(sizes.segmented, label).toBe(wanted.control);
    expect(sizes.small, label).toBe(wanted.small);
    expect(sizes.cardPad, label).toBe(wanted.cardPad);
    expect(sizes.rowPad, label).toBe(wanted.rowPad);
    expect(sizes.segmentedSmall, `${label}: small segments line up with small buttons`).toBe(sizes.small);
    expect(sizes.row, label).toBe(wanted.row);
    expect(sizes.skeleton, `${label}: loading rows are as tall as real ones`).toBe(sizes.row);
    // Every icon in a button follows the density, whatever size the caller asked for.
    const icons = await page.locator('[data-part="buttons"] svg, [data-row-actions] button[data-size="sm"] svg').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
    expect(new Set(icons).size, label).toBe(1);
    // Nothing in the narrow rows spills out, and long text is cut rather than wrapped.
    expect(await page.locator('[data-part="rows"]').evaluate((node) => node.scrollWidth <= node.clientWidth), label).toBe(true);
    // Badges for different states share one height and differ in words, not only in color.
    const tags = await page.locator('[data-status]').evaluateAll((nodes) => nodes.map((node) => ({ height: node.getBoundingClientRect().height, text: node.textContent })));
    expect(new Set(tags.map((tag) => tag.height)).size, label).toBe(1);
    expect(new Set(tags.map((tag) => tag.text)).size, label).toBe(tags.length);
    // A menu opens at the density's item height and closes back to its trigger.
    await page.getByRole('button', { name: '甲 更多' }).click();
    const item = page.getByRole('menuitem', { name: '重命名' });
    await expect(item).toBeFocused();
    expect(await item.evaluate((node) => node.getBoundingClientRect().height), label).toBe(wanted.menuItem);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '甲 更多' })).toBeFocused();
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  }
  for (const density of densities) expect(measured[`${density} light`]).toEqual(measured[`${density} dark`]);

  // Selection looks the same on every shared component: one neutral fill, a heavier name, nothing drawn on it.
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const selection = await page.evaluate(() => {
      const probe = document.createElement('i');
      probe.style.background = 'var(--selected)';
      document.body.append(probe);
      const fill = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { fill, states: [...document.querySelectorAll('[data-list-row][data-selected], [data-card][data-selected], button[aria-pressed="true"]')].map((node) => {
        const style = getComputedStyle(node);
        return { fill: style.backgroundColor, shadow: style.boxShadow, bar: getComputedStyle(node, '::before').content };
      }) };
    });
    expect(selection.states).toHaveLength(3);
    for (const state of selection.states) expect(state, theme).toEqual({ fill: selection.fill, shadow: 'none', bar: 'none' });

    // Non-overlay primitives stay flat (no drop shadow), accent dots use --accent (not green --live),
    // and focused text inputs darken their border instead of drawing a 3px halo ring.
    await page.locator('[data-part="fields"] .search-field input').focus();
    const chrome = await page.evaluate(() => {
      const colorOf = (token: string) => {
        const probe = document.createElement('i');
        probe.style.background = `var(${token})`;
        document.body.append(probe);
        const value = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return value;
      };
      const shadows = [...document.querySelectorAll('[data-part="buttons"] button, [data-card], [data-part="tags"] button, [data-part="fields"] .search-field')]
        .map((node) => getComputedStyle(node).boxShadow);
      const searchFrame = document.querySelector('[data-part="fields"] .search-field')!;
      const searchStyle = getComputedStyle(searchFrame);
      const accentDot = document.querySelector('[data-accent-dot-sample] > span')!;
      return {
        shadows,
        searchBorder: searchStyle.borderTopColor,
        searchShadow: searchStyle.boxShadow,
        searchOutline: searchStyle.outlineStyle,
        accentDotColor: getComputedStyle(accentDot).backgroundColor,
        accentColor: colorOf('--accent'),
        liveColor: colorOf('--live'),
      };
    });
    for (const shadow of chrome.shadows) expect(shadow, theme).toBe('none');
    expect(chrome.searchShadow, theme).toBe('none');
    expect(chrome.searchOutline, theme).toBe('none');
    expect(chrome.searchBorder, theme).toBe(chrome.accentColor);
    expect(chrome.accentDotColor, theme).toBe(chrome.accentColor);
    expect(chrome.accentDotColor, theme).not.toBe(chrome.liveColor);
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  }
  await expect(page.locator('[data-list-row][data-selected]').getByText('已选中')).toHaveCSS('font-weight', '600');

  // The button after long content points where its end will go: down to open, up to fold.
  const fold = page.locator('[data-part="fold"] button');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold.locator('svg')).toHaveAttribute('data-icon', 'chevronDown');
  await fold.focus();
  await page.keyboard.press('Enter');
  await expect(fold).toHaveText('收起内容');
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(fold.locator('svg')).toHaveAttribute('data-icon', 'chevronUp');
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());

  // Row actions: hidden at rest, same place and same row size once shown, by pointer or by keyboard.
  const row = page.locator('[data-list-row]').first();
  const actions = row.locator('[data-row-actions]');
  await page.mouse.move(700, 5);
  await expect(actions).toHaveCSS('opacity', '0');
  const rest = [await row.boundingBox(), await actions.boundingBox()];
  await row.hover();
  await expect(actions).toHaveCSS('opacity', '1');
  expect([await row.boundingBox(), await actions.boundingBox()]).toEqual(rest);
  await page.mouse.move(700, 5);
  await page.getByRole('button', { name: '打开甲' }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '甲 收藏' })).toBeFocused();
  await expect(actions).toHaveCSS('opacity', '1');
  expect(await page.getByRole('button', { name: '甲 收藏' }).evaluate((node) => getComputedStyle(node).outlineStyle)).toBe('solid');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('output')).toHaveText('甲');
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());

  // A device without hover shows them all the time.
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);
  await expect(actions).toHaveCSS('opacity', '1');
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await session.detach();

  // Tabs: one Tab stop, arrows skip a disabled tab, and the panel is tied to its tab.
  await page.getByRole('tab', { name: /改动/ }).focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '子代理' })).toBeFocused();
  await expect(page.getByRole('tabpanel', { name: '子代理' })).toHaveText('面板 three');
  await expect(page.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);

  // Every state says what happened, why, and what to do next, with its own icon.
  const states = await page.locator('.empty-state').evaluateAll((nodes) => nodes.map((node) => ({
    state: node.getAttribute('data-state'), layout: node.getAttribute('data-layout'),
    title: node.querySelector('h2, strong')?.textContent, detail: !!node.querySelector('p')?.textContent, action: !!node.querySelector('button'),
    glyph: node.querySelector('.empty-symbol svg')?.getAttribute('data-icon') ?? 'spinner',
  })));
  expect(states).toHaveLength(9);
  for (const state of states) expect(state, JSON.stringify(state)).toMatchObject({ detail: true, action: true, title: expect.stringMatching(/.+/) });
  expect(new Set(states.filter((state) => state.layout === 'page').map((state) => state.glyph)).size).toBe(5);
  await expect(page.locator('.loading-sample')).toHaveAttribute('aria-busy', 'true');
  // Reduced motion stills the loading placeholder.
  await expect(page.locator('.loading-sample .skeleton-block').first()).toHaveCSS('animation-name', 'none');
});
