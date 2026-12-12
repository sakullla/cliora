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
});

test('does not report deliberate truncation, visible scrollers, hidden or screen-reader-only text', async ({ page }) => {
  expect(await clips(page, `
    <div style="width:120px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${LONG}</div>
    <div style="width:120px;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2">${LONG} ${LONG}</div>
    <div style="width:120px;overflow:hidden;white-space:nowrap;mask-image:linear-gradient(90deg,#000 80%,transparent)">${LONG}</div>
    <div style="width:120px;height:60px;overflow-x:scroll;white-space:nowrap">${LONG}</div>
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
