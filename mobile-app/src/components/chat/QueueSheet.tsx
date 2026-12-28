import { useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import type { AcpSessionSnapshot } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { IconChevronDown, IconChevronUp } from '../Icons';
import { Button, IconButton, ListGroup, SwitchRow } from '../ui';
import styles from './QueueSheet.module.css';

export type QueueActions = {
  setPaused: (paused: boolean) => Promise<void>;
  update: (id: string, text: string) => Promise<boolean>;
  move: (id: string, delta: 1 | -1) => Promise<void>;
  sendNow: (id: string, steer: boolean) => Promise<void>;
  remove: (id: string) => Promise<void>;
};

/** Messages that wait for the running turn. Tapping one shows what can be done with it. */
export function QueueSheet({
  open,
  snapshot,
  writable,
  steer,
  busy,
  actions,
  onClose,
}: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  writable: boolean;
  /** The CLI takes a message into the running turn. */
  steer: boolean;
  busy: boolean;
  actions: QueueActions;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  const [chosen, setChosen] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const items = snapshot.queue?.items ?? [];
  const close = () => {
    setChosen(null);
    setEditing(null);
    onClose();
  };
  return (
    <BottomSheet open={open} onClose={close} title={t('chat.queueTitle')} testId="chat-queue-sheet">
      {snapshot.queue?.error && <p className={styles.error} role="alert">{snapshot.queue.error}</p>}
      {items.length === 0 && <p className={styles.empty}>{t('chat.queueEmpty')}</p>}
      {items.map((item, index) => {
        if (editing?.id === item.id) {
          return (
            <form
              key={item.id}
              className={styles.edit}
              onSubmit={(event) => {
                event.preventDefault();
                void actions.update(item.id, editing.text.trim()).then((saved) => {
                  if (saved) setEditing(null);
                });
              }}
            >
              <textarea
                className={styles.input}
                rows={3}
                value={editing.text}
                onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                aria-label={t('chat.queueEdit')}
                autoFocus
                data-testid={`queue-edit-input-${item.id}`}
              />
              <div className={styles.actions}>
                <button type="button" className={styles.action} onClick={() => setEditing(null)}>{t('common.cancel')}</button>
                <Button type="submit" variant="primary" disabled={busy || !editing.text.trim()} data-testid={`queue-save-${item.id}`}>
                  {t('chat.queueSave')}
                </Button>
              </div>
            </form>
          );
        }
        const active = writable && chosen === item.id;
        return (
          <div key={item.id} data-testid={`queue-item-${item.id}`}>
            <button
              type="button"
              className={active ? styles.textOpen : styles.text}
              disabled={!writable}
              aria-expanded={active}
              onClick={() => setChosen(active ? null : item.id)}
              data-testid={`queue-open-${item.id}`}
            >
              {item.text}
            </button>
            {active && (
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.action}
                  disabled={busy}
                  onClick={() => void actions.sendNow(item.id, steer)}
                  data-testid={steer ? `queue-steer-${item.id}` : `queue-send-now-${item.id}`}
                >
                  {steer ? t('chat.steer') : t('chat.queueSendNow')}
                </button>
                <button
                  type="button"
                  className={styles.action}
                  disabled={busy}
                  onClick={() => setEditing({ id: item.id, text: item.text })}
                  data-testid={`queue-edit-${item.id}`}
                >
                  {t('chat.queueEdit')}
                </button>
                <button
                  type="button"
                  className={styles.remove}
                  disabled={busy}
                  onClick={() => void actions.remove(item.id)}
                  data-testid={`queue-remove-${item.id}`}
                >
                  {t('common.delete')}
                </button>
                <span className={styles.space} />
                <IconButton label={t('chat.queueMoveUp')} disabled={busy || index === 0} onClick={() => void actions.move(item.id, -1)} testId={`queue-up-${item.id}`}>
                  <IconChevronUp size={20} />
                </IconButton>
                <IconButton label={t('chat.queueMoveDown')} disabled={busy || index === items.length - 1} onClick={() => void actions.move(item.id, 1)} testId={`queue-down-${item.id}`}>
                  <IconChevronDown size={20} />
                </IconButton>
              </div>
            )}
          </div>
        );
      })}
      {writable && items.length > 0 && (
        <div className={styles.pause}>
          <ListGroup>
            <SwitchRow
              title={t('chat.queuePause')}
              checked={Boolean(snapshot.queue?.paused)}
              disabled={busy}
              onChange={(paused) => void actions.setPaused(paused)}
              testId="queue-pause-toggle-btn"
            />
          </ListGroup>
        </div>
      )}
    </BottomSheet>
  );
}
