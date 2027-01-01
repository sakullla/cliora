#!/usr/bin/env node
/**
 * Long-use memory benchmark of the web side with synthetic IPC: 14 mixed sessions fill up, are
 * switched, hidden behind other pages, idle and are closed. It never touches an installed Cliora.
 *
 *   npm run build && node scripts/measure-memory.mjs [--engine chromium|webkit] [--dist <folder>]
 *     [--scenario sessions|team|compare] [--terminals 8] [--conversations 6] [--turns 60] [--kilobytes 2048] [--idle 40] [--out <file.json>] [--snapshots <folder>]
 *
 * chromium: numbers after a forced collection. JS heap, nodes and listeners therefore exclude
 * garbage; what remains is a bounded cache, state in use, or a leak.
 * --scenario team | compare opens a team of three members with 60 tasks, or a comparison of four candidates, and
 * returns to a session, over and over; it also runs on a build that showed them in a dialog.
 * --snapshots also writes a heap snapshot of the idle and closed phases of the full run.
 * webkit (macOS, needs swiftc): a WKWebView of its own; `footprint` of its web content process,
 * before (`uncollectedMB`) and after a forced collection.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { installAcpMock, snapshot } from '../tests/ui/acpMock.ts';
import { installDesktopFeatureStubs } from '../tests/ui/fixtures.ts';
import { comparisonData, installHost, installProbes, teamData } from './memory-scenario.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({ options: {
  engine: { type: 'string', default: 'chromium' }, scenario: { type: 'string', default: 'sessions' }, dist: { type: 'string', default: 'dist' }, out: { type: 'string' },
  terminals: { type: 'string', default: '8' }, conversations: { type: 'string', default: '6' }, turns: { type: 'string', default: '60' },
  kilobytes: { type: 'string', default: '2048' }, idle: { type: 'string', default: '40' }, rounds: { type: 'string', default: '3' }, snapshots: { type: 'string' }, 'skip-baseline': { type: 'boolean', default: false },
} });
if (!['chromium', 'webkit'].includes(args.engine)) throw new Error('--engine must be chromium or webkit');
if (!['sessions', 'team', 'compare'].includes(args.scenario)) throw new Error('--scenario must be sessions, team or compare');
const size = { terminals: Number(args.terminals), conversations: Number(args.conversations), turns: Number(args.turns), kilobytes: Number(args.kilobytes) };

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
async function serveBuild() {
  const folder = path.resolve(args.dist);
  const server = createServer((request, response) => {
    const file = path.join(folder, path.normalize(decodeURIComponent(new URL(request.url, 'http://local').pathname)));
    const target = file.endsWith(path.sep) ? path.join(file, 'index.html') : file;
    if (!target.startsWith(folder) || !existsSync(target)) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': types[path.extname(target)] ?? 'application/octet-stream' }).end(readFileSync(target));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, stop: () => { server.close(); server.closeAllConnections(); } };
}

async function initScripts(count, view = null) {
  const scripts = [];
  const source = (value, arg) => typeof value === 'string' ? value : `(${value})(${arg === undefined ? '' : JSON.stringify(arg)});`;
  const collect = { addInitScript: async (value, arg) => { scripts.push(source(value, arg)); } };
  scripts.push(source(installProbes));
  await installAcpMock(collect, {
    sessions: Array.from({ length: count.terminals }, (_, index) => ({ id: `term-${index}`, toolId: 'codex', projectId: null, directory: `/work/terminal-${index}`, mode: 'normal', running: true, exitCode: null, startedAt: 1 })),
    conversations: Array.from({ length: count.conversations }, (_, index) => snapshot({ id: `chat-${index}`, directory: `/work/chat-${index}`, nativeSessionId: `native-${index}` })),
  });
  if (view) await installDesktopFeatureStubs(collect, { agentTeamsEnabled: true, teams: view === 'team' ? [teamData()] : [], compareGroups: view === 'compare' ? [comparisonData(count.conversations)] : [] });
  scripts.push(source(installHost, { records: 600 }));
  return scripts;
}

const footprint = (pid) => {
  const text = execFileSync('/usr/bin/footprint', ['-p', String(pid)], { encoding: 'utf8' });
  const match = /Footprint:\s*([\d.]+)\s*(KB|MB|GB)/.exec(text);
  const megabytes = match ? Number(match[1]) * ({ KB: 1 / 1024, MB: 1, GB: 1024 })[match[2]] : null;
  const category = (name) => {
    const line = text.split('\n').find((item) => item.trimEnd().endsWith(name));
    const found = line && /^\s*([\d.]+)\s*(KB|MB|GB|B)/.exec(line);
    return found ? Number(found[1]) * ({ B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 })[found[2]] : 0;
  };
  return { footprintMB: megabytes, webkitMallocMB: category('WebKit Malloc'), graphicsMB: category('(graphics)') };
};

async function openChromium(url, scripts) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  for (const content of scripts) await page.addInitScript({ content });
  await page.goto(url);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
  const browserCdp = await browser.newBrowserCDPSession();
  return {
    errors,
    run: (source) => page.evaluate(source),
    /** CPU milliseconds of the page's main thread so far: unlike a clock, not inflated by a busy machine. */
    cpu: async () => (await cdp.send('Performance.getMetrics')).metrics.find((item) => item.name === 'TaskDuration').value * 1000,
    async measure() {
      for (let pass = 0; pass < 3; pass += 1) await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      const read = (name) => metrics.find((item) => item.name === name)?.value ?? 0;
      const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
      const renderer = processInfo.filter((item) => item.type === 'renderer').at(-1);
      return {
        jsHeapMB: read('JSHeapUsedSize') / 1048576, nodes: read('Nodes'), listeners: read('JSEventListeners'),
        ...(process.platform === 'darwin' && renderer ? { footprintMB: footprint(renderer.id).footprintMB } : {}),
        ...await page.evaluate(() => window.__memoryProbe()),
      };
    },
    async snapshot(file) {
      const out = createWriteStream(file);
      const write = ({ chunk }) => out.write(chunk);
      cdp.on('HeapProfiler.addHeapSnapshotChunk', write);
      await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
      cdp.off('HeapProfiler.addHeapSnapshotChunk', write);
      await new Promise((resolve) => out.end(resolve));
    },
    close: () => browser.close(),
  };
}

async function openWebkit(url, scripts) {
  if (process.platform !== 'darwin') throw new Error('--engine webkit needs macOS');
  const folder = mkdtempSync(path.join(os.tmpdir(), 'cliora-memory-webkit-'));
  const binary = path.join(folder, 'memory-webkit-host');
  execFileSync('swiftc', ['-O', '-o', binary, path.join(root, 'scripts/memory-webkit-host.swift')], { stdio: 'inherit' });
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', (line) => waiting.shift()?.(JSON.parse(line)));
  const failure = new Promise((_, reject) => child.once('exit', (code) => reject(new Error(`WebKit host exited with ${code}`))));
  failure.catch(() => {});
  const send = async (message) => {
    const answer = new Promise((resolve) => waiting.push(resolve));
    child.stdin.write(`${JSON.stringify(message)}\n`);
    const reply = await Promise.race([answer, failure]);
    if (reply.error) throw new Error(reply.error);
    return reply;
  };
  await send({ op: 'open', url, scripts });
  return {
    errors: [],
    run: async (source) => (await send({ op: 'run', source: `return await (${source});` })).value,
    async measure() {
      // First as the process stands after its own idle timers, then after a forced collection:
      // the difference is garbage, what is left beyond the live state is heap not given back.
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await wait(8_000);
      const { pid } = await send({ op: 'pid' });
      const { footprintMB: uncollectedMB } = footprint(pid);
      const { collected } = await send({ op: 'collect' });
      await wait(5_000);
      return { uncollectedMB, collected, ...footprint(pid), ...(await send({ op: 'run', source: 'return window.__memoryProbe();' })).value };
    },
    async close() { child.kill(); rmSync(folder, { recursive: true, force: true }); },
  };
}

async function scenario(url, count, full) {
  const page = await (args.engine === 'webkit' ? openWebkit : openChromium)(url, await initScripts(count));
  const phases = {};
  const ids = [...Array.from({ length: count.terminals }, (_, index) => `term-${index}`), ...Array.from({ length: count.conversations }, (_, index) => `chat-${index}`)];
  // Terminals and conversations alternate, as in ordinary use.
  const order = [...ids].sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]) || a.localeCompare(b));
  const phase = async (name) => { phases[name] = await page.measure(); process.stderr.write(`  ${name}: ${JSON.stringify(phases[name], (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value)}\n`);
    if (full && args.snapshots && page.snapshot && ['idle', 'closed'].includes(name)) { mkdirSync(args.snapshots, { recursive: true }); await page.snapshot(path.join(args.snapshots, `${name}.heapsnapshot`)); }
  };
  const call = (source) => page.run(source);
  const switches = { terminal: [], conversation: [], terminalAfterIdle: [], conversationAfterIdle: [] };
  const cpu = {};
  const select = async (id, after = '') => {
    const kind = `${id.startsWith('chat') ? 'conversation' : 'terminal'}${after}`;
    const before = await page.cpu?.();
    switches[kind].push(await call(`window.__memory.select('${id}')`));
    if (before !== undefined) (cpu[kind] ??= []).push(await page.cpu() - before);
  };
  try {
    await call(`window.__memory.select('${order[0]}').then(() => null)`);
    await call('window.__memory.pause(1500).then(() => null)');
    await phase('started');
    for (const [index, id] of order.entries()) {
      await call(id.startsWith('term')
        ? `window.__memory.fillTerminal('${id}', ${size.kilobytes}, ${index * 7}).then(() => null)`
        : `window.__memory.fillConversation('${id}', ${size.turns}, ${index * 100}).then(() => null)`);
    }
    await phase('filled');
    for (let round = 0; round < Number(args.rounds); round += 1) for (const id of order) {
      await select(id);
      if (round === 1 && id.startsWith('chat') && Number(id.split('-')[1]) % 2) await call(`window.__memory.readBack('${id}').then(() => null)`);
      await call('window.__memory.pause(120).then(() => null)');
    }
    await phase('switched');
    const pages = async (times) => {
      for (let turn = 0; turn < times; turn += 1) {
        await call("window.__memory.openPage('记录').then(() => null)");
        for (let row = 0; row < 3; row += 1) await call(`window.__memory.readRecord(${turn * 3 + row}).then(() => null)`);
        for (const name of ['首页', '工具', '资料库']) await call(`window.__memory.openPage('${name}').then(() => null)`);
      }
    };
    await pages(2);
    await phase('pages');
    // The same visits again: growth from here is a leak, not a first use.
    if (full) { await pages(6); await phase('pagesAgain'); }
    await call("window.__memory.openPage('工作台').then(() => null)");
    await call(`window.__memory.pause(${Number(args.idle) * 1000}).then(() => null)`);
    await phase('idle');
    if (full) {
      for (const id of order) await select(id, 'AfterIdle');
      await call('window.__memory.pause(500).then(() => null)');
    }
    for (const id of order) await call(`window.__memory.close('${id}').then(() => null)`);
    await call('window.__memory.pause(6500).then(() => null)');
    await phase('closed');
  } finally {
    await page.close();
  }
  if (page.errors.length) throw new Error(`page errors: ${page.errors.join('; ')}`);
  const median = (list) => { const sorted = [...list].sort((a, b) => a - b); return sorted.length ? { median: sorted[sorted.length >> 1], max: sorted.at(-1) } : null; };
  return { phases, switchMs: Object.fromEntries(Object.entries(switches).map(([kind, list]) => [kind, median(list)])), switchCpuMs: Object.fromEntries(Object.entries(cpu).map(([kind, list]) => [kind, median(list)])) };
}

/** Opens one page of the workbench from the list of sessions and leaves it again, `visits` times and twice as often. */
async function viewScenario(url, view) {
  const visits = 20;
  const count = { terminals: 0, conversations: 4 };
  const page = await (args.engine === 'webkit' ? openWebkit : openChromium)(url, await initScripts(count, view));
  const phases = {};
  const times = { open: [], cpu: [] };
  const phase = async (name) => { phases[name] = await page.measure(); process.stderr.write(`  ${name}: ${JSON.stringify(phases[name], (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value)}\n`); };
  const visit = async (turns, record) => {
    for (let turn = 0; turn < turns; turn += 1) {
      const before = await page.cpu?.();
      const open = await page.run(`window.__memory.openView('${view}')`);
      if (record) { times.open.push(open); if (before !== undefined) times.cpu.push(await page.cpu() - before); }
      await page.run("window.__memory.pause(120).then(() => null)");
      await page.run(`window.__memory.leaveView('chat-${turn % count.conversations}').then(() => null)`);
    }
    // Every phase ends on the same session, or the released conversations would differ between them.
    for (let index = count.conversations - 1; index >= 0; index -= 1) await page.run(`window.__memory.select('chat-${index}').then(() => null)`);
    await page.run('window.__memory.pause(2000).then(() => null)');
  };
  try {
    for (let index = 0; index < count.conversations; index += 1) {
      await page.run(`window.__memory.select('chat-${index}').then(() => null)`);
      await page.run(`window.__memory.fillConversation('chat-${index}', 20, ${index * 100}).then(() => null)`);
    }
    await page.run('window.__memory.pause(1500).then(() => null)');
    await phase('filled');
    await visit(1, false);
    await phase('firstVisit');
    await visit(visits, true);
    await phase('visited');
    // The same visits again, twice as many: growth from here is a leak, not a first use.
    await visit(visits * 2, true);
    await phase('visitedAgain');
    await page.run(`window.__memory.pause(${Number(args.idle) * 1000}).then(() => null)`);
    await phase('idle');
  } finally { await page.close(); }
  if (page.errors.length) throw new Error(`page errors: ${page.errors.join('; ')}`);
  const middle = (list) => { const sorted = [...list].sort((a, b) => a - b); return sorted.length ? { median: sorted[sorted.length >> 1], max: sorted.at(-1) } : null; };
  return { phases, openMs: middle(times.open), openCpuMs: middle(times.cpu) };
}

const preview = await serveBuild();
if (args.scenario !== 'sessions') {
  try {
    process.stderr.write(`${args.scenario}\n`);
    const report = JSON.stringify({ engine: args.engine, scenario: args.scenario, run: await viewScenario(preview.url, args.scenario) }, (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value, 2);
    if (args.out) writeFileSync(args.out, `${report}\n`);
    console.log(report);
  } finally { preview.stop(); }
} else try {
  // One session of each kind through the same steps: what the application keeps once its pages,
  // fonts and highlighters were used at all. The end of the full run is compared with it.
  process.stderr.write('warm baseline (1 terminal + 1 conversation)\n');
  const baseline = args['skip-baseline'] ? { phases: { closed: {} } } : await scenario(preview.url, { terminals: 1, conversations: 1 }, false);
  process.stderr.write(`full run (${size.terminals} terminals + ${size.conversations} conversations)\n`);
  const run = await scenario(preview.url, size, true);
  const report = { engine: args.engine, size, baseline, run, closedMinusBaseline: Object.fromEntries(Object.entries(run.phases.closed).map(([key, value]) => [key, typeof value === 'number' ? value - (baseline.phases.closed[key] ?? 0) : value])) };
  const rounded = JSON.stringify(report, (_, value) => typeof value === 'number' ? Math.round(value * 10) / 10 : value, 2);
  if (args.out) writeFileSync(args.out, `${rounded}\n`);
  console.log(rounded);
} finally {
  preview.stop();
}
