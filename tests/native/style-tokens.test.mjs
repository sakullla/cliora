import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// Literal rules for colors, corner radii and spacing (02 ADR-1), applied to every stylesheet under src/.
const root = new URL('../../', import.meta.url);

const namedColors = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen').split(' '));

function cssFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) files.push(...cssFiles(path));
    else if (entry.name.endsWith('.css')) files.push(path.href.slice(root.href.length));
  }
  return files.sort();
}


// Split on a separator outside quotes and parentheses.
function splitTop(text, separator) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && separator.test(char)) {
      parts.push({ text: text.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), offset: start });
  return parts;
}

/** Declarations of every innermost block, with their line numbers. */
export function declarations(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
  const list = [];
  let line = 1;
  let newline = text.indexOf('\n');
  for (const block of text.matchAll(/\{([^{}]*)\}/g)) {
    const bodyStart = block.index + 1;
    for (const part of splitTop(block[1], /;/)) {
      const colon = part.text.indexOf(':');
      if (colon === -1) continue;
      const property = part.text.slice(0, colon).trim().toLowerCase();
      const value = part.text.slice(colon + 1).trim();
      if (!property || !value) continue;
      const leading = part.text.length - part.text.trimStart().length;
      const position = bodyStart + part.offset + leading;
      while (newline >= 0 && newline < position) {
        line += 1;
        newline = text.indexOf('\n', newline + 1);
      }
      list.push({ property, value, line });
    }
  }
  return list;
}

const stripImportant = (value) => value.replace(/!\s*important\s*$/i, '').trim();
const isVar = (part) => /^var\(\s*--[\w-]+\s*\)$/.test(part);

function colorIssue(file, property, value) {
  if (/^(-webkit-)?mask(-|$)/.test(property)) return null;
  if (property.startsWith('--')) {
    if (file === 'src/styles/tokens.css' || file === mobileTokens || file === 'src/components/CodeEditor.css') return null;
    if (file.endsWith('/SessionWorkbench.module.css') && /^--(term|wb)-/.test(property)) return null;
  }
  const bare = value
    .replace(/url\((?:[^()'"]|'[^']*'|"[^"]*")*\)/gi, 'url()')
    .replace(/'[^']*'|"[^"]*"/g, "''");
  if (/#[0-9a-f]{3,8}\b/i.test(bare)) return 'hex color';
  if (/(^|[^\w-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i.test(bare)) return 'color function';
  for (const word of bare.matchAll(/(^|[^\w-])([a-z]+)(?![\w-])/gi)) {
    if (namedColors.has(word[2].toLowerCase())) return `named color ${word[2]}`;
  }
  return null;
}

function radiusIssue(property, value) {
  if (!/^border(-[a-z]+)*-radius$/.test(property)) return null;
  const parts = splitTop(stripImportant(value), /[\s/]/).map((part) => part.text).filter(Boolean);
  const ok = parts.every((part) => part === '0' || part === '50%' || part === 'inherit' || /^var\(\s*--[\w-]*radius[\w-]*\s*\)$/.test(part));
  return ok ? null : 'radius literal';
}

function calcAllowed(part) {
  const inner = part.slice(5, -1)
    .replace(/var\(\s*--[\w-]+\s*\)/g, ' ')
    .replace(/(^|[^\w.])-?\d+(\.\d+)?%/g, '$1 ')
    .replace(/(^|[\s(*/+])-1(?=[\s)]|$)/g, '$1 ')
    .replace(/[\s()*/+-]/g, '');
  return inner === '';
}

function spacingIssue(property, value) {
  if (!/^(padding|margin)(-[a-z]+)*$/.test(property) && !/^(gap|row-gap|column-gap)$/.test(property)) return null;
  const parts = splitTop(stripImportant(value), /\s/).map((part) => part.text).filter(Boolean);
  const ok = parts.every((part) => ['0', 'auto', '1px', 'inherit', 'initial', 'unset'].includes(part)
    || /^\d+(\.\d+)?%$/.test(part)
    || isVar(part)
    || (/^calc\(.*\)$/.test(part) && calcAllowed(part)));
  return ok ? null : 'spacing literal';
}

export function violations(file, css) {
  const found = [];
  for (const { property, value, line } of declarations(css)) {
    const issue = colorIssue(file, property, value) ?? radiusIssue(property, value) ?? spacingIssue(property, value);
    if (issue) found.push(`${file}:${line} ${property}: ${value} (${issue})`);
  }
  return found;
}

const files = cssFiles(new URL('src/', root));

/* The mobile app follows the same rules, without exceptions. */
const mobileTokens = 'mobile-app/src/styles/tokens.css';
const mobileFiles = cssFiles(new URL('mobile-app/src/', root));

test('the rules reject literals and accept tokens', () => {
  const bad = [
    '.a { color: #fff; }',
    '.a { background: rgb(0 0 0 / 20%); }',
    '.a { border-color: white; }',
    '.a { box-shadow: 0 1px 2px rgb(0 0 0 / 22%); }',
    '.a { border-radius: 6px; }',
    '.a { border-top-left-radius: 99px; }',
    '.a { padding: 0 13px; }',
    '.a { margin-top: -4px; }',
    '.a { gap: 8px; }',
    '.a { column-gap: 1em; }',
    '.a { margin: calc(var(--space-2) + 3px); }',
  ];
  for (const css of bad) assert.equal(violations('src/x.css', css).length, 1, css);
  const good = [
    '.a { color: var(--text); background: transparent; border-color: currentColor; fill: inherit; }',
    '.a { background: color-mix(in srgb, var(--accent) 12%, transparent); }',
    '.a { -webkit-mask: url("data:image/svg+xml,%3Csvg stroke=\'black\' fill=\'%23fff\'/%3E") center / contain no-repeat; }',
    '.a { border-radius: var(--radius-sm); border-radius: 0 0 var(--radius) var(--radius); border-radius: 50%; border-radius: inherit; }',
    '.a { padding: 0 var(--space-3); margin: 0 auto; gap: var(--space-1) var(--space-2); padding: 1px; margin: 100%; }',
    '.a { margin: calc(var(--space-2) * -1); padding-top: calc(var(--titlebar-h) + var(--space-4)); margin-left: calc(50% - var(--space-2)); }',
    '.a { top: 13px; inset: 0 4px; width: 12px; }',
  ];
  for (const css of good) assert.deepEqual(violations('src/x.css', css), [], css);
  assert.deepEqual(violations('src/styles/tokens.css', ':root { --bg: #f7f8f6; --shadow-xs: 0 1px 1px rgb(16 24 20 / 4%); }'), []);
  assert.equal(violations('src/x.css', ':root { --bg: #f7f8f6; }').length, 1);
  assert.deepEqual(violations('src/features/sessions/SessionWorkbench.module.css', '.t { --term-bg: #000; --wb-line: rgb(1 2 3); }'), []);
  assert.equal(violations('src/features/sessions/SessionWorkbench.module.css', '.t { --other: #000; }').length, 1);
});

test('every stylesheet uses tokens for colors, radii and spacing', () => {
  assert.ok(files.includes('src/styles/tokens.css'), 'src/styles/tokens.css is missing');
  const found = [];
  for (const file of files) found.push(...violations(file, readFileSync(new URL(file, root), 'utf8')));
  assert.deepEqual(found, []);
});

test('mobile stylesheets use tokens and the selection of the desktop, without blur', () => {
  assert.ok(mobileFiles.includes(mobileTokens), `${mobileTokens} is missing`);
  const found = [];
  for (const file of mobileFiles) {
    const css = readFileSync(new URL(file, root), 'utf8');
    found.push(...violations(file, css), ...oldSelection(css).map((item) => `${file}:${item}`));
    if (/backdrop-filter/.test(css)) found.push(`${file} backdrop-filter`);
  }
  assert.deepEqual(found, []);
});

test('the mobile app shares the corners and plain sizes of the desktop and has no emerald accent', () => {
  const themes = (file) => {
    const css = readFileSync(new URL(file, root), 'utf8');
    const dark = css.indexOf(':root[data-theme="dark"]');
    const read = (text) => new Map(declarations(text).map(({ property, value }) => [property, value]));
    return { light: read(css.slice(0, dark)), dark: read(css.slice(dark, css.indexOf('\n}', dark) + 2)) };
  };
  const desktop = themes('src/styles/tokens.css');
  const mobile = themes(mobileTokens);
  // The desktop is neutral graphite, the phone keeps its own colors: only sizes, corners and other
  // plain values are shared. Type, spacing, layers and motion are the phone's own.
  const own = /^--(?:fs|fw|font|space|z|acp-fs|acp-lh)-|^--(?:ease|spring|fast|medium|slow)$/;
  const colored = (tokens, value, depth = 0) => /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|color-mix|url|linear-gradient)\(|\btransparent\b/i.test(value)
    || (depth < 8 && [...value.matchAll(/var\((--[\w-]+)\)/g)].some(([, name]) => tokens.has(name) && colored(tokens, tokens.get(name), depth + 1)));
  let compared = 0;
  for (const theme of ['light', 'dark']) {
    const all = new Map([...mobile.light, ...mobile[theme]]);
    for (const [name, value] of mobile[theme]) {
      if (!name.startsWith('--') || own.test(name) || !desktop[theme].has(name) || colored(all, value)) continue;
      assert.equal(value, desktop[theme].get(name), `${theme} ${name}`);
      compared += 1;
    }
    assert.equal(mobile[theme].get('--acp-running') ?? 'var(--live)', 'var(--live)');
    assert.notEqual(mobile[theme].get('--live'), mobile[theme].get('--accent'));
  }
  assert.ok(compared >= 12, `only ${compared} tokens compared`);
  assert.equal(mobile.light.get('--fs-body'), '15px');
  assert.equal(mobile.light.get('--touch-min'), '44px');

  const emerald = /#(?:177d58|126647|2ea074|eaf5f0|d2ece0|3fb984|53c795|8adbb6|13261f|173327)\b|rgba?\(\s*(?:23[\s,]+125[\s,]+88|63[\s,]+185[\s,]+132)\b/i;
  const sources = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    return entry.isDirectory() ? sources(path) : /\.(?:css|tsx?|js|webmanifest)$/.test(entry.name) ? [path] : [];
  });
  const shell = ['mobile-app/index.html', 'mobile-app/src-tauri/tauri.conf.json'].map((file) => new URL(file, root));
  for (const path of [...sources(new URL('mobile-app/src/', root)), ...sources(new URL('mobile-app/public/', root)), ...shell]) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), emerald, path.href.slice(root.href.length));
  }
});

test('the browser bar, the manifest and the native window start in the background color', () => {
  const read = (file) => readFileSync(new URL(file, root), 'utf8');
  const css = read(mobileTokens);
  const [light, dark] = [...css.matchAll(/--bg: (#\w+);/g)].map((match) => match[1]);
  const models = read('mobile-app/src/models/companionModels.ts');
  assert.equal(models.match(/LIGHT_THEME_COLOR = '(#\w+)'/)[1], light);
  assert.equal(models.match(/DARK_THEME_COLOR = '(#\w+)'/)[1], dark);
  assert.equal(read('mobile-app/index.html').match(/name="theme-color" content="(#\w+)"/)[1], light);
  const manifest = JSON.parse(read('mobile-app/public/manifest.webmanifest'));
  assert.deepEqual([manifest.theme_color, manifest.background_color], [light, light]);
  assert.equal(JSON.parse(read('mobile-app/src-tauri/tauri.conf.json')).app.windows[0].backgroundColor, light);
});

test('tokens.css omits removed legacy tokens and base.css avoids global control pollution', () => {
  const tokensCss = readFileSync(new URL('src/styles/tokens.css', root), 'utf8');
  const baseCss = readFileSync(new URL('src/styles/base.css', root), 'utf8');
  const deadTokens = [
    '--aurora-1',
    '--aurora-2',
    '--aurora-3',
    '--canvas-glow',
    '--glow-accent',
    '--wash-a',
    '--wash-b',
    '--on-brand',
    '--shadow-well:',
  ];
  for (const token of deadTokens) {
    assert.equal(tokensCss.includes(token), false, `dead legacy token ${token} should stay removed from tokens.css`);
  }
  assert.match(tokensCss, /--dialog-radius\s*:/, 'unified --dialog-radius token must be declared');
  assert.match(tokensCss, /--segmented-h\s*:/, 'unified --segmented-h token must be declared');
  for (const density of ['compact', 'relaxed']) assert.ok(tokensCss.includes(`:root[data-density="${density}"] {`), `${density} density block`);

  // base.css must not force 32px bordered buttons, search-icon backgrounds, or leaked feature selectors.
  assert.doesNotMatch(baseCss, /:where\(button[^)]*\)\s*\{[^}]*(min-height|border:\s*1px|background:\s*var\(--surface\))/);
  assert.doesNotMatch(baseCss, /input\[type=["']search["']\][^{]*\{[^}]*--search-icon/);
  assert.doesNotMatch(baseCss, /\.setting-row\b/);
  assert.doesNotMatch(baseCss, /\.rowContext\b/);
  assert.match(baseCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*animation-duration:\s*\.01ms\s*!important[\s\S]*transition-duration:\s*0s\s*!important/);
});

test('no stylesheet uses a :has() without a subject of its own', () => {
  const offenders = [];
  for (const file of files) {
    const text = readFileSync(new URL(file, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const pattern = /([^{}]+)\{/g;
    let match;
    while ((match = pattern.exec(text))) {
      const selector = match[1].trim();
      if (!selector || selector.startsWith('@')) continue;
      if (/(^|[\s>+~,*])\:has\(/.test(selector)) {
        offenders.push(`${file}: ${selector.replace(/\s+/g, ' ')}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

/*
 * One selected state (02 ADR-2): the neutral --selected fill plus weight. The old style stacked an inset
 * bar, an accent outline and an accent tint. A rule is checked when the selected element itself, or a
 * bar drawn on it, is the rule's subject; marks inside it (a radio dot, a check) may stay green.
 */
const selectedState = /\[(?:data-selected|data-active|data-current|aria-current|aria-selected|aria-checked|aria-pressed)(?:=["']?(?:true|page|step)["']?)?\]|\.(?:selected|active)(?![\w-])/;

export function oldSelection(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
  const found = [];
  for (const rule of text.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    // A :not() names the states a rule is not for.
    const subjects = splitTop(rule[1].replace(/:not\((?:[^()]|\([^()]*\))*\)/g, ''), /,/)
      .map((part) => splitTop(part.text.trim(), /[\s>+~]/).at(-1).text)
      .filter((subject) => selectedState.test(subject));
    if (!subjects.length) continue;
    const pseudo = subjects.some((subject) => /::(before|after)/.test(subject));
    const values = Object.fromEntries(splitTop(rule[2], /;/).flatMap(({ text: part }) => {
      const colon = part.indexOf(':');
      return colon < 0 ? [] : [[part.slice(0, colon).trim(), part.slice(colon + 1).trim()]];
    }));
    const line = text.slice(0, rule.index + rule[1].length - rule[1].trimStart().length).split('\n').length;
    const report = (why) => found.push(`${line} ${rule[1].trim().replace(/\s+/g, ' ')}: ${why}`);
    const background = `${values.background ?? ''} ${values['background-color'] ?? ''}`;
    const outline = `${values.border ?? ''} ${values['border-color'] ?? ''} ${values['border-left'] ?? ''} ${values['border-left-color'] ?? ''}`;
    if (/inset\s+-?[1-9]\d*px\s+0(?:px)?\s+0/.test(values['box-shadow'] ?? '')) report('inset bar');
    else if (pseudo && /^[1-4]px$/.test(values.width ?? '') && background.trim() && values['border-radius'] !== '50%') report('drawn bar');
    else if (!pseudo && (/var\(--accent/.test(outline) || /0 0 0 [\d.]+px [^,]*var\(--accent/.test(values['box-shadow'] ?? ''))) report('accent outline');
    else if (!pseudo && /var\(--accent-soft/.test(background)) report('accent tint');
  }
  return found;
}

test('the selection check finds bars, outlines and tints, and leaves marks and other states alone', () => {
  for (const css of [
    '.row[data-selected] { background: var(--surface); box-shadow: inset 3px 0 0 var(--accent); }',
    ".row[aria-current='true']::before { content: ''; width: 2px; background: var(--accent); }",
    '.option[aria-checked="true"] { border-color: var(--accent); }',
    '.option[aria-checked="true"] { box-shadow: inset 0 0 0 1px var(--accent-line); }',
    '.row.selected, .row.selected:hover { background: var(--accent-soft); }',
    '@media (min-width: 1px) { .tab.active { border: 1px solid var(--accent-line); } }',
  ]) assert.equal(oldSelection(css).length, 1, css);
  for (const css of [
    '.row[data-selected] { background: var(--selected); font-weight: var(--fw-semibold); }',
    '.option[aria-checked="true"] .mark { border-color: var(--accent); background: var(--accent); }',
    '.tab[aria-selected="true"]::after { height: 2px; background: var(--text); }',
    '.row:hover:not([data-selected]) { background: var(--accent-soft); }',
    '.line[data-kind="insert"] { box-shadow: inset 3px 0 0 var(--accent); }',
    '.row[aria-selected="false"] { background: var(--accent-soft); }',
    '.row.activeLine { background: var(--accent-soft); }',
  ]) assert.deepEqual(oldSelection(css), [], css);
});

test('a selected state is one neutral fill: no stylesheet uses the old style', () => {
  const offenders = new Map(files.map((file) => [file, oldSelection(readFileSync(new URL(file, root), 'utf8'))]).filter(([, found]) => found.length));
  assert.deepEqual([...offenders].flatMap(([file, found]) => found.map((item) => `${file}:${item}`)), []);
});

/*
 * Blue names the focus, never --accent, which is the graphite of the primary button: a ring or a border
 * in it would look like a frame. mobile-app/ keeps its own accent and is not checked.
 */
export function accentFocus(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
  const found = [];
  for (const rule of text.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    if (!/:focus(?:-visible|-within)?(?![\w-])/.test(rule[1].replace(/:not\((?:[^()]|\([^()]*\))*\)/g, ''))) continue;
    for (const { property, value } of declarations(`{${rule[2]}}`)) {
      if (/^(?:outline|border|box-shadow)/.test(property) && /var\(\s*--accent/.test(value)) found.push(`${rule[1].trim().replace(/\s+/g, ' ')}: ${property}`);
    }
  }
  return found;
}

test('focus rings and focused borders use --focus, not --accent', () => {
  for (const css of [
    '.a:focus-visible { outline: 2px solid var(--accent); }',
    '.a:focus-within { border-color: var(--accent); }',
    '.a:hover, .b:focus { box-shadow: 0 0 0 3px var(--accent-ring); }',
    '@media (min-width: 1px) { .a:focus-visible { outline: 2px solid var(--accent-line); } }',
  ]) assert.equal(accentFocus(css).length, 1, css);
  for (const css of [
    '.a:focus-visible { outline: 2px solid var(--focus); }',
    '.a:not(:focus-visible) { border-color: var(--accent); }',
    '.a[data-variant="primary"] { border-color: var(--accent); }',
    '.a:focus-within { color: var(--accent); }',
  ]) assert.deepEqual(accentFocus(css), [], css);
  assert.deepEqual(files.flatMap((file) => accentFocus(readFileSync(new URL(file, root), 'utf8')).map((item) => `${file} ${item}`)), []);
  const tokens = readFileSync(new URL('src/styles/tokens.css', root), 'utf8');
  assert.match(tokens, /--focus-ring: 2px solid var\(--focus\);/);
  assert.equal([...tokens.matchAll(/--focus: #/g)].length, 2, 'both themes define --focus');
  assert.equal([...tokens.matchAll(/--link: #/g)].length, 2, 'both themes define --link');
});

test('borderless desktop primitives enforce quiet hairlines, nested card flattening, SidePanel sizes, stepper-free FlowPanel, compact request preview, and valid timestamps', async () => {
  const read = (file) => readFileSync(new URL(file, root), 'utf8');
  const tokens = read('src/styles/tokens.css');
  const lineAlphas = [...tokens.matchAll(/--line:\s*rgb\([^/]+\/\s*([\d.]+)%\)/g)].map((m) => Number(m[1]));
  assert.equal(lineAlphas.length, 2, 'both themes declare translucent --line');
  for (const alpha of lineAlphas) assert.ok(alpha <= 8, `--line alpha ${alpha}% should stay quiet (<= 8%)`);
  const subtleAlphas = [...tokens.matchAll(/--line-subtle:\s*rgb\([^/]+\/\s*([\d.]+)%\)/g)].map((m) => Number(m[1]));
  assert.equal(subtleAlphas.length, 2, 'both themes declare translucent --line-subtle');
  for (const alpha of subtleAlphas) assert.ok(alpha <= 5, `--line-subtle alpha ${alpha}% should stay quiet (<= 5%)`);

  const cardCss = read('src/components/ui/Card.module.css');
  assert.match(cardCss, /:global\(\[data-card\]\)\s+\.card\s*\{[^}]*border-color:\s*transparent/);

  const sidePanelTsx = read('src/components/SidePanel.tsx');
  const sidePanelCss = read('src/components/SidePanel.module.css');
  assert.match(sidePanelTsx, /export type SidePanelSize = 'narrow' \| 'medium' \| 'wide'/);
  assert.match(sidePanelTsx, /data-size=\{resolvedSize\}/);
  assert.match(sidePanelTsx, /data-wide=\{resolvedSize === 'wide' \|\| undefined\}/);
  for (const [size, px] of [['narrow', '440px'], ['medium', '540px'], ['wide', '720px']]) {
    assert.match(sidePanelCss, new RegExp(`\\.panel\\[data-size="${size}"\\][^{]*\\{[^}]*min\\(${px}`), `SidePanel ${size} width ${px}`);
  }

  const flowPanelTsx = read('src/components/FlowPanel.tsx');
  assert.equal(flowPanelTsx.includes('common.flow.stepsLabel'), false, 'FlowPanel omits removed 4-step bar');
  assert.equal(flowPanelTsx.includes('common.flow.step.'), false, 'FlowPanel omits step labels');
  assert.match(flowPanelTsx, /PageVisibility/);
  assert.match(flowPanelTsx, /closeDisabled=\{busy\}/);
  assert.match(flowPanelTsx, /data-flow-leave=""/);
  assert.match(flowPanelTsx, /data-flow-step=\{step\}/);

  const reqTsx = read('src/features/sessions/acp/AcpRequestContent.tsx');
  const reqCss = read('src/features/sessions/acp/AcpRequestContent.module.css');
  assert.match(reqTsx, /compact\?: boolean/);
  assert.match(reqTsx, /data-compact=\{compact \|\| undefined\}/);
  for (const marker of ['data-request-field=', 'data-request-masked=', 'data-request-incomplete=', 'data-request-unread=', 'data-request-marked=', 'data-request-clipped=']) {
    assert.ok(reqTsx.includes(marker), `AcpRequestContent preserves ${marker}`);
  }
  assert.match(reqCss, /\.content\[data-compact\]/);

  const { isValidTimestamp, relativeTime, MIN_VALID_TIMESTAMP_MS } = await import('../../src/features/home/relativeTime.ts');
  assert.equal(MIN_VALID_TIMESTAMP_MS, 946_684_800_000);
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, -1, 0, 5, 946_684_799_999]) {
    assert.equal(isValidTimestamp(bad), false, `rejects ${String(bad)}`);
    assert.equal(relativeTime(bad, 'zh-CN', 'short'), '', `empty relativeTime for ${String(bad)}`);
  }
  assert.equal(isValidTimestamp(946_684_800_000), true);
  assert.equal(isValidTimestamp(Date.now()), true);
  assert.ok(relativeTime(Date.now() - 120_000, 'zh-CN', 'short').length > 0);
  assert.ok(relativeTime(Date.now() - 120_000, 'en-US', 'short').length > 0);
});
