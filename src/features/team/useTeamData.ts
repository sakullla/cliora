import { useCallback, useEffect, useRef, useState } from 'react';
import { agentTeam, nativeAvailable, onTeamUpdated } from '../../lib/native';
import type { TeamListItem, TeamUpdate } from '../../types/team';

// Keep one request in flight per query. A burst (including the event emitted by
// the action we just finished) needs at most one more snapshot. No polling.
export function useTeamRead<T>(
  read: (() => Promise<T>) | null,
  accept: (result: T) => void,
) {
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const request = useRef<() => void>(() => {});
  const refresh = useCallback(() => request.current(), []);
  useEffect(() => {
    setFailure(null);
    if (!nativeAvailable || !read) {
      setLoading(false);
      return;
    }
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

export function useTeamEvents(enabled: boolean, listener: (event: TeamUpdate) => void, onReady?: () => void) {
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

const NO_TEAMS: TeamListItem[] = [];

/** `enabled` is the feature switch: off, nothing is read or heard and no team is known. */
export function useTeamList(active: boolean, enabled: boolean) {
  const [teams, setTeams] = useState<TeamListItem[]>(NO_TEAMS);
  const [loaded, setLoaded] = useState(false);
  const accept = useCallback((list: TeamListItem[]) => {
    if (Array.isArray(list)) {
      setTeams(list);
      setLoaded(true);
    }
  }, []);
  const { loading, failure, refresh } = useTeamRead(active && enabled ? agentTeam.list : null, accept);
  const updated = useCallback((event: TeamUpdate) => {
    if (!event.usage) refresh();
  }, [refresh]);
  useTeamEvents(active && enabled, updated);
  // Turning the feature off pauses the teams, so an old list must not reappear with it.
  useEffect(() => {
    if (!enabled) {
      setTeams(NO_TEAMS);
      setLoaded(false);
    }
  }, [enabled]);
  return {
    teams: enabled ? teams : NO_TEAMS,
    setTeams,
    reloadTeams: refresh,
    loading: enabled && loading,
    loaded: enabled && loaded,
    failure: enabled ? failure : null,
  };
}
