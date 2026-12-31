import type { TaskStatus } from '../../../types/team';
import type { GraphEdge, PlacedNode } from './graphLayout';

type GraphTask = { id: string; status: TaskStatus };

/** Up to this many tasks fit on one screen, so nothing is folded. */
export const FOLD_ABOVE = 12;

export const isFinished = (status: TaskStatus) => status === 'completed' || status === 'cancelled';

function neighbours(edges: readonly GraphEdge[]) {
  const before = new Map<string, string[]>();
  const after = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const { from, to } of edges) {
    add(after, from, to);
    add(before, to, from);
  }
  return { before, after };
}

function reach(start: string, next: Map<string, string[]>) {
  const found = new Set<string>();
  const stack = [start];
  while (stack.length) {
    for (const id of next.get(stack.pop()!) ?? []) {
      if (found.has(id) || id === start) continue;
      found.add(id);
      stack.push(id);
    }
  }
  return found;
}

/** Everything that has to finish before a task and everything that waits for it, at any distance. */
export function relatedTasks(edges: readonly GraphEdge[], id: string) {
  const { before, after } = neighbours(edges);
  return { before: reach(id, before), after: reach(id, after) };
}

export type TaskFold = { id: string; taskIds: string[] };

/**
 * Folds finished tasks that no unfinished task directly waits for. `open` holds tasks that stay out.
 *
 * The folded tasks of one connected part share a fold per level, where the level counts the tasks
 * still shown on the longest way to them. A way through a shown task always reaches a higher level,
 * so a fold can never stand both before and after the same task.
 */
export function foldFinished(tasks: readonly GraphTask[], edges: readonly GraphEdge[], open: ReadonlySet<string>): TaskFold[] {
  if (tasks.length <= FOLD_ABOVE || tasks.every((task) => isFinished(task.status))) return [];
  const { before, after } = neighbours(edges);
  const unfinished = new Set(tasks.filter((task) => !isFinished(task.status)).map((task) => task.id));
  const hidden = new Set(tasks.filter((task) => isFinished(task.status) && !open.has(task.id)
    && !after.get(task.id)?.some((id) => unfinished.has(id))).map((task) => task.id));

  const level = new Map(tasks.map((task) => [task.id, 0]));
  const waiting = new Map(tasks.map((task) => [task.id, before.get(task.id)?.length ?? 0]));
  const queue = tasks.filter((task) => !waiting.get(task.id)).map((task) => task.id);
  for (const id of queue) {
    const reached = level.get(id)! + (hidden.has(id) ? 0 : 1);
    for (const next of after.get(id) ?? []) {
      level.set(next, Math.max(level.get(next)!, reached));
      waiting.set(next, waiting.get(next)! - 1);
      if (!waiting.get(next)) queue.push(next);
    }
  }
  // Only a cycle, which the coordinator refuses, leaves tasks behind. Then nothing is folded.
  if (queue.length < tasks.length) return [];

  const groups = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const { id: start } of [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (seen.has(start)) continue;
    const part = [start];
    seen.add(start);
    for (const id of part) {
      for (const next of [...before.get(id) ?? [], ...after.get(id) ?? []]) {
        if (seen.has(next)) continue;
        seen.add(next);
        part.push(next);
      }
    }
    const alone = part.every((id) => hidden.has(id));
    for (const id of part) {
      if (!hidden.has(id)) continue;
      const key = alone ? 'rest' : `${start}:${level.get(id)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(id);
    }
  }
  // A fold takes as much room as a task, so one task alone stays what it is.
  return [...groups].filter(([, taskIds]) => taskIds.length > 1).map(([key, taskIds]) => ({ id: `fold:${key}`, taskIds: taskIds.sort() }));
}

/** The edges between what is drawn: a folded task is represented by its fold. */
export function foldEdges(edges: readonly GraphEdge[], shownAs: ReadonlyMap<string, string>): GraphEdge[] {
  const unique = new Map<string, GraphEdge>();
  for (const edge of edges) {
    const from = shownAs.get(edge.from) ?? edge.from;
    const to = shownAs.get(edge.to) ?? edge.to;
    if (from !== to) unique.set(JSON.stringify([from, to]), { from, to });
  }
  return [...unique.values()];
}

/** Column by column, each from top to bottom: the order of reading, and of the up and down keys. */
export function readingOrder(nodes: readonly PlacedNode[]): PlacedNode[] {
  return [...nodes].sort((a, b) => a.x - b.x || a.y - b.y);
}

/** How the reader left the graph, so that it can open the same way again. */
export type GraphPlace = { opened: ReadonlySet<string>; zoom: 'start' | 'fit' | number; left: number; top: number };

export type MoveKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End';

/**
 * Where an arrow key leads. Left and right follow a line to the nearest task; up and down walk the
 * reading order, so they reach every task, also one without lines.
 */
export function moveFrom(order: readonly PlacedNode[], edges: readonly GraphEdge[], id: string, key: MoveKey): string | null {
  const at = order.findIndex((node) => node.id === id);
  if (at < 0) return order[0]?.id ?? null;
  if (key === 'Home') return order[0].id;
  if (key === 'End') return order[order.length - 1].id;
  if (key === 'ArrowUp') return order[at - 1]?.id ?? null;
  if (key === 'ArrowDown') return order[at + 1]?.id ?? null;
  const near = new Set(edges.flatMap(({ from, to }) => (key === 'ArrowLeft' ? (to === id ? [from] : []) : from === id ? [to] : [])));
  let best: PlacedNode | null = null;
  const far = (node: PlacedNode) => Math.abs(node.y - order[at].y) + Math.abs(node.x - order[at].x);
  for (const node of order) if (near.has(node.id) && (!best || far(node) < far(best))) best = node;
  return best?.id ?? null;
}
