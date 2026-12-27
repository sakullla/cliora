import { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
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
  type PtyWidthMode,
} from '../models/companionModels';
import type { PtyGridState, WorkbenchSession } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { copyTextToClipboard } from './ChatTimeline';
import {
  IconChevronLeft,
  IconCopy,
  IconKeyboard,
  IconRefresh,
  IconTrash,
} from './Icons';
import styles from './TerminalScreen.module.css';

type Props = {
  hostId: string;
  sessionId: string;
  session?: WorkbenchSession;
  capabilities: CapabilitySet;
  refresh: number;
  onClosed?: (sessionId: string) => void;
  onToast?: (message: string) => void;
  onBack: () => void;
};

const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 20;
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
  onToast,
  onBack,
}: Props) {
  const { t } = useMobileI18n();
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
  const [statusFeedback, setStatusFeedback] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  // R3: dual width mode, font size, sticky Ctrl/Alt, shortcuts drawer, 2-step close
  const [widthMode, setWidthMode] = useState<PtyWidthMode>('desktop');
  const [widthBusy, setWidthBusy] = useState(false);
  const [gridState, setGridState] = useState<PtyGridState | null>(null);
  const [fontSize, setFontSize] = useState(13);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [altArmed, setAltArmed] = useState(false);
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
    !shortcutsOpen && !closeConfirmOpen,
    () => {
      onBack();
      return true;
    },
    { swipeBack: true, id: `pty-${sessionId}` },
  );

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
      scrollback: 2000,
      fontFamily: tokens.getPropertyValue('--font-mono').trim(),
      theme: {
        background: tokens.getPropertyValue('--toast-bg').trim(),
        foreground: tokens.getPropertyValue('--toast-ink').trim(),
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    terminal.current = term;
    fitAddonRef.current = fitAddon;
    term.open(node);
    return () => {
      terminal.current = null;
      fitAddonRef.current = null;
      term.dispose();
    };
  }, []);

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
      if (active) setError(normalizeCommandError(err).message);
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
      setError(normalizeCommandError(err).message);
    } finally {
      setWidthBusy(false);
    }
  };

  const send = useCallback(
    async (text: string, clear = false) => {
      if (!writable) return;
      setSending(true);
      setError('');
      try {
        await remoteRpc.ptyWriteInput(sessionId, encodeUtf8Base64(text), hostId);
        if (clear) setDraft('');
      } catch (err) {
        setError(`${normalizeCommandError(err).message} · ${t('pty.verifyBeforeRetry')}`);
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
    if (!text) {
      const msg = t('pty.copyEmpty');
      setStatusFeedback(msg);
      onToast?.(msg);
      return;
    }
    const ok = await copyTextToClipboard(text);
    const msg = ok ? t('terminal.copiedOutput') : t('common.copyFailed');
    setStatusFeedback(msg);
    onToast?.(msg);
    window.setTimeout(() => setStatusFeedback((cur) => (cur === msg ? '' : cur)), 2500);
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
      setError(normalizeCommandError(err).message);
    } finally {
      setClosing(false);
    }
  };

  const primaryKeys = PTY_ACCESSORY_KEY_ITEMS.filter((k) => k.primary);
  const secondaryKeys = PTY_ACCESSORY_KEY_ITEMS.filter((k) => !k.primary && !k.modifier);

  const dimsLabel = gridState ? `${gridState.cols}×${gridState.rows}` : '';

  return (
    <div
      className={styles.screen}
      data-testid="terminal-screen"
      data-width-mode={widthMode}
    >
      <header className={styles.header}>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('common.back')}
          onClick={onBack}
          data-testid="terminal-back"
        >
          <IconChevronLeft size={20} />
        </button>

        <strong className={styles.title}>
          {t('newChat.terminal')}
          {session && ` · ${session.toolId} · ${extractDirectoryBasename(session.directory)}`}
        </strong>

        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('terminal.copyOutput')}
          onClick={() => void handleCopyOutput()}
          data-testid="terminal-copy-btn"
        >
          <IconCopy size={17} />
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={!capabilities.isConnected}
          aria-label={t('common.retry')}
          onClick={() => setRetry((n) => n + 1)}
          data-testid="terminal-refresh-btn"
        >
          <IconRefresh size={17} />
        </button>

        <button
          type="button"
          className={`${styles.iconBtn} ${styles.dangerIconBtn}`}
          disabled={!capabilities.canWritePty || !isRunning}
          aria-label={t('terminal.closeTerminal')}
          onClick={() => setCloseConfirmOpen(true)}
          data-testid="terminal-close-btn"
        >
          <IconTrash size={17} />
        </button>
      </header>

      {/* Compact Control Strip: Dual Width Mode + Font Size */}
      <div className={styles.controlBar}>
        <button
          type="button"
          className={`${styles.widthToggleBtn} ${widthMode === 'mobile' ? styles.widthToggleActive : ''}`}
          disabled={!canTakeWidth}
          onClick={() => void handleToggleWidthMode()}
          data-testid="terminal-width-toggle"
        >
          <span>
            {widthBusy
              ? t('terminal.widthTaking')
              : widthMode === 'mobile'
                ? t('terminal.mobileWidth')
                : t('terminal.desktopWidth')}
          </span>
          {dimsLabel && <span className={styles.dimsTag}>{dimsLabel}</span>}
        </button>

        <div className={styles.fontControls}>
          <button
            type="button"
            className={styles.fontBtn}
            disabled={fontSize <= MIN_FONT_SIZE}
            aria-label={t('terminal.fontSmaller')}
            onClick={() => setFontSize((s) => Math.max(MIN_FONT_SIZE, s - 1))}
            data-testid="terminal-font-smaller"
          >
            A-
          </button>
          <span className={styles.fontReadout} data-testid="terminal-font-size">
            {fontSize}
          </span>
          <button
            type="button"
            className={styles.fontBtn}
            disabled={fontSize >= MAX_FONT_SIZE}
            aria-label={t('terminal.fontLarger')}
            onClick={() => setFontSize((s) => Math.min(MAX_FONT_SIZE, s + 1))}
            data-testid="terminal-font-larger"
          >
            A+
          </button>
        </div>
      </div>

      {truncated && <div className={styles.notice}>{t('pty.truncatedNotice')}</div>}

      <div ref={viewportRef} className={styles.viewport} data-testid="terminal-viewport">
        <div
          ref={mount}
          className={widthMode === 'mobile' ? styles.mountMobile : styles.mount}
        />
      </div>

      {error && (
        <div role="alert" className={styles.error}>
          {error}
        </div>
      )}

      <div className={styles.notice} role="status">
        {statusFeedback
          ? statusFeedback
          : ctrlArmed
            ? t('terminal.ctrlArmed')
            : altArmed
              ? t('terminal.altArmed')
              : !capabilities.isConnected
                ? t('transport.offline')
                : session && !session.running
                  ? t('pty.exitedNotice', { code: session.exitCode ?? '–' })
                  : capabilities.isReadOnly
                    ? t('pty.readonlyBanner')
                    : !ready
                      ? !error && t('common.loading')
                      : widthMode === 'mobile'
                        ? t('pty.ownerThisMobile', {
                            cols: gridState?.cols ?? 0,
                            rows: gridState?.rows ?? 0,
                          })
                        : t('pty.desktopSwipeHint')}
      </div>

      {/* Complete Touch Accessory Bar: Esc, Tab, sticky Ctrl/Alt, Arrows, Ctrl+C, Enter, Shortcuts */}
      <div className={styles.keys} data-testid="terminal-keybar">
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

        <button
          type="button"
          className={styles.keyBtn}
          disabled={!writable}
          aria-label={t('terminal.shortcutsTitle')}
          onClick={() => setShortcutsOpen(true)}
          data-testid="terminal-shortcuts-btn"
        >
          <IconKeyboard size={15} />
        </button>
      </div>

      {/* Command Input Bar with IME Composition Guard & Sticky Ctrl/Alt Interception */}
      <form
        className={styles.input}
        onSubmit={(event) => {
          event.preventDefault();
          if (composingRef.current) return;
          void send(draft + '\r', true);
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
          data-testid="terminal-send"
        >
          {t('pty.sendLine')}
        </button>
      </form>

      {/* Extended Shortcuts Drawer */}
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

      {/* 2-Step Close Terminal Confirmation Sheet */}
      <BottomSheet
        open={closeConfirmOpen}
        onClose={() => setCloseConfirmOpen(false)}
        title={t('terminal.closeConfirmTitle')}
        testId="terminal-close-sheet"
      >
        <div className={styles.closeStack}>
          <div className={styles.closeBody}>{t('terminal.closeConfirmBody')}</div>
          <div className={styles.closeActions}>
            <button
              type="button"
              className={styles.closeCancelBtn}
              disabled={closing}
              onClick={() => setCloseConfirmOpen(false)}
              data-testid="terminal-close-cancel-btn"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className={styles.closeConfirmBtn}
              disabled={closing}
              onClick={() => void handleCloseTerminal()}
              data-testid="terminal-close-confirm-btn"
            >
              {t('terminal.closeTerminal')}
            </button>
          </div>
        </div>
      </BottomSheet>
    </div>
  );
}
