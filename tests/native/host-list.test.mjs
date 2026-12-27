import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformWithOxc } from 'vite';
import { rowWindow } from '../../src/lib/rowWindow.ts';

const store = new Map();
globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); } };
const source = (await transformWithOxc(readFileSync(new URL('../../src/lib/hostList.ts', import.meta.url), 'utf8'), 'hostList.ts')).code
  .replace(/^import .+;$/gm, 'const useSyncExternalStore = () => null;');
/** A fresh module, as after a restart. */
let loads = 0;
const load = () => import(`data:text/javascript;base64,${Buffer.from(`${source}\n// ${loads++}`).toString('base64')}`);

test("host-list rowWindow virtualization bounds and edge cases", async () => {
  // a row window covers the viewport and stays bounded for any list length
  (() => {
  const naive = (offsets, heights, top, viewport, overscan) => {
    const seen = offsets.map((offset, index) => [offset, offset + heights[index], index]).filter(([start, end]) => end > top && start < top + viewport);
    return { start: Math.max(0, seen[0][2] - overscan), end: Math.min(offsets.length, seen.at(-1)[2] + 1 + overscan) };
  };
  const heights = Array.from({ length: 500 }, (_, index) => index % 50 === 0 ? 24 : 32);
  const offsets = [];
  let total = 0;
  for (const height of heights) { offsets.push(total); total += height; }
  for (const top of [0, 1, 23, 24, 25, 56, 5000, total - 384]) {
    const window = rowWindow(offsets, top, 384, 6);
    assert.deepEqual(window, naive(offsets, heights, top, 384, 6), `at ${top}`);
    assert.ok(window.end - window.start <= 27);
  }
  assert.deepEqual(rowWindow([], 0, 384, 6), { start: 0, end: 0 });
  // A list that shrank under an old scroll position still renders its end.
  assert.deepEqual(rowWindow([0, 32, 64], 9000, 384, 1), { start: 1, end: 3 });
  })();

  // pinned and recent hosts keep ids only, survive a restart and drop deleted hosts
  await (async() => {
  const hosts = await load();
  for (let index = 0; index < 20; index += 1) hosts.noteRecentHost(`h${index}`);
  hosts.noteRecentHost('local');
  hosts.noteRecentHost('h18');
  hosts.togglePinnedHost('h3');
  hosts.togglePinnedHost('h18');
  assert.equal(hosts.getHostOrder().recent[0], 'h18');
  assert.equal(hosts.getHostOrder().recent.length, 12);
  assert.ok(!hosts.getHostOrder().recent.includes('local'));
  const again = await load();
  assert.deepEqual(again.getHostOrder().pinned, ['h3', 'h18']);
  again.keepHosts(['h3', 'h19']);
  assert.deepEqual(again.getHostOrder(), { pinned: ['h3'], recent: ['h19'] });
  assert.deepEqual([...store.entries()], [['cliora:host-pins', '["h3"]'], ['cliora:host-recents', '["h19"]']]);
  store.set('cliora:host-pins', '{broken');
  assert.deepEqual((await load()).getHostOrder().pinned, []);
  })();

  // hosts are found by name, address, user and IPv6 in either spelling
  await (async() => {
  const { hostAddress, hostQuery } = await load();
  const host = { name: '构建机 A', user: 'deploy', host: '2001:db8::1f', port: 2222 };
  assert.equal(hostAddress(host), 'deploy@[2001:db8::1f]:2222');
  assert.equal(hostAddress({ ...host, port: 22 }), 'deploy@2001:db8::1f');
  assert.equal(hostAddress({ ...host, host: 'build.example', port: 2222 }), 'deploy@build.example:2222');
  for (const query of ['构建机', 'DEPLOY', '2001:db8::1f', '[2001:db8::1f]:2222', 'deploy 构建', '']) assert.ok(hostQuery(query)(host), query);
  assert.ok(!hostQuery('deploy staging')(host));
  })();
});
