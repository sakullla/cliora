import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { styleSource } from './style-source.mjs';

const root = new URL('../../', import.meta.url);
const style = styleSource();
const badge = readFileSync(new URL('src/components/ui/Badge.module.css', root), 'utf8');
const button = readFileSync(new URL('src/components/ui/Button.module.css', root), 'utf8');
const editor = readFileSync(new URL('src/components/CodeEditor.css', root), 'utf8');
const tauriConfig = JSON.parse(readFileSync(new URL('src-tauri/tauri.conf.json', root), 'utf8'));

function block(css, header) {
  const start = css.indexOf(header);
  assert.notEqual(start, -1, header);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  assert.fail(`unclosed ${header}`);
}

function variables(css, header) {
  const body = block(css, header);
  const vars = {};
  for (const match of body.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) vars[match[1]] = match[2].trim();
  return vars;
}

function hexBytes(value) {
  const match = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  assert.ok(match, value);
  const digits = match[1].length === 3 ? match[1].replace(/./g, (char) => char + char) : match[1];
  return [0, 2, 4].map((index) => parseInt(digits.slice(index, index + 2), 16));
}

function stroke(value) {
  const match = value.match(/stroke='%23([0-9a-f]{6})'/i);
  assert.ok(match, value);
  return `#${match[1].toLowerCase()}`;
}

const light = variables(style, ':root {');
const dark = variables(style, ':root[data-theme="dark"] {');
const sharedCode = variables(editor, '.code-editor {');

function resolveColor(value, theme, depth = 0) {
  assert.ok(value, 'missing CSS color value');
  assert.ok(depth < 8, `cyclic CSS var reference: ${value}`);
  const varMatch = value.trim().match(/^var\(--([a-z0-9-]+)\)$/i);
  if (varMatch) return resolveColor(theme[varMatch[1]], theme, depth + 1);
  return value.trim();
}

function resolveCodeVars(codeVars, theme) {
  return Object.fromEntries(
    Object.entries(codeVars).map(([key, value]) => [key, resolveColor(value, theme)]),
  );
}

const lightCode = resolveCodeVars(sharedCode, light);
const darkCode = resolveCodeVars(sharedCode, dark);

function composite(foreground, background, alpha) {
  return foreground.map((channel, index) => {
    const mixed = channel * alpha + background[index] * (1 - alpha);
    return Math.min(255, Math.max(0, Math.round(mixed)));
  });
}

function wcag(text, bg) {
  const linear = (channel) => {
    const encoded = channel / 255;
    return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (rgb) => 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const lighter = Math.max(luminance(text), luminance(bg));
  const darker = Math.min(luminance(text), luminance(bg));
  return (lighter + 0.05) / (darker + 0.05);
}

function ratioAtLeast(value, minimum, label) {
  assert.ok(value >= minimum, `${label} contrast ${value.toFixed(2)} is below ${minimum}:1`);
}

const themes = [
  ['light', light, lightCode],
  ['dark', dark, darkCode],
];
const surfaces = ['bg', 'sidebar', 'surface', 'surface-2', 'surface-3', 'selection', 'selected', 'selected-hover'];
const reading = ['text', 'text-2', 'text-3'];

test("WCAG contrast holds for text, status, buttons, badges, charts, errors, toasts, diff marks, and editor cursor", () => {
  // body, secondary, and description text stay at WCAG 4.5:1 on every page surface
  (() => {
  for (const [name, theme] of themes) {
    for (const token of reading) {
      for (const surface of surfaces) {
        ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme[surface])), 4.5, `${name} --${token} on --${surface}`);
      }
    }
  }
  })();

  // status inks on a selected row and the selected fill itself stay visible
  (() => {
  for (const [name, theme] of themes) {
    for (const token of ['warning', 'danger']) ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme.selected)), 4.5, `${name} --${token} on --selected`);
    // The focus ring is drawn on selected rows too.
    for (const surface of [...surfaces, 'surface-raised', 'segment-raised']) ratioAtLeast(wcag(hexBytes(theme.focus), hexBytes(theme[surface])), 3, `${name} --focus on --${surface}`);
    for (const surface of [...surfaces, 'surface-raised', 'accent-soft', 'acp-canvas', 'acp-user-bg', 'acp-code-bg', 'acp-code-head']) ratioAtLeast(wcag(hexBytes(theme.link), hexBytes(theme[surface])), 4.5, `${name} --link on --${surface}`);
    for (const surface of ['surface', 'bg', 'sidebar']) assert.ok(wcag(hexBytes(theme.selected), hexBytes(theme[surface])) >= 1.07, `${name} --selected is lost on --${surface}`);
  }
  })();

  // emphasis and status text stay at WCAG 4.5:1 on their backgrounds
  (() => {
  for (const [name, theme] of themes) {
    ratioAtLeast(wcag(hexBytes(theme['on-accent']), hexBytes(theme.accent)), 4.5, `${name} --on-accent on --accent`);
    ratioAtLeast(wcag(hexBytes(theme['on-warning']), hexBytes(theme.warning)), 4.5, `${name} --on-warning on --warning`);
    ratioAtLeast(wcag(hexBytes(theme['accent-ink']), hexBytes(theme['accent-soft'])), 4.5, `${name} --accent-ink on --accent-soft`);
    ratioAtLeast(wcag(hexBytes(theme.success), hexBytes(theme['live-soft'])), 4.5, `${name} --success on --live-soft`);
    // Dots and progress are marks, not text.
    for (const token of ['live', 'wait', 'danger']) {
      for (const surface of ['bg', 'sidebar', 'surface', 'selected', 'selected-hover']) ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme[surface])), 3, `${name} --${token} on --${surface}`);
    }
    for (const token of ['accent', 'success', 'warning', 'danger', 'info']) {
      ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme[`${token}-soft`])), 4.5, `${name} --${token} on --${token}-soft`);
    }
    for (const token of ['warning', 'danger', 'info']) {
      for (const surface of ['bg', 'surface']) {
        ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme[surface])), 4.5, `${name} --${token} on --${surface}`);
      }
    }
    ratioAtLeast(wcag(hexBytes(theme.warning), hexBytes(theme['surface-3'])), 4.5, `${name} --warning on --surface-3`);
  }
  ratioAtLeast(wcag(hexBytes(light.warning), hexBytes(light['accent-soft'])), 4.5, 'light --warning on --accent-soft');
  ratioAtLeast(wcag(hexBytes(dark.accent), hexBytes(dark.surface)), 4.5, 'dark --accent on --surface');
  })();

  // graphite: frame, selection and the primary action are greys, the action close to the body ink
  (() => {
  const spread = (value) => { const rgb = hexBytes(value); return Math.max(...rgb) - Math.min(...rgb); };
  for (const [name, theme] of themes) {
    for (const token of [...surfaces, 'text', 'text-2', 'text-3', 'accent', 'accent-hover', 'accent-ink', 'accent-soft', 'info', 'info-soft']) {
      assert.ok(spread(theme[token]) <= 8, `${name} --${token} ${theme[token]} is not neutral`);
    }
    assert.ok(wcag(hexBytes(theme.accent), hexBytes(theme.text)) <= 1.3, `${name} --accent is far from the body ink`);
    for (const token of ['focus', 'link']) { const [r, , b] = hexBytes(theme[token]); assert.ok(b - r > 60, `${name} --${token} is not blue`); }
    ratioAtLeast(wcag(hexBytes(theme['on-accent']), hexBytes(theme['accent-hover'])), 4.5, `${name} --on-accent on --accent-hover`);
  }
  })();

  // status words stay readable on every reading surface, also in the session list
  (() => {
  for (const [name, theme] of themes) {
    for (const token of ['success', 'warning', 'danger', 'info']) {
      for (const surface of ['bg', 'sidebar', 'surface', 'surface-2', 'selected']) ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme[surface])), 4.5, `${name} --${token} on --${surface}`);
    }
  }
  })();

  // a terminal pane can have the other theme than the app and carries its own focus and link
  (() => {
  const workbench = readFileSync(new URL('src/features/sessions/SessionWorkbench.module.css', root), 'utf8');
  for (const name of ['light', 'dark']) {
    const term = variables(workbench, `.root [data-term-theme='${name}'] {`);
    const app = name === 'light' ? light : dark;
    assert.equal(term['term-focus'], app.focus);
    assert.equal(term['term-link'], app.link);
    for (const surface of ['term-bg', 'term-chrome', 'term-raise', 'term-float']) {
      ratioAtLeast(wcag(hexBytes(term['term-focus']), hexBytes(term[surface])), 3, `${name} --term-focus on --${surface}`);
      for (const ink of ['term-fg', 'term-text-2', 'term-text-3', 'term-link']) ratioAtLeast(wcag(hexBytes(term[ink]), hexBytes(term[surface])), 4.5, `${name} --${ink} on --${surface}`);
    }
    ratioAtLeast(wcag(hexBytes(term['term-on-accent']), hexBytes(term['term-accent'])), 4.5, `${name} --term-on-accent`);
  }
  })();

  // the browser bar starts in the color of the frame
  (() => {
  const page = readFileSync(new URL('index.html', root), 'utf8');
  for (const [name, theme] of themes) assert.equal(page.match(new RegExp(`prefers-color-scheme: ${name}\\)" content="(#\\w+)"`))?.[1], theme.sidebar);
  })();

  // syntax colors stay distinct and at WCAG 4.5:1 on the editor surface
  (() => {
  for (const token of ['code-property', 'code-string', 'code-literal']) {
    assert.match(sharedCode[token], /^var\(--acp-syn-[a-z0-9-]+\)$/, `CodeEditor --${token} should reference --acp-syn-*`);
  }
  for (const [name, theme, code] of themes) {
    const surface = hexBytes(theme['surface-2']);
    const colors = [code['code-property'], code['code-string'], code['code-literal']];
    assert.equal(new Set([...colors, theme.text]).size, 4, `${name} syntax colors collide with each other or body text`);
    for (const token of ['code-property', 'code-string', 'code-literal']) {
      ratioAtLeast(wcag(hexBytes(code[token]), surface), 4.5, `${name} --${token} on --surface-2`);
    }
  }
  assert.match(editor, /\.code-comment\s*\{[^}]*color:\s*var\(--text-3\)/);
  assert.equal(editor.includes('--code-comment'), false);
  })();

  // danger buttons and icon strokes follow the text colors
  (() => {
  // Filled danger buttons (the shared Button's danger variant, used by the confirmation dialog) take their label ink from --on-danger in both themes.
  assert.match(button, /\.button\[data-variant="danger"\][^{]*\{[^}]*color:\s*var\(--on-danger\)/);
  assert.equal(/:root\[data-theme="dark"\][^{]*\[data-variant="danger"\]/.test(style + button), false, 'dark danger label overrides --on-danger');
  // Hex notation is not semantics: the six-digit token and #fff are the same white ink.
  assert.deepEqual(hexBytes(light['on-danger']), hexBytes('#fff'));
  const darkInkRgb = hexBytes(dark['on-danger']);
  assert.ok(Math.max(...darkInkRgb) <= 80, `dark --on-danger ${dark['on-danger']} is not a dark ink`);
  ratioAtLeast(wcag(hexBytes(light['on-danger']), hexBytes(light.danger)), 4.5, 'light --on-danger on --danger');
  ratioAtLeast(wcag(darkInkRgb, hexBytes(dark.danger)), 4.5, 'dark --on-danger on --danger');
  assert.equal(stroke(light.chevron), light['text-2']);
  assert.equal(stroke(light['search-icon']), light['text-3']);
  assert.equal(stroke(dark.chevron), dark['text-2']);
  assert.equal(stroke(dark['search-icon']), dark['text-3']);
  })();

  // badge tones and description text on the raised surface stay at WCAG 4.5:1
  (() => {
  const tones = ['neutral', 'accent', 'success', 'warning', 'danger', 'info'];
  for (const tone of tones) {
    const rule = badge.match(new RegExp(String.raw`\[data-tone="${tone}"\]\s*\{([^}]*)\}`));
    assert.ok(rule, `Badge tone ${tone} is not declared`);
    const ink = rule[1].match(/(?:^|;)\s*color:\s*var\(--([\w-]+)\)/);
    const fill = rule[1].match(/background(?:-color)?:\s*var\(--([\w-]+)\)/);
    assert.ok(ink && fill, `Badge tone ${tone} must set color and background from tokens`);
    for (const [name, theme] of themes) {
      ratioAtLeast(wcag(hexBytes(theme[ink[1]]), hexBytes(theme[fill[1]])), 4.5, `${name} Badge ${tone} (--${ink[1]} on --${fill[1]})`);
    }
  }
  const chip = readFileSync(new URL('src/components/ui/FilterChip.module.css', root), 'utf8');
  const assertTokenPair = (selectorPattern, label) => {
    const rule = chip.match(selectorPattern);
    assert.ok(rule, `${label} rule is not declared`);
    const ink = rule[1].match(/(?:^|;)\s*color:\s*var\(--([\w-]+)\)/);
    const fill = rule[1].match(/(?:^|;)\s*background(?:-color)?:\s*var\(--([\w-]+)\)/);
    assert.ok(ink && fill, `${label} must set color and opaque background from tokens`);
    for (const [name, theme] of themes) {
      ratioAtLeast(wcag(hexBytes(theme[ink[1]]), hexBytes(theme[fill[1]])), 4.5, `${name} ${label} (--${ink[1]} on --${fill[1]})`);
    }
  };
  assertTokenPair(/\.chip\[data-active="true"\],\s*\.chip\[aria-pressed="true"\]\s*\{([^}]*)\}/, 'FilterChip active');
  assertTokenPair(/\.count\s*\{([^}]*)\}/, 'FilterChip resting count');
  assertTokenPair(/\.chip\[data-active="true"\]\s+\.count,\s*\.chip\[aria-pressed="true"\]\s+\.count\s*\{([^}]*)\}/, 'FilterChip active count');
  })();

  // chart series are distinct and keep non-text contrast in both themes
  (() => {
  const tokens = ['chart-input', 'chart-output', 'chart-read', 'chart-write'];
  for (const [name, theme] of themes) {
    assert.equal(new Set(tokens.map(token => theme[token])).size, tokens.length, `${name} chart colors must be distinct`);
    for (const token of tokens) {
      ratioAtLeast(wcag(hexBytes(theme[token]), hexBytes(theme.surface)), 3, `${name} --${token} on --surface`);
    }
  }
  })();

  // static window background matches the declared light page background
  (() => {
  const background = tauriConfig.app.windows[0].backgroundColor;
  assert.equal(String(background).toLowerCase(), light.bg.toLowerCase());
  })();

  // error paths and active line numbers stay readable on their actual surfaces
  (() => {
  const declaredMix = (css, pattern) => {
    const match = css.match(pattern);
    assert.ok(match, pattern);
    return Number(match[1]) / 100;
  };
  const gutterMix = declaredMix(editor, /\.cm-activeLineGutter\s*\{[^}]*color-mix\(in srgb, var\(--accent\) ([\d.]+)%/);
  assert.match(style, /\.error-banner\s*\{[^}]*--notice-bg:\s*var\(--danger-soft\)/);
  assert.match(style, /\.error-banner code\s*\{[^}]*color:\s*var\(--text-2\)/);
  assert.match(style, /\.error-banner code\s*\{[^}]*background:\s*transparent/);
  assert.match(editor, /\.cm-activeLineGutter\s*\{[^}]*color:\s*var\(--text-2\)/);
  for (const [name, theme] of themes) {
    // The error path no longer adds a tint: text sits directly on danger-soft.
    ratioAtLeast(wcag(hexBytes(theme['text-2']), hexBytes(theme['danger-soft'])), 4.5, `${name} --text-2 on the error path`);
    const gutter = composite(hexBytes(theme.accent), hexBytes(theme['surface-2']), gutterMix);
    ratioAtLeast(wcag(hexBytes(theme['text-2']), gutter), 4.5, `${name} --text-2 on the active line number`);
  }
  })();

  // toast icons stay readable on the opaque toast surface
  (() => {
  assert.match(style, /\.toast\s*\{[^}]*background:\s*var\(--surface-raised\)/);
  assert.match(style, /\.toast-icon\s*\{[^}]*color:\s*var\(--toast-tone\)/);
  for (const [name, theme] of themes) {
    for (const tone of ['text', 'danger', 'warning', 'info']) {
      // No second tint remains between the icon and the toast's opaque surface.
      ratioAtLeast(wcag(hexBytes(theme[tone]), hexBytes(resolveColor(theme['surface-raised'], theme))), 4.5, `${name} --${tone} on the toast icon`);
    }
  }
  })();

  // conflict diff marks keep body text readable at rest
  (() => {
  const compare = readFileSync(new URL('src/components/configuration/ConflictCompare.module.css', root), 'utf8');
  const declaredMix = (kind, token) => {
    const match = compare.match(new RegExp(String.raw`\.row\[data-kind='${kind}'\] mark \{[^}]*color-mix\(in srgb, var\(--${token}\) ([\d.]+)%`));
    assert.ok(match, `${kind} mark mix`);
    return Number(match[1]) / 100;
  };
  const marks = [
    ['delete', 'danger'],
    ['insert', 'live'],
  ];
  const resting = {};
  for (const [name, theme] of themes) {
    const text = hexBytes(theme.text);
    for (const [kind, token] of marks) {
      const row = hexBytes(theme[`${token}-soft`]);
      const rest = composite(hexBytes(theme[token]), row, declaredMix(kind, token));
      if (name === 'light') resting[kind] = rest;
      ratioAtLeast(wcag(text, rest), 4.5, `${name} --text on the ${kind} mark`);
    }
  }
  assert.ok(
    resting.delete[0] - resting.delete[1] > resting.insert[0] - resting.insert[1],
    'deletion and insertion marks stay distinguishable',
  );
  })();

  // comments, syntax colors, and secondary text stay readable on the cursor line
  (() => {
  const declared = editor.match(/\.cm-activeLine\s*\{[^}]*color-mix\(in srgb, var\(--accent\) ([\d.]+)%/);
  assert.ok(declared, 'cursor line accent mix');
  const cursorAlpha = Number(declared[1]) / 100;
  for (const [name, theme, code] of themes) {
    const surface = hexBytes(theme['surface-2']);
    const cursorLine = composite(hexBytes(theme.accent), surface, cursorAlpha);
    const samples = [
      ['text-2', hexBytes(theme['text-2'])],
      ['text-3', hexBytes(theme['text-3'])],
      ['code-property', hexBytes(code['code-property'])],
      ['code-string', hexBytes(code['code-string'])],
      ['code-literal', hexBytes(code['code-literal'])],
    ];
    for (const [token, rgb] of samples) {
      ratioAtLeast(wcag(rgb, cursorLine), 4.5, `${name} --${token} on the cursor line`);
    }
  }
  })();
});

test("ACP Quiet Studio surfaces, user bubble, diff rows, and syntax tokens stay at WCAG 4.5:1", () => {
  // ACP Quiet Studio surfaces, user bubble, diff rows, and syntax tokens stay at WCAG 4.5:1
  (() => {
  const acpSurfaces = [
    'acp-canvas',
    'acp-surface',
    'acp-surface-subtle',
    'acp-user-bg',
    'acp-code-bg',
    'acp-code-head',
  ];
  const acpSyntax = [
    'acp-syn-keyword',
    'acp-syn-string',
    'acp-syn-comment',
    'acp-syn-number',
    'acp-syn-type',
    'acp-syn-func',
    'acp-syn-attr',
    'acp-syn-punct',
  ];
  const requiredTokens = [
    ...acpSurfaces,
    'acp-user-border',
    'acp-diff-add-bg',
    'acp-diff-del-bg',
    'acp-diff-add-ink',
    'acp-diff-del-ink',
    'acp-diff-add-word',
    'acp-diff-del-word',
    ...acpSyntax,
    'acp-waiting',
    'acp-failed',
    'acp-running',
    'acp-done',
    'acp-card-radius',
    'acp-waiting-line',
  ];

  for (const [name, theme] of themes) {
    for (const token of requiredTokens) {
      assert.ok(theme[token], `${name} --${token} must be declared in tokens.css`);
    }
    for (const textToken of reading) {
      for (const surface of acpSurfaces) {
        ratioAtLeast(
          wcag(hexBytes(theme[textToken]), hexBytes(theme[surface])),
          4.5,
          `${name} --${textToken} on --${surface}`,
        );
      }
    }
    const textRgb = hexBytes(theme.text);
    for (const diffSurface of ['acp-diff-add-bg', 'acp-diff-del-bg', 'acp-diff-add-word', 'acp-diff-del-word']) {
      ratioAtLeast(
        wcag(textRgb, hexBytes(theme[diffSurface])),
        4.5,
        `${name} --text on --${diffSurface}`,
      );
    }
    for (const [ink, bg] of [
      ['acp-diff-add-ink', 'acp-diff-add-bg'],
      ['acp-diff-add-ink', 'acp-code-bg'],
      ['acp-diff-add-ink', 'acp-canvas'],
      ['acp-diff-del-ink', 'acp-diff-del-bg'],
      ['acp-diff-del-ink', 'acp-code-bg'],
      ['acp-diff-del-ink', 'acp-canvas'],
    ]) {
      ratioAtLeast(
        wcag(hexBytes(theme[ink]), hexBytes(theme[bg])),
        4.5,
        `${name} --${ink} on --${bg}`,
      );
    }
    const syntaxValues = acpSyntax.map((token) => theme[token]);
    assert.equal(new Set(syntaxValues).size, acpSyntax.length, `${name} ACP syntax colors must stay distinct`);
    for (const syn of acpSyntax) {
      for (const surface of ['acp-code-bg', 'acp-diff-add-bg', 'acp-diff-del-bg']) {
        ratioAtLeast(
          wcag(hexBytes(theme[syn]), hexBytes(theme[surface])),
          4.5,
          `${name} --${syn} on --${surface}`,
        );
      }
    }
  }
  })();
});
