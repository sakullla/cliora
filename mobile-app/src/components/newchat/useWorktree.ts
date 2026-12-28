import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../../lib/mobileClient';
import type { RemoteWorktreeBase, WorktreeBasePreview } from '../../types/companion';

export type WorktreeChoice = 'current' | 'existing' | 'create';
export type WorktreeBaseKind = 'default' | 'head' | 'reference';

type Input = {
  hostId: string | null;
  /** False on an SSH host, when resuming and while the page is closed. */
  enabled: boolean;
  directory: string;
  taskText: string;
  /** The options are on screen: the proposed branch name follows the text typed until now. */
  visible: boolean;
};

/** Which checkout of the repository the session gets, with the desktop's answer to whether one can be made. */
export function useWorktree({ hostId, enabled, directory, taskText, visible }: Input) {
  const { t } = useMobileI18n();
  const [choice, setChoice] = useState<WorktreeChoice>('current');
  const [existingPath, setExistingPath] = useState('');
  const [baseKind, setBaseKind] = useState<WorktreeBaseKind>('default');
  const [baseRef, setBaseRef] = useState('');
  const [branch, setBranch] = useState('');
  const [preview, setPreview] = useState<WorktreeBasePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    const key = JSON.stringify([directory, base]);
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
          setError(next.available ? null : next.reason || t('launch.guard.worktreeNonGit'));
        })
        .catch((err) => {
          if (!alive) return;
          setPreview(null);
          setError(
            isUnsupportedHostMethodError(err)
              ? t('launch.worktreeUnsupportedHost')
              : normalizeCommandError(err).message,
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
  }, [active, base, directory, hostId, t, visible]);

  const reset = useCallback(() => {
    setChoice('current');
    setExistingPath('');
    setBaseKind('default');
    setBaseRef('');
    setBranch('');
  }, []);

  return {
    choice, setChoice, existingPath, setExistingPath, baseKind, setBaseKind, baseRef, setBaseRef,
    branch, setBranch, base, preview, loading, error, reset,
  };
}

export type WorktreeState = ReturnType<typeof useWorktree>;
