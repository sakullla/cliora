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
import type { PtyGridState, WorkbenchSession } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { copyTextToClipboard } from './clipboard';
import { IconArrowUp, IconKeyboard, IconMoreHorizontal } from './Icons';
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

const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 20;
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
  const terminal = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const composingRef = useRef(false);
  const end = useRef(0);
  const consumed = useRef(0);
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
  const [fontSize, setFontSize] = useState(13);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [altArmed, setAltArmed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [closing, setClosing] = useState(false);

  const gridRef = useRef<PtyGridState | null>(null);
  gridRef.current = gridState;
  const widthModeRef = useRef<PtyWidthMode>(widthMode);
  widthModeRef.current = widthMode;

  const isRunning = Boolean(session?.running);
  const writable = ready && capabilities.canWritePty && isRunning && !sending;
  const canTakeWidth = ready && capabilities.canTakePtyWidth && isRunning && !widthBusy;

  useBackHandler(
    BACK_PRIORITY.SESSION,
    !moreOpen && !shortcutsOpen && !closeConfirmOpen,
    () => {
      onBack();
      return true;
    },
    { swipeBack: true, id: `pty-${sessionId}` },
  );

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

  // Release sticky modifiers if terminal stops being writable
  useEffect(() => {
    if (!writable) {
      setCtrlArmed(false);
      setAltArmed(false);
    }
  }, [writable]);

  // Mount xterm + FitAddon
  useEffect(() => {
    const node = mount.current!;
    const tokens = getComputedStyle(node);
    const term = new Terminal({
      disableStdin: true,
      fontSize: 13,
      // Room for the 5000 lines the desktop keeps and for the output after them.
      scrollback: 8000,
      fontFamily: tokens.getPropertyValue('--font-mono').trim(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    terminal.current = term;
    fitAddonRef.current = fitAddon;
    term.open(node);
    // Input goes through the field below; a tap here must not aim at the hidden one of xterm.
    if (term.textarea) term.textarea.style.pointerEvents = 'none';
    return () => {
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
        if (line !== undefined) setDraft((current) => (current === line ? '' : current));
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
            <input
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
              disabled={fontSize <= MIN_FONT_SIZE}
              onClick={() => setFontSize((size) => size - 1)}
              testId="terminal-font-smaller"
            >
              <span className={styles.fontSmall}>A</span>
            </IconButton>
            <span className={styles.fontValue} aria-live="polite" data-testid="terminal-font-size">{fontSize}</span>
            <IconButton
              label={t('terminal.fontLarger')}
              disabled={fontSize >= MAX_FONT_SIZE}
              onClick={() => setFontSize((size) => size + 1)}
              testId="terminal-font-larger"
            >
              <span className={styles.fontLarge}>A</span>
            </IconButton>
          </div>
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
