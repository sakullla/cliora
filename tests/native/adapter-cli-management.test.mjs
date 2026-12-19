import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('registered native settings editors expose only the selected model and provider controls', async () => {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    logLevel: 'error',
  });
  try {
    const { uiAdapterFor } = await server.ssrLoadModule('/src/adapters/index.ts');
    const render = (id, fields, view) => {
      const adapter = uiAdapterFor(id);
      assert.ok(adapter.icon.light);
      assert.equal(adapter.primaryRole, 'settings');
      return renderToStaticMarkup(createElement(adapter.configuration.Editor, {
        descriptor: { version: 1, fields: fields.map(field => ({ kind: 'string', choices: [], label: field.id, ...field })) },
        draft: { sessionId: 'test', view, issues: [] },
      }));
    };
    const copilot = render('copilot', [{ id: 'model' }, { id: 'notifications', kind: 'boolean' }], {
      values: { model: 'model-a', notifications: true, token: 'PRIVATE-CANARY' },
      paths: { model: 'model', notifications: 'notifications' },
    });
    assert.match(copilot, /aria-label="GitHub Copilot CLI"/);
    assert.match(copilot, /value="model-a"/);
    assert.match(copilot, /type="checkbox"[^>]*checked/);
    assert.doesNotMatch(copilot, /PRIVATE-CANARY/);
    const goose = render('goose', [{ id: 'provider' }, { id: 'model' }], {
      values: { provider: 'provider-a', model: 'model-b' },
      paths: { provider: 'active_provider', model: 'providers.provider-a.model' },
      providers: ['provider-a', 'provider-b'],
    });
    assert.match(goose, /aria-label="Goose"/);
    assert.match(goose, /<option value="provider-a" selected/);
    assert.match(goose, /<option value="provider-b"/);
    assert.match(goose, /value="model-b"/);
    const noProvider = render('goose', [{ id: 'model' }], { values: {}, paths: {} });
    assert.match(noProvider, /<input [^>]*disabled/);
    assert.equal(uiAdapterFor('unregistered-fixture').configuration, undefined);
  } finally {
    await server.close();
  }
});
