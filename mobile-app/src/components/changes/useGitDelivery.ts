import { useCallback, useEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { remoteRpc } from '../../lib/mobileClient';
import type { CapabilitySet } from '../../models/companionModels';
import type {
  GitCreatePrResult,
  GitDeliveryStatus,
  GitMergeMode,
  GitMergeWorktreeResult,
} from '../../types/companion';
import { useErrorText } from './text';

const EMPTY_FORM = {
  commitTitle: '',
  commitBody: '',
  commitAll: false,
  setUpstream: true,
  mergeMode: 'merge' as GitMergeMode,
  mergeTarget: '',
  prTitle: '',
  prBody: '',
  prBase: '',
  prDraft: false,
};
export type GitForm = typeof EMPTY_FORM;

type Options = {
  sessionId: string;
  hostId?: string | null;
  caps: CapabilitySet;
  /** The Git page is open. */
  active: boolean;
  refreshToken: number;
  notify: (message: string) => void;
  onFilesChanged: () => void;
  onCommitted?: () => Promise<void> | void;
  onHandoff?: (prompt: string) => void;
};

/** Git state, the texts typed so far and the writes. Texts survive a failed write and leaving the page. */
export function useGitDelivery({
  sessionId, hostId, caps, active, refreshToken, notify, onFilesChanged, onCommitted, onHandoff,
}: Options) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const sequence = useRef(0);
  const [status, setStatus] = useState<GitDeliveryStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [form, setForm] = useState<GitForm>(EMPTY_FORM);
  const [mergeResult, setMergeResult] = useState<GitMergeWorktreeResult | null>(null);
  const [prResult, setPrResult] = useState<GitCreatePrResult | null>(null);
  const edit = useCallback((patch: Partial<GitForm>) => setForm((current) => ({ ...current, ...patch })), []);

  const load = useCallback(async () => {
    const id = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const next = await remoteRpc.gitDeliveryStatus(sessionId, hostId);
      if (sequence.current !== id) return;
      setStatus(next);
      const base = next.defaultBaseBranch;
      if (base) {
        setForm((current) => ({
          ...current, mergeTarget: current.mergeTarget || base, prBase: current.prBase || base,
        }));
      }
    } catch (failure) {
      if (sequence.current === id) setError(errorText(failure));
    } finally {
      if (sequence.current === id) setLoading(false);
    }
  }, [sessionId, hostId, errorText]);

  useEffect(() => {
    if (active) void load();
  }, [active, load, refreshToken]);

  const canWrite = caps.canGitWrite && Boolean(status?.available) && !status?.inProgressOp;

  /** One write at a time. An answer to an earlier read must not replace the state after the write. */
  const write = async (action: () => Promise<void>): Promise<boolean> => {
    if (!canWrite || busyRef.current) return false;
    busyRef.current = true;
    sequence.current += 1;
    setLoading(false);
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const stage = (paths: string[] | null, unstage: boolean) => write(async () => {
    setStatus(await remoteRpc.gitStage(sessionId, {
      paths,
      unstage,
      expectedRevision: status?.worktreeRevision ?? status?.indexRevision ?? null,
      hostId,
    }));
    onFilesChanged();
  });

  const commit = () => write(async () => {
    const title = form.commitTitle.trim();
    if (!title) return;
    // The desktop compares the whole working tree when it also stages, and the index when it does not.
    const revision = form.commitAll ? status?.worktreeRevision : status?.indexRevision;
    const result = await remoteRpc.gitCommit(sessionId, {
      title,
      body: form.commitBody.trim() || null,
      stageAll: form.commitAll,
      expectedRevision: revision ?? null,
      hostId,
    });
    setStatus(result.status);
    edit({ commitTitle: '', commitBody: '', commitAll: false });
    setPrResult(null);
    notify(t('git.commitSuccess', { oid: result.shortOid, title: result.title }));
    onFilesChanged();
    await onCommitted?.();
  });

  const push = () => write(async () => {
    const result = await remoteRpc.gitPush(sessionId, {
      remote: status?.remoteName ?? null,
      setUpstream: form.setUpstream,
      hostId,
    });
    setStatus(result.status);
    notify(t('git.pushSuccess', { branch: result.branch, remote: result.remote }));
  });

  const merge = (keepConflicts: boolean) => write(async () => {
    setMergeResult(null);
    const result = await remoteRpc.gitMergeWorktree(sessionId, {
      mode: form.mergeMode,
      targetBranch: form.mergeTarget.trim() || status?.defaultBaseBranch || null,
      keepConflicts,
      hostId,
    });
    setMergeResult(result);
    setStatus(result.status);
    if (result.outcome === 'merged' || result.outcome === 'rebased') {
      notify(t('git.mergeSuccess', { message: result.message }));
      onFilesChanged();
    } else if (result.outcome === 'conflictKept' && result.agentHandoffPrompt) {
      onHandoff?.(result.agentHandoffPrompt);
      notify(t('git.conflictHandedOff'));
    }
  });

  const createPr = () => write(async () => {
    const title = form.prTitle.trim();
    if (!title) return;
    const result = await remoteRpc.gitCreatePr(sessionId, {
      title,
      body: form.prBody.trim() || null,
      baseBranch: form.prBase.trim() || status?.defaultBaseBranch || null,
      draft: form.prDraft,
      hostId,
    });
    setPrResult(result);
    if (result.created) edit({ prTitle: '', prBody: '' });
  });

  return {
    status, loading, error, busy, form, edit, canWrite, mergeResult, prResult,
    load, stage, commit, push, merge, createPr,
  };
}
export type GitDelivery = ReturnType<typeof useGitDelivery>;
