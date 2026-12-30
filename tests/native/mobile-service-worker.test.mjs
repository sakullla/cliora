import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

/* Runs the real public/sw.js with a small stand-in for the browser. */

const source = readFileSync(new URL('../../mobile-app/public/sw.js', import.meta.url), 'utf8');
const origin = 'https://studio.example';

function startWorker({ language = 'zh-CN', namesWanted = false } = {}) {
  const listeners = {};
  const stored = [];
  const shown = [];
  const cache = {
    match: async (url) => (namesWanted && url === '/__cliora_push_session_names' ? new Response('on') : undefined),
    put: async (request) => { stored.push(typeof request === 'string' ? request : request.url); },
  };
  const self = {
    location: new URL(origin),
    navigator: { language },
    registration: { showNotification: async (title, options) => { shown.push({ title, ...options }); } },
    addEventListener: (type, listener) => { listeners[type] = listener; },
  };
  const page = () => {
    const response = new Response('<p>', { headers: { 'content-type': 'text/html' } });
    Object.defineProperty(response, 'type', { value: 'basic' });
    response.clone = page;
    return response;
  };
  vm.runInNewContext(source, {
    self, URL, URLSearchParams, Response, caches: { open: async () => cache }, fetch: async () => page(),
  });
  return {
    shown,
    /** 'ignored' when the worker leaves the request to the browser, else the addresses it stored. */
    async request(path, { method = 'GET', mode = 'cors', headers = {} } = {}) {
      stored.length = 0;
      let answer = null;
      listeners.fetch({
        request: { url: new URL(path, origin).href, method, mode, headers: new Headers(headers) },
        respondWith: (response) => { answer = response; },
      });
      if (!answer) return 'ignored';
      await answer;
      await new Promise((resolve) => setImmediate(resolve));
      return [...stored];
    },
    async push(payload) {
      let done;
      listeners.push({ data: { json: () => payload }, waitUntil: (work) => { done = work; } });
      await done;
      return shown.at(-1);
    },
  };
}

test('the service worker stores the app shell and never pairing data, API answers or other origins', async () => {
  const worker = startWorker();
  assert.deepEqual(await worker.request('/assets/index-abc.js'), [`${origin}/assets/index-abc.js`]);
  assert.deepEqual(await worker.request('/icons/icon-192.png'), [`${origin}/icons/icon-192.png`]);
  assert.deepEqual(await worker.request('/', { mode: 'navigate' }), ['/index.html']);

  for (const [path, options] of [
    ['/api/pair-code', { method: 'POST' }],
    ['/api/pair-code'],
    ['/api/push/subscribe', { method: 'POST' }],
    ['/ws'],
    ['/sw.js'],
    ['/assets/index.js', { headers: { authorization: 'Bearer synthetic' } }],
    ['/assets/index.js?token=synthetic'],
    ['https://other.example/assets/index.js'],
  ]) assert.equal(await worker.request(path, options), 'ignored', path);
  // A page is still loaded, but an address with a ticket is not stored.
  for (const path of ['/#pair=synthetic', '/?pair=synthetic', '/?ticket=synthetic']) {
    assert.deepEqual(await worker.request(path, { mode: 'navigate' }), [], path);
  }
});

test('a push shows the computer and the kind of event only, without buttons', async () => {
  const payload = {
    host_name: 'Studio-Mac {{cliora-secret:API_KEY}}\n', event_kind: 'approval',
    title: 'UNTRUSTED PROMPT', body: 'rm -rf /srv/synthetic', click_url: 'https://other.example/steal',
    host_id: 'host-1', session_id: 'acp-1',
  };
  const zh = await startWorker().push(payload);
  assert.equal(zh.title, 'Cliora · Studio-Mac');
  assert.equal(zh.body, '等待权限审批');
  assert.equal(zh.actions, undefined);
  assert.equal(zh.data.url, '/?hostId=host-1&sessionId=acp-1&sessionKind=acp&kind=approval');
  assert.doesNotMatch(JSON.stringify(zh), /UNTRUSTED|rm -rf|cliora-secret|other\.example/);
  const en = await startWorker({ language: 'en-US' }).push({ host_name: 'BuildBox', event_kind: 'completed' });
  assert.deepEqual([en.title, en.body], ['Cliora · BuildBox', 'Task completed']);
});

test('a push shows the cleaned session name only where the person wants it and the desktop knows the choice', async () => {
  const payload = {
    host_name: 'Studio', event_kind: 'completed', host_id: 'h', session_id: 's', session_kind: 'acp',
    session_title: `Fix login {{cliora-secret:KEY}}\n${'x'.repeat(80)}`, title: 'UNTRUSTED', body: 'rm -rf /srv',
  };
  assert.equal((await startWorker().push(payload)).body, '任务已完成');
  const named = await startWorker({ namesWanted: true }).push(payload);
  assert.match(named.body, /^任务已完成 · Fix login x+…$/);
  assert.equal(named.body.length, '任务已完成 · '.length + 48);
  assert.doesNotMatch(JSON.stringify(named), /cliora-secret|UNTRUSTED|rm -rf/);
  // Before the choice existed, desktops always sent a title, sometimes the project.
  const older = await startWorker({ namesWanted: true }).push({ ...payload, session_kind: undefined });
  assert.equal(older.body, '任务已完成');
  const terminal = await startWorker().push({ ...payload, session_kind: 'pty', event_kind: 'failure' });
  assert.equal(terminal.data.sessionKind, 'pty');
  assert.match(terminal.data.url, /sessionKind=pty/);
});
