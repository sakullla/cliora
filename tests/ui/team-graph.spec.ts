import path from 'node:path';
import type { Page } from '@playwright/test';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import type { TaskStatus, TeamGraph } from '../../src/types/team';
import { expect, test } from './sharedPage';

// The graph mounted by itself with the real tokens, beside a stand-in for the detail: the team
// workspace that will hold it is a later step.
let harness: string;
test.beforeAll(async () => {
  const entry = 'virtual:team-graph-test';
  const at = (file: string) => JSON.stringify(path.resolve(file));
  const source = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import i18n from ${at('src/i18n/index.ts')};
    import ${at('src/style.css')};
    import { setInterfaceDensity } from ${at('src/lib/interfaceDensity.ts')};
    import { TeamTaskGraph } from ${at('src/features/team/graph/TeamTaskGraph.tsx')};
    const h = React.createElement;
    window.__calls = [];
    window.__look = async ({ theme, density, language }) => {
      document.documentElement.dataset.theme = theme;
      setInterfaceDensity(density);
      await i18n.changeLanguage(language);
    };
    function Harness() {
      const [graph, setGraph] = React.useState(null);
      const [selected, setSelected] = React.useState(null);
      const [statusFilter, setStatusFilter] = React.useState('all');
      const handle = React.useRef(null);
      const back = React.useRef(null);
      const [toDetail, setToDetail] = React.useState(false);
      window.__graph = value => flushSync(() => setGraph(value));
      window.__select = id => flushSync(() => setSelected(id));
      window.__downstream = [];
      React.useEffect(() => { if (toDetail) { back.current?.focus(); setToDetail(false); } }, [toDetail]);
      const choose = (id, source) => { window.__calls.push([id, source]); setSelected(id); setToDetail(!!id && source === 'keyboard'); };
      return h('div', { style: { display: 'flex', height: '100%', background: 'var(--surface)' } },
        h('div', { style: { flex: 1, minWidth: 0 } }, graph && h(TeamTaskGraph, {
          ref: handle,
          graph,
          selectedId: selected,
          statusFilter,
          onStatusFilterChange: setStatusFilter,
          onAddDownstream: (task) => { window.__downstream.push(task.id); },
          onSelect: choose,
          members: [{ id: 'm1', name: '后端' }, { id: 'm2', name: 'A member with quite a long name for one line' }],
        })),
        selected && h('aside', { 'aria-label': 'detail', style: { width: 260 } }, selected,
          h('button', { ref: back, onClick: () => handle.current.focusTask(selected) }, 'back')));
    }
    createRoot(document.getElementById('root')).render(h(Harness));
  `;
  const result = await build({ configFile: false, logLevel: 'silent', plugins: [react(), { name: 'team-graph-test', resolveId: id => id === entry ? `\0${entry}` : undefined, load: id => id === `\0${entry}` ? source : undefined }], build: { write: false, minify: false, cssCodeSplit: false, rollupOptions: { input: entry } } });
  const { output } = (Array.isArray(result) ? result[0] : result) as { output: { type: string; code?: string; fileName: string; source?: string | Uint8Array }[] };
  const code = output.filter(item => item.type === 'chunk').map(item => item.code).join('\n');
  const css = output.filter(item => item.fileName.endsWith('.css')).map(item => String(item.source)).join('\n');
  harness = `<html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script type="module">${code.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
});

type Task = [id: string, title: string, status: TaskStatus, owner?: string | null];
type Hooks = { __graph: (graph: TeamGraph) => void; __select: (id: string | null) => void; __calls: unknown[]; __look: (look: object) => Promise<void> };

function graphOf(tasks: Task[], pairs: string, hidden = 0): TeamGraph {
  return {
    teamId: 'team', totalTasks: tasks.length + hidden, hiddenTasks: hidden,
    nodes: tasks.map(([id, title, status, owner = 'm1']) => ({ id, title, status, assignedMemberId: owner, claimedByMemberId: null, hiddenDependencies: 0 })),
    edges: pairs.split(' ').filter(Boolean).map((pair) => ({ from: pair.split('>')[0], to: pair.split('>')[1] })),
  };
}

const TWELVE = graphOf([
  ['a', '确定索引结构', 'completed'], ['b', '实现检索查询', 'in_progress'], ['c', '增量索引迁移', 'failed'], ['d', '结果列表与高亮', 'waiting_human', 'm2'],
  ['e', '复核排序稳定性', 'blocked', null], ['f', '补充旧库升级用例，包括中断后恢复以及重复执行的情况', 'verifying'], ['g', '导出时保持响应', 'ready'], ['h', '合并检索结果', 'pending', 'm2'],
  ['i', '更新使用说明', 'paused'], ['j', '端到端回归', 'pending'], ['k', '发布检查', 'pending', null], ['l', '清理旧接口', 'cancelled'],
], 'a>b a>c a>d b>e c>e c>f d>g e>h f>h g>i h>j i>j j>k a>k d>l l>k');

async function open(page: Page, graph: TeamGraph) {
  await page.route(/\/__team_graph/, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: harness }));
  await page.goto('/__team_graph');
  await page.waitForFunction(() => '__graph' in window);
  await show(page, graph);
  await expect(page.locator('[data-team-graph]')).toBeVisible();
}
const show = (page: Page, graph: TeamGraph) => page.evaluate((value) => (window as unknown as Hooks).__graph(value), graph);
const node = (page: Page, id: string) => page.locator(`[data-graph-node="${id}"]`);
const focusedNode = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('data-graph-node') ?? null);
const percent = (page: Page) => page.getByRole('button', { name: /恢复原始大小/ });
const viewport = (page: Page) => page.locator('[data-team-graph] > div').last();

/** Points of the drawn lines that lie inside a task, and pairs of tasks that overlap. */
const collisions = (page: Page) => page.evaluate(() => {
  const line = document.querySelector<SVGPathElement>('[data-graph-lines]')!;
  const boxes = [...document.querySelectorAll('[data-graph-node]')].map((element) => ({ id: element.getAttribute('data-graph-node'), box: element.getBoundingClientRect() }));
  const matrix = line.getScreenCTM()!;
  const found: string[] = [];
  const length = line.getTotalLength();
  for (let at = 0; at <= length; at += 4) {
    const { x, y } = line.getPointAtLength(at).matrixTransform(matrix);
    for (const { id, box } of boxes) if (x > box.left + 1 && x < box.right - 1 && y > box.top + 1 && y < box.bottom - 1) found.push(`line in ${id}`);
  }
  for (const a of boxes) for (const b of boxes) {
    if (a.id! < b.id! && a.box.left < b.box.right && b.box.left < a.box.right && a.box.top < b.box.bottom && b.box.top < a.box.bottom) found.push(`${a.id} over ${b.id}`);
  }
  return { found, points: Math.floor(length / 4) };
});

test('twelve tasks with branches and joins: lines stay off the tasks and a selection shows its whole chain', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await open(page, TWELVE);
  await expect(page.locator('[data-graph-node]')).toHaveCount(12);
  // Default fit shows the full graph with no right-edge clipping.
  await expect.poll(() => viewport(page).evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
  await expect(node(page, 'k')).toBeInViewport({ ratio: 0.99 });
  await expect(node(page, 'b')).toContainText('实现检索查询');
  await expect(node(page, 'b')).toContainText('后端');
  await expect(node(page, 'b')).toContainText('执行中');
  await expect(node(page, 'e')).toContainText('未指派');
  await expect(node(page, 'e')).toHaveAccessibleName('复核排序稳定性；未指派；等前置任务；前置任务：实现检索查询和增量索引迁移；后续任务：合并检索结果');
  const { found, points } = await collisions(page);
  expect(points).toBeGreaterThan(200);
  expect(found).toEqual([]);

  await node(page, 'e').click();
  await expect(node(page, 'e')).toHaveAttribute('aria-current', 'true');
  const relation = (name: string) => page.locator(`[data-relation="${name}"]`).evaluateAll((all) => all.map((element) => element.getAttribute('data-graph-node')).sort());
  expect(await relation('before')).toEqual(['a', 'b', 'c']);
  expect(await relation('after')).toEqual(['h', 'j', 'k']);
  expect(await relation('none')).toEqual(['d', 'f', 'g', 'i', 'l']);
  await expect(page.locator('[data-graph-route]')).toHaveAttribute('d', /^M.+M.+M/);
  expect(await page.evaluate(() => (window as unknown as Hooks).__calls)).toEqual([['e', 'pointer']]);
  // A click on the free canvas clears it.
  const box = (await viewport(page).boundingBox())!;
  await page.mouse.click(box.x + 6, box.y + box.height - 6);
  await expect(page.locator('[data-relation]')).toHaveCount(0);
});

test('names, owners and states fit in every density, language, theme and width', async ({ page }) => {
  await open(page, TWELVE);
  for (const [width, density, language, theme] of [[720, 'compact', 'en', 'light'], [1360, 'standard', 'zh', 'dark'], [2560, 'relaxed', 'en', 'dark']] as const) {
    await page.setViewportSize({ width, height: 700 });
    await page.evaluate((look) => (window as unknown as Hooks).__look(look), { density, language, theme });
    await expect(node(page, 'd')).toContainText(language === 'en' ? 'Needs you' : '等你确认');
    const problems = await page.evaluate(() => {
      const list: string[] = [];
      if (document.documentElement.scrollWidth > innerWidth) list.push('page overflows');
      for (const button of document.querySelectorAll<HTMLElement>('[data-graph-node]')) {
        const [name, meta] = [...button.children] as HTMLElement[];
        const state = meta.lastElementChild as HTMLElement;
        const outer = button.getBoundingClientRect();
        const inner = state.getBoundingClientRect();
        if (state.scrollWidth > state.clientWidth + 1 || inner.right > outer.right || meta.getBoundingClientRect().bottom > outer.bottom || name.getBoundingClientRect().top < outer.top) list.push(button.textContent!);
      }
      return list;
    });
    expect(problems, `${width} ${density} ${language}`).toEqual([]);
    expect((await collisions(page)).found).toEqual([]);
    for (const control of await page.locator('[data-team-graph] > div').first().getByRole('button').all()) await expect(control).toBeInViewport({ ratio: 1 });
  }
});

test('the keyboard selects a task, opens its detail and comes back', async ({ page }) => {
  await open(page, TWELVE);
  await expect(page.getByRole('group', { name: /方向键移动/ })).toBeVisible();
  // One stop for the whole graph, after the zoom controls.
  await expect(page.locator('[data-graph-node][tabindex="0"]')).toHaveCount(1);
  await percent(page).focus();
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab');
  expect(await focusedNode(page)).toBe('a');
  await page.keyboard.press('ArrowRight');
  const second = await focusedNode(page);
  expect(['b', 'c', 'd']).toContain(second);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'back' })).toBeFocused();
  await expect(node(page, second!)).toHaveAttribute('aria-current', 'true');
  await page.keyboard.press('Enter');
  await expect(node(page, second!)).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  expect(await focusedNode(page)).toBe('a');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-relation]')).toHaveCount(0);
  await expect(node(page, 'a')).toBeFocused();
  // Down reaches every task and keeps the focused one in view.
  const seen = new Set(['a']);
  await page.keyboard.press('Home');
  for (let i = 0; i < 11; i += 1) {
    await page.keyboard.press('ArrowDown');
    seen.add((await focusedNode(page))!);
    await expect(page.locator('[data-graph-node]:focus')).toBeInViewport({ ratio: 0.99 });
  }
  expect(seen.size).toBe(12);
});

const FINISHED: Task[] = Array.from({ length: 10 }, (_, i) => [`x${i}`, `旧任务 ${i}`, i === 9 ? 'cancelled' : 'completed']);
const FOLDED = graphOf([['p', '前期调研', 'completed'], ['q', '方案评审', 'completed'], ['r', '接口定稿', 'completed'], ['s', '实现', 'in_progress'], ['t', '验收', 'pending'], ...FINISHED], 'p>q q>r r>s s>t', 3);

test('finished tasks fold, open with the focus inside, fold again, and a task chosen elsewhere comes out', async ({ page }) => {
  await open(page, FOLDED);
  await expect(page.locator('[data-graph-node]')).toHaveCount(5);
  await expect(page.getByText('图中有 15 项任务，另有 3 项可在列表中查看')).toBeVisible();
  const before = page.getByRole('button', { name: '2 项已完成；展开查看；后续任务：接口定稿' });
  await expect(before).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: '10 项已完成或跳过；展开查看' })).toBeVisible();
  // The chain of a selection includes the fold that holds a part of it.
  await node(page, 's').click();
  await expect(before).toHaveAttribute('data-relation', 'before');
  await before.focus();
  await page.keyboard.press('Enter');
  await expect(node(page, 'p')).toBeFocused();
  await expect(page.locator('[data-graph-node]')).toHaveCount(6);
  await page.getByRole('button', { name: '收起已完成的任务' }).click();
  await expect(before).toBeFocused();
  await page.evaluate(() => (window as unknown as Hooks).__select('x4'));
  await expect(node(page, 'x4')).toHaveAttribute('aria-current', 'true');
  await expect(node(page, 'x4')).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('[data-graph-node]')).toHaveCount(6);
  await expect(page.getByRole('button', { name: '收起已完成的任务' })).toHaveCount(0);
});

test('a refresh keeps the focus and the place, also when the focused task moves into a fold', async ({ page }) => {
  await open(page, FOLDED);
  await node(page, 'r').focus();
  const place = async () => (await node(page, 'r').boundingBox())!;
  const old = await place();
  await show(page, { ...FOLDED, nodes: [...FOLDED.nodes].reverse().map((item) => (item.id === 't' ? { ...item, status: 'ready' } : item)) });
  await expect(node(page, 't')).toContainText('就绪');
  expect(await place()).toEqual(old);
  await expect(node(page, 'r')).toBeFocused();
  await show(page, { ...FOLDED, nodes: FOLDED.nodes.map((item) => (item.id === 's' ? { ...item, status: 'completed' } : item)) });
  await expect(node(page, 'r')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^3 项已完成；/ })).toBeFocused();
});

function large(count: number): TeamGraph {
  const tasks: Task[] = [];
  const pairs: string[] = [];
  for (let i = 0; i < count; i += 1) {
    tasks.push([`t${String(i).padStart(3, '0')}`, `任务 ${i}`, i % 5 === 0 ? 'in_progress' : 'pending', i % 3 ? 'm1' : 'm2']);
    for (const back of [1 + (i * 7) % 11, 3 + (i * 13) % 17]) if (i % 9 && i >= back) pairs.push(`t${String(i - back).padStart(3, '0')}>${tasks[i][0]}`);
  }
  return graphOf(tasks, pairs.join(' '));
}

test('zoom, pan and fit', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 460 });
  await open(page, large(200));
  // Opens fitted to the viewport by default with no right-edge clipping.
  await expect.poll(() => viewport(page).evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
  for (const id of ['t000', 't100', 't199']) await expect(node(page, id)).toBeInViewport({ ratio: 1 });
  // Zoom to 100% to test panning and pointer-anchored Ctrl+wheel zoom.
  await percent(page).click();
  await expect(percent(page)).toHaveText('100%');
  const scrolled = () => viewport(page).evaluate((element) => [element.scrollLeft, element.scrollTop]);
  const box = (await viewport(page).boundingBox())!;

  // The free canvas is found from the page, since the tasks fill most of it.
  const free = await page.evaluate(({ left, top }) => {
    for (let y = top + 120; y < top + 340; y += 6) for (let x = left + 300; x < left + 700; x += 6) {
      if (!document.elementFromPoint(x, y)?.closest('[data-graph-node]')) return { x, y };
    }
    return null;
  }, { left: box.x, top: box.y });
  const [startLeft, startTop] = await scrolled();
  await page.mouse.move(free!.x, free!.y);
  await page.mouse.down();
  await page.mouse.move(free!.x - 120, free!.y - 80, { steps: 4 });
  await page.mouse.up();
  expect(await scrolled()).toEqual([startLeft + 120, startTop + 80]);
  await page.mouse.wheel(0, 40);
  await expect.poll(scrolled).toEqual([startLeft + 120, startTop + 120]);

  // Ctrl and the wheel keep the point under the pointer.
  const under = () => page.evaluate(({ x, y }) => {
    const matrix = document.querySelector<SVGPathElement>('[data-graph-lines]')!.getScreenCTM()!.inverse();
    const point = new DOMPoint(x, y).matrixTransform(matrix);
    return [point.x, point.y];
  }, free!);
  await page.mouse.move(free!.x, free!.y);
  const [x, y] = await under();
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -30);
  await page.keyboard.up('Control');
  await expect(percent(page)).not.toHaveText('100%');
  const [x2, y2] = await under();
  expect(Math.abs(x2 - x) + Math.abs(y2 - y)).toBeLessThan(4);

  await page.getByRole('button', { name: '适应窗口' }).click();
  await expect.poll(() => viewport(page).evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
  for (const id of ['t000', 't100', 't199']) await expect(node(page, id)).toBeInViewport({ ratio: 1 });
  // The fit follows the window.
  await page.setViewportSize({ width: 760, height: 500 });
  await expect.poll(() => viewport(page).evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight)).toBe(true);
  await page.getByRole('button', { name: '放大' }).focus();
  await page.getByRole('button', { name: /恢复原始大小/ }).click();
  await expect(percent(page)).toHaveText('100%');
  await page.keyboard.press('-');
  await expect(percent(page)).toHaveText('80%');
});

test('moving to a task glides, and jumps when motion is reduced', async ({ page }) => {
  for (const reducedMotion of ['reduce', 'no-preference'] as const) {
    await page.emulateMedia({ reducedMotion });
    await page.setViewportSize({ width: 800, height: 500 });
    await open(page, large(60));
    await percent(page).click();
    await expect(percent(page)).toHaveText('100%');
    const used = await page.evaluate(() => {
      const behaviors: unknown[] = [];
      const original = Element.prototype.scrollTo;
      Element.prototype.scrollTo = function scrollTo(this: Element, ...args: unknown[]) { behaviors.push((args[0] as ScrollToOptions).behavior); (original as (...rest: unknown[]) => void).apply(this, args); } as typeof original;
      (window as unknown as Hooks).__select('t059');
      return new Promise((resolve) => { setTimeout(() => { Element.prototype.scrollTo = original; resolve([...new Set(behaviors)]); }, 50); });
    });
    expect(used).toContain(reducedMotion === 'reduce' ? 'instant' : 'smooth');
    if (reducedMotion === 'reduce') expect(used).toEqual(['instant']);
    await expect(node(page, 't059')).toBeInViewport({ ratio: 0.99 });
  }
});

test('200 tasks open within 300 ms', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await open(page, TWELVE);
  const graph = large(200);
  const times = await page.evaluate(async (value) => {
    const { __graph } = window as unknown as Hooks;
    const painted = () => new Promise<void>((resolve) => { requestAnimationFrame(() => { setTimeout(resolve); }); });
    const list: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      __graph(null as unknown as TeamGraph);
      await painted();
      const start = performance.now();
      __graph(value);
      await painted();
      list.push(Math.round(performance.now() - start));
    }
    return list;
  }, graph);
  await expect(page.locator('[data-graph-node]')).toHaveCount(200);
  console.log(`open 200 tasks, ${graph.edges.length} edges, to the first paint: ${times.join(', ')} ms`);
  // The fastest of five, so that a busy machine does not fail the suite.
  expect(Math.min(...times)).toBeLessThan(300);
});

test('an empty team says what will appear here', async ({ page }) => {
  await page.route(/\/__team_graph/, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: harness }));
  await page.goto('/__team_graph');
  await page.waitForFunction(() => '__graph' in window);
  await show(page, graphOf([], ''));
  await expect(page.getByText('还没有任务。')).toBeVisible();
});

test('floating zoom toolbar never overlaps nodes in fit mode or at bottom-right 100% scroll', async ({ page }) => {
  const overlapCount = () => page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-graph-toolbar]')?.getBoundingClientRect();
    if (!bar) return -1;
    let hits = 0;
    for (const el of document.querySelectorAll<HTMLElement>('[data-graph-node]')) {
      const r = el.getBoundingClientRect();
      if (r.left < bar.right && bar.left < r.right && r.top < bar.bottom && bar.top < r.bottom) hits += 1;
    }
    return hits;
  });

  await page.setViewportSize({ width: 720, height: 640 });
  await open(page, large(200));
  await expect.poll(() => viewport(page).evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
  expect(await overlapCount()).toBe(0);

  // At 100% zoom scrolled to the bottom-right corner, the lowest node clears the floating toolbar.
  await percent(page).click();
  await expect(percent(page)).toHaveText('100%');
  await viewport(page).evaluate((el) => { el.scrollLeft = el.scrollWidth; el.scrollTop = el.scrollHeight; });
  const clearance = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-graph-toolbar]')!.getBoundingClientRect();
    const maxBottom = Math.max(...[...document.querySelectorAll<HTMLElement>('[data-graph-node]')].map((el) => el.getBoundingClientRect().bottom));
    return { barTop: bar.top, maxBottom };
  });
  expect(clearance.maxBottom).toBeLessThanOrEqual(clearance.barTop);
});

test('status filter bar never obscures nodes, dims non-matching tasks, supports downstream add and zoom reset', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  await open(page, TWELVE);

  const filterBar = page.locator('[data-graph-status-filter]');
  await expect(filterBar).toBeVisible();

  // Status filter bar does not overlap any graph node.
  const filterOverlaps = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-graph-status-filter]')?.getBoundingClientRect();
    if (!bar) return -1;
    let hits = 0;
    for (const el of document.querySelectorAll<HTMLElement>('[data-graph-node]')) {
      const r = el.getBoundingClientRect();
      if (r.left < bar.right && bar.left < r.right && r.top < bar.bottom && bar.top < r.bottom) hits += 1;
    }
    return hits;
  });
  expect(filterOverlaps).toBe(0);

  // Filter by in_progress dims all non-matching nodes while keeping node b undimmed.
  await filterBar.locator('[data-graph-filter="in_progress"]').click();
  await expect(filterBar.locator('[data-graph-filter="in_progress"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(node(page, 'b')).not.toHaveAttribute('data-dimmed', 'true');
  await expect(node(page, 'a')).toHaveAttribute('data-dimmed', 'true');
  await expect(node(page, 'c')).toHaveAttribute('data-dimmed', 'true');

  // Reset filter to all restores every node.
  await filterBar.locator('[data-graph-filter="all"]').click();
  await expect(page.locator('[data-graph-node][data-dimmed="true"]')).toHaveCount(0);

  // Clicking a node opens detail and exposes downstream add action.
  await node(page, 'b').click();
  await expect(page.getByRole('complementary', { name: 'detail' })).toContainText('b');
  await page.locator('[data-graph-add-downstream="b"]').click();
  expect(await page.evaluate(() => (window as unknown as { __downstream: string[] }).__downstream)).toEqual(['b']);

  // Keyboard zoom reset (`0`) returns cleanly to fit mode after zooming in.
  await node(page, 'b').focus();
  await page.keyboard.press('+');
  await page.keyboard.press('0');
  await expect.poll(() => viewport(page).evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
});
