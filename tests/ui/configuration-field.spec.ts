import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { readFileSync } from 'node:fs';
import { rolldown } from 'rolldown';
import { setupConfigurationWorkspace } from './configuration-workspace-fixture';

async function compileCjs(input: string): Promise<string> {
  const bundle = await rolldown({
    input,
    external: (id) => id !== input && !id.endsWith(input),
  });
  try {
    const { output } = await bundle.generate({ format: 'cjs', exports: 'named' });
    return output[0].code;
  } finally {
    await bundle.close();
  }
}

test('Qoder settings edit and restore native values without a provider or credential chain', async ({ page }) => {
  await setupConfigurationWorkspace(page, 'qoder_cn');
  const openCurrentFile = async () => {
    await page.locator('[data-tools-actions]').getByRole('button', { name: '更多配置操作' }).click();
    await page.getByRole('menuitem', { name: '正在使用的文件', exact: true }).click();
  };
  await openCurrentFile();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '常用设置', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('button', { name: '连接与模型', exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('API 密钥', { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('list', { name: '连接顺序' })).toHaveCount(0);
  await expect(dialog.getByLabel('推理强度', { exact: true })).toHaveValue('future-effort');
  await expect(dialog.getByText('跟随原生默认，当前生效状态未知。')).toHaveCount(2);
  await dialog.getByLabel('模型', { exact: true }).fill('my-model');
  await dialog.getByLabel('默认权限模式', { exact: true }).selectOption('accept_edits');
  await dialog.getByLabel('界面语言', { exact: true }).selectOption('en');
  await dialog.getByLabel('项目自动记忆', { exact: true }).selectOption('启用');
  await dialog.getByLabel('用户自动记忆', { exact: true }).selectOption('停用');
  await dialog.getByLabel('项目自动记忆', { exact: true }).selectOption('');
  await expect(dialog.getByText('跟随原生默认，当前生效状态未知。')).toHaveCount(1);
  await dialog.getByRole('button', { name: '合并与来源', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: '合并配置预览' })).toContainText('my-model');
  await dialog.getByRole('button', { name: '保存到当前文件', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const settings = await page.evaluate(() => JSON.parse((window as any).configurationProtocol.disk.settings));
  expect(settings.model).toEqual({ name: 'my-model', reasoningEffort: 'future-effort' });
  expect(settings.autoMemoryEnabled).toBeUndefined();
  expect(settings.autoMemoryUserScopeEnabled).toBe(false);
  expect(settings.general.defaultPermissionMode).toBe('accept_edits');
  expect(settings.ui.language).toBe('en');
  expect(settings.customUserField).toEqual({ keep: true });
  await openCurrentFile();
  await expect(page.getByRole('dialog').getByLabel('模型', { exact: true })).toHaveValue('my-model');
});

// The component resolves copy through react-i18next; the fixture serves the
// real zh resources so assertions keep covering the shipped strings.
const reactI18next = `
  const zh = require('zh-common').default;
  const lookup = (key) => key.split('.').slice(1).reduce((node, part) => node && node[part], zh);
  module.exports = { useTranslation: () => ({ t: (key, options) => {
    const value = lookup(key);
    const text = typeof value === 'string' ? value : key;
    return text.replace(/{{(\\w+)}}/g, (match, name) => (options && options[name] != null ? String(options[name]) : match));
  } }) };
`;
let cachedSources: Promise<Record<string, string>> | null = null;
function loadSources(): Promise<Record<string, string>> {
  if (!cachedSources) {
    cachedSources = Promise.all([
      compileCjs('src/components/configuration/ConfigurationField.tsx'),
      compileCjs('src/i18n/locales/zh/common.ts'),
    ]).then(([component, zhCommon]) => ({
      react: readFileSync('node_modules/react/cjs/react.development.js', 'utf8'),
      'react-dom': readFileSync('node_modules/react-dom/cjs/react-dom.development.js', 'utf8'),
      'react-dom/client': readFileSync('node_modules/react-dom/cjs/react-dom-client.development.js', 'utf8'),
      scheduler: readFileSync('node_modules/scheduler/cjs/scheduler.development.js', 'utf8'),
      'react/jsx-runtime': readFileSync('node_modules/react/cjs/react-jsx-runtime.development.js', 'utf8'),
      'zh-common': zhCommon,
      'react-i18next': reactI18next,
      field: component,
    }));
  }
  return cachedSources;
}

async function mount(page: Page, lateFailure: boolean | 'enum' | 'enum-no-reset' | 'number' | 'number-late-projection' | 'info' | 'restore' | 'required') {
  const sources = await loadSources();
  await page.setContent('<div id="field-fixture"></div>');
  await page.evaluate(({ sources, lateFailure }) => {
    const cache: Record<string, { exports: unknown }> = {};
    const require = (name: string): any => {
      if (cache[name]) return cache[name].exports;
      const module = { exports: {} as Record<string, unknown> };
      cache[name] = module;
      // CSS module imports (e.g. './configuration.module.css') have no bundled
      // source in this fixture; hand the component an empty default export so
      // className lookups resolve to undefined instead of throwing.
      const source = sources[name as keyof typeof sources];
      if (source === undefined) module.exports = { default: {} };
      else new Function('module', 'exports', 'require', 'process', source)(module, module.exports, require, { env: { NODE_ENV: 'development' } });
      return module.exports;
    };
    const React = require('react');
    const { createRoot } = require('react-dom/client');
    const { ConfigurationField } = require('field');
    let attempts = 0;
    const state = window as unknown as { failOldRequest?: () => void; changedValues: unknown[]; resets: number; completeNumber: (() => void)[]; publishNumber: (() => void)[] };
    state.changedValues = []; state.resets = 0; state.completeNumber = []; state.publishNumber = [];
    const isNumber = lateFailure === 'number' || lateFailure === 'number-late-projection';
    const isEnum = lateFailure === 'enum' || lateFailure === 'enum-no-reset';
    const isInfo = lateFailure === 'info';
    const isRestore = lateFailure === 'restore';
    const isRequired = lateFailure === 'required';
    function Fixture() {
      const [value, setValue] = React.useState(isNumber ? 10 : isEnum ? 'high' : isInfo ? 1024 : null);
      const [valid, setValid] = React.useState(true);
      const [origin, setOrigin] = React.useState('unset');
      return React.createElement('div', null,
        React.createElement(ConfigurationField, {
          field: { id: isInfo ? 'maxTokens' : 'reasoning', label: isInfo ? '最大输出' : '推理', kind: isNumber || isInfo ? 'integer' : isEnum || isRestore ? 'enum' : isRequired ? 'string' : 'boolean', required: isRequired, advanced: false, choices: isEnum || isRestore ? ['low', 'high'] : [], minimum: isNumber || isInfo ? 1 : null, defaultSource: isInfo || isRestore ? '原生默认' : null, unavailableReason: null },
          value, onValidityChange: setValid,
          presentation: isInfo ? { unit: 'tokens', description: '最大输出令牌数。', nativeField: 'MAX_TOKENS', origin: 'explicit' } : isRestore ? { nativeField: 'REASONING', origin } : undefined,
          onReset: lateFailure === 'enum' || isRestore || isRequired ? async () => { state.resets += 1; setValue(null); if (isRestore) setOrigin('unset'); } : undefined,
          onChange: async (next: unknown) => {
            state.changedValues.push(next);
            if (isEnum || isRestore || isRequired) { setValue(next); return; }
            if (isNumber) { await new Promise<void>(resolve => { state.completeNumber.push(resolve); }); if (lateFailure === 'number-late-projection') state.publishNumber.push(() => setValue(next)); else setValue(next); return; }
            attempts += 1;
            if (attempts === 1) {
              if (lateFailure) await new Promise((_resolve, reject) => { state.failOldRequest = () => reject(new Error('较旧失败')); });
              else throw new Error('暂时失败');
            } else setValue(next);
          },
        }),
        isRestore ? React.createElement('button', { onClick: () => { setValue('low'); setOrigin('explicit'); } }, '设为显式') : null,
        React.createElement('button', { disabled: !valid }, '保存草稿'),
        React.createElement('button', { onClick: () => setValue(999) }, '外部原文变更'));
    }
    createRoot(document.getElementById('field-fixture')).render(React.createElement(Fixture));
  }, { sources, lateFailure });
}

test('恢复默认仅在字段偏离默认时出现，点击后走现有 reset 语义', async ({ page }) => {
  await mount(page, 'restore');
  await expect(page.getByRole('button', { name: '恢复默认' })).toHaveCount(0);
  await page.getByRole('button', { name: '设为显式' }).click();
  const restore = page.getByRole('button', { name: '恢复默认' });
  await expect(restore).toBeVisible();
  await restore.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { resets: number }).resets)).toBe(1);
  await expect(page.getByRole('combobox', { name: '推理' })).toHaveValue('');
  await expect(page.getByRole('button', { name: '恢复默认' })).toHaveCount(0);
});

