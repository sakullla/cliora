// A tauri command that is not async runs on the main thread. One wait there, for the database,
// the credential store, a file, a process or a lock held during such work, freezes the window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Every command that may stay synchronous, with the reason. A new one needs a reason here. */
const SYNCHRONOUS = {
  window_start_dragging: 'the window system accepts a drag only from the main thread, during the press',
  quit_app: 'ends the process; nothing may run after it',
  cancel_history_refresh: 'one atomic counter; must be seen by a refresh requested after it',
  get_history_scan_progress: 'copies three values; its lock is never held during work',
  cancel_portable_preview: 'drops one value; must not remove a preview requested after it',
  cancel_cli_maintenance: 'sets one flag; its lock is never held during work',
  cancel_workspace_scan: 'sets one flag; its lock is never held during work',
  create_usage_test: 'reserves an id in memory; its lock is never held during work',
  cancel_usage_test: 'sets one flag; its lock is never held during work',
  secret_broker_status: 'reads a value set once at startup',
  account_capabilities: 'built-in descriptors',
  usage_presets: 'built-in descriptors',
  usage_builtin_script: 'fills a built-in template',
  describe_configuration: 'built-in descriptors',
  analyze_skill_document: 'parses text the page already holds',
  merge_registered_native_edits: 'merges text the page already holds',
};

const WAITS = /\bwith_database\s*\(|\.database\s*\(|\bapp_database\s*\(|\bwith_(?:read_)?connection\s*\(|CredentialStore\b|\bkeyring\b|\bfs::|\bFile::|\bCommand::new|\bblock_on\s*\(|\bthread::sleep|\benabled_target\s*\(|\blist_targets\s*\(|\.workspace\b/;

function closing(text, open) {
  const pairs = { '(': ')', '{': '}' };
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === text[open]) depth++;
    else if (text[index] === pairs[text[open]] && --depth === 0) return index;
  }
  throw new Error('unbalanced source');
}

/** Comments and strings can hold brackets; blank them and keep the offsets. */
const code = source => source
  .replace(/r#"[\s\S]*?"#|"(?:\\[\s\S]|[^"\\])*"|\/\/[^\n]*|'(?:\\.|[^'\\\n])'/g, part => part.replace(/[^\n]/g, ' '));

export function commands(source) {
  const text = code(source);
  const found = [];
  for (const match of text.matchAll(/#\[(?:tauri::)?command\b([^\]]*)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([a-z ]+\))?\s+)?(async\s+)?fn\s+(\w+)/g)) {
    const parameters = text.indexOf('(', match.index + match[0].length);
    const open = text.indexOf('{', closing(text, parameters));
    let body = text.slice(open, closing(text, open) + 1);
    // Work handed to a blocking thread may wait.
    for (;;) {
      const call = /\b(?:\w+_)?blocking\s*\(/.exec(body);
      if (!call) break;
      const start = call.index + call[0].length - 1;
      body = `${body.slice(0, call.index)}BACKGROUND${body.slice(closing(body, start) + 1)}`;
    }
    found.push({ name: match[3], background: Boolean(match[2]) || /\basync\b/.test(match[1]), body });
  }
  return found;
}

function problems(list, allowed) {
  const result = [];
  for (const { name, background, body } of list) {
    if (!background && !Object.hasOwn(allowed, name)) result.push(`${name} runs on the main thread; make it async and use blocking()`);
    const wait = WAITS.exec(body);
    if (wait) result.push(`${name} waits (${wait[0].trim()}) on ${background ? 'an async worker' : 'the main thread'}; move it into blocking()`);
  }
  return result;
}

const rustFiles = folder => readdirSync(folder, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? rustFiles(join(folder, entry.name)) : entry.name.endsWith('.rs') ? [join(folder, entry.name)] : []);

test('no command waits on the main thread or on an async worker', () => {
  const all = rustFiles('src-tauri/src').flatMap(path => {
    const source = readFileSync(path, 'utf8');
    return source.includes('command') && source.includes('#[') ? commands(source) : [];
  });
  const registered = [...readFileSync('src-tauri/src/lib.rs', 'utf8').matchAll(/^\s+commands::(\w+),$/gm)].map(match => match[1]);
  const names = new Set(all.map(item => item.name));
  assert.ok(registered.length > 200);
  assert.deepEqual(registered.filter(name => !names.has(name)), [], 'registered commands this test did not find');
  assert.deepEqual(problems(all, SYNCHRONOUS), []);
  const synchronous = new Set(all.filter(item => !item.background).map(item => item.name));
  assert.deepEqual(Object.keys(SYNCHRONOUS).filter(name => !synchronous.has(name)), [], 'entries that are no longer synchronous');
});

test('the check finds a command that waits', () => {
  const found = source => problems(commands(source), { listed: 'reason' });
  assert.match(found('#[tauri::command]\npub fn save(app: AppHandle) { go() }')[0], /save runs on the main thread/);
  assert.match(found('#[tauri::command]\npub fn listed(state: State) { state.with_database(&app, |db| x(db)) }')[0], /listed waits/);
  assert.match(found('#[tauri::command]\npub async fn read(app: AppHandle) { let db = app.state().database(&app)?; blocking(move || x(db)).await }')[0], /async worker/);
  assert.deepEqual(found('#[tauri::command]\npub async fn good(app: AppHandle) { // with_database(\n database_blocking(&app, |db| f(db, ")")).await }'), []);
});

test('calls that overwrite the same state are queued by the page', () => {
  const native = readFileSync('src/lib/native.ts', 'utf8');
  const queued = {
    PREFERENCES: ['set_notification_settings', 'set_power_settings', 'set_remote_ssh_enabled', 'set_agent_teams_enabled', 'set_registered_managed_tools', 'set_managed_tools', 'set_tool_icon', 'set_theme', 'set_language'],
    'receiptKey(receipt.id)': ['save_remote_directory_receipt'],
    WEBDAV: ['set_webdav_enabled'],
    'draftKey(sessionId)': ['open_configuration_draft', 'cancel_configuration_draft'],
    'draftKey(draft.sessionId)': ['edit_configuration_draft', 'replace_configuration_text', 'update_configuration_draft', 'select_configuration_credential',
      'set_configuration_draft_secret', 'remove_configuration_draft_secret', 'cancel_configuration_requests', 'add_configuration_models'],
  };
  for (const [key, names] of Object.entries(queued)) for (const name of names) {
    const calls = native.split('\n').filter(line => line.includes(`'${name}'`));
    assert.equal(calls.length, 1, `${name} has one caller`);
    assert.ok(calls[0].includes(`inOrder(${key}, () => command<`), `${name} is not queued under ${key}`);
  }
  // Every command that returns the saved settings belongs to that queue.
  for (const line of native.split('\n').filter(line => line.includes('command<Bootstrap>('))) assert.match(line, /(?:inOrder|afterPending)\(PREFERENCES, /);
});
