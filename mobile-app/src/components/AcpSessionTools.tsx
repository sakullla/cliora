import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatAcpMarkdown,
  suggestedExportFilename,
} from '@cliora/features/sessions/acp/acpExport';
import { type AcpFindMatch } from '@cliora/features/sessions/acp/acpSearch';
import { extractTurnOutline } from '@cliora/features/sessions/acp/turnOutlineModel';
import type { AcpMessage, AcpSessionSnapshot } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import type { AcpNativeSessionSummary } from '../types/companion';
import { copyTextToClipboard } from './clipboard';
import {
  IconBranch,
  IconChevronDown,
  IconChevronUp,
  IconCopy,
  IconDownload,
  IconLock,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
} from './Icons';
import { MobileSheet } from './MobileSheet';

// ---------------------------------------------------------------------------
// 1. In-Session Search Bar (R4)
// ---------------------------------------------------------------------------

export function AcpSearchBar({
  query,
  matches,
  activeIndex,
  onQueryChange,
  onPrev,
  onNext,
  onClose,
}: {
  query: string;
  matches: readonly AcpFindMatch[];
  activeIndex: number;
  onQueryChange: (value: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const hasQuery = query.trim().length > 0;
  const counterLabel = !hasQuery
    ? ''
    : matches.length === 0
      ? t('acp.search.noMatch')
      : t('acp.search.counter', {
          current: Math.min(matches.length, activeIndex + 1),
          total: matches.length,
        });

  return (
    <div className="session-search-bar" data-testid="acp-search-bar">
      <div className="session-search-bar__input-wrap">
        <IconSearch size={14} className="session-search-bar__icon" />
        <input
          ref={inputRef}
          type="search"
          className="session-search-bar__input"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (e.shiftKey) onPrev();
              else onNext();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            }
          }}
          placeholder={t('acp.search.placeholder')}
          data-testid="acp-search-input"
        />
        {counterLabel && (
          <span className="session-search-bar__counter" data-testid="acp-search-counter">
            {counterLabel}
          </span>
        )}
      </div>
      <div className="session-search-bar__nav">
        <button
          type="button"
          className="icon-btn icon-btn--compact"
          disabled={matches.length === 0}
          onClick={onPrev}
          aria-label={t('acp.search.prev')}
          data-testid="acp-search-prev-btn"
        >
          <IconChevronUp size={14} />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn--compact"
          disabled={matches.length === 0}
          onClick={onNext}
          aria-label={t('acp.search.next')}
          data-testid="acp-search-next-btn"
        >
          <IconChevronDown size={14} />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn--compact"
          onClick={onClose}
          aria-label={t('common.close')}
          data-testid="acp-search-close-btn"
        >
          <IconX size={14} />
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Turn Outline Sheet (R4)
// ---------------------------------------------------------------------------

export function AcpOutlineList({
  snapshot,
  onJumpToItem,
}: {
  snapshot: AcpSessionSnapshot;
  onJumpToItem: (itemId: string) => void;
}) {
  const { t } = useMobileI18n();
  const turns = useMemo(() => extractTurnOutline(snapshot), [snapshot]);

  if (turns.length === 0) {
    return <div className="muted-center">{t('acp.outline.empty')}</div>;
  }

  return (
    <div className="switcher-list" data-testid="acp-outline-list">
      {turns.map((turn) => {
        const statusTone =
          turn.status === 'failed'
            ? 'pill--danger'
            : turn.status === 'running' || turn.status === 'waiting'
              ? 'pill--warning'
              : turn.status === 'cancelled'
                ? 'pill--neutral'
                : 'pill--ok';
        return (
          <button
            key={turn.itemId}
            type="button"
            className="switcher-item"
            onClick={() => onJumpToItem(turn.itemId)}
            data-testid={`outline-turn-${turn.index}`}
          >
            <div className="switcher-item__main">
              <div className="switcher-item__top">
                <span className={`pill ${statusTone}`}>
                  {t('acp.outline.turn', { index: turn.index })}
                </span>
                {turn.changedFilesCount > 0 && (
                  <span className="meta-text">
                    {t('acp.outline.files', { count: turn.changedFilesCount })}
                  </span>
                )}
              </div>
              <div className="switcher-item__title">{turn.prompt || '—'}</div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function AcpOutlineSheet({
  open,
  snapshot,
  onClose,
  onJumpToItem,
}: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  onClose: () => void;
  onJumpToItem: (itemId: string) => void;
}) {
  const { t } = useMobileI18n();
  const turns = useMemo(() => (open ? extractTurnOutline(snapshot) : []), [open, snapshot]);

  return (
    <MobileSheet open={open} onClose={onClose} testId="acp-outline-sheet">
      <div className="sheet__header">
        <h3 className="sheet__title">{t('acp.outline.title', { count: turns.length })}</h3>
        <button type="button" className="btn btn--xs btn--ghost" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
      <div className="sheet__body">
        {open && (
          <AcpOutlineList
            snapshot={snapshot}
            onJumpToItem={(itemId) => {
              onClose();
              onJumpToItem(itemId);
            }}
          />
        )}
      </div>
    </MobileSheet>
  );
}

// ---------------------------------------------------------------------------
// 3. Client-Side Markdown Export Sheet (R4)
// ---------------------------------------------------------------------------

export function AcpExportSheet({
  open,
  snapshot,
  toolName,
  onClose,
  onToast,
}: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  toolName: string;
  onClose: () => void;
  onToast: (message: string) => void;
}) {
  const { t, locale } = useMobileI18n();
  const [includeThinking, setIncludeThinking] = useState(false);
  const [includeTools, setIncludeTools] = useState(true);

  const markdown = useMemo(() => {
    if (!open) return '';
    return formatAcpMarkdown(snapshot, {
      toolName,
      includeThinking,
      includeTools,
      locale,
    });
  }, [open, snapshot, toolName, includeThinking, includeTools, locale]);

  const filename = useMemo(
    () => suggestedExportFilename(snapshot, toolName),
    [snapshot, toolName],
  );

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(markdown);
    if (ok) {
      onToast(t('common.copied'));
      onClose();
    } else {
      onToast(t('common.copyFailed'));
    }
  };

  const handleDownload = () => {
    try {
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      onToast(t('acp.export.downloaded', { file: filename }));
      onClose();
    } catch {
      void handleCopy();
    }
  };

  return (
    <MobileSheet open={open} onClose={onClose} testId="acp-export-sheet">
      <div className="sheet__header">
        <div className="sheet__title-group">
          <h3 className="sheet__title">{t('acp.export.title')}</h3>
          <span className="meta-text mono-wrap">{filename}</span>
        </div>
        <button type="button" className="btn btn--xs btn--ghost" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
      <div className="sheet__body">
        <div className="notice-box notice-box--info">{t('acp.export.securityNote')}</div>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={includeThinking}
            onChange={(e) => setIncludeThinking(e.target.checked)}
            data-testid="acp-export-include-thinking"
          />
          <span>{t('acp.export.includeThinking')}</span>
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={includeTools}
            onChange={(e) => setIncludeTools(e.target.checked)}
            data-testid="acp-export-include-tools"
          />
          <span>{t('acp.export.includeTools')}</span>
        </label>
        <pre className="code-box export-preview" data-testid="acp-export-preview">
          {markdown.slice(0, 1200)}
          {markdown.length > 1200 ? '\n…' : ''}
        </pre>
        <div className="action-row">
          <button
            type="button"
            className="btn btn--sm btn--secondary"
            onClick={() => void handleCopy()}
            data-testid="acp-export-copy-btn"
          >
            <IconCopy size={14} />
            <span>{t('acp.export.copyMd')}</span>
          </button>
          <button
            type="button"
            className="btn btn--sm btn--primary"
            onClick={handleDownload}
            data-testid="acp-export-download-btn"
          >
            <IconDownload size={14} />
            <span>{t('acp.export.downloadMd')}</span>
          </button>
        </div>
      </div>
    </MobileSheet>
  );
}

// ---------------------------------------------------------------------------
// 4. Fork & Edit-Resend Sheet (R4)
// ---------------------------------------------------------------------------

export function AcpForkEditSheet({
  message,
  busy,
  error,
  onClearError,
  onClose,
  onSubmit,
}: {
  message: AcpMessage | null;
  busy: boolean;
  error?: string | null;
  onClearError?: () => void;
  onClose: () => void;
  onSubmit: (messageId: string, editedText: string) => void;
}) {
  const { t } = useMobileI18n();
  const [text, setText] = useState('');

  useEffect(() => {
    setText(message?.text ?? '');
  }, [message]);

  return (
    <MobileSheet open={Boolean(message)} onClose={onClose} testId="acp-fork-sheet">
      {message && (
        <>
          <div className="sheet__header">
            <h3 className="sheet__title">{t('acp.fork.title')}</h3>
            <button type="button" className="btn btn--xs btn--ghost" onClick={onClose}>
              {t('common.close')}
            </button>
          </div>
          <div className="sheet__body">
            <div className="meta-text">{t('acp.fork.desc')}</div>
            {error && (
              <div
                className="notice-box notice-box--danger"
                role="alert"
                data-testid="acp-fork-error"
              >
                {error}
              </div>
            )}
            <textarea
              className="field__textarea"
              rows={4}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (error) onClearError?.();
              }}
              data-testid="acp-fork-input"
            />
            <div className="action-row">
              <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                disabled={busy || !text.trim()}
                onClick={() => onSubmit(message.id, text.trim())}
                data-testid="acp-fork-submit-btn"
              >
                <IconBranch size={14} />
                <span>{t('acp.fork.submit')}</span>
              </button>
            </div>
          </div>
        </>
      )}
    </MobileSheet>
  );
}

// ---------------------------------------------------------------------------
// 5. Rename Session Sheet (R6)
// ---------------------------------------------------------------------------

export function AcpRenameSessionSheet({
  open,
  initialTitle,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  initialTitle: string;
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (nextTitle: string) => void;
}) {
  const { t } = useMobileI18n();
  const [titleDraft, setTitleDraft] = useState(initialTitle);

  useEffect(() => {
    if (open) setTitleDraft(initialTitle);
  }, [open, initialTitle]);

  return (
    <MobileSheet open={open} onClose={onClose} testId="acp-rename-sheet">
      <div className="sheet__header">
        <h3 className="sheet__title">{t('acp.menu.renameTitle')}</h3>
        <button type="button" className="btn btn--xs btn--ghost" onClick={onClose}>
          {t('common.close')}
        </button>
      </div>
      <div className="sheet__body">
        {error && (
          <div className="notice-box notice-box--danger" role="alert" data-testid="acp-rename-error">
            {error}
          </div>
        )}
        <input
          type="text"
          className="field__input"
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          placeholder={t('acp.menu.renamePlaceholder')}
          data-testid="acp-rename-input"
        />
        <div className="action-row">
          <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={busy}
            onClick={() => onSubmit(titleDraft.trim())}
            data-testid="acp-rename-save-btn"
          >
            {t('common.save')}
          </button>
        </div>
      </div>
    </MobileSheet>
  );
}

// ---------------------------------------------------------------------------
// 6. Agent Native Session History List & Delete Sheet (R6)
// ---------------------------------------------------------------------------

export function AcpNativeHistorySheet({
  open,
  sessionId,
  canDelete,
  onClose,
  onToast,
}: {
  open: boolean;
  sessionId: string;
  canDelete: boolean;
  onClose: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [entries, setEntries] = useState<AcpNativeSessionSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [activeNativeId, setActiveNativeId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadPage = useCallback(
    async (cursor: string | null, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const page = await remoteRpc.acpHistoryList(sessionId, cursor);
        setUnsupported(false);
        setActiveNativeId(page.activeNativeId ?? null);
        setNextCursor(page.nextCursor ?? null);
        setEntries((prev) => {
          if (!append) return page.sessions ?? [];
          const seen = new Set(prev.map((item) => item.sessionId));
          const merged = [...prev];
          for (const item of page.sessions ?? []) {
            if (!seen.has(item.sessionId)) {
              seen.add(item.sessionId);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch (err) {
        if (isUnsupportedHostMethodError(err)) {
          setUnsupported(true);
        } else {
          setError(normalizeCommandError(err).message);
        }
      } finally {
        setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    if (open) {
      setConfirmDeleteId(null);
      void loadPage(null, false);
    }
  }, [open, loadPage]);

  const handleDelete = async (nativeId: string) => {
    if (!canDelete || deletingId || nativeId === activeNativeId) return;
    setDeletingId(nativeId);
    setError(null);
    try {
      await remoteRpc.acpHistoryDelete(sessionId, nativeId);
      setEntries((prev) => prev.filter((item) => item.sessionId !== nativeId));
      setConfirmDeleteId(null);
      onToast(t('acp.history.deletedToast'));
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <MobileSheet open={open} onClose={onClose} testId="acp-native-history-sheet">
      <div className="sheet__header">
        <h3 className="sheet__title">{t('acp.history.title')}</h3>
        <div className="action-row">
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            disabled={loading}
            onClick={() => void loadPage(null, false)}
            aria-label={t('common.refresh')}
          >
            <IconRefresh size={12} />
          </button>
          <button type="button" className="btn btn--xs btn--ghost" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>

      <div className="sheet__body">
        {!canDelete && (
          <div className="notice-box notice-box--info" data-testid="acp-history-readonly-hint">
            <IconLock size={12} /> {t('acp.history.readonlyHint')}
          </div>
        )}

        {unsupported ? (
          <div className="notice-box notice-box--info" data-testid="acp-history-unsupported">
            {t('acp.unsupportedHostMethod')}
          </div>
        ) : error ? (
          <div className="notice-box notice-box--danger" role="alert" data-testid="acp-history-error">
            {error}
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="muted-center">{t('common.loading')}</div>
        ) : entries.length === 0 ? (
          <div className="card card--muted" data-testid="acp-history-empty">
            {t('acp.history.empty')}
          </div>
        ) : (
          <div className="card-list" data-testid="acp-history-list">
            {entries.map((entry) => {
              const isActive = Boolean(activeNativeId && entry.sessionId === activeNativeId);
              const isConfirming = confirmDeleteId === entry.sessionId;
              return (
                <div
                  key={entry.sessionId}
                  className="card native-history-row"
                  data-testid={`acp-history-item-${entry.sessionId}`}
                >
                  <div className="native-history-row__main">
                    <div className="native-history-row__title">
                      <span>{entry.title || entry.sessionId}</span>
                      {isActive && (
                        <span className="pill pill--accent" data-testid="acp-history-active-badge">
                          {t('acp.history.activeBadge')}
                        </span>
                      )}
                    </div>
                    <div className="meta-text mono-wrap">
                      {entry.sessionId}
                      {entry.updatedAt ? ` · ${entry.updatedAt}` : ''}
                    </div>
                  </div>

                  {canDelete && !isActive && (
                    <div className="native-history-row__actions">
                      {isConfirming ? (
                        <div className="action-row">
                          <button
                            type="button"
                            className="btn btn--xs btn--ghost"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            className="btn btn--xs btn--danger"
                            disabled={deletingId === entry.sessionId}
                            onClick={() => void handleDelete(entry.sessionId)}
                            data-testid={`acp-history-confirm-delete-${entry.sessionId}`}
                          >
                            {t('common.confirm')}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--xs btn--danger-outline"
                          disabled={deletingId !== null}
                          onClick={() => setConfirmDeleteId(entry.sessionId)}
                          data-testid={`acp-history-delete-${entry.sessionId}`}
                        >
                          <IconTrash size={12} />
                          <span>{t('acp.history.deleteBtn')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {nextCursor && (
              <button
                type="button"
                className="btn btn--sm btn--secondary"
                disabled={loading}
                onClick={() => void loadPage(nextCursor, true)}
                data-testid="acp-history-load-more"
              >
                {t('acp.history.loadMore')}
              </button>
            )}
          </div>
        )}
      </div>
    </MobileSheet>
  );
}
