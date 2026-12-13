import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import type { AcpRevertPreview } from '../../../types/acp';
import { displayPath, previewText } from './acpView';
import {
  REWIND_REASON_KEYS,
  resolveRewindMode,
  rewindTouchesCode,
  type AcpRewindMode,
  type AcpRewindOption,
} from './rewindModel';
import acpStyles from './acp.module.css';
import styles from './AcpInspector.module.css';

/** How a confirmed rewind ended: done, or failed with the code undo it left (if any). */
export type AcpRewindOutcome =
  | { ok: true }
  | { ok: false; error: string; undoId: string | null; codeDone: boolean };

const MODE_LABEL_KEYS: Record<AcpRewindMode, string> = {
  both: 'sessions.acpRewindBoth',
  code: 'sessions.acpRewindCode',
  conversation: 'sessions.acpRewindConversation',
};

/**
 * "回到此处" (ADR-6): three choices, each disabled with its reason when the turn or the
 * conversation cannot do it. Going back in the code lists the files it will restore or
 * delete before anything changes; a conversation fork that fails after the code went
 * back offers to undo the code right here.
 */
export function AcpRewindDialog({
  prompt,
  directory,
  options,
  loadPreview,
  onConfirm,
  onUndo,
  onLeaveUndo,
  onClose,
}: {
  /** The prompt being returned to, shown as the dialog's subtitle. */
  prompt: string;
  directory: string;
  options: readonly AcpRewindOption[];
  loadPreview: () => Promise<AcpRevertPreview>;
  onConfirm: (mode: AcpRewindMode, preview: AcpRevertPreview | null) => Promise<AcpRewindOutcome>;
  onUndo: (undoId: string) => Promise<void>;
  /** The dialog closes while a code revert it made is still not undone (with the text
   *  that said so, or null when the conversation went back after all). */
  onLeaveUndo: (undoId: string, text: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const groupName = useId();
  const [chosen, setChosen] = useState<AcpRewindMode | null>(null);
  // A code revert that a failed fork left behind; it outlives a retry, and closing the
  // dialog hands it to a toast instead of dropping it.
  const [leftUndo, setLeftUndoState] = useState<{ undoId: string; error: string } | null>(null);
  const leftUndoRef = useRef<{ undoId: string; error: string } | null>(null);
  const setLeftUndo = (value: { undoId: string; error: string } | null) => {
    leftUndoRef.current = value;
    setLeftUndoState(value);
  };
  // Once the code went back, going back in the code again would only bury the first undo:
  // the code choices stay off and a retry only forks.
  const shownOptions = leftUndo
    ? options.map((option) => (rewindTouchesCode(option.mode) ? { ...option, available: false, reason: null } : option))
    : options;
  const mode = resolveRewindMode(shownOptions, chosen);
  const codeAvailable = options.some((option) => option.mode === 'code' && option.available);
  const [preview, setPreview] = useState<{ loading: boolean; data: AcpRevertPreview | null; error: string }>({ loading: false, data: null, error: '' });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error: string } | null>(null);
  const requested = useRef(false);
  const onLeaveUndoRef = useRef(onLeaveUndo);
  onLeaveUndoRef.current = onLeaveUndo;

  // Unmounted without a close (the conversation was reset under it): the undo still
  // goes to a toast.
  useEffect(() => () => {
    const pending = leftUndoRef.current;
    leftUndoRef.current = null;
    if (pending) onLeaveUndoRef.current(pending.undoId, pending.error);
  }, []);

  // The file list is read once, as soon as the code part is known to be possible.
  useEffect(() => {
    if (!codeAvailable || requested.current) return;
    requested.current = true;
    setPreview({ loading: true, data: null, error: '' });
    let alive = true;
    loadPreview()
      .then((data) => { if (alive) setPreview({ loading: false, data, error: '' }); })
      .catch((value) => {
        if (alive) setPreview({ loading: false, data: null, error: String((value as { message?: string })?.message ?? value ?? '') });
      });
    return () => { alive = false; };
  }, [codeAvailable, loadPreview]);

  const touchesCode = rewindTouchesCode(mode);
  const files = preview.data?.files ?? [];
  const restoreFiles = files.filter((file) => file.action === 'restore');
  const deleteFiles = files.filter((file) => file.action === 'delete');
  const conflictFiles = files.filter((file) => file.externalModified);
  const canConfirm = !!mode && !busy && (!touchesCode || (!!preview.data && !preview.loading))
    && !(mode === 'code' && files.length === 0);

  async function confirm() {
    if (!mode || !canConfirm) return;
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await onConfirm(mode, touchesCode ? preview.data : null);
      if (outcome.ok) {
        const pending = leftUndoRef.current;
        leftUndoRef.current = null;
        if (pending) onLeaveUndo(pending.undoId, null);
        onClose();
        return;
      }
      setFailure({ error: outcome.error });
      // Keep the first undo: it is the one that leads back to the original code.
      if (outcome.undoId && !leftUndoRef.current) setLeftUndo({ undoId: outcome.undoId, error: outcome.error });
      // The code already went back: trying again only forks.
      if (outcome.codeDone && options.some((option) => option.mode === 'conversation' && option.available)) {
        setChosen('conversation');
      }
    } finally {
      setBusy(false);
    }
  }

  async function undo(undoId: string) {
    setBusy(true);
    try {
      await onUndo(undoId);
    } finally {
      setBusy(false);
      setLeftUndo(null);
      onClose();
    }
  }

  function dismiss() {
    if (busy) return;
    const pending = leftUndoRef.current;
    leftUndoRef.current = null;
    if (pending) onLeaveUndo(pending.undoId, pending.error);
    onClose();
  }

  const group = (label: string, items: typeof files, tone?: 'warning') => (items.length > 0 && <div className={styles.revertGroup} data-tone={tone}>
    <strong>{label}</strong>
    <ul>{items.map((file) => <li key={file.path}><code>{displayPath(directory, file.path)}</code></li>)}</ul>
  </div>);

  return createPortal(<GuideDialog open title={t('sessions.acpRewind')} hint={previewText(prompt) || undefined} closeDisabled={busy} onClose={dismiss}>
    <div className={styles.revertDialogBody} data-acp-rewind-dialog="">
      <div className={styles.rewindOptions} role="radiogroup" aria-label={t('sessions.acpRewind')}>
        {shownOptions.map((option) => <label
          key={option.mode}
          className={styles.rewindOption}
          data-acp-rewind-option={option.mode}
          data-checked={mode === option.mode || undefined}
          data-disabled={!option.available || undefined}
        >
          <input
            type="radio"
            name={groupName}
            value={option.mode}
            checked={mode === option.mode}
            disabled={!option.available || busy}
            onChange={() => setChosen(option.mode)}
          />
          <span className={styles.rewindOptionCopy}>
            <span>{t(MODE_LABEL_KEYS[option.mode])}</span>
            {!option.available && option.reason && <small data-acp-rewind-reason={option.reason}>{t(REWIND_REASON_KEYS[option.reason])}</small>}
          </span>
        </label>)}
      </div>

      {touchesCode && <div className={styles.rewindFiles} data-acp-rewind-files="">
        {preview.loading
          ? <p className={styles.revertNote}>{t('sessions.acpRewindPreviewLoading')}</p>
          : preview.error
            ? <p className={styles.errorBanner} role="alert">{preview.error}</p>
            : preview.data && (files.length === 0
              ? <p className={styles.revertNote}>{t('sessions.acpRewindNoFiles')}</p>
              : <>
                {group(t('sessions.acpRewindRestore', { count: restoreFiles.length }), restoreFiles)}
                {group(t('sessions.acpRewindDelete', { count: deleteFiles.length }), deleteFiles)}
                {group(t('sessions.acpRewindConflicts', { count: conflictFiles.length }), conflictFiles, 'warning')}
              </>)}
      </div>}

      {failure && <div className={styles.errorBanner} role="alert" data-acp-rewind-error="">
        <span>{failure.error}</span>
        {leftUndo && <button
          type="button"
          className={styles.retryBtn}
          data-acp-rewind-undo=""
          disabled={busy}
          onClick={() => { void undo(leftUndo.undoId); }}
        >
          {t('sessions.acpRewindUndoCode')}
        </button>}
      </div>}

      <div className={styles.revertActions}>
        <button type="button" className={acpStyles.action} data-variant="quiet" disabled={busy} onClick={dismiss}>
          {t('common.dialog.cancel')}
        </button>
        <button
          type="button"
          className={acpStyles.action}
          data-variant={touchesCode ? 'danger' : 'primary'}
          data-acp-rewind-confirm=""
          disabled={!canConfirm}
          onClick={() => { void confirm(); }}
        >
          {busy ? t('sessions.acpRewindRunning') : t('sessions.acpRewind')}
        </button>
      </div>
    </div>
  </GuideDialog>, document.body);
}
