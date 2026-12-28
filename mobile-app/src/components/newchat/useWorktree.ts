import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../../lib/mobileClient';
import { isConnectionFailure } from '../../models/launcherModels';
import type { RemoteWorktreeBase, WorktreeBasePreview } from '../../types/companion';

export type WorktreeChoice = 'current' | 'existing' | 'create';
export type WorktreeBaseKind = 'default' | 'head' | 'reference';

type Input = {
  hostId: string | null;
  connected: boolean;
  /** False on an SSH host, when resuming and while the page is closed. */
  enabled: boolean;
  directory: string;
  taskText: string;
  /** The options are on screen: the proposed branch name follows the text typed until now. */
  visible: boolean;
};

/** Which checkout of the repository the session gets, with the desktop's answer to whether one can be made. */
export function useWorktree({ hostId, connected, enabled, directory, taskText, visible }: Input) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [choice, setChoice] = useState<WorktreeChoice>('current');
  const [existingPath, setExistingPath] = useState('');
  const [baseKind, setBaseKind] = useState<WorktreeBaseKind>('default');
  const [baseRef, setBaseRef] = useState('');
  const [branch, setBranch] = useState('');
  const [preview, setPreview] = useState<WorktreeBasePreview | null>(null);
  const [loading, setLoading] = useState(false);
  /** `final`: the desktop said that it cannot be done here. Otherwise it could not be asked. */
  const [error, setError] = useState<{ text: string; final: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const textRef = useRef(taskText);
  textRef.current = taskText;
  const answeredFor = useRef('');

  const base: RemoteWorktreeBase = useMemo(() => {
    if (baseKind === 'reference' && baseRef.trim()) return { kind: 'reference', reference: baseRef.trim() };
    return { kind: baseKind === 'head' ? 'head' : 'default' };
  }, [baseKind, baseRef]);

  const active = enabled && choice === 'create' && Boolean(hostId && directory);
  useEffect(() => {
    if (!active) {
      answeredFor.current = '';
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }
    const key = JSON.stringify([directory, base, attempt]);
    if (!visible && answeredFor.current === key) return;
    if (answeredFor.current !== key) {
      setPreview(null);
      setError(null);
    }
    let alive = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void remoteRpc
        .worktreeBasePreview({ directory, base, taskText: textRef.current.trim() || null }, hostId)
        .then((next) => {
          if (!alive) return;
          answeredFor.current = key;
          setPreview(next);
          setError(next.available ? null : { text: next.reason || t('launch.guard.worktreeNonGit'), final: true });
        })
        .catch((err) => {
          if (!alive) return;
          answeredFor.current = key;
          setPreview(null);
          const failure = normalizeCommandError(err);
          setError(
            isUnsupportedHostMethodError(err)
              ? { text: t('launch.worktreeUnsupportedHost'), final: true }
              : isConnectionFailure(failure) || failure.retryable
                ? { text: t('newChat.worktreeUnchecked'), final: false }
                : { text: errorText(err), final: true },
          );
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active, attempt, base, directory, hostId, t, visible]);

  // The line is back: ask again without a tap.
  const unchecked = useRef(false);
  unchecked.current = error !== null && !error.final;
  useEffect(() => {
    if (connected && unchecked.current) retry();
  }, [connected, retry]);

  const reset = useCallback(() => {
    setChoice('current');
    setExistingPath('');
    setBaseKind('default');
    setBaseRef('');
    setBranch('');
  }, []);

  return {
    choice, setChoice, existingPath, setExistingPath, baseKind, setBaseKind, baseRef, setBaseRef,
    branch, setBranch, base, preview, loading, error, retry, reset,
  };
}

export type WorktreeState = ReturnType<typeof useWorktree>;
