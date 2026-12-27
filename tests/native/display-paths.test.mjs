import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distinctPaths } from '../../src/lib/paths.ts';

test("display path formatting normalizes home and repository paths", () => {
  // project labels distinguish checkouts sharing the same final directories
  (() => {
  const local = '\\\\?\\C:\\work\\desktop\\shared\\app';
  const remote = '/work/staging/shared/app';
  const shorter = '/shared/app';
  const url = 'https://example.org/work/?view=pinned';
  assert.deepEqual(distinctPaths([local, remote, shorter, url, remote]), new Map([
    [local, '…\\desktop\\shared\\app'],
    [remote, '…/staging/shared/app'],
    [shorter, '/shared/app'],
    [url, 'example.org'],
  ]));
  })();

  // a single name expands to the shortest distinct suffix for like-named files
  (() => {
  const first = 'C:/work/app/src/index.ts';
  const second = 'C:/work/lib/src/index.ts';
  const third = '/project/scripts/index.ts';
  const single = '/project/src/README.md';
  assert.deepEqual(distinctPaths([first, second, third, single, single], 1), new Map([
    [first, '…/app/src/index.ts'],
    [second, '…/lib/src/index.ts'],
    [third, '…/scripts/index.ts'],
    [single, 'README.md'],
  ]));
  })();
});
