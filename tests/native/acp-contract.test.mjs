// The ACP contract is written four times: the Rust host (src-tauri/src/acp), the
// TypeScript types and IPC wrapper (src/types/acp.ts, src/lib/native.ts), the browser
// mock (tests/ui/acpMock.ts) and the capture fixture (scripts/capture-workbench.mjs).
// This test reads all of them as source and fails when an event kind, a field name or
// a command name drifts in one place only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const rust = [
  ...['mod', 'access', 'client_fs', 'terminal', 'elicitation', 'prompt', 'files', 'history', 'worktree_diff', 'checkpoint', 'permission_rules', 'custom_agents', 'acp_registry']
    .map((name) => `src-tauri/src/acp/${name}.rs`),
  ...['timeline', 'capabilities', 'media', 'permission_profile', 'rule_types']
    .map((name) => `src-tauri/crates/cliora-acp-core/src/${name}.rs`),
].map(read).join('\n');
const commandsRs = read('src-tauri/src/commands.rs');
const libRs = read('src-tauri/src/lib.rs');
const typesTs = read('src/types/acp.ts');
const nativeTs = read('src/lib/native.ts');
const mockTs = read('tests/ui/acpMock.ts');
const captureMjs = read('scripts/capture-workbench.mjs');

const camel = (name) => name.replace(/_([a-z0-9])/g, (_, letter) => letter.toUpperCase());
const sorted = (values) => [...new Set(values)].sort();

/** The body between the brace that follows `start` and its matching close. */
function block(source, start) {
  const at = source.indexOf(start);
  assert.notEqual(at, -1, `missing ${start}`);
  const open = source.indexOf('{', at + start.length - 1);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error(`unbalanced ${start}`);
}

/** Keys written at the top level of an object literal or type body. */
function topLevelKeys(body) {
  const keys = [];
  let depth = 0;
  let quote = null;
  let token = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; token = ''; continue; }
    if (char === '/' && body[index + 1] === '/') { index = body.indexOf('\n', index); if (index < 0) break; token = ''; continue; }
    if (char === '/' && body[index + 1] === '*') { index = body.indexOf('*/', index) + 1; token = ''; continue; }
    if ('{[('.includes(char)) { depth += 1; token = ''; continue; }
    if ('}])'.includes(char)) { depth -= 1; token = ''; continue; }
    if (depth === 0 && /[A-Za-z0-9_]/.test(char)) { token += char; continue; }
    if (depth === 0 && (char === ':' || (char === '?' && body[index + 1] === ':')) && token) {
      const before = body.slice(0, index - token.length).trimEnd();
      if (!before.endsWith('.') && !before.endsWith('?')) keys.push(token);
    }
    // A shorthand property: `{ id, toolId: ... }`.
    if (depth === 0 && char === ',' && token) {
      const before = body.slice(0, index - token.length).trimEnd();
      if (before === '' || before.endsWith(',')) keys.push(token);
    }
    if (!/\s/.test(char)) token = '';
  }
  return sorted(keys);
}

/** Every serialized Rust struct: its camelCase field names. */
function rustStructs() {
  const structs = new Map();
  const pattern = /#\[derive\(([^)]*)\)\]\s*(?:#\[serde\(([^)]*)\)\]\s*)?pub struct (\w+) \{/g;
  for (const match of rust.matchAll(pattern)) {
    if (!match[1].includes('Serialize')) continue;
    assert.ok(match[2]?.includes('rename_all = "camelCase"'), `${match[3]} must serialize camelCase`);
    const body = block(rust, match[0]);
    const fields = [];
    const lines = body.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const field = lines[index].match(/^\s*pub (\w+):/);
      if (!field) continue;
      const attribute = lines[index - 1]?.match(/#\[serde\(rename = "(\w+)"\)\]/);
      // A skipped field never leaves the desktop, so the frontend has no type for it.
      if (/#\[serde\((?:flatten|skip)\)\]/.test(lines[index - 1] ?? '')) continue;
      fields.push(attribute ? attribute[1] : camel(field[1]));
    }
    structs.set(match[3], sorted(fields));
  }
  return structs;
}

/** A serialized Rust enum: variant name in camelCase → field names, or the wrapped struct. */
function rustEnum(name) {
  const body = block(rust, `pub enum ${name} {`);
  const variants = new Map();
  for (const line of body.split('\n')) {
    const struct = line.match(/^\s*(\w+) \{(.*)\},?\s*$/);
    if (struct) {
      variants.set(camel(struct[1].charAt(0).toLowerCase() + struct[1].slice(1)), sorted([...struct[2].matchAll(/(\w+):/g)].map((field) => camel(field[1]))));
      continue;
    }
    const wrapped = line.match(/^\s*(\w+)\((\w+)\),?\s*$/);
    if (wrapped) variants.set(wrapped[1].charAt(0).toLowerCase() + wrapped[1].slice(1), wrapped[2]);
  }
  return variants;
}

/** Every TypeScript object type alias: its keys. */
function tsObjectTypes() {
  const types = new Map();
  for (const match of typesTs.matchAll(/export type (\w+) = \{/g)) {
    types.set(match[1], topLevelKeys(block(typesTs, match[0])));
  }
  return types;
}

/** The members of a TypeScript union written one per line: `| { kind: 'x'; a: ...; b: ... }`. */
function tsUnion(name, tag) {
  const at = typesTs.indexOf(`export type ${name} =`);
  assert.notEqual(at, -1, `missing TS ${name}`);
  const end = typesTs.indexOf(';\n\n', at);
  const source = typesTs.slice(at, end === -1 ? undefined : end + 1);
  const members = new Map();
  for (const line of source.split('\n')) {
    const object = line.match(new RegExp(`^\\s*\\| \\{ ${tag}: '(\\w+)';?(.*)\\}\\s*;?\\s*$`));
    if (object) {
      members.set(object[1], sorted([...object[2].matchAll(/(\w+)\??:/g)].map((field) => field[1])));
      continue;
    }
    const wrapped = line.match(new RegExp(`^\\s*\\| \\(\\{ ${tag}: '(\\w+)' \\} & (\\w+)\\)`));
    if (wrapped) members.set(wrapped[1], wrapped[2]);
  }
  return members;
}

test('every serialized Rust struct has a TypeScript type with the same field names', () => {
  const structs = rustStructs();
  const types = tsObjectTypes();
  assert.ok(structs.size >= 20, `found only ${structs.size} Rust structs`);
  for (const [name, fields] of structs) {
    if (name === 'AcpEvent') {
      // The update is flattened into the event: only the envelope fields stay.
      assert.deepEqual(fields, ['seq', 'sessionId']);
      assert.match(typesTs, /export type AcpEvent = \{ sessionId: string; seq: number \} & AcpUpdate;/);
      continue;
    }
    assert.ok(types.has(name), `src/types/acp.ts lacks ${name}`);
    assert.deepEqual(types.get(name), fields, `${name} fields differ between Rust and TypeScript`);
  }
  // An agent-owned terminal is read-only in the view; both sides must carry the flag.
  assert.ok(structs.get('AcpTerminal').includes('agentOwned'), 'AcpTerminal lacks agentOwned in Rust');
  assert.ok(types.get('AcpTerminal').includes('agentOwned'), 'AcpTerminal lacks agentOwned in TypeScript');
  assert.match(block(typesTs, 'export type AcpTerminal = {'), /agentOwned: boolean;/);
  // A card naming a dropped terminal says its output was omitted; both sides carry the ids.
  assert.ok(structs.get('AcpSessionSnapshot').includes('omittedTerminalIds'), 'AcpSessionSnapshot lacks omittedTerminalIds in Rust');
  assert.match(block(typesTs, 'export type AcpSessionSnapshot = {'), /omittedTerminalIds: string\[\];/);
});

test('event kinds and their fields match between the Rust host and the TypeScript union', () => {
  const rustKinds = rustEnum('AcpUpdate');
  const tsKinds = tsUnion('AcpUpdate', 'kind');
  assert.deepEqual(sorted(tsKinds.keys()), sorted(rustKinds.keys()), 'event kinds differ');
  for (const [kind, fields] of rustKinds) assert.deepEqual(tsKinds.get(kind), fields, `event ${kind} fields differ`);
});

test('timeline item kinds and tool content types match', () => {
  const rustItems = rustEnum('AcpTimelineItem');
  const tsItems = tsUnion('AcpTimelineItem', 'kind');
  assert.deepEqual(sorted(tsItems.keys()), sorted(rustItems.keys()), 'timeline kinds differ');
  for (const [kind, struct] of rustItems) assert.equal(tsItems.get(kind), struct, `timeline ${kind} wraps another type`);
  // A wrapped struct must never carry the tag's own name as a field.
  const structs = rustStructs();
  for (const struct of rustItems.values()) assert.ok(!structs.get(struct).includes('kind'), `${struct} collides with the kind tag`);

  const rustContent = rustEnum('AcpToolContent');
  const tsContent = tsUnion('AcpToolContent', 'type');
  assert.deepEqual(sorted(tsContent.keys()), sorted(rustContent.keys()), 'tool content types differ');
  for (const [type, fields] of rustContent) assert.deepEqual(tsContent.get(type), fields, `tool content ${type} fields differ`);
});

test('the event channel and the legacy model id are the same constant on both sides', () => {
  assert.equal(rust.match(/pub const EVENT: &str = "([^"]+)"/)[1], nativeTs.match(/acpEventName = '([^']+)'/)[1]);
  assert.equal(rust.match(/LEGACY_MODEL_CONFIG_ID: &str = "([^"]+)"/)[1], typesTs.match(/ACP_LEGACY_MODEL_CONFIG = '([^']+)'/)[1]);
});

test('every ACP command exists in the host, its registration, the IPC wrapper, the mock and the capture fixture', () => {
  const isAcp = (name) => /(^|_)acp(_|$)/.test(name);
  const rustCommands = sorted([...commandsRs.matchAll(/#\[tauri::command\]\s*pub (?:async )?fn (\w+)\(/g)].map((match) => match[1]).filter(isAcp));
  const registered = sorted([...libRs.matchAll(/commands::(\w+),/g)].map((match) => match[1]).filter(isAcp));
  const wrapped = sorted([...nativeTs.matchAll(/command<[^>]*>\('(\w+)'/g)].map((match) => match[1]).filter(isAcp));
  const mocked = sorted([...mockTs.matchAll(/command === '(\w+)'/g)].map((match) => match[1]).filter(isAcp));
  const captured = sorted([...captureMjs.matchAll(/command === '(\w+)'/g)].map((match) => match[1]).filter(isAcp));
  assert.ok(rustCommands.includes('acp_set_mode') && rustCommands.includes('acp_set_config'), rustCommands.join(', '));
  for (const name of ['acp_respond_access', 'acp_revoke_grants', 'acp_kill_terminal', 'acp_authenticate', 'acp_respond_elicitation',
    'acp_list_files', 'acp_read_image', 'acp_read_workspace_image', 'acp_native_sessions', 'acp_delete_native_session',
    'acp_worktree_changes', 'acp_worktree_file_diff', 'acp_checkpoints', 'acp_preview_revert',
    'acp_revert_checkpoint', 'acp_review_file_diff', 'acp_revert_hunk', 'acp_undo_revert', 'acp_fork_session',
    'acp_export_markdown', 'acp_draft_attachments_get', 'acp_draft_attachments_set', 'acp_draft_attachments_delete',
    'acp_set_auto_approve', 'acp_set_permission_profile', 'acp_config_catalog_list', 'acp_config_catalog_record', 'acp_config_catalog_import',
    'acp_custom_agents_list', 'acp_custom_agents_enabled', 'acp_custom_agent_save', 'acp_custom_agent_delete', 'acp_custom_agent_store_secret',
    'acp_custom_agent_test', 'acp_start_custom_agent', 'acp_registry_sources', 'acp_registry_save_source', 'acp_registry_delete_source', 'acp_registry_fetch', 'acp_registry_install_agent',
    'acp_add_permission_rule', 'acp_permission_rules_list', 'acp_permission_rule_delete',
    'acp_force_stop']) assert.ok(rustCommands.includes(name), `missing ${name}`);
  assert.deepEqual(registered, rustCommands, 'lib.rs registration differs from commands.rs');
  assert.deepEqual(wrapped, rustCommands, 'src/lib/native.ts differs from commands.rs');
  assert.deepEqual(mocked, rustCommands, 'tests/ui/acpMock.ts differs from commands.rs');
  assert.deepEqual(captured, rustCommands, 'scripts/capture-workbench.mjs differs from commands.rs');

  // The wrapper sends exactly the arguments the command takes (Tauri camel-cases them).
  for (const name of rustCommands) {
    const signature = commandsRs.match(new RegExp(`pub (?:async )?fn ${name}\\(([^)]*)\\)`))[1];
    const params = sorted([...signature.matchAll(/(?:^|,)\s*(\w+):/g)].map((match) => camel(match[1].replace(/^_+/, ''))).filter((param) => !['app', 'state', 'window', 'operation'].includes(param)));
    const call = nativeTs.match(new RegExp(`command<[^>]*>\\('${name}'(?:, \\{ ([^}]*) \\})?\\)`));
    assert.ok(call, `native.ts does not call ${name}`);
    const sent = sorted((call[1] ?? '').split(',').map((part) => part.split(':')[0].trim()).filter(Boolean));
    assert.deepEqual(sent, params, `${name} arguments differ`);
  }
});

test('a prompt attachment has the same variants and fields on both sides', () => {
  const rustVariants = rustEnum('AcpAttachment');
  const at = typesTs.indexOf('export type AcpAttachment =');
  assert.notEqual(at, -1, 'missing TS AcpAttachment');
  const source = typesTs.slice(at, typesTs.indexOf(';\n\n', at) + 1);
  const tsVariants = new Map([...source.matchAll(/\| \{ type: '(\w+)';([^}]*)\}/g)]
    .map((match) => [match[1], sorted([...match[2].matchAll(/(\w+)\??:/g)].map((field) => field[1]))]));
  assert.deepEqual(sorted(tsVariants.keys()), sorted(rustVariants.keys()), 'attachment types differ');
  for (const [type, fields] of rustVariants) assert.deepEqual(tsVariants.get(type), fields, `attachment ${type} fields differ`);
});

test('a fork carries an optional first prompt and reports a start failure by code (ADR-4)', () => {
  // The prompt is read from the view only, so it is a Deserialize struct.
  const rustFields = sorted([...block(rust, 'pub struct AcpForkPrompt {').matchAll(/pub (\w+):/g)].map((match) => camel(match[1])));
  assert.deepEqual(rustFields, ['attachments', 'text']);
  assert.match(typesTs, /export type AcpForkPrompt = \{ text: string; attachments: AcpAttachment\[\] \};/);
  assert.match(commandsRs, /pub async fn acp_fork_session\([^)]*initial_prompt: Option<crate::acp::AcpForkPrompt>/);
  assert.match(nativeTs, /initialPrompt: AcpForkPrompt \| null = null\) =>\s*command<AcpSessionSnapshot>\('acp_fork_session'/);
  // The code the view reads to give the edit back is the one the command sets.
  const code = commandsRs.match(/const FORK_START_FAILED: &str = "([^"]+)"/)[1];
  assert.equal(code, 'acp_fork_start_failed');
  assert.ok(read('src/features/sessions/AcpConversation.tsx').includes(`'${code}'`), 'AcpConversation reads the start failure code');
  assert.ok(mockTs.includes(`code: '${code}'`), 'the mock rejects a start failure with the same code');
  // A timeline message says whether the agent named its id; omitted when it did not.
  assert.match(block(rust, 'pub struct AcpMessage {'), /#\[serde\(skip_serializing_if = "std::ops::Not::not"\)\]\s*pub protocol_bound: bool/);
  assert.match(block(typesTs, 'export type AcpMessage = {'), /protocolBound\?: boolean;/);
});

test('a refused fork prompt reports a stable code the view words in both languages', () => {
  const codes = [...rust.matchAll(/pub const FORK_PROMPT_\w+: &str = "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(sorted(codes), ['acp_fork_prompt_empty', 'acp_fork_prompt_too_long']);
  // The command keeps the code; the host never words it in one language.
  assert.match(commandsRs, /crate::acp::ForkError::Prompt\(code\) => \{\s*api\.code = code;/);
  assert.doesNotMatch(block(rust, 'pub(crate) fn fork_session_prepare('), /提示词/);
  const conversation = read('src/features/sessions/AcpConversation.tsx');
  const zh = read('src/i18n/locales/zh/sessions.ts');
  const en = read('src/i18n/locales/en/sessions.ts');
  for (const [code, key] of [['acp_fork_prompt_empty', 'acpForkPromptEmpty'], ['acp_fork_prompt_too_long', 'acpForkPromptTooLong']]) {
    assert.ok(conversation.includes(`'${code}' ? t('sessions.${key}')`), `the view maps ${code}`);
    assert.match(zh, new RegExp(`\\n  ${key}: '`), `zh lacks ${key}`);
    assert.match(en, new RegExp(`\\n  ${key}: '`), `en lacks ${key}`);
  }
  // A fork's first prompt is held to the conversation's limit, the same as a timeline message.
  assert.match(rust, /pub const MAX_PROMPT_CHARS: usize = timeline::MAX_MESSAGE_CHARS;/);
  assert.match(read('src-tauri/src/launch.rs'), /InteractionMode::Acp => crate::acp::MAX_PROMPT_CHARS,/);
});

test('a draft attachment has the same variants and fields on both sides (ADR-6)', () => {
  const drafts = read('src-tauri/src/acp/drafts.rs');
  const body = block(drafts, 'pub enum AcpDraftAttachment {');
  const rustVariants = new Map();
  for (const match of body.matchAll(/^    (\w+) \{([^}]*)\}/gm)) {
    rustVariants.set(match[1].toLowerCase(), sorted([...match[2].matchAll(/^\s*(\w+):/gm)].map((field) => camel(field[1]))));
  }
  assert.match(drafts, /#\[serde\(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase"\)\]\s*pub enum AcpDraftAttachment/);
  const at = typesTs.indexOf('export type AcpDraftAttachment =');
  assert.notEqual(at, -1, 'missing TS AcpDraftAttachment');
  const source = typesTs.slice(at, typesTs.indexOf(';\n', at) + 1);
  const tsVariants = new Map([...source.matchAll(/\| \{ type: '(\w+)';([^}]*)\}/g)]
    .map((match) => [match[1], sorted([...match[2].matchAll(/(\w+)\??:/g)].map((field) => field[1]))]));
  assert.deepEqual(sorted(tsVariants.keys()), ['file', 'image']);
  assert.deepEqual(sorted(rustVariants.keys()), ['file', 'image']);
  for (const [type, fields] of rustVariants) assert.deepEqual(tsVariants.get(type), fields, `draft attachment ${type} fields differ`);
  // The rows are local: the key prefix is the one the export and sync tests exclude.
  assert.match(drafts, /pub const KEY_PREFIX: &str = "acp_draft_attachments_v1:";/);
  assert.match(drafts, /pub const MAX_BYTES: usize = 24 \* 1024 \* 1024;/);
});

test('the keep-awake preference and its command match on both sides, and the host reports every state (ADR-8)', () => {
  const domainRs = read('src-tauri/crates/cliora-core/src/domain.rs');
  const domainTs = read('src/types/domain.ts');
  // Stored with the preferences, on unless saved off.
  assert.match(block(domainRs, 'pub struct Preferences {'), /pub keep_awake_while_generating: bool,/);
  assert.match(block(domainRs, 'struct PreferencesWire {'), /#\[serde\(default = "default_true"\)\]\s*keep_awake_while_generating: bool,/);
  assert.match(block(domainTs, 'export type Preferences = {'), /keep_awake_while_generating\?: boolean;/);
  // One command, registered and wrapped with the argument it takes.
  assert.match(commandsRs, /#\[tauri::command\]\s*pub async fn set_power_settings\(\s*app: AppHandle,\s*keep_awake_while_generating: bool,\s*\)/);
  assert.match(commandsRs, /crate::power::apply_settings\(&app\);/);
  assert.match(libRs, /commands::set_power_settings,/);
  assert.match(nativeTs, /setPowerSettings: \(keepAwakeWhileGenerating: boolean\) => inOrder\(PREFERENCES, \(\) => command<Bootstrap>\('set_power_settings', \{ keepAwakeWhileGenerating \}\)\)/);
  assert.ok(mockTs.includes(`command === 'set_power_settings'`), 'the mock answers set_power_settings');
  // Every published state reaches the hold, and a removed session leaves it.
  assert.match(block(rust, 'fn emit(event: AcpEvent) {'), /report_power\(&event\);/);
  assert.match(block(rust, 'pub(crate) fn detach(id: &str) {'), /crate::power::forget\(id\);/);
});

test('auto-approval switches while running and "always allow" rules stay local and host-decided (ADR-9)', () => {
  const rules = read('src-tauri/src/acp/permission_rules.rs');
  const database = read('src-tauri/crates/cliora-storage/src/database.rs');
  // Migration 42 creates the table and no sync trigger: rules never leave this machine.
  const latestVersion = Number(database.match(/pub(?:\(crate\))? const LATEST_VERSION: u32 = (\d+);/)?.[1]);
  assert.ok(Number.isInteger(latestVersion) && latestVersion >= 42, `expected LATEST_VERSION >= 42, got ${latestVersion}`);
  const migration = database.slice(database.indexOf('if version < 42 {'), database.indexOf('PRAGMA user_version = 42;'));
  assert.match(migration, /CREATE TABLE IF NOT EXISTS acp_permission_rules \(/);
  for (const column of ['id TEXT PRIMARY KEY', 'project_key TEXT NOT NULL', 'tool_id TEXT NOT NULL', 'tool_kind TEXT NOT NULL', 'command_prefix TEXT', 'label TEXT NOT NULL', 'created_at INTEGER NOT NULL']) {
    assert.ok(migration.includes(column), `missing column ${column}`);
  }
  assert.doesNotMatch(migration, /TRIGGER|sync_outbox/);
  assert.doesNotMatch(database, /TRIGGER[^;]*acp_permission_rules/);
  // The switch is derived from the registry's YOLO form, never from a CLI id.
  assert.match(read('src-tauri/src/adapters/contract.rs'), /pub fn toggles_at_runtime\(self\) -> bool \{\s*matches!\(self, Self::Client\)/);
  assert.match(block(rust, 'fn auto_approve_toggle(spec: &AcpStart) -> bool {'), /toggles_at_runtime\(\)/);
  assert.doesNotMatch(block(rust, 'fn auto_approve_toggle(spec: &AcpStart) -> bool {'), /"(claude|codex|kimi)/);
  // The snapshot carries both fields on both sides.
  assert.match(block(typesTs, 'export type AcpSessionSnapshot = {'), /autoApprove\?: boolean;[\s\S]*autoApproveToggle\?: boolean;/);
  // The host matches tiered permission profiles before saved rules and before a card; out-of-directory access never reads saved rules.
  const open = block(rust, 'fn open_permission(&self, id: Value, params: Value) {');
  assert.ok(open.indexOf('permission_profile::evaluate(') < open.indexOf('permission_rules::lookup('), 'rules come after permission profile evaluation');
  assert.ok(open.indexOf('permission_rules::lookup(') < open.indexOf('timeline.set_permission('), 'rules come before the card');
  assert.match(open, /"rule_allowed"/);
  assert.match(open, /"profile_allowed"/);
  assert.doesNotMatch(read('src-tauri/src/acp/access.rs'), /permission_rules/);
  // The candidate rides on the card; the notice names its rule or profile.
  assert.match(block(typesTs, 'export type AcpPermissionRequest = {'), /ruleCandidate\?: AcpRuleCandidate;/);
  assert.match(block(typesTs, 'export type AcpNotice = {'), /rule\?: AcpRuleBasis;/);
  assert.match(block(typesTs, 'export type AcpNotice = {'), /profile\?: AcpProfileBasis;/);
  assert.match(block(typesTs, 'export type AcpToolCall = {'), /autoAllowed\?: AcpProfileBasis \| null;/);
  assert.match(rules, /pub const RULE_KINDS: &\[&str\] = &\["execute", "read", "edit", "delete", "move", "search", "fetch"\];/);
  // The view renders all auto-approval codes with the same row.
  const model = read('src/features/sessions/acp/timelineModel.ts');
  assert.match(model, /return code === 'yolo_allowed' \|\| code === 'rule_allowed' \|\| code === 'profile_allowed';/);
});

test('window_start_dragging is registered across Rust, TS, mock and capture fixture (ADR-11)', () => {
  assert.match(commandsRs, /#\[tauri::command\]\s*pub fn window_start_dragging\(\s*window: tauri::WebviewWindow,?\s*\)/);
  assert.match(libRs, /commands::window_start_dragging,/);
  assert.match(nativeTs, /startWindowDragging: \(\) => command<void>\('window_start_dragging'\)/);
  assert.ok(mockTs.includes(`command === 'window_start_dragging'`), 'the mock answers window_start_dragging');
  assert.ok(captureMjs.includes(`command === 'window_start_dragging'`), 'the capture fixture answers window_start_dragging');
});

test('acp_force_stop and stoppingSince stay synchronized across host, TS, store, composer and remote owner (ADR-12)', () => {
  assert.ok(rustStructs().get('AcpSessionSnapshot').includes('stoppingSince'), 'Rust AcpSessionSnapshot lacks stopping_since');
  assert.ok(rustStructs().get('AcpStatus').includes('stoppingSince'), 'Rust AcpStatus lacks stopping_since');
  assert.match(block(typesTs, 'export type AcpSessionSnapshot = {'), /stoppingSince\?: number \| null;/);
  assert.match(block(typesTs, 'export type AcpStatus = {'), /stoppingSince\?: number \| null;/);
  assert.match(commandsRs, /#\[tauri::command\]\s*pub async fn acp_force_stop\(session_id: String, turn_id: Option<String>\)/);
  assert.match(libRs, /commands::acp_force_stop,/);
  assert.match(nativeTs, /forceStop: \(sessionId: string, turnId\?: string\) => command<void>\('acp_force_stop', \{ sessionId, turnId \}\)/);
  assert.match(read('src/features/sessions/acp/AcpComposer.tsx'), /export const FORCE_STOP_DELAY_MS = 6000;/);
  assert.match(read('src/features/sessions/acp/AcpComposer.tsx'), /data-variant="force-stop"/);
  assert.match(read('remote-agent/src/acp_owner.py'), /elif method == "_cliora\/force_stop" and self\.live:/);
  assert.match(rust, /"_cliora\/force_stop"/);
  assert.match(rust, /"force_stopped"/);
});

test('the launch request carries resumeNativeId in Rust and TypeScript', () => {
  const launchRs = read('src-tauri/src/launch.rs');
  const launchTs = read('src/types/launch.ts');
  assert.match(block(launchRs, 'pub struct LaunchEnvelope {'), /pub resume_native_id: Option<String>/);
  assert.match(launchTs, /resumeNativeId\?: string \| null/);
});

test('the launch request carries the ACP version preference and session environment', () => {
  const launchRs = read('src-tauri/src/launch.rs');
  const launchTs = read('src/types/launch.ts');
  const envelope = block(launchRs, 'pub struct LaunchEnvelope {');
  for (const field of ['protocol', 'additional_directories', 'system_prompt', 'mcp_servers']) {
    assert.match(envelope, new RegExp(`pub ${field}:`), `LaunchEnvelope lacks ${field}`);
    assert.match(launchTs, new RegExp(`${camel(field)}\\?:`), `LaunchRequest lacks ${camel(field)}`);
  }
  // A conversation plan keeps them for the host and the restore record.
  const plan = block(launchRs, 'pub struct LaunchPlan {');
  assert.match(plan, /pub protocol: crate::acp::ProtocolPreference/);
  assert.match(plan, /pub session_environment: crate::acp::SessionEnvironment/);
  // A restored conversation re-applies the version and the environment it started with.
  const saved = block(read('src-tauri/src/workbench_restore.rs'), 'pub struct SavedSession {');
  assert.match(saved, /pub protocol: crate::acp::ProtocolPreference/);
  assert.match(saved, /pub additional_directories: Vec<String>/);
  assert.match(saved, /pub system_prompt: Option<crate::acp::SystemPromptSpec>/);
  // A restore record keeps MCP identity only: the values live nowhere.
  assert.match(saved, /pub mcp_servers: Vec<SavedMcpServer>/);
  const savedServer = block(read('src-tauri/src/workbench_restore.rs'), 'pub struct SavedMcpServer {');
  assert.doesNotMatch(savedServer, /pub (environment|headers):/, 'SavedMcpServer 不得保留值字段');
  assert.match(savedServer, /pub credentials_omitted: bool/);
});

test('every protocol revision is encoded in its own module and never in shared code', () => {
  const v1 = read('src-tauri/crates/cliora-acp-core/src/protocol/v1.rs');
  const v2 = read('src-tauri/crates/cliora-acp-core/src/protocol/v2.rs');
  assert.match(v1, /pub fn initialize\(services: &crate::(?:acp::)?AcpClientServices\)/);
  assert.match(v1, /"session\/load"|fn session_load/);
  assert.match(read('src-tauri/crates/cliora-acp-core/src/protocol/mod.rs'), /"sse"/);
  assert.match(v2, /"protocolVersion": WireVersion::V2\.number\(\)/);
  // v2 removed session/load and the client file-system/terminal services.
  assert.doesNotMatch(v2, /fn session_load/);
  assert.doesNotMatch(v2, /"session\/load"/);
  assert.doesNotMatch(v2, /"fs"\s*:/);
  assert.doesNotMatch(v2, /"terminal"\s*:\s*true/);
  // Official v2 shapes, not a local invention.
  assert.match(v2, /fn session_resume\([^)]*replay: bool/);
  assert.match(v2, /"replayFrom"\] = json!\(\{ "type": "start" \}\)/, '省略即不回放，整段回放发 {type:start}');
  assert.match(v2, /"auth": \{ "terminal": \{\} \}/);
  assert.match(v2, /"elicitation": \{ "form": \{\}, "url": \{\} \}/);
  assert.match(v2, /fn session_fork\(/);
  assert.match(v1, /fn session_fork\(/);
  assert.doesNotMatch(v2, /"subagents"\s*:/);
  // Prompt capabilities come from capabilities.session.prompt.
  assert.match(v2, /let prompt_marks = session\.get\("prompt"\)/);
  assert.match(v2, /marker\(&prompt_marks, &\["image"\]\)/);
  assert.match(v2, /"configId"/);
  assert.match(v2, /\{groupId, name, options\}/);
  assert.match(v2, /if kind == "boolean" \{ "boolean" \} else \{ "id" \}/);
  // The session environment is gated by each declaration the agent publishes.
  assert.match(v2, /marker\(&session, &\["mcp", "stdio"\]\)/);
  assert.match(v2, /marker\(&session, &\["mcp", "http"\]\)/);
  assert.match(v2, /marker\(&session, &\["additionalDirectories"\]\)/);
  assert.match(v2, /session\.get\("systemPrompt"\)/);
  // The shared file publishes the official system prompt frame and the version
  // type the host and UI read.
  const shared = read('src-tauri/crates/cliora-acp-core/src/protocol/mod.rs');
  assert.match(shared, /"content": \[\{ "type": "text", "text": prompt\.text\.trim\(\) \}\]/);
  assert.match(shared, /pub struct AcpConnectionDescriptor/);
  assert.match(shared, /VERSION_REJECTED_CODE: i64 = -32022/);
});

test('the mock and the capture fixture build snapshots with exactly the host fields', () => {
  const fields = tsObjectTypes().get('AcpSessionSnapshot');
  assert.deepEqual(fields, rustStructs().get('AcpSessionSnapshot'));
  const factory = mockTs.slice(mockTs.indexOf('export function snapshot('));
  assert.deepEqual(topLevelKeys(block(factory, 'return {')).concat('id').sort(), fields, 'acpMock snapshot() differs');
  const launched = mockTs.slice(mockTs.indexOf('const snapshot: Snapshot = {'));
  assert.deepEqual(topLevelKeys(block(launched, 'const snapshot: Snapshot = {')), fields, 'acpMock launch snapshot differs');
  const fixture = captureMjs.slice(captureMjs.indexOf('const acpFixture = acpMode ? [{'));
  assert.deepEqual(topLevelKeys(block(fixture, '[{')), fields, 'capture-workbench ACP fixture differs');
});

test('applyAcpEvent folds suggestions updates onto snapshot.suggestions', async () => {
  const { applyAcpEvent } = await import('../../src/features/sessions/acpSession.ts');
  const base = applyAcpEvent(undefined, {
    sessionId: 's1',
    seq: 1,
    kind: 'snapshot',
    snapshot: { id: 's1', seq: 1, state: 'ready', timeline: [], suggestions: [] },
  });
  const next = applyAcpEvent(base, {
    sessionId: 's1',
    seq: 2,
    kind: 'suggestions',
    suggestions: [{ label: 'Run tests', prompt: 'Please run unit tests' }],
  });
  assert.deepEqual(next.snapshot.suggestions, [{ label: 'Run tests', prompt: 'Please run unit tests' }]);
  const cleared = applyAcpEvent(next, { sessionId: 's1', seq: 3, kind: 'suggestions', suggestions: [] });
  assert.deepEqual(cleared.snapshot.suggestions, []);
});

test('SQLite v44 persists local-only acp_turn_checkpoints and worktree hunk / candidate diff commands stay synchronized', () => {
  const database = read('src-tauri/crates/cliora-storage/src/database.rs');
  const latestVersion = Number(database.match(/pub(?:\(crate\))? const LATEST_VERSION: u32 = (\d+);/)?.[1]);
  assert.ok(Number.isInteger(latestVersion) && latestVersion >= 44, `expected LATEST_VERSION >= 44, got ${latestVersion}`);
  const migration44 = database.slice(database.indexOf('if version < 44 {'), database.indexOf('PRAGMA user_version = 44;'));
  assert.match(migration44, /CREATE TABLE IF NOT EXISTS acp_turn_checkpoints \(/);
  for (const col of ['session_id TEXT NOT NULL', 'native_session_id TEXT', 'directory TEXT NOT NULL', 'turn_id TEXT NOT NULL', 'before_tree_oid TEXT NOT NULL', 'after_tree_oid TEXT', 'changed_paths_json TEXT NOT NULL']) {
    assert.ok(migration44.includes(col), `v44 missing column ${col}`);
  }
  assert.doesNotMatch(migration44.replace(/\/\/[^\n]*/g, ''), /TRIGGER|sync_outbox/);
  assert.match(database, /if target_version < 44 \{\s*conn\.execute_batch\("DROP TABLE IF EXISTS acp_turn_checkpoints;"\)\?;/);

  // AcpReviewScope supports worktree and unavailable reasons include checkpoint_gc.
  assert.match(typesTs, /export type AcpReviewScope = 'turn' \| 'all' \| 'worktree';/);
  assert.match(typesTs, /'checkpoint_gc'/);
  assert.ok(tsObjectTypes().has('GitHunkActionResult'), 'src/types/acp.ts lacks GitHunkActionResult');

  // Worktree hunk stage/unstage and directory/candidate diff commands are wired across Rust, TS, and acpMock.
  for (const name of ['workspace_git_file_diff', 'workspace_compare_file_diff', 'git_delivery_stage_hunk', 'git_delivery_unstage_hunk']) {
    assert.match(commandsRs, new RegExp(`#\\[tauri::command\\]\\s*pub async fn ${name}\\(`), `commands.rs missing ${name}`);
    assert.match(libRs, new RegExp(`commands::${name},`), `lib.rs missing ${name}`);
    assert.match(nativeTs, new RegExp(`command<[^>]*>\\('${name}'`), `native.ts missing ${name}`);
    assert.ok(mockTs.includes(`'${name}'`), `acpMock.ts missing ${name}`);
  }
});
