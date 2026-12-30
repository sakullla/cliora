import { useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { cleanQuickReply, MAX_QUICK_REPLIES, MAX_QUICK_REPLY_CHARS, moveQuickReply, quickReplies } from '../../models/quickReplies';
import { BottomSheet } from '../BottomSheet';
import { useQuickReplies } from '../chat/useQuickReplies';
import { IconArrowDown, IconArrowUp } from '../Icons';
import { Button, IconButton, ListGroup, ListRow, Page, PageHeader, SwitchRow } from '../ui';
import styles from './settings.module.css';

/** The short replies above the message box: one list for all computers, kept on this phone. */
export function QuickRepliesPage({ onBack }: { onBack: () => void }) {
  const { t } = useMobileI18n();
  const { enabled, items } = useQuickReplies();
  /** The reply that is edited; one past the end is a new one. */
  const [edited, setEdited] = useState<{ index: number; text: string } | null>(null);
  const full = items.length >= MAX_QUICK_REPLIES;
  const isNew = edited !== null && edited.index >= items.length;
  const text = cleanQuickReply(edited?.text ?? '');

  const save = () => {
    if (!edited || !text) return;
    quickReplies.set({ items: isNew ? [...items, text] : items.map((item, i) => (i === edited.index ? text : item)) });
    setEdited(null);
  };

  return (
    <Page header={<PageHeader title={t('settings.quickReplies')} onBack={onBack} backTestId="settings-back-btn" />}>
      <ListGroup>
        <SwitchRow
          title={t('settings.quickRepliesShow')}
          note={t('settings.quickRepliesShowNote')}
          checked={enabled}
          onChange={(next) => quickReplies.set({ enabled: next })}
          testId="quick-replies-toggle"
        />
      </ListGroup>
      <ListGroup
        title={t('settings.quickRepliesList')}
        count={`${items.length} / ${MAX_QUICK_REPLIES}`}
        note={t('settings.quickRepliesWarning')}
        testId="quick-replies-list"
      >
        {items.length === 0 && <p className={styles.explain}>{t('settings.quickRepliesEmpty')}</p>}
        {items.map((item, index) => (
          <div key={`${index}:${item}`} className={styles.replyRow}>
            <ListRow title={item} onClick={() => setEdited({ index, text: item })} testId={`quick-reply-edit-${index}`} />
            <IconButton
              label={t('settings.quickReplyUp', { text: item })}
              disabled={index === 0}
              onClick={() => quickReplies.set({ items: moveQuickReply(items, index, -1) })}
              testId={`quick-reply-up-${index}`}
            >
              <IconArrowUp size={18} />
            </IconButton>
            <IconButton
              label={t('settings.quickReplyDown', { text: item })}
              disabled={index === items.length - 1}
              onClick={() => quickReplies.set({ items: moveQuickReply(items, index, 1) })}
              testId={`quick-reply-down-${index}`}
            >
              <IconArrowDown size={18} />
            </IconButton>
          </div>
        ))}
      </ListGroup>
      {full && <p className={styles.explain}>{t('settings.quickRepliesFull')}</p>}
      <Button block className={styles.addReply} disabled={full} onClick={() => setEdited({ index: items.length, text: '' })} data-testid="quick-reply-add">
        {t('settings.quickReplyAdd')}
      </Button>

      <BottomSheet
        open={edited !== null}
        onClose={() => setEdited(null)}
        title={t(isNew ? 'settings.quickReplyAdd' : 'settings.quickReplyEdit')}
        testId="quick-reply-sheet"
      >
        {edited && (
          <form className={styles.stack} onSubmit={(event) => { event.preventDefault(); save(); }}>
            <label className={styles.fieldLabel}>
              {t('settings.quickReplyText')}
              <textarea
                className={`${styles.field} ${styles.replyField}`}
                value={edited.text}
                maxLength={MAX_QUICK_REPLY_CHARS}
                autoFocus
                onChange={(event) => setEdited({ ...edited, text: event.target.value })}
                data-testid="quick-reply-input"
              />
            </label>
            <p className={styles.text}>{t('settings.quickRepliesWarning')}</p>
            <div className={styles.actions}>
              {!isNew && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    quickReplies.set({ items: items.filter((_, i) => i !== edited.index) });
                    setEdited(null);
                  }}
                  data-testid="quick-reply-delete"
                >
                  {t('settings.quickReplyDelete')}
                </Button>
              )}
              <Button type="submit" variant="primary" disabled={!text} data-testid="quick-reply-save">
                {t('common.save')}
              </Button>
            </div>
          </form>
        )}
      </BottomSheet>
    </Page>
  );
}
