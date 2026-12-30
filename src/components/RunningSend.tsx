import { useEffect, useId, useRef, useState } from 'react';
import { containDialogScroll } from '../lib/dialogScroll';
import type { AcpSessionSnapshot } from '../types/acp';
import { runningAlternative, turnAction, type RunningSend, type TurnAction } from '../lib/acpSendPolicy';
import zhCommon from '../i18n/locales/zh/common';
import enCommon from '../i18n/locales/en/common';
import styles from './RunningSend.module.css';

type Choice = Exclude<RunningSend, 'queue'>;
type Selection = { key: string; mode: Choice };
type Confirmation = { key: string; selectionKey: string; run: () => void; force: boolean };

export function useRunningSend(session: AcpSessionSnapshot, writable: boolean, zh: boolean) {
  const turnId = session.foreground?.actionTurnId;
  const alternative = runningAlternative(session, writable);
  // Anchor mode selection strictly to session + turn + negotiated alternative so transient
  // snapshot refreshes (e.g. stoppingSince ticks or stream updates) never silently reset the user's choice.
  const selectionKey = JSON.stringify([session.id, turnId ?? '', alternative ?? '']);
  const confirmKey = JSON.stringify([session.id, turnId ?? '', writable]);
  // Force-stop confirmation must invalidate immediately if the turn finishes stopping or changes stoppingSince.
  const forceConfirmKey = JSON.stringify([session.id, turnId ?? '', session.state, writable, session.stoppingSince ?? null]);
  const [selection, setSelection] = useState<Selection>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const dialog = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const title = useId();
  const description = useId();

  const copy = (zh ? zhCommon : enCommon).runningSend;
  const labels: Record<RunningSend, string> = {
    queue: copy.queue,
    guide: copy.guide,
    interrupt: copy.interrupt,
  };
  const shortLabels: Record<RunningSend, string> = {
    queue: copy.shortQueue,
    guide: copy.shortGuide,
    interrupt: copy.shortInterrupt,
  };
  const selected: RunningSend = selection?.key === selectionKey && selection.mode === alternative ? selection.mode : 'queue';

  useEffect(() => {
    setSelection((current) => (current?.key === selectionKey ? current : undefined));
    setConfirmation((current) => (current && !current.force && current.selectionKey !== selectionKey ? undefined : current));
  }, [selectionKey]);

  useEffect(() => {
    setConfirmation((current) => (current && !current.force && current.key !== confirmKey ? undefined : current));
  }, [confirmKey]);

  useEffect(() => {
    setConfirmation((current) => (
      current && current.force && (session.state !== 'stopping' || current.key !== forceConfirmKey)
        ? undefined
        : current
    ));
  }, [forceConfirmKey, session.state]);

  const confirmationValid = Boolean(
    confirmation && (
      confirmation.force
        ? session.state === 'stopping' && confirmation.key === forceConfirmKey
        : confirmation.key === confirmKey && confirmation.selectionKey === selectionKey
    ),
  );

  useEffect(() => {
    if (confirmationValid && dialog.current && !dialog.current.open) {
      dialog.current.showModal();
    } else if (!confirmationValid && dialog.current?.open) {
      dialog.current.close();
    }
    return confirmationValid && dialog.current ? containDialogScroll(dialog.current) : undefined;
  }, [confirmationValid]);

  function captureOriginFocus() {
    if (typeof document === 'undefined') return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  function restoreComposerFocus() {
    if (typeof document === 'undefined') return;
    const origin = returnFocus.current;
    returnFocus.current = null;
    const candidate =
      origin instanceof HTMLTextAreaElement || origin instanceof HTMLInputElement
        ? origin
        : origin?.closest('[data-acp-composer-card], [data-acp-composer]')?.querySelector<HTMLElement>('textarea')
          ?? document.querySelector<HTMLElement>('[data-acp-input-wrap] textarea, [data-testid="acp-composer-input"]')
          ?? origin;
    if (candidate?.isConnected) {
      requestAnimationFrame(() => candidate.focus({ preventScroll: true }));
    }
  }

  function dismissConfirmation(restoreFocus = true) {
    if (dialog.current?.open) dialog.current.close();
    setConfirmation(undefined);
    if (restoreFocus) restoreComposerFocus();
  }

  function request(mode: RunningSend, run: (action?: TurnAction) => void) {
    if (!writable) return;
    const send = () => {
      const action = turnAction(session, writable, mode, turnId, true);
      if (!action && mode !== 'queue') return;
      setSelection(undefined);
      run(action ?? undefined);
    };
    if (mode === 'interrupt') {
      captureOriginFocus();
      setConfirmation({ key: confirmKey, selectionKey, run: send, force: false });
    } else {
      send();
    }
  }

  const force = confirmation?.force;
  const heading = force ? copy.forceStop : labels.interrupt;
  const bodyText = force ? copy.forceStopBody : copy.interruptBody;
  const prompt = confirmationValid && confirmation && (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby={title}
      aria-describedby={description}
      data-acp-confirm-action=""
      onCancel={(event) => {
        event.preventDefault();
        dismissConfirmation(true);
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) dismissConfirmation(true);
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className={styles.dialogBody}>
        <div className={styles.dialogHead}>
          <span className={styles.dialogIcon} aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 9v4M12 16.5v.01M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
            </svg>
          </span>
          <div className={styles.dialogCopy}>
            <strong id={title}>{heading}</strong>
            <p id={description}>{bodyText}</p>
          </div>
        </div>
      </div>
      <div className={styles.dialogActions}>
        <button type="button" autoFocus onClick={() => dismissConfirmation(true)}>{copy.cancel}</button>
        <button
          type="button"
          data-confirm=""
          onClick={() => {
            const run = confirmation.run;
            dismissConfirmation(false);
            run();
          }}
        >
          {heading}
        </button>
      </div>
    </dialog>
  );

  function modeIcon(mode: RunningSend) {
    if (mode === 'guide') {
      return <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 8h9" />
        <path d="M8.5 4.5 12 8l-3.5 3.5" />
      </svg>;
    }
    if (mode === 'interrupt') {
      return <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 2.5 4.5 8.5H8l-1 5 4.5-6H8l1-5Z" />
      </svg>;
    }
    return <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 4.5h6.5M3 8h6.5M3 11.5h4.5" />
      <path d="M12 7v5M9.75 9.75 12 12l2.25-2.25" />
    </svg>;
  }

  function control(submit: () => void, disabled: boolean, hint: string, mobile = false) {
    const next = selected === 'queue' ? alternative : 'queue';
    const change = next ? copy.switchTo.replace('{{mode}}', labels[next]) : undefined;
    return <span className={styles.group} data-send-mode={selected} data-mobile={mobile || undefined}>
      <button
        type="button"
        className={styles.main}
        disabled={disabled}
        data-acp-enqueue=""
        title={hint}
        aria-keyshortcuts="Enter"
        data-send-mode={selected}
        data-testid={mobile ? 'acp-enqueue-btn' : undefined}
        onClick={submit}
      >
        {modeIcon(selected)}
        <span>{labels[selected]}</span>
      </button>
      {next && <button
        type="button"
        className={styles.switcher}
        disabled={disabled}
        data-acp-switch-send=""
        data-alt-mode={next}
        aria-label={change}
        title={change}
        onClick={() => setSelection(next === 'queue' ? undefined : { key: selectionKey, mode: next })}
      >
        {modeIcon(next)}
        <span className={styles.altLabel}>{shortLabels[next]}</span>
      </button>}
    </span>;
  }

  return {
    selected,
    alternative,
    labels,
    request,
    control,
    prompt,
    confirmForce: (run: () => void) => {
      if (!writable || session.state !== 'stopping') return;
      captureOriginFocus();
      setConfirmation({ key: forceConfirmKey, selectionKey, run, force: true });
    },
  };
}
