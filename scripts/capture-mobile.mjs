/*
 * Pictures of every screen of the mobile app, from synthetic data, with three checks per picture: horizontal
 * overflow, filled primary buttons (at most one) and touch targets below 44px.
 *
 *   npm run build:mobile && node scripts/capture-mobile.mjs
 *   node scripts/capture-mobile.mjs --dist <build> --out <folder> --size all --theme all --locale all
 *   node scripts/capture-mobile.mjs --compare <folder of an earlier run>
 *
 * `--strict` also fails on scenes that could not be drawn; without it a build that lacks a control may skip them.
 *
 * It is Chromium with a simulated desktop: not evidence for iOS, Android or a real keyboard.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { createHarness } from '../tests/ui/mobile/harness.ts';
import { serveMobileDist } from '../tests/ui/mobile/server.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const NOW = 1765600300_000;
const PHONES = ['360x640', '390x844', '430x932'];
const WIDE = ['900x800', '1280x800'];

const { values: args } = parseArgs({
  options: {
    dist: { type: 'string', default: process.env.CLIORA_MOBILE_DIST_DIR || path.join(root, 'mobile-app/dist') },
    out: { type: 'string', default: process.env.CLIORA_CAPTURE_OUT || path.join(root, 'docs/verification/mobile-ui') },
    size: { type: 'string', default: '390x844' },
    theme: { type: 'string', default: 'light' },
    locale: { type: 'string', default: 'zh' },
    only: { type: 'string' },
    compare: { type: 'string' },
    strict: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
  },
});

const CLI = { toolId: 'claude_code' };
const quiet = { ...CLI, pendingMode: 'none' };
const usageTotals = (volume, sessions = Math.ceil(volume / 24)) => ({
  input: volume * 3200, output: volume * 1260, cacheRead: volume * 3460, cacheWrite: volume * 80,
  requests: volume, sessions, total: volume * 8000, cost: volume * 0.04, unpricedTokens: 0,
});
const usageScene = {
  ...quiet,
  rpcResults: {
    overview_usage_report: { kind: 'overview_usage_report', payload: {
      synced_at: NOW / 1000,
      report: {
        currency: 'USD', bucket: 'day', totals: usageTotals(205, 14),
        byTool: [['claude_code', 'Claude Code', 125], ['codex', 'Codex', 80]]
          .map(([toolId, label, n]) => ({ key: toolId, toolId, label, totals: usageTotals(n) })),
        byModel: [['alpha', 'Atlas', 95], ['beta', 'Orbit', 80], ['gamma', 'Cedar', 30]]
          .map(([key, label, n]) => ({ key, label, totals: usageTotals(n) })),
        byProject: [{ key: 'demo', label: 'notes-api', totals: usageTotals(205, 14) }],
        timeline: [5, 24, 13, 32, 61, 21, 49].map((n, i) => ({
          start: NOW - (6 - i) * 86400000, end: NOW - (5 - i) * 86400000, totals: usageTotals(n),
        })),
      },
    } },
  },
};
const openUsage = async ui => {
  await ui.path('home-more-btn', 'home-more-btn-overview');
  await ui.see('overview-trend');
};
/** Results that came while nobody looked, on both computers. */
const finishSome = async (ui) => {
  await ui.see('conversation-row-acp-extra-2');
  await ui.page.evaluate(() => {
    const { finishReply } = window.__MOBILE_TEST__;
    finishReply('acp-extra-2', { text: 'Done.' });
    finishReply('acp-extra-5', { outcome: 'failed' });
    finishReply('acp-extra-1', { text: 'Done.', hostId: 'host-macmini' });
  });
  await ui.see('unread-dot');
};
const twoComputers = { ...quiet, extraSessions: 6, hostBSessions: 5, hostBPermission: 'control' };
const showAll = async (ui) => {
  await ui.path('host-switcher-pill', 'host-switch-all');
  await ui.see('conversation-row-host-macmini-acp-extra-1');
};
const busyHome = { ...CLI, extraSessions: 19, extraWaiting: 1 };
const launcher = { ...quiet, includeRemoteAndWorktree: true, allowPersistentRules: true };
const manyProjects = {
  launch_catalog: { kind: 'launch_catalog', payload: {
    generated_at: NOW / 1000,
    projects: ['atlas-web', 'notes-api', 'pixel-tools', 'home-server', 'notes-api', 'field-guide', 'tiny-parser', 'photo-index',
      'weather-station', 'recipe-book', 'map-tiles', 'chess-clock'].map((name, i) => ({
      id: `p-${i}`, name, path: i === 4 ? '/srv/archive/2024/customers/notes-api' : `/srv/project/${name}`,
      available: name !== 'map-tiles', preferredTool: null, lastOpened: NOW / 1000 - i * 86400, worktrees: [],
    })),
    workspaces: [], presets: [], remote_targets: [], home_directory: '/srv/project',
    adapters: [['claude_code', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode'], ['kimi_code', 'Kimi Code']]
      .map(([id, name]) => ({ id, name, installed: true, acpSupported: true, yoloSupported: true })),
  } },
};
const withArchive = { ...quiet, extraSessions: 6, snapshot: { archived: true } };
const changedLines = Array.from({ length: 60 }, (_, i) => `    let value_${i} = compute(${i});`);
const changedTo = changedLines.map((line, i) => (i === 4 ? '    let value_4 = compute_with_policy(4, &policy).unwrap_or_default();' : i === 40 ? '    verify_signature(&token)?;' : line));
const changesReview = {
  ...quiet, allowPersistentRules: true,
  rpcResults: {
    acp_get_worktree_diff: { kind: 'acp_worktree_diff', payload: { diff: {
      available: true, reason: null, branch: 'feat/authz', truncated: false,
      files: [['README.md', 'modify', 6, 2], ['docs/authorization.md', 'untracked', 48, 0], ['src/api/session.rs', 'modify', 22, 9],
        ['src/authz.rs', 'modify', 2, 2], ['src/legacy/token_check.rs', 'delete', 0, 131],
        ['src/policy/role_based_access_control_evaluator.rs', 'modify', 120, 45], ['src/config.rs', 'rename', 2, 2]]
        .map(([file, status, additions, deletions]) => ({ path: file, oldPath: status === 'rename' ? 'src/env.rs' : null, status, staged: false, unstaged: true, additions, deletions })),
    } } },
    acp_get_worktree_file_diff: { kind: 'acp_worktree_file_diff', payload: {
      diff: { path: 'src/authz.rs', oldPath: null, change: 'modify', oldText: changedLines.join('\n'), newText: changedTo.join('\n'), isBinary: false, truncated: false },
      review_diff: null,
    } },
  },
};
const openChanges = async (ui) => { await openChat(ui); await ui.tap('chat-changes-btn'); };
const addPictures = async (ui, testId, count) => {
  const names = ['icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png'];
  await ui.page.getByTestId(testId).setInputFiles(names.slice(0, count).map(name =>
    path.join(root, 'mobile-app/public/icons', name)));
};
/** Three files: one that arrived, one on its way and one whose line was lost. */
const addFiles = async (ui, testId) => {
  await ui.page.evaluate(() => {
    const bridge = window.__CLIORA_MOBILE_BRIDGE__;
    const invoke = bridge.invoke;
    bridge.invoke = (cmd, args) => {
      const { method, params } = args?.request ?? {};
      if (method === 'acp_attachment_upload' && params.name.endsWith('.csv')) {
        return Promise.reject({ code: 'host_offline', message: 'offline', retryable: true });
      }
      if (method === 'acp_attachment_upload' && params.name.endsWith('.log') && params.offset > 500_000) return new Promise(() => {});
      return invoke(cmd, args);
    };
  });
  await ui.page.getByTestId(testId).setInputFiles([['notes.pdf', 48_000], ['measurements.csv', 90_000], ['build-server-2026-12-30.log', 1_400_000]]
    .map(([name, size]) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(size, 65) })));
  await ui.page.locator('[data-kind="file"][data-state="failed"]').waitFor();
  await ui.page.locator('[role="progressbar"][aria-valuenow="37"]').waitFor();
};
const selectReply = async (ui, testId) => {
  await ui.see(testId);
  await ui.page.getByTestId(testId).evaluate((root) => {
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let last = null;
    while (texts.nextNode()) if (texts.currentNode.data.trim().length > 20) last = texts.currentNode;
    window.getSelection().setBaseAndExtent(last, 0, last, last.data.length);
  });
  await ui.see('selection-bar');
};
const openChat = (ui) => ui.tap('conversation-row-acp-main', 'pending-item-attn-1');
const plan = [
  { content: 'Read the policy tests', priority: 'medium', status: 'completed' },
  { content: 'Move the checks into one place', priority: 'medium', status: 'in_progress' },
  { content: 'Update the notes', priority: 'low', status: 'pending' },
];
const editRequest = {
  kind: 'tool', id: 'tool-edit-ask', callId: 'call-edit-ask', title: 'Edit src/authz.rs', toolKind: 'edit', status: 'pending',
  content: [{
    type: 'diff', path: '/srv/project/cliora/src/authz.rs', oldPath: null, change: 'modify', isBinary: false, truncated: false, partial: true,
    oldText: 'fn check(token: &Token) -> bool {\n    token.valid\n}\n',
    newText: 'fn check(token: &Token) -> bool {\n    if token.expired() {\n        return false;\n    }\n    token.valid && verify_signature(token)\n}\n',
  }],
  locations: [], rawInput: null, output: null, capabilities: [], turnId: 'turn-1', subagent: null,
  permission: {
    requestId: 'req-edit', turnId: 'turn-1',
    options: [
      { optionId: 'allow', name: '允许一次', kind: 'allow_once' },
      { optionId: 'always', name: '总是允许', kind: 'allow_always' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
    ],
  },
};
const terminalOutput = [
  '\x1b[36m~/project/cliora\x1b[0m  \x1b[35mfeat/authz\x1b[0m',
  '$ npm run test:unit', '',
  '  \x1b[32m✓\x1b[0m  session list loads',
  '  \x1b[32m✓\x1b[0m  offline draft restored',
  '  \x1b[32m✓\x1b[0m  permission rules applied',
  '  \x1b[32m✓\x1b[0m  session history updated', '',
  '\x1b[32mTests     4 passed\x1b[0m',
  'Duration  483 ms', '',
  '$ git status --short',
  ' \x1b[33mM\x1b[0m src/authz.rs',
  ' \x1b[33mM\x1b[0m tests/session.rs', '', '$ ',
].join('\r\n');
const terminalScene = { ...quiet, rpcResults: { pty_replay: { kind: 'pty_replay', payload: {
  session_id: 'pty-hidden', data_base64: Buffer.from(terminalOutput).toString('base64'),
  start_offset: 0, end_offset: Buffer.byteLength(terminalOutput), cols: 80, rows: 24,
  owner: { mode: 'desktop' }, truncated: false,
} } } };
const openTerminal = (ui) => ui.tap('terminal-row-pty-hidden');
/** `mode` ends the output of the terminal: with it the tool takes several lines as one piece. */
const terminalEnding = (mode) => ({ ...quiet, rpcResults: { pty_replay: { kind: 'pty_replay', payload: {
  ...terminalScene.rpcResults.pty_replay.payload,
  data_base64: Buffer.from(terminalOutput + mode).toString('base64'), end_offset: Buffer.byteLength(terminalOutput + mode),
} } } });
const typeLines = async (ui) => {
  await openTerminal(ui);
  await ui.type('terminal-input', 'cd services/api\nnpm run lint\nnpm run test:unit\ngit status --short');
};
const muteHere = async (ui, menu, toggle, sheet, back) => {
  await ui.path(menu, toggle);
  await ui.page.getByTestId(`${sheet}-close`).press('Enter');
  await ui.page.getByTestId(back).click();
  await ui.see('home-screen');
};
/** A browser that `hostName` pushes to. */
const pushFrom = async (ui, hostId, hostName) => {
  await ui.page.evaluate(([id, name]) => {
    const subscription = {
      endpoint: 'https://push.example/1', options: { applicationServerKey: null },
      getKey: () => new Uint8Array([1, 2, 3]).buffer, unsubscribe: async () => true,
    };
    const registration = { pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription } };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      ready: Promise.resolve(registration), getRegistration: async () => registration, addEventListener() {}, removeEventListener() {},
    } });
    window.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
    localStorage.setItem('cliora.mobile.notifications.pushOwner', JSON.stringify({
      hostId: id, hostName: name, endpoint: subscription.endpoint, confirmed: true,
    }));
  }, [hostId, hostName]);
  await openSettings(ui);
  await ui.tap('settings-open-notifications');
  await ui.page.getByTestId('settings-webpush-section').getByText(hostName).first().waitFor();
};
const openSettings = (ui) => ui.tap('home-settings-btn');
const openSearch = async (ui) => {
  await ui.tap('home-search-btn');
  await ui.see('history-item-hist-1');
};
const wrappedHistory = { id: 'hist-1', toolId: 'antigravity', nativeId: 'demo', title: 'Export progress',
  cwd: '/srv/demo', updatedAt: 1765600150, messageCount: 2 };
const wrappedScene = { ...quiet, rpcResults: {
  overview_history_list: { kind: 'overview_history_list', payload: { items: [wrappedHistory], total: 1, failures: [] } },
  overview_history_detail: { kind: 'overview_history_detail', payload: { detail: {
    session: wrappedHistory,
    messages: [
      { id: 'q', role: 'user', text: '<USER_REQUEST>\nCan I cancel a running export?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nSample workspace\n</ADDITIONAL_METADATA>' },
      { id: 'a', role: 'assistant', text: 'Choose Cancel in the export panel. Files already written will be kept.' },
    ],
  } } },
} };
const openHostPage = async (ui) => { await openSettings(ui); await ui.path('settings-open-hosts', 'settings-host-host-studio'); };
const settings = {
  ...quiet, lanDiscovery: true, storageStatus: { persistent: false, backend: 'local_storage', hostCount: 2 },
  diagnostics: {
    activeTransport: 'relay', lastResponseAt: 1765600123, retryAt: null,
    routeAttempts: [
      { kind: 'lan', url: 'ws://192.168.1.20:37219/ws', outcome: 'failed', detail: 'connection refused' },
      { kind: 'relay', url: 'wss://relay.local/ws', outcome: 'connected', detail: null },
    ],
  },
  notifyChannels: {
    always_external: false,
    channels: [
      { id: 'ch-ntfy', name: 'Ops ntfy', kind: 'ntfy', enabled: true, redacted_target: 'https://ntfy.sh/cliora-***', last_status: 'ok' },
      { id: 'ch-bark', name: 'Bark', kind: 'bark', enabled: false, redacted_target: 'https://api.day.app/***' },
    ],
  },
};
const pushing = { ...settings, webPushStatus: {
  enabled: true, supported: true, vapid_public_key: 'BAAA', subscribed: true, subscription_count: 1, relay_push_available: true,
} };

/*
 * One entry is one picture. `open` walks from home by test id; `tap` takes several ids, the first one present
 * wins, so that one script draws an older and a newer build. `scroll` adds a picture per further screenful.
 */
const scenes = [
  { name: 'home', options: { ...busyHome, includeSecretNotice: true } },
  { name: 'home-quiet', options: { ...quiet, extraSessions: 6 } },
  { name: 'home-unread', options: { ...quiet, extraSessions: 6 }, optional: true, open: finishSome },
  { name: 'home-muted', options: quiet, optional: true, open: async (ui) => {
    await openChat(ui);
    await muteHere(ui, 'chat-menu-btn', 'menu-action-mute', 'session-menu-sheet', 'chat-back-btn');
    await openTerminal(ui);
    await muteHere(ui, 'terminal-more-btn', 'terminal-mute', 'terminal-more-sheet', 'terminal-back');
  } },
  { name: 'home-unread-only', options: { ...quiet, extraSessions: 6 }, optional: true, open: async (ui) => {
    await finishSome(ui);
    await ui.path('home-filter', 'home-filter-unread');
  } },
  { name: 'home-all', options: twoComputers, optional: true, open: async (ui) => { await showAll(ui); await finishSome(ui); } },
  { name: 'home-all-offline', options: twoComputers, optional: true, open: async (ui) => {
    await showAll(ui);
    await ui.page.evaluate(() => window.__MOBILE_TEST__.emitEvent({ kind: 'connection_status_changed', payload: {
      hostId: 'host-macmini', hostName: 'MacMini-Build', state: 'host_offline', activeTransport: null, activeEndpoint: null,
      permission: 'control', allowPersistentRules: false, sessionBindingId: null, reason: 'desktop_sleeping',
      attemptCount: 0, lastConnectedAt: 1, routeAttempts: [],
    } }));
    await ui.see('home-computer-host-macmini');
  } },
  { name: 'home-empty', options: { ...quiet, emptyUntilRestored: true, noTerminals: true }, open: (ui) => ui.see('home-empty-sessions') },
  { name: 'home-offline', options: { ...quiet, initialOffline: true } },
  { name: 'home-readonly', options: { ...busyHome, permission: 'readonly' } },
  { name: 'home-unpaired', options: { paired: false } },
  { name: 'hosts-switch-all', options: twoComputers, optional: true, open: async (ui) => { await showAll(ui); await ui.tap('host-switcher-pill'); } },
  { name: 'new-chat-computer', options: twoComputers, optional: true, open: async (ui) => { await showAll(ui); await ui.tap('home-new-chat-fab'); await ui.see('new-chat-computer'); } },
  { name: 'hosts-switch', options: busyHome, open: (ui) => ui.tap('host-switcher-pill') },
  { name: 'pairing', options: { paired: false }, open: (ui) => ui.tap('home-pair-desktop-btn') },
  {
    name: 'pairing-preview', options: { paired: false }, open: async (ui) => {
      await ui.tap('home-pair-desktop-btn');
      await ui.type('pair-uri-input', 'cliora-pair://v2/synthetic');
      await ui.see('pair-preview-card');
    },
  },
  { name: 'overview', options: usageScene, scroll: true, open: openUsage },
  { name: 'overview-detail', options: usageScene, optional: true, open: async ui => {
    await openUsage(ui);
    await ui.tap('overview-usage-summary');
  } },
  { name: 'overview-usage', options: usageScene, optional: true, open: async ui => {
    await openUsage(ui);
    await ui.path('overview-usage-by', 'overview-usage-by-byModel');
    await ui.tap('overview-previous');
    await ui.page.getByTestId('overview-usage-list').scrollIntoViewIfNeeded();
  } },
  { name: 'home-more', options: withArchive, open: (ui) => ui.tap('home-more-btn') },
  { name: 'home-archived', options: withArchive, open: (ui) => ui.path('home-more-btn', 'home-more-btn-archived') },
  { name: 'home-search', options: { ...quiet, extraSessions: 6 }, open: openSearch },
  { name: 'home-search-detail', options: quiet, open: async (ui) => {
    await openSearch(ui);
    await ui.type('search-input', 'audit');
    await ui.tap('history-item-hist-1');
    await ui.see('history-matches');
  } },
  { name: 'home-search-context', options: wrappedScene, optional: true, open: async (ui) => {
    await openSearch(ui);
    await ui.tap('history-item-hist-1');
    await ui.see('history-original');
  } },
  { name: 'chat', options: quiet, open: openChat },
  { name: 'chat-outline', options: { ...quiet, longTimelineCount: 120 }, open: async (ui) => {
    await openChat(ui);
    await ui.tap('chat-title-details');
    await ui.see('outline-search');
  } },
  { name: 'chat-draft', options: quiet, open: async (ui) => { await openChat(ui); await ui.type('chat-composer-input', 'Please also check\nthe error messages'); } },
  { name: 'chat-photos', options: quiet, open: async (ui) => {
    await openChat(ui);
    await ui.type('chat-composer-input', 'Compare these icons');
    await addPictures(ui, 'composer-image-input', 3);
    await ui.see('composer-image-strip');
  } },
  { name: 'chat-files', options: quiet, optional: true, open: async (ui) => {
    await openChat(ui);
    await ui.type('chat-composer-input', 'Why does the upload stop?');
    await addPictures(ui, 'composer-image-input', 1);
    await ui.see('composer-image-strip');
    await addFiles(ui, 'composer-file-input');
  } },
  { name: 'chat-file-refused', options: quiet, optional: true, open: async (ui) => {
    await openChat(ui);
    await ui.page.getByTestId('composer-file-input').setInputFiles([['recording-of-the-whole-session.bin', 5_300_000], ['empty.txt', 0], ['notes.txt', 900]]
      .map(([name, size]) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(size, 65) })));
    await ui.see('composer-image-problem');
  } },
  { name: 'chat-suggestions', options: { ...quiet, snapshot: { suggestions: [{ label: 'Fix the failing tests', prompt: 'Fix the failing tests' }] } }, optional: true, open: openChat },
  { name: 'chat-recent', options: { ...quiet, historyPage: 4 }, optional: true, open: async (ui) => { await openChat(ui); await ui.path('composer-add-btn', 'composer-recent-btn'); } },
  { name: 'chat-selection', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await selectReply(ui, 'msg-agent-m-agent-1'); } },
  { name: 'chat-selection-readonly', options: { ...quiet, permission: 'readonly' }, optional: true, open: async (ui) => { await openChat(ui); await selectReply(ui, 'msg-agent-m-agent-1'); } },
  { name: 'chat-photo-preview', options: quiet, open: async (ui) => {
    await openChat(ui);
    await addPictures(ui, 'composer-image-input', 2);
    await ui.page.locator('[data-testid^="composer-image-preview-"]').first().click();
    await ui.see('media-next');
  } },
  { name: 'chat-running', options: { ...quiet, sessionState: 'running', initialQueue: [{ id: 'q-1', text: 'Then update the notes' }, { id: 'q-2', text: 'Run the tests again' }] }, open: openChat },
  { name: 'chat-ended', options: { ...quiet, sessionState: 'closed' }, open: openChat },
  { name: 'chat-menu', options: quiet, scroll: true, open: async (ui) => { await openChat(ui); await ui.tap('chat-menu-btn'); } },
  { name: 'chat-search', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await ui.path('chat-menu-btn', 'menu-action-search'); await ui.type('chat-search-input', 'policy'); } },
  { name: 'chat-add', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('composer-add-btn'); } },
  { name: 'chat-file-picker', options: quiet, open: async (ui) => {
    await openChat(ui);
    await ui.path('composer-add-btn', 'composer-mention-btn');
    await ui.see('mention-file-src/authz.rs');
  } },
  { name: 'chat-commands', options: quiet, open: async (ui) => {
    await openChat(ui);
    await ui.type('chat-composer-input', '/');
    await ui.see('slash-menu');
  } },
  { name: 'chat-templates', options: quiet, open: async (ui) => {
    await openChat(ui);
    await ui.path('composer-add-btn', 'composer-prompts-btn');
    await ui.see('prompt-insert-tpl-sec');
  } },
  { name: 'chat-model', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await ui.path('composer-add-btn', 'config-opt-config:_model'); } },
  { name: 'chat-message', options: quiet, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('msg-user-m-user-1'); } },
  { name: 'chat-plan', options: { ...quiet, sessionState: 'running', snapshot: { plan } }, optional: true, open: openChat },
  { name: 'chat-plan-steps', options: { ...quiet, snapshot: { plan } }, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('chat-plan-line'); } },
  { name: 'chat-running-draft', options: { ...quiet, sessionState: 'running' }, open: async (ui) => { await openChat(ui); await ui.type('chat-composer-input', 'Also check the dark theme'); } },
  { name: 'chat-queue', options: { ...quiet, sessionState: 'running', initialQueue: [
    { id: 'q-1', text: 'Then update the notes' }, { id: 'q-2', text: '', attachments: [{ name: 'sidebar.png', kind: 'image' }] },
    { id: 'q-3', text: 'Run the tests again' },
  ] }, open: async (ui) => { await openChat(ui); await ui.path('composer-queue-strip', 'queue-open-q-1'); } },
  { name: 'chat-unsent', options: { ...quiet, sendPromptTimeout: 'timeout_absent' }, optional: true, open: async (ui) => { await openChat(ui); await ui.type('chat-composer-input', 'Update the notes'); await ui.tap('composer-send-btn'); await ui.see('send-pending-bar'); } },
  {
    name: 'chat-process', options: quiet, open: async (ui) => {
      await openChat(ui);
      await ui.page.locator('[data-testid^="process-toggle-"]').first().click();
    },
  },
  {
    name: 'chat-step', options: quiet, open: async (ui) => {
      await openChat(ui);
      await ui.page.locator('[data-testid^="process-toggle-"]').first().click();
      await ui.tap('process-step-tool-read-1');
    },
  },
  { name: 'approval', options: { ...CLI, pendingMode: 'three_permissions', allowPersistentRules: true }, open: openChat },
  { name: 'approval-secret', options: { ...CLI, includeSecretNotice: true }, open: openChat },
  { name: 'approval-batch', options: { ...CLI, pendingMode: 'three_permissions' }, optional: true, open: async (ui) => { await openChat(ui); await ui.path('approval-more', 'approval-more-allow-all'); } },
  { name: 'approval-more', options: { ...CLI, pendingMode: 'three_permissions' }, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('approval-more'); } },
  { name: 'approval-writing', options: { ...CLI, pendingMode: 'three_permissions' }, optional: true, open: async (ui) => { await openChat(ui); await ui.tap('approval-write-btn'); } },
  { name: 'approval-diff', options: { ...quiet, sessionState: 'waiting_permission', snapshot: { pending: ['req-edit'] }, timeline: [editRequest] }, open: openChat },
  { name: 'approval-readonly', options: { ...CLI, permission: 'readonly' }, open: openChat },
  { name: 'approval-question', options: { ...CLI, pendingMode: 'question' }, open: openChat },
  { name: 'approval-access', options: { ...CLI, pendingMode: 'access' }, open: openChat },
  { name: 'approval-form', options: { ...CLI, pendingMode: 'elicitation' }, open: openChat },
  { name: 'new-chat', options: launcher, scroll: true, open: (ui) => ui.tap('home-new-chat-fab') },
  { name: 'new-chat-photo', options: launcher, open: async (ui) => {
    await ui.tap('home-new-chat-fab');
    await ui.type('new-chat-prompt-input', 'Check the app icon at small sizes.');
    await addPictures(ui, 'new-chat-image-input', 1);
    await ui.see('new-chat-attachment-list');
  } },
  { name: 'new-chat-files', options: launcher, optional: true, open: async (ui) => {
    await ui.tap('home-new-chat-fab');
    await ui.type('new-chat-prompt-input', 'Why does the upload stop?');
    await ui.page.getByTestId('new-chat-file-input').waitFor({ state: 'attached' });
    await addFiles(ui, 'new-chat-file-input');
  } },
  { name: 'new-chat-attach', options: launcher, optional: true, open: async (ui) => {
    await ui.tap('home-new-chat-fab');
    await ui.page.getByTestId('new-chat-file-input').waitFor({ state: 'attached' });
    await ui.tap('new-chat-attach-image-btn');
  } },
  { name: 'new-chat-options', options: launcher, scroll: true, open: (ui) => ui.path('home-new-chat-fab', 'new-chat-more-options-btn') },
  { name: 'new-chat-editor', options: { ...launcher, rpcResults: manyProjects }, open: async ui => {
    await ui.path('home-new-chat-fab', 'new-chat-expand');
    await ui.type('new-chat-prompt-input', 'Review the last build.\n\nCheck the upload test on a slow connection, then add a regression test.\nKeep the user’s draft when retrying.');
  } },
  { name: 'new-chat-projects', options: { ...launcher, rpcResults: manyProjects }, optional: true, open: (ui) => ui.path('home-new-chat-fab', 'new-chat-project') },
  { name: 'new-chat-tools', options: { ...launcher, rpcResults: manyProjects }, optional: true, open: (ui) => ui.path('home-new-chat-fab', 'new-chat-tool') },
  { name: 'new-chat-folders', options: launcher, optional: true, open: (ui) => ui.path('home-new-chat-fab', 'new-chat-project', 'new-chat-browse-btn') },
  { name: 'new-chat-resume', options: launcher, optional: true, open: (ui) => ui.path('home-new-chat-fab', 'new-chat-more-options-btn', 'new-chat-resume-open') },
  {
    name: 'new-chat-changed', options: { ...launcher, rpcResults: manyProjects }, optional: true, open: async (ui) => {
      await ui.path('home-new-chat-fab', 'new-chat-more-options-btn', 'new-chat-worktree', 'new-chat-worktree-create', 'new-chat-yolo', 'new-chat-back-btn');
      await ui.type('new-chat-prompt-input', 'Make the upload test stable.\nIt fails about once a day on the build server.');
    },
  },
  {
    name: 'new-chat-worktree', options: launcher, optional: true, open: (ui) =>
      ui.path('home-new-chat-fab', 'new-chat-more-options-btn', 'new-chat-worktree', 'new-chat-worktree-create'),
  },
  { name: 'changes', options: changesReview, scroll: true, open: openChanges },
  { name: 'changes-filtered', options: changesReview, optional: true, open: async (ui) => {
    await openChanges(ui);
    await ui.type('changes-filter', 'src rs');
  } },
  { name: 'changes-diff', options: changesReview, open: async (ui) => { await openChanges(ui); await ui.tap('changes-file-src/authz.rs'); } },
  { name: 'changes-find', options: changesReview, optional: true, open: async (ui) => {
    await openChanges(ui);
    await ui.path('changes-file-src/authz.rs', 'changes-find');
    await ui.type('diff-search-input', 'compute');
    await ui.tap('diff-search-next');
  } },
  {
    name: 'changes-note', options: changesReview, optional: true, open: async (ui) => {
      await openChanges(ui);
      await ui.path('changes-file-src/authz.rs', 'changes-diff-row-4');
      await ui.see('changes-comment-input');
    },
  },
  {
    name: 'changes-rewind', options: quiet, optional: true, open: async (ui) => {
      await openChanges(ui);
      await ui.path('changes-more', 'changes-more-checkpoints', 'changes-checkpoint-preview-turn-1');
      await ui.see('changes-rewind-preview-files');
    },
  },
  { name: 'changes-git', options: { ...quiet, allowPersistentRules: true }, scroll: true, open: async (ui) => { await openChanges(ui); await ui.tap('changes-tab-git'); } },
  { name: 'changes-git-locked', options: quiet, open: async (ui) => { await openChanges(ui); await ui.tap('changes-tab-git'); } },
  { name: 'terminal', options: terminalScene, open: openTerminal },
  { name: 'terminal-search', options: terminalScene, open: async ui => {
    await openTerminal(ui);
    await ui.tap('terminal-find');
    await ui.type('terminal-search-input', 'session');
    await ui.page.locator('[data-testid="terminal-search-copy"]:enabled').waitFor();
  } },
  { name: 'terminal-lines', options: terminalEnding('\x1b[?2004h'), optional: true, open: typeLines },
  { name: 'terminal-lines-confirm', options: terminalScene, optional: true, open: async (ui) => {
    await typeLines(ui);
    await ui.tap('terminal-send');
    await ui.see('terminal-lines-sheet');
  } },
  { name: 'terminal-add', options: terminalScene, optional: true, open: async (ui) => { await openTerminal(ui); await ui.tap('terminal-add-btn'); } },
  { name: 'terminal-more', options: quiet, optional: true, open: async (ui) => { await openTerminal(ui); await ui.tap('terminal-more-btn'); } },
  { name: 'terminal-shortcuts', options: quiet, open: async (ui) => { await openTerminal(ui); await ui.tap('terminal-shortcuts-btn'); } },
  { name: 'terminal-close', options: quiet, optional: true, open: async (ui) => { await openTerminal(ui); await ui.path('terminal-more-btn', 'terminal-close-btn'); } },
  { name: 'terminal-readonly', options: { ...terminalScene, permission: 'readonly' }, open: openTerminal },
  { name: 'settings', options: settings, scroll: true, open: openSettings },
  { name: 'settings-hosts', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.path('settings-open-hosts', 'settings-scan-lan-btn'); await ui.see('lan-discovered-list'); } },
  { name: 'settings-host', options: { ...settings, initialOffline: true }, optional: true, open: openHostPage },
  { name: 'settings-host-routes', options: settings, optional: true, open: async (ui) => { await openHostPage(ui); await ui.tap('settings-host-routes'); } },
  { name: 'settings-host-diagnostics', options: settings, optional: true, open: async (ui) => { await openHostPage(ui); await ui.tap('settings-host-diagnostics'); } },
  { name: 'settings-host-remove', options: settings, optional: true, open: async (ui) => { await openHostPage(ui); await ui.tap('settings-host-remove'); } },
  { name: 'settings-notifications', options: settings, optional: true, scroll: true, open: async (ui) => { await openSettings(ui); await ui.tap('settings-open-notifications'); } },
  { name: 'settings-notifications-off', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.path('settings-open-notifications', 'settings-notif-device'); } },
  { name: 'settings-notifications-push', options: pushing, optional: true, scroll: true, open: (ui) => pushFrom(ui, 'host-studio', 'Studio-Linux') },
  { name: 'settings-notifications-push-elsewhere', options: pushing, optional: true, scroll: true, open: (ui) => pushFrom(ui, 'host-macmini', 'MacMini-Build') },
  { name: 'settings-appearance', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.tap('settings-open-appearance'); } },
  { name: 'settings-quick-replies', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.tap('settings-open-quick-replies'); } },
  { name: 'settings-quick-reply-edit', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.path('settings-open-quick-replies', 'quick-reply-edit-1'); } },
  { name: 'settings-device', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.tap('settings-open-device'); } },
  { name: 'settings-backup', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.path('settings-open-device', 'settings-backup-export'); } },
  { name: 'settings-restore', options: settings, optional: true, open: async (ui) => { await openSettings(ui); await ui.path('settings-open-device', 'settings-backup-restore'); } },
];

const list = (value, all) => (value === 'all' ? all : value.split(',').map((item) => item.trim()).filter(Boolean));
const sizes = args.size === 'phones' || args.size === 'all'
  ? [...PHONES, ...(args.size === 'all' ? WIDE : [])]
  : args.size === 'wide' ? WIDE : list(args.size);
const themes = list(args.theme, ['light', 'dark']);
const locales = list(args.locale, ['zh', 'en']);
const only = args.only ? list(args.only) : null;
const chosen = scenes.filter((scene) => !only || only.some((name) => scene.name === name || scene.name.startsWith(`${name}-`)));

if (args.list) {
  console.log(scenes.map((scene) => scene.name).join('\n'));
  process.exit(0);
}
const wrong = [
  ...sizes.filter((size) => !/^\d+x\d+$/.test(size)),
  ...themes.filter((theme) => !['light', 'dark'].includes(theme)),
  ...locales.filter((locale) => !['zh', 'en'].includes(locale)),
];
if (wrong.length || !chosen.length) {
  console.error(wrong.length ? `Unknown value: ${wrong.join(', ')}` : 'No scene matches --only; see --list');
  process.exit(2);
}

/** Runs in the page. A target may be larger than its box, so its edges are probed before it counts as small. */
function measure() {
  const dialogs = [...document.querySelectorAll('[aria-modal="true"]')];
  const scope = dialogs.at(-1) ?? document.body;
  const probe = document.createElement('i');
  probe.style.color = 'var(--accent)';
  document.body.append(probe);
  const accent = getComputedStyle(probe).color;
  probe.remove();

  const name = (el) => el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 40);
  const hit = (el, x, y) => {
    const found = document.elementFromPoint(x, y);
    return Boolean(found && (el.contains(found) || found.closest('label')?.contains(el)));
  };
  const primary = [];
  const small = [];
  for (const el of scope.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="switch"]')) {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (!box.width || !box.height || !hit(el, x, y)) continue;
    const chosenOption = ['aria-pressed', 'aria-checked', 'aria-selected'].some((state) => el.getAttribute(state) === 'true');
    if (!chosenOption && getComputedStyle(el).backgroundColor === accent) primary.push(name(el));
    const inline = el.tagName === 'A' && getComputedStyle(el).display === 'inline';
    const wideEnough = box.width >= 43.5 || (hit(el, x - 21.5, y) && hit(el, x + 21.5, y));
    const highEnough = box.height >= 43.5 || (hit(el, x, y - 21.5) && hit(el, x, y + 21.5));
    if (!inline && !(wideEnough && highEnough)) small.push(`${name(el)} ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
  const width = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  return { overflow: Math.max(0, width - window.innerWidth), primary, small };
}

/** Scrolls the largest scrolling area by one screenful; false at its end. */
function scrollOn() {
  const scope = [...document.querySelectorAll('[aria-modal="true"]')].at(-1) ?? document.body;
  const area = [...scope.querySelectorAll('*')]
    .filter((el) => el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!area) return false;
  const before = area.scrollTop;
  area.scrollTop += area.clientHeight - 40;
  return area.scrollTop > before + 4;
}

const helper = (page) => {
  const ui = {
    page,
    see: (id) => page.getByTestId(id).first().waitFor(),
    async tap(...ids) {
      await page.locator(ids.map((id) => `[data-testid="${id}"]`).join(', ')).first().waitFor();
      for (const id of ids) {
        const target = page.getByTestId(id).first();
        if (await target.isVisible()) return target.click();
      }
      throw new Error(`Not visible: ${ids.join(', ')}`);
    },
    async path(...ids) { for (const id of ids) await ui.tap(id); },
    type: (id, text) => page.getByTestId(id).fill(text),
  };
  return ui;
};

fs.mkdirSync(args.out, { recursive: true });
const server = await serveMobileDist(path.resolve(args.dist));
const browser = await chromium.launch();
const shots = [];
const failures = [];
const skipped = [];

async function capture({ scene, size, theme, locale }) {
  const [width, height] = size.split('x').map(Number);
  const id = `${scene.name}-${size}-${theme}-${locale}`;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: width < 900 ? 2 : 1, hasTouch: true, reducedMotion: 'reduce',
    locale: locale === 'zh' ? 'zh-CN' : 'en-US', colorScheme: theme,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.clock.setFixedTime(NOW);
    await page.addInitScript(createHarness, scene.options);
    await page.goto(`${server.url}/?theme=${theme}&lang=${locale}`);
    await page.getByTestId('home-screen').waitFor();
    try {
      await scene.open?.(helper(page));
    } catch (error) {
      // A control that a build does not have: allowed for scenes that belong to one structure only.
      if (!scene.optional) throw error;
      skipped.push(id);
      return;
    }
    for (let part = 1; part <= 5; part += 1) {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForLoadState('networkidle');
      // Lets a sheet settle and lazy rows draw; nothing in the page announces that it is done.
      await page.waitForTimeout(150);
      const file = `${id}${part > 1 ? `-${part}` : ''}.png`;
      await page.screenshot({ path: path.join(args.out, file) });
      shots.push({ file, scene: scene.name, part, size, theme, locale, ...(await page.evaluate(measure)) });
      if (!scene.scroll || !(await page.evaluate(scrollOn))) break;
    }
    if (errors.length) failures.push({ id, error: errors.join('; ') });
  } catch (error) {
    failures.push({ id, error: String(error.message ?? error).split('\n')[0] });
  } finally {
    await context.close();
  }
}

try {
  const jobs = locales.flatMap((locale) => themes.flatMap((theme) => sizes.flatMap((size) => chosen.map((scene) => ({ scene, size, theme, locale })))));
  await Promise.all(Array.from({ length: Number(process.env.CLIORA_CAPTURE_JOBS ?? 4) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await capture(job);
  }));
} finally {
  await browser.close();
  await server.close();
}

const order = new Map(scenes.map((scene, index) => [scene.name, index]));
shots.sort((a, b) => order.get(a.scene) - order.get(b.scene) || a.file.localeCompare(b.file));
const overflow = shots.filter((shot) => shot.overflow > 0);
const crowded = shots.filter((shot) => shot.primary.length > 1);
const small = shots.filter((shot) => shot.small.length > 0);

// An earlier run, matched by file name. Pictures without a partner stand alone.
const relative = args.compare && path.relative(path.resolve(args.out), path.resolve(args.compare));
const earlier = args.compare ? new Set(fs.readdirSync(args.compare).filter((file) => file.endsWith('.png'))) : new Set();
const escape = (text) => String(text).replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const figure = (src, caption) => `<figure><img loading="lazy" src="${escape(src)}"><figcaption>${escape(caption)}</figcaption></figure>`;
const notes = (shot) => [
  shot.overflow > 0 && `overflow ${shot.overflow}px`,
  shot.primary.length > 1 && `${shot.primary.length} primary buttons: ${shot.primary.join(', ')}`,
  shot.small.length > 0 && `small targets: ${shot.small.join(', ')}`,
].filter(Boolean).join(' · ');
fs.writeFileSync(path.join(args.out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Cliora mobile</title>
<style>body{font:14px system-ui;margin:24px}section{display:inline-block;vertical-align:top;margin:0 24px 32px 0}figure{display:inline-block;margin:0 8px 0 0;vertical-align:top}img{width:300px;border:1px solid #ccc}figcaption{width:300px;color:#555}</style>
<p>Chromium with synthetic data. iOS, Android and real keyboards are not verified here.</p>
${shots.map((shot) => `<section><h3>${escape(shot.file.replace('.png', ''))}</h3>${earlier.has(shot.file) ? figure(path.posix.join(relative.replaceAll('\\', '/'), shot.file), 'before') : ''}${figure(shot.file, notes(shot) || 'ok')}</section>`).join('\n')}
`);
fs.writeFileSync(path.join(args.out, 'manifest.json'), `${JSON.stringify({
  acceptance: { kind: 'playwright-synthetic-ipc', nativePlatform: 'unverified' },
  dist: path.relative(root, path.resolve(args.dist)), sizes, themes, locales, shots, skipped, failures,
}, null, 2)}\n`);

console.log(`${shots.length} pictures in ${args.out}`);
console.log(`overflow ${overflow.length}, more than one primary button ${crowded.length}, small touch targets ${small.length}, skipped ${skipped.length}, failed ${failures.length}`);
for (const shot of overflow) console.log(`overflow  ${shot.file} ${shot.overflow}px`);
if (args.strict) for (const shot of [...new Set([...crowded, ...small])]) console.log(`${shot.file}  ${notes(shot)}`);
if (args.strict) for (const id of skipped) console.log(`skipped  ${id}`);
for (const failure of failures) console.error(`failed  ${failure.id}: ${failure.error}`);
process.exitCode = failures.length || overflow.length || (args.strict && (crowded.length || small.length || skipped.length)) ? 1 : 0;
