import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hasPromptTemplateVariables,
  hasSecretReferences,
  initialTemplateValues,
  isReservedTemplateVariable,
  parsePromptTemplateVariables,
  preparePromptTemplate,
  renderPromptTemplate,
} from '../../src/features/prompts/promptTemplate.ts';
import { maskPlainSecrets } from '../../src/features/prompts/plainSecrets.ts';

test('ordinary names cannot collide with object properties and large repeated values are checked before expansion', () => {
  const prepared = preparePromptTemplate('{{__proto__:alpha}} {{constructor:beta}} {{toString:gamma}}');
  const values = initialTemplateValues(prepared.variables);
  assert.deepEqual(Object.keys(values), ['__proto__', 'constructor', 'toString']);
  assert.equal(prepared.preview(values), 'alpha beta gamma');
  const many = preparePromptTemplate('{{repo}}'.repeat(1000));
  assert.equal(many.preview({ repo: '库'.repeat(334) }), null);
  assert.equal(many.preview({ repo: '库'.repeat(333) }).length, 333000);
  assert.equal(many.preview({ repo: 'ok' }), 'ok'.repeat(1000));
});

test('parsePromptTemplateVariables parses {{var}} and {{var:default}} including Chinese, digits, underscore and hyphen', () => {
  const body = '请检查 {{模块名:auth}} 在 {{env_v2-name}} 下的变更，服务地址 {{endpoint:https://api.example.com:8443/v1}}，并复用 {{模块名}}。';
  const vars = parsePromptTemplateVariables(body);
  assert.deepEqual(vars, [
    { name: '模块名', defaultValue: 'auth', hasDefault: true, count: 2 },
    { name: 'env_v2-name', defaultValue: '', hasDefault: false, count: 1 },
    { name: 'endpoint', defaultValue: 'https://api.example.com:8443/v1', hasDefault: true, count: 1 },
  ]);
  assert.equal(hasPromptTemplateVariables(body), true);
  assert.deepEqual(initialTemplateValues(vars), {
    模块名: 'auth',
    'env_v2-name': '',
    endpoint: 'https://api.example.com:8443/v1',
  });
});

test('strictly excludes {{cliora-secret:...}} namespace and preserves secret references verbatim', () => {
  const secretRef = '{{cliora-secret:11111111-1111-4111-8111-111111111111}}';
  const urnRef = '{{CLIORA-SECRET:urn:uuid:22222222-2222-4222-8222-222222222222}}';
  const template = `请检查 {{模块名:auth}} 的变更，并使用 ${secretRef} 与 ${urnRef}`;

  assert.equal(isReservedTemplateVariable('cliora-secret'), true);
  assert.equal(isReservedTemplateVariable('CLIORA-SECRET'), true);
  assert.equal(isReservedTemplateVariable('cliora-secret-extra'), true);
  assert.equal(isReservedTemplateVariable('模块名'), false);

  const vars = parsePromptTemplateVariables(template);
  assert.deepEqual(vars, [{ name: '模块名', defaultValue: 'auth', hasDefault: true, count: 1 }]);
  assert.equal(hasSecretReferences(template), true);

  // Even if caller passes a cliora-secret key in values, it must never overwrite secret references.
  const rendered = renderPromptTemplate(template, {
    模块名: 'billing',
    'cliora-secret': 'LEAKED',
  });
  assert.equal(rendered, `请检查 billing 的变更，并使用 ${secretRef} 与 ${urnRef}`);

  // Template with only secret references has zero ordinary variables (no dialog needed).
  const secretOnly = `使用凭据 ${secretRef} 执行巡检`;
  assert.equal(hasPromptTemplateVariables(secretOnly), false);
  assert.deepEqual(parsePromptTemplateVariables(secretOnly), []);
  assert.equal(renderPromptTemplate(secretOnly, {}), secretOnly);
});

test('renderPromptTemplate handles defaults, duplicate variables, special replacement tokens, and leaves original untouched', () => {
  const original = 'Target {{module}} then verify {{module:payments}} with price {{amount:$10}} and empty {{note:}}.';
  const snapshot = original;
  const vars = parsePromptTemplateVariables(original);
  // Later default is inherited when first occurrence had no default.
  assert.equal(vars[0].name, 'module');
  assert.equal(vars[0].defaultValue, 'payments');
  assert.equal(vars[0].hasDefault, true);
  assert.equal(vars[0].count, 2);

  // Special `$&` / `$$` / `$1` sequences in user values must be inserted literally.
  const rendered = renderPromptTemplate(original, {
    module: '$&$$1_core',
    amount: '$99.00',
    note: 'ok',
  });
  assert.equal(rendered, 'Target $&$$1_core then verify $&$$1_core with price $99.00 and empty ok.');

  // Omitted keys fall back to defaults.
  const defaultRendered = renderPromptTemplate(original, {});
  assert.equal(defaultRendered, 'Target payments then verify payments with price $10 and empty .');

  // Original string is never mutated.
  assert.equal(original, snapshot);
});

test('ignores malformed placeholders, whitespace variable names, and multiline braces', () => {
  const text = 'Keep {{not a var}}, {{unclosed, {{multi\nline}}, {{}} and plain braces {foo}.';
  assert.equal(hasPromptTemplateVariables(text), false);
  assert.deepEqual(parsePromptTemplateVariables(text), []);
  assert.equal(renderPromptTemplate(text, { foo: 'bar' }), text);
});

test('plainSecrets heuristic detects plaintext secrets in filled template values while ignoring secret references', () => {
  const template = 'Connect with password={{pwd}} and {{cliora-secret:11111111-1111-4111-8111-111111111111}}';
  const safeRendered = renderPromptTemplate(template, { pwd: '{{cliora-secret:33333333-3333-4333-8333-333333333333}}' });
  assert.equal(maskPlainSecrets(safeRendered).count, 0);

  const unsafeRendered = renderPromptTemplate(template, { pwd: 'SuperSecretPass123' });
  assert.equal(maskPlainSecrets(unsafeRendered).count, 1);
});
