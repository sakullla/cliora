/*
 * Pictures of every screen of the mobile app, from synthetic data, with three checks per picture: horizontal
 * overflow, filled primary buttons (at most one) and touch targets below 44px.
 *
 *   npm run build:mobile && node scripts/capture-mobile.mjs
 *   node scripts/capture-mobile.mjs --dist <build> --out <folder> --size all --theme all --locale all
 *   node scripts/capture-mobile.mjs --compare <folder of an earlier run>
 *
 * It is Chromium with a simulated desktop: not evidence for iOS, Android or a real keyboard.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { createHarness } from '../tests/ui/mobile/harness.ts';
import { serveMobileDist } from '../tests/ui/mobile/server.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const NOW = 1765600300_000;
const PHONES = ['360x640', '390x844', '430x932'];
const WIDE = ['900x800', '1280x800'];

const { values: args } = parseArgs({
  options: {
    dist: { type: 'string', default: process.env.CLIORA_MOBILE_DIST_DIR || path.join(root, 'mobile-app/dist') },
    out: { type: 'string', default: process.env.CLIORA_CAPTURE_OUT || path.join(root, 'docs/verification/mobile-ui') },
    size: { type: 'string', default: '390x844' },
    theme: { type: 'string', default: 'light' },
    locale: { type: 'string', default: 'zh' },
    only: { type: 'string' },
    compare: { type: 'string' },
    strict: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
  },
});

const CLI = { toolId: 'claude_code' };
const quiet = { ...CLI, pendingMode: 'none' };
const busyHome = { ...CLI, extraSessions: 19, extraWaiting: 1 };
const launcher = { ...quiet, includeRemoteAndWorktree: true, allowPersistentRules: true };
const openChat = (ui) => ui.tap('conversation-row-acp-main', 'pending-item-attn-1');
const openTerminal = (ui) => ui.tap('terminal-row-pty-hidden');
const openSettings = (ui) => ui.tap('home-settings-btn');

/*
 * One entry is one picture. `open` walks from home by test id; `tap` takes several ids, the first one present
 * wins, so that one script draws an older and a newer build. `scroll` adds a picture per further screenful.
 */
const scenes = [
  { name: 'home', options: { ...busyHome, includeSecretNotice: true } },
  { name: 'home-quiet', options: { ...quiet, extraSessions: 6 } },
  { name: 'home-empty', options: { ...quiet, emptyUntilRestored: true } },
  { name: 'home-offline', options: { ...quiet, initialOffline: true } },
  { name: 'home-readonly', options: { ...busyHome, permission: 'readonly' } },
  { name: 'home-unpaired', options: { paired: false } },
  { name: 'hosts-switch', options: busyHome, open: (ui) => ui.tap('host-switcher-pill') },
  { name: 'pairing', options: { paired: false }, open: (ui) => ui.tap('home-pair-desktop-btn') },
  {
    name: 'pairing-preview', options: { paired: false }, open: async (ui) => {
      await ui.tap('home-pair-desktop-btn');
      await ui.type('pair-uri-input', 'cliora-pair://v2/synthetic');
      await ui.see('pair-preview-card');
    },
  },
  { name: 'overview', options: quiet, scroll: true, open: (ui) => ui.tap('home-overview-btn') },
  { name: 'overview-usage', options: quiet, optional: true, open: (ui) => ui.path('home-overview-btn', 'overview-tab-usage') },
  { name: 'overview-history', options: quiet, optional: true, open: (ui) => ui.path('home-overview-btn', 'overview-tab-history') },
  { name: 'chat', options: quiet, open: openChat },
  { name: 'chat-draft', options: quiet, open: async (ui) => { await openChat(ui); await ui.type('chat-composer-input', 'Please also check\nthe error messages'); } },
  { name: 'chat-running', options: { ...quiet, sessionState: 'running', initialQueue: [{ id: 'q-1', text: 'Then update the notes' }, { id: 'q-2', text: 'Run the tests again' }] }, open: openChat },
  { name: 'chat-ended', options: { ...quiet, sessionState: 'closed' }, open: openChat },
  { name: 'chat-menu', options: quiet, scroll: true, open: async (ui) => { await openChat(ui); await ui.tap('chat-menu-btn'); } },
  { name: 'chat-search', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('chat-search-btn'); } },
  { name: 'chat-model', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('composer-config-chip'); } },
  {
    name: 'chat-process', options: quiet, open: async (ui) => {
      await openChat(ui);
      await ui.page.locator('[data-testid^="process-toggle-"]').first().click();
    },
  },
  {
    name: 'chat-step', options: quiet, open: async (ui) => {
      await openChat(ui);
      await ui.page.locator('[data-testid^="process-toggle-"]').first().click();
      await ui.tap('process-step-tool-read-1');
    },
  },
  { name: 'approval', options: { ...CLI, pendingMode: 'three_permissions', allowPersistentRules: true }, open: openChat },
  { name: 'approval-secret', options: { ...CLI, includeSecretNotice: true }, open: openChat },
  { name: 'approval-batch', options: { ...CLI, pendingMode: 'three_permissions' }, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('approve-all-batch-btn'); } },
  { name: 'approval-readonly', options: { ...CLI, permission: 'readonly' }, open: openChat },
  { name: 'approval-question', options: { ...CLI, pendingMode: 'question' }, open: openChat },
  { name: 'approval-access', options: { ...CLI, pendingMode: 'access' }, open: openChat },
  { name: 'approval-form', options: { ...CLI, pendingMode: 'elicitation' }, open: openChat },
  { name: 'new-chat', options: launcher, scroll: true, open: (ui) => ui.tap('home-new-chat-fab') },
  { name: 'new-chat-options', options: launcher, scroll: true, open: (ui) => ui.path('home-new-chat-fab', 'new-chat-more-options-btn') },
  { name: 'changes', options: quiet, scroll: true, open: async (ui) => { await openChat(ui); await ui.tap('chat-changes-btn'); } },
  { name: 'changes-diff', options: quiet, open: async (ui) => { await openChat(ui); await ui.path('chat-changes-btn', 'changes-file-src/authz.rs'); } },
  { name: 'changes-git', options: { ...quiet, allowPersistentRules: true }, scroll: true, open: async (ui) => { await openChat(ui); await ui.path('chat-changes-btn', 'changes-tab-git'); } },
  { name: 'terminal', options: quiet, open: openTerminal },
  { name: 'settings', options: { ...quiet, lanDiscovery: true }, scroll: true, open: openSettings },
];

const list = (value, all) => (value === 'all' ? all : value.split(',').map((item) => item.trim()).filter(Boolean));
const sizes = args.size === 'phones' || args.size === 'all'
  ? [...PHONES, ...(args.size === 'all' ? WIDE : [])]
  : args.size === 'wide' ? WIDE : list(args.size);
const themes = list(args.theme, ['light', 'dark']);
const locales = list(args.locale, ['zh', 'en']);
const only = args.only ? list(args.only) : null;
const chosen = scenes.filter((scene) => !only || only.some((name) => scene.name === name || scene.name.startsWith(`${name}-`)));

if (args.list) {
  console.log(scenes.map((scene) => scene.name).join('\n'));
  process.exit(0);
}
const wrong = [
  ...sizes.filter((size) => !/^\d+x\d+$/.test(size)),
  ...themes.filter((theme) => !['light', 'dark'].includes(theme)),
  ...locales.filter((locale) => !['zh', 'en'].includes(locale)),
];
if (wrong.length || !chosen.length) {
  console.error(wrong.length ? `Unknown value: ${wrong.join(', ')}` : 'No scene matches --only; see --list');
  process.exit(2);
}

/** Runs in the page. A target may be larger than its box, so its edges are probed before it counts as small. */
function measure() {
  const dialogs = [...document.querySelectorAll('[aria-modal="true"]')];
  const scope = dialogs.at(-1) ?? document.body;
  const probe = document.createElement('i');
  probe.style.color = 'var(--accent)';
  document.body.append(probe);
  const accent = getComputedStyle(probe).color;
  probe.remove();

  const name = (el) => el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 40);
  const hit = (el, x, y) => {
    const found = document.elementFromPoint(x, y);
    return Boolean(found && (el.contains(found) || found.closest('label')?.contains(el)));
  };
  const primary = [];
  const small = [];
  for (const el of scope.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="switch"]')) {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (!box.width || !box.height || !hit(el, x, y)) continue;
    const chosenOption = ['aria-pressed', 'aria-checked', 'aria-selected'].some((state) => el.getAttribute(state) === 'true');
    if (!chosenOption && getComputedStyle(el).backgroundColor === accent) primary.push(name(el));
    const inline = el.tagName === 'A' && getComputedStyle(el).display === 'inline';
    const wideEnough = box.width >= 43.5 || (hit(el, x - 21.5, y) && hit(el, x + 21.5, y));
    const highEnough = box.height >= 43.5 || (hit(el, x, y - 21.5) && hit(el, x, y + 21.5));
    if (!inline && !(wideEnough && highEnough)) small.push(`${name(el)} ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
  const width = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  return { overflow: Math.max(0, width - window.innerWidth), primary, small };
}

/** Scrolls the largest scrolling area by one screenful; false at its end. */
function scrollOn() {
  const scope = [...document.querySelectorAll('[aria-modal="true"]')].at(-1) ?? document.body;
  const area = [...scope.querySelectorAll('*')]
    .filter((el) => el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!area) return false;
  const before = area.scrollTop;
  area.scrollTop += area.clientHeight - 40;
  return area.scrollTop > before + 4;
}

const helper = (page) => {
  const ui = {
    page,
    see: (id) => page.getByTestId(id).first().waitFor(),
    async tap(...ids) {
      await page.locator(ids.map((id) => `[data-testid="${id}"]`).join(', ')).first().waitFor();
      for (const id of ids) {
        const target = page.getByTestId(id).first();
        if (await target.isVisible()) return target.click();
      }
      throw new Error(`Not visible: ${ids.join(', ')}`);
    },
    async path(...ids) { for (const id of ids) await ui.tap(id); },
    type: (id, text) => page.getByTestId(id).fill(text),
  };
  return ui;
};

fs.mkdirSync(args.out, { recursive: true });
const server = await serveMobileDist(path.resolve(args.dist));
const browser = await chromium.launch();
const shots = [];
const failures = [];
const skipped = [];

async function capture({ scene, size, theme, locale }) {
  const [width, height] = size.split('x').map(Number);
  const id = `${scene.name}-${size}-${theme}-${locale}`;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: width < 900 ? 2 : 1, hasTouch: true, reducedMotion: 'reduce',
    locale: locale === 'zh' ? 'zh-CN' : 'en-US', colorScheme: theme,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.clock.setFixedTime(NOW);
    await page.addInitScript(createHarness, scene.options);
    await page.goto(`${server.url}/?theme=${theme}&lang=${locale}`);
    await page.getByTestId('home-screen').waitFor();
    try {
      await scene.open?.(helper(page));
    } catch (error) {
      // A control that a build does not have: allowed for scenes that belong to one structure only.
      if (!scene.optional) throw error;
      skipped.push(id);
      return;
    }
    for (let part = 1; part <= 5; part += 1) {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForLoadState('networkidle');
      // Lets a sheet settle and lazy rows draw; nothing in the page announces that it is done.
      await page.waitForTimeout(150);
      const file = `${id}${part > 1 ? `-${part}` : ''}.png`;
      await page.screenshot({ path: path.join(args.out, file) });
      shots.push({ file, scene: scene.name, part, size, theme, locale, ...(await page.evaluate(measure)) });
      if (!scene.scroll || !(await page.evaluate(scrollOn))) break;
    }
    if (errors.length) failures.push({ id, error: errors.join('; ') });
  } catch (error) {
    failures.push({ id, error: String(error.message ?? error).split('\n')[0] });
  } finally {
    await context.close();
  }
}

try {
  const jobs = locales.flatMap((locale) => themes.flatMap((theme) => sizes.flatMap((size) => chosen.map((scene) => ({ scene, size, theme, locale })))));
  await Promise.all(Array.from({ length: Number(process.env.CLIORA_CAPTURE_JOBS ?? 4) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await capture(job);
  }));
} finally {
  await browser.close();
  await server.close();
}

const order = new Map(scenes.map((scene, index) => [scene.name, index]));
shots.sort((a, b) => order.get(a.scene) - order.get(b.scene) || a.file.localeCompare(b.file));
const overflow = shots.filter((shot) => shot.overflow > 0);
const crowded = shots.filter((shot) => shot.primary.length > 1);
const small = shots.filter((shot) => shot.small.length > 0);

// An earlier run, matched by file name. Pictures without a partner stand alone.
const relative = args.compare && path.relative(path.resolve(args.out), path.resolve(args.compare));
const earlier = args.compare ? new Set(fs.readdirSync(args.compare).filter((file) => file.endsWith('.png'))) : new Set();
const escape = (text) => String(text).replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const figure = (src, caption) => `<figure><img loading="lazy" src="${escape(src)}"><figcaption>${escape(caption)}</figcaption></figure>`;
const notes = (shot) => [
  shot.overflow > 0 && `overflow ${shot.overflow}px`,
  shot.primary.length > 1 && `${shot.primary.length} primary buttons: ${shot.primary.join(', ')}`,
  shot.small.length > 0 && `small targets: ${shot.small.join(', ')}`,
].filter(Boolean).join(' · ');
fs.writeFileSync(path.join(args.out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Cliora mobile</title>
<style>body{font:14px system-ui;margin:24px}section{display:inline-block;vertical-align:top;margin:0 24px 32px 0}figure{display:inline-block;margin:0 8px 0 0;vertical-align:top}img{width:300px;border:1px solid #ccc}figcaption{width:300px;color:#555}</style>
<p>Chromium with synthetic data. iOS, Android and real keyboards are not verified here.</p>
${shots.map((shot) => `<section><h3>${escape(shot.file.replace('.png', ''))}</h3>${earlier.has(shot.file) ? figure(path.posix.join(relative.replaceAll('\\', '/'), shot.file), 'before') : ''}${figure(shot.file, notes(shot) || 'ok')}</section>`).join('\n')}
`);
fs.writeFileSync(path.join(args.out, 'manifest.json'), `${JSON.stringify({
  acceptance: { kind: 'playwright-synthetic-ipc', nativePlatform: 'unverified' },
  dist: path.relative(root, path.resolve(args.dist)), sizes, themes, locales, shots, skipped, failures,
}, null, 2)}\n`);

console.log(`${shots.length} pictures in ${args.out}`);
console.log(`overflow ${overflow.length}, more than one primary button ${crowded.length}, small touch targets ${small.length}, skipped ${skipped.length}, failed ${failures.length}`);
for (const shot of overflow) console.log(`overflow  ${shot.file} ${shot.overflow}px`);
if (args.strict) for (const shot of [...new Set([...crowded, ...small])]) console.log(`${shot.file}  ${notes(shot)}`);
for (const failure of failures) console.error(`failed  ${failure.id}: ${failure.error}`);
process.exitCode = failures.length || overflow.length || (args.strict && (crowded.length || small.length)) ? 1 : 0;
