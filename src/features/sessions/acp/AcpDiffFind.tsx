import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { SearchField } from '../../../components/SearchField';
import { useImeGuard } from '../../../lib/useImeGuard';
import styles from './acp.module.css';
import inspectorStyles from './AcpInspector.module.css';

/** Each patch owns its numbered rows, including context the reader has revealed. */
export type DiffPieceFind = {
  piece: number;
  query: string;
  matchCase: boolean;
  current: number;
  nonce: number;
  report: (index: number, count: number | null) => void;
};

export function useDiffFind(drawer: RefObject<HTMLElement | null>, file: string, pieceCount: number, onFind?: () => void) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement | null>(null);
  const previous = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [counts, setCounts] = useState(new Map<number, number>());
  const ime = useImeGuard();
  const query = open ? text.trim() : '';

  useLayoutEffect(() => {
    setCursor(0);
    if (!file) {
      setOpen(false);
      setText('');
    }
  }, [file, query, matchCase]);

  // A file may have several tool-reported patches, or one net diff. Only the
  // mounted comparisons contribute. Moving the cursor never recomputes a diff.
  const report = useCallback((piece: number, count: number | null) => {
    setCounts(previous => {
      if ((previous.get(piece) ?? null) === count) return previous;
      const next = new Map(previous);
      if (count == null) next.delete(piece);
      else next.set(piece, count);
      return next;
    });
  }, []);
  let total = 0;
  const offsets: number[] = [];
  for (let index = 0; index < pieceCount; index += 1) {
    offsets.push(total);
    total += counts.get(index) ?? 0;
  }
  const current = Math.max(0, Math.min(cursor, total - 1));

  function forPiece(piece: number): DiffPieceFind | undefined {
    if (!query) return undefined;
    const local = current - offsets[piece];
    return {
      piece, query, matchCase, report, nonce,
      current: local >= 0 && local < (counts.get(piece) ?? 0) ? local : -1,
    };
  }

  function step(delta: number) {
    if (!total) return;
    setCursor((current + delta + total) % total);
    setNonce(value => value + 1);
  }

  function show() {
    onFind?.();
    const focused = document.activeElement;
    if (!open) previous.current = focused instanceof HTMLElement && drawer.current?.contains(focused) ? focused : null;
    // Offer the code selection, never the surrounding line numbers, a different
    // pane's selection or the contents of a comment editor.
    const selected = window.getSelection();
    const row = selected?.anchorNode?.parentElement?.closest('[data-op]');
    if (row && drawer.current?.contains(row) && selected && row.contains(selected.focusNode)) {
      const value = selected.toString().trim();
      if (value && !/[\r\n]/.test(value)) setText(value);
    }
    setOpen(true);
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    });
  }

  function close() {
    setOpen(false);
    ime.reset();
    const target = previous.current;
    const fallback = drawer.current?.querySelector<HTMLElement>('[data-acp-diff-drawer-more]') ?? drawer.current;
    (target?.isConnected && target.getClientRects().length ? target : fallback)?.focus({ preventScroll: true });
  }

  function handleKey(event: KeyboardEvent<HTMLElement>, available: boolean) {
    if (event.altKey) return false;
    if (event.ctrlKey || event.metaKey) {
      if (event.shiftKey || event.key.toLowerCase() !== 'f' || (!available && !open)) return false;
      show();
    } else if (event.key === 'F3' && open) {
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape' && open && !(event.target as HTMLElement).closest('textarea, input, select, [role="menu"]')) {
      close();
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  const status = total
    ? t('sessions.acpDiffFindCount', { current: current + 1, count: total })
    : t(counts.size ? 'sessions.findNoMatch' : 'sessions.acpDiffFindEmpty');
  const title = t('sessions.acpDiffFind');
  const bar = open && <div
    className={inspectorStyles.diffFind}
    data-acp-diff-find=""
    role="search"
    aria-label={title}
    onCompositionStart={ime.onCompositionStart}
    onCompositionEnd={ime.onCompositionEnd}
    onBlur={ime.reset}
    onMouseDown={event => {
      if (document.activeElement === input.current && (event.target as HTMLElement).closest('button')) {
        event.preventDefault();
      }
    }}
    onKeyDownCapture={event => {
      if (ime.isImeEvent(event)) {
        event.stopPropagation();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') close();
      else if (event.key === 'Enter' && event.target === input.current) step(event.shiftKey ? -1 : 1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }}
  >
    <SearchField
      label={title}
      placeholder={title}
      title={t('sessions.acpDiffFindHint')}
      inputRef={input}
      value={text}
      onChange={setText}
      size="sm"
    />
    <span className={inspectorStyles.diffFindCount} role="status" title={query ? status : undefined}>
      {query ? status : ''}
    </span>
    <button
      type="button"
      className={styles.iconAction}
      aria-label={t('sessions.findCase')}
      title={t('sessions.findCase')}
      aria-pressed={matchCase}
      onClick={() => setMatchCase(!matchCase)}
    >Aa</button>
    {([-1, 1] as const).map(delta => {
      const label = t(delta < 0 ? 'sessions.findPrev' : 'sessions.findNext');
      return <button
        key={delta}
        type="button"
        className={styles.iconAction}
        disabled={!total}
        aria-label={label}
        title={`${label} (${delta < 0 ? 'Shift+' : ''}F3)`}
        onClick={() => step(delta)}
      ><Icon name={delta < 0 ? 'arrowUp' : 'arrowDown'} size={14} /></button>;
    })}
    <button
      type="button"
      className={styles.iconAction}
      aria-label={t('common.dialog.closeEsc')}
      title={t('common.dialog.closeEsc')}
      onClick={close}
    ><Icon name="close" size={14} /></button>
  </div>;
  return { bar, show, forPiece, handleKey };
}
