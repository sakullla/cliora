import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access, readdir } from 'node:fs/promises';

const sources = [
  'src-tauri/src/accounts/context.rs', 'src-tauri/src/accounts/native.rs',
  'src-tauri/src/accounts/selection.rs', 'src-tauri/src/resources/plugins.rs',
  'src-tauri/src/resources/agents.rs', 'src-tauri/src/usage/providers.rs',
  'src-tauri/src/usage/official.rs', 'src-tauri/src/usage/scheduler.rs',
  'src/features/tools/PluginsWorkspace.tsx', 'src/features/tools/UsageQuota.tsx',
  'src/features/tools/AccountsPanel.tsx', 'src-tauri/src/native/configuration.rs',
  'src-tauri/src/adapters/configuration.rs', 'src/lib/configurationDraft.ts',
  'src-tauri/src/resources/memory.rs', 'src/features/sessions/SessionTerminal.tsx',
];
test('shared account, resource, quota and UI services do not dispatch on builtin IDs', async () => {
  for (const path of sources) {
    const source = (await readFile(path, 'utf8')).split('#[cfg(test)]')[0];
    assert.doesNotMatch(source, /(?:===?|!==?)\s*['"](?:codex|claude_code|grok|pi|open_code|glm|kimi|minimax|sub2api|newapi|zcode|qoder|kimi_code|deepseek|codebuddy|copilot|goose)['"]/, path);
    assert.doesNotMatch(source, /['"](?:codex|claude_code|grok|pi|open_code|glm|kimi|minimax|sub2api|newapi|zcode|qoder|kimi_code|deepseek|codebuddy|copilot|goose)['"]\s*=>/, path);
  }
  assert.doesNotMatch(await readFile('src-tauri/src/accounts/context.rs', 'utf8'), /['"](?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GROK_HOME|CODEX_HOME|PI_CODING_AGENT_DIR)['"]/, 'environment policy belongs to adapters');
  assert.doesNotMatch(await readFile('src/features/tools/AccountsPanel.tsx', 'utf8'), /adoptNativeCodexAccount/, 'native adoption dispatch must use the selected tool');
  const models = (await readFile('src-tauri/src/native/models.rs', 'utf8')).split('#[cfg(test)]')[0];
  assert.doesNotMatch(models, /['"](?:api\.deepseek\.com|open\.bigmodel\.cn|api\.z\.ai)['"]/, 'supplier-specific model routes belong to adapters');
});
test('adapter implementations have only the frontend and backend package roots', async () => {
  for (const legacy of ['src/features/tools/adapters', 'src-tauri/src/native/adapters', 'src-tauri/src/usage/providers']) {
    await assert.rejects(access(legacy), { code: 'ENOENT' });
  }
  for (const cli of ['codex', 'claude', 'grok', 'pi', 'opencode']) {
    await access(`src/adapters/${cli}/index.ts`);
    await access(`src-tauri/src/adapters/${cli}/accounts.rs`);
    await access(`src-tauri/src/adapters/${cli}/history.rs`);
  }
  // The five default-off additions ship backend adapters under the same
  // package root; they need no frontend package until custom controls exist.
  for (const cli of ['zcode', 'qoder_cn', 'kimi_code', 'deepseek', 'codebuddy']) {
    await access(`src-tauri/src/adapters/${cli}/mod.rs`);
  }
  // oh-my-pi (OMP) is an independent default-off CLI with both a backend
  // package and a frontend presentation package.
  await access('src-tauri/src/adapters/omp/mod.rs');
  await access('src/adapters/omp/index.ts');
  for (const cli of ['copilot', 'goose']) {
    for (const module of ['mod', 'settings', 'history', 'extensions']) {
      await access(`src-tauri/src/adapters/${cli}/${module}.rs`);
    }
    await access(`src/adapters/${cli}/index.ts`);
  }
});
test('CLI icons are declared by their adapters and load without the rest of the desktop', async () => {
  const folders = (await readdir('src/adapters', { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== 'providers').map((entry) => entry.name);
  const index = await readFile('src/adapters/icons.ts', 'utf8');
  for (const name of folders) {
    const icon = await readFile(`src/adapters/${name}/icon.ts`, 'utf8');
    const adapter = await readFile(`src/adapters/${name}/index.ts`, 'utf8');
    assert.equal(icon.match(/toolId: '(\w+)'/)?.[1], adapter.match(/\bid: '(\w+)'/)?.[1], `${name}: one id`);
    assert.match(adapter, /from '\.\/icon'/, `${name}: the adapter uses its icon.ts`);
    assert.ok(index.includes(`from './${name}/icon'`), `${name}: registered in icons.ts`);
    const imports = [...icon.matchAll(/^import (.+) from '([^']+)';$/gm)];
    for (const [, what, from] of imports) {
      assert.ok(from.startsWith('../../assets/tools/') || (what.startsWith('type ') && from === '../iconContract'), `${name}: ${from}`);
    }
  }
  for (const [, from] of index.matchAll(/ from '([^']+)'/g)) assert.match(from, /^\.\/(?:iconContract|\w+\/icon)$/);
  assert.doesNotMatch(index, /['"](?:codex|claude_code|grok|pi|opencode)['"]/, 'ids stay in the adapters');
  // The mobile app reads the declarations and has no list of its own.
  const mobileIcon = await readFile('mobile-app/src/components/ToolIcon.tsx', 'utf8');
  assert.match(mobileIcon, /from '@cliora\/adapters\/icons'/);
  assert.doesNotMatch(mobileIcon, /assets\/tools|claude|codex/);
});
