import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const rowMenuSource = readFileSync(resolve('src/components/RowMenu.tsx'), 'utf8');
const splitButtonSource = readFileSync(resolve('src/components/ui/SplitButton.tsx'), 'utf8');

test('RowMenu portals into an enclosing modal <dialog> Top Layer and captures Escape without closing the dialog', () => {
  assert.match(rowMenuSource, /const portalTarget = anchor\.closest\('dialog'\) \?\? document\.body;/);
  assert.match(rowMenuSource, /createPortal\([\s\S]*portalTarget\)/);
  assert.match(rowMenuSource, /event\.key === 'Escape'[\s\S]*event\.preventDefault\(\);[\s\S]*event\.stopPropagation\(\);/);
  assert.match(rowMenuSource, /document\.addEventListener\('keydown', key, true\)/);
});

test('SplitButton delegates its dropdown menu to RowMenu so it inherits dialog Top Layer portaling', () => {
  assert.match(splitButtonSource, /import \{ RowMenu \} from '\.\.\/RowMenu'/);
  assert.match(splitButtonSource, /<RowMenu\b/);
});
