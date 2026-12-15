import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { contrastFloor, terminalTheme } from '@cliora/features/sessions/terminalTheme';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  buildPtyAccessorySequence,
  computeMobilePtyDimensions,
  decodeBase64Bytes,
  encodeUtf8Base64,
  getPtyWidthMode,
  ptyBytesPastEnd,
  shouldSendPtyResize,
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
import { useMobileTheme } from './MobileThemeProvider';

type PtyLiveChunk = { seq: number; offset: number; dataBase64: string };

type PtySessionViewProps = {
  session: WorkbenchSession;
  grid: PtyGridState | null;
  deviceId: string | null;
  permission: DevicePermission | null | undefined;
  capabilities: CapabilitySet;
  liveOutputChunks: PtyLiveChunk[];
  reconnectReplay?: { seq: number; replay: PtyReplayPayload } | null;
  onGridUpdated: (grid: PtyGridState) => void;
  onBack: () => void;
  onRelaunch: () => void;
  onToast: (message: string) => void;
};

const ACCESSORY_KEYS: Array<{ id: PtyAccessoryKey; label: string }> = [
  { id: 'esc', label: 'Esc' },
  { id: 'tab', label: 'Tab' },
  { id: 'ctrl_c', label: 'Ctrl+C' },
  { id: 'ctrl_d', label: 'Ctrl+D' },
  { id: 'up', label: '↑' },
  { id: 'down', label: '↓' },
  { id: 'left', label: '←' },
  { id: 'right', label: '→' },
  { id: 'enter', label: 'Enter' },
  { id: 'clear', label: 'Clear' },
];

export function PtySessionView({
  session,
  grid,
  deviceId,
  permission,
  capabilities,
  liveOutputChunks,
  reconnectReplay,
  onGridUpdated,
  onBack,
  onRelaunch,
  onToast,
}: PtySessionViewProps) {
  const { t } = useMobileI18n();
  const { resolvedTheme } = useMobileTheme();
  const [fontSize, setFontSize] = useState(12);
  const [truncated, setTruncated] = useState(false);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [pressedKey, setPressedKey] = useState<string | null>(null);
  const [commandInput, setCommandInput] = useState('');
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
      termRef.current?.write(text);
    }
    if (resetFirst) {
      setPlainTranscript(text.slice(-32000));
    } else if (text) {
      setPlainTranscript((prev) => (prev + text).slice(-32000));
    }
  }, []);

  const applyLiveChunkList = useCallback(
    (chunks: readonly PtyLiveChunk[]) => {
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
    },
    [],
  );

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
    termRef.current = term;
    decoderRef.current = new TextDecoder('utf-8', { fatal: false });
    streamEndOffsetRef.current = null;
    replayReadyRef.current = false;
    pendingLiveRef.current = [];
    lastSeenChunkSeqRef.current = 0;
    lastAppliedReconnectSeqRef.current = reconnectReplay?.seq ?? 0;

    return () => {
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
  }, [fontSize, activeCols, activeRows]);

  // Load initial replay snapshot; buffer any live chunks arriving before replay completes
  useEffect(() => {
    let cancelled = false;
    replayReadyRef.current = false;
    pendingLiveRef.current = [];
    setError(null);
    setTruncated(false);
    setPlainTranscript('');

    remoteRpc
      .ptyReplay(session.id, null)
      .then((replay) => {
        if (cancelled) return;
        applyReplayPayload(replay, true);
        replayReadyRef.current = true;
        if (pendingLiveRef.current.length > 0) {
          const queued = pendingLiveRef.current;
          pendingLiveRef.current = [];
          applyLiveChunkList(queued);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          replayReadyRef.current = true;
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
      if (!capabilities.canWritePty) return;
      setError(null);
      try {
        await remoteRpc.ptyWriteInput(session.id, encodeUtf8Base64(sequence));
      } catch (err) {
        setError(normalizeCommandError(err).message);
      }
    },
    [capabilities.canWritePty, session.id],
  );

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
    if (!capabilities.canWritePty) return;
    if (!commandInput) {
      await sendRawSequence('\r');
      return;
    }
    let payload = commandInput;
    if (ctrlArmed && commandInput.length === 1) {
      payload = buildPtyAccessorySequence(commandInput, true);
      setCtrlArmed(false);
    } else {
      payload = `${commandInput}\r`;
    }
    setCommandInput('');
    await sendRawSequence(payload);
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

  const handleFontChange = async (delta: number) => {
    const nextFont = Math.max(9, Math.min(18, fontSize + delta));
    setFontSize(nextFont);
    if (shouldSendPtyResize(grid, deviceId, permission)) {
      const stageRect = stageRef.current?.getBoundingClientRect();
      const dims = computeMobilePtyDimensions(
        stageRect?.width ?? 360,
        stageRect?.height ?? 360,
        nextFont,
      );
      try {
        const updated = await remoteRpc.ptyResize(session.id, dims.cols, dims.rows);
        onGridUpdated(updated);
      } catch {
        // non-fatal resize failure
      }
    }
  };

  const handleCopy = async () => {
    if (!plainTranscript) {
      onToast(t('pty.copyEmpty'));
      return;
    }
    const ok = await copyTextToClipboard(plainTranscript);
    onToast(ok ? t('common.copied') : t('common.copyFailed'));
  };

  const ownerBadgeText =
    widthState.ownerLabel === 'desktop'
      ? t('pty.ownerDesktop', { cols: activeCols, rows: activeRows })
      : widthState.ownerLabel === 'this_mobile'
        ? t('pty.ownerThisMobile', { cols: activeCols, rows: activeRows })
        : t('pty.ownerOtherMobile', { cols: activeCols, rows: activeRows });

  const title = session.directory.split('/').pop() || session.id;

  return (
    <div className="session-screen" data-testid="pty-session-view">
      {/* Header */}
      <div className="session-header">
        <div className="session-header__row">
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={onBack}
            data-testid="session-back-btn"
          >
            ← {t('common.back')}
          </button>
          <div className="session-header__title-wrap">
            <div className="session-header__title">{title}</div>
            <div className="session-header__sub">
              {session.toolId} · {session.running ? t('wb.state.running') : t('wb.state.exited')}
            </div>
          </div>
          <div className="pty-zoom-group">
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => handleFontChange(-1)}
              aria-label="Zoom out"
              data-testid="pty-zoom-out"
            >
              A-
            </button>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={() => handleFontChange(1)}
              aria-label="Zoom in"
              data-testid="pty-zoom-in"
            >
              A+
            </button>
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              onClick={handleCopy}
              data-testid="pty-copy-btn"
            >
              {t('common.copy')}
            </button>
          </div>
        </div>

        {/* Explicit Desktop vs Mobile Width-Mode Bar (R6) */}
        <div className="pty-width-bar" data-testid="pty-width-bar">
          <span
            className={`pill ${widthState.mode === 'mobile' ? 'pill--accent' : 'pill--neutral'}`}
            data-testid="pty-width-owner-badge"
            data-width-mode={widthState.mode}
          >
            {ownerBadgeText}
          </span>
          <div className="pty-width-capsule">
            <button
              type="button"
              className={`pty-width-capsule__btn ${widthState.mode === 'desktop' ? 'is-active' : ''}`}
              disabled={switchingWidth || !capabilities.canTakePtyWidth || widthState.mode === 'desktop'}
              onClick={() => handleSetWidthMode(false)}
              data-testid="pty-width-desktop-btn"
            >
              {t('pty.widthDesktop')}
            </button>
            <button
              type="button"
              className={`pty-width-capsule__btn ${widthState.mode === 'mobile' ? 'is-active' : ''}`}
              disabled={switchingWidth || !capabilities.canTakePtyWidth || widthState.ownedByThisDevice}
              onClick={() => handleSetWidthMode(true)}
              data-testid="pty-width-mobile-btn"
            >
              {t('pty.widthMobile')}
            </button>
          </div>
        </div>
      </div>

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

        <div
          ref={stageRef}
          className="pty-stage"
          data-testid="pty-terminal-stage"
          data-width-mode={widthState.mode}
        >
          <div ref={termHostRef} className="pty-xterm-mount" />
          <pre className="sr-only" data-testid="pty-transcript-mirror">
            {plainTranscript}
          </pre>
        </div>
      </div>

      {/* Accessory Keybar + Soft-Keyboard Input (R6) */}
      <div className="pty-controls" data-testid="pty-controls">
        <div className="pty-keybar" data-testid="pty-accessory-keybar">
          <button
            type="button"
            className={`key-pill ${ctrlArmed ? 'is-active' : ''}`}
            disabled={!capabilities.canWritePty}
            onClick={() => setCtrlArmed((c) => !c)}
            data-testid="pty-key-ctrl"
          >
            Ctrl
          </button>
          {ACCESSORY_KEYS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`key-pill ${pressedKey === item.id ? 'is-pressed' : ''}`}
              disabled={!capabilities.canWritePty}
              onClick={() => handleAccessoryPress(item.id)}
              data-testid={`pty-key-${item.id}`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="pty-input-row">
          <input
            type="text"
            className="field__input"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleSendCommand();
              }
            }}
            disabled={!capabilities.canWritePty}
            placeholder={t('pty.inputPlaceholder')}
            data-testid="pty-command-input"
          />
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={!capabilities.canWritePty}
            onClick={handleSendCommand}
            data-testid="pty-send-btn"
          >
            {t('pty.sendLine')}
          </button>
        </div>
      </div>
    </div>
  );
}
