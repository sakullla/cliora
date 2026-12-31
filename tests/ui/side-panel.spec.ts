import path from 'node:path';
import type { Page } from '@playwright/test';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { expect, test } from './sharedPage';

// The shared panel mounted by itself with the real tokens and base styles: no page uses it yet.
let harness: string;
test.beforeAll(async () => {
  const entry = 'virtual:side-panel-test';
  const at = (file: string) => JSON.stringify(path.resolve(file));
  const source = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import ${at('src/i18n/index.ts')};
    import ${at('src/style.css')};
    import { SidePanel } from ${at('src/components/SidePanel.tsx')};
    const h = React.createElement;
    const query = new URL(location.href).searchParams;
    window.__asked = 0;
    function Harness() {
      const [open, setOpen] = React.useState(false);
      const [opener, setOpener] = React.useState('ready');
      const [busy, setBusy] = React.useState(false);
      const [step, setStep] = React.useState(1);
      const [guard, setGuard] = React.useState(false);
      const spare = React.useRef(null);
      const close = () => { window.__asked++; if (!guard) setOpen(false); };
      return h('div', null,
        opener !== 'gone' && h('button', { disabled: opener === 'disabled', onClick: () => setOpen(true) }, 'open'),
        h('button', { ref: spare }, 'spare'),
        h(SidePanel, { open, title: '导入 Skill', hint: '从远程仓库', closeDisabled: busy, onClose: close,
          fallbackFocus: query.has('spare') ? spare : undefined,
          onBack: step > 1 ? () => setStep(1) : undefined,
          footer: h('button', { onClick: () => setOpen(false) }, 'finish') },
          h('p', null, 'step ' + step),
          h('button', { onClick: () => setStep(2) }, 'next'),
          h('button', { onClick: () => setOpener('gone') }, 'remove opener'),
          h('button', { onClick: () => setOpener('disabled') }, 'disable opener'),
          h('button', { onClick: () => setBusy(value => !value) }, 'toggle busy'),
          h('button', { onClick: () => setGuard(value => !value) }, 'toggle guard'),
          h('div', { style: { height: 1600 } }, 'long')));
    }
    createRoot(document.getElementById('root')).render(h(Harness));
  `;
  const result = await build({ configFile: false, logLevel: 'silent', plugins: [react(), { name: 'side-panel-test', resolveId: id => id === entry ? `\0${entry}` : undefined, load: id => id === `\0${entry}` ? source : undefined }], build: { write: false, minify: false, cssCodeSplit: false, rollupOptions: { input: entry } } });
  const { output } = (Array.isArray(result) ? result[0] : result) as { output: { type: string; code?: string; fileName: string; source?: string | Uint8Array }[] };
  const code = output.filter(item => item.type === 'chunk').map(item => item.code).join('\n');
  const css = output.filter(item => item.fileName.endsWith('.css')).map(item => String(item.source)).join('\n');
  harness = `<html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script type="module">${code.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
});

async function open(page: Page, query = '') {
  await page.route(/\/__side_panel/, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: harness }));
  await page.goto(`/__side_panel${query}`);
  await page.getByRole('button', { name: 'open', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '导入 Skill' });
  await expect(panel).toBeVisible();
  return panel;
}

test('the panel stands at the right edge, keeps its footer in view and takes the whole narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  const panel = await open(page);
  await expect(panel).toHaveAccessibleDescription('从远程仓库');
  const box = () => panel.evaluate(element => { const { left, right, top, bottom } = element.getBoundingClientRect(); return [left, right, top, bottom].map(Math.round); });
  // Reduced motion ends the entrance at once, but not before the first frame.
  await expect.poll(box).toEqual([880, 1360, 0, 800]);
  await expect(panel.getByRole('button', { name: 'finish' })).toBeInViewport({ ratio: 1 });
  for (const [width, left] of [[761, 281], [760, 0], [720, 0]]) {
    await page.setViewportSize({ width, height: 600 });
    await expect.poll(box).toEqual([left, width, 0, 600]);
    await expect(panel.getByRole('button', { name: '关闭' })).toBeInViewport({ ratio: 1 });
    expect(await panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  }
});

test('Escape and the buttons close it, back returns a step, and the opener gets the focus', async ({ page }) => {
  const panel = await open(page);
  await expect(panel).toBeFocused();
  await expect(panel.getByRole('button', { name: '返回' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'next' }).click();
  await panel.getByRole('button', { name: '返回' }).click();
  await expect(panel.getByText('step 1')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'open', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await panel.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('button', { name: 'open', exact: true })).toBeFocused();
});

test('a running write and an unconfirmed draft keep it open', async ({ page }) => {
  const panel = await open(page);
  await panel.getByRole('button', { name: 'toggle busy' }).click();
  await expect(panel.getByRole('button', { name: '关闭' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(0);
  await panel.getByRole('button', { name: 'toggle busy' }).click();
  // The caller may refuse: it is asked, and the panel stays.
  await panel.getByRole('button', { name: 'toggle guard' }).click();
  for (const asked of [1, 2]) {
    await page.keyboard.press('Escape');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(asked);
    await expect(panel).toBeVisible();
  }
  await panel.getByRole('button', { name: 'toggle guard' }).click();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

for (const how of ['remove', 'disable']) {
  test(`the focus goes to the fallback when the opener was ${how}d meanwhile`, async ({ page }) => {
    const panel = await open(page, '?spare');
    await panel.getByRole('button', { name: `${how} opener` }).click();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'spare' })).toBeFocused();
  });
}

test('the fallback is only for a lost opener', async ({ page }) => {
  const panel = await open(page, '?spare');
  await panel.getByRole('button', { name: 'finish' }).click();
  await expect(page.getByRole('button', { name: 'open', exact: true })).toBeFocused();
});
