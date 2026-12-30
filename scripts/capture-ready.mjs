import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { preview } from 'vite';

export const ACCEPTANCE_NOTE = 'Playwright 与合成 IPC 截图仅用于浏览器界面检查，不是 WebView2、真实桌面主题/焦点/键盘或原生 CLI/文件写入验收；未执行的平台行为均为未验证。';
export const ACCEPTANCE = {
  kind: 'playwright-synthetic-ipc',
  nativePlatform: 'unverified',
  webview2: 'unverified',
  desktopThemeFocusKeyboard: 'unverified',
  nativeCliAndFileWrites: 'unverified',
  note: ACCEPTANCE_NOTE,
};

/** Only prune PNGs owned by the previous gallery, after a successful replacement. */
export function previousCaptureCleanup(directory, manifestName) {
  const root = path.resolve(directory);
  let previous = [];
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestName), 'utf8'));
    previous = (manifest.captures ?? manifest.shots ?? []).map((shot) => typeof shot === 'string' ? shot : shot.file ?? `${shot.name}.png`);
  } catch { /* A first run has no owned screenshots to remove. */ }
  return (files) => {
    if (!files.length) return;
    const keep = new Set(files);
    for (const file of previous) {
      if (typeof file !== 'string' || !file.endsWith('.png') || path.basename(file) !== file || keep.has(file)) continue;
      const target = path.resolve(root, file);
      if (path.dirname(target) !== root) continue;
      try { if (fs.lstatSync(target).isFile()) fs.unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
}

/** Real screens a requested width stands for: at these widths the viewport takes the screen's own height. */
export const SCREEN_HEIGHTS = { 1920: 1080, 2560: 1440 };

/**
 * Viewport of a capture: 1920 and 2560 are whole 1080p / 2K screens, other widths keep the area's own
 * height. A scene about a short window passes `fixedHeight`, which holds at every width.
 */
export function captureViewport(width, height, fixedHeight) {
  return { width, height: fixedHeight ?? SCREEN_HEIGHTS[width] ?? height };
}

/** Wait for paint/font work after a scenario has reached its observable UI state. */
export async function settleCapture(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

/** Applies a pane layout through the title bar's More menu, where the layout panel opens from. */
export async function chooseGridLayout(page, topology) {
  await page.locator('[data-tool="more"]').click();
  await page.locator('[data-workbench-menu="root"] [data-stage-menu-grid]').click();
  await page.locator(`[data-grid-topology-option="${topology}"]`).click();
}

/** Give each scene one theme per requested width, with both themes represented in the gallery. */
export function sceneTheme(themes, widths, width, index) {
  return themes[(widths.indexOf(width) + index) % themes.length];
}

/**
 * Evaluable in-page check, self-contained because Playwright serializes it into the page:
 * 1. visible elements crossing the viewport edges (ignoring deliberately clipped scroll containers);
 * 2. content cut inside its own container: an element whose overflow is hidden/clipped (or a
 *    scroller whose scrollbar is hidden) and whose content is wider than its box, with no
 *    ellipsis, line clamp or fade telling the reader there is more;
 * 3. visible text partly covered by another element painted over it (a hover overlay hiding the
 *    end of a label): sampled along each text line with elementFromPoint, reported only when some
 *    samples reach the text and others land on the cover. Text covered whole (under a dialog or a
 *    menu) is not a cut, and nor is anything under an open menu, listbox, dialog or tooltip.
 * `allow` lists the regions that scroll sideways by design (terminals, code, diffs, editors) and
 * the CLI logo tiles, which crop scaled artwork on purpose. They and everything inside them are
 * never reported, nor is a container whose only overflowing content lies in such a region.
 */
export function findOverflow({ allow = [
  '.xterm', '[data-terminal]', 'pre', 'code', '.cm-editor', '.cm-scroller', '[data-code-block]',
  '[data-acp-diff-drawer]', '[data-acp-diff]', '[data-diff-hunk-group]', '[data-acp-terminal]', 'table',
  '.tool-logo', '[data-capture-clip-allow]',
], viewport = true, clipping = true, occlusion = true } = {}) {
  const hits = !viewport ? [] : [...document.querySelectorAll('main,section,article,input,textarea,select,button')].filter((el) => {
    if (!el.getClientRects().length) return false;
    let { left, right } = el.getBoundingClientRect();
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(parent).overflowX)) {
        const rect = parent.getBoundingClientRect();
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
    }
    return right > left && (right > innerWidth + 1 || left < -1);
  }).map((el) => ({ kind: 'viewport', tag: el.tagName, text: (el.textContent ?? '').trim().slice(0, 60) }));
  if (viewport && document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) {
    hits.push({ kind: 'viewport', tag: 'HTML', text: 'scrollWidth>clientWidth' });
  }
  const allowed = allow.join(',');
  const describe = (el) => {
    const marks = [...el.attributes].filter((attr) => attr.name.startsWith('data-') || attr.name === 'aria-label').map((attr) => attr.value ? `[${attr.name}="${attr.value.slice(0, 40)}"]` : `[${attr.name}]`).slice(0, 3).join('');
    const className = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).map((name) => `.${name}`).join('') : '';
    return `${el.tagName.toLowerCase()}${className}${marks}`;
  };
  if (occlusion) {
    // Open layers cover what lies under them on purpose; so does a drawer laid out as an overlay
    // (the narrow-window Inspector) over the conversation it slides across, and the composer's
    // completion menu, whose tab strip sits outside its listbox.
    const layers = 'dialog[open],[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],[role="tooltip"],[popover],[data-layout="overlay"],[data-acp-menu]';
    const shown = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const range = document.createRange();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const reported = new Set();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node.parentElement;
      if (!owner || reported.has(owner) || !node.textContent.trim()) continue;
      if (owner.closest('script,style,noscript,template') || allowed && owner.closest(allowed)) continue;
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()].filter((box) => box.right > 0 && box.left < innerWidth && box.bottom > 0 && box.top < innerHeight);
      if (!boxes.length || !shown(owner)) continue;
      for (const box of boxes) {
        // Only the part of the line its own scroll and clip boxes let through can be seen at all.
        let { left, right, top, bottom } = box;
        left = Math.max(left, 0); right = Math.min(right, innerWidth); top = Math.max(top, 0); bottom = Math.min(bottom, innerHeight);
        for (let parent = owner; parent && parent !== document.documentElement; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
          const rect = parent.getBoundingClientRect();
          if (style.overflowX !== 'visible') { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
          if (style.overflowY !== 'visible') { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
        }
        if (right - left < 12 || bottom - top < 6) continue;
        const y = (top + bottom) / 2;
        const covers = [left + 3, (left + right) / 2, right - 3].map((x) => {
          const hit = document.elementFromPoint(x, y);
          return hit && hit !== owner && !owner.contains(hit) && !hit.contains(owner) && shown(hit) ? hit : null;
        });
        const covered = covers.filter(Boolean);
        if (!covered.length || covered.length === covers.length || covered.some((hit) => hit.closest(layers))) continue;
        reported.add(owner);
        hits.push({ kind: 'occluded', tag: owner.tagName, selector: describe(owner), text: node.textContent.trim().slice(0, 60), by: describe(covered[0]) });
        break;
      }
    }
  }
  if (!clipping) return hits;
  for (const el of document.body.querySelectorAll('*')) {
    if (el.clientWidth < 8 || el.scrollWidth <= el.clientWidth + 1) continue;
    if (allowed && el.closest(allowed)) continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || style.display === 'contents') continue;
    // Visually hidden text for screen readers is clipped on purpose.
    if (style.position === 'absolute' && (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)')) continue;
    const scroller = style.overflowX === 'auto' || style.overflowX === 'scroll';
    const clipper = style.overflowX === 'hidden' || style.overflowX === 'clip';
    if (!scroller && !clipper) continue;
    // A scroller keeps its scrollbar (classic or overlay) to tell the reader the row scrolls; only one
    // that hides it with `scrollbar-width: none` reads as cut.
    if (scroller && style.scrollbarWidth !== 'none') continue;
    // Ellipsis, a line clamp or a fading edge are the signs of deliberate truncation.
    if (style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none' && style.webkitLineClamp !== '') continue;
    if (style.maskImage && style.maskImage !== 'none' || style.webkitMaskImage && style.webkitMaskImage !== 'none') continue;
    const rect = el.getBoundingClientRect();
    // A fade can also be a shown gradient overlay (::before/::after) on the box or its wrapper, but only a
    // narrow one lying on the edge where the content is hidden; a decorative full-size layer is no sign.
    const hiddenRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    const hiddenLeft = el.scrollLeft > 1;
    const edgeFades = (host) => {
      const box = host.getBoundingClientRect();
      const sides = new Set();
      for (const pseudo of ['::before', '::after']) {
        const layer = getComputedStyle(host, pseudo);
        if (layer.content === 'none' || layer.position !== 'absolute' || !/gradient/.test(layer.backgroundImage) || !(Number(layer.opacity) > 0)) continue;
        const width = parseFloat(layer.width);
        const left = box.left + host.clientLeft + parseFloat(layer.left);
        if (!(width > 0) || !Number.isFinite(left) || width > Math.max(64, rect.width * 0.25)) continue;
        if (left <= rect.right + 2 && left + width >= rect.right - 2) sides.add('right');
        if (left <= rect.left + 2 && left + width >= rect.left - 2) sides.add('left');
      }
      return sides;
    };
    const faded = new Set([...edgeFades(el), ...(el.parentElement ? edgeFades(el.parentElement) : [])]);
    if ((hiddenRight || hiddenLeft) && (!hiddenRight || faded.has('right')) && (!hiddenLeft || faded.has('left'))) continue;
    if (!rect.width || !rect.height || rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
    // What sticks out: when all of it belongs to an allowed region (a terminal's helper inside its host), it is not a cut.
    const sources = [...el.querySelectorAll('*')].filter((child) => {
      const box = child.getBoundingClientRect();
      return box.width > 0 && (box.right > rect.right + 1 || box.left < rect.left - 1);
    });
    if (allowed && sources.length && sources.every((child) => child.closest(allowed))) continue;
    hits.push({ kind: 'clip', tag: el.tagName, selector: describe(el), text: (el.textContent ?? '').trim().slice(0, 60), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
  }
  return hits;
}

/** Capture languages: the app's two UI languages, `zh` first because it is the default gallery. */
export const CAPTURE_LANGUAGES = ['zh', 'en'];

/** Normalize a locale value (`zh`, `zh-CN`, `en`, `en-US`) to an app language. */
export function captureLanguage(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text.startsWith('en')) return 'en';
  if (!text || text.startsWith('zh')) return 'zh';
  throw new Error(`Unknown capture locale "${value}"; use zh, en or all`);
}

/** The browser locale that makes the app pick `language` on its own. */
export const browserLocale = (language) => captureLanguage(language) === 'en' ? 'en-US' : 'zh-CN';

/**
 * `--locale zh|en|all` (or CLIORA_CAPTURE_LOCALE). Default `zh`, so a plain run keeps its
 * Chinese gallery and file names; `all` captures zh first and then en.
 */
export function resolveCaptureLocales(argv = [], env = process.env) {
  const raw = readOption(argv, '--locale', env.CLIORA_CAPTURE_LOCALE ?? 'zh');
  const parts = String(raw).split(',').map((item) => item.trim()).filter(Boolean);
  if (!parts.length || parts.includes('all')) return [...CAPTURE_LANGUAGES];
  return CAPTURE_LANGUAGES.filter((language) => parts.some((part) => captureLanguage(part) === language));
}

/** File and directory suffix of a language: none for zh (the existing gallery), `-en` for English. */
export const localeSuffix = (language) => captureLanguage(language) === 'zh' ? '' : `-${captureLanguage(language)}`;

let catalogPromise = null;
const loadCatalog = () => {
  catalogPromise ??= import(new URL('../src/i18n/catalog.ts', import.meta.url).href).then((module) => module.translationResources);
  return catalogPromise;
};

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const interpolate = (template, vars) => String(template).replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name) => name in vars ? String(vars[name]) : match);

function flatten(value, prefix, into) {
  if (typeof value === 'string') into.set(prefix, value);
  else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, into);
  return into;
}

/**
 * Build the label translator a capture scene uses to find controls in either language. It reads
 * the app's own catalog (src/i18n/catalog.ts), so a scene names a control by its Chinese text and
 * the English pass looks for whatever the catalog says that text is in English:
 * - `t('首页')` → '首页' in zh, 'Home' in en. Text that is not a catalog value (fixture data such
 *   as project or file names) is returned unchanged, because the page shows it unchanged.
 * - `t('预览选中的 {{count}} 项', { count: 2 })` interpolates the catalog template; English plural
 *   keys (`_one` / `_other`) are picked by `count`.
 * - When one Chinese text has several English translations, a RegExp that matches any of them
 *   whole is returned (Playwright ignores `exact` for a RegExp).
 * - `t('…', { en: '…' })` names the English text directly, for copy the catalog does not hold
 *   (adapter-owned editors).
 * - `t.pattern('{{name}}，切换 CLI')` turns a template into a RegExp with each `{{var}}` as a wildcard;
 *   `t.prefix` / `t.suffix` anchor only one end.
 */
export async function captureText(locale = 'zh') {
  const language = captureLanguage(locale);
  const { zh, en } = await loadCatalog();
  const zhFlat = flatten(zh.translation, '', new Map());
  const enFlat = flatten(en.translation, '', new Map());
  const keysOf = new Map();
  for (const [key, value] of zhFlat) {
    if (!keysOf.has(value)) keysOf.set(value, []);
    keysOf.get(value).push(key);
  }
  const englishOf = (zhText, vars = {}) => {
    const found = new Set();
    for (const key of keysOf.get(zhText) ?? []) {
      const plural = typeof vars.count === 'number' ? enFlat.get(`${key}_${vars.count === 1 ? 'one' : 'other'}`) : undefined;
      const value = plural ?? enFlat.get(key) ?? enFlat.get(`${key}_other`);
      if (value !== undefined) found.add(value);
    }
    return [...found];
  };
  const t = (zhText, vars = {}) => {
    const { en: explicit, ...values } = vars;
    if (language === 'zh') return interpolate(zhText, values);
    if (explicit !== undefined) return interpolate(explicit, values);
    const english = englishOf(zhText, values).map((value) => interpolate(value, values));
    if (!english.length) return interpolate(zhText, values);
    if (english.length === 1) return english[0];
    return new RegExp(`^(?:${english.map(escapeRegExp).join('|')})$`);
  };
  const templates = (zhTemplate, explicit) => language === 'zh' ? [zhTemplate] : explicit !== undefined ? [explicit] : (englishOf(zhTemplate).length ? englishOf(zhTemplate) : [zhTemplate]);
  const source = (template) => template.split(/\{\{\s*\w+\s*\}\}/).map(escapeRegExp).join('.*?');
  const build = (zhTemplate, { en: explicit, flags = '' } = {}, start = '^', end = '$') => new RegExp(`${start}(?:${templates(zhTemplate, explicit).map(source).join('|')})${end}`, flags);
  t.language = language;
  t.pattern = (zhTemplate, options) => build(zhTemplate, options);
  t.prefix = (zhTemplate, options) => build(zhTemplate, options, '^', '');
  t.suffix = (zhTemplate, options) => build(zhTemplate, options, '', '$');
  t.contains = (zhTemplate, options) => build(zhTemplate, options, '', '');
  return t;
}

/** Each page's place in the navigation is also its shortcut: ⌘1 … ⌘5 on macOS, Ctrl elsewhere. */
export const PAGE_ORDER = ['工作台', '首页', '工具', '资料库', '记录'];

/**
 * Open a page by its Chinese label, in whichever language the page shows. It uses the page's button
 * in the main navigation; a layout that keeps the pages in a menu (a folded workbench) has no such
 * button in view, and there the page's own shortcut opens it.
 */
export async function openPage(page, t, label, { exact = true } = {}) {
  const button = page.getByRole('navigation', { name: t('页面') }).getByRole('button', { name: t(label), exact });
  const digit = PAGE_ORDER.indexOf(label) + 1;
  // The workbench is only laid out without page buttons once it is open, so the wait is over by then.
  const folded = page.locator('.shell[data-page="sessions"]');
  if (digit && await folded.count() && !await button.first().isVisible()) {
    const mac = await page.evaluate(() => /Mac/.test(navigator.userAgent));
    await page.keyboard.press(`${mac ? 'Meta' : 'Control'}+${digit}`);
    return;
  }
  await button.click();
}

/** Where a language's gallery goes: zh keeps `out` (the existing gallery), other languages a sibling folder inside it. */
export const localeOut = (out, language) => captureLanguage(language) === 'zh' ? out : path.join(out, captureLanguage(language));

/** Switch the active CLI inside the 工具 workspace header. */
export async function openCli(page, name, t = null) {
  t ??= await captureText('zh');
  const region = page.getByRole('region', { name: t('工具') });
  if (!await region.isVisible()) await openPage(page, t, '工具');
  const title = region.locator('[data-workspace-chrome] h2');
  await title.waitFor();
  const anyCli = t.pattern('{{name}}，切换 CLI');
  const thisCli = t('{{name}}，切换 CLI', { name });
  const matches = (label) => typeof thisCli === 'string' ? label === thisCli : thisCli.test(label);
  // A wide page lists the CLIs beside the open one; a narrow one has a dropdown; a single CLI has neither.
  const list = region.getByRole('navigation', { name: t('工具列表') });
  const picker = title.getByRole('button', { name: anyCli });
  if (await list.count()) {
    const item = list.getByRole('button').filter({ has: page.getByText(name, { exact: true }) });
    if (!await item.count()) throw new Error(`The tools list has no "${name}".`);
    await item.click();
  }
  else if (await picker.count() && !matches(await picker.getAttribute('aria-label'))) {
    await picker.click();
    await page.getByRole('listbox', { name: anyCli }).getByRole('option').filter({ has: page.getByText(name, { exact: true }) }).click();
  }
  const headings = [escapeRegExp(name), typeof thisCli === 'string' ? escapeRegExp(thisCli) : thisCli.source.replace(/^\^|\$$/g, '')];
  await region.getByRole('heading', { level: 2, name: new RegExp(`^(?:${headings.join('|')})$`) }).waitFor().catch(async (error) => {
    throw new Error(`The tools page shows "${(await title.textContent())?.trim()}" instead of "${name}".`, { cause: error });
  });
}

export const captureDensities = ['compact', 'standard', 'relaxed'];
/** `--density` fixes the interface density of every page; without it each page follows its own pixel ratio. */
export function resolveCaptureDensity(argv) {
  const density = readOption(argv, '--density', '');
  if (density && !captureDensities.includes(density)) throw new Error(`Invalid --density; use ${captureDensities.join(', ')}`);
  return density;
}
export function fixDensity(browser, density) {
  if (!density) return browser;
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (options) => {
    const page = await newPage(options);
    await page.addInitScript((value) => localStorage.setItem('cliora:interface-density', value), density);
    return page;
  };
  return browser;
}

export function resolveJobs(fallback = 3) {
  const raw = process.env.CLIORA_CAPTURE_JOBS;
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw.trim())) throw new Error(`CLIORA_CAPTURE_JOBS must be a positive integer, got "${raw}".`);
  return Number(raw.trim());
}

export function readOption(argv, flag, fallback) {
  const index = argv.indexOf(flag);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return value;
}

export function parseCaptureArgs(argv, defaults = {}) {
  const themeOption = readOption(argv, '--theme', defaults.theme ?? 'all');
  if (!['all', 'light', 'dark'].includes(themeOption)) throw new Error('Invalid --theme; use all, light or dark');
  const themes = themeOption === 'all' ? ['light', 'dark'] : [themeOption];
  const full = argv.includes('--full');
  const compat640 = process.env.CLIORA_CAPTURE_640 === '1' || argv.includes('--compat-640');
  const defaultSizes = full ? (compat640 ? [1360, 900, 720, 640] : [1360, 900, 720]) : (defaults.widths ?? [1360]);
  const sizeOption = readOption(argv, '--size', defaults.size ?? (full ? 'all' : String(defaultSizes.join(','))));
  const widths = sizeOption === 'all'
    ? (compat640 ? [1360, 900, 720, 640] : [1360, 900, 720])
    : [...new Set(sizeOption.split(',').map(Number))];
  if (!widths.length || widths.some((width) => !Number.isFinite(width) || width <= 0)) {
    throw new Error('Invalid --size; use all or comma-separated widths (e.g. 1360 or 1360,720)');
  }
  const only = readOption(argv, '--only', '');
  const list = argv.includes('--list');
  const skipBuild = argv.includes('--skip-build');
  return { themeOption, themes, sizeOption, widths, full, only, list, skipBuild, jobs: resolveJobs(defaults.jobs ?? 3) };
}

export function compilePatterns(only) {
  const parts = String(only ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!parts.length) return [];
  return parts.map((pattern) => new RegExp('^' + pattern.split('').map((ch) => ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[\\^$+.[\]{}()|]/g, '\\$&')).join('') + '$'));
}

/**
 * A scene marked `wideOnly: { minWidth, reason }` exists only from that window width up (the
 * product hides or replaces the control below it); narrower requests are listed with the reason
 * instead of being captured or counted as failures.
 */
export function planSkips(scenes, { widths, only = '' }) {
  const patterns = compilePatterns(only);
  const skipped = [];
  for (const width of widths) {
    for (const scene of scenes) {
      const targetWidth = scene.fixedWidth ?? width;
      if (!scene.wideOnly || targetWidth >= scene.wideOnly.minWidth) continue;
      if (patterns.length && !patterns.some((re) => re.test(scene.name))) continue;
      if (skipped.some((item) => item.name === scene.name && item.width === targetWidth)) continue;
      skipped.push({ name: scene.name, title: scene.title ?? scene.name, width: targetWidth, minWidth: scene.wideOnly.minWidth, reason: scene.wideOnly.reason });
    }
  }
  return skipped;
}

/** Plan exact (scene, theme, width) tasks without double-execution waste under --theme all. */
export function planTasks(scenes, { themes, widths, full = false, only = '' }) {
  const patterns = compilePatterns(only);
  const tasks = [];
  for (const width of widths) {
    for (const [index, scene] of scenes.entries()) {
      const targetWidth = scene.fixedWidth ?? width;
      if (scene.wideOnly && targetWidth < scene.wideOnly.minWidth) continue;
      const candidateThemes = full || patterns.length
        ? themes
        : [scene.fixedTheme && themes.includes(scene.fixedTheme) ? scene.fixedTheme : sceneTheme(themes, widths, width, index)];
      for (const theme of candidateThemes) {
        const shotName = `${scene.name}-${theme}-${targetWidth}`;
        if (patterns.length) {
          const matched = patterns.some((re) => re.test(scene.name) || re.test(shotName));
          if (!matched) continue;
        }
        tasks.push({ scene, theme, width: targetWidth, shotName });
      }
    }
  }
  // Deduplicate in case a scene pins fixedWidth and multiple widths were requested.
  const seen = new Set();
  return tasks.filter((task) => {
    if (seen.has(task.shotName)) return false;
    seen.add(task.shotName);
    return true;
  });
}

/** Bounded concurrent worker pool. */
export async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const next = items[cursor++];
      await worker(next);
    }
  }));
}

export async function waitReachable(url, attempts = 50) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch { /* waiting for preview */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** Reuse CLIORA_PREVIEW_URL if provided, otherwise start one ephemeral Vite preview server. */
export async function startPreview(root, buildDir = path.resolve(root, process.env.CLIORA_PRODUCT_BUILD_OUT ?? 'dist')) {
  const external = process.env.CLIORA_PREVIEW_URL;
  if (external) {
    if (!await waitReachable(external)) throw new Error(`预览服务未就绪：${external}。请先构建并启动 Vite preview，再运行捕获。`);
    return { url: external, close: async () => {} };
  }
  if (!fs.existsSync(path.join(buildDir, 'index.html'))) {
    throw new Error(`未找到构建产物：${path.join(buildDir, 'index.html')}。请先运行 npm run build。`);
  }
  const port = await new Promise((resolve, reject) => {
    const reservation = net.createServer();
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', () => {
      const address = reservation.address();
      reservation.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
  const server = await preview({ root, logLevel: 'warn', build: { outDir: buildDir }, preview: { host: '127.0.0.1', port, strictPort: true, open: false } });
  const url = `http://127.0.0.1:${port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.httpServer.closeAllConnections?.();
    await new Promise((resolve) => server.httpServer.close(() => resolve()));
  };
  return { url, close };
}

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/** Write unified manifest JSON, index.html gallery, and README.md, then prune obsolete PNGs on success. */
export function writeGallery(out, { title, manifestName, description = '', invocation = '', shots, failures, skipped = [], prune = null, locale = null, extra = {} }) {
  fs.mkdirSync(out, { recursive: true });
  if (locale) {
    shots = shots.map((shot) => ({ ...shot, locale: shot.locale ?? locale }));
    failures = failures.map((failure) => ({ ...failure, locale: failure.locale ?? locale }));
  }
  const success = failures.length === 0 && shots.length > 0;
  // Keep the gallery in a stable order regardless of which pool worker finished first.
  shots = [...shots].sort((a, b) => String(a.file).localeCompare(String(b.file)));
  const manifest = {
    capturedAt: new Date().toISOString(),
    synthetic: true,
    acceptance: ACCEPTANCE,
    invocation,
    ...(locale ? { locale } : {}),
    success,
    imageCount: shots.length,
    shots,
    failures,
    skipped,
    ...extra,
  };
  fs.writeFileSync(path.join(out, manifestName), JSON.stringify(manifest, null, 2) + '\n');
  const cards = shots.map((shot) => {
    const label = shot.title ?? shot.name;
    const problem = (shot.pageErrors?.length || shot.overflow || shot.actionError) ? ' · problem' : '';
    return `<figure data-scenario="${escapeHtml(shot.name)}" data-theme="${escapeHtml(shot.theme)}" data-width="${shot.width}"${shot.locale ? ` data-locale="${escapeHtml(shot.locale)}"` : ''}><a href="${escapeHtml(shot.file)}" target="_blank" rel="noopener"><img loading="lazy" src="${escapeHtml(shot.file)}" alt="${escapeHtml(label)}"></a><figcaption>${escapeHtml(label)}<small>${escapeHtml(shot.theme)} · ${shot.width}px${shot.locale && shot.locale !== 'zh' ? ` · ${escapeHtml(shot.locale)}` : ''}${problem}</small>${shot.state ? `<small>${escapeHtml(shot.state)}</small>` : ''}</figcaption></figure>`;
  }).join('\n');
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><html lang="${locale === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;background:#111316;color:#eceef2;font:14px/1.5 system-ui}header{position:sticky;top:0;padding:18px 24px;background:#181b20;border-bottom:1px solid #2b303a;z-index:2}h1{font-size:20px;margin:0 0 6px}p{margin:4px 0;color:#9da5b4}a{color:#7dd3fc}main{padding:20px 24px;display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:18px}figure{margin:0;padding:10px;background:#181b20;border:1px solid #2b303a;border-radius:10px}img{width:100%;height:280px;object-fit:contain;background:#090a0d;border-radius:6px}figcaption{padding:8px 2px 0}small{display:block;color:#9da5b4;font-size:12px}</style></head><body><header><h1>${escapeHtml(title)}</h1><p>${success ? '捕获通过' : '捕获存在失败'} · ${shots.length} 张 · ${failures.length} 项失败 · <a href="${escapeHtml(manifestName)}">manifest</a></p><p>${escapeHtml(ACCEPTANCE_NOTE)}</p>${skipped.length ? `<p>仅宽屏场景（未在下列宽度截图）：${skipped.map((item) => `${escapeHtml(item.title)} @ ${item.width}px — ${escapeHtml(item.reason)}`).join('；')}</p>` : ''}</header><main>${cards}</main></body></html>`);
  const rows = shots.map((shot) => `| ${shot.title ?? shot.name} | ${shot.theme} | ${shot.width} | [${shot.file}](${shot.file}) |`).join('\n');
  const skippedRows = skipped.length ? `\n## 仅宽屏场景\n\n| 场景 | 未截图宽度 | 最小宽度 | 理由 |\n| --- | --- | --- | --- |\n${skipped.map((item) => `| ${item.title} | ${item.width} | ${item.minWidth} | ${item.reason} |`).join('\n')}\n` : '';
  fs.writeFileSync(path.join(out, 'README.md'), `# ${title}\n\n[浏览图片画廊](index.html) · [机器可读清单](${manifestName})\n\n${description ? `${description}\n\n` : ''}${ACCEPTANCE_NOTE}\n\n本次共生成 ${shots.length} 张截图，${failures.length} 项失败。\n\n| 场景 | 主题 | 宽度 | 图片 |\n| --- | --- | --- | --- |\n${rows}\n${skippedRows}`);
  if (success && prune) prune(shots.map((shot) => shot.file));
  return manifest;
}

export function isMainModule(metaUrl) {
  return Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === metaUrl;
}
