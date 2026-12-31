import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type UIEvent } from 'react';
import { agentTeam, nativeAvailable } from '../../../lib/native';
import type { TeamActivityCursor, TeamActivityItem, TeamBoard, TeamBoardQuery, TeamGraph, TeamOverview, TeamTaskView, TeamUpdate } from '../../../types/team';
import { mergeTeamUsage, mergeTokenUsage } from '../teamModel';
import { useTeamEvents, useTeamRead } from '../useTeamData';
import { activityKey, readOverviewPages, type TeamViewMemory } from './workspaceModel';

type Reads = {
  taskPages: number;
  taskId: string | null;
  list: { kind: string; query: TeamBoardQuery } | null;
  /** The graph is on screen. */
  graph: boolean;
  /** Null while the feed is not on screen. */
  feed: { memberId: string | null; pages: number } | null;
};

type Feed = { memberId: string | null; items: TeamActivityItem[]; more: boolean };

/**
 * What the page of one team shows. It subscribes before the first read: an update could otherwise
 * arrive after the read and before the listener. The page is keyed by team, so one instance never
 * sees two of them.
 */
export function useTeamWorkspace(teamId: string, { taskPages, taskId, list, graph: graphShown, feed }: Reads) {
  const [overview, setOverview] = useState<TeamOverview | null>(null);
  const [listed, setListed] = useState<{ kind: string; board: TeamBoard } | null>(null);
  const [task, setTask] = useState<TeamTaskView | null>(null);
  const [activity, setActivity] = useState<Feed | null>(null);
  const [eventsReady, setEventsReady] = useState(false);
  const markReady = useCallback(() => setEventsReady(true), []);
  const usage = useRef(new Map<string, NonNullable<TeamUpdate['usage']>>());

  const readOverview = useCallback(
    () => readOverviewPages((offset) => agentTeam.getOverview(teamId, offset), taskPages), [teamId, taskPages]);
  const acceptOverview = useCallback((result: TeamOverview) => {
    setOverview(mergeTeamUsage(result, usage.current.values()));
    usage.current.clear();
  }, []);
  const overviewRead = useTeamRead(eventsReady ? readOverview : null, acceptOverview);

  const listKey = list && JSON.stringify(list);
  const readList = useMemo(() => {
    if (!listKey) return null;
    const { kind, query } = JSON.parse(listKey) as NonNullable<Reads['list']>;
    return async () => ({ kind, board: await agentTeam.getBoard(teamId, query) });
  }, [teamId, listKey]);
  const listRead = useTeamRead(eventsReady ? readList : null, setListed);

  const readTask = useMemo(() => (taskId ? () => agentTeam.getTask(teamId, taskId) : null), [teamId, taskId]);
  const taskRead = useTeamRead(eventsReady ? readTask : null, setTask);

  const [graph, setGraph] = useState<TeamGraph | null>(null);
  const readGraph = useMemo(() => (graphShown ? () => agentTeam.getGraph(teamId) : null), [teamId, graphShown]);
  // Most updates change nothing here. The same graph is then not laid out and drawn again.
  const acceptGraph = useCallback((next: TeamGraph) => setGraph((old) => (old && JSON.stringify(old) === JSON.stringify(next) ? old : next)), []);
  const graphRead = useTeamRead(eventsReady ? readGraph : null, acceptGraph);

  const feedShown = !!feed;
  const feedMember = feed?.memberId ?? null;
  const feedPages = feed?.pages ?? 0;
  const readFeed = useMemo(() => (feedShown ? async (): Promise<Feed> => {
    const items = new Map<string, TeamActivityItem>();
    let cursor: TeamActivityCursor | null = null;
    for (let page = 0; page < feedPages; page++) {
      const next = await agentTeam.getActivity(teamId, feedMember, cursor);
      for (const item of next.items) if (!items.has(activityKey(item))) items.set(activityKey(item), item);
      cursor = next.nextCursor;
      if (!cursor) break;
    }
    return { memberId: feedMember, items: [...items.values()], more: !!cursor };
  } : null), [teamId, feedShown, feedMember, feedPages]);
  const feedRead = useTeamRead(eventsReady ? readFeed : null, setActivity);

  const refreshers = [overviewRead.refresh, listRead.refresh, taskRead.refresh, graphRead.refresh, feedRead.refresh];
  // Each of them is stable.
  const refresh = useCallback(() => refreshers.forEach((run) => run()), refreshers);

  const updated = useCallback((event: TeamUpdate) => {
    if (event.teamId !== teamId) return;
    const next = event.usage;
    if (!next) {
      refresh();
      return;
    }
    const old = usage.current.get(next.memberId);
    const latest = old ? {
      memberId: next.memberId,
      ...mergeTokenUsage(old, next),
      estimatedCostUsd: Math.max(old.estimatedCostUsd, next.estimatedCostUsd),
      teamCostUsd: Math.max(old.teamCostUsd ?? 0, next.teamCostUsd ?? 0),
    } : next;
    usage.current.set(next.memberId, latest);
    setOverview((prev) => prev ? mergeTeamUsage(prev, [latest]) : prev);
  }, [teamId, refresh]);
  useTeamEvents(true, updated, markReady);

  return {
    overview,
    /** Null until what is asked for now was read once; an older page of the same list stays meanwhile. */
    board: list && listed?.kind === list.kind ? listed.board : null,
    task: taskId && task?.task.id === taskId ? task : null,
    activity: feedShown && activity?.memberId === feedMember ? activity : null,
    graph: graphShown ? graph : null,
    loading: overviewRead.loading || (nativeAvailable && !eventsReady),
    listLoading: listRead.loading,
    feedLoading: feedRead.loading,
    failure: overviewRead.failure ?? listRead.failure,
    graphFailure: graphRead.failure,
    taskFailure: taskRead.failure,
    feedFailure: feedRead.failure,
    refresh,
  };
}

export function useTeamMemory(memory: TeamViewMemory) {
  const subscribe = useCallback((listener: () => void) => {
    memory.listeners.add(listener);
    return () => { memory.listeners.delete(listener); };
  }, [memory]);
  const view = useSyncExternalStore(subscribe, () => memory.state);
  const action = useSyncExternalStore(subscribe, () => memory.action);
  return { view, action };
}

/** Puts a scrolling part back to where it was, once its content is there. */
export function useKeptScroll(store: Record<string, number>, key: string, ready: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const restored = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!ready || !ref.current || restored.current === key) return;
    ref.current.scrollTop = store[key] ?? 0;
    restored.current = key;
  }, [store, key, ready]);
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (restored.current === key && event.target === event.currentTarget) store[key] = event.currentTarget.scrollTop;
  };
  return { ref, onScroll };
}
