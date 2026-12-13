import { expect, test } from '@playwright/test';
import { findOverflow } from '../../scripts/capture-ready.mjs';

// Self-test of the gallery's in-container clipping check (scripts/capture-ready.mjs). It runs on a
// blank page with hand-built elements, so it needs no app state; a fresh page keeps setContent away
// from the shared app page.

const LONG = '这一行文字明显比它的容器更宽，会被截掉后半段 without any visible sign';

type Hit = { kind: string; selector?: string; text?: string };

async function clips(page: import('@playwright/test').Page, html: string, options: Record<string, unknown> = {}) {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.setContent(`<!doctype html><html><body style="margin:0;font:14px/1.4 sans-serif">${html}</body></html>`);
  const hits = await page.evaluate(findOverflow, { viewport: false, ...options }) as Hit[];
  return hits.filter((hit) => hit.kind === 'clip');
}

test('reports text cut by an overflow-hidden or overflow-clip box with no sign of truncation', async ({ page }) => {
  const hidden = await clips(page, `<div data-case="hidden" style="width:120px;overflow:hidden;white-space:nowrap">${LONG}</div>`);
  expect(hidden).toHaveLength(1);
  expect(hidden[0].selector).toContain('[data-case="hidden"]');
  expect(hidden[0].text).toContain('这一行文字');

  const clipped = await clips(page, `<div data-case="clip" style="width:120px;overflow-x:clip"><span style="display:inline-block;white-space:nowrap">${LONG}</span></div>`);
  expect(clipped.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="clip"]')]);

  // A sideways scroller whose scrollbar is hidden reads as cut, too.
  const hiddenBar = await clips(page, `<div data-case="bar" style="width:120px;overflow-x:auto;scrollbar-width:none;white-space:nowrap">${LONG}</div>`);
  expect(hiddenBar.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="bar"]')]);

  // A gradient edge overlay that is not shown (opacity 0) is no sign of truncation.
  const hiddenFade = await clips(page, `<style>.fade{position:relative;width:120px}.fade::after{content:'';position:absolute;inset:0 0 0 auto;width:28px;opacity:0;background:linear-gradient(to left,#fff,transparent)}</style><div class="fade"><div data-case="unfaded" style="width:120px;overflow-x:auto;scrollbar-width:none;white-space:nowrap">${LONG}</div></div>`);
  expect(hiddenFade.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="unfaded"]')]);

  // A decorative full-size gradient layer on the wrapper is no fade at the cut edge.
  const wash = await clips(page, `<style>.wash{position:relative;width:120px}.wash::before{content:'';position:absolute;inset:0;background:radial-gradient(circle,#eef,transparent)}</style><div class="wash"><div data-case="washed" style="width:120px;overflow:hidden;white-space:nowrap">${LONG}</div></div>`);
  expect(wash.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="washed"]')]);

  // A narrow fade on the other edge does not cover the edge where the text is cut.
  const wrongEdge = await clips(page, `<style>.lfade{position:relative;width:120px}.lfade::after{content:'';position:absolute;top:0;left:0;bottom:0;width:28px;background:linear-gradient(to right,#fff,transparent)}</style><div class="lfade"><div data-case="left-faded" style="width:120px;overflow:hidden;white-space:nowrap">${LONG}</div></div>`);
  expect(wrongEdge.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="left-faded"]')]);
});

test('does not report deliberate truncation, visible scrollers, hidden or screen-reader-only text', async ({ page }) => {
  expect(await clips(page, `
    <div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${LONG}</div>
    <div style="width:120px;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2">${LONG} ${LONG}</div>
    <div style="width:120px;overflow:hidden;white-space:nowrap;mask-image:linear-gradient(90deg,#000 80%,transparent)">${LONG}</div>
    <div style="width:120px;height:60px;overflow-x:scroll;white-space:nowrap">${LONG}</div>
    <style>.fade{position:relative;width:120px}.fade::after{content:'';position:absolute;top:0;right:0;bottom:0;width:28px;background:linear-gradient(to left,#fff,transparent)}</style>
    <div class="fade"><div style="width:120px;overflow-x:auto;scrollbar-width:none;white-space:nowrap">${LONG}</div></div>
    <div style="display:none"><div style="width:120px;overflow:hidden;white-space:nowrap">${LONG}</div></div>
    <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap">${LONG}</span>
    <div style="width:300px;white-space:normal">${LONG}</div>
  `)).toEqual([]);
});

test('the allowlist keeps terminals, code blocks and diffs out, but not a cut next to them', async ({ page }) => {
  const allowed = `
    <div class="xterm" style="width:120px;overflow:hidden;white-space:nowrap">${LONG}</div>
    <pre style="width:120px;overflow:hidden">${LONG}</pre>
    <div data-acp-diff-drawer><div style="width:120px;overflow:hidden;white-space:nowrap">${LONG}</div></div>
    <div data-case="host" style="width:120px;overflow:hidden"><div class="xterm" style="width:400px">${LONG}</div></div>
  `;
  expect(await clips(page, allowed)).toEqual([]);

  // The same host also cutting its own text is reported: the allowed child does not hide it.
  const mixed = await clips(page, `<div data-case="mixed" style="width:120px;overflow:hidden;white-space:nowrap"><div class="xterm" style="width:400px">term</div><span>${LONG}</span></div>`);
  expect(mixed.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="mixed"]')]);

  // Without the allowlist the same terminal and code block are reported, proving the list is what spares them.
  const bare = await clips(page, allowed, { allow: [] });
  expect(bare.length).toBeGreaterThanOrEqual(3);
});

async function occlusions(page: import('@playwright/test').Page, html: string) {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.setContent(`<!doctype html><html><body style="margin:0;font:14px/1.4 sans-serif">${html}</body></html>`);
  const hits = await page.evaluate(findOverflow, { viewport: false, clipping: false }) as (Hit & { by?: string })[];
  return hits.filter((hit) => hit.kind === 'occluded');
}

test('reports a label partly covered by an overlay painted over it', async ({ page }) => {
  // The rail-row case: a status word whose tail sits under the floating row actions.
  const hits = await occlusions(page, `
    <div style="position:relative;width:240px;height:40px">
      <span data-case="status" style="position:absolute;right:8px;top:10px;white-space:nowrap">正在输出内容</span>
      <div data-case="cover" style="position:absolute;right:0;top:0;bottom:0;width:60px;background:#eee"></div>
    </div>`);
  expect(hits.map((hit) => hit.selector)).toEqual([expect.stringContaining('[data-case="status"]')]);
  expect(hits[0].by).toContain('[data-case="cover"]');
});

test('does not report text covered whole, text under an open layer, or a cover that is not shown', async ({ page }) => {
  expect(await occlusions(page, `
    <div style="position:relative;width:240px;height:40px">
      <span style="position:absolute;right:8px;top:10px;white-space:nowrap">正在输出</span>
      <div style="position:absolute;inset:0;background:#eee"></div>
    </div>
    <div style="position:relative;width:240px;height:40px">
      <span style="position:absolute;right:8px;top:10px;white-space:nowrap">正在输出内容</span>
      <div role="menu" style="position:absolute;right:0;top:0;bottom:0;width:60px;background:#eee"></div>
    </div>
    <div style="position:relative;width:240px;height:40px">
      <span style="position:absolute;right:8px;top:10px;white-space:nowrap">正在输出内容</span>
      <aside data-layout="overlay" style="position:absolute;right:0;top:0;bottom:0;width:60px;background:#eee"><div style="height:20px"></div></aside>
    </div>
    <div style="position:relative;width:240px;height:40px">
      <span style="position:absolute;right:8px;top:10px;white-space:nowrap">正在输出内容</span>
      <div style="position:absolute;right:0;top:0;bottom:0;width:60px;background:#eee;opacity:0"></div>
    </div>
    <div style="position:relative;width:240px;height:40px">
      <span style="position:absolute;right:8px;top:10px;white-space:nowrap;opacity:0">正在输出内容</span>
      <div style="position:absolute;right:0;top:0;bottom:0;width:60px;background:#eee"></div>
    </div>
    <div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">这一行文字明显比它的容器更宽，会被截掉后半段</div>
  `)).toEqual([]);
});
