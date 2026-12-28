import { useEffect, useState } from 'react';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, remoteRpc } from '../../lib/mobileClient';
import type { RemotePromptSummary } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { ListRow } from '../ui';
import styles from './PromptSheet.module.css';

/** The saved prompts of the desktop, read-only. A `{{cliora-secret:…}}` reference is inserted as it is. */
export function PromptSheet({
  open,
  hostId,
  connected,
  onInsert,
  onClose,
  onToast,
}: {
  open: boolean;
  hostId: string | null;
  connected: boolean;
  onInsert: (body: string) => void;
  onClose: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<RemotePromptSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inserting, setInserting] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    if (!connected) {
      setItems([]);
      setError(t('prompt.offlineHint'));
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      remoteRpc.promptsList({ query: query.trim() || null, limit: 30, hostId }).then(
        (result) => {
          if (cancelled) return;
          setItems(result.items ?? []);
          setError(null);
        },
        (failure) => {
          if (cancelled) return;
          setItems([]);
          setError(isUnsupportedHostMethodError(failure) ? t('prompt.unsupportedHost') : errorText(failure));
        },
      );
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, connected, hostId, t]);

  const insert = async (id: string) => {
    if (inserting) return;
    setInserting(true);
    try {
      const prompt = await remoteRpc.promptsGet(id, hostId);
      if (prompt.body) onInsert(prompt.body);
      onClose();
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setInserting(false);
    }
  };

  return (
    <BottomSheet open={open} onClose={onClose} title={t('chat.promptsTitle')} tall testId="prompt-picker-sheet">
      <input
        type="search"
        className={styles.search}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('chat.promptsSearch')}
        aria-label={t('chat.promptsSearch')}
        data-testid="prompt-search-input"
      />
      {error ? <p className={styles.error} role="alert">{error}</p>
        : items === null ? <p className={styles.note}>{t('prompt.loading')}</p>
          : items.length === 0 ? <p className={styles.note}>{t('chat.promptsEmpty')}</p>
            : items.map((item) => (
              <ListRow
                key={item.id}
                title={item.title}
                note={item.preview}
                end={item.has_secret_refs ? t('prompt.secretRefsBadge') : undefined}
                disabled={inserting}
                onClick={() => void insert(item.id)}
                testId={`prompt-insert-${item.id}`}
              />
            ))}
      {items?.some((item) => item.has_secret_refs) && <p className={styles.note}>{t('chat.promptsSecretNotice')}</p>}
    </BottomSheet>
  );
}
