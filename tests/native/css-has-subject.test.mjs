import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

/**
 * A `:has()` that is not attached to a type, class, id or attribute (`> :has(...)`,
 * `* :has(...)`, a selector that starts with `:has(`) is tried on every element of the
 * document. Chromium then marks each of them as affected by `:has()`, so every node a
 * streamed reply inserts re-styles its whole ancestor chain on every frame. In the
 * workbench that was a conversation freezing for seconds while it streamed (the turn
 * timer stopped). The compound must name what the `:has()` is about.
 */

const root = new URL('../../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function cssFiles(directory) {
  const out = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) out.push(...cssFiles(path));
    else if (name.endsWith('.css')) out.push(path);
  }
  return out;
}

/** Selector text of every rule, comments removed (declarations are skipped). */
function selectors(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const pattern = /([^{}]+)\{/g;
  let match;
  while ((match = pattern.exec(text))) {
    const selector = match[1].trim();
    if (!selector || selector.startsWith('@')) continue;
    out.push(selector);
  }
  return out;
}

test('no stylesheet uses a :has() without a subject of its own', () => {
  const offenders = [];
  for (const file of cssFiles(root)) {
    for (const selector of selectors(readFileSync(file, 'utf8'))) {
      // `:has(` at the start of a compound: start, a combinator, a list comma, or `*`.
      if (/(^|[\s>+~,*])\:has\(/.test(selector)) offenders.push(`${relative(root, file)}: ${selector.replace(/\s+/g, ' ')}`);
    }
  }
  assert.deepEqual(offenders, []);
});
