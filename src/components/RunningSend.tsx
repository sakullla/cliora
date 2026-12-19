import { useEffect, useId, useRef, useState } from 'react';
import type { AcpSessionSnapshot } from '../types/acp';
import { runningAlternative, turnAction, type RunningSend, type TurnAction } from '../lib/acpSendPolicy';
import styles from './RunningSend.module.css';

type Choice = Exclude<RunningSend, 'queue'>;
type Selection = { key: string; mode: Choice };
type Confirmation = { key: string; run: () => void; force: boolean };

export function useRunningSend(session: AcpSessionSnapshot, writable: boolean, zh: boolean) {
  const turnId = session.foreground?.actionTurnId;
  const key = JSON.stringify([session.id, turnId, session.state, writable, session.stoppingSince]);
  const alternative = runningAlternative(session, writable);
  const [selection, setSelection] = useState<Selection>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const selected: RunningSend = selection?.key === key && selection.mode === alternative ? selection.mode : 'queue';
  const labels = zh
    ? { queue: '排队发送', guide: '补充指导', interrupt: '中断后发送' }
    : { queue: 'Queue', guide: 'Guide', interrupt: 'Interrupt & send' };

  useEffect(() => {
    setSelection(undefined);
    setConfirmation(undefined);
  }, [key, alternative]);
  useEffect(() => {
    if (confirmation && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [confirmation]);

  function request(mode: RunningSend, run: (action?: TurnAction) => void) {
    if (!writable) return;
    const send = () => {
      const action = turnAction(session, writable, mode, turnId, true);
      if (!action && mode !== 'queue') return;
      setSelection(undefined);
      run(action ?? undefined);
    };
    if (mode === 'interrupt') setConfirmation({ key, run: send, force: false });
    else send();
  }

  const force = confirmation?.force;
  const heading = force ? (zh ? '强制停止' : 'Force stop') : labels.interrupt;
  const prompt = confirmation?.key === key && (
    <dialog ref={dialog} className={styles.dialog} aria-labelledby={title} data-acp-confirm-action=""
      onCancel={() => setConfirmation(undefined)} onKeyDown={(event) => event.stopPropagation()}>
      <strong id={title}>{heading}</strong>
      <p>{force
        ? zh ? '当前任务尚未停止。强制停止可能留下未完成的操作，已写入的文件不会自动还原。'
          : 'The task has not stopped. Work may be incomplete and existing file changes will remain.'
        : zh ? '此工具无法在执行中接收指导。将停止当前轮次，保留已写入的改动，然后优先发送这条消息。'
          : 'This agent cannot accept guidance mid-turn. The current turn will stop, file changes will remain, and this message will go first.'}</p>
      <div>
        <button type="button" autoFocus onClick={() => { dialog.current?.close(); setConfirmation(undefined); }}>{zh ? '取消' : 'Cancel'}</button>
        <button type="button" data-confirm="" onClick={() => {
          setConfirmation(undefined);
          dialog.current?.close();
          confirmation.run();
        }}>{heading}</button>
      </div>
    </dialog>
  );

  function control(submit: () => void, disabled: boolean, mobile = false) {
    const next = selected === 'queue' ? alternative : 'queue';
    const change = next && (zh ? '切换为' + labels[next] : 'Switch to ' + labels[next]);
    return <span className={styles.group} data-mobile={mobile || undefined}>
      <button type="button" disabled={disabled} data-acp-enqueue="" data-send-mode={selected}
        data-testid={mobile ? 'acp-enqueue-btn' : undefined} onClick={submit}>
        {labels[selected]}
      </button>
      {next && <button type="button" disabled={disabled} data-acp-switch-send=""
        aria-label={change ?? undefined} title={change ?? undefined}
        onClick={() => setSelection(next === 'queue' ? undefined : { key, mode: next })}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 6h10l-3-3M13 10H3l3 3" />
        </svg>
      </button>}
    </span>;
  }

  return {
    selected, alternative, labels, request, control, prompt,
    confirmForce: (run: () => void) => setConfirmation({ key, run, force: true }),
  };
}

