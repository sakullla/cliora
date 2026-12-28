import { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { contrastFloor, terminalTheme } from '@cliora/features/sessions/terminalTheme';
import { useTerminalTouchScroll } from '../hooks/useTerminalTouchScroll';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { remoteRpc } from '../lib/mobileClient';
import { mobileSessionStore, usePtyLiveOutput, usePtyReconnectReplay } from '../lib/mobileSessionStore';
import {
  buildPtyAccessorySequence,
  computeMobilePtyDimensions,
  decodeBase64Bytes,
  encodeUtf8Base64,
  extractDirectoryBasename,
  PTY_ACCESSORY_KEY_ITEMS,
  ptyBytesPastEnd,
  type CapabilitySet,
} from '../models/companionModels';
import {
  extractSafeHttpLinks,
  loadTerminalFontSize,
  sanitizeSafeHttpUrl,
  saveTerminalFontSize,
  searchTerminalBuffer,
  stepSearchIndex,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TerminalCommandHistory,
  type TerminalSearchMatch,
} from '../models/terminalTools';
import type { PtyGridState, WorkbenchSession } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { copyTextToClipboard } from './clipboard';
import {
  IconArrowUp,
  IconChevronDown,
  IconChevronUp,
  IconKeyboard,
  IconMoreHorizontal,
  IconX,
} from './Icons';
import { useMobileTheme } from './MobileThemeProvider';
import { ToolIcon } from './ToolIcon';
import { Button, IconButton, ListGroup, ListRow, PageHeader, SwitchRow } from './ui';
import styles from './TerminalScreen.module.css';

/** Whose columns the terminal has. Only `mobile` lets this phone resize the terminal of the desktop. */
type PtyWidthMode = 'desktop' | 'mobile';

type Props = {
  hostId: string;
  sessionId: string;
  session?: WorkbenchSession;
  capabilities: CapabilitySet;
  refresh: number;
  onClosed?: (sessionId: string) => void;
  /** Not used: the terminal shows its notes over its own last lines. */
  onToast?: (message: string) => void;
  onBack: () => void;
};

const HINT_KEY = 'cliora.mobile.terminal.widthHintShown';
const NOTE_MS = 4000;
const EXTRA_COMBO_SHORTCUTS: ReadonlyArray<{ id: string; label: string; seq: string }> = [
  { id: 'ctrl_a', label: 'Ctrl+A', seq: '\x01' },
  { id: 'ctrl_e', label: 'Ctrl+E', seq: '\x05' },
  { id: 'ctrl_l', label: 'Ctrl+L', seq: '\x0c' },
  { id: 'ctrl_r', label: 'Ctrl+R', seq: '\x12' },
  { id: 'ctrl_w', label: 'Ctrl+W', seq: '\x17' },
];

function extractVisibleTerminalText(term: Terminal): string {
  const selected = term.getSelection();
  if (selected && selected.length > 0) return selected;
  const buffer = term.buffer.active;
  const start = buffer.viewportY;
  const end = Math.min(buffer.length, start + term.rows);
  const lines: string[] = [];
  for (let i = start; i < end; i += 1) {
    const line = buffer.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.join('\n');
}

export default function TerminalScreen({
  hostId,
  sessionId,
  session,
  capabilities,
  refresh,
  onClosed,
  onBack,
}: Props) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const { resolvedTheme } = useMobileTheme();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const mount = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const terminal = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const composingRef = useRef(false);
  const end = useRef(0);
  const consumed = useRef(0);
  const historyRef = useRef(new TerminalCommandHistory());
  const chunks = usePtyLiveOutput(hostId, sessionId);
  const reconnect = usePtyReconnectReplay(hostId, sessionId);

  const [retry, setRetry] = useState(0);
  const [ready, setReady] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState('');
  /** A short note over the last lines. It goes by itself. */
  const [note, setNote] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const [widthMode, setWidthMode] = useState<PtyWidthMode>('desktop');
  const [widthBusy, setWidthBusy] = useState(false);
  const [gridState, setGridState] = useState<PtyGridState | null>(null);
  const [fontSize, setFontSize] = useState(() => loadTerminalFontSize());
  const initialFontSizeRef = useRef(fontSize);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [altArmed, setAltArmed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [closing, setClosing] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatch[]>([]);
  const [searchCursor, setSearchCursor] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<string[]>([]);
  const [pendingLink, setPendingLink] = useState<string | null>(null);

  const gridRef = useRef<PtyGridState | null>(null);
  gridRef.current = gridState;
  const widthModeRef = useRef<PtyWidthMode>(widthMode);
  widthModeRef.current = widthMode;

  const isRunning = Boolean(session?.running);
  const writable = ready && capabilities.canWritePty && isRunning && !sending;
  const canTakeWidth = ready && capabilities.canTakePtyWidth && isRunning && !widthBusy;
  const anySheetOpen = moreOpen || shortcutsOpen || closeConfirmOpen || historyOpen || pendingLink !== null;

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setSearchMatches([]);
    setSearchCursor(0);
    terminal.current?.clearSelection();
  }, []);

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    searchOpen && !anySheetOpen,
    () => {
      closeSearch();
      return true;
    },
    { id: `pty-search-${sessionId}` },
  );

  useBackHandler(
    BACK_PRIORITY.SESSION,
    !anySheetOpen && !searchOpen,
    () => {
      onBack();
      return true;
    },
    { swipeBack: true, id: `pty-${sessionId}` },
  );

  // Command history belongs strictly to this mounted terminal session in memory.
  useEffect(() => {
    const history = historyRef.current;
    history.clear();
    setHistoryItems([]);
    return () => {
      history.clear();
    };
  }, [hostId, sessionId]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(''), NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [note]);

  // Lines wider than the phone need one explanation, once per phone.
  useEffect(() => {
    if (!ready || widthMode !== 'desktop') return;
    try {
      if (localStorage.getItem(HINT_KEY)) return;
      localStorage.setItem(HINT_KEY, '1');
    } catch {
      return;
    }
    setNote(t(capabilities.canTakePtyWidth && isRunning ? 'pty.widthMenuHint' : 'pty.desktopSwipeHint'));
  }, [ready, widthMode, capabilities.canTakePtyWidth, isRunning, t]);

  // Release sticky modifiers and history sheet if terminal stops being writable
  useEffect(() => {
    if (!writable) {
      setCtrlArmed(false);
      setAltArmed(false);
    }
  }, [writable]);

  useEffect(() => {
    if (!capabilities.canWritePty || !isRunning) {
      setHistoryOpen(false);
    }
  }, [capabilities.canWritePty, isRunning]);

  // Mount xterm + FitAddon + safe http/https link provider
  useEffect(() => {
    const node = mount.current!;
    const tokens = getComputedStyle(node);
    const term = new Terminal({
      disableStdin: true,
      fontSize: initialFontSizeRef.current,
      // Room for the 5000 lines the desktop keeps and for the output after them.
      scrollback: 8000,
      fontFamily: tokens.getPropertyValue('--font-mono').trim(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    const linkDisposable = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line = term.buffer.active.getLine(bufferLineNumber - 1);
        const text = line?.translateToString(true) ?? '';
        const found = extractSafeHttpLinks(text);
        if (found.length === 0) {
          callback(undefined);
          return;
        }
        callback(
          found.map((link) => ({
            range: {
              start: { x: link.startCol + 1, y: bufferLineNumber },
              end: { x: link.endCol, y: bufferLineNumber },
            },
            text: link.url,
            decorations: { pointerCursor: true, underline: true },
            activate: (_event, activatedText) => {
              const safe = sanitizeSafeHttpUrl(activatedText);
              if (safe) setPendingLink(safe);
            },
          })),
        );
      },
    });
    terminal.current = term;
    fitAddonRef.current = fitAddon;
    term.open(node);
    // Input goes through the field below; a tap here must not aim at the hidden one of xterm.
    if (term.textarea) term.textarea.style.pointerEvents = 'none';
    return () => {
      linkDisposable.dispose();
      terminal.current = null;
      fitAddonRef.current = null;
      term.dispose();
    };
  }, []);

  const canScrollTool = ready && capabilities.canWritePty && isRunning;
  const { away, toLatest } = useTerminalTouchScroll(viewportRef, terminal, canScrollTool
    ? (data) => remoteRpc.ptyWriteInput(sessionId, encodeUtf8Base64(data), hostId)
    : null);

  // The provider switches the tokens in an effect of its own, after this one: read them in the next frame too.
  useEffect(() => {
    const apply = () => {
      if (!mount.current || !terminal.current) return;
      // The palette of the desktop, on the surface of this page. A command line tool colours its output for the
      // theme of the desktop, which may be the other one: the floor keeps its text readable on either ground.
      terminal.current.options.theme = {
        ...terminalTheme(resolvedTheme),
        background: getComputedStyle(mount.current).getPropertyValue('--term-bg').trim(),
      };
      terminal.current.options.minimumContrastRatio = contrastFloor(resolvedTheme);
    };
    apply();
    const frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [resolvedTheme]);

  // Update xterm fontSize live
  useEffect(() => {
    const term = terminal.current;
    if (!term) return;
    term.options.fontSize = fontSize;
  }, [fontSize]);

  const focusMatch = useCallback((matches: readonly TerminalSearchMatch[], index: number) => {
    const term = terminal.current;
    if (!term) return;
    const match = matches[index];
    if (!match) {
      term.clearSelection();
      return;
    }
    term.scrollToLine(match.line);
    term.select(match.col, match.line, match.length);
  }, []);

  // Re-run buffer search when search bar opens or query changes.
  useEffect(() => {
    if (!searchOpen) return;
    const term = terminal.current;
    if (!term || !searchQuery.trim()) {
      setSearchMatches([]);
      setSearchCursor(0);
      term?.clearSelection();
      return;
    }
    const matches = searchTerminalBuffer(term.buffer.active, searchQuery);
    setSearchMatches(matches);
    setSearchCursor(0);
    focusMatch(matches, 0);
  }, [searchOpen, searchQuery, ready, focusMatch]);

  const stepBufferSearch = useCallback(
    (delta: 1 | -1) => {
      const term = terminal.current;
      if (!term || !searchQuery.trim()) return;
      const matches = searchTerminalBuffer(term.buffer.active, searchQuery);
      setSearchMatches(matches);
      if (matches.length === 0) {
        setSearchCursor(0);
        term.clearSelection();
        return;
      }
      const next = stepSearchIndex(searchCursor, matches.length, delta);
      setSearchCursor(next);
      focusMatch(matches, next);
    },
    [searchQuery, searchCursor, focusMatch],
  );

  // Propose safe mobile cols/rows for current viewport & fontSize
  const computeTargetMobileDims = useCallback((): { cols: number; rows: number } => {
    const fitAddon = fitAddonRef.current;
    const viewport = viewportRef.current;
    if (widthModeRef.current === 'mobile' && fitAddon) {
      try {
        const proposed = fitAddon.proposeDimensions();
        if (
          proposed &&
          Number.isFinite(proposed.cols) &&
          Number.isFinite(proposed.rows) &&
          proposed.cols >= 20 &&
          proposed.rows >= 8
        ) {
          return {
            cols: Math.max(32, Math.min(160, Math.floor(proposed.cols))),
            rows: Math.max(12, Math.min(60, Math.floor(proposed.rows))),
          };
        }
      } catch {
        // Fallback to mathematical computation below
      }
    }
    const w = viewport?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 390);
    const h = viewport?.clientHeight || 420;
    return computeMobilePtyDimensions(w, h, fontSize);
  }, [fontSize]);

  // A subscription can contain only a delta. On each new connection take a fresh
  // screen after the desktop has acknowledged focus, then drain overlapping events.
  useEffect(() => {
    setReady(false);
    const term = terminal.current;
    if (!capabilities.isConnected || !term) return;
    let active = true;
    setError('');
    void (async () => {
      await remoteRpc.setFocusSession(sessionId, hostId);
      if (!active) return;
      consumed.current = mobileSessionStore.getPtyOutputChunks(hostId, sessionId).at(-1)?.seq ?? 0;
      const snapshot = await remoteRpc.ptyReplay(sessionId, null, hostId);
      if (!active) return;
      if (snapshot.session_id !== sessionId) throw new Error(t('common.retry'));
      const bytes = decodeBase64Bytes(snapshot.data_base64);
      term.reset();
      term.resize(snapshot.cols, snapshot.rows);
      term.write(bytes);
      end.current = snapshot.end_offset;
      setTruncated(snapshot.truncated);
      const nextGrid: PtyGridState = {
        session_id: snapshot.session_id,
        cols: snapshot.cols,
        rows: snapshot.rows,
        owner: snapshot.owner,
      };
      setGridState(nextGrid);
      mobileSessionStore.setPtyGrid(hostId, nextGrid);
      setWidthMode(snapshot.owner?.mode === 'mobile' ? 'mobile' : 'desktop');
      setReady(true);
    })().catch((err) => {
      if (active) setError(errorText(err));
    });
    return () => {
      active = false;
    };
  }, [hostId, sessionId, capabilities.isConnected, refresh, retry, reconnect?.seq, t]);

  // Live output stream
  useEffect(() => {
    if (!ready || !terminal.current) return;
    for (const chunk of chunks) {
      if (chunk.seq <= consumed.current) continue;
      if (chunk.offset > end.current) {
        setReady(false);
        setRetry((n) => n + 1);
        return;
      }
      const next = ptyBytesPastEnd(decodeBase64Bytes(chunk.dataBase64), chunk.offset, end.current);
      if (next.bytes.length) terminal.current.write(next.bytes);
      end.current = next.endOffset ?? end.current;
      consumed.current = chunk.seq;
    }
  }, [chunks, ready]);

  // Debounced resize sync ONLY when explicitly in mobile width mode & running with control
  useEffect(() => {
    if (widthMode !== 'mobile' || !ready || !capabilities.canTakePtyWidth || !isRunning) return;
    const viewport = viewportRef.current;
    if (!viewport) return;

    let timer: number | null = null;
    let cancelled = false;

    const syncResize = () => {
      if (cancelled || widthModeRef.current !== 'mobile') return;
      const dims = computeTargetMobileDims();
      const cur = gridRef.current;
      if (cur && cur.cols === dims.cols && cur.rows === dims.rows) return;
      remoteRpc
        .ptyResize(sessionId, dims.cols, dims.rows, hostId)
        .then((nextGrid) => {
          if (cancelled || widthModeRef.current !== 'mobile') return;
          setGridState(nextGrid);
          mobileSessionStore.setPtyGrid(hostId, nextGrid);
          terminal.current?.resize(nextGrid.cols, nextGrid.rows);
        })
        .catch(() => {
          // Ignore transient resize errors
        });
    };

    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(syncResize, 220);
    };

    // Re-sync after fontSize change while in mobile width mode
    schedule();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(schedule);
      observer.observe(viewport);
    }

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, [widthMode, ready, capabilities.canTakePtyWidth, isRunning, fontSize, sessionId, hostId, computeTargetMobileDims]);

  const handleToggleWidthMode = async () => {
    if (!canTakeWidth) return;
    const takeControl = widthMode === 'desktop';
    setWidthBusy(true);
    setError('');
    try {
      const dims = takeControl ? computeTargetMobileDims() : null;
      const nextGrid = await remoteRpc.ptySetWidthMode(
        sessionId,
        takeControl,
        dims?.cols ?? null,
        dims?.rows ?? null,
        hostId,
      );
      setGridState(nextGrid);
      mobileSessionStore.setPtyGrid(hostId, nextGrid);
      const nextMode: PtyWidthMode = takeControl ? 'mobile' : 'desktop';
      setWidthMode(nextMode);
      terminal.current?.resize(nextGrid.cols, nextGrid.rows);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWidthBusy(false);
    }
  };

  const send = useCallback(
    async (text: string, line?: string) => {
      if (!writable) return;
      setSending(true);
      setError('');
      try {
        await remoteRpc.ptyWriteInput(sessionId, encodeUtf8Base64(text), hostId);
        // The next line may have been typed while this one was on its way.
        if (line !== undefined) {
          if (line.trim()) {
            historyRef.current.record(line);
            setHistoryItems([...historyRef.current.list()]);
          }
          setDraft((current) => (current === line ? '' : current));
        }
      } catch (err) {
        setError(`${errorText(err)} · ${t('pty.verifyBeforeRetry')}`);
      } finally {
        setSending(false);
      }
    },
    [writable, sessionId, hostId, t],
  );

  const sendWithModifiers = useCallback(
    (key: string) => {
      const seq = buildPtyAccessorySequence(key, ctrlArmed, altArmed);
      setCtrlArmed(false);
      setAltArmed(false);
      void send(seq);
    },
    [ctrlArmed, altArmed, send],
  );

  const handleCopyOutput = async () => {
    const term = terminal.current;
    if (!term) return;
    const text = extractVisibleTerminalText(term);
    setNote(!text
      ? t('pty.copyEmpty')
      : t(await copyTextToClipboard(text) ? 'terminal.copiedOutput' : 'common.copyFailed'));
  };

  const handleCloseTerminal = async () => {
    if (!capabilities.canWritePty || !isRunning || closing) return;
    setClosing(true);
    setError('');
    try {
      await remoteRpc.ptyClose(sessionId, hostId);
      historyRef.current.clear();
      setHistoryItems([]);
      mobileSessionStore.markPtyExited(hostId, sessionId, null);
      setCloseConfirmOpen(false);
      if (onClosed) onClosed(sessionId);
      else onBack();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setClosing(false);
    }
  };

  const primaryKeys = PTY_ACCESSORY_KEY_ITEMS.filter((k) => k.primary);
  const secondaryKeys = PTY_ACCESSORY_KEY_ITEMS.filter((k) => !k.primary && !k.modifier);

  // Why nothing can be typed. It takes the place of the keys and the input.
  const blocked = !capabilities.isConnected
    ? t('transport.offline')
    : session && !session.running
      ? t('pty.exitedNotice', { code: session.exitCode ?? '–' })
      : !capabilities.canWritePty
        ? t('pty.readonlyBanner')
        : null;

  return (
    <div className={styles.screen} data-testid="terminal-screen" data-width-mode={widthMode}>
      {searchOpen ? (
        <div className={styles.searchBar} role="search" data-testid="terminal-search-bar">
          <input
            type="search"
            className={styles.searchInput}
            value={searchQuery}
            autoFocus
            placeholder={t('terminal.searchPlaceholder')}
            aria-label={t('terminal.findOutput')}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                stepBufferSearch(event.shiftKey ? -1 : 1);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                closeSearch();
              }
            }}
            data-testid="terminal-search-input"
          />
          {searchQuery.trim() && (
            <span className={styles.searchCount} role="status" data-testid="terminal-search-count">
              {searchMatches.length > 0
                ? t('terminal.searchCount', {
                  current: Math.min(searchCursor + 1, searchMatches.length),
                  total: searchMatches.length,
                })
                : t('terminal.searchNoMatches')}
            </span>
          )}
          <IconButton
            label={t('terminal.searchPrev')}
            disabled={searchMatches.length === 0}
            onClick={() => stepBufferSearch(-1)}
            testId="terminal-search-prev"
          >
            <IconChevronUp size={20} />
          </IconButton>
          <IconButton
            label={t('terminal.searchNext')}
            disabled={searchMatches.length === 0}
            onClick={() => stepBufferSearch(1)}
            testId="terminal-search-next"
          >
            <IconChevronDown size={20} />
          </IconButton>
          <IconButton label={t('common.close')} onClick={closeSearch} testId="terminal-search-close">
            <IconX size={20} />
          </IconButton>
        </div>
      ) : (
        <PageHeader
          title={
            <span className={styles.title}>
              {session && <ToolIcon toolId={session.toolId} size={22} />}
              <span className={styles.name}>
                {(session && extractDirectoryBasename(session.directory)) || t('newChat.terminal')}
              </span>
            </span>
          }
          onBack={onBack}
          backTestId="terminal-back"
          actions={
            <IconButton label={t('common.more')} onClick={() => setMoreOpen(true)} testId="terminal-more-btn">
              <IconMoreHorizontal size={22} />
            </IconButton>
          }
        />
      )}

      <div className={styles.stage} data-toast-room>
        <div ref={viewportRef} className={styles.viewport} data-testid="terminal-viewport">
          <div ref={mount} className={widthMode === 'mobile' ? styles.mountMobile : styles.mount} />
        </div>
        {away && (
          <button type="button" className={styles.jump} onClick={toLatest} data-testid="terminal-jump-btn">
            {t('chat.jumpBottom')}
          </button>
        )}
        <div role="status" className={styles.note} data-testid="terminal-note">
          {widthBusy ? t('terminal.widthTaking') : note || (!ready && !error && !blocked && t('common.loading'))}
        </div>
      </div>

      {error && <div role="alert" className={styles.error}>{error}</div>}

      {blocked ? (
        <p className={styles.blocked} data-testid="terminal-blocked">{blocked}</p>
      ) : (
        <>
          <div className={styles.keys}>
            <div className={styles.keyRow} data-testid="terminal-keybar">
              {primaryKeys.map((key) => {
                if (key.id === 'ctrl') {
                  return (
                    <button
                      key={key.id}
                      type="button"
                      className={`${styles.keyBtn} ${ctrlArmed ? styles.keyBtnArmed : ''}`}
                      disabled={!writable}
                      aria-pressed={ctrlArmed}
                      onClick={() => setCtrlArmed((v) => !v)}
                      data-testid="terminal-key-ctrl"
                    >
                      {key.label}
                    </button>
                  );
                }
                if (key.id === 'alt') {
                  return (
                    <button
                      key={key.id}
                      type="button"
                      className={`${styles.keyBtn} ${altArmed ? styles.keyBtnArmed : ''}`}
                      disabled={!writable}
                      aria-pressed={altArmed}
                      onClick={() => setAltArmed((v) => !v)}
                      data-testid="terminal-key-alt"
                    >
                      {key.label}
                    </button>
                  );
                }
                return (
                  <button
                    key={key.id}
                    type="button"
                    className={styles.keyBtn}
                    disabled={!writable}
                    onClick={() => sendWithModifiers(key.id)}
                    data-testid={`terminal-key-${key.id}`}
                  >
                    {key.label}
                  </button>
                );
              })}
            </div>
            <IconButton
              label={t('terminal.shortcutsTitle')}
              disabled={!writable}
              onClick={() => setShortcutsOpen(true)}
              testId="terminal-shortcuts-btn"
            >
              <IconKeyboard size={20} />
            </IconButton>
          </div>
          <span role="status" className={styles.announce}>
            {ctrlArmed ? t('terminal.ctrlArmed') : altArmed ? t('terminal.altArmed') : ''}
          </span>

          <form
            className={styles.input}
            onSubmit={(event) => {
              event.preventDefault();
              if (composingRef.current) return;
              void send(draft + '\r', draft);
            }}
          >
            {historyItems.length > 0 && (
              <IconButton
                label={t('terminal.historyButton')}
                disabled={!ready || !capabilities.canWritePty || !isRunning}
                onClick={() => setHistoryOpen(true)}
                testId="terminal-history-btn"
              >
                <IconChevronUp size={20} />
              </IconButton>
            )}
            <input
              ref={inputRef}
              value={draft}
              disabled={!ready || !capabilities.canWritePty || !isRunning}
              data-testid="terminal-input"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label={t('pty.inputPlaceholder')}
              placeholder={t('pty.inputPlaceholder')}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onKeyDown={(event) => {
                if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (!ctrlArmed && !altArmed && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                  const next = historyRef.current.navigate(event.key === 'ArrowUp' ? 'prev' : 'next', draft);
                  if (next !== null) {
                    event.preventDefault();
                    setDraft(next);
                  }
                  return;
                }
                if ((ctrlArmed || altArmed) && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                  event.preventDefault();
                  sendWithModifiers(event.key);
                }
              }}
              onChange={(event) => {
                const nextVal = event.target.value;
                if (!composingRef.current && (ctrlArmed || altArmed) && nextVal.length === draft.length + 1) {
                  const addedChar = nextVal.slice(-1);
                  if (addedChar.length === 1) {
                    sendWithModifiers(addedChar);
                    return;
                  }
                }
                historyRef.current.resetNavigation();
                setDraft(nextVal);
              }}
            />
            <button
              type="submit"
              className={styles.sendBtn}
              disabled={!writable || !draft}
              aria-label={t('pty.sendLine')}
              data-testid="terminal-send"
            >
              <IconArrowUp size={20} />
            </button>
          </form>
        </>
      )}

      <BottomSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        title={t('newChat.terminal')}
        testId="terminal-more-sheet"
      >
        <ListGroup note={truncated && t('pty.truncatedNotice')}>
          {capabilities.canTakePtyWidth && isRunning && (
            <SwitchRow
              title={t('terminal.mobileWidth')}
              note={t('terminal.widthHint')}
              checked={widthMode === 'mobile'}
              disabled={!canTakeWidth}
              onChange={() => void handleToggleWidthMode()}
              testId="terminal-width-toggle"
            />
          )}
          <div className={styles.fontRow}>
            <span className={styles.fontLabel}>{t('terminal.fontSize')}</span>
            <IconButton
              label={t('terminal.fontSmaller')}
              disabled={fontSize <= TERMINAL_FONT_SIZE_MIN}
              onClick={() => setFontSize((size) => saveTerminalFontSize(size - 1))}
              testId="terminal-font-smaller"
            >
              <span className={styles.fontSmall}>A</span>
            </IconButton>
            <span className={styles.fontValue} aria-live="polite" data-testid="terminal-font-size">{fontSize}</span>
            <IconButton
              label={t('terminal.fontLarger')}
              disabled={fontSize >= TERMINAL_FONT_SIZE_MAX}
              onClick={() => setFontSize((size) => saveTerminalFontSize(size + 1))}
              testId="terminal-font-larger"
            >
              <span className={styles.fontLarge}>A</span>
            </IconButton>
          </div>
          <ListRow
            title={t('terminal.findOutput')}
            disabled={!ready}
            onClick={() => {
              setMoreOpen(false);
              setSearchOpen(true);
            }}
            testId="terminal-find-btn"
          />
          <ListRow
            title={t('terminal.copyOutput')}
            note={t('terminal.copyHint')}
            wrapNote
            onClick={() => { setMoreOpen(false); void handleCopyOutput(); }}
            testId="terminal-copy-btn"
          />
          <ListRow
            title={t('terminal.reload')}
            disabled={!capabilities.isConnected}
            onClick={() => { setMoreOpen(false); setRetry((n) => n + 1); }}
            testId="terminal-refresh-btn"
          />
        </ListGroup>
        {capabilities.canWritePty && isRunning && (
          <ListGroup>
            <ListRow
              title={t('terminal.closeTerminal')}
              danger
              onClick={() => { setMoreOpen(false); setCloseConfirmOpen(true); }}
              testId="terminal-close-btn"
            />
          </ListGroup>
        )}
      </BottomSheet>

      <BottomSheet
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        title={t('terminal.shortcutsTitle')}
        testId="terminal-shortcuts-sheet"
      >
        <div className={styles.shortcutGrid}>
          {secondaryKeys.map((key) => (
            <button
              key={key.id}
              type="button"
              className={styles.shortcutBtn}
              disabled={!writable}
              onClick={() => {
                sendWithModifiers(key.id);
                setShortcutsOpen(false);
              }}
              data-testid={`terminal-shortcut-${key.id}`}
            >
              {key.label}
            </button>
          ))}
          {EXTRA_COMBO_SHORTCUTS.map((combo) => (
            <button
              key={combo.id}
              type="button"
              className={styles.shortcutBtn}
              disabled={!writable}
              onClick={() => {
                setCtrlArmed(false);
                setAltArmed(false);
                void send(combo.seq);
                setShortcutsOpen(false);
              }}
              data-testid={`terminal-shortcut-${combo.id}`}
            >
              {combo.label}
            </button>
          ))}
        </div>
      </BottomSheet>

      <BottomSheet
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title={t('terminal.historyTitle')}
        testId="terminal-history-sheet"
      >
        <ListGroup note={t('terminal.historyNote')}>
          {historyItems.map((command, index) => (
            <ListRow
              key={`${index}-${command}`}
              title={command}
              onClick={() => {
                setDraft(command);
                historyRef.current.resetNavigation();
                setHistoryOpen(false);
                requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
              }}
              testId={`terminal-history-item-${index}`}
            />
          ))}
        </ListGroup>
      </BottomSheet>

      <BottomSheet
        open={pendingLink !== null}
        onClose={() => setPendingLink(null)}
        title={t('terminal.openLinkTitle')}
        role="alertdialog"
        testId="terminal-link-sheet"
      >
        <p className={styles.linkUrl} data-testid="terminal-link-url">{pendingLink}</p>
        <div className={styles.closeActions}>
          <Button onClick={() => setPendingLink(null)} data-testid="terminal-link-cancel-btn">
            {t('common.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              const safe = sanitizeSafeHttpUrl(pendingLink);
              setPendingLink(null);
              if (safe) window.open(safe, '_blank', 'noopener,noreferrer');
            }}
            data-testid="terminal-link-open-btn"
          >
            {t('terminal.openLinkAction')}
          </Button>
        </div>
      </BottomSheet>

      <BottomSheet
        open={closeConfirmOpen}
        onClose={() => setCloseConfirmOpen(false)}
        title={t('terminal.closeConfirmTitle')}
        role="alertdialog"
        testId="terminal-close-sheet"
      >
        <p className={styles.closeText}>{t('terminal.closeConfirmBody')}</p>
        <div className={styles.closeActions}>
          <Button disabled={closing} onClick={() => setCloseConfirmOpen(false)} data-testid="terminal-close-cancel-btn">
            {t('common.cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={closing}
            onClick={() => void handleCloseTerminal()}
            data-testid="terminal-close-confirm-btn"
          >
            {t('terminal.closeTerminal')}
          </Button>
        </div>
      </BottomSheet>
    </div>
  );
}
