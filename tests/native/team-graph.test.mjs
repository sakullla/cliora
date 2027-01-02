import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { layoutGraph } from '../../src/features/team/graph/graphLayout.ts';
import { foldEdges, foldFinished, moveFrom, readingOrder, relatedTasks } from '../../src/features/team/graph/graphModel.ts';

const metrics = { nodeWidth: 208, nodeHeight: 60, columnGap: 64, rowGap: 20, laneGap: 12, partGap: 44, margin: 24 };
const lines = (text) => text.trim().split(/\s+/).filter(Boolean).map((pair) => ({ from: pair.split('>')[0], to: pair.split('>')[1] }));
const layout = (ids, edges) => layoutGraph(ids, edges, metrics);

/** Small repeatable random numbers. */
function random(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

function randomGraph(count, seed, perTask = 2, reachBack = 30) {
  const next = random(seed);
  const ids = Array.from({ length: count }, (_, i) => `t${String(i).padStart(4, '0')}`);
  const edges = [];
  for (let i = 1; i < count; i += 1) {
    for (let j = Math.floor(next() * (perTask + 1)); j > 0; j -= 1) edges.push({ from: ids[Math.max(0, i - 1 - Math.floor(next() * reachBack))], to: ids[i] });
  }
  return { ids, edges };
}

/** Points along a path of M, H and C commands. */
function pointsOf(path) {
  const points = [];
  let at = [0, 0];
  for (const [, command, rest] of path.matchAll(/([MHC])([^MHC]+)/g)) {
    const n = rest.split(' ').map(Number);
    assert.ok(n.every(Number.isFinite), path);
    if (command === 'M') at = n;
    else {
      const [a, b, c, d] = command === 'H' ? [at, at, [n[0], at[1]], [n[0], at[1]]] : [at, [n[0], n[1]], [n[2], n[3]], [n[4], n[5]]];
      for (let i = 0; i <= 24; i += 1) {
        const s = i / 24;
        const mix = (k) => (1 - s) ** 3 * a[k] + 3 * (1 - s) ** 2 * s * b[k] + 3 * (1 - s) * s ** 2 * c[k] + s ** 3 * d[k];
        points.push([mix(0), mix(1)]);
      }
      at = d;
    }
  }
  return points;
}

function check(result, ids, edges) {
  assert.deepEqual(result.nodes.map((node) => node.id).sort(), [...ids].sort());
  const at = new Map(result.nodes.map((node) => [node.id, node]));
  for (const node of result.nodes) {
    assert.ok(node.x >= metrics.margin && node.y >= metrics.margin, `${node.id} is inside`);
    assert.ok(node.x + metrics.nodeWidth + metrics.margin <= result.width && node.y + metrics.nodeHeight + metrics.margin <= result.height, `${node.id} is inside`);
  }
  const columns = [...result.nodes].sort((a, b) => a.x - b.x || a.y - b.y);
  for (let i = 0; i < columns.length; i += 1) {
    for (let j = i + 1; j < columns.length && columns[j].x < columns[i].x + metrics.nodeWidth; j += 1) {
      assert.ok(Math.abs(columns[i].y - columns[j].y) >= metrics.nodeHeight + 8, `${columns[i].id} and ${columns[j].id} overlap`);
    }
  }
  assert.equal(result.edges.length, new Set(edges.map(({ from, to }) => `${from}>${to}`)).size);
  for (const { from, to, path } of result.edges) {
    const [a, b] = [at.get(from), at.get(to)];
    assert.ok(a.x + metrics.nodeWidth < b.x, `${from} stands left of ${to}`);
    const points = pointsOf(path);
    assert.deepEqual(points[0], [a.x + metrics.nodeWidth, a.y + metrics.nodeHeight / 2]);
    assert.deepEqual(points.at(-1).map(Math.round), [b.x, b.y + metrics.nodeHeight / 2]);
    for (const [x, y] of points) {
      const hit = columns.find((node) => x > node.x + 0.01 && x < node.x + metrics.nodeWidth - 0.01 && y > node.y && y < node.y + metrics.nodeHeight);
      assert.equal(hit, undefined, `${from}>${to} runs through ${hit?.id}`);
    }
  }
}

const TWELVE = lines('a>b a>c a>d b>e c>e c>f d>g e>h f>h g>i h>j i>j j>k a>k d>l l>k');
const TWELVE_IDS = [...'abcdefghijkl'];

test('an empty graph and a single task', () => {
  assert.deepEqual(layout([], []), { width: 0, height: 0, nodes: [], edges: [] });
  assert.deepEqual(layout(['a'], []), { width: 256, height: 108, nodes: [{ id: 'a', x: 24, y: 24 }], edges: [] });
});

test('branches and joins run from left to right and no line runs through a task', () => {
  const result = layout(TWELVE_IDS, TWELVE);
  check(result, TWELVE_IDS, TWELVE);
  const x = Object.fromEntries(result.nodes.map((node) => [node.id, node.x]));
  assert.equal(x.b, x.c);
  assert.equal(x.k, Math.max(...Object.values(x)));
});

test('an avoidable crossing is avoided', () => {
  const result = layout([...'abcdef'], lines('a>f b>e c>d a>d'));
  const y = Object.fromEntries(result.nodes.map((node) => [node.id, node.y]));
  assert.equal(Math.sign(y.a - y.c), Math.sign(y.f - y.d));
});

test('separate parts and tasks without lines do not overlap and do not make one tall column', () => {
  const ids = [...TWELVE_IDS, ...'mnopqrstuvwxyz'];
  const edges = [...TWELVE, ...lines('m>n n>o p>q')];
  const result = layout(ids, edges);
  check(result, ids, edges);
  const loose = layout(Array.from({ length: 200 }, (_, i) => `n${i}`), []);
  assert.ok(loose.width > loose.height * 0.8 && loose.width < loose.height * 3, `${loose.width}x${loose.height}`);
});

test('the picture does not depend on the order of the input', () => {
  const { ids, edges } = randomGraph(120, 7);
  const first = layout(ids, edges);
  assert.deepEqual(layout(ids, edges), first);
  assert.deepEqual(layout([...ids].reverse(), [...edges].reverse()), first);
});

test('random graphs up to 500 tasks keep every rule', () => {
  for (const [count, seed, perTask, back] of [[30, 1, 3, 8], [80, 2, 2, 20], [200, 3, 2, 30], [500, 4, 2, 40], [500, 5, 1, 3]]) {
    const { ids, edges } = randomGraph(count, seed, perTask, back);
    check(layout(ids, edges), ids, edges);
  }
});

test('a last task that waits for a chain of 499 others does not exhaust the layout', () => {
  const ids = Array.from({ length: 500 }, (_, i) => `t${String(i).padStart(3, '0')}`);
  const chain = ids.slice(1).map((to, i) => ({ from: ids[i], to }));
  for (const extra of [ids.slice(0, -2).map((from) => ({ from, to: ids[499] })), ids.slice(2).map((to) => ({ from: ids[0], to }))]) {
    const edges = [...chain, ...extra];
    const result = layout(ids, edges);
    assert.equal(result.nodes.length, 500);
    assert.equal(result.edges.length, edges.length);
    assert.ok(result.height < 400, `${result.height}`);
  }
});

test('unknown ends, repeated edges and cycles do not break the layout', () => {
  const result = layout([...'abc'], lines('a>b a>b b>b x>a b>y b>c c>a'));
  assert.equal(result.nodes.length, 3);
  assert.deepEqual(result.edges.map(({ from, to }) => `${from}>${to}`), ['a>b', 'b>c']);
});

test('200 tasks are laid out within the 50 ms budget', () => {
  const { ids, edges } = randomGraph(200, 3);
  const times = Array.from({ length: 9 }, () => {
    const start = performance.now();
    layout(ids, edges);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  console.log(`layout of 200 tasks, ${edges.length} edges: median ${times[4].toFixed(1)} ms, slowest ${times[8].toFixed(1)} ms`);
  // The fastest run, so that a busy machine does not fail the suite.
  assert.ok(times[0] < 50, `${times[0]} ms`);
});

test('a selection reaches every task before and after it, but not its siblings', () => {
  const { before, after } = relatedTasks(TWELVE, 'e');
  assert.deepEqual([...before].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...after].sort(), ['h', 'j', 'k']);
});

const tasks = (done, open, skipped = '') => [
  ...[...done].map((id) => ({ id, status: 'completed' })), ...[...skipped].map((id) => ({ id, status: 'cancelled' })), ...[...open].map((id) => ({ id, status: 'ready' })),
];

test('finished tasks fold unless an unfinished one waits for them', () => {
  const edges = lines('a>b b>c c>x x>y d>y');
  const list = tasks('abcdefghijk', 'xy');
  const folds = foldFinished(list, edges, new Set());
  assert.deepEqual(folds.map((fold) => fold.taskIds), [['a', 'b'], [...'efghijk']]);
  assert.deepEqual(foldFinished(list, edges, new Set(['a', 'b'])).map((fold) => fold.taskIds), [[...'efghijk']]);
  // One more finished task alone would take the same room as its fold.
  assert.deepEqual(foldFinished(list, edges, new Set([...'aefghijk'])), []);
});

test('nothing folds in a small graph or in a finished team, and a skipped prerequisite stays', () => {
  assert.deepEqual(foldFinished(tasks('abcdefghijk', 'x'), [], new Set()), []);
  assert.deepEqual(foldFinished(tasks('abcdefghijklmn', ''), [], new Set()), []);
  const folds = foldFinished(tasks('abcdefghijk', 'x', 's'), lines('s>x'), new Set());
  assert.ok(!folds.some((fold) => fold.taskIds.includes('s')));
});

test('folding never makes a cycle, also when finished tasks follow one that is shown', () => {
  // a and c are finished, b between them is shown because x waits for it.
  const tricky = foldFinished(tasks('abcdefghijk', 'xy'), lines('a>b d>b b>c b>e a>c b>x'), new Set());
  assert.deepEqual(tricky.map((fold) => fold.taskIds), [['a', 'd'], ['c', 'e'], [...'fghijk']]);
  for (let seed = 1; seed <= 60; seed += 1) {
    const { ids, edges } = randomGraph(60, seed, 3, 12);
    const next = random(seed + 500);
    const list = ids.map((id) => ({ id, status: next() < 0.7 ? 'completed' : 'ready' }));
    const folds = foldFinished(list, edges, new Set());
    const shownAs = new Map(folds.flatMap((fold) => fold.taskIds.map((id) => [id, fold.id])));
    const shown = [...new Set(ids.map((id) => shownAs.get(id) ?? id))];
    const drawn = foldEdges(edges, shownAs);
    // The layout drops the lines of a cycle, so a missing one would show here.
    check(layout(shown, drawn), shown, drawn);
    const open = new Set(list.filter((task) => task.status === 'ready').map((task) => task.id));
    for (const { from, to } of edges) if (open.has(to)) assert.ok(!shownAs.has(from), `${from} is needed by ${to}`);
  }
});

test('the arrow keys follow the lines and reach every task', () => {
  const ids = [...TWELVE_IDS, 'y', 'z'];
  const { nodes } = layout(ids, TWELVE);
  const order = readingOrder(nodes);
  assert.ok(['b', 'c', 'd'].includes(moveFrom(order, TWELVE, 'a', 'ArrowRight')));
  assert.equal(moveFrom(order, TWELVE, 'b', 'ArrowLeft'), 'a');
  assert.equal(moveFrom(order, TWELVE, 'z', 'ArrowRight'), null);
  const seen = [order[0].id];
  for (let id = seen[0]; (id = moveFrom(order, TWELVE, id, 'ArrowDown'));) seen.push(id);
  assert.deepEqual([...seen].sort(), [...ids].sort());
  assert.equal(moveFrom(order, TWELVE, seen.at(-1), 'Home'), seen[0]);
  assert.equal(moveFrom(order, TWELVE, seen[0], 'End'), seen.at(-1));
});

test('TeamTaskGraph preserves status filter bar, downstream add hook, and bottom toolbar clearance', () => {
  const root = new URL('../../', import.meta.url);
  const src = readFileSync(new URL('src/features/team/graph/TeamTaskGraph.tsx', root), 'utf8');
  assert.match(src, /data-graph-status-filter=""/, 'status filter bar should be rendered with data-graph-status-filter');
  assert.match(src, /data-graph-filter=\{status\}/, 'each status filter pill should expose data-graph-filter');
  assert.match(src, /data-graph-add-downstream=/, 'selected task should expose downstream creation action');
  assert.match(src, /bottomInset/, 'graph layout viewport should reserve bottomInset clearance for the floating toolbar');
  assert.match(src, /data-dimmed=/, 'non-matching nodes under an active status filter should dim without collapsing graph topology');
});
