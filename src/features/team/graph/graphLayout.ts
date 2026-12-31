/**
 * Layered layout of a dependency graph, from left to right. Pure: the same nodes and edges give the
 * same picture whatever their order, so a changed status does not move anything.
 *
 * Lines cannot cross a node: between two columns they curve inside the gap, and a line that passes a
 * column has a lane of its own there, kept clear of the nodes like any other row.
 */
export type GraphEdge = { from: string; to: string };

export type GraphMetrics = {
  nodeWidth: number;
  nodeHeight: number;
  /** Between two columns, where the lines curve. */
  columnGap: number;
  rowGap: number;
  /** Between a lane and the row beside it. */
  laneGap: number;
  /** Between parts of the graph that are not connected. */
  partGap: number;
  margin: number;
};

export type PlacedNode = { id: string; x: number; y: number };
export type PlacedEdge = GraphEdge & { path: string };
export type GraphLayout = { width: number; height: number; nodes: PlacedNode[]; edges: PlacedEdge[] };

/** A node, or a lane for lines through one column. Lines from one node, or to one node, share theirs. */
type Vertex = { id: string | null; layer: number; before: number[]; after: number[]; y: number };
type Part = { ids: string[]; width: number; height: number; nodes: PlacedNode[]; edges: PlacedEdge[] };

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Splits the graph into its connected parts, the largest first. */
function connectedParts(ids: string[], edges: GraphEdge[]) {
  const parent = new Map(ids.map((id) => [id, id]));
  const root = (id: string) => {
    let at = id;
    while (parent.get(at) !== at) {
      parent.set(at, parent.get(parent.get(at)!)!);
      at = parent.get(at)!;
    }
    return at;
  };
  for (const { from, to } of edges) parent.set(root(from), root(to));
  const parts = new Map<string, { ids: string[]; edges: GraphEdge[] }>();
  for (const id of ids) {
    const key = root(id);
    if (!parts.has(key)) parts.set(key, { ids: [], edges: [] });
    parts.get(key)!.ids.push(id);
  }
  for (const edge of edges) parts.get(root(edge.from))!.edges.push(edge);
  return [...parts.values()].sort((a, b) => b.ids.length - a.ids.length || compare(a.ids[0], b.ids[0]));
}

/**
 * The column of every node. The coordinator refuses cycles; should one arrive anyway, the edges that
 * close it are left out instead of looping for ever.
 */
function assignLayers(ids: string[], edges: GraphEdge[]) {
  const after = new Map<string, string[]>(ids.map((id) => [id, []]));
  const before = new Map<string, string[]>(ids.map((id) => [id, []]));
  const open = new Map(ids.map((id) => [id, 0]));
  for (const { from, to } of edges) {
    after.get(from)!.push(to);
    open.set(to, open.get(to)! + 1);
  }
  const layer = new Map<string, number>();
  const order: string[] = [];
  const queue = ids.filter((id) => open.get(id) === 0);
  let scan = 0;
  while (order.length < ids.length) {
    if (order.length === queue.length) {
      while (layer.has(ids[scan])) scan += 1;
      queue.push(ids[scan]);
    }
    const id = queue[order.length];
    order.push(id);
    layer.set(id, Math.max(0, ...before.get(id)!.map((other) => layer.get(other)! + 1)));
    for (const next of after.get(id)!) {
      if (layer.has(next)) continue;
      before.get(next)!.push(id);
      const left = open.get(next)! - 1;
      open.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  const kept = edges.filter(({ from, to }) => layer.get(from)! < layer.get(to)!);
  const next = new Map<string, string[]>(ids.map((id) => [id, []]));
  const incoming = new Map(ids.map((id) => [id, 0]));
  for (const { from, to } of kept) {
    next.get(from)!.push(to);
    incoming.set(to, incoming.get(to)! + 1);
  }
  // A node with more lines to the right than to the left stands next to what it leads to.
  for (const id of [...order].reverse()) {
    const targets = next.get(id)!;
    if (targets.length > incoming.get(id)!) layer.set(id, Math.min(...targets.map((to) => layer.get(to)!)) - 1);
  }
  const first = Math.min(...layer.values());
  if (first > 0) for (const id of ids) layer.set(id, layer.get(id)! - first);
  return { layer, edges: kept };
}

/** Crossings between two neighbouring columns. */
function crossings(left: number[], vertices: Vertex[], position: number[], rightSize: number) {
  const tree = new Array<number>(rightSize + 1).fill(0);
  let seen = 0;
  let total = 0;
  for (const from of left) {
    const targets = vertices[from].after.map((to) => position[to]);
    for (const at of targets) {
      let notAbove = 0;
      for (let i = at + 1; i > 0; i -= i & -i) notAbove += tree[i];
      total += seen - notAbove;
    }
    for (const at of targets) for (let i = at + 1; i <= rightSize; i += i & -i) tree[i] += 1;
    seen += targets.length;
  }
  return total;
}

function countAll(layers: number[][], vertices: Vertex[], position: number[]) {
  let total = 0;
  for (let i = 0; i + 1 < layers.length; i += 1) total += crossings(layers[i], vertices, position, layers[i + 1].length);
  return total;
}

/** How often the lines of `a` cross those of `b` while `a` stands above `b`. Both lists are sorted. */
function pairCrossings(a: number[], b: number[]) {
  let total = 0;
  let j = 0;
  for (const at of a) {
    while (j < b.length && b[j] < at) j += 1;
    total += j;
  }
  return total;
}

/** Orders every column so that few lines cross: sweeps by the mean of the neighbours, then swaps. */
function orderLayers(layers: number[][], vertices: Vertex[]) {
  const position = new Array<number>(vertices.length).fill(0);
  const place = (list: number[]) => list.forEach((vertex, index) => { position[vertex] = index; });
  layers.forEach(place);
  let best = layers.map((list) => [...list]);
  let fewest = countAll(layers, vertices, position);
  const lines = vertices.reduce((sum, vertex) => sum + vertex.after.length, 0);
  const rounds = lines > 6000 ? 4 : lines > 2000 ? 10 : 20;
  let stale = 0;
  for (let round = 0; round < rounds && fewest > 0 && stale < 6; round += 1) {
    const right = round % 2 === 0;
    for (let step = 1; step < layers.length; step += 1) {
      const list = layers[right ? step : layers.length - 1 - step];
      const mean = new Map(list.map((vertex) => {
        const near = right ? vertices[vertex].before : vertices[vertex].after;
        return [vertex, near.length ? near.reduce((sum, other) => sum + position[other], 0) / near.length : position[vertex]];
      }));
      list.sort((a, b) => mean.get(a)! - mean.get(b)! || position[a] - position[b]);
      place(list);
    }
    if (lines <= 2000) {
      for (const list of layers) {
        const sorted = (near: number[]) => near.map((other) => position[other]).sort((a, b) => a - b);
        const near = new Map(list.map((vertex) => [vertex, [sorted(vertices[vertex].before), sorted(vertices[vertex].after)]]));
        for (let i = 0; i + 1 < list.length; i += 1) {
          const [a, b] = [near.get(list[i])!, near.get(list[i + 1])!];
          const now = pairCrossings(a[0], b[0]) + pairCrossings(a[1], b[1]);
          const swapped = pairCrossings(b[0], a[0]) + pairCrossings(b[1], a[1]);
          if (swapped < now) [list[i], list[i + 1]] = [list[i + 1], list[i]];
        }
        place(list);
      }
    }
    const count = countAll(layers, vertices, position);
    if (count < fewest) {
      fewest = count;
      best = layers.map((list) => [...list]);
      stale = 0;
    } else stale += 1;
  }
  return best;
}

/**
 * Moves one column as close as possible to the wanted heights while the order and the distances stay:
 * least squares, by pooling neighbours that would overlap.
 */
function settle(list: number[], vertices: Vertex[], wanted: number[], distance: (a: Vertex, b: Vertex) => number) {
  const offsets: number[] = [];
  const pools: { sum: number; weight: number; count: number }[] = [];
  list.forEach((vertex, index) => {
    offsets.push(index ? offsets[index - 1] + distance(vertices[list[index - 1]], vertices[vertex]) : 0);
    // A lane is heavier than a node, which keeps long lines straight.
    const weight = vertices[vertex].id === null ? 3 : 1;
    let pool = { sum: (wanted[index] - offsets[index]) * weight, weight, count: 1 };
    while (pools.length && pools[pools.length - 1].sum / pools[pools.length - 1].weight > pool.sum / pool.weight) {
      const last = pools.pop()!;
      pool = { sum: last.sum + pool.sum, weight: last.weight + pool.weight, count: last.count + pool.count };
    }
    pools.push(pool);
  });
  let index = 0;
  for (const pool of pools) {
    for (let i = 0; i < pool.count; i += 1, index += 1) vertices[list[index]].y = pool.sum / pool.weight + offsets[index];
  }
}

function layoutPart(ids: string[], allEdges: GraphEdge[], metrics: GraphMetrics): Part {
  const { nodeWidth, nodeHeight, columnGap, rowGap, laneGap } = metrics;
  if (ids.length === 1) return { ids, width: nodeWidth, height: nodeHeight, nodes: [{ id: ids[0], x: 0, y: 0 }], edges: [] };

  const { layer, edges } = assignLayers(ids, allEdges);
  const vertices: Vertex[] = [];
  const add = (id: string | null, at: number) => vertices.push({ id, layer: at, before: [], after: [], y: 0 }) - 1;
  const indexOf = new Map(ids.map((id) => [id, add(id, layer.get(id)!)]));
  const degree = (end: 'from' | 'to') => {
    const count = new Map<string, number>();
    for (const edge of edges) count.set(edge[end], (count.get(edge[end]) ?? 0) + 1);
    return count;
  };
  const [outgoing, incoming] = [degree('from'), degree('to')];
  const lanes = new Map<string, number>();
  const connected = new Set<string>();
  const connect = (from: number, to: number) => {
    const key = `${from}>${to}`;
    if (connected.has(key)) return;
    connected.add(key);
    vertices[from].after.push(to);
    vertices[to].before.push(from);
  };
  const routes = edges.map(({ from, to }) => {
    const source = indexOf.get(from)!;
    const target = indexOf.get(to)!;
    // Shared at the busier end. A last task that waits for all others would otherwise need a lane per
    // task and column, which is more than a large graph can be laid out with.
    const bundle = outgoing.get(from)! >= incoming.get(to)! ? `from ${source}` : `to ${target}`;
    const route = [source];
    for (let at = layer.get(from)! + 1; at < layer.get(to)!; at += 1) {
      const key = `${bundle} ${at}`;
      let lane = lanes.get(key);
      if (lane === undefined) lanes.set(key, lane = add(null, at));
      connect(route[route.length - 1], lane);
      route.push(lane);
    }
    connect(route[route.length - 1], target);
    route.push(target);
    return route;
  });

  // The first order follows the lines from the top left, which already avoids most crossings.
  const start: number[][] = Array.from({ length: vertices.reduce((last, vertex) => Math.max(last, vertex.layer), 0) + 1 }, () => []);
  const visited = new Set<number>();
  for (const root of vertices.keys()) {
    if (vertices[root].before.length) continue;
    const stack = [root];
    while (stack.length) {
      const vertex = stack.pop()!;
      if (visited.has(vertex)) continue;
      visited.add(vertex);
      start[vertices[vertex].layer].push(vertex);
      stack.push(...[...vertices[vertex].after].reverse());
    }
  }
  const layers = orderLayers(start, vertices);

  const half = (vertex: Vertex) => (vertex.id === null ? 0 : nodeHeight / 2);
  const distance = (a: Vertex, b: Vertex) => half(a) + half(b) + (a.id !== null && b.id !== null ? rowGap : laneGap);
  for (const list of layers) {
    list.forEach((vertex, index) => {
      if (index) vertices[vertex].y = vertices[list[index - 1]].y + distance(vertices[list[index - 1]], vertices[vertex]);
    });
  }
  const mean = (near: number[], fallback: number) => (near.length ? near.reduce((sum, other) => sum + vertices[other].y, 0) / near.length : fallback);
  const sweeps = vertices.length > 5000 ? 4 : 12;
  for (let sweep = 0; sweep <= sweeps; sweep += 1) {
    const last = sweep === sweeps;
    const right = sweep % 2 === 0;
    for (const list of right ? layers : [...layers].reverse()) {
      settle(list, vertices, list.map((index) => {
        const { id, before, after, y } = vertices[index];
        const near = last ? [...before, ...after] : right ? before : after;
        // Tasks follow tasks and a lane follows itself. Where they pull at each other, a long chain
        // beside a lane sinks a little in every column.
        const own = near.filter((other) => (vertices[other].id === null) === (id === null));
        return mean(own.length ? own : near, y);
      }), distance);
    }
  }

  let top = Infinity;
  let bottom = -Infinity;
  for (const vertex of vertices) {
    top = Math.min(top, vertex.y - half(vertex));
    bottom = Math.max(bottom, vertex.y + half(vertex));
  }
  // Distances are whole numbers, so rounding cannot push two rows into each other.
  for (const vertex of vertices) vertex.y = Math.round(vertex.y - top);
  const left = (vertex: Vertex) => vertex.layer * (nodeWidth + columnGap);
  return {
    ids,
    width: (layers.length - 1) * (nodeWidth + columnGap) + nodeWidth,
    height: Math.ceil(bottom - top),
    nodes: ids.map((id) => {
      const vertex = vertices[indexOf.get(id)!];
      return { id, x: left(vertex), y: vertex.y - nodeHeight / 2 };
    }),
    edges: edges.map((edge, index) => ({ ...edge, path: routePath(routes[index].map((at) => ({ x: left(vertices[at]), y: vertices[at].y })), nodeWidth) })),
  };
}

function routePath(points: { x: number; y: number }[], nodeWidth: number) {
  let path = '';
  points.forEach((to, index) => {
    if (!index) return;
    const from = points[index - 1];
    const x = from.x + nodeWidth;
    const middle = (x + to.x) / 2;
    path += index === 1 ? `M${x} ${from.y}` : `H${x}`;
    path += from.y === to.y ? `H${to.x}` : `C${middle} ${from.y} ${middle} ${to.y} ${to.x} ${to.y}`;
  });
  return path;
}

/** Moves a path by whole pixels. Only the commands of `routePath` occur. */
function shiftPath(path: string, dx: number, dy: number) {
  return path.replace(/([MHC])([^MHC]+)/g, (_, command: string, rest: string) => command + rest.split(' ')
    .map((value, index) => Number(value) + (command !== 'H' && index % 2 ? dy : dx)).join(' '));
}

export function layoutGraph(nodeIds: readonly string[], graphEdges: readonly GraphEdge[], metrics: GraphMetrics): GraphLayout {
  const ids = [...new Set(nodeIds)].sort(compare);
  if (!ids.length) return { width: 0, height: 0, nodes: [], edges: [] };
  const known = new Set(ids);
  const unique = new Map<string, GraphEdge>();
  for (const { from, to } of graphEdges) {
    if (from !== to && known.has(from) && known.has(to)) unique.set(JSON.stringify([from, to]), { from, to });
  }
  const edges = [...unique.values()].sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to));
  const parts = connectedParts(ids, edges).map((part) => layoutPart(part.ids, part.edges, metrics));

  // Unconnected parts fill rows of about the shape of a window instead of one tall column.
  const { margin, partGap, rowGap } = metrics;
  const area = parts.reduce((sum, part) => sum + (part.width + partGap) * (part.height + rowGap), 0);
  const limit = Math.max(...parts.map((part) => part.width), Math.sqrt(area * 1.6));
  const nodes: PlacedNode[] = [];
  const placed: PlacedEdge[] = [];
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  let singles = true;
  let width = 0;
  for (const part of parts) {
    if (x > 0 && x + part.width > limit) {
      y += rowHeight + (singles && part.ids.length === 1 ? rowGap : partGap);
      x = 0;
      rowHeight = 0;
      singles = true;
    }
    for (const node of part.nodes) nodes.push({ id: node.id, x: node.x + x + margin, y: node.y + y + margin });
    for (const edge of part.edges) placed.push({ ...edge, path: shiftPath(edge.path, x + margin, y + margin) });
    width = Math.max(width, x + part.width);
    x += part.width + partGap;
    rowHeight = Math.max(rowHeight, part.height);
    singles &&= part.ids.length === 1;
  }
  return { width: width + margin * 2, height: y + rowHeight + margin * 2, nodes, edges: placed };
}
