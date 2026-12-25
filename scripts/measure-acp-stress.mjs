#!/usr/bin/env node
/**
 * Main-thread stress benchmark of ACP conversations with synthetic IPC. It never touches an
 * installed Cliora. The host side lives in this process and delivers events as Tauri does: one
 * evaluated script per batch, whose payload is JavaScript source.
 *
 *   npm run build && node scripts/measure-acp-stress.mjs [--engine chromium|webkit] [--dist <folder>]
 *     [--only boot,stream] [--hidden 120] [--legacy] [--out <file.json>]
 *
 * --legacy models the host before flow control: batches are sent whether or not the page keeps up.
 * Chromium reports each main-thread task by wall and by CPU time (`cpu*`); the CPU numbers are the
 * ones to compare on a busy machine. WebKit reports the longest gap of the event loop.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { installAcpMock, snapshot } from '../tests/ui/acpMock.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({ options: {
  engine: { type: 'string', default: 'chromium' }, dist: { type: 'string', default: 'dist' }, out: { type: 'string' },
  only: { type: 'string' }, hidden: { type: 'string', default: '20' }, seconds: { type: 'string', default: '10' },
  legacy: { type: 'boolean', default: false }, profile: { type: 'string' },
} });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const words = 'session buffer render adapter launch history 终端 会话 内存 记录 worktree snapshot token stream commit review queue project'.split(' ');
const prose = (seed, count) => Array.from({ length: count }, (_, index) => words[(seed * 31 + index * 17 + (index >> 2)) % words.length]).join(' ');
const code = (seed, lines) => Array.from({ length: lines }, (_, line) => `export const value_${seed}_${line} = compute({ index: ${line}, name: '${words[(seed + line) % words.length]}' });`).join('\n');
const reply = (seed) => `## 第 ${seed} 轮\n\n${prose(seed, 40)}\n\n- ${prose(seed + 1, 8)}\n- \`value_${seed}\` ${prose(seed + 3, 8)}\n\n\`\`\`ts\n${code(seed, 8)}\n\`\`\`\n\n| 名称 | 用量 |\n| --- | --- |\n| item | ${seed} |\n\n${prose(seed + 9, 30)}\n\n`;

function history(conversation, count) {
  const items = [];
  for (let turn = 0; items.length < count; turn += 1) {
    const own = { turnId: `turn-${turn}`, subagent: null };
    items.push({ kind: 'message', id: `u-${turn}`, role: 'user', text: prose(turn + conversation, 20), truncated: false, ...own });
    for (let step = 0; step < 6; step += 1) items.push(tool(`c-${turn}-${step}`, own, step % 3
      ? { title: `npm run check-${step}`, toolKind: 'execute', content: [{ type: 'text', text: Array.from({ length: 20 }, (_, line) => `${line} ${prose(turn + line, 9)}`).join('\n'), truncated: false }] }
      : { title: `src/file-${turn}.ts`, toolKind: 'edit', content: [{ type: 'diff', path: `src/file-${turn}.ts`, oldText: code(turn, 12), newText: code(turn + 1, 14), truncated: false, change: 'modify', oldPath: null, isBinary: false, partial: false }] }));
    items.push({ kind: 'message', id: `a-${turn}`, role: 'agent', text: reply(turn), truncated: false, ...own });
    items.push({ kind: 'turn', id: `turn-${turn}-end`, turnId: `turn-${turn}`, reason: 'end_turn' });
  }
  return items.slice(0, count);
}
function tool(callId, own, extra) {
  return { kind: 'tool', id: `tool:${callId}`, callId, title: callId, toolKind: 'other', status: 'completed', content: [], locations: [], rawInput: null, capabilities: [], permission: null, output: null, ...own, ...extra };
}

/** Runs in the page before the application. */
function installStress() {
  const gaps = [];
  let last = performance.now();
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { const now = performance.now(); if (now - last > 50) gaps.push([last, now - last]); last = now; setTimeout(() => { last = Math.max(last, performance.now() - 8); channel.port2.postMessage(0); }, 4); };
  channel.port2.postMessage(0);
  const keys = [];
  addEventListener('keydown', (event) => { const at = event.timeStamp; requestAnimationFrame(() => setTimeout(() => keys.push(performance.now() - at), 0)); }, true);
  const ipc = { list: 0, listBytes: 0, session: 0, sessionBytes: 0, eventBytes: 0, batches: 0, events: 0, acked: 0 };
  // A hidden window runs no frames and its timers fire once a second.
  const held = [];
  let hidden = false;
  const frame = window.requestAnimationFrame.bind(window);
  const timeout = window.setTimeout.bind(window);
  let frameId = 1e9;
  window.requestAnimationFrame = (callback) => { if (!hidden) return frame(callback); const id = frameId += 1; held.push([id, callback]); return id; };
  const cancel = window.cancelAnimationFrame.bind(window);
  window.cancelAnimationFrame = (id) => { const index = held.findIndex((entry) => entry[0] === id); if (index >= 0) held.splice(index, 1); else cancel(id); };
  window.setTimeout = (callback, ms, ...rest) => timeout(callback, hidden ? Math.max(1000, ms ?? 0) : ms, ...rest);
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  window.__stress = {
    ipc,
    held: () => held.length,
    setHidden(value) {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
      if (!value) for (const [, callback] of held.splice(0)) frame(callback);
    },
    deliver(payload, bytes, batch) {
      ipc.eventBytes += bytes; ipc.batches += 1; ipc.events += payload.length;
      window.__acpEmit('cliora:acp-events', batch === null ? payload : { batch, events: payload });
      return true;
    },
    reset() { gaps.length = 0; keys.length = 0; last = performance.now(); for (const key of Object.keys(ipc)) ipc[key] = 0; },
    read: () => ({ gapMax: Math.max(0, ...gaps.map((item) => item[1])), gapTotal: gaps.reduce((sum, item) => sum + item[1], 0), keyMax: Math.max(0, ...keys), keys: keys.length, ipc: { ...ipc } }),
    frame: () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))),
    async until(source, limit = 60_000) {
      const check = (0, eval)(`(() => (${source}))`);
      const started = performance.now();
      while (!check()) { if (performance.now() - started > limit) throw new Error(`stress timed out: ${source}`); await new Promise((resolve) => timeout(resolve, 10)); }
      return performance.now() - started;
    },
  };
}

/** Runs in the page after the mock: snapshots come from the host in this process, as JSON text. */
function installHost(initial) {
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  const { ipc } = window.__stress;
  window.__stressSnapshots = initial;
  internals.invoke = async (command, given = {}) => {
    if (command === 'list_acp_sessions') {
      // Answered like the host: nothing the window holds, and about a million characters at once.
      const known = given.known ?? {};
      const rows = [];
      let length = 0;
      for (const [id, item] of Object.entries(window.__stressSnapshots)) {
        if (given.known && known[id] >= item.seq) continue;
        if (given.known && rows.length && length + item.text.length > 1_000_000) break;
        rows.push(item.text);
        length += item.text.length;
      }
      const text = `[${rows.join(',')}]`;
      ipc.list += 1; ipc.listBytes += text.length;
      // A real answer arrives in a task of its own.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return JSON.parse(text);
    }
    if (command === 'acp_session') { const { text } = window.__stressSnapshots[given.sessionId]; ipc.session += 1; ipc.sessionBytes += text.length; return JSON.parse(text); }
    if (command === 'acp_events_ack') { ipc.acked = Math.max(ipc.acked, given.batch); return null; }
    if (command === 'acp_cancel' && window.__stressHang) return new Promise(() => {});
    return invoke(command, given);
  };
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
async function serveBuild() {
  const folder = path.resolve(args.dist);
  const server = createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, 'http://local').pathname);
    const file = path.join(folder, path.normalize(name.endsWith('/') ? `${name}index.html` : name));
    if (!file.startsWith(folder) || !existsSync(file)) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, stop: () => { server.close(); server.closeAllConnections(); } };
}

async function openChromium(url, scripts) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ args: ['--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  for (const content of scripts) await page.addInitScript({ content });
  const cdp = await page.context().newCDPSession(page);
  let trace = [];
  cdp.on('Tracing.dataCollected', ({ value }) => { for (const event of value) if (event.name === 'RunTask' || event.name === 'ThreadControllerImpl::RunTask' || event.name === 'thread_name') trace.push(event); });
  const start = async () => { trace = []; await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', '__metadata'], excludedCategories: ['*'] } }); };
  const stop = async () => {
    const done = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    await done;
    const threads = new Set(trace.filter((item) => item.name === 'thread_name' && item.args?.name === 'CrRendererMain').map((item) => `${item.pid}:${item.tid}`));
    const tasks = trace.filter((item) => item.ph === 'X' && item.name === 'RunTask' && threads.has(`${item.pid}:${item.tid}`));
    const long = tasks.filter((item) => item.dur > 50_000);
    return {
      taskMax: Math.max(0, ...tasks.map((item) => item.dur)) / 1000, longTotal: long.reduce((sum, item) => sum + item.dur, 0) / 1000, longCount: long.length,
      cpuTaskMax: Math.max(0, ...tasks.map((item) => item.tdur ?? 0)) / 1000, cpuOver200: tasks.filter((item) => (item.tdur ?? 0) > 200_000).length, cpuTotal: tasks.reduce((sum, item) => sum + (item.tdur ?? 0), 0) / 1000,
    };
  };
  return {
    errors, start, stop,
    open: () => page.goto(url),
    run: (source) => page.evaluate(source),
    key: async () => { await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }); },
    emit: (source) => cdp.send('Runtime.evaluate', { expression: source, returnByValue: true }),
    profile: args.profile ? { start: async () => { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start'); }, stop: async (name) => writeFileSync(`${args.profile}-${name}.cpuprofile`, JSON.stringify((await cdp.send('Profiler.stop')).profile)) } : null,
    close: () => browser.close(),
  };
}

async function openWebkit(url, scripts) {
  if (process.platform !== 'darwin') throw new Error('--engine webkit needs macOS');
  const folder = mkdtempSync(path.join(os.tmpdir(), 'cliora-stress-webkit-'));
  const binary = path.join(folder, 'host');
  execFileSync('swiftc', ['-O', '-o', binary, path.join(root, 'scripts/memory-webkit-host.swift')], { stdio: 'inherit' });
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let ids = 0;
  createInterface({ input: child.stdout }).on('line', (line) => { const value = JSON.parse(line); const id = value.id ?? 'open'; waiting.get(id)?.(value); waiting.delete(id); });
  child.once('exit', (code) => { for (const answer of waiting.values()) answer({ error: `WebKit host exited with ${code}` }); waiting.clear(); });
  const send = async (message) => {
    const id = message.op === 'open' ? 'open' : ids += 1;
    const answer = new Promise((resolve) => waiting.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ ...message, id })}\n`);
    const value = await answer;
    if (value.error) throw new Error(value.error);
    return value.value;
  };
  const run = (source) => send({ op: 'run', source: `return await (${source});` });
  return {
    errors: [], start: async () => {}, stop: async () => ({}), profile: null,
    open: () => send({ op: 'open', url, scripts }), run,
    key: () => run(`(document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true })), document.execCommand('insertText', false, 'a'), null)`),
    emit: (source) => send({ op: 'evaluate', source }),
    async close() { child.kill(); rmSync(folder, { recursive: true, force: true }); },
  };
}

const COUNTS = [2000, 500, 700, 900, 1100, 1300, 1500, 1700, 1900, 2000];
const id = (index) => `chat-${index}`;

/** One page with ten conversations and the host that feeds it. */
async function open(url, conversations) {
  const state = new Map(conversations.map((item) => [item.id, item]));
  const text = () => Object.fromEntries([...state].map(([key, item]) => [key, { seq: item.seq, text: JSON.stringify(item) }]));
  const scripts = [];
  const source = (value, arg) => typeof value === 'string' ? value : `(${value})(${arg === undefined ? '' : JSON.stringify(arg)});`;
  scripts.push(source(installStress));
  await installAcpMock({ addInitScript: async (value, arg) => { scripts.push(source(value, arg)); } }, { conversations: conversations.map((item) => ({ ...item, timeline: [] })) });
  scripts.push(source(installHost, text()));
  const page = await (args.engine === 'webkit' ? openWebkit : openChromium)(url, scripts);

  // The pump: a 12 ms window, chunks into one message join, a tool keeps its newest copy.
  const queue = [];
  let sent = 0;
  let done = 0;
  let opened = false;
  let maxOutstanding = 0;
  let maxQueue = 0;
  let maxOutstandingBytes = 0;
  let outstandingBytes = 0;
  let maxBatchBytes = 0;
  const push = (sessionId, update) => {
    const item = state.get(sessionId);
    item.seq += 1;
    if (update.kind === 'chunk') {
      let message = item.timeline.at(-1)?.id === update.messageId ? item.timeline.at(-1) : item.timeline.find((entry) => entry.id === update.messageId);
      if (!message) item.timeline.push(message = { kind: 'message', id: update.messageId, role: update.role, text: '', truncated: false, turnId: update.turnId, subagent: null });
      message.text += update.text;
    } else if (update.kind === 'tool') {
      const at = item.timeline.findLastIndex((entry) => entry.id === update.call.id);
      if (at < 0) item.timeline.push({ kind: 'tool', ...update.call }); else item.timeline[at] = { kind: 'tool', ...update.call };
    } else if (update.kind === 'status') Object.assign(item, update.status);
    else if (update.kind === 'item') item.timeline.push(update.item);
    const event = { sessionId, seq: item.seq, ...update };
    const previous = queue.findLastIndex((entry) => entry.sessionId === sessionId);
    const before = queue[previous];
    if (before && update.kind === 'chunk' && before.kind === 'chunk' && before.messageId === update.messageId) { before.text += update.text; before.seq = event.seq; }
    else if (update.kind === 'tool') {
      // Like the host: the newest copy of a call stays, with its first one where others came between.
      const copies = queue.flatMap((entry, at) => (entry.sessionId === sessionId && entry.kind === 'tool' && entry.call.id === update.call.id ? [at] : []));
      if (copies.length > 1 || (copies.length && copies[0] === previous)) queue.splice(copies.at(-1), 1);
      queue.push(event);
    }
    else queue.push(event);
    maxQueue = Math.max(maxQueue, queue.length);
  };
  // The host after flow control (`src-tauri/src/acp/delivery.rs`): two batches on their way,
  // a quarter of a megabyte each, paced by their size.
  let notBefore = 0;
  const pump = setInterval(() => {
    if (!queue.length || (!args.legacy && (sent - done >= 2 || Date.now() < notBefore))) return;
    let count = 0;
    let size = 0;
    while (count < Math.min(512, queue.length)) {
      const next = args.legacy ? 0 : JSON.stringify(queue[count]).length;
      if (count && size + next > 256 * 1024) break;
      size += next;
      count += 1;
    }
    notBefore = Date.now() + Math.min(150, size / 4096);
    const payload = JSON.stringify(queue.splice(0, count));
    const bytes = Buffer.byteLength(payload);
    const batchId = sent += 1;
    outstandingBytes += bytes;
    maxBatchBytes = Math.max(maxBatchBytes, bytes);
    maxOutstanding = Math.max(maxOutstanding, sent - done);
    maxOutstandingBytes = Math.max(maxOutstandingBytes, outstandingBytes);
    void page.emit(`window.__stress.deliver(${payload}, ${bytes}, ${args.legacy ? null : batchId})`).catch(() => {}).finally(() => { done += 1; outstandingBytes -= bytes; });
  }, 12);
  const drained = async () => { const limit = Date.now() + 180_000; while (queue.length || sent !== done) { if (Date.now() > limit) throw new Error('the page never caught up'); await wait(20); } };
  const select = async (key) => {
    await page.run(`window.__stress.until('document.querySelector(\\'[role="tab"][data-session-id="${key}"]\\')').then(() => null)`);
    const started = Date.now();
    await page.run(`(document.querySelector('[role="tab"][data-session-id="${key}"]').click(), null)`);
    await page.run(`window.__stress.until('(() => { const pane = document.querySelector(\\'[data-acp-body="${key}"] [role="log"]\\'); return pane && pane.clientHeight && pane.querySelector("[data-acp-row]"); })()').then(() => null)`);
    return Date.now() - started;
  };
  const goto = async (name) => {
    await page.run(`window.__stress.until('[...document.querySelectorAll("nav button")].some((item) => item.getAttribute("aria-label") === "${name}")').then(() => null)`);
    await page.run(`([...document.querySelectorAll('nav button')].find((item) => item.getAttribute('aria-label') === '${name}').click(), null)`);
    await page.run('window.__stress.frame().then(() => null)');
  };
  const publish = () => page.run(`(window.__stressSnapshots = ${JSON.stringify(text())}, null)`);
  const measure = async (name, action) => {
    if (opened) await page.run('(window.__stress.reset(), null)');
    maxOutstanding = maxQueue = maxOutstandingBytes = maxBatchBytes = 0;
    await page.start();
    await page.profile?.start();
    const extra = await action();
    await drained();
    const catchUp = Date.now();
    await page.run('window.__stress.frame().then(() => null)');
    await page.profile?.stop(name);
    const trace = await page.stop();
    const result = { ...trace, ...(await page.run('window.__stress.read()')), maxOutstanding, maxQueue, maxOutstandingBytes, maxBatchBytes, settleMs: Date.now() - catchUp, ...extra };
    process.stderr.write(`${name}: ${JSON.stringify(result, (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value)}\n`);
    return result;
  };
  return { page, load: async () => { await page.open(); opened = true; }, state, push, select, goto, publish, measure, drained, close: async () => { clearInterval(pump); await page.close(); } };
}

const running = (session) => ({ kind: 'status', status: { state: 'running', foreground: session.foreground, background: session.background, pending: [], lastTurnReason: '', endReason: '' } });

/** Typing every quarter second while `action` runs. */
async function typing(host, key, seconds, tick, everyMs = 20) {
  await host.page.run(`(document.querySelector('[data-acp-body="${key}"] [data-acp-bottom-dock] textarea')?.focus(), null)`);
  const end = Date.now() + seconds * 1000;
  let keyed = 0;
  let step = 0;
  const pending = [];
  const started = Date.now();
  while (Date.now() < end) {
    // Paced by the clock: a slow page must not slow the agent down.
    while (step * everyMs < Date.now() - started) { tick(step); step += 1; }
    if (Date.now() - keyed > 250) { keyed = Date.now(); pending.push(host.page.key()); }
    await wait(5);
  }
  await Promise.all(pending);
}

const scenarios = {
  /** The first reads after a start, with everything the host holds. */
  async boot(url) {
    const host = await fresh(url, false);
    const result = await host.measure('boot', async () => {
      await host.load();
      await host.goto('工作台');
      return { firstRowsMs: await host.select(id(0)) };
    });
    return [host, result];
  },
  /** Leaving for other pages and coming back, nothing streaming. */
  async pages(url) {
    const host = await fresh(url);
    return [host, await host.measure('pages', async () => {
      for (let round = 0; round < 4; round += 1) for (const name of ['首页', '工具', '工作台']) { await host.goto(name); await wait(150); }
      for (let index = 0; index < 10; index += 1) { await host.select(id(index)); await wait(100); }
    })];
  },
  /** Three replies at 50 updates a second each, one of them in view. */
  async stream(url) {
    const host = await fresh(url);
    for (let index = 0; index < 3; index += 1) host.push(id(index), running(host.state.get(id(index))));
    return [host, await host.measure('stream', () => typing(host, id(0), Number(args.seconds), (step) => {
      for (let index = 0; index < 3; index += 1) {
        const own = { messageId: `live-${step >> 9}`, role: 'agent', truncated: false, turnId: 'turn-live', subagent: null };
        host.push(id(index), { kind: 'chunk', ...own, text: reply(step).slice(0, 220) + (step % 4 ? '' : '\n```\n\n') });
      }
    }))];
  },
  /** One reply of the longest length the host keeps (200 000 characters), Markdown with code. */
  async long(url) { return oneMessage(url, 'long', (step) => reply(step)); },
  /** The same length without a single line break. */
  async line(url) { return oneMessage(url, 'line', (step) => prose(step, 60)); },
  /** One unbroken token: no spaces, as base64 or minified output has. */
  async token(url) { return oneMessage(url, 'token', () => 'aB3_/x*[('.repeat(45)); },
  /** A command whose output grows; every update carries the whole call, as the host sends it. */
  async tools(url) {
    const host = await fresh(url);
    host.push(id(0), running(host.state.get(id(0))));
    const output = Array.from({ length: 6 }, () => '');
    return [host, await host.measure('tools', () => typing(host, id(0), Number(args.seconds), (step) => {
      const slot = step % 6;
      if (output[slot].length < 195_000) output[slot] += `${Array.from({ length: 12 }, (_, line) => `${step}-${line} ${prose(step + line, 12)}`).join('\n')}\n`;
      const { kind: _, ...call } = tool(`live-${slot}`, { turnId: 'turn-live', subagent: null }, { title: `npm run watch-${slot}`, toolKind: 'execute', status: 'in_progress', content: [{ type: 'text', text: output[slot], truncated: false }] });
      host.push(id(0), { kind: 'tool', call });
    }, 10))];
  },
  /** Three replies while the window is hidden, then back. */
  async hidden(url) {
    const host = await fresh(url);
    for (let index = 0; index < 3; index += 1) host.push(id(index), running(host.state.get(id(index))));
    await host.page.run('(window.__stress.setHidden(true), null)');
    const end = Date.now() + Number(args.hidden) * 1000;
    const started = Date.now();
    for (let step = 0; Date.now() < end;) {
      while (step * 20 < Date.now() - started) {
        for (let index = 0; index < 3; index += 1) {
          host.push(id(index), { kind: 'chunk', messageId: `live-${step >> 8}`, role: 'agent', truncated: false, turnId: 'turn-live', subagent: null, text: reply(step).slice(0, 220) });
          if (step % 5 === 0) { const { kind: _, ...call } = tool(`live-${step >> 5}`, { turnId: 'turn-live', subagent: null }, { title: 'npm test', toolKind: 'execute', content: [{ type: 'text', text: prose(step, 200), truncated: false }] }); host.push(id(index), { kind: 'tool', call }); }
        }
        step += 1;
      }
      await wait(10);
    }
    await host.publish();
    return [host, await host.measure('hidden', async () => {
      await host.page.run('(window.__stress.setHidden(false), null)');
      await host.page.run(`window.__stress.frame().then(() => null)`);
      await wait(1500);
    })];
  },
  /** Going through all conversations while three stream. */
  async switching(url) {
    const host = await fresh(url);
    for (let index = 0; index < 3; index += 1) host.push(id(index), running(host.state.get(id(index))));
    let step = 0;
    const feed = setInterval(() => { step += 1; for (let index = 0; index < 3; index += 1) host.push(id(index), { kind: 'chunk', messageId: 'live', role: 'agent', truncated: false, turnId: 'turn-live', subagent: null, text: reply(step).slice(0, 200) }); }, 40);
    try {
      return [host, await host.measure('switching', async () => {
        const times = [];
        for (let round = 0; round < 2; round += 1) for (let index = 0; index < 10; index += 1) { times.push(await host.select(id(index))); await wait(200); }
        clearInterval(feed);
        return { switchMaxMs: Math.max(...times) };
      })];
    } finally { clearInterval(feed); }
  },
  /** An agent that never answers a stop: the rest of the window stays usable. */
  async stuck(url) {
    const host = await fresh(url);
    host.push(id(0), running(host.state.get(id(0))));
    await host.drained();
    await host.page.run('(window.__stressHang = true, null)');
    return [host, await host.measure('stuck', async () => {
      await host.page.run(`(document.querySelector('[data-acp-body="${id(0)}"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), null)`);
      await typing(host, id(0), 1, () => {});
      const switchMs = await host.select(id(1));
      await host.goto('首页');
      await host.goto('工作台');
      return { switchMs };
    })];
  },
};

async function fresh(url, ready = true) {
  const host = await open(url, COUNTS.map((count, index) => snapshot({ id: id(index), directory: `/work/chat-${index}`, nativeSessionId: `native-${index}`, timeline: history(index, count) })));
  if (ready) {
    await host.load();
    await host.goto('工作台');
    await host.select(id(0));
    await wait(1500);
  }
  return host;
}

async function oneMessage(url, name, piece) {
  const host = await fresh(url);
  host.push(id(0), running(host.state.get(id(0))));
  let length = 0;
  return [host, await host.measure(name, async () => {
    await typing(host, id(0), Number(args.seconds), (step) => {
      if (length >= 200_000) return;
      const text = piece(step).slice(0, 200_000 - length);
      length += text.length;
      host.push(id(0), { kind: 'chunk', messageId: 'live', role: 'agent', truncated: false, turnId: 'turn-live', subagent: null, text });
    });
    const settled = { ...running(host.state.get(id(0))).status, state: 'ready' };
    host.push(id(0), { kind: 'item', item: { kind: 'turn', id: 'turn-live-end', turnId: 'turn-live', reason: 'end_turn' } });
    host.push(id(0), { kind: 'status', status: settled });
    await host.drained();
    await wait(800);
    return { length };
  })];
}

const preview = await serveBuild();
const report = {};
try {
  for (const name of args.only ? args.only.split(',') : Object.keys(scenarios)) {
    const [host, result] = await scenarios[name](preview.url);
    report[name] = result;
    const { errors } = host.page;
    await host.close();
    if (errors.length) throw new Error(`${name}: page errors: ${errors.join('; ')}`);
  }
} finally {
  preview.stop();
}
const rounded = JSON.stringify({ engine: args.engine, legacy: args.legacy, report }, (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value, 2);
if (args.out) writeFileSync(args.out, `${rounded}\n`);
console.log(rounded);
