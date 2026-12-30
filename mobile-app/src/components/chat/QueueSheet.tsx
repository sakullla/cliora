import { useLayoutEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { AcpQueue, AcpSessionSnapshot } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { IconChevronDown, IconChevronUp } from '../Icons';
import { Button, IconButton, ListGroup, SwitchRow } from '../ui';
import styles from './QueueSheet.module.css';

export type QueueActions = {
  setPaused: (paused: boolean) => Promise<void>;
  update: (id: string, text: string) => Promise<boolean>;
  move: (id: string, delta: 1 | -1) => Promise<void>;
  sendNow: (id: string, steer: boolean) => Promise<void>;
  remove: (id: string) => Promise<boolean>;
};

type Entry = AcpQueue['items'][number];
type Pending = { item: Entry; kind: 'edit' | 'remove'; text: string };

function unchanged(a: Entry, b?: Entry) {
  return !!b && !b.editing && a.text === b.text && JSON.stringify(a.attachments) === JSON.stringify(b.attachments);
}

function Attachments({ item }: { item: Entry }) {
  const { t } = useMobileI18n();
  const labels = item.attachments ?? [];
  if (!labels.length) return null;
  return (
    <span className={styles.attachments}>
      {t('chat.queueAttachments', { count: labels.length })}
      {labels.map(label => label.name).filter(Boolean).map((name, i) => <span key={i}> · {name}</span>)}
    </span>
  );
}

/** The desktop can send or change a queued message while it is being edited here. */
export function QueueSheet({
  open, snapshot, writable, steer, busy, actions, onRecover, onClose,
}: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  writable: boolean;
  steer: boolean;
  busy: boolean;
  actions: QueueActions;
  onRecover?: (text: string) => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  const [chosen, setChosen] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [discard, setDiscard] = useState(false);
  const items = snapshot.queue?.items ?? [];
  const paused = Boolean(snapshot.queue?.paused);
  const index = items.findIndex(item => item.id === chosen);
  const changed = pending && !unchanged(pending.item, items[index]);
  const mode = pending?.kind;
  const edit = mode === 'edit';
  const selected = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    if (edit && !discard) input.current?.focus({ preventScroll: true });
    else if (!pending) selected.current?.scrollIntoView({ block: 'nearest' });
  }, [open, edit, discard, mode, chosen, index]);
  const close = () => {
    if (pending) {
      if (busy) return;
      if (edit && pending.text !== pending.item.text) setDiscard(true);
      else setPending(null);
      return;
    }
    setChosen(null);
    onClose();
  };

  if (pending) {
    const { item, text } = pending;
    const valid = writable && !busy && !changed && (!edit || !!text.trim() || !!item.attachments?.length);
    const submit = async () => {
      if (!valid) return;
      const saved = edit ? await actions.update(item.id, text) : await actions.remove(item.id);
      if (saved) setPending(null);
    };
    return (
      <BottomSheet open={open} onClose={close} testId="chat-queue-sheet" dismissible={!busy}
        title={t(discard ? 'chat.queueDiscard' : edit ? 'chat.queueEditTitle' : 'chat.queueRemoveTitle')}
        footer={(
          <div className={styles.confirm}>
            {discard ? (
              <>
                <Button onClick={() => setDiscard(false)}>{t('chat.queueKeepEditing')}</Button>
                <Button variant="danger" data-testid="queue-discard" onClick={() => { setDiscard(false); setPending(null); }}>
                  {t('chat.queueDiscardYes')}
                </Button>
              </>
            ) : (
              <>
                <Button disabled={busy} onClick={close}>{t('common.cancel')}</Button>
                {changed && edit ? (
                  <Button variant="primary" disabled={!onRecover || !text.trim() || busy} data-testid="queue-recover"
                    onClick={() => { onRecover?.(text); setPending(null); setChosen(null); onClose(); }}>
                    {t('chat.queueRecover')}
                  </Button>
                ) : edit ? (
                  <Button variant="primary" onClick={() => void submit()} disabled={!valid}
                    data-testid={`queue-save-${item.id}`}>{t('chat.queueSave')}</Button>
                ) : (
                  <Button variant="danger" disabled={!valid} onClick={() => void submit()} data-testid="queue-remove-confirm">
                    {t('common.delete')}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      >
        {changed && !busy && <p className={styles.error} role="alert">{t(edit ? 'chat.queueUpdated' : 'chat.queueRemoved')}</p>}
        {edit && !discard ? (
          <textarea ref={input} className={styles.input} rows={5} value={text} readOnly={busy}
            onChange={event => setPending({ ...pending, text: event.currentTarget.value })}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                void submit();
              }
            }}
            aria-label={t('chat.queueEdit')} data-testid={`queue-edit-input-${item.id}`} />
        ) : <p className={styles.body}>{text}</p>}
        <Attachments item={item} />
      </BottomSheet>
    );
  }

  return (
    <BottomSheet open={open} onClose={close} title={t('chat.queueTitle')} testId="chat-queue-sheet"
      subtitle={items.length ? t(paused ? 'chat.queueHalted' : 'chat.queueWaiting', { count: items.length }) : undefined}
      footer={writable && (items.length > 0 || paused) ? (
        <ListGroup>
          <SwitchRow title={t('chat.queuePause')} checked={paused} disabled={busy}
            onChange={next => void actions.setPaused(next)} testId="queue-pause-toggle-btn" />
        </ListGroup>
      ) : undefined}
    >
      {snapshot.queue?.error && <p className={styles.error} role="alert">{t('chat.queueError')}</p>}
      {!items.length && <p className={styles.empty}>{t('chat.queueEmpty')}</p>}
      {items.map((item, index) => {
        const active = chosen === item.id;
        return (
          <div key={item.id} ref={active ? selected : null} data-testid={`queue-item-${item.id}`}>
            <button type="button" className={styles.entry} aria-expanded={active} onClick={() => setChosen(active ? null : item.id)}
              data-testid={`queue-open-${item.id}`}>
              <span className={styles.ordinal}>{index + 1}</span>
              <span className={styles.copy}>
                {item.text && <span className={styles.body}>{item.text}</span>}
                <Attachments item={item} />
                {item.editing && <span className={styles.notice}>{t('chat.queueEditElsewhere')}</span>}
                {item.blockedByPending && <span className={styles.notice}>{t('chat.queuePending')}</span>}
              </span>
              {active ? <IconChevronUp size={16} /> : <IconChevronDown size={16} />}
            </button>
            {active && writable && !item.editing && (
              <div className={styles.actions}>
                <button type="button" className={styles.action} disabled={busy || item.blockedByPending}
                  onClick={() => void actions.sendNow(item.id, steer)}
                  data-testid={steer ? `queue-steer-${item.id}` : `queue-send-now-${item.id}`}>
                  {steer ? t('chat.steer') : t('chat.queueSendNow')}
                </button>
                <button type="button" className={styles.action} disabled={busy}
                  onClick={() => setPending({ item, text: item.text, kind: 'edit' })} data-testid={`queue-edit-${item.id}`}>
                  {t('chat.queueEdit')}
                </button>
                <button type="button" className={styles.remove} disabled={busy}
                  onClick={() => setPending({ item, text: item.text, kind: 'remove' })} data-testid={`queue-remove-${item.id}`}>
                  {t('common.delete')}
                </button>
                <span className={styles.space} />
                <IconButton label={t('chat.queueMoveUp')} disabled={busy || index === 0}
                  onClick={() => void actions.move(item.id, -1)} testId={`queue-up-${item.id}`}>
                  <IconChevronUp size={20} />
                </IconButton>
                <IconButton label={t('chat.queueMoveDown')} disabled={busy || index === items.length - 1}
                  onClick={() => void actions.move(item.id, 1)} testId={`queue-down-${item.id}`}>
                  <IconChevronDown size={20} />
                </IconButton>
              </div>
            )}
          </div>
        );
      })}
    </BottomSheet>
  );
}
