import { useEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import type { RemotePromptDocument, RemotePromptSummary } from '../types/companion';
import { IconLock, IconSearch, IconStar, IconX } from './Icons';
import { MobileSheet } from './MobileSheet';

export type PromptPickerSheetProps = {
  open: boolean;
  hostId?: string | null;
  isConnected: boolean;
  elevated?: boolean;
  onClose: () => void;
  onInsert: (body: string, doc: RemotePromptDocument) => void;
};

/**
 * Shared read-only Prompt Library picker sheet (R5, R9).
 * Reused by SessionLauncher and AcpSessionView. Strictly read-only:
 * fetches template text and unresolved `{{cliora-secret:...}}` placeholders only,
 * never decrypts secrets or mutates desktop prompt definitions.
 */
export function PromptPickerSheet({
  open,
  hostId,
  isConnected,
  elevated = false,
  onClose,
  onInsert,
}: PromptPickerSheetProps) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<RemotePromptSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [insertingId, setInsertingId] = useState<string | null>(null);
  const [unsupportedHost, setUnsupportedHost] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setError(null);
      setInsertingId(null);
      return;
    }
    if (!isConnected) {
      setLoading(false);
      setUnsupportedHost(false);
      setError(null);
      return;
    }

    const seq = ++reqSeqRef.current;
    let cancelled = false;
    const delayMs = query.trim() ? 160 : 0;

    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      setUnsupportedHost(false);
      remoteRpc
        .promptsList({
          query: query.trim() || null,
          limit: 50,
          hostId,
        })
        .then((res) => {
          if (cancelled || reqSeqRef.current !== seq) return;
          setItems(res.items ?? []);
        })
        .catch((err) => {
          if (cancelled || reqSeqRef.current !== seq) return;
          if (isUnsupportedHostMethodError(err)) {
            setUnsupportedHost(true);
            setItems([]);
          } else {
            setError(normalizeCommandError(err).message);
          }
        })
        .finally(() => {
          if (!cancelled && reqSeqRef.current === seq) {
            setLoading(false);
          }
        });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, isConnected, query, hostId]);

  const handleSelectPrompt = async (summary: RemotePromptSummary) => {
    if (!isConnected || insertingId) return;
    setInsertingId(summary.id);
    setError(null);
    try {
      const doc = await remoteRpc.promptsGet(summary.id, hostId);
      onInsert(doc.body, doc);
      onClose();
    } catch (err) {
      if (isUnsupportedHostMethodError(err)) {
        setUnsupportedHost(true);
      } else {
        setError(normalizeCommandError(err).message);
      }
    } finally {
      setInsertingId(null);
    }
  };

  const hasAnySecretRefs = items.some((item) => item.has_secret_refs);

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      dismissible={!insertingId}
      tall
      elevated={elevated}
      testId="prompt-picker-sheet"
    >
      <div className="sheet__header">
        <div className="sheet__title-group">
          <h3 className="sheet__title">{t('prompt.pickerTitle')}</h3>
          <span className="meta-text">{t('prompt.pickerSubtitle')}</span>
        </div>
        <button
          type="button"
          className="btn btn--xs btn--ghost"
          onClick={onClose}
          disabled={Boolean(insertingId)}
          data-testid="prompt-picker-close-btn"
        >
          {t('common.close')}
        </button>
      </div>

      <div className="sheet__body">
        {!isConnected ? (
          <div className="launcher-dir-degraded" data-testid="prompt-picker-offline">
            <div className="meta-text">{t('prompt.offlineHint')}</div>
          </div>
        ) : unsupportedHost ? (
          <div className="launcher-dir-degraded" data-testid="prompt-picker-unsupported">
            <div className="meta-text">{t('prompt.unsupportedHost')}</div>
          </div>
        ) : (
          <>
            <div className="launcher-search-row">
              <div className="session-search-bar__input-wrap">
                <IconSearch size={14} className="session-search-bar__icon" />
                <input
                  type="search"
                  className="session-search-bar__input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('prompt.searchPlaceholder')}
                  data-testid="prompt-picker-search"
                />
                {query && (
                  <button
                    type="button"
                    className="composer-menu__close"
                    onClick={() => setQuery('')}
                    aria-label={t('common.close')}
                  >
                    <IconX size={13} />
                  </button>
                )}
              </div>
            </div>

            {error && (
              <div className="notice-box notice-box--danger" role="alert" data-testid="prompt-picker-error">
                {error}
              </div>
            )}

            {hasAnySecretRefs && (
              <div className="prompt-secret-hint" data-testid="prompt-picker-secret-hint">
                <IconLock size={12} />
                <span>{t('prompt.secretRefsHint')}</span>
              </div>
            )}

            {loading ? (
              <div className="muted-center" data-testid="prompt-picker-loading">
                {t('prompt.loading')}
              </div>
            ) : items.length === 0 ? (
              <div className="card card--muted" data-testid="prompt-picker-empty">
                {t('prompt.empty')}
              </div>
            ) : (
              <div className="prompt-picker-list" data-testid="prompt-picker-list">
                {items.map((item) => {
                  const busy = insertingId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="prompt-picker-item"
                      disabled={Boolean(insertingId)}
                      onClick={() => void handleSelectPrompt(item)}
                      data-testid={`prompt-picker-item-${item.id}`}
                    >
                      <div className="prompt-picker-item__head">
                        <div className="prompt-picker-item__title-wrap">
                          {item.favorite && (
                            <IconStar size={12} className="prompt-picker-item__star" />
                          )}
                          <span className="prompt-picker-item__title">{item.title}</span>
                        </div>
                        <span className="prompt-picker-item__cta">
                          {busy ? t('prompt.inserting') : t('prompt.insertBtn')}
                        </span>
                      </div>

                      {item.preview && (
                        <div className="prompt-picker-item__preview">{item.preview}</div>
                      )}

                      {(item.has_secret_refs || (item.tags && item.tags.length > 0)) && (
                        <div className="prompt-picker-item__meta">
                          {item.has_secret_refs && (
                            <span
                              className="pill pill--warning"
                              data-testid={`prompt-secret-badge-${item.id}`}
                            >
                              <IconLock size={10} />
                              {t('prompt.secretRefsBadge')}
                            </span>
                          )}
                          {(item.tags ?? []).slice(0, 3).map((tag) => (
                            <span key={tag} className="pill pill--neutral">
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </MobileSheet>
  );
}
