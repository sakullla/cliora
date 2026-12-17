import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import type { TerminalScrollSpeed } from '../../lib/terminalPreferences';
import type { CompanionTerminalSnapshot, WorkbenchExit, WorkbenchOutput } from '../../types/launch';
import { formatTerminalContextContent, ACP_CONTEXT_TERMINAL_MAX_BYTES } from './acp/composerModel';
import { PendingTerminalOutput, type OutputChunk } from './pendingOutput';
import { encodeBase64, ptyBytes, SessionTerminal, type ShortcutAction, type TerminalBridge, type TerminalHandle } from './SessionTerminal';
import type { TerminalTheme } from './terminalTheme';
import styles from './CompanionTerminalDrawer.module.css';

const HEIGHT_KEY = 'cliora:companion-terminal-height';
const MIN_HEIGHT = 140;
const MAX_HEIGHT = 520;
const DEFAULT_HEIGHT = 220;

function readStoredHeight(): number {
  try {
    const raw = Number(localStorage.getItem(HEIGHT_KEY));
    if (Number.isFinite(raw) && raw >= MIN_HEIGHT && raw <= MAX_HEIGHT) return raw;
  } catch { /* ignore */ }
  return DEFAULT_HEIGHT;
}

function writeStoredHeight(height: number) {
  try { localStorage.setItem(HEIGHT_KEY, String(Math.round(height))); } catch { /* ignore */ }
}

function shortShellName(shell: string, index: number): string {
  const base = shell.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.replace(/\.exe$/i, '') || 'shell';
  return index > 0 ? `${base} ${index + 1}` : base;
}

type Props = {
  ownerSessionId: string;
  open: boolean;
  isAcpOwner: boolean;
  fontSize: number;
  lineHeight: number;
  scrollSpeed: TerminalScrollSpeed;
  theme: TerminalTheme;
  cursorBlink: boolean;
  onClose: () => void;
  onShortcut?: (action: ShortcutAction) => void;
  onFillAcpDraft?: (text: string) => void;
  onRegisterCompanionId?: (ownerId: string, terminalId: string, present: boolean) => void;
};

export function CompanionTerminalDrawer({
  ownerSessionId,
  open,
  isAcpOwner,
  fontSize,
  lineHeight,
  scrollSpeed,
  theme,
  cursorBlink,
  onClose,
  onShortcut,
  onFillAcpDraft,
  onRegisterCompanionId,
}: Props) {
  const { t } = useTranslation();
  const [terminals, setTerminals] = useState<CompanionTerminalSnapshot[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [height, setHeight] = useState<number>(readStoredHeight);
  const [hasSelection, setHasSelection] = useState(false);

  const writers = useRef<Map<string, (chunk: OutputChunk) => void>>(new Map());
  const pending = useRef(new PendingTerminalOutput());
  const handles = useRef<Map<string, TerminalHandle>>(new Map());
  const displayedIdsRef = useRef<Set<string>>(new Set());
  const activeOwnerRef = useRef<string>(ownerSessionId);
  activeOwnerRef.current = ownerSessionId;
  const openingOwnerRef = useRef<string | null>(null);
  const onShortcutRef = useRef(onShortcut);
  onShortcutRef.current = onShortcut;
  const onRegisterRef = useRef(onRegisterCompanionId);
  onRegisterRef.current = onRegisterCompanionId;

  const bridge = useRef<TerminalBridge>({
    writeError: (err) => setError(formatFailure(err, t('sessions.writeFailed'), '')),
    linkError: (err) => setError(formatFailure(err, t('sessions.openLinkFailed'), '')),
    // Strictly isolated: companion PTYs never raise attention/unread/bell/title on main rail.
    bell: () => {},
    title: () => {},
    outputActive: () => {},
    semantics: () => {},
    command: () => {},
    outputWritten: () => {},
    shortcut: (action) => onShortcutRef.current?.(action),
    canSwitch: () => false,
    scrolled: () => {},
    copied: () => {},
    linkHintHost: () => null,
    grid: () => {},
    directory: () => {},
  });

  // Register listed companion PTYs under their owner without unregistering still-running
  // companion PTYs belonging to other owners (they stay isolated in SessionWorkbench until closed).
  const registerDisplayedIds = useCallback((ownerId: string, rows: readonly CompanionTerminalSnapshot[]) => {
    const nextIds = new Set(rows.map((item) => item.id));
    for (const id of nextIds) {
      onRegisterRef.current?.(ownerId, id, true);
    }
    displayedIdsRef.current = nextIds;
  }, []);

  useEffect(() => {
    return () => {
      displayedIdsRef.current.clear();
      pending.current.clear();
    };
  }, []);

  // Listen to PTY output/exit events ONLY while this drawer is open or owns active companion PTYs.
  const hasActiveTabs = terminals.length > 0;
  useEffect(() => {
    if (!nativeAvailable || (!open && !hasActiveTabs)) return;
    let alive = true;
    const stops: Array<() => void> = [];
    void listen<WorkbenchOutput>('cliora:session-output', (event) => {
      if (!alive || !event.payload?.sessionId) return;
      const id = event.payload.sessionId;
      if (!displayedIdsRef.current.has(id)) return;
      const chunk: OutputChunk = {
        data: event.payload.dataBase64,
        offset: typeof event.payload.offset === 'number' ? event.payload.offset : undefined,
      };
      const write = writers.current.get(id);
      if (write) write(chunk);
      else pending.current.push(id, chunk);
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});

    void listen<WorkbenchExit>('cliora:session-exit', (event) => {
      if (!alive || !event.payload?.sessionId) return;
      const id = event.payload.sessionId;
      if (!displayedIdsRef.current.has(id)) return;
      setTerminals((current) => current.map((item) => (
        item.id === id ? { ...item, running: false, exitCode: event.payload.exitCode ?? null } : item
      )));
    }).then((stop) => { if (alive) stops.push(stop); else stop(); }).catch(() => {});

    return () => {
      alive = false;
      stops.forEach((stop) => { void Promise.resolve(stop()).catch(() => {}); });
    };
  }, [open, hasActiveTabs]);

  const createTab = useCallback(async (ownerId: string) => {
    if (!nativeAvailable) return;
    setLoading(true);
    setError('');
    try {
      const created = await native.openCompanionTerminal(ownerId);
      if (!created?.id) return;
      // Always register under its true ownerId synchronously so early PTY output stays isolated
      // even if the user switched to another session while openCompanionTerminal was in flight.
      onRegisterRef.current?.(ownerId, created.id, true);
      if (activeOwnerRef.current !== ownerId) return;
      displayedIdsRef.current.add(created.id);
      setTerminals((current) => {
        if (current.some((item) => item.id === created.id)) return current;
        return [...current, created];
      });
      setActiveId(created.id);
    } catch (err) {
      if (activeOwnerRef.current === ownerId) {
        setError(formatFailure(err, t('sessions.launchFailed'), ''));
      }
    } finally {
      if (activeOwnerRef.current === ownerId) {
        setLoading(false);
      }
    }
  }, [t]);

  // Load existing companion terminals for ownerSessionId; auto-open one when drawer opens empty.
  useEffect(() => {
    if (!open || !nativeAvailable || !ownerSessionId) return;
    let alive = true;
    const targetOwner = ownerSessionId;
    displayedIdsRef.current.clear();
    setTerminals([]);
    setActiveId(null);
    setError('');
    setLoading(true);
    void native.listCompanionTerminals(targetOwner).then(async (listed) => {
      if (!alive || activeOwnerRef.current !== targetOwner) return;
      const rows = Array.isArray(listed) ? listed : [];
      registerDisplayedIds(targetOwner, rows);
      setTerminals(rows);
      if (rows.length > 0) {
        setActiveId((prev) => (prev && rows.some((item) => item.id === prev) ? prev : rows[0].id));
        setLoading(false);
        return;
      }
      if (openingOwnerRef.current === targetOwner) {
        setLoading(false);
        return;
      }
      openingOwnerRef.current = targetOwner;
      try {
        await createTab(targetOwner);
      } finally {
        if (openingOwnerRef.current === targetOwner) openingOwnerRef.current = null;
      }
    }).catch((err) => {
      if (alive && activeOwnerRef.current === targetOwner) {
        setError(formatFailure(err, t('sessions.listFailed'), ''));
        setLoading(false);
      }
    });
    return () => { alive = false; };
  }, [open, ownerSessionId, registerDisplayedIds, createTab, t]);

  // Keep selection button state fresh when user selects text inside the companion terminal.
  useEffect(() => {
    if (!open || !activeId) {
      setHasSelection(false);
      return;
    }
    const update = () => {
      setHasSelection(Boolean(handles.current.get(activeId)?.hasSelection()));
    };
    document.addEventListener('selectionchange', update);
    const timer = window.setInterval(update, 400);
    return () => {
      document.removeEventListener('selectionchange', update);
      window.clearInterval(timer);
    };
  }, [open, activeId]);

  useEffect(() => {
    if (!statusNote) return;
    const timer = window.setTimeout(() => setStatusNote(''), 2600);
    return () => window.clearTimeout(timer);
  }, [statusNote]);

  const closeTab = async (terminalId: string) => {
    const tabOwner = terminals.find((item) => item.id === terminalId)?.ownerSessionId ?? activeOwnerRef.current;
    setError('');
    try {
      await native.closeCompanionTerminal(terminalId);
      handles.current.delete(terminalId);
      writers.current.delete(terminalId);
      onRegisterRef.current?.(tabOwner, terminalId, false);
      displayedIdsRef.current.delete(terminalId);
      setTerminals((current) => {
        const next = current.filter((item) => item.id !== terminalId);
        setActiveId((prev) => (prev === terminalId ? (next[0]?.id ?? null) : prev));
        return next;
      });
    } catch (err) {
      setError(formatFailure(err, t('sessions.closeFailed'), ''));
    }
  };

  const interruptActive = () => {
    if (!activeId) return;
    const dataBase64 = encodeBase64(ptyBytes('\x03', false));
    void native.writeWorkbenchSession(activeId, dataBase64).catch((err) => {
      setError(formatFailure(err, t('sessions.writeFailed'), ''));
    });
  };

  const clearActive = () => {
    if (!activeId) return;
    handles.current.get(activeId)?.clear();
    handles.current.get(activeId)?.focus();
  };

  const sendToChat = (mode: 'selection' | 'failure') => {
    if (!activeId || !onFillAcpDraft) return;
    const handle = handles.current.get(activeId);
    const activeTab = terminals.find((item) => item.id === activeId);
    if (!handle) return;
    let rawText = '';
    let exitCode: number | null = null;
    if (mode === 'selection') {
      rawText = handle.getSelection().trim();
    } else {
      const recent = handle.getRecentFailureOutput();
      rawText = recent.text.trim();
      exitCode = recent.exitCode;
    }
    if (!rawText) {
      setStatusNote(t('sessions.companionNoOutput'));
      return;
    }
    const formatted = formatTerminalContextContent({
      command: activeTab ? shortShellName(activeTab.shell, 0) : 'shell',
      output: rawText,
      exitStatus: exitCode != null ? { exitCode, signal: null } : null,
    }, ACP_CONTEXT_TERMINAL_MAX_BYTES);
    const block = `\`\`\`text\n${formatted.content}\n\`\`\``;
    onFillAcpDraft(block);
    setStatusNote(t('sessions.companionDraftFilled'));
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = height;
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, startHeight + (startY - moveEvent.clientY)));
      setHeight(next);
    };
    const onUp = (upEvent: PointerEvent) => {
      const next = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, startHeight + (startY - upEvent.clientY)));
      setHeight(next);
      writeStoredHeight(next);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  if (!open) return null;

  const activeTerminal = terminals.find((item) => item.id === activeId) ?? null;

  return (
    <section
      className={styles.drawer}
      style={{ height: `${height}px` }}
      aria-label={t('sessions.companionTitle')}
      data-companion-drawer=""
      data-owner-session={ownerSessionId}
    >
      <div
        className={styles.resizeHandle}
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('sessions.companionResizeLabel')}
        onPointerDown={startResize}
      />
      <header className={styles.header}>
        <div className={styles.tabs} role="tablist" aria-label={t('sessions.companionTitle')}>
          <span className={styles.titleBadge}>
            <Icon name="terminal" size={12} />
            <span>{t('sessions.companionTitle')}</span>
          </span>
          {terminals.map((term, index) => {
            const selected = term.id === activeId;
            return (
              <div key={term.id} className={styles.tabWrap} data-selected={selected || undefined}>
                <button
                  type="button"
                  role="tab"
                  className={styles.tabBtn}
                  aria-selected={selected}
                  data-companion-tab={term.id}
                  onClick={() => setActiveId(term.id)}
                >
                  <span className={styles.tabDot} data-running={term.running || undefined} aria-hidden="true" />
                  <span>{shortShellName(term.shell, index)}</span>
                  {!term.running && term.exitCode != null && <em className={styles.tabExit}>({term.exitCode})</em>}
                </button>
                <button
                  type="button"
                  className={styles.tabClose}
                  aria-label={t('sessions.companionCloseTab')}
                  title={t('sessions.companionCloseTab')}
                  onClick={() => void closeTab(term.id)}
                >
                  <Icon name="close" size={10} />
                </button>
              </div>
            );
          })}
          <IconButton
            size="sm"
            className={styles.newTabBtn}
            data-companion-new=""
            disabled={loading}
            aria-label={t('sessions.companionNewTab')}
            title={t('sessions.companionNewTab')}
            icon={<Icon name="plus" size={12} />}
            onClick={() => void createTab(ownerSessionId)}
          />
        </div>

        <div className={styles.actions}>
          {statusNote && <span className={styles.statusNote} role="status">{statusNote}</span>}
          {isAcpOwner && onFillAcpDraft && activeTerminal && (
            <>
              {hasSelection && (
                <Button
                  size="sm"
                  variant="ghost"
                  className={styles.actionBtn}
                  data-companion-send="selection"
                  icon={<Icon name="quote" size={12} />}
                  onClick={() => sendToChat('selection')}
                >
                  {t('sessions.companionSendSelection')}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className={styles.actionBtn}
                data-companion-send="failure"
                icon={<Icon name="arrowUp" size={12} />}
                onClick={() => sendToChat('failure')}
              >
                {t('sessions.companionSendFailure')}
              </Button>
            </>
          )}
          {activeTerminal && (
            <>
              <IconButton
                size="sm"
                data-companion-interrupt=""
                disabled={!activeTerminal.running}
                aria-label={t('sessions.companionInterrupt')}
                title={t('sessions.companionInterrupt')}
                icon={<Icon name="ban" size={12} />}
                onClick={interruptActive}
              />
              <IconButton
                size="sm"
                data-companion-clear=""
                aria-label={t('sessions.companionClear')}
                title={t('sessions.companionClear')}
                icon={<Icon name="trash" size={12} />}
                onClick={clearActive}
              />
            </>
          )}
          <IconButton
            size="sm"
            data-companion-close=""
            aria-label={t('common.dialog.close')}
            title={`${t('common.dialog.close')} (Ctrl+\`)`}
            icon={<Icon name="close" size={13} />}
            onClick={onClose}
          />
        </div>
      </header>

      {error && (
        <div className={styles.errorBar} role="alert">
          <Icon name="alert" size={13} />
          <span>{error}</span>
        </div>
      )}

      <div className={styles.viewport}>
        {terminals.length === 0 ? (
          <div className={styles.empty}>
            <p>{t('sessions.companionEmpty')}</p>
            <Button
              size="sm"
              variant="secondary"
              disabled={loading}
              icon={<Icon name="plus" size={13} />}
              onClick={() => void createTab(ownerSessionId)}
            >
              {t('sessions.companionOpenAction')}
            </Button>
          </div>
        ) : (
          terminals.map((term) => (
            <div key={term.id} className={styles.pane} hidden={term.id !== activeId}>
              <SessionTerminal
                sessionId={term.id}
                toolId="shell"
                label={t('sessions.companionTitle')}
                active={open && term.id === activeId}
                focused={open && term.id === activeId}
                backgroundScrollback={1000}
                running={term.running}
                startedAt={term.startedAt}
                fontSize={Math.max(12, fontSize - 1)}
                lineHeight={lineHeight}
                scrollSpeed={scrollSpeed}
                theme={theme}
                cursorBlink={cursorBlink}
                writers={writers}
                pending={pending}
                handles={handles}
                bridge={bridge}
              />
            </div>
          ))
        )}
      </div>
    </section>
  );
}
