import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACP_CONFIG_CATALOG_LIMIT,
  ACP_CONFIG_CATALOG_STORAGE_KEY,
  acpConfigCatalogVersion,
  catalogSelectorsFromConfig,
  hydrateAcpConfigCatalog,
  initialSettingsSummary,
  launchInitialSettings,
  readAcpConfigCatalog,
  readAcpConfigCatalogs,
  recordAcpConfigCatalog,
  resetAcpConfigCatalogState,
  setAcpConfigCatalogBackend,
  subscribeAcpConfigCatalog,
  withInitialSetting,
} from '../../src/features/sessions/acp/acpConfigCatalog.ts';

function memoryStorage() {
  const memory = new Map();
  return {
    memory,
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)); },
    removeItem: (key) => { memory.delete(key); },
  };
}

const select = (id, category, values, current = values[0]) => ({
  id, name: id, description: null, category, type: 'select', currentValue: current,
  options: values.map((value) => ({ value, name: value.toUpperCase(), description: null, group: null })),
});

const optionsConfig = {
  modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask', description: null }] },
  models: { currentModelId: 'legacy', availableModels: [{ modelId: 'legacy', name: 'Legacy', description: null }] },
  options: [
    select('effort', 'thought_level', ['low', 'high']),
    select('pick', 'model', ['m1', 'm2']),
    select('agent-mode', 'mode', ['plan', 'build']),
    { id: 'web', name: 'Web', description: null, category: null, type: 'boolean', currentValue: true, options: [] },
    select('other', 'custom', ['x']),
  ],
};

test('selectors come from declared options in mode/model/thought order, else v1 modes and legacy models', () => {
  assert.deepEqual(catalogSelectorsFromConfig(optionsConfig), [
    { selector: 'mode', configId: 'agent-mode', options: [{ value: 'plan', name: 'PLAN' }, { value: 'build', name: 'BUILD' }] },
    { selector: 'model', configId: 'pick', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
    { selector: 'thought_level', configId: 'effort', options: [{ value: 'low', name: 'LOW' }, { value: 'high', name: 'HIGH' }] },
  ]);
  // Without options: v1 modes (no option id) and the legacy model selector.
  assert.deepEqual(catalogSelectorsFromConfig({ ...optionsConfig, options: [] }), [
    { selector: 'mode', configId: null, options: [{ value: 'ask', name: 'Ask' }] },
    { selector: 'model', configId: '_model', options: [{ value: 'legacy', name: 'Legacy' }] },
  ]);
  // Only booleans or unrelated categories: no selector at all.
  assert.deepEqual(catalogSelectorsFromConfig({ modes: null, models: null, options: [optionsConfig.options[3], optionsConfig.options[4]] }), []);
  assert.deepEqual(catalogSelectorsFromConfig(null), []);
});

test('the catalog is recorded per tool and protocol, most recent first, bounded by LRU', () => {
  const storage = memoryStorage();
  let notified = 0;
  const unsubscribe = subscribeAcpConfigCatalog(() => { notified += 1; });
  const before = acpConfigCatalogVersion();
  assert.equal(readAcpConfigCatalog('codex', 'auto', storage), null, 'no catalog until a session declared one');

  assert.equal(recordAcpConfigCatalog('codex', 'auto', optionsConfig, storage, 10), true);
  assert.equal(recordAcpConfigCatalog('codex', 'auto', optionsConfig, storage, 11), false, 'an unchanged front entry is not rewritten');
  assert.equal(recordAcpConfigCatalog('codex', 'v1', { modes: optionsConfig.modes, models: null, options: [] }, storage, 12), true);
  assert.equal(recordAcpConfigCatalog('codex', 'auto', { modes: null, models: null, options: [] }, storage, 13), false, 'nothing declared keeps the earlier catalog');
  assert.equal(notified, 2);
  assert.equal(acpConfigCatalogVersion(), before + 2);
  unsubscribe();

  const auto = readAcpConfigCatalog('codex', 'auto', storage);
  assert.equal(auto.selectors.length, 3);
  assert.equal(auto.updatedAt, 10);
  assert.deepEqual(readAcpConfigCatalog('codex', 'v1', storage).selectors.map((item) => item.selector), ['mode']);
  assert.deepEqual(readAcpConfigCatalogs(storage).map((entry) => `${entry.toolId}:${entry.protocol}`), ['codex:v1', 'codex:auto']);

  // Using a tool again moves it to the front; the least recently used falls out past the limit.
  for (let index = 0; index < ACP_CONFIG_CATALOG_LIMIT; index += 1) {
    recordAcpConfigCatalog(`tool-${index}`, 'v1', optionsConfig, storage, 100 + index);
    if (index === 5) recordAcpConfigCatalog('codex', 'auto', { ...optionsConfig, options: optionsConfig.options.slice(0, 2) }, storage, 200);
  }
  const all = readAcpConfigCatalogs(storage);
  assert.equal(all.length, ACP_CONFIG_CATALOG_LIMIT);
  assert.ok(all.some((entry) => entry.toolId === 'codex' && entry.protocol === 'auto'), 'recently used survives');
  assert.ok(!all.some((entry) => entry.toolId === 'codex' && entry.protocol === 'v1'), 'least recently used is dropped');
  assert.ok(!all.some((entry) => entry.toolId === 'tool-0'));
  assert.deepEqual(readAcpConfigCatalog('codex', 'auto', storage).selectors.map((item) => item.selector), ['model', 'thought_level']);
});

test('a damaged store reads as empty and keeps only valid selectors', () => {
  const storage = memoryStorage();
  storage.setItem(ACP_CONFIG_CATALOG_STORAGE_KEY, '{not json');
  assert.deepEqual(readAcpConfigCatalogs(storage), []);
  storage.setItem(ACP_CONFIG_CATALOG_STORAGE_KEY, JSON.stringify([
    { toolId: 'a', protocol: 'v1', selectors: [{ selector: 'model', configId: 'm', options: [{ value: 'x', name: 'X' }, { value: 'x' }, 7] }, { selector: 'temperature', options: [{ value: 'hot' }] }] },
    { toolId: 'b', protocol: 'v3', selectors: [{ selector: 'model', options: [{ value: 'x' }] }] },
    { toolId: 'c', protocol: 'auto', selectors: [] },
  ]));
  assert.deepEqual(readAcpConfigCatalogs(storage), [
    { toolId: 'a', protocol: 'v1', selectors: [{ selector: 'model', configId: 'm', options: [{ value: 'x', name: 'X' }] }], updatedAt: 0 },
  ]);
});

test('a launch sends only what the entry shows, addressed with the catalog ids', () => {
  const storage = memoryStorage();
  recordAcpConfigCatalog('codex', 'auto', { ...optionsConfig, options: optionsConfig.options.slice(0, 2) }, storage, 1);
  const catalog = readAcpConfigCatalog('codex', 'auto', storage);
  let settings = [];
  settings = withInitialSetting(settings, 'thought_level', 'high', 'effort');
  settings = withInitialSetting(settings, 'model', 'm2', 'pick');
  settings = withInitialSetting(settings, 'mode', 'plan', null);
  assert.deepEqual(settings.map((item) => item.selector), ['mode', 'model', 'thought_level'], 'kept in selector order');
  assert.deepEqual(launchInitialSettings(settings, catalog), [
    { selector: 'model', configId: 'pick', value: 'm2' },
    { selector: 'thought_level', configId: 'effort', value: 'high' },
  ], 'the mode is not in this catalog and is not sent');
  assert.deepEqual(initialSettingsSummary(settings, catalog), ['M2', 'HIGH']);
  // A preset value the catalog does not list is still shown and sent as is.
  assert.deepEqual(initialSettingsSummary([{ selector: 'model', configId: 'stale', value: 'm9' }], catalog), ['m9']);
  assert.deepEqual(launchInitialSettings([{ selector: 'model', configId: 'stale', value: 'm9' }], catalog), [{ selector: 'model', configId: 'pick', value: 'm9' }]);
  // Clearing a selector returns it to the default; nothing chosen means nothing sent.
  settings = withInitialSetting(settings, 'model', '', 'pick');
  assert.deepEqual(launchInitialSettings(settings, catalog), [{ selector: 'thought_level', configId: 'effort', value: 'high' }]);
  assert.deepEqual(launchInitialSettings([], catalog), []);
  assert.deepEqual(launchInitialSettings(settings, null), [], 'no catalog, no entry, nothing sent');
  assert.deepEqual(initialSettingsSummary([], catalog), []);
});

test('R15: hydrates from SQLite backend, silently migrates legacy localStorage once, clears legacy key, and supports custom agent IDs', async () => {
  const legacyStorage = memoryStorage();
  // Seed legacy localStorage with a built-in tool and a custom agent ID.
  recordAcpConfigCatalog('open_code', 'auto', optionsConfig, legacyStorage, 100);
  recordAcpConfigCatalog('custom:team-bot', 'auto', optionsConfig, legacyStorage, 200);
  assert.ok(legacyStorage.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY));

  const sqliteStore = [
    {
      toolId: 'claude',
      protocol: 'auto',
      selectors: [{ selector: 'model', configId: 'model', options: [{ value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }] }],
      updatedAt: 500,
    },
  ];
  const recordedCalls = [];
  const backend = {
    async list() { return [...sqliteStore]; },
    async record(toolId, protocol, selectors) {
      recordedCalls.push({ toolId, protocol, selectors });
      sqliteStore.unshift({ toolId, protocol, selectors, updatedAt: Date.now() });
      return true;
    },
    async importEntries(entries) {
      for (const entry of entries) {
        if (!sqliteStore.some((item) => item.toolId === entry.toolId && item.protocol === entry.protocol)) {
          sqliteStore.push(entry);
        }
      }
      return [...sqliteStore];
    },
  };

  setAcpConfigCatalogBackend(backend);
  try {
    const merged = await hydrateAcpConfigCatalog(backend, legacyStorage);
    assert.equal(merged.length, 3);
    assert.equal(legacyStorage.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY), null, 'legacy localStorage key must be cleared after migration');
    assert.equal(readAcpConfigCatalog('claude', 'auto')?.selectors[0].options[0].value, 'claude-sonnet-4-6');
    assert.ok(readAcpConfigCatalog('open_code', 'auto'));
    assert.ok(readAcpConfigCatalog('custom:team-bot', 'auto'));

    // Recording new selectors writes to SQLite backend, never back to legacyStorage.
    assert.equal(recordAcpConfigCatalog('custom:my-stdio', 'auto', optionsConfig, undefined, 900), true);
    assert.equal(recordedCalls.length, 1);
    assert.equal(recordedCalls[0].toolId, 'custom:my-stdio');
    assert.equal(legacyStorage.getItem(ACP_CONFIG_CATALOG_STORAGE_KEY), null, 'must never write back to localStorage');
  } finally {
    resetAcpConfigCatalogState();
  }
});
