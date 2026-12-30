import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { IMarker, Terminal } from '@xterm/xterm';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  searchTerminalBuffer, stepSearchIndex, terminalLogicalLine, TERMINAL_SEARCH_MAX_MATCHES,
  type TerminalSearchMatch,
} from '../models/terminalTools';
import { copyTextToClipboard } from './clipboard';
import { IconChevronDown, IconChevronUp, IconCopy, IconX } from './Icons';
import { IconButton, SearchField } from './ui';
import styles from './TerminalScreen.module.css';

type Props = {
  term: Terminal;
  viewport: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onNote: (message: string) => void;
};

/** xterm scrolls its own rows. With the computer's grid, the phone also pans over the visible screen. */
function reveal(term: Terminal, viewport: HTMLElement | null, match: TerminalSearchMatch) {
  const grid = viewport?.querySelector<HTMLElement>('.xterm-screen');
  const cellH = grid && grid.offsetHeight / term.rows;
  const visible = cellH && viewport ? Math.max(1, Math.floor(viewport.clientHeight / cellH)) : term.rows;
  term.scrollToLine(Math.max(0, match.line - Math.floor(Math.min(visible, term.rows) / 2)));
  term.select(match.col, match.line, match.length);
  if (!viewport || !grid || !cellH) return;
  const cellW = grid.offsetWidth / term.cols;
  const screen = grid.getBoundingClientRect();
  const frame = viewport.getBoundingClientRect();
  const width = Math.min(match.length, term.cols - match.col) * cellW;
  viewport.scrollLeft += screen.left - frame.left + match.col * cellW - Math.max(0, (viewport.clientWidth - width) / 2);
  viewport.scrollTop += screen.top - frame.top + (match.line - term.buffer.active.viewportY + 0.5) * cellH - viewport.clientHeight / 2;
}

export function TerminalFindBar({ term, viewport, onClose, onNote }: Props) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState(() => {
    const selection = term.getSelection();
    return selection.length <= 160 && !/[\r\n]/.test(selection) ? selection : '';
  });
  const [exact, setExact] = useState(false);
  const [count, setCount] = useState({ index: 0, total: 0 });
  const selected = useRef<{ match: TerminalSearchMatch; marker?: IMarker } | null>(null);
  const needle = query.trim();

  const search = useCallback((action: 'reset' | 'refresh' | 1 | -1) => {
    const buffer = term.buffer.active;
    const hits = searchTerminalBuffer(buffer, needle, { caseSensitive: exact, maxMatches: TERMINAL_SEARCH_MAX_MATCHES + 1 });
    const total = hits.length;
    if (total > TERMINAL_SEARCH_MAX_MATCHES) hits.length = TERMINAL_SEARCH_MAX_MATCHES;
    const previous = selected.current;
    const line = previous?.marker?.line ?? previous?.match.line;
    const same = action === 'reset' ? -1 : hits.findIndex(hit => hit.line === line && hit.col === previous?.match.col);
    const index = typeof action === 'number' && same >= 0 ? stepSearchIndex(same, hits.length, action) : Math.max(0, same);
    const match = hits[index];
    setCount(old => old.index === index && old.total === total ? old : { index, total });
    // Output may continue to stream while someone scrolls away from the selection.
    if (action === 'refresh' && same >= 0) return;
    previous?.marker?.dispose();
    selected.current = null;
    if (!match) {
      term.clearSelection();
      return;
    }
    selected.current = {
      match,
      marker: buffer.type === 'normal' ? term.registerMarker(match.line - buffer.baseY - buffer.cursorY) : undefined,
    };
    reveal(term, viewport.current, match);
  }, [term, viewport, needle, exact]);

  useEffect(() => {
    search('reset');
    if (!needle) return;
    let timer: number | null = null;
    const schedule = () => {
      if (timer != null) return;
      timer = window.setTimeout(() => {
        timer = null;
        search('refresh');
      }, 200);
    };
    const write = term.onWriteParsed(schedule);
    const resize = term.onResize(schedule);
    // The software keyboard and rotation change the frame independently of the computer's grid.
    const frame = viewport.current;
    const observer = new ResizeObserver(() => {
      const hit = selected.current;
      const line = hit?.marker?.line ?? hit?.match.line;
      if (hit && line != null && line >= 0 && term.hasSelection()) reveal(term, frame, { ...hit.match, line });
    });
    if (frame) observer.observe(frame);
    return () => {
      if (timer != null) clearTimeout(timer);
      observer.disconnect();
      write.dispose();
      resize.dispose();
      selected.current?.marker?.dispose();
      selected.current = null;
    };
  }, [needle, search, term, viewport]);

  const copy = async () => {
    const hit = selected.current;
    const line = hit?.marker?.line ?? hit?.match.line;
    if (line == null || line < 0) return;
    const value = terminalLogicalLine(term.buffer.active, line);
    const source = exact ? value : value.toLowerCase();
    if (!source.includes(exact ? needle : needle.toLowerCase())) {
      search('refresh');
      onNote(t('terminal.lineChanged'));
      return;
    }
    onNote(t(await copyTextToClipboard(value) ? 'terminal.lineCopied' : 'common.copyFailed'));
  };

  return (
    <div className={styles.searchBar} data-testid="terminal-search-bar">
      <div className={styles.searchRow}>
        <SearchField value={query} onChange={setQuery} autoFocus data-terminal-find label={t('terminal.findOutput')}
          placeholder={t('terminal.searchPlaceholder')} testId="terminal-search-input"
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === 'F3') {
              event.preventDefault();
              search(event.shiftKey ? -1 : 1);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            }
          }} />
        <IconButton label={t('terminal.searchPrev')} disabled={!count.total} onClick={() => search(-1)} testId="terminal-search-prev">
          <IconChevronUp size={20} />
        </IconButton>
        <IconButton label={t('terminal.searchNext')} disabled={!count.total} onClick={() => search(1)} testId="terminal-search-next">
          <IconChevronDown size={20} />
        </IconButton>
        <IconButton label={t('common.close')} onClick={onClose} testId="terminal-search-close"><IconX size={20} /></IconButton>
      </div>
      <div className={styles.searchRow}>
        <button type="button" className={styles.findOption} aria-pressed={exact} onClick={() => setExact(value => !value)}
          data-testid="terminal-search-case">{t('terminal.matchCase')}</button>
        <span className={styles.searchCount} role="status" data-testid="terminal-search-count">
          {needle && (count.total ? t('terminal.searchCount', {
            current: count.index + 1,
            total: count.total > TERMINAL_SEARCH_MAX_MATCHES ? `${TERMINAL_SEARCH_MAX_MATCHES}+` : count.total,
          }) : t('terminal.searchNoMatches'))}
        </span>
        <button type="button" className={styles.findOption} disabled={!count.total} onClick={() => void copy()}
          data-testid="terminal-search-copy"><IconCopy size={16} />{t('terminal.copyLine')}</button>
      </div>
    </div>
  );
}
