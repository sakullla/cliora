import { useCallback, useEffect, useRef, useState } from 'react';
import { agentTeam, nativeAvailable, onTeamUpdated } from '../../lib/native';
import type { TeamBoard, TeamBoardQuery, TeamRecord, TeamUpdate } from '../../types/team';
import { mergeTeamUsage, mergeTokenUsage } from './teamModel';

// Keep one request in flight per query. A burst (including the event emitted by
// the action we just finished) needs at most one more snapshot. No polling.
function useTeamRead<T>(
  read: (() => Promise<T>) | null,
  accept: (result: T) => void,
) {
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const request = useRef<() => void>(() => {});
  const refresh = useCallback(() => request.current(), []);
  useEffect(() => {
    if (!nativeAvailable || !read) return;
    let stopped = false;
    let pending = false;
    let again = false;
    let timer: number | undefined;
    const load = async () => {
      pending = true;
      setLoading(true);
      try {
        const next = await read();
        if (!stopped) {
          accept(next);
          setFailure(null);
        }
      } catch (error) {
        if (!stopped) setFailure(error);
      } finally {
        pending = false;
        if (!stopped) {
          setLoading(false);
          if (again) {
            again = false;
            request.current();
          }
        }
      }
    };
    request.current = () => {
      if (pending) {
        again = true;
      } else if (timer === undefined) {
        timer = window.setTimeout(() => {
          timer = undefined;
          void load();
        }, 60);
      }
    };
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      request.current = () => {};
    };
  }, [read, accept]);
  return { loading, failure, refresh };
}

function useTeamEvents(enabled: boolean, listener: (event: TeamUpdate) => void, onReady?: () => void) {
  useEffect(() => {
    if (!enabled || !nativeAvailable) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onTeamUpdated((event) => {
      if (!disposed) listener(event);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {
      // The board remains readable when this host cannot stream updates.
    }).finally(() => {
      if (!disposed) onReady?.();
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled, listener, onReady]);
}

const NO_TEAMS: TeamRecord[] = [];

/** `enabled` is the feature switch: off, nothing is read or heard and no team is known. */
export function useTeamList(active: boolean, enabled: boolean) {
  const [teams, setTeams] = useState<TeamRecord[]>(NO_TEAMS);
  const accept = useCallback((list: TeamRecord[]) => {
    if (Array.isArray(list)) setTeams(list);
  }, []);
  const { refresh } = useTeamRead(active && enabled ? agentTeam.list : null, accept);
  const updated = useCallback((event: TeamUpdate) => {
    if (!event.usage) refresh();
  }, [refresh]);
  useTeamEvents(active && enabled && teams.length > 0, updated);
  // Turning the feature off pauses the teams, so an old list must not reappear with it.
  useEffect(() => {
    if (!enabled) setTeams(NO_TEAMS);
  }, [enabled]);
  return { teams: enabled ? teams : NO_TEAMS, setTeams, reloadTeams: refresh };
}

// The page is keyed by team. A changed query cancels the previous response
// but keeps the live event subscription, draft and cumulative usage intact.
export function useTeamBoard(teamId: string | null, query: TeamBoardQuery) {
  const [board, setBoard] = useState<TeamBoard | null>(null);
  // Subscribe before taking the first snapshot. Otherwise an update can
  // arrive after SQLite was read but before the async listener is attached.
  const [eventsReady, setEventsReady] = useState(false);
  const markReady = useCallback(() => setEventsReady(true), []);
  const usage = useRef(new Map<string, NonNullable<TeamUpdate['usage']>>());
  const read = useCallback(() => agentTeam.getBoard(teamId!, query), [teamId, query]);
  const accept = useCallback((result: TeamBoard) => {
    setBoard(mergeTeamUsage(result, usage.current.values()));
    usage.current.clear();
  }, []);
  const state = useTeamRead(teamId && eventsReady ? read : null, accept);
  const { refresh } = state;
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
    setBoard((prev) => prev ? mergeTeamUsage(prev, [latest]) : prev);
  }, [teamId, refresh]);
  useTeamEvents(Boolean(teamId), updated, markReady);
  return { ...state, loading: state.loading || Boolean(teamId && nativeAvailable && !eventsReady), board };
}
