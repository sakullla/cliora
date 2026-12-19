import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { contrastFloor, terminalTheme } from '@cliora/features/sessions/terminalTheme';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  PTY_ACCESSORY_KEY_ITEMS,
  buildPtyAccessorySequence,
  computeMobilePtyDimensions,
  decodeBase64Bytes,
  encodeUtf8Base64,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  getPtyWidthMode,
  ptyBytesPastEnd,
  shouldSendPtyResize,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
  type PtyAccessoryKey,
} from '../models/companionModels';
import type {
  DevicePermission,
  PtyGridState,
  PtyReplayPayload,
  WorkbenchSession,
} from '../types/companion';
import { copyTextToClipboard } from './clipboard';
import {
  IconAutoTheme,
  IconChevronDown,
  IconChevronLeft,
  IconCopy,
  IconKeyboard,
  IconMoon,
  IconSliders,
  IconSun,
} from './Icons';
import { MobileSheet } from './MobileSheet';
import { useMobileTheme } from './MobileThemeProvider';

type PtyLiveChunk = { seq: number; offset: number; dataBase64: string };

export type PtySessionSwitchItem = {
  id: string;
  kind: 'acp' | 'pty';
  title: string;
  toolName: string;
  running: boolean;
  statusLabel: string;
  needsAttention?: boolean;
};

export type PtyReadingPosition = { left: number; top: number; line: number | null };

type PtySessionViewProps = {
  readingPosition: React.MutableRefObject<PtyReadingPosition | null>;
  session: WorkbenchSession;
  grid: PtyGridState | null;
  deviceId: string | null;
  permission: DevicePermission | null | undefined;
  capabilities: CapabilitySet;
  liveOutputChunks: PtyLiveChunk[];
  reconnectReplay?: { seq: number; replay: PtyReplayPayload } | null;
  hostName?: string | null;
  sessionSwitchItems?: PtySessionSwitchItem[];
  adapterCatalog?: AdapterCatalogLookupInput;
  onGridUpdated: (grid: PtyGridState) => void;
  onSwitchSession?: (kind: 'acp' | 'pty', sessionId: string) => void;
  onBack: () => void;
  onRelaunch: () => void;
  onToast: (message: string) => void;
};

const ARROW_KEYS = new Set(['up', 'down', 'left', 'right']);
const RESIZE_DEBOUNCE_MS = 180;

export function PtySessionView({
  readingPosition,
  session,
  grid,
  deviceId,
  permission,
  capabilities,
  liveOutputChunks,
  reconnectReplay,
  hostName,
  sessionSwitchItems = [],
  adapterCatalog,
  onGridUpdated,
  onSwitchSession,
  onBack,
  onRelaunch,
  onToast,
}: PtySessionViewProps) {
  const { t } = useMobileI18n();
  const { themePreference, resolvedTheme, cycleTheme } = useMobileTheme();
  const [fontSize, setFontSize] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('cliora.mobile.ptyFontSize'));
      if (Number.isInteger(saved) && saved >= 9 && saved <= 18) return saved;
    } catch { /* private browsing */ }
    return 12;
  });
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const [truncated, setTruncated] = useState(false);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [pressedKey, setPressedKey] = useState<string | null>(null);
  const [commandInput, setCommandInput] = useState('');
  const [inputExpanded, setInputExpanded] = useState(true);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [hasHorizontalOverflow, setHasHorizontalOverflow] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switchingWidth, setSwitchingWidth] = useState(false);
  const [plainTranscript, setPlainTranscript] = useState('');

  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const termHostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const decoderRef = useRef<TextDecoder>(new TextDecoder('utf-8', { fatal: false }));
  const streamEndOffsetRef = useRef<number | null>(null);
  const replayReadyRef = useRef<boolean>(false);
  const pendingLiveRef = useRef<PtyLiveChunk[]>([]);
  const lastSeenChunkSeqRef = useRef<number>(0);
  const lastAppliedReconnectSeqRef = useRef<number>(0);
  const onGridUpdatedRef = useRef(onGridUpdated);
  onGridUpdatedRef.current = onGridUpdated;

  const widthState = getPtyWidthMode(grid, deviceId);
  const activeCols = grid?.cols ?? 100;
  const activeRows = grid?.rows ?? 30;

  const gridRef = useRef(grid);
  gridRef.current = grid;
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const activeColsRef = useRef(activeCols);
  activeColsRef.current = activeCols;
  const activeRowsRef = useRef(activeRows);
  activeRowsRef.current = activeRows;
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;
  const permissionRef = useRef(permission);
  permissionRef.current = permission;
  const canTakePtyWidthRef = useRef(capabilities.canTakePtyWidth);
  canTakePtyWidthRef.current = capabilities.canTakePtyWidth;
  const resizeTimerRef = useRef<number | null>(null);

  const updateScrollHints = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 4;
    const moreRight = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    setHasHorizontalOverflow(overflow);
    setCanScrollRight(overflow && moreRight);
  }, []);

  const writeDecodedBytes = useCallback((bytes: Uint8Array, resetFirst: boolean) => {
    if (resetFirst) {
      termRef.current?.reset();
      decoderRef.current = new TextDecoder('utf-8', { fatal: false });
    }
    if (bytes.length === 0) {
      if (resetFirst) setPlainTranscript('');
      return;
    }
    const text = decoderRef.current.decode(bytes, { stream: true });
    if (text) {
      const term = termRef.current;
      const position = resetFirst ? readingPosition.current : null;
      term?.write(text, () => {
        if (!position || term !== termRef.current || !stageRef.current) return;
        if (position.line !== null) term.scrollToLine(position.line);
        stageRef.current.scrollTo(position.left, position.top);
        updateScrollHints();
      });
    }
    if (resetFirst) {
      setPlainTranscript(text.slice(-32000));
    } else if (text) {
      setPlainTranscript((prev) => (prev + text).slice(-32000));
    }
  }, [readingPosition, updateScrollHints]);

  const applyLiveChunkList = useCallback((chunks: readonly PtyLiveChunk[]) => {
    if (!chunks.length) return;
    let appended = '';
    for (const chunk of chunks) {
      const raw = decodeBase64Bytes(chunk.dataBase64);
      const res = ptyBytesPastEnd(raw, chunk.offset, streamEndOffsetRef.current);
      streamEndOffsetRef.current = res.endOffset;
      if (res.bytes.length > 0) {
        const text = decoderRef.current.decode(res.bytes, { stream: true });
        if (text) {
          termRef.current?.write(text);
          appended += text;
        }
      }
    }
    if (appended) {
      setPlainTranscript((prev) => (prev + appended).slice(-32000));
    }
  }, []);

  const applyReplayPayload = useCallback(
    (replay: PtyReplayPayload, forceReset: boolean) => {
      const raw = decodeBase64Bytes(replay.data_base64);
      const currentEnd = streamEndOffsetRef.current;
      const needsReset =
        forceReset ||
        Boolean(replay.truncated) ||
        currentEnd === null ||
        replay.start_offset > currentEnd;

      onGridUpdatedRef.current({
        session_id: replay.session_id,
        cols: replay.cols,
        rows: replay.rows,
        owner: replay.owner,
      });

      if (needsReset) {
        setTruncated(Boolean(replay.truncated));
        writeDecodedBytes(raw, true);
        streamEndOffsetRef.current = replay.end_offset;
      } else {
        const res = ptyBytesPastEnd(raw, replay.start_offset, currentEnd);
        if (res.bytes.length > 0) {
          writeDecodedBytes(res.bytes, false);
        }
        streamEndOffsetRef.current = Math.max(
          currentEnd,
          replay.end_offset,
          res.endOffset ?? replay.end_offset,
        );
      }
    },
    [writeDecodedBytes],
  );

  // Mount xterm terminal instance once per session
  useEffect(() => {
    const hostEl = termHostRef.current;
    if (!hostEl) return;

    const term = new Terminal({
      cols: activeCols,
      rows: activeRows,
      fontSize,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      convertEol: true,
      disableStdin: true,
      scrollback: 2000,
      theme: terminalTheme(resolvedThemeRef.current),
      minimumContrastRatio: contrastFloor(resolvedThemeRef.current),
    });
    term.open(hostEl);
    const stage = stageRef.current;
    termRef.current = term;
    decoderRef.current = new TextDecoder('utf-8', { fatal: false });
    streamEndOffsetRef.current = null;
    replayReadyRef.current = false;
    pendingLiveRef.current = [];
    lastSeenChunkSeqRef.current = 0;
    lastAppliedReconnectSeqRef.current = reconnectReplay?.seq ?? 0;

    return () => {
      if (stage && replayReadyRef.current) {
        const { viewportY, baseY } = term.buffer.active;
        readingPosition.current = {
          left: stage.scrollLeft, top: stage.scrollTop,
          line: viewportY < baseY ? viewportY : null,
        };
      }
      term.dispose();
      termRef.current = null;
    };
  }, [session.id]);

  // Sync xterm theme with Light/Dark Graphite & Jade Studio theme
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = terminalTheme(resolvedTheme);
    term.options.minimumContrastRatio = contrastFloor(resolvedTheme);
  }, [resolvedTheme]);

  // Update xterm font size and dimensions without touching desktop PTY unless mobile owns width
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    try {
      term.resize(Math.max(20, activeCols), Math.max(8, activeRows));
    } catch {
      // ignore resize race during unmount
    }
    const rafId = window.requestAnimationFrame(updateScrollHints);
    return () => window.cancelAnimationFrame(rafId);
  }, [fontSize, activeCols, activeRows, widthState.mode, inputExpanded, updateScrollHints]);

  const cancelPendingResize = useCallback(() => {
    if (resizeTimerRef.current !== null) {
      window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = null;
    }
  }, []);

  const scheduleResizeIfOwned = useCallback(
    (overrideFontSize?: number) => {
      cancelPendingResize();
      if (
        !canTakePtyWidthRef.current ||
        !shouldSendPtyResize(gridRef.current, deviceIdRef.current, permissionRef.current)
      ) {
        return;
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        const el = stageRef.current;
        if (!el) return;
        if (
          !canTakePtyWidthRef.current ||
          !shouldSendPtyResize(gridRef.current, deviceIdRef.current, permissionRef.current)
        ) {
          return;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 100 || rect.height < 60) return;
        const targetFont = overrideFontSize ?? fontSizeRef.current;
        const dims = computeMobilePtyDimensions(rect.width, rect.height, targetFont);
        if (dims.cols === activeColsRef.current && dims.rows === activeRowsRef.current) {
          return;
        }
        remoteRpc
          .ptyResize(session.id, dims.cols, dims.rows)
          .then((updated) => onGridUpdatedRef.current(updated))
          .catch(() => {
            // non-fatal resize failure
          });
      }, RESIZE_DEBOUNCE_MS);
    },
    [cancelPendingResize, session.id],
  );

  // Cancel any queued resize immediately when session exits, disconnects, or leaves mobile width ownership
  useEffect(() => {
    if (!capabilities.canTakePtyWidth || !shouldSendPtyResize(grid, deviceId, permission)) {
      cancelPendingResize();
    }
  }, [capabilities.canTakePtyWidth, grid, deviceId, permission, cancelPendingResize]);

  // Observe stage size changes (keyboard open/close, input row toggle, orientation change):
  // ONLY sends debounced `pty_resize` when this mobile device explicitly owns PTY width!
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const handleObservedResize = () => {
      updateScrollHints();
      scheduleResizeIfOwned();
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(handleObservedResize);
      observer.observe(stageEl);
    }

    const rafId = window.requestAnimationFrame(updateScrollHints);

    return () => {
      window.cancelAnimationFrame(rafId);
      cancelPendingResize();
      observer?.disconnect();
    };
  }, [session.id, updateScrollHints, scheduleResizeIfOwned, cancelPendingResize]);

  // Load initial replay snapshot; buffer any live chunks arriving before replay completes
  useEffect(() => {
    let cancelled = false;
    replayReadyRef.current = false;
    pendingLiveRef.current = [];
    setError(null);
    setTruncated(false);
    setPlainTranscript('');

    const initialReconnect = lastAppliedReconnectSeqRef.current;
    remoteRpc
      .ptyReplay(session.id, null)
      .then((replay) => {
        if (cancelled || lastAppliedReconnectSeqRef.current !== initialReconnect) return;
        applyReplayPayload(replay, true);
        replayReadyRef.current = true;
        if (pendingLiveRef.current.length > 0) {
          const queued = pendingLiveRef.current;
          pendingLiveRef.current = [];
          applyLiveChunkList(queued);
        }
      })
      .catch((err) => {
        if (!cancelled && lastAppliedReconnectSeqRef.current === initialReconnect) {
          replayReadyRef.current = true;
          applyLiveChunkList(pendingLiveRef.current);
          pendingLiveRef.current = [];
          setError(normalizeCommandError(err).message);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, applyReplayPayload, applyLiveChunkList]);

  // Apply reconnect PTY catch-up delivered by `CompanionEvent::Subscribed.pty_replays` (R2/R6)
  useEffect(() => {
    if (!reconnectReplay) return;
    if (reconnectReplay.seq <= lastAppliedReconnectSeqRef.current) return;
    lastAppliedReconnectSeqRef.current = reconnectReplay.seq;
    applyReplayPayload(reconnectReplay.replay, false);
    replayReadyRef.current = true;
    if (pendingLiveRef.current.length > 0) {
      const queued = pendingLiveRef.current;
      pendingLiveRef.current = [];
      applyLiveChunkList(queued);
    }
  }, [reconnectReplay, applyReplayPayload, applyLiveChunkList]);

  // Buffer or append live PTY output chunks monotonically using exact UTF-8 byte offsets
  useEffect(() => {
    if (!liveOutputChunks.length) return;
    const fresh = liveOutputChunks.filter((c) => c.seq > lastSeenChunkSeqRef.current);
    if (!fresh.length) return;
    lastSeenChunkSeqRef.current = fresh[fresh.length - 1].seq;

    if (!replayReadyRef.current) {
      pendingLiveRef.current.push(...fresh);
      return;
    }
    applyLiveChunkList(fresh);
  }, [liveOutputChunks, applyLiveChunkList]);

  const sendRawSequence = useCallback(
    async (sequence: string) => {
      if (!capabilities.canWritePty) return false;
      setError(null);
      try {
        await remoteRpc.ptyWriteInput(session.id, encodeUtf8Base64(sequence));
        return true;
      } catch (err) {
        setError(`${normalizeCommandError(err).message} · ${t('pty.verifyBeforeRetry')}`);
        return false;
      }
    },
    [capabilities.canWritePty, session.id, t],
  );

  useEffect(() => {
    if (!capabilities.canWritePty) setCtrlArmed(false);
  }, [capabilities.canWritePty]);

  const handleAccessoryPress = async (key: PtyAccessoryKey) => {
    setPressedKey(key);
    window.setTimeout(() => {
      setPressedKey((cur) => (cur === key ? null : cur));
    }, 150);
    const seq = buildPtyAccessorySequence(key, ctrlArmed);
    if (ctrlArmed) setCtrlArmed(false);
    await sendRawSequence(seq);
  };

  const handleSendCommand = async () => {
    if (!capabilities.canWritePty || submitting.current) return;
    submitting.current = true;
    setSending(true);
    try {
      const sequence = ctrlArmed && commandInput.length === 1
        ? buildPtyAccessorySequence(commandInput, true)
        : commandInput + '\r';
      if (await sendRawSequence(sequence)) {
        setCtrlArmed(false);
        setCommandInput((current) => current === commandInput ? '' : current);
      }
    } finally {
      submitting.current = false;
      setSending(false);
    }
  };

  const handleSetWidthMode = async (takeControl: boolean) => {
    if (!capabilities.canTakePtyWidth) return;
    setSwitchingWidth(true);
    setError(null);
    try {
      const stageRect = stageRef.current?.getBoundingClientRect();
      const dims = takeControl
        ? computeMobilePtyDimensions(stageRect?.width ?? 360, stageRect?.height ?? 360, fontSize)
        : null;
      const updatedGrid = await remoteRpc.ptySetWidthMode(
        session.id,
        takeControl,
        dims?.cols ?? null,
        dims?.rows ?? null,
      );
      onGridUpdated(updatedGrid);
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setSwitchingWidth(false);
    }
  };

  const handleFontChange = (delta: number) => {
    const nextFont = Math.max(9, Math.min(18, fontSize + delta));
    if (nextFont === fontSize) return;
    fontSizeRef.current = nextFont;
    setFontSize(nextFont);
    try { localStorage.setItem('cliora.mobile.ptyFontSize', String(nextFont)); }
    catch { /* keep the current zoom in memory */ }
    if (capabilities.canTakePtyWidth && shouldSendPtyResize(grid, deviceId, permission)) {
      scheduleResizeIfOwned(nextFont);
    }
  };

  const handleCopy = async () => {
    const text = termRef.current?.getSelection() || plainTranscript;
    if (!text) {
      onToast(t('pty.copyEmpty'));
      return;
    }
    const ok = await copyTextToClipboard(text);
    onToast(ok ? t('common.copied') : t('common.copyFailed'));
  };

  const ownerBadgeText =
    widthState.ownerLabel === 'desktop'
      ? t('pty.ownerDesktop', { cols: activeCols, rows: activeRows })
      : widthState.ownerLabel === 'this_mobile'
        ? t('pty.ownerThisMobile', { cols: activeCols, rows: activeRows })
        : t('pty.ownerOtherMobile', { cols: activeCols, rows: activeRows });

  const toolDisplayName = formatToolDisplayName(session.toolId, adapterCatalog) || session.toolId;
  const title = extractDirectoryBasename(
    session.directory,
    toolDisplayName || formatShortSessionId(session.id) || session.id,
  );

  const switcherList: PtySessionSwitchItem[] =
    sessionSwitchItems.length > 0
      ? sessionSwitchItems
      : [
          {
            id: session.id,
            kind: 'pty',
            title,
            toolName: toolDisplayName,
            running: session.running,
            statusLabel: session.running ? t('wb.state.running') : t('wb.state.exited'),
          },
        ];

  return (
    <div
      className="session-screen"
      data-testid="pty-session-view"
      data-host-name={hostName ?? ''}
    >
      {/* Single-Row Immersive Session Header (R1) */}
      <header className="session-header session-header--immersive" data-testid="pty-session-header">
        <div className="session-header__row">
          <button
            type="button"
            className="icon-btn icon-btn--compact session-header__back"
            onClick={onBack}
            aria-label={t('session.backToWorkbench')}
            data-testid="session-back-btn"
          >
            <IconChevronLeft size={18} />
          </button>

          <button
            type="button"
            className="session-switcher-trigger"
            onClick={() => setSwitcherOpen(true)}
            aria-expanded={switcherOpen}
            aria-label={t('session.switchAria')}
            data-testid="session-switcher-btn"
          >
            <span className={`status-dot status-dot--${session.running ? 'ok' : 'off'}`} />
            <span className="session-switcher-trigger__text">
              <span className="session-switcher-trigger__title" data-testid="session-header-title">
                {title}
              </span>
              <span className="session-switcher-trigger__sub">
                {toolDisplayName}
                {hostName ? ` · ${hostName}` : ''}
              </span>
            </span>
            <IconChevronDown size={14} className="session-switcher-trigger__chev" />
          </button>

          <div className="session-header__actions">
            <button
              type="button"
              className={`width-badge-btn ${widthState.mode === 'mobile' ? 'is-mobile' : ''}`}
              onClick={() => setMenuOpen(true)}
              aria-label={ownerBadgeText}
              title={ownerBadgeText}
              data-testid="pty-width-owner-badge"
              data-width-mode={widthState.mode}
            >
              {activeCols}×{activeRows}
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--compact"
              onClick={() => setMenuOpen(true)}
              aria-label={t('session.moreMenu')}
              aria-expanded={menuOpen}
              data-testid="session-more-btn"
            >
              <IconSliders size={15} />
            </button>
          </div>
        </div>
      </header>

      {/* Notices + Terminal Stage */}
      <div className="pty-body">
        {capabilities.isReadOnly && (
          <div className="notice-box notice-box--info" data-testid="pty-readonly-banner">
            {t('pty.readonlyBanner')}
          </div>
        )}
        {truncated && (
          <div className="notice-box notice-box--warning" data-testid="pty-truncated-banner">
            {t('pty.truncatedNotice')}
          </div>
        )}
        {!session.running && (
          <div className="notice-box notice-box--info pty-exited-bar" data-testid="pty-exited-banner">
            <span>{t('pty.exitedNotice', { code: session.exitCode ?? '—' })}</span>
            {capabilities.canLaunchNormal && (
              <button type="button" className="btn btn--xs btn--primary" onClick={onRelaunch}>
                {t('pty.relaunch')}
              </button>
            )}
          </div>
        )}
        {error && (
          <div className="notice-box notice-box--danger" role="alert">
            {error}
          </div>
        )}

        <div className="pty-stage-wrap">
          <div
            ref={stageRef}
            className="pty-stage"
            onScroll={updateScrollHints}
            data-testid="pty-terminal-stage"
            data-width-mode={widthState.mode}
          >
            <div ref={termHostRef} className="pty-xterm-mount" />
            <pre className="sr-only" data-testid="pty-transcript-mirror">
              {plainTranscript}
            </pre>
          </div>
          {widthState.mode === 'desktop' && canScrollRight && (
            <div className="pty-stage-fade" aria-hidden="true" />
          )}
        </div>

        {widthState.mode === 'desktop' && hasHorizontalOverflow && (
          <div className="pty-swipe-hint" data-testid="pty-desktop-swipe-hint">
            <span>{t('pty.desktopSwipeHint')}</span>
          </div>
        )}
      </div>

      {/* High-Frequency-First Accessory Keybar + Collapsible IME Input Row (R2) */}
      <div className="pty-controls" data-testid="pty-controls">
        <div className="pty-keybar-wrap">
          <div className="pty-keybar" data-testid="pty-accessory-keybar">
            {PTY_ACCESSORY_KEY_ITEMS.map((item) => {
              if (item.modifier) {
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`key-pill ${ctrlArmed ? 'is-active' : ''}`}
                    disabled={!capabilities.canWritePty}
                    aria-pressed={ctrlArmed}
                    onClick={() => setCtrlArmed((c) => !c)}
                    data-testid={`pty-key-${item.id}`}
                  >
                    {item.label}
                  </button>
                );
              }
              const keyId = item.id as PtyAccessoryKey;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`key-pill ${ARROW_KEYS.has(item.id) ? 'key-pill--arrow' : ''} ${
                    pressedKey === item.id ? 'is-pressed' : ''
                  }`}
                  disabled={!capabilities.canWritePty}
                  onClick={() => void handleAccessoryPress(keyId)}
                  data-testid={`pty-key-${item.id}`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className={`key-pill key-pill--toggle ${inputExpanded ? 'is-expanded' : ''}`}
            onClick={() => setInputExpanded((prev) => !prev)}
            aria-expanded={inputExpanded}
            aria-label={inputExpanded ? t('pty.inputHide') : t('pty.inputShow')}
            title={inputExpanded ? t('pty.inputHide') : t('pty.inputShow')}
            data-testid="pty-input-toggle"
          >
            <IconKeyboard size={15} />
          </button>
        </div>

        {inputExpanded && (
          <div className="pty-input-row" data-testid="pty-input-row">
            <input
              type="text"
              className="field__input pty-input"
              value={commandInput}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              aria-label={t('pty.inputPlaceholder')}
              onChange={(e) => setCommandInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleSendCommand();
                }
              }}
              disabled={!capabilities.canWritePty}
              placeholder={ctrlArmed ? t('pty.ctrlStickyOn') : t('pty.inputPlaceholder')}
              data-testid="pty-command-input"
            />
            <button
              type="button"
              className="btn btn--sm btn--primary"
              disabled={!capabilities.canWritePty || sending}
              onClick={() => void handleSendCommand()}
              data-testid="pty-send-btn"
            >
              {t('pty.sendLine')}
            </button>
          </div>
        )}
      </div>

      {/* Same-Host Active Session Quick Switcher Sheet (R1) */}
      <MobileSheet
        open={switcherOpen}
        onClose={() => setSwitcherOpen(false)}
        testId="session-switcher-sheet"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('session.switchTitle')}</h3>
            {hostName && (
              <span className="meta-text" data-testid="session-switcher-host">
                {hostName}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setSwitcherOpen(false)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          <div className="switcher-list">
            {switcherList.map((item) => {
              const isCurrent = item.kind === 'pty' && item.id === session.id;
              return (
                <button
                  key={`${item.kind}-${item.id}`}
                  type="button"
                  className={`switcher-item ${isCurrent ? 'is-current' : ''}`}
                  onClick={() => {
                    setSwitcherOpen(false);
                    if (!isCurrent && onSwitchSession) {
                      onSwitchSession(item.kind, item.id);
                    }
                  }}
                  data-testid={`session-switch-item-${item.kind}-${item.id}`}
                >
                  <div className="switcher-item__main">
                    <div className="switcher-item__top">
                      <span
                        className={`kind-tag ${
                          item.kind === 'acp' ? 'kind-tag--acp' : 'kind-tag--pty'
                        }`}
                      >
                        {item.kind === 'acp' ? 'ACP' : 'PTY'}
                      </span>
                      <span className="switcher-item__title">{item.title}</span>
                    </div>
                    <div className="meta-text">
                      {item.toolName} · {item.statusLabel}
                    </div>
                  </div>
                  <div className="switcher-item__right">
                    {isCurrent ? (
                      <span className="pill pill--accent">{t('session.switchCurrent')}</span>
                    ) : (
                      <span
                        className={`status-dot status-dot--${
                          item.needsAttention ? 'warn' : item.running ? 'ok' : 'off'
                        }`}
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
          {switcherList.length <= 1 && (
            <div className="meta-text" style={{ textAlign: 'center', paddingTop: 4 }}>
              {t('session.switchEmpty')}
            </div>
          )}
        </div>
      </MobileSheet>

      {/* Terminal Width, Font Size, Copy & Theme Sheet (R1 / R2) */}
      <MobileSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        testId="pty-settings-menu"
      >
        <div className="sheet__header">
          <div className="sheet__title-group">
            <h3 className="sheet__title">{t('pty.widthSettings')}</h3>
            {hostName && (
              <span className="meta-text" data-testid="session-menu-host">
                {hostName}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn--xs btn--ghost"
            onClick={() => setMenuOpen(false)}
          >
            {t('common.close')}
          </button>
        </div>
        <div className="sheet__body">
          <div className="settings-group card">
            <div className="settings-row settings-row--stacked">
              <div className="settings-row__head">
                <span className="settings-row__label">{ownerBadgeText}</span>
              </div>
              <div className="pty-width-capsule pty-width-capsule--full" data-testid="pty-width-bar">
                <button
                  type="button"
                  className={`pty-width-capsule__btn ${widthState.mode === 'desktop' ? 'is-active' : ''}`}
                  disabled={
                    switchingWidth || !capabilities.canTakePtyWidth || widthState.mode === 'desktop'
                  }
                  onClick={() => void handleSetWidthMode(false)}
                  data-testid="pty-width-desktop-btn"
                >
                  {t('pty.widthDesktop')}
                </button>
                <button
                  type="button"
                  className={`pty-width-capsule__btn ${widthState.mode === 'mobile' ? 'is-active' : ''}`}
                  disabled={
                    switchingWidth || !capabilities.canTakePtyWidth || widthState.ownedByThisDevice
                  }
                  onClick={() => void handleSetWidthMode(true)}
                  data-testid="pty-width-mobile-btn"
                >
                  {t('pty.widthMobile')}
                </button>
              </div>
            </div>

            <div className="settings-row">
              <span className="settings-row__label">
                {t('pty.fontSize')} ({fontSize}px)
              </span>
              <div className="pty-zoom-group">
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  onClick={() => handleFontChange(-1)}
                  aria-label="Zoom out"
                  data-testid="pty-zoom-out"
                >
                  A-
                </button>
                <button
                  type="button"
                  className="btn btn--xs btn--secondary"
                  onClick={() => handleFontChange(1)}
                  aria-label="Zoom in"
                  data-testid="pty-zoom-in"
                >
                  A+
                </button>
              </div>
            </div>

            <div className="settings-row">
              <span className="settings-row__label">{t('common.theme')}</span>
              <button
                type="button"
                className="btn btn--xs btn--secondary"
                onClick={cycleTheme}
                data-testid="session-theme-toggle"
              >
                {themePreference === 'dark' ? (
                  <IconMoon size={14} />
                ) : themePreference === 'light' ? (
                  <IconSun size={14} />
                ) : (
                  <IconAutoTheme size={14} />
                )}
                <span>{t(`theme.${themePreference}`)}</span>
              </button>
            </div>
          </div>

          <button
            type="button"
            className="btn btn--secondary btn--block"
            onClick={() => {
              setMenuOpen(false);
              void handleCopy();
            }}
            data-testid="pty-copy-btn"
          >
            <IconCopy size={15} />
            <span>{t('pty.copyOutput')}</span>
          </button>
        </div>
      </MobileSheet>
    </div>
  );
}
