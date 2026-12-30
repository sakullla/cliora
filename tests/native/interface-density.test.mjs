import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DENSITY_METRICS, RELAXED_FROM_SCREEN_HEIGHT, densityForScreenHeight, parseDensityPreference } from '../../src/lib/interfaceDensity.ts';

const root = new URL('../../', import.meta.url);
const tokens = readFileSync(new URL('src/styles/tokens.css', root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function declared(header) {
  const start = tokens.indexOf(header);
  assert.notEqual(start, -1, header);
  const body = tokens.slice(tokens.indexOf('{', start) + 1, tokens.indexOf('\n}', start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]));
}

const base = declared(':root {');
const overrides = {
  compact: declared(':root[data-density="compact"] {'),
  relaxed: declared(':root[data-density="relaxed"] {'),
};
const css = { compact: { ...base, ...overrides.compact }, standard: base, relaxed: { ...base, ...overrides.relaxed } };

test('automatic picks relaxed from 1440px of screen height, standard below or when unknown, and never compact', () => {
  assert.equal(RELAXED_FROM_SCREEN_HEIGHT, 1440);
  for (const height of [1440, 1600, 2160]) assert.equal(densityForScreenHeight(height), 'relaxed', String(height));
  for (const height of [600, 1040, 1080, 1400, 1439]) assert.equal(densityForScreenHeight(height), 'standard', String(height));
  for (const height of [undefined, null, NaN, 0, -1, Infinity, '1440']) assert.equal(densityForScreenHeight(height), 'standard', String(height));
});

test('a saved preference is kept and anything else means automatic', () => {
  for (const value of ['compact', 'standard', 'relaxed', 'auto']) assert.equal(parseDensityPreference(value), value);
  for (const value of [null, undefined, '', 'cozy', 1]) assert.equal(parseDensityPreference(value), 'auto');
});

test('the heights JavaScript lays out with match the stylesheet at every density', () => {
  const mirrored = { control: '--control-h', controlSmall: '--control-h-sm', row: '--row-h', rowCompact: '--row-h-compact', rowTwoLine: '--row-h-detail' };
  for (const [density, metrics] of Object.entries(DENSITY_METRICS)) {
    for (const [name, token] of Object.entries(mirrored)) assert.equal(`${metrics[name]}px`, css[density][token], `${density} ${token}`);
  }
});

test('compact and relaxed restate the same tokens, and sizes never shrink towards relaxed', () => {
  assert.deepEqual(Object.keys(overrides.compact).sort(), Object.keys(overrides.relaxed).sort());
  for (const token of Object.keys(overrides.compact)) {
    const [compact, standard, relaxed] = ['compact', 'standard', 'relaxed'].map((density) => parseFloat(css[density][token]));
    assert.ok(compact <= standard && standard <= relaxed, `${token}: ${compact} / ${standard} / ${relaxed}`);
  }
});

test('each step up in density is visibly larger in controls, rows and the space around them', () => {
  const growing = ['--control-h', '--control-h-sm', '--row-h', '--row-h-compact', '--segmented-h', '--menu-item-h', '--row-pad-x', '--row-pad-y', '--group-gap', '--card-pad', '--control-pad-x', '--control-pad-x-sm'];
  for (const token of growing) {
    const [compact, standard, relaxed] = ['compact', 'standard', 'relaxed'].map((density) => parseFloat(css[density][token]));
    assert.ok(compact < standard && standard < relaxed, `${token}: ${compact} / ${standard} / ${relaxed}`);
  }
  for (const name of Object.keys(DENSITY_METRICS.standard)) {
    const [compact, standard, relaxed] = ['compact', 'standard', 'relaxed'].map((density) => DENSITY_METRICS[density][name]);
    assert.ok(compact < standard && standard < relaxed, `${name}: ${compact} / ${standard} / ${relaxed}`);
  }
});

test('shared buttons, list rows and cards take their insets from the density', () => {
  const read = (file) => readFileSync(new URL(`src/components/ui/${file}.module.css`, root), 'utf8');
  for (const token of ['--control-pad-x', '--control-pad-x-sm']) assert.ok(read('Button').includes(`var(${token})`), token);
  for (const token of ['--row-pad-x', '--row-pad-y']) assert.ok(read('ListRow').includes(`var(${token})`), token);
  assert.ok(read('Card').includes('var(--card-pad)'));
});

test('no text token is below 12px at any density', () => {
  for (const [density, tokensOf] of Object.entries(css)) {
    const sizes = Object.entries(tokensOf).filter(([token]) => /^--(fs|acp-fs)-/.test(token));
    assert.ok(sizes.length >= 7);
    for (const [token, value] of sizes) assert.ok(parseFloat(value) >= 12, `${density} ${token}: ${value}`);
  }
});

test('shared styles take text sizes from tokens, so the compact floor reaches them', () => {
  const files = ['src/styles/base.css', 'src/styles/components.css'];
  const walk = (dir) => {
    for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
      if (entry.isDirectory()) walk(`${dir}${entry.name}/`);
      else if (entry.name.endsWith('.css')) files.push(`${dir}${entry.name}`);
    }
  };
  walk('src/components/');
  const small = [];
  for (const file of files) {
    const text = readFileSync(new URL(file, root), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of text.matchAll(/font-size:\s*([\d.]+)(px|em)\s*[;}]/g)) {
      const size = Number(match[1]);
      if (match[2] === 'px' ? size < 12 : size < 1) small.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(small, []);
});
