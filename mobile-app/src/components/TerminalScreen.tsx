import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MatchedText, matchesWords, searchWords } from '@cliora/components/MatchedText';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { contrastFloor, terminalTheme } from '@cliora/features/sessions/terminalTheme';
import { useTerminalTouchScroll } from '../hooks/useTerminalTouchScroll';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { remoteRpc } from '../lib/mobileClient';
import {
  notificationPreferencesRevision,
  sessionMuted,
  setSessionMuted,
  subscribeNotificationPreferences,
} from '../lib/notificationPreferences';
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
  insertIntoDraft,
  pruneTerminalDrafts,
  readTerminalDraft,
  setTerminalDraft,
  subscribeTerminalDrafts,
} from '../models/terminalDraft';
import {
  cleanTerminalInput,
  extractSafeHttpLinks,
  loadTerminalFontSize,
  reachesHistory,
  sanitizeSafeHttpUrl,
  saveTerminalFontSize,
  terminalColumn,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TerminalCommandHistory,
  terminalSubmission,
} from '../models/terminalTools';
import type { PtyGridState, WorkbenchSession } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { PromptSheet } from './chat/PromptSheet';
import { useVoiceDictation } from './chat/useVoiceDictation';
import { copyTextToClipboard } from './clipboard';
import {
  IconArrowUp,
  IconSearch,
  IconChevronUp,
  IconKeyboard,
  IconMoreHorizontal,
  IconPlus,
} from './Icons';
import { useMobileTheme } from './MobileThemeProvider';
import { ToolIcon } from './ToolIcon';
import { TerminalFindBar } from './TerminalFindBar';
import { Button, IconButton, ListGroup, ListRow, PageHeader, SearchField, SwitchRow } from './ui';
import styles from './TerminalScreen.module.css';

/** Whose columns the terminal has. Only `mobile` lets this phone resize the terminal of the desktop. */
type PtyWidthMode = 'desktop' | 'mobile';

type Props = {
  hostId: string;
  sessionId: string;
  session?: WorkbenchSession;
  sessionTitle: string | null;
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

const watchedHosts = new Set<string>();

/** A terminal can end while another page is open, and a computer can be removed: their drafts go then as well. */
function watchTerminalDrafts(hostId: string) {
  if (watchedHosts.has(hostId)) return;
  watchedHosts.add(hostId);
  mobileSessionStore.subscribePtyList(hostId, () => {
    const sessions = mobileSessionStore.getPtySessionList(hostId);
    // A list from the offline cache does not say what runs now.
    if (mobileSessionStore.hasHostCache(hostId) || sessions.length === 0) pruneTerminalDrafts(hostId, sessions);
  });
}

/**
 * Enter sends from a real keyboard and starts a new line on the one of the screen, where the send button is near.
 * A keyboard on the screen covers part of the page (iOS) or gives its keys no `code` (Android).
 */
function fromRealKeyboard(event: { code: string }): boolean {
  return event.code !== '' && event.code !== 'Unidentified'
    && document.documentElement.getAttribute('data-keyboard-open') !== 'true';
}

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
  sessionTitle,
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
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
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
  const draft = useSyncExternalStore(subscribeTerminalDrafts, () => readTerminalDraft(hostId, sessionId));
  const [sending, setSending] = useState(false);
  useSyncExternalStore(subscribeNotificationPreferences, notificationPreferencesRevision);
  const muted = sessionMuted(hostId, { id: sessionId });

  const [widthMode, setWidthMode] = useState<PtyWidthMode>('desktop');
  const [widthBusy, setWidthBusy] = useState(false);
  const [gridState, setGridState] = useState<PtyGridState | null>(null);
  const [fontSize, setFontSize] = useState(() => loadTerminalFontSize());
  const initialFontSizeRef = useRef(fontSize);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [altArmed, setAltArmed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [addSheet, setAddSheet] = useState<'add' | 'prompts' | null>(null);
  /** Lines that wait for a yes, because each of them would run as a command of its own. */
  const [pendingLines, setPendingLines] = useState<{ text: string; count: number } | null>(null);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [closing, setClosing] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const restoreInput = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<string[]>([]);
  const [pendingLink, setPendingLink] = useState<string | null>(null);

  const gridRef = useRef<PtyGridState | null>(null);
  gridRef.current = gridState;
  const widthModeRef = useRef<PtyWidthMode>(widthMode);
  widthModeRef.current = widthMode;

  const isRunning = Boolean(session?.running);
  const usable = ready && capabilities.canWritePty && isRunning;
  const usableRef = useRef(usable);
  usableRef.current = usable;
  const writable = usable && !sending;
  const canTakeWidth = ready && capabilities.canTakePtyWidth && isRunning && !widthBusy;
  const anySheetOpen = moreOpen || shortcutsOpen || closeConfirmOpen || historyOpen || pendingLink !== null
    || addSheet !== null || pendingLines !== null;

  /* ---------- Draft ---------- */

  /** Where the caret was last, also after a sheet took the focus. `null` until the input was used. */
  const caretRef = useRef<number | null>(null);
  /** Where the caret goes once the input shows a text that was not typed. */
  const nextCaret = useRef<number | null>(null);
  const pasting = useRef(false);
  const submitting = useRef(false);
  const runningRef = useRef(isRunning);
  runningRef.current = isRunning;

  const setDraft = useCallback((text: string, caret: number) => {
    caretRef.current = caret;
    nextCaret.current = caret;
    setTerminalDraft(hostId, sessionId, text);
  }, [hostId, sessionId]);

  /** Prompts and dictation fill the draft and never send it. They can arrive after this page has gone. */
  const insert = useCallback((raw: string, separator: ' ' | '\n') => {
    if (!runningRef.current) return;
    const { text, removed } = cleanTerminalInput(raw);
    const current = readTerminalDraft(hostId, sessionId);
    const atCaret = separator === '\n' || document.activeElement === inputRef.current;
    const at = atCaret ? Math.min(caretRef.current ?? current.length, current.length) : current.length;
    const next = insertIntoDraft(current, text, at, separator);
    historyRef.current.resetNavigation();
    setDraft(next.draft, next.caret);
    if (removed) setNote(t('terminal.controlsRemoved'));
  }, [hostId, sessionId, setDraft, t]);

  const voice = useVoiceDictation({
    allowed: capabilities.isConnected && capabilities.canWritePty && isRunning,
    onText: (text) => insert(text.trim(), ' '),
    onToast: setNote,
  });
  const stopVoice = voice.stop;

  useEffect(() => watchTerminalDrafts(hostId), [hostId]);
  // After the dictation above has handed over its last words.
  const ended = session?.running === false;
  useEffect(() => {
    if (ended) setTerminalDraft(hostId, sessionId, '');
  }, [ended, hostId, sessionId]);

  const fitInput = useCallback(() => {
    const field = inputRef.current;
    if (!field) return;
    field.style.height = 'auto';
    // The style sheet ends the growth at a quarter of the screen.
    field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
  }, []);
  const inputShown = !searchOpen && capabilities.isConnected && capabilities.canWritePty && !ended;
  useLayoutEffect(() => {
    fitInput();
    const field = inputRef.current;
    const caret = nextCaret.current;
    nextCaret.current = null;
    if (field && caret !== null && document.activeElement === field) {
      field.setSelectionRange(caret, caret);
      if (caret === field.value.length) field.scrollTop = field.scrollHeight;
    }
  }, [draft, inputShown, fitInput]);
  useEffect(() => {
    const field = inputRef.current;
    if (!inputShown || !field) return;
    // Lines break elsewhere after a rotation, or when the history button comes in.
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      fitInput();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [inputShown, fitInput]);

  const openSearch = useCallback(() => {
    if (!ready) return;
    stopVoice();
    restoreInput.current = document.activeElement === inputRef.current;
    setMoreOpen(false);
    setNote('');
    setAltArmed(false);
    setCtrlArmed(false);
    setSearchOpen(true);
  }, [ready, stopVoice]);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    terminal.current?.clearSelection();
    if (restoreInput.current) requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }, []);

  useEffect(() => {
    if (anySheetOpen) return;
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f' && !event.altKey) {
        event.preventDefault();
        if (searchOpen) document.querySelector<HTMLInputElement>('[data-terminal-find]')?.select();
        else openSearch();
      }
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, [anySheetOpen, searchOpen, openSearch]);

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
      setAddSheet(null);
      setPendingLines(null);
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
        if (!line) return callback(undefined);
        const text = line.translateToString(true);
        const found = extractSafeHttpLinks(text);
        if (found.length === 0) {
          callback(undefined);
          return;
        }
        callback(
          found.map((link) => ({
            range: {
              start: { x: terminalColumn(line, link.startCol) + 1, y: bufferLineNumber },
              end: { x: terminalColumn(line, link.endCol, true), y: bufferLineNumber },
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
          setTerminalDraft(hostId, sessionId, (current) => (current === line ? '' : current));
        }
      } catch (err) {
        setError(`${errorText(err)} · ${t('pty.verifyBeforeRetry')}`);
      } finally {
        setSending(false);
      }
    },
    [writable, sessionId, hostId, t, errorText],
  );

  /** Sends the draft, or the lines that were just confirmed. */
  const submit = async (confirmed?: string) => {
    const text = confirmed ?? draft;
    const term = terminal.current;
    // Words that are still being heard belong to the draft: it is complete when the dictation ends.
    if (!term || !writable || !text || voice.listening || submitting.current) return;
    submitting.current = true;
    setSending(true);
    try {
      // xterm parses what it is given later. The mode counts only after the screen that was just read.
      await new Promise<void>((done) => term.write('', done));
      if (terminal.current !== term || !usableRef.current) return;
      const { data, lines } = terminalSubmission(text, term.modes.bracketedPasteMode);
      if (lines > 1 && confirmed === undefined) setPendingLines({ text, count: lines });
      else await send(data, text);
    } finally {
      submitting.current = false;
      setSending(false);
    }
  };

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
      stopVoice();
      setTerminalDraft(hostId, sessionId, '');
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

  const historyWords = searchWords(historyQuery);
  const shownHistory = historyItems.map((command, index) => ({ command, index }))
    .filter(item => matchesWords(historyWords, item.command));
  const restoreHistory = (command: string) => {
    setDraft(command, command.length);
    historyRef.current.resetNavigation();
    setHistoryOpen(false);
    requestAnimationFrame(() => {
      const field = inputRef.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(command.length, command.length);
      field.scrollTop = field.scrollHeight;
    });
  };
  const project = session && extractDirectoryBasename(session.directory);
  const title = sessionTitle || project || t('newChat.terminal');
  const geometry = gridState ? `${gridState.cols} × ${gridState.rows}` : null;
  const subtitle = [
    t(widthMode === 'mobile' ? 'terminal.phoneGrid' : 'terminal.computerGrid'),
    geometry, project !== title && project,
  ].filter(Boolean).join(' · ');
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
      {searchOpen && terminal.current ? (
        <TerminalFindBar term={terminal.current} viewport={viewportRef} onClose={closeSearch} onNote={setNote} />
      ) : (
        <PageHeader
          title={(
            <span className={styles.title}>
              {session && <ToolIcon toolId={session.toolId} size={24} />}
              <span className={styles.name}>
                <span>{title}</span>
                <span data-testid="terminal-dimensions">{subtitle}</span>
              </span>
            </span>
          )}
          onBack={onBack}
          backTestId="terminal-back"
          actions={(
            <>
              <IconButton label={t('terminal.findOutput')} onClick={openSearch} disabled={!ready} testId="terminal-find">
                <IconSearch size={20} />
              </IconButton>
              <IconButton label={t('common.more')} onClick={() => setMoreOpen(true)} testId="terminal-more-btn">
                <IconMoreHorizontal size={22} />
              </IconButton>
            </>
          )}
        />
      )}

      <div className={styles.stage} data-toast-room>
        <div ref={viewportRef} className={styles.viewport} data-testid="terminal-viewport">
          <div ref={mount} className={widthMode === 'mobile' ? styles.mountMobile : styles.mount} />
        </div>
        {away && !searchOpen && (
          <button type="button" className={styles.jump} onClick={toLatest} data-testid="terminal-jump-btn">
            {t('chat.jumpBottom')}
          </button>
        )}
        <div role="status" className={styles.note} data-testid="terminal-note">
          {widthBusy ? t('terminal.widthTaking') : note || (!ready && !error && !blocked && t('common.loading'))}
        </div>
      </div>

      {error && <div role="alert" className={styles.error}>{error}</div>}

      {searchOpen ? null : blocked ? (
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

          {voice.listening && (
            <div className={styles.voice} role="status" data-testid="terminal-voice-strip">
              <span className={styles.heard}>{voice.interim || t('chat.listening')}</span>
              <button type="button" className={styles.voiceStop} onClick={voice.stop} data-testid="terminal-voice-stop">
                {t('chat.voiceStop')}
              </button>
            </div>
          )}

          <form
            className={styles.input}
            onSubmit={(event) => {
              event.preventDefault();
              if (composingRef.current) return;
              void submit();
            }}
          >
            <IconButton label={t('chat.add')} disabled={!usable} onClick={() => setAddSheet('add')} testId="terminal-add-btn">
              <IconPlus size={22} />
            </IconButton>
            {historyItems.length > 0 && (
              <IconButton
                label={t('terminal.historyButton')}
                disabled={!usable}
                onClick={() => { setHistoryQuery(''); setHistoryOpen(true); }}
                testId="terminal-history-btn"
              >
                <IconChevronUp size={20} />
              </IconButton>
            )}
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              disabled={!usable}
              data-testid="terminal-input"
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              onPaste={event => {
                const pasted = event.clipboardData.getData('text/plain');
                setCtrlArmed(false);
                setAltArmed(false);
                if (!pasted) return;
                event.preventDefault();
                const { text, removed } = cleanTerminalInput(pasted);
                // A copied line often brings its line break along: it stays one line.
                const line = text.replace(/\n$/, '');
                const added = line.includes('\n') ? text : line;
                if (removed) setNote(t('terminal.controlsRemoved'));
                if (!added) return;
                const field = event.currentTarget;
                pasting.current = true;
                // As typed text, so that undo takes it back.
                const typed = document.activeElement === field && document.execCommand('insertText', false, added);
                pasting.current = false;
                if (typed) return;
                const start = field.selectionStart;
                historyRef.current.resetNavigation();
                setDraft(draft.slice(0, start) + added + draft.slice(field.selectionEnd), start + added.length);
              }}
              onSelect={(event) => { caretRef.current = event.currentTarget.selectionStart; }}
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
                if (event.key === 'Enter' && !event.shiftKey && !event.altKey
                  && (event.ctrlKey || event.metaKey || fromRealKeyboard(event))) {
                  event.preventDefault();
                  if (!event.repeat) void submit();
                  return;
                }
                if (!ctrlArmed && !altArmed && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                  const { selectionStart, selectionEnd } = event.currentTarget;
                  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
                    || !reachesHistory(event.key, draft, selectionStart, selectionEnd)) return;
                  const next = historyRef.current.navigate(event.key === 'ArrowUp' ? 'prev' : 'next', draft);
                  if (next !== null) {
                    event.preventDefault();
                    setDraft(next, next.length);
                  }
                  return;
                }
                if ((ctrlArmed || altArmed) && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                  event.preventDefault();
                  sendWithModifiers(event.key);
                }
              }}
              onChange={(event) => {
                const { value, selectionStart } = event.target;
                const { text: nextVal, removed } = cleanTerminalInput(value);
                const caret = cleanTerminalInput(value.slice(0, selectionStart)).text.length;
                if (!composingRef.current && !pasting.current && (ctrlArmed || altArmed) && nextVal.length === draft.length + 1) {
                  const addedChar = nextVal.slice(Math.max(0, caret - 1), caret);
                  if (addedChar.length === 1 && addedChar !== '\n') {
                    sendWithModifiers(addedChar);
                    return;
                  }
                }
                historyRef.current.resetNavigation();
                if (removed) {
                  setNote(t('terminal.controlsRemoved'));
                  setDraft(nextVal, caret);
                  return;
                }
                caretRef.current = caret;
                nextCaret.current = null;
                setTerminalDraft(hostId, sessionId, nextVal);
              }}
            />
            <button
              type="submit"
              className={styles.sendBtn}
              disabled={!writable || !draft || voice.listening}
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
          {(isRunning || muted) && (
            <SwitchRow
              title={t('chat.mute')}
              note={t('chat.muteHint')}
              checked={muted}
              onChange={(next) => setSessionMuted(hostId, { id: sessionId, terminal: true }, next)}
              testId="terminal-mute"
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
            onClick={openSearch}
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
        footer={(
          <Button block onClick={() => {
            historyRef.current.clear();
            setHistoryItems([]);
            setHistoryOpen(false);
          }} data-testid="terminal-history-clear">{t('terminal.clearHistory')}</Button>
        )}
      >
        <div className={styles.historySearch}>
          <SearchField value={historyQuery} onChange={setHistoryQuery} label={t('terminal.findHistory')}
            onKeyDown={event => {
              if (event.key === 'Enter' && shownHistory.length === 1) {
                event.preventDefault();
                restoreHistory(shownHistory[0].command);
              }
            }}
            testId="terminal-history-search" />
        </div>
        <ListGroup note={t('terminal.historyNote')}>
          {shownHistory.map(({ command, index }) => (
            <ListRow key={index}
              title={<span className={styles.command}><MatchedText text={command} query={historyQuery} /></span>}
              onClick={() => restoreHistory(command)}
              testId={`terminal-history-item-${index}`}
            />
          ))}
          {!shownHistory.length && <p className={styles.closeText} role="status">{t('terminal.searchNoMatches')}</p>}
        </ListGroup>
      </BottomSheet>

      <BottomSheet open={addSheet === 'add'} onClose={() => setAddSheet(null)} title={t('chat.add')} testId="terminal-add-sheet">
        <ListGroup>
          <ListRow title={t('chat.add.prompt')} onClick={() => setAddSheet('prompts')} testId="terminal-prompts-btn" />
          <ListRow
            title={t('chat.voiceStart')}
            note={voice.supported ? undefined : t('chat.voiceUnavailableShort')}
            disabled={voice.listening}
            onClick={() => { setAddSheet(null); voice.start(); }}
            testId="terminal-voice-btn"
          />
        </ListGroup>
      </BottomSheet>
      <PromptSheet
        refuseSecrets
        open={addSheet === 'prompts'}
        hostId={hostId}
        connected={capabilities.isConnected}
        onInsert={(body) => insert(body, '\n')}
        onClose={() => setAddSheet(null)}
      />

      <BottomSheet
        open={pendingLines !== null}
        onClose={() => setPendingLines(null)}
        title={pendingLines ? t('terminal.linesTitle', { count: pendingLines.count }) : undefined}
        role="alertdialog"
        testId="terminal-lines-sheet"
      >
        <p className={styles.closeText}>{t('terminal.linesBody')}</p>
        <div className={styles.closeActions}>
          <Button onClick={() => setPendingLines(null)} data-testid="terminal-lines-cancel-btn">{t('common.cancel')}</Button>
          <Button
            variant="primary"
            disabled={!writable}
            onClick={() => {
              const text = pendingLines?.text;
              setPendingLines(null);
              if (text) void submit(text);
            }}
            data-testid="terminal-lines-run-btn"
          >
            {t('terminal.linesRun')}
          </Button>
        </div>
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
