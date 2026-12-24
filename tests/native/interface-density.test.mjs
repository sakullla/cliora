import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COMPACT_BELOW_PIXEL_RATIO, DENSITY_METRICS, densityForPixelRatio, parseDensityPreference } from '../../src/lib/interfaceDensity.ts';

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

test('automatic picks compact below 1.5 device pixels and standard otherwise or when unknown', () => {
  assert.equal(COMPACT_BELOW_PIXEL_RATIO, 1.5);
  for (const ratio of [1, 1.25, 1.49]) assert.equal(densityForPixelRatio(ratio), 'compact', String(ratio));
  for (const ratio of [1.5, 1.75, 2, 3]) assert.equal(densityForPixelRatio(ratio), 'standard', String(ratio));
  for (const ratio of [undefined, null, NaN, 0, -1, Infinity, '1']) assert.equal(densityForPixelRatio(ratio), 'standard', String(ratio));
});

test('a saved preference is kept and anything else means automatic', () => {
  for (const value of ['compact', 'standard', 'relaxed', 'auto']) assert.equal(parseDensityPreference(value), value);
  for (const value of [null, undefined, '', 'cozy', 1]) assert.equal(parseDensityPreference(value), 'auto');
});

test('the heights JavaScript lays out with match the stylesheet at every density', () => {
  const mirrored = { control: '--control-h', controlSmall: '--control-h-sm', row: '--row-h', rowCompact: '--row-h-compact' };
  for (const [density, metrics] of Object.entries(DENSITY_METRICS)) {
    for (const [name, token] of Object.entries(mirrored)) assert.equal(`${metrics[name]}px`, css[density][token], `${density} ${token}`);
  }
});

test('compact and relaxed restate the same tokens, and sizes never shrink towards relaxed', () => {
  assert.deepEqual(Object.keys(overrides.compact).sort(), Object.keys(overrides.relaxed).sort());
  for (const token of Object.keys(overrides.compact)) {
    if (token === '--fs-micro' || token === '--fs-caption') continue;
    const [compact, standard, relaxed] = ['compact', 'standard', 'relaxed'].map((density) => parseFloat(css[density][token]));
    assert.ok(compact <= standard && standard <= relaxed, `${token}: ${compact} / ${standard} / ${relaxed}`);
  }
});

test('no text token is below 12px at the compact density', () => {
  const sizes = Object.entries(css.compact).filter(([token]) => /^--(fs|acp-fs)-/.test(token));
  assert.ok(sizes.length >= 7);
  for (const [token, value] of sizes) assert.ok(parseFloat(value) >= 12, `${token}: ${value}`);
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
