import { memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button, IconButton } from '../../../components/ui';
import { DENSITY_METRICS, useInterfaceDensity } from '../../../lib/interfaceDensity';
import type { TaskReference, TaskStatus, TeamGraph, TeamMemberRecord } from '../../../types/team';
import { layoutGraph, type GraphMetrics } from './graphLayout';
import { foldEdges, foldFinished, moveFrom, readingOrder, relatedTasks, type GraphPlace, type MoveKey, type TaskFold } from './graphModel';
import styles from './TeamTaskGraph.module.css';

const NODE_WIDTH = 208;
const MAX_SCALE = 2;
const MIN_SCALE = 0.25;
const NAMES_READ_OUT = 5;
const MOVE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

/** From the keyboard or a screen reader the detail should take the focus; `focusTask` brings it back. */
export type GraphSelectSource = 'pointer' | 'keyboard';
export type TeamTaskGraphHandle = {
  /** Focuses a task and scrolls to it. False when it is not drawn. */
  focusTask: (id: string) => boolean;
};

type Props = {
  graph: TeamGraph;
  members: readonly Pick<TeamMemberRecord, 'id' | 'name'>[];
  selectedId: string | null;
  onSelect: (id: string | null, source: GraphSelectSource) => void;
  /** Optional status filter synced with workspace state. */
  statusFilter?: TaskStatus | 'all';
  onStatusFilterChange?: (status: TaskStatus | 'all') => void;
  /** When true, hides graph-level mutation actions like adding downstream tasks. */
  readOnly?: boolean;
  /** Direct action to create a downstream task depending on the selected node. */
  onAddDownstream?: (task: TaskReference) => void;
  /** Holds what was unfolded, zoomed and scrolled while the graph is not on screen. It is written to. */
  kept?: { place: GraphPlace | null };
  ref?: Ref<TeamTaskGraphHandle>;
};

const GRAPH_FILTER_STATUSES: readonly (TaskStatus | 'all')[] = [
  'all',
  'in_progress',
  'ready',
  'waiting_human',
  'failed',
  'completed',
];

type Relation = 'selected' | 'before' | 'after' | 'none';

function statusMark(status: TaskStatus) {
  if (status === 'in_progress' || status === 'verifying') return 'live';
  if (status === 'waiting_human') return 'wait';
  if (status === 'failed') return 'failed';
  return status === 'completed' ? 'done' : 'idle';
}

type NodeProps = {
  id: string;
  x: number;
  y: number;
  height: number;
  title: string;
  owner: string | null;
  state: string;
  mark: string;
  label: string;
  relation?: Relation;
  dimmed?: boolean;
  tabbable: boolean;
};

/** Clicks and keys are handled by the canvas, so a node only draws again when its own content changes. */
const GraphNode = memo(function GraphNode({ id, x, y, height, title, owner, state, mark, label, relation, dimmed, tabbable }: NodeProps) {
  const fold = mark === 'fold';
  return (
    <button
      type="button"
      className={styles.node}
      style={{ left: x, top: y, width: NODE_WIDTH, height }}
      data-graph-node={id}
      data-mark={mark}
      data-relation={relation}
      data-dimmed={dimmed || undefined}
      aria-current={relation === 'selected' || undefined}
      aria-expanded={fold ? false : undefined}
      aria-label={label}
      title={title}
      tabIndex={tabbable ? 0 : -1}
    >
      <span className={styles.name}>{title}</span>
      <span className={styles.meta}>
        {mark === 'done' ? <Icon name="check" size={12} /> : fold ? <Icon name="chevronRight" size={12} /> : <i className={styles.dot} aria-hidden="true" />}
        {owner !== null && <span className={styles.owner}>{owner}</span>}
        <span className={styles.state}>{state}</span>
      </span>
    </button>
  );
});

/**
 * The tasks of a team and what waits for what, from left to right. It draws the data it is given and
 * reports a choice; reading the graph and showing the detail belong to the page around it.
 */
export function TeamTaskGraph({
  graph,
  members,
  selectedId,
  onSelect,
  statusFilter = 'all',
  onStatusFilterChange,
  readOnly = false,
  onAddDownstream,
  kept,
  ref,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const { density } = useInterfaceDensity();
  const height = DENSITY_METRICS[density].rowTwoLine;
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => kept?.place?.opened ?? new Set());
  const [zoom, setZoom] = useState<GraphPlace['zoom']>(() => kept?.place?.zoom ?? 'fit');
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const viewport = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const scroll = useRef({ left: 0, top: 0 });
  const toRestore = useRef(kept?.place ?? null);
  const zoomAt = useRef<{ x: number; y: number } | null>(null);
  const focused = useRef<string | null>(null);
  const focusNext = useRef<readonly string[] | null>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);

  const view = useMemo(() => {
    const folds = foldFinished(graph.nodes, graph.edges, opened);
    const shownAs = new Map(folds.flatMap((fold) => fold.taskIds.map((id) => [id, fold.id] as const)));
    const edges = foldEdges(graph.edges, shownAs);
    const metrics: GraphMetrics = { nodeWidth: NODE_WIDTH, nodeHeight: height, columnGap: 64, rowGap: 20, laneGap: 12, partGap: 44, margin: 24 };
    const layout = layoutGraph([...graph.nodes.filter((node) => !shownAs.has(node.id)).map((node) => node.id), ...folds.map((fold) => fold.id)], edges, metrics);
    const order = readingOrder(layout.nodes);
    return { folds, shownAs, edges, layout, order, places: new Map(order.map((node) => [node.id, node])), path: layout.edges.map((edge) => edge.path).join('') };
  }, [graph, opened, height]);

  // A task chosen elsewhere, for example in the list, is taken out of its fold.
  if (selectedId && view.shownAs.has(selectedId)) setOpened(new Set([...opened, selectedId]));

  const related = useMemo(() => {
    if (!selectedId || !graph.nodes.some((node) => node.id === selectedId)) return null;
    const { before, after } = relatedTasks(graph.edges, selectedId);
    const relation = new Map<string, Relation>();
    for (const id of after) relation.set(view.shownAs.get(id) ?? id, 'after');
    for (const id of before) relation.set(view.shownAs.get(id) ?? id, 'before');
    relation.set(selectedId, 'selected');
    const lines = new Set(foldEdges(graph.edges.filter(({ from, to }) => (before.has(from) && (to === selectedId || before.has(to)))
      || (after.has(to) && (from === selectedId || after.has(from)))), view.shownAs).map(({ from, to }) => JSON.stringify([from, to])));
    return { relation, path: view.layout.edges.filter(({ from, to }) => lines.has(JSON.stringify([from, to]))).map((edge) => edge.path).join('') };
  }, [graph, selectedId, view]);

  const contents = useMemo(() => {
    const tasks = new Map(graph.nodes.map((node) => [node.id, node]));
    const names = new Map(members.map((member) => [member.id, member.name]));
    const folds = new Map(view.folds.map((fold) => [fold.id, fold]));
    const format = new Intl.ListFormat(language, { type: 'conjunction' });
    const foldTitle = (fold: TaskFold) => t(fold.taskIds.some((id) => tasks.get(id)?.status === 'cancelled') ? 'sessions.teamGraphFoldSkipped' : 'sessions.teamGraphFold', { count: fold.taskIds.length });
    const list = (ids: string[]) => {
      const shown = format.format(ids.slice(0, NAMES_READ_OUT).map((id) => {
        const fold = folds.get(id);
        return fold ? foldTitle(fold) : tasks.get(id)!.title;
      }));
      return ids.length > NAMES_READ_OUT ? t('sessions.teamGraphMoreNames', { names: shown, count: ids.length - NAMES_READ_OUT }) : shown;
    };
    const near = new Map<string, { before: string[]; after: string[] }>();
    const nearOf = (id: string) => {
      let item = near.get(id);
      if (!item) near.set(id, item = { before: [], after: [] });
      return item;
    };
    // A task names its real neighbours, a fold what it is drawn next to.
    for (const { from, to } of graph.edges) {
      if (!tasks.has(from) || !tasks.has(to)) continue;
      nearOf(from).after.push(to);
      nearOf(to).before.push(from);
    }
    for (const { from, to } of view.edges) {
      if (folds.has(from)) nearOf(from).after.push(to);
      if (folds.has(to)) nearOf(to).before.push(from);
    }
    return new Map(view.order.map(({ id }) => {
      const fold = folds.get(id);
      const task = tasks.get(id);
      const title = fold ? foldTitle(fold) : task!.title;
      const memberId = task?.claimedByMemberId ?? task?.assignedMemberId;
      const owner = fold ? null : (memberId && names.get(memberId)) || t('sessions.teamGraphUnassigned');
      const state = fold ? t('sessions.teamGraphExpand') : t(`sessions.teamTaskStatus_${task!.status}`);
      const { before, after } = nearOf(id);
      const label = [title, owner, state,
        before.length ? t('sessions.teamGraphBefore', { names: list(before) }) : null,
        task?.hiddenDependencies ? t('sessions.teamGraphHiddenBefore', { count: task.hiddenDependencies }) : null,
        after.length ? t('sessions.teamGraphAfter', { names: list(after) }) : null,
      ].filter(Boolean).join(language.startsWith('zh') ? '；' : '; ');
      return [id, { title, owner, state, label, mark: fold ? 'fold' : statusMark(task!.status) }] as const;
    }));
  }, [graph, members, view, language, t]);

  const { layout, order, places } = view;
  // Reserve bottom clearance for the floating corner toolbar so fit and bottom-right scroll never obscure nodes.
  const bottomInset = toolbarHeight > 0 && size.height > 0 ? Math.min(toolbarHeight + 24, Math.max(0, size.height - 48)) : 0;
  const fitHeight = Math.max(1, size.height - bottomInset);
  const fit = layout.width && size.width ? Math.min(1, Math.floor(Math.min(size.width / layout.width, fitHeight / layout.height) * 1000) / 1000) : 1;
  const scale = zoom === 'fit' || zoom === 'start' ? Math.max(0.02, fit) : zoom;
  const offsetX = Math.max(0, (size.width - layout.width * scale) / 2);
  const offsetY = Math.max(0, (fitHeight - layout.height * scale) / 2);
  const tabId = activeId && places.has(activeId) ? activeId : selectedId && places.has(selectedId) ? selectedId : order[0]?.id;

  const scrolled = ({ scrollLeft: left, scrollTop: top }: HTMLElement) => {
    scroll.current = { left, top };
    if (kept?.place && !toRestore.current) Object.assign(kept.place, scroll.current);
  };

  const scrollTo = (left: number, top: number, smooth = false) => {
    const node = viewport.current;
    if (!node) return;
    node.scrollTo({ left, top, behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' });
    scrolled(node);
  };

  const reveal = (id: string, smooth: boolean) => {
    const place = places.get(id);
    const node = viewport.current;
    if (!place || !node) return;
    const nearest = (now: number, room: number, start: number, length: number) => (
      start - 16 < now || length + 32 > room ? start - 16 : Math.max(now, start + length + 16 - room)
    );
    const left = nearest(node.scrollLeft, node.clientWidth, place.x * scale + offsetX, NODE_WIDTH * scale);
    const top = nearest(node.scrollTop, Math.max(0, node.clientHeight - bottomInset), place.y * scale + offsetY, height * scale);
    if (left !== node.scrollLeft || top !== node.scrollTop) scrollTo(left, top, smooth);
  };

  const focusNode = (id: string) => {
    const node = canvas.current?.querySelector<HTMLButtonElement>(`[data-graph-node="${CSS.escape(id)}"]`);
    if (!node) return false;
    node.focus({ preventScroll: true });
    reveal(id, true);
    return true;
  };

  useImperativeHandle(ref, () => ({ focusTask: (id) => focusNode(view.shownAs.get(id) ?? id) }));

  const empty = !graph.nodes.length;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return undefined;
    const bar = toolbar.current;
    const measure = () => {
      setSize((now) => (now.width === node.clientWidth && now.height === node.clientHeight ? now : { width: node.clientWidth, height: node.clientHeight }));
      const nextBar = bar ? Math.ceil(bar.getBoundingClientRect().height) : 0;
      setToolbarHeight((now) => (now === nextBar ? now : nextBar));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (bar) observer.observe(bar);
    return () => observer.disconnect();
  }, [empty]);

  // What the reader looks at stays where it is: the point under the pointer while zooming, and the
  // chosen or focused task when others appear, leave or fold.
  const drawn = useRef({ places, scale, offsetX, offsetY });
  useLayoutEffect(() => {
    const last = drawn.current;
    drawn.current = { places, scale, offsetX, offsetY };
    const point = zoomAt.current;
    zoomAt.current = null;
    const { left, top } = scroll.current;
    if (point) {
      scrollTo((left + point.x - last.offsetX) / last.scale * scale + offsetX - point.x, (top + point.y - last.offsetY) / last.scale * scale + offsetY - point.y);
    } else if (last.places !== places || last.scale !== scale) {
      // Of these the one in sight, or else the task nearest to the middle: what is out of sight may move.
      const middle = { x: (left + size.width / 2 - last.offsetX) / last.scale, y: (top + size.height / 2 - last.offsetY) / last.scale };
      const distance = (item: string) => {
        const was = last.places.get(item)!;
        return { x: Math.abs(was.x + NODE_WIDTH / 2 - middle.x), y: Math.abs(was.y + height / 2 - middle.y) };
      };
      const stays = (item: string | null): item is string => !!item && last.places.has(item) && places.has(item);
      let id: string | undefined = [focused.current, selectedId, activeId].filter(stays).find((item) => {
        const { x, y } = distance(item);
        return x <= size.width / 2 / last.scale + NODE_WIDTH / 2 && y <= size.height / 2 / last.scale + height / 2;
      });
      if (!id) {
        let nearest = Infinity;
        for (const item of last.places.keys()) {
          if (!stays(item)) continue;
          const { x, y } = distance(item);
          if (x + y < nearest) [nearest, id] = [x + y, item];
        }
      }
      if (id) {
        const [was, is] = [last.places.get(id)!, places.get(id)!];
        scrollTo(is.x * scale + offsetX - (was.x * last.scale + last.offsetX - left), is.y * scale + offsetY - (was.y * last.scale + last.offsetY - top));
      }
    }
  }, [places, scale, offsetX, offsetY]);

  useEffect(() => { if (kept) kept.place = { opened, zoom, ...scroll.current }; }, [kept, opened, zoom]);
  useLayoutEffect(() => {
    if (size.width && toRestore.current) scrollTo(toRestore.current.left, toRestore.current.top);
  }, [size.width]);

  // The focus follows its task into a fold and out of it, instead of being lost with the button.
  useLayoutEffect(() => {
    const wanted = focusNext.current;
    focusNext.current = null;
    if (wanted) {
      const shown = new Set(wanted.map((id) => view.shownAs.get(id) ?? id));
      const target = order.find((node) => shown.has(node.id));
      if (target) focusNode(target.id);
    } else if (focused.current && !places.has(focused.current) && document.activeElement === document.body) {
      const target = view.shownAs.get(focused.current) ?? tabId;
      focused.current = null;
      if (target) focusNode(target);
    }
  }, [view]);

  useEffect(() => {
    if (!size.width) return;
    const restored = toRestore.current;
    toRestore.current = null;
    if (selectedId && !restored) reveal(selectedId, true);
  }, [selectedId, size.width, size.height]);

  const zoomTo = (next: number, at?: { x: number; y: number }) => {
    const value = Math.min(MAX_SCALE, Math.max(Math.min(MIN_SCALE, fit), Math.round(next * 100) / 100));
    if (value === scale) return;
    zoomAt.current = at ?? { x: size.width / 2, y: fitHeight / 2 };
    setZoom(value);
  };

  // React listens for the wheel passively. A plain wheel scrolls; a pinch or Ctrl/Cmd zooms.
  const wheel = useRef<(event: WheelEvent) => void>(() => undefined);
  wheel.current = (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const box = viewport.current!.getBoundingClientRect();
    const step = Math.max(-0.25, Math.min(0.25, -event.deltaY * 0.01));
    if (step) zoomTo(scale + Math.sign(step) * Math.max(0.01, Math.abs(step) * scale), { x: event.clientX - box.left, y: event.clientY - box.top });
  };
  useEffect(() => {
    const node = viewport.current;
    if (!node) return undefined;
    const listen = (event: WheelEvent) => wheel.current(event);
    node.addEventListener('wheel', listen, { passive: false });
    return () => node.removeEventListener('wheel', listen);
  }, [empty]);

  const idOf = (target: EventTarget) => (target as Element).closest?.('[data-graph-node]')?.getAttribute('data-graph-node') ?? null;

  const choose = (id: string, source: GraphSelectSource) => {
    const fold = view.folds.find((item) => item.id === id);
    if (!fold) {
      onSelect(id, source);
      return;
    }
    focusNext.current = fold.taskIds;
    setOpened(new Set([...opened, ...fold.taskIds]));
  };

  const collapse = () => {
    focusNext.current = [...opened].filter((id) => id !== selectedId);
    setOpened(new Set());
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const id = idOf(event.target);
    if (MOVE_KEYS.has(event.key) && id) {
      const next = moveFrom(order, view.edges, id, event.key as MoveKey);
      if (next) focusNode(next);
    } else if (event.key === 'Escape' && selectedId) onSelect(null, 'keyboard');
    else if (event.key === '+' || event.key === '=') zoomTo(scale * 1.25);
    else if (event.key === '-') zoomTo(scale / 1.25);
    else if (event.key === '0') setZoom('fit');
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const node = viewport.current!;
    // A finger scrolls by itself, and the scrollbars belong to the browser.
    if (event.button !== 0 || event.pointerType === 'touch' || idOf(event.target)) return;
    const box = node.getBoundingClientRect();
    if (event.clientX - box.left >= node.clientWidth || event.clientY - box.top >= node.clientHeight) return;
    node.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, left: node.scrollLeft, top: node.scrollTop, moved: false };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    const [dx, dy] = [event.clientX - start.x, event.clientY - start.y];
    if (!start.moved && Math.hypot(dx, dy) < 4) return;
    start.moved = true;
    setDragging(true);
    scrollTo(start.left - dx, start.top - dy);
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    drag.current = null;
    setDragging(false);
    if (start && !start.moved && event.type === 'pointerup' && selectedId) onSelect(null, 'pointer');
  };

  if (empty) return <p className={styles.empty}>{t('sessions.teamGraphEmpty')}</p>;

  const tasksById = new Map(graph.nodes.map((node) => [node.id, node]));
  const selectedTask = selectedId ? tasksById.get(selectedId) ?? null : null;
  const availableFilters = GRAPH_FILTER_STATUSES.filter(
    (status) => status === 'all' || status === statusFilter || graph.nodes.some((node) => node.status === status),
  );
  const isNodeDimmed = (id: string) => {
    if (statusFilter === 'all') return false;
    const task = tasksById.get(id);
    if (task) return task.status !== statusFilter;
    const fold = view.folds.find((item) => item.id === id);
    if (!fold) return false;
    return !fold.taskIds.some((taskId) => tasksById.get(taskId)?.status === statusFilter);
  };

  const canCollapse = [...opened].some((id) => id !== selectedId && places.has(id));
  return (
    <section className={styles.graph} aria-label={t('sessions.teamGraphLabel')} data-team-graph="" onKeyDown={onKeyDown}>
      {onStatusFilterChange && availableFilters.length > 1 && (
        <div className={styles.filterBar} role="group" aria-label={t('sessions.teamFilterStatus')} data-graph-status-filter="">
          {availableFilters.map((status) => (
            <button
              key={status}
              type="button"
              className={styles.filterPill}
              aria-pressed={statusFilter === status}
              data-graph-filter={status}
              onClick={() => onStatusFilterChange(status)}
            >
              {status === 'all' ? t('sessions.teamFilterAll') : t(`sessions.teamTaskStatus_${status}`)}
            </button>
          ))}
        </div>
      )}
      <div ref={toolbar} className={styles.toolbar} data-graph-toolbar="">
        {selectedTask && !readOnly && onAddDownstream && (
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon name="plus" size={13} />}
            data-graph-add-downstream={selectedTask.id}
            onClick={() => onAddDownstream({ id: selectedTask.id, title: selectedTask.title, status: selectedTask.status })}
          >
            {t('sessions.teamAddDownstreamTask')}
          </Button>
        )}
        {graph.hiddenTasks > 0 && <span className={styles.note}>{t('sessions.teamGraphTruncated', { shown: graph.nodes.length, count: graph.hiddenTasks })}</span>}
        {canCollapse && <Button size="sm" variant="ghost" onClick={collapse}>{t('sessions.teamGraphCollapse')}</Button>}
        <span className={styles.zoom}>
          <IconButton
            size="sm" aria-label={t('sessions.teamGraphZoomOut')} disabled={scale <= Math.min(MIN_SCALE, fit)} onClick={() => zoomTo(scale / 1.25)}
            icon={<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round"><path d="M5 12h14" /></svg>}
          />
          <Button size="sm" variant="ghost" className={styles.percent} aria-label={t('sessions.teamGraphZoomReset', { percent: Math.round(scale * 100) })} title={t('sessions.teamGraphZoomReset', { percent: Math.round(scale * 100) })} onClick={() => zoomTo(1)}>
            {Math.round(scale * 100)}%
          </Button>
          <IconButton size="sm" aria-label={t('sessions.teamGraphZoomIn')} disabled={scale >= MAX_SCALE} onClick={() => zoomTo(scale * 1.25)} icon={<Icon name="plus" size={14} />} />
          <IconButton size="sm" aria-label={t('sessions.teamGraphFit')} onClick={() => setZoom('fit')} icon={<Icon name="maximize" size={14} />} />
        </span>
      </div>
      <div
        ref={viewport}
        className={styles.viewport}
        data-dragging={dragging || undefined}
        onScroll={(event) => scrolled(event.currentTarget)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div className={styles.sizer} style={{ width: layout.width * scale, height: layout.height * scale + bottomInset }}>
          <div
            ref={canvas}
            className={styles.canvas}
            role="group"
            aria-label={t('sessions.teamGraphHint')}
            data-has-selection={related ? '' : undefined}
            style={{ width: layout.width, height: layout.height, transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})` }}
            onClick={(event) => {
              const id = idOf(event.target);
              // Enter, Space and screen readers click without a pointer: the click count is 0.
              if (id) choose(id, event.detail === 0 ? 'keyboard' : 'pointer');
            }}
            onFocus={(event) => {
              const id = idOf(event.target);
              focused.current = id;
              setActiveId(id);
            }}
            onBlur={() => { focused.current = null; }}
          >
            <svg className={styles.lines} width={layout.width} height={layout.height} aria-hidden="true">
              <path d={view.path} data-graph-lines="" />
              {related && <path className={styles.route} d={related.path} data-graph-route="" />}
            </svg>
            {order.map(({ id, x, y }) => (
              <GraphNode
                key={id} id={id} x={x} y={y} height={height} {...contents.get(id)!}
                relation={related ? related.relation.get(id) ?? 'none' : undefined}
                dimmed={isNodeDimmed(id)}
                tabbable={id === tabId}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
