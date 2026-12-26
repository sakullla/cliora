import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRepository, findPrivate } from '../../scripts/check-privacy.mjs';

// Put together here, so this file does not contain what it looks for.
const home = (name) => ['', 'Users', name, 'project'].join('/');

test('no tracked file names a real home folder, a key or a listed word', () => {
  assert.deepEqual(checkRepository(), []);
});

test('a real name is found with its line and samples are not', () => {
  assert.deepEqual(findPrivate(`one\n${home('realperson')}`), [{ line: 2, kind: 'home folder' }]);
  assert.deepEqual(findPrivate(['C:', 'Users', 'realperson'].join('\\\\')), [{ line: 1, kind: 'home folder' }]);
  assert.deepEqual(findPrivate(home('demouser')), []);
  assert.deepEqual(findPrivate(`ghp_${'a1'.repeat(18)}`), [{ line: 1, kind: 'key or token' }]);
  assert.deepEqual(findPrivate('Acme-Internal', ['acme-internal']), [{ line: 1, kind: 'listed word' }]);
});
