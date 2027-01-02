/**
 * The page side of `scripts/measure-memory.mjs`. Every function here is serialized into the
 * page (Chromium through Playwright, WKWebView through a user script), so none may use anything
 * from this module or from Node. All content is synthetic and generated from a seed.
 */

/** A team in the middle of its work: three members (two bound to live chats), 60 tasks in chains of five, 40 messages. */
export function teamData() {
  const base = { teamId: 'T', createdAt: 1, updatedAt: 1 };
  const states = ['completed', 'in_progress', 'ready', 'pending', 'pending'];
  return {
    team: { ...base, id: 'T', name: '检索与索引', goal: '为记录页加入全文检索', status: 'active', projectId: null, workspaceDir: '/work', maxConcurrency: 2, maxAutoRounds: 6, maxGateRetries: 2, costBudgetUsd: null,
      autoWakeCount: 0, mailboxCount: 40, retryCount: 0, estimatedCostUsd: 0, pauseReason: null, config: { orchestrationMode: 'auto' } },
    members: ['规划', '实现', '复核'].map((name, index) => ({ ...base, id: `m${index}`, name, role: name, rolePrompt: '', isLead: !index, toolId: 'codex', launchMode: 'acp', model: null, permissionProfile: 'workspace_safe',
      sessionId: index < 2 ? `chat-${index}` : null, worktreePath: index === 1 ? '/work/.wt/m1' : null, sharedDirectory: index !== 1, status: index === 1 ? 'busy' : 'idle', transportMode: 'mcp', autoWakeCount: 0, tokensUsed: 0, estimatedCostUsd: 0, lastActiveAt: null })),
    tasks: Array.from({ length: 60 }, (_, index) => ({ ...base, id: `t${index}`, title: `任务 ${index}：补充检索用例`, goal: '完成后能独立验收。', status: states[index % 5], priority: 0, assignedMemberId: `m${index % 3}`,
      claimedByMemberId: index % 5 === 1 ? 'm1' : null, dependsOn: index % 5 ? [`t${index - 1}`] : [], ownedPaths: [`src/part-${index}`], acceptanceCriteria: ['用例通过'], verificationGate: null, upstreamSummary: '',
      resultSummary: '', lastGateDiagnostic: null, statusReason: null, autoRounds: 0, gateRetries: 0, maxRetries: 2, startedAt: null, completedAt: null })),
    activeLeases: [],
    mailbox: Array.from({ length: 40 }, (_, index) => ({ ...base, id: `msg-${index}`, fromMemberId: `m${index % 3}`, toMemberId: null, taskId: `t${index}`, kind: 'direct', subject: `进展 ${index}`, body: '已完成一部分，正在补充用例。'.repeat(4),
      deliveryState: 'delivered', readAt: null, createdAt: 1_700_000_000_000 + index })),
    metrics: { autoWakeCount: 0, mailboxCount: 40, retryCount: 0, totalTokens: 0, estimatedCostUsd: 0, totalTasks: 60, readyTasks: 12, blockedTasks: 0, activeTasks: 12, waitingHumanTasks: 0, completedTasks: 12, failedTasks: 0, activeLeases: 0 },
  };
}

/** A comparison whose candidates are the conversations `chat-0` and following. */
export function comparisonData(count) {
  return { id: 'cmp', title: '登录限流', repositoryRoot: '/work', adoptedCandidateId: null, createdAt: 1, updatedAt: 1, data: { prompt: '为登录接口加入限流', baseRef: 'main',
    candidates: Array.from({ length: count }, (_, index) => ({ id: `c${index}`, sessionId: `chat-${index}`, label: `候选 ${index}`, toolId: 'codex', mode: 'normal', interaction: 'acp', launchError: null, branch: `cliora/c${index}`, worktreePath: `/work/chat-${index}`, startedAt: 1, finishedAt: 125_000 })) } };
}

/** Counts what a browser does not report itself. Runs before any other script of the page. */
export function installProbes() {
  // xterm uses its DOM renderer and screen reader tree under automation; the application does not.
  Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => false });
  const contexts = new Set();
  const textures = new WeakMap();
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function getContext(kind, ...rest) {
    const context = original.call(this, kind, ...rest);
    if (context && /webgl/.test(kind) && !textures.has(context)) {
      const live = new Set();
      textures.set(context, live);
      contexts.add(new WeakRef(context));
      const create = context.createTexture.bind(context);
      const remove = context.deleteTexture.bind(context);
      context.createTexture = () => { const texture = create(); if (texture) live.add(texture); return texture; };
      context.deleteTexture = (texture) => { live.delete(texture); remove(texture); };
    }
    return context;
  };
  const observers = { resize: 0, mutation: 0, intersection: 0 };
  const count = (name, key) => {
    const Base = window[name];
    if (!Base) return;
    window[name] = class extends Base {
      #targets = false;
      observe(...args) { if (!this.#targets) { this.#targets = true; observers[key] += 1; } return super.observe(...args); }
      disconnect() { if (this.#targets) { this.#targets = false; observers[key] -= 1; } return super.disconnect(); }
    };
  };
  count('ResizeObserver', 'resize');
  count('MutationObserver', 'mutation');
  count('IntersectionObserver', 'intersection');
  window.__memoryProbe = () => {
    let webgl = 0;
    let webglTextures = 0;
    for (const ref of contexts) {
      const context = ref.deref();
      if (!context) { contexts.delete(ref); continue; }
      if (context.isContextLost()) continue;
      webgl += 1;
      webglTextures += textures.get(context)?.size ?? 0;
    }
    const canvases = [...document.querySelectorAll('canvas')];
    return {
      attachedElements: document.querySelectorAll('*').length,
      timelineRows: document.querySelectorAll('[data-acp-row]').length,
      timelines: document.querySelectorAll('[data-acp-timeline-frame]').length,
      terminals: document.querySelectorAll('.xterm').length,
      canvases: canvases.length,
      canvasMB: canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0) / 1048576,
      webglContexts: webgl,
      webglTextures,
      observers: observers.resize + observers.mutation + observers.intersection,
    };
  };
}

/**
 * The host side the mock of `tests/ui/acpMock.ts` leaves out: a bounded terminal replay with
 * stream offsets (256 KiB, like `session_host.rs`) and native records. Runs after the mock.
 */
export function installHost(options) {
  const REPLAY_BYTES = 256 * 1024;
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  const terminals = new Map();
  const inputs = new Map();
  const terminal = (id) => {
    let entry = terminals.get(id);
    if (!entry) terminals.set(id, entry = { ring: new Uint8Array(0), end: 0, cols: 120, rows: 36 });
    return entry;
  };
  const base64 = (bytes) => {
    let text = '';
    for (let index = 0; index < bytes.length; index += 0x4000) text += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x4000));
    return btoa(text);
  };
  const words = 'session buffer render adapter launch history 终端 会话 内存 记录 worktree snapshot token stream commit review queue project'.split(' ');
  const prose = (seed, length) => {
    const out = [];
    for (let index = 0; out.length < length; index += 1) out.push(words[(seed * 31 + index * 17 + (index >> 2)) % words.length]);
    return out.join(' ');
  };
  const code = (seed, lines) => Array.from({ length: lines }, (_, line) => `export const value_${seed}_${line} = compute({ index: ${line}, name: '${words[(seed + line) % words.length]}', flag: ${line % 2 === 0} });`).join('\n');
  const reply = (seed) => `## 第 ${seed} 轮结果\n\n${prose(seed, 70)}\n\n- ${prose(seed + 1, 12)}\n- ${prose(seed + 2, 12)}\n- \`value_${seed}\` ${prose(seed + 3, 8)}\n\n\`\`\`ts\n${code(seed, 14)}\n\`\`\`\n\n| 名称 | 用量 | 说明 |\n| --- | --- | --- |\n${Array.from({ length: 5 }, (_, row) => `| item-${row} | ${seed * row} | ${prose(seed + row, 5)} |`).join('\n')}\n\n${prose(seed + 9, 60)}`;

  const nativeSession = (index) => ({
    id: `history-${index}`, toolId: 'codex', nativeId: `native-history-${index}`, title: `历史会话 ${index} ${prose(index, 6)}`, cwd: `/work/project-${index % 12}`, model: 'model-a',
    projectId: null, startedAt: 1_700_000_000_000 + index * 60_000, updatedAt: 1_700_000_000_000 + index * 60_000 + 30_000, favorite: false, partial: false, stale: false, messageCount: 160, usageCount: 0,
  });
  const totals = { requests: 0, usageRecords: 0, unknownRequestRecords: 0, sessions: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 };

  // Tauri forgets a callback on unlisten; the mock keeps every one, which would look like a leak.
  const callbacks = new Map();
  const transform = internals.transformCallback;
  internals.transformCallback = (callback, once) => {
    let id = -1;
    id = transform((event) => callbacks.get(id)?.(event), once);
    callbacks.set(id, callback);
    return id;
  };

  internals.invoke = async (command, args = {}) => {
    if (command === 'plugin:event|unlisten') callbacks.delete(args.eventId);
    if (command === 'replay_workbench_session') {
      const entry = terminal(args.sessionId);
      return { dataBase64: base64(entry.ring), endOffset: entry.end, cols: entry.cols, rows: entry.rows };
    }
    if (command === 'resize_workbench_session') { Object.assign(terminal(args.sessionId), { cols: args.cols, rows: args.rows }); return null; }
    if (command === 'write_workbench_session') { inputs.set(args.sessionId, (inputs.get(args.sessionId) ?? '') + atob(args.dataBase64)); return null; }
    if (command === 'close_workbench_session') {
      const sessions = window.__acpTest.sessions;
      const index = sessions.findIndex((item) => item.id === args.sessionId);
      if (index >= 0) sessions.splice(index, 1);
      terminals.delete(args.sessionId);
      return null;
    }
    if (command === 'list_history_sessions') return Array.from({ length: Math.min(options.records, args.filter?.limit ?? Infinity) }, (_, index) => nativeSession(options.records - index));
    if (command === 'get_history_session') {
      const index = Number(String(args.id).split('-').at(-1));
      return { session: nativeSession(index), messages: Array.from({ length: 160 }, (_, row) => ({ id: `m-${row}`, role: row % 2 ? 'assistant' : 'user', text: row % 2 ? reply(index + row) : prose(index + row, 20), timestamp: 1_700_000_000_000 + row })), usage: [], children: [], totals, resumeReason: null };
    }
    if (command === 'list_history_scans' || command === 'list_history_prices' || command === 'list_history_models') return [];
    if (command === 'refresh_history') return [];
    if (command === 'get_history_scan_progress') return { running: false, toolId: '', completedSources: 0, totalSources: 0 };
    return invoke(command, args);
  };

  const encoder = new TextEncoder();
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  const until = async (label, check, limit = 20_000) => {
    const started = performance.now();
    for (;;) {
      const value = check();
      if (value) return value;
      if (performance.now() - started > limit) throw new Error(`memory scenario timed out: ${label}`);
      await pause(10);
    }
  };
  const seqs = new Map();
  const acp = (sessionId, update) => {
    const seq = (seqs.get(sessionId) ?? 1) + 1;
    seqs.set(sessionId, seq);
    window.__acpEmit('cliora:acp-event', { sessionId, seq, ...update });
  };
  const tab = (id) => document.querySelector(`[role="tab"][data-session-id="${id}"]`);
  const pane = (id) => document.querySelector(`[data-pane-session="${id}"]`);

  window.__memory = {
    write(id, text) {
      const bytes = encoder.encode(text);
      const entry = terminal(id);
      const joined = new Uint8Array(Math.min(REPLAY_BYTES, entry.ring.length + bytes.length));
      const keep = joined.length - Math.min(joined.length, bytes.length);
      joined.set(entry.ring.subarray(entry.ring.length - keep), 0);
      joined.set(bytes.subarray(Math.max(0, bytes.length - joined.length)), keep);
      entry.ring = joined;
      const offset = entry.end;
      entry.end += bytes.length;
      window.__acpEmit('cliora:session-output', { sessionId: id, dataBase64: base64(bytes), offset });
    },
    /** A build log: coloured, wrapped lines. Ends with the answerable cursor query. */
    async fillTerminal(id, kilobytes, seed) {
      let line = 0;
      for (let sent = 0; sent < kilobytes * 1024;) {
        let block = '';
        while (block.length < 24 * 1024) {
          line += 1;
          block += `\x1b[38;5;${(line + seed) % 230 + 16}m${String(line).padStart(6)}\x1b[0m \x1b[1m${words[(line + seed) % words.length]}\x1b[0m ${prose(line + seed, 12)}\r\n`;
        }
        sent += block.length;
        this.write(id, block);
        await pause(4);
      }
      inputs.set(id, '');
      this.write(id, `\x1b[2Kend-of-${id}\r\n> \x1b[6n`);
      await until(`${id} answers a cursor query`, () => /\x1b\[\d+;\d+R/.test(inputs.get(id) ?? ''));
    },
    async fillConversation(id, turns, seed) {
      for (let turn = 1; turn <= turns; turn += 1) {
        const turnId = `turn-${turn}`;
        const own = { turnId, subagent: null };
        acp(id, { kind: 'item', item: { kind: 'message', id: `${turnId}-user`, role: 'user', text: prose(seed + turn, 24), truncated: false, ...own } });
        for (let step = 0; step < 3; step += 1) {
          const callId = `${turnId}-call-${step}`;
          acp(id, { kind: 'tool', call: {
            id: `tool:${callId}`, callId, title: step ? `npm run check-${step}` : `src/file-${turn}.ts`, toolKind: step ? 'execute' : 'edit', status: 'completed',
            content: step
              ? [{ type: 'text', text: Array.from({ length: 40 }, (_, line) => `${line} ${prose(seed + line + turn, 10)}`).join('\n'), truncated: false }]
              : [{ type: 'diff', path: `src/file-${turn}.ts`, oldText: code(turn, 60), newText: code(turn + 1, 64), truncated: false, change: 'modify', oldPath: null, isBinary: false, partial: false }],
            locations: [], rawInput: null, capabilities: [], permission: null, ...own,
          } });
        }
        const text = reply(seed + turn);
        for (let start = 0; start < text.length; start += 240) acp(id, { kind: 'chunk', messageId: `${turnId}-agent`, role: 'agent', text: text.slice(start, start + 240), truncated: false, ...own });
        if (turn % 4 === 0) await frame();
      }
      await pause(150);
    },
    /** Resolves with the time until the session's own content is in the pane and painted. */
    async select(id) {
      const target = await until(`tab ${id}`, () => tab(id));
      const started = performance.now();
      target.click();
      const ready = () => {
        const shown = pane(id);
        if (!shown || shown.hidden || !shown.clientHeight) return false;
        const log = shown.querySelector('[data-acp-timeline-frame] [role="log"]');
        if (!log) return !!shown.querySelector('.xterm-screen');
        return !!log.querySelector('[data-acp-row]') || !!log.querySelector('[data-acp-empty]');
      };
      await until(`pane ${id}`, () => ready() || null);
      await frame();
      return performance.now() - started;
    },
    /** Leaves the conversation in the middle of its history, as a reader does. */
    async readBack(id) {
      const log = pane(id)?.querySelector('[data-acp-timeline-frame] [role="log"]');
      if (!log) return;
      log.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true, cancelable: true }));
      log.scrollTop = Math.round(log.scrollHeight / 2);
      await frame();
      await pause(60);
    },
    async openPage(name) {
      const button = await until(`page ${name}`, () => [...document.querySelectorAll('nav button')].find((item) => item.getAttribute('aria-label') === name));
      button.click();
      await frame();
      await pause(120);
    },
    async readRecord(row) {
      const list = await until('records', () => document.querySelector('[aria-label="会话列表"]')?.querySelectorAll('button').length > 20 && document.querySelector('[aria-label="会话列表"]'));
      const rows = [...list.querySelectorAll('button')].filter((item) => /历史会话/.test(item.textContent));
      rows[row % rows.length].click();
      await pause(250);
    },
    /** The team or the comparison, as a page or, before that, as a dialog. Resolves with the time until its content is painted. */
    async openView(view) {
      const content = view === 'team' ? '[data-team-overview], [data-team-task], [data-team-task-card]' : '[data-compare-column], [data-compare-summary-card]';
      const target = await until(`entry of ${view}`, () => (
        view === 'team'
          ? document.querySelector('[data-rail-team]') ?? document.querySelector('[data-workbench-team-trigger]:not([data-rail-new-team])')
          : document.querySelector('[data-compare-group-summary]')
      ));
      const started = performance.now();
      target.click();
      await until(`content of ${view}`, () => [...document.querySelectorAll(content)].some((item) => item.checkVisibility()));
      await frame();
      return performance.now() - started;
    },
    async leaveView(id) {
      // Exercise Team Command Center view switches & right-hand SidePanel inspector open/close to catch DOM/listener/subscription leaks.
      if (document.querySelector('[data-team-workspace]')) {
        for (const [tab, readySel] of [['board', '[data-team-kanban]'], ['graph', '[data-team-graph]'], ['changes', '[data-team-changes]'], ['overview', '[data-team-overview]']]) {
          const tabEl = document.querySelector(`[data-team-tab="${tab}"]`);
          if (tabEl) {
            tabEl.click();
            await until(`team tab ${tab}`, () => document.querySelector(readySel)?.checkVisibility());
            await frame();
          }
        }
        const previewBtn = document.querySelector('[data-team-preview-member]');
        if (previewBtn) {
          previewBtn.click();
          await until('team member inspector', () => document.querySelector('[data-team-member-inspector]')?.checkVisibility());
          await frame();
          const closeBtn = document.querySelector('dialog[data-side-panel] [data-side-panel-close], dialog[data-side-panel] button[aria-label*="关闭"]');
          if (closeBtn) closeBtn.click();
          else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await until('team inspector closed', () => !document.querySelector('[data-team-member-inspector]'));
          await frame();
        }
      }
      const dialog = document.querySelector('dialog[open]');
      if (dialog) {
        const close = await until('close button', () => dialog.querySelector('[data-compare-summary-close]') ?? [...dialog.querySelectorAll('button')].find((item) => /关闭/.test(item.getAttribute('aria-label') ?? '')));
        close.click();
        await until('closed dialog', () => !document.querySelector('dialog[open]'));
      }
      await this.select(id);
    },
    async close(id) {
      const target = tab(id);
      if (!target) return;
      target.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
      await until(`close ${id}`, () => {
        if (!tab(id)) return true;
        const dialog = document.querySelector('dialog[open], [role="alertdialog"], [role="dialog"]');
        const confirm = dialog && [...dialog.querySelectorAll('button')].filter((item) => !item.disabled && /关闭|结束|停止|确定/.test(item.textContent) && !/取消/.test(item.textContent)).at(-1);
        confirm?.click();
        return false;
      });
    },
    probe: () => window.__memoryProbe(),
    pause,
  };
}
