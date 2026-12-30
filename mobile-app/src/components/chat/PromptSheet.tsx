import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, remoteRpc } from '../../lib/mobileClient';
import type { RemotePromptSummary } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { Button, ListGroup, ListRow, SearchField } from '../ui';
import styles from './PromptSheet.module.css';

type Props = {
  open: boolean;
  hostId: string | null;
  connected: boolean;
  onInsert: (body: string) => void;
  onClose: () => void;
  onToast?: (message: string) => void;
  launch?: boolean;
  /** For a terminal, which would get the placeholder of a secret as typed text: such prompts cannot be chosen. */
  refuseSecrets?: boolean;
};

type Page = { key: string; items: RemotePromptSummary[]; total: number; error?: string };
const FIRST = 30;
const MAX = 100;

/** Only the chosen template is read. Secret references remain placeholders, including in the draft. */
export function PromptSheet({ open, hostId, connected, onInsert, onClose, onToast, launch, refuseSecrets }: Props) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(FIRST);
  const [attempt, setAttempt] = useState(0);
  const [composing, setComposing] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [problem, setProblem] = useState<{ reason: string; stale: boolean } | null>(null);
  const [inserting, setInserting] = useState<string | null>(null);
  const request = useRef(0);
  const mounted = useRef(false);
  const top = useRef<HTMLDivElement>(null);
  const term = query.trim();
  const key = JSON.stringify([hostId, term, connected, limit, attempt]);
  const current = connected && !composing && page?.key === key ? page : null;
  const items = current?.items ?? [];
  const error = !connected ? t('prompt.offlineHint') : current?.error || problem?.reason;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (top.current?.parentElement) top.current.parentElement.scrollTop = 0;
  }, [term]);
  useEffect(() => {
    if (!open || !hostId || !connected || composing) {
      setPage(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      remoteRpc.promptsList({ query: term || null, limit, hostId }).then(
        result => {
          if (active) setPage({ key, items: result.items ?? [], total: result.total });
        },
        failure => {
          if (active) setPage({ key, items: [], total: 0,
            error: isUnsupportedHostMethodError(failure) ? t('prompt.unsupportedHost') : errorText(failure) });
        },
      );
    }, term ? 120 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, term, connected, hostId, key, limit, composing, errorText, t]);

  function close() {
    // Explicit dismissal cancels the insert. Opening a different conversation keeps the original callback.
    request.current += 1;
    setInserting(null);
    setComposing(false);
    setProblem(null);
    onClose();
  }

  async function insert(item: RemotePromptSummary) {
    if (!hostId || inserting || !current || problem?.stale || (refuseSecrets && item.has_secret_refs)) return;
    const ticket = ++request.current;
    setInserting(item.id);
    setProblem(null);
    const failed = (reason: string, stale: boolean) => {
      if (!mounted.current) onToast?.(reason);
      else setProblem({ reason, stale });
    };
    try {
      const prompt = await remoteRpc.promptsGet(item.id, hostId);
      if (ticket !== request.current) return;
      if (prompt.id !== item.id || prompt.updated_at !== item.updated_at || prompt.has_secret_refs !== item.has_secret_refs) {
        failed(t('chat.templateChanged'), true);
        return;
      }
      if (refuseSecrets && prompt.body.includes('{{cliora-secret:')) {
        failed(t('terminal.promptSecret'), false);
        return;
      }
      if (!prompt.body.trim()) {
        failed(t('chat.templateEmpty'), false);
        return;
      }
      onInsert(prompt.body);
      close();
    } catch (failure) {
      if (ticket === request.current) failed(errorText(failure), false);
    } finally {
      if (ticket === request.current) setInserting(null);
    }
  }

  return (
    <BottomSheet open={open} onClose={close} title={t(launch ? 'prompt.insertButtonLabel' : 'chat.promptsTitle')}
      tall testId={launch ? 'new-chat-prompt-picker' : 'prompt-picker-sheet'}>
      <div ref={top} className={styles.top}>
        <SearchField
          value={query}
          onChange={value => { setQuery(value); setProblem(null); setLimit(FIRST); }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onBlur={() => setComposing(false)}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); close(); }
            if (event.key === 'Enter' && items.length === 1) { event.preventDefault(); void insert(items[0]); }
          }}
          label={t('chat.promptsSearch')}
          testId={launch ? 'new-chat-prompt-search' : 'prompt-search-input'}
          disabled={!!inserting}
        />
        {error && (
          <div className={styles.error} role="alert">
            <span>{error}</span>
            {connected && <Button onClick={() => { setAttempt(n => n + 1); setProblem(null); }}>
              {t('common.retry')}
            </Button>}
          </div>
        )}
      </div>
      {!current && !error && <p className={styles.note} role="status">{t('prompt.loading')}</p>}
      {current && !error && !items.length && <p className={styles.note} role="status">
        {t(term ? 'chat.searchNoMatches' : 'chat.promptsEmpty')}
      </p>}
      {items.length > 0 && (
        <ListGroup rowsClassName={refuseSecrets ? styles.refusing : undefined} note={!refuseSecrets && items.some(item => item.has_secret_refs) ? t('chat.promptsSecretNotice') : undefined}>
          {items.map(item => (
            <ListRow
              key={item.id}
              title={<MatchedText text={item.title} query={term} />}
              note={item.has_secret_refs ? t(refuseSecrets ? 'terminal.promptSecret' : 'prompt.secretRefsBadge') : <MatchedText text={item.preview} query={term} />}
              end={inserting === item.id ? t('common.loading') : undefined}
              wrapNote={refuseSecrets && item.has_secret_refs}
              disabled={!!inserting || problem?.stale || (refuseSecrets && item.has_secret_refs)}
              onClick={() => void insert(item)}
              testId={launch ? `new-chat-prompt-tpl-${item.id}` : `prompt-insert-${item.id}`}
            />
          ))}
        </ListGroup>
      )}
      {!!current && current.total > items.length && (limit < MAX ? (
        <Button block disabled={!!inserting} onClick={() => setLimit(MAX)} data-testid="prompt-more">
          {t('chat.moreTemplates', { count: current.total })}
        </Button>
      ) : <p className={styles.note}>{t('chat.refineTemplates')}</p>)}
    </BottomSheet>
  );
}
