import { useEffect, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, remoteRpc } from '../../lib/mobileClient';
import type { RemotePromptSummary } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { ListRow } from '../ui';
import styles from '../NewChatSheet.module.css';

type PromptPickerProps = {
  open: boolean;
  hostId: string | null;
  onInsert: (body: string) => void;
  onClose: () => void;
};

/** Saved prompts of the desktop. Placeholders of secrets are inserted as they are, never resolved. */
export function PromptPicker({ open, hostId, onInsert, onClose }: PromptPickerProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<RemotePromptSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inserting, setInserting] = useState(false);

  useEffect(() => {
    if (!open || !hostId) return;
    let alive = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      void remoteRpc
        .promptsList({ query: query.trim() || null, limit: 30, hostId })
        .then((res) => {
          if (alive) setItems(res.items ?? []);
        })
        .catch((err) => {
          if (!alive) return;
          setItems([]);
          setError(
            isUnsupportedHostMethodError(err)
              ? t('prompt.unsupportedHost')
              : errorText(err),
          );
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, query, hostId, t]);

  const insert = async (id: string) => {
    if (!hostId || inserting) return;
    setInserting(true);
    setError(null);
    try {
      onInsert((await remoteRpc.promptsGet(id, hostId)).body);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setInserting(false);
    }
  };

  return (
    <BottomSheet open={open} onClose={onClose} title={t('prompt.insertButtonLabel')} tall testId="new-chat-prompt-picker">
      <input
        type="search"
        className={styles.field}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t('newChat.searchPrompts')}
        aria-label={t('newChat.searchPrompts')}
        data-testid="new-chat-prompt-search"
      />
      {error ? (
        <p className={styles.empty} role="alert">{error}</p>
      ) : items.length === 0 ? (
        <p className={styles.empty} role="status">{t(loading ? 'prompt.loading' : 'chat.promptsEmpty')}</p>
      ) : (
        <div className={styles.sheetRows}>
          {items.map((item) => (
            <ListRow
              key={item.id}
              title={item.title}
              note={item.has_secret_refs ? t('newChat.promptSecret') : item.preview}
              wrapNote={item.has_secret_refs}
              disabled={inserting}
              onClick={() => void insert(item.id)}
              testId={`new-chat-prompt-tpl-${item.id}`}
            />
          ))}
        </div>
      )}
    </BottomSheet>
  );
}
