import { useCallback, useRef, useState } from 'react';
import type { DiffHunk } from '@cliora/features/sessions/acp/diffHunksModel';
import type { NumberedDiffRow } from '@cliora/lib/textDiff';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../../lib/mobileClient';
import { launchOutcomeUnknown } from '../../models/launcherModels';
import { hunkToRemoteHunkRange, type CapabilitySet } from '../../models/companionModels';
import type { DiffReviewScope } from '../../models/diffReviewHelper';
import type { AcpCheckpointList, AcpRevertPreview, AcpReviewFileDiff, RewindTarget } from '../../types/companion';
import type { FileDiff } from './useFileDiff';
import { useErrorText, useReasonText, useRefusal, type Refusal } from './text';

export type Checkpoint = AcpCheckpointList['items'][number];
type TurnTarget = Extract<RewindTarget, { kind: 'turn' }>;
type HunkTarget = Extract<RewindTarget, { kind: 'hunk' }>;

/** What the confirmation sheet asks. `blocked` keeps its button disabled, `error` says why the preview failed. */
export type RewindRequest = { error: string | null; blocked: boolean } & (
  | { kind: 'turn'; checkpoint: Checkpoint; target: TurnTarget; preview: AcpRevertPreview | null }
  | { kind: 'hunk'; path: string; shownPath: string; startLine: number; oldCount: number; newCount: number; target: HunkTarget; onSettled: () => void }
  | { kind: 'undo'; undoId: string; summary: string }
);

const isTurnPreview = (value: unknown): value is AcpRevertPreview =>
  Boolean(value && typeof value === 'object' && Array.isArray((value as AcpRevertPreview).files));
const isFilePreview = (value: unknown): value is AcpReviewFileDiff =>
  Boolean(value && typeof value === 'object' && typeof (value as AcpReviewFileDiff).available === 'boolean');

type Options = {
  sessionId: string;
  hostId?: string | null;
  caps: CapabilitySet;
  notify: (message: string) => void;
  /** Reads everything again after files changed. */
  onChanged: () => Promise<void>;
  /** The host refused because the files are no longer the ones on the screen. */
  onOutdated: () => void;
};

/** Preview, confirm, run and undo a rewind of one change or of a whole turn. */
export function useRewind({ sessionId, hostId, caps, notify, onChanged, onOutdated }: Options) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const reasonText = useReasonText();
  const refusal = useRefusal();
  const sequence = useRef(0);
  const [request, setRequest] = useState<RewindRequest | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUndo, setLastUndo] = useState<{ undoId: string; summary: string; path?: string } | null>(null);
  const allowed = caps.canRewind && !caps.isReadOnly && caps.isConnected;

  const close = useCallback(() => {
    sequence.current += 1;
    setPreviewing(false);
    setRequest(null);
  }, []);

  const preview = async (initial: RewindRequest, target: RewindTarget, check: (answer: unknown) => RewindRequest) => {
    const id = ++sequence.current;
    setError(null);
    setPreviewing(true);
    setRequest(initial);
    try {
      const answer = await remoteRpc.acpPreviewRewind(sessionId, target, hostId);
      if (sequence.current === id) setRequest(check(answer));
    } catch (failure) {
      if (sequence.current !== id) return;
      const { code } = normalizeCommandError(failure);
      // A host may be unable to preview a whole turn and still rewind it. One change needs the comparison.
      const blocked = initial.kind === 'hunk' || code === 'forbidden_read_only' || code === 'forbidden_high_risk_locked';
      setRequest({ ...initial, error: errorText(failure), blocked });
    } finally {
      if (sequence.current === id) setPreviewing(false);
    }
  };

  const openTurn = (checkpoint: Checkpoint) => {
    if (!allowed) return;
    const target: TurnTarget = { kind: 'turn', turn_id: checkpoint.turnId };
    const initial: RewindRequest = { kind: 'turn', checkpoint, target, preview: null, error: null, blocked: false };
    void preview(initial, target, (answer) => ({ ...initial, preview: isTurnPreview(answer) ? answer : null }));
  };

  /** `onSettled` runs when the change is gone or was outdated, so that nothing on the page still points to it. */
  const openHunk = (
    file: FileDiff, scope: DiffReviewScope, rows: readonly NumberedDiffRow[], hunk: DiffHunk, onSettled: () => void,
  ) => {
    if (!allowed) return;
    const range = hunkToRemoteHunkRange(rows, hunk);
    const shown = file.review?.available ? file.review : null;
    const path = shown?.path || file.path;
    const target: HunkTarget = {
      kind: 'hunk', scope, path, base_ref: shown?.baseRef ?? '', expected_hash: shown?.currentHash ?? '', hunk: range,
    };
    const initial: Extract<RewindRequest, { kind: 'hunk' }> = {
      kind: 'hunk', path, shownPath: file.path, startLine: hunk.firstLine ?? range.new_start,
      oldCount: range.old_count, newCount: range.new_count, target, onSettled, error: null, blocked: !shown,
    };
    const refuse = (message: string): RewindRequest => ({ ...initial, error: message, blocked: true });

    void preview(initial, target, (answer) => {
      if (!isFilePreview(answer)) {
        return shown ? initial : refuse(reasonText(file.review?.reason ?? 'no_checkpoint'));
      }
      if (!answer.available) return refuse(reasonText(answer.reason));
      // Only the content on the screen may be rewound. Without a review snapshot the preview must name its
      // base and hash, and both of its texts must be the ones shown.
      const same = shown
        ? (!answer.baseRef || answer.baseRef === shown.baseRef) &&
          (!answer.currentHash || answer.currentHash === shown.currentHash)
        : (answer.baseText === undefined || (answer.baseText ?? null) === (file.texts?.before ?? null)) &&
          (answer.currentText === undefined || (answer.currentText ?? '') === (file.texts?.after ?? ''));
      if (!shown && (!answer.baseRef || !answer.currentHash)) return refuse(reasonText(answer.reason ?? 'no_checkpoint'));
      if (!same) return refuse(t('changes.rewindStale'));
      const resolved = answer.path || path;
      return {
        ...initial,
        path: resolved,
        target: {
          ...target,
          path: resolved,
          base_ref: answer.baseRef || shown?.baseRef || '',
          expected_hash: answer.currentHash || shown?.currentHash || '',
        },
        blocked: false,
      };
    });
  };

  const openUndo = () => {
    if (!lastUndo || !allowed) return;
    sequence.current += 1;
    setError(null);
    setPreviewing(false);
    setRequest({ kind: 'undo', ...lastUndo, error: null, blocked: false });
  };

  /** Runs what the sheet asked. Returns the refusal of the host, if any. */
  const run = async (confirmed: RewindRequest): Promise<Refusal | null> => {
    if (confirmed.kind === 'undo') {
      const result = await remoteRpc.acpUndoRewind(sessionId, confirmed.undoId, true, hostId);
      if (result.status !== 'restored') {
        if (result.status === 'expired') setLastUndo(null);
        return refusal('undo', result);
      }
      setLastUndo(null);
      notify(t('changes.rewindUndone'));
      return null;
    }
    const outcome = await remoteRpc.acpRewindCheckpoint(sessionId, confirmed.target, true, hostId);
    if ('status' in outcome && outcome.status !== 'reverted') return refusal('hunk', outcome);
    const summary = 'status' in outcome
      ? t('changes.rewindDoneFile', { path: outcome.path })
      : t('changes.rewindDone', { count: outcome.restored.length + outcome.deleted.length });
    // An older undo no longer works once something else was rewound.
    setLastUndo(outcome.undo_id
      ? { undoId: outcome.undo_id, summary, path: confirmed.kind === 'hunk' ? confirmed.shownPath : undefined }
      : null);
    if (!outcome.undo_id) notify(summary);
    return null;
  };

  const confirm = async () => {
    if (!request || busy || previewing || request.blocked) return;
    setBusy(true);
    setError(null);
    try {
      const refused = await run(request);
      if (refused) {
        setError(refused.message);
        if (refused.final) setRequest({ ...request, blocked: true });
        if (refused.outdated) {
          if (request.kind === 'hunk') request.onSettled();
          onOutdated();
        }
        return;
      }
      if (request.kind === 'hunk') request.onSettled();
      close();
      await onChanged();
    } catch (failure) {
      if (launchOutcomeUnknown(normalizeCommandError(failure))) {
        // Files may have changed: what the sheet asks about is no longer known to be there.
        setError(t('changes.outcomeUnknown'));
        setRequest({ ...request, blocked: true });
        onOutdated();
      } else setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return { allowed, request, previewing, busy, error, lastUndo, openTurn, openHunk, openUndo, close, confirm };
}
export type Rewind = ReturnType<typeof useRewind>;
