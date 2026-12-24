import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { acpIsLive, acpTurnActive } from '@cliora/features/sessions/acpSession';
import { acpSettings } from '@cliora/features/sessions/acp/composerModel';
import type { TurnAction } from '@cliora/lib/acpSendPolicy';
import { ACP_LEGACY_MODEL_CONFIG } from '@cliora/types/acp';
import { useStickyScroll } from '../hooks/useStickyScroll';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import type { AcpHistoryPagination } from '../lib/mobileSessionStore';
import {
  evaluatePermissionProfileSwitch,
  extractDirectoryBasename,
  formatShortSessionId,
  formatToolDisplayName,
  latestReply,
  resolveSessionPermissionProfile,
  unreadReplies,
  type AdapterCatalogLookupInput,
  type CapabilitySet,
  type PermissionProfileValue,
  type ReadingAnchor,
} from '../models/companionModels';
import { composerDraft, sendRejected } from '../models/composerDraft';
import type {
  AcpSessionSnapshot,
  ConnectionStatus,
  RemoteAcpAttachment,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import { ApprovalDock } from './ApprovalDock';
import { BottomSheet } from './BottomSheet';
import { ChangesScreen } from './ChangesScreen';
import { ChatComposer, type DraftImageItem } from './ChatComposer';
import { ChatTimeline, type InspectedStep } from './ChatTimeline';
import {
  IconArchive,
  IconArrowDown,
  IconChevronLeft,
  IconEdit,
  IconFileDiff,
  IconLock,
  IconMinimize,
  IconMoreHorizontal,
  IconPause,
  IconPlay,
  IconRefresh,
  IconTrash,
} from './Icons';
import styles from './ChatScreen.module.css';

type ChatScreenProps = {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  connectionStatus: ConnectionStatus;
  secretNotices: readonly SecretApprovalReadonlyNotice[];
  capabilities: CapabilitySet;
  adapterCatalog?: AdapterCatalogLookupInput;
  diffBadgeCount: number;
  worktreeRefreshToken: number;
  historyPagination?: AcpHistoryPagination;
  readingPositions: Map<string, number>;
  readingAnchors: Map<string, ReadingAnchor>;
  onLoadEarlierHistory: (sessionId: string) => Promise<boolean>;
  onRefreshSnapshot: (sessionId: string, requireFresh?: boolean) => Promise<AcpSessionSnapshot | null>;
  onApplySnapshot: (snapshot: AcpSessionSnapshot) => void;
  onSessionClosed: (sessionId: string) => void;
  onRetryConnect: () => void;
  onBack: () => void;
  onToast: (message: string) => void;
};

type ActiveSheet = null | 'menu' | 'config' | 'queue' | 'step';

export function ChatScreen({
  hostId,
  snapshot,
  connectionStatus,
  secretNotices,
  capabilities,
  adapterCatalog,
  diffBadgeCount,
  worktreeRefreshToken,
  historyPagination,
  readingPositions,
  readingAnchors,
  onLoadEarlierHistory,
  onRefreshSnapshot,
  onApplySnapshot,
  onSessionClosed,
  onRetryConnect,
  onBack,
  onToast,
}: ChatScreenProps) {
  const { t } = useMobileI18n();
  const hostKey = hostId || 'default';
  const readingKey = `${hostKey}\0${snapshot.id}`;

  const [changesOpen, setChangesOpen] = useState(false);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>(null);
  const [inspectedStep, setInspectedStep] = useState<InspectedStep | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  // Session menu inline states (zero nested sheets!)
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [menuBusy, setMenuBusy] = useState(false);

  // Composer draft store
  const draftStore = composerDraft(hostKey, snapshot.id);
  const draft = useSyncExternalStore(draftStore.subscribe, draftStore.read);
  const [sending, setSending] = useState(false);
  const [stoppingSince, setStoppingSince] = useState<number | null>(null);

  // Back navigation & left-edge swipe-back (when no sheet or changes subview is open)
  useBackHandler(
    BACK_PRIORITY.SESSION,
    !changesOpen && activeSheet === null,
    () => {
      onBack();
      return true;
    },
    { swipeBack: true, id: `chat-${snapshot.id}` },
  );

  // Track stopping timestamp for 3s Force Stop unlock
  useEffect(() => {
    if (snapshot.state === 'stopping') {
      setStoppingSince((prev) => prev ?? Date.now());
    } else {
      setStoppingSince(null);
    }
  }, [snapshot.state]);

  // Content version string for sticky-bottom scroll tracking
  const lastItem = snapshot.timeline?.[snapshot.timeline.length - 1];
  const lastTextLen =
    lastItem && lastItem.kind === 'message' ? lastItem.text.length : 0;
  const contentVersion = `${snapshot.seq}:${snapshot.timeline?.length ?? 0}:${lastTextLen}`;

  const initialPos = readingPositions.get(readingKey) ?? null;
  const {
    scrollRef,
    pinnedToBottom,
    showJumpPill,
    scrollToBottom,
    capturePrependAnchor,
  } = useStickyScroll(snapshot.id, contentVersion, initialPos, (top) => {
    readingPositions.set(readingKey, top);
  });

  // Unread reply indicator when scrolled up reading history
  const anchorRef = useRef<ReadingAnchor | null>(readingAnchors.get(readingKey) ?? null);
  useEffect(() => {
    if (pinnedToBottom) {
      const latest = latestReply(snapshot.timeline ?? []);
      if (latest) {
        anchorRef.current = latest;
        readingAnchors.set(readingKey, latest);
      }
    }
  }, [pinnedToBottom, snapshot.timeline, readingKey, readingAnchors]);

  const unreadCount = useMemo(() => {
    if (pinnedToBottom) return 0;
    return unreadReplies(snapshot.timeline ?? [], anchorRef.current).length;
  }, [pinnedToBottom, snapshot.timeline]);

  const live = acpIsLive(snapshot);
  const turnActive = acpTurnActive(snapshot);
  const toolName = formatToolDisplayName(snapshot.toolId, adapterCatalog) || snapshot.toolId;
  const dirName = extractDirectoryBasename(
    snapshot.directory,
    formatShortSessionId(snapshot.id) || snapshot.id,
  );
  const title = snapshot.customTitle || snapshot.info?.title || dirName;

  const permProfile = resolveSessionPermissionProfile(snapshot);
  const configSettings = useMemo(
    () =>
      acpSettings(snapshot.config, ACP_LEGACY_MODEL_CONFIG, {
        mode: 'Mode',
        model: 'Model',
        thought: 'Thought',
      }),
    [snapshot.config],
  );

  const handleLoadEarlier = useCallback(async () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    capturePrependAnchor();
    try {
      await onLoadEarlierHistory(snapshot.id);
    } finally {
      setLoadingEarlier(false);
    }
  }, [loadingEarlier, capturePrependAnchor, onLoadEarlierHistory, snapshot.id]);

  const handleSend = useCallback(
    async (text: string, attachments: RemoteAcpAttachment[]) => {
      if (sending || !capabilities.canWriteSession) return;
      const sub = draftStore.begin(snapshot, false);
      if (!sub) return;
      setSending(true);
      try {
        await remoteRpc.acpSendPrompt(snapshot.id, text, attachments, hostId);
        draftStore.finish(sub, 'consume');
        scrollToBottom('smooth');
      } catch (err) {
        const norm = normalizeCommandError(err);
        draftStore.finish(sub, sendRejected(norm.code) ? 'release' : 'unknown');
        onToast(norm.message);
      } finally {
        setSending(false);
      }
    },
    [sending, capabilities.canWriteSession, draftStore, snapshot, hostId, scrollToBottom, onToast],
  );

  const handleQueueOrSteer = useCallback(
    async (text: string, attachments: RemoteAcpAttachment[], action?: TurnAction) => {
      if (sending || !capabilities.canWriteSession) return;
      const sub = draftStore.begin(snapshot, false);
      if (!sub) return;
      setSending(true);
      try {
        await remoteRpc.acpQueueAdd(snapshot.id, text, attachments, action, hostId);
        draftStore.finish(sub, 'consume');
      } catch (err) {
        const norm = normalizeCommandError(err);
        draftStore.finish(sub, sendRejected(norm.code) ? 'release' : 'unknown');
        onToast(norm.message);
      } finally {
        setSending(false);
      }
    },
    [sending, capabilities.canWriteSession, draftStore, snapshot, hostId, onToast],
  );

  const handleStop = useCallback(async () => {
    try {
      await remoteRpc.acpStopTurn(snapshot.id);
      setStoppingSince((prev) => prev ?? Date.now());
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  }, [snapshot.id, onToast]);

  const handleForceStop = useCallback(async () => {
    try {
      await remoteRpc.acpForceStop(snapshot.id, snapshot.foreground?.actionTurnId ?? undefined);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  }, [snapshot.id, snapshot.foreground?.actionTurnId, onToast]);

  const handleRenameSubmit = async () => {
    const trimmed = renameDraft.trim();
    if (!trimmed || menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpRenameSession(snapshot.id, trimmed, hostId);
      await onRefreshSnapshot(snapshot.id, false);
      setRenaming(false);
      setActiveSheet(null);
      onToast(t('common.save'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleCompact = async () => {
    if (menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpCompact(snapshot.id, hostId);
      setActiveSheet(null);
      onToast(t('chat.compacting'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleSetPermissionProfile = async (target: PermissionProfileValue) => {
    const check = evaluatePermissionProfileSwitch({
      current: permProfile,
      target,
      capabilities,
      locked: Boolean(snapshot.permissionProfileLocked),
      autoApproveToggle: snapshot.autoApproveToggle,
    });
    if (!check.allowed) {
      onToast(t('wb.readonlyHint'));
      return;
    }
    if (target === permProfile || menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpSetPermissionProfile(snapshot.id, target, hostId);
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpSetArchived(snapshot.id, !snapshot.archived, hostId);
      await onRefreshSnapshot(snapshot.id, false);
      setActiveSheet(null);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleCloseSession = async () => {
    if (menuBusy) return;
    setMenuBusy(true);
    try {
      await remoteRpc.acpClose(snapshot.id);
      setConfirmClose(false);
      setActiveSheet(null);
      onSessionClosed(snapshot.id);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setMenuBusy(false);
    }
  };

  const handleChangeConfig = async (
    target: { kind: 'mode' } | { kind: 'config'; configId: string },
    value: string | boolean,
  ) => {
    try {
      if (target.kind === 'mode') {
        await remoteRpc.acpSetMode(snapshot.id, String(value));
      } else {
        await remoteRpc.acpSetConfig(snapshot.id, target.configId, value);
      }
      await onRefreshSnapshot(snapshot.id, false);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  };

  const handleEndedRecovery = async (action: 'resume' | 'reconnect') => {
    try {
      const updated =
        action === 'resume'
          ? await remoteRpc.acpResumeSession(snapshot.id)
          : await remoteRpc.acpReconnect(snapshot.id);
      onApplySnapshot(updated);
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    }
  };

  if (changesOpen) {
    return (
      <ChangesScreen
        sessionId={snapshot.id}
        hostId={hostId}
        refreshToken={worktreeRefreshToken}
        onBack={() => setChangesOpen(false)}
      />
    );
  }

  return (
    <div className={styles.page} data-testid="chat-screen">
      {/* Immersive Chat Top Bar */}
      <header className={styles.header}>
        <button
          type="button"
          className={styles.iconBtn}
          onClick={onBack}
          aria-label={t('common.back')}
          data-testid="chat-back-btn"
        >
          <IconChevronLeft size={22} />
        </button>

        <div className={styles.titleWrap}>
          <div className={styles.title} data-testid="chat-title">{title}</div>
          <div className={styles.subtitle}>
            {turnActive && <span className={styles.liveDot} aria-hidden="true" />}
            <span>{toolName}</span>
            <span className={styles.sep}>·</span>
            <span className={styles.subDir}>{dirName}</span>
          </div>
        </div>

        <button
          type="button"
          className={styles.changesBtn}
          onClick={() => setChangesOpen(true)}
          aria-label={t('chat.changes')}
          data-testid="chat-changes-btn"
        >
          <IconFileDiff size={19} />
          {diffBadgeCount > 0 && (
            <span className={styles.changesBadge} data-testid="chat-changes-badge">
              {diffBadgeCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => {
            setRenaming(false);
            setConfirmClose(false);
            setRenameDraft(title);
            setActiveSheet('menu');
          }}
          aria-label={t('chat.menu')}
          data-testid="chat-menu-btn"
        >
          <IconMoreHorizontal size={20} />
        </button>
      </header>

      {/* Quiet inline status strips ONLY when needed */}
      {capabilities.isReadOnly && (
        <div className={styles.statusStrip} data-testid="chat-readonly-strip">
          <IconLock size={13} />
          <span>{t('chat.composerReadonly')}</span>
        </div>
      )}

      {!capabilities.isReadOnly && connectionStatus.state === 'host_offline' && (
        <div className={styles.statusStrip}>
          <span>{t('home.offlineRetry')}</span>
          <button
            type="button"
            className={styles.stripAction}
            onClick={onRetryConnect}
          >
            <IconRefresh size={12} />
            <span>{t('common.retry')}</span>
          </button>
        </div>
      )}

      {/* Scrollable Conversation Timeline */}
      <div className={styles.timelineHost}>
        <div ref={scrollRef} className={styles.timelineScroll} data-testid="chat-scroll-container">
          <ChatTimeline
            snapshot={snapshot}
            historyPagination={historyPagination}
            loadingEarlier={loadingEarlier}
            onLoadEarlier={() => void handleLoadEarlier()}
            onInspectStep={(step) => {
              setInspectedStep(step);
              setActiveSheet('step');
            }}
            onToast={onToast}
          />
        </div>

        {showJumpPill && (
          <button
            type="button"
            className={styles.jumpPill}
            onClick={() => scrollToBottom('smooth')}
            data-testid="chat-jump-bottom-btn"
          >
            <IconArrowDown size={14} />
            <span>
              {unreadCount > 0
                ? t('chat.unreadJump', { count: unreadCount })
                : t('chat.jumpBottom')}
            </span>
          </button>
        )}
      </div>

      {/* One-Tap Approval & Question Dock directly in Chat bottom dock */}
      <ApprovalDock
        hostId={hostId}
        snapshot={snapshot}
        secretNotices={secretNotices}
        capabilities={capabilities}
        onSettled={async () => {
          await onRefreshSnapshot(snapshot.id, false);
        }}
        onToast={onToast}
      />

      {/* Ended Session Recovery Strip or Clean Thumb-Friendly Composer */}
      {!live ? (
        <div className={styles.endedBar} data-testid="chat-ended-bar">
          <span className={styles.endedText}>{t('chat.composerEnded')}</span>
          {capabilities.canControl && (
            <div className={styles.endedActions}>
              {snapshot.agent?.sessionCapabilities?.resume && (
                <button
                  type="button"
                  className={styles.endedPrimaryBtn}
                  onClick={() => void handleEndedRecovery('resume')}
                >
                  {t('chat.endedResume')}
                </button>
              )}
              <button
                type="button"
                className={styles.endedSecondaryBtn}
                onClick={() => void handleEndedRecovery('reconnect')}
              >
                {t('chat.endedReconnect')}
              </button>
            </div>
          )}
        </div>
      ) : (
        <ChatComposer
          snapshot={snapshot}
          turnActive={turnActive}
          capabilities={capabilities}
          draftText={draft.text}
          draftImages={draft.images}
          sending={sending || Boolean(draft.sending)}
          stoppingSince={stoppingSince}
          onDraftTextChange={(next) => draftStore.setDraftText(next)}
          onAddImages={(added: DraftImageItem[]) =>
            draftStore.setDraftImages((prev) => [...prev, ...added])
          }
          onRemoveImage={(id) =>
            draftStore.setDraftImages((prev) => prev.filter((img) => img.id !== id))
          }
          onSend={handleSend}
          onQueueOrSteer={handleQueueOrSteer}
          onStop={handleStop}
          onForceStop={handleForceStop}
          onOpenConfigSheet={() => setActiveSheet('config')}
          onOpenQueueSheet={() => setActiveSheet('queue')}
          onToast={onToast}
        />
      )}

      {/* Compact Session '···' Sheet (ONLY 4 essential actions — zero nested sheets!) */}
      <BottomSheet
        open={activeSheet === 'menu'}
        onClose={() => setActiveSheet(null)}
        title={t('chat.menu')}
        testId="session-menu-sheet"
      >
        <div className={styles.menuStack}>
          {/* 1. Rename (inline inside sheet) */}
          {renaming ? (
            <div className={styles.inlineBox} data-testid="session-rename-box">
              <input
                type="text"
                className={styles.renameInput}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                placeholder={t('chat.renamePlaceholder')}
                autoFocus
                data-testid="session-rename-input"
              />
              <div className={styles.inlineBtns}>
                <button
                  type="button"
                  className={styles.sheetSecBtn}
                  onClick={() => setRenaming(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={styles.sheetPriBtn}
                  disabled={menuBusy || !renameDraft.trim()}
                  onClick={() => void handleRenameSubmit()}
                  data-testid="session-rename-save-btn"
                >
                  {t('common.save')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className={styles.menuRow}
              disabled={!capabilities.canManageSession}
              onClick={() => {
                setRenameDraft(title);
                setRenaming(true);
              }}
              data-testid="menu-action-rename"
            >
              <IconEdit size={18} />
              <span>{t('chat.rename')}</span>
            </button>
          )}

          {/* 2. Compact Context */}
          {live && (
            <button
              type="button"
              className={styles.menuRow}
              disabled={!capabilities.canManageSession || menuBusy}
              onClick={() => void handleCompact()}
              data-testid="menu-action-compact"
            >
              <IconMinimize size={18} />
              <span>{t('chat.compact')}</span>
            </button>
          )}

          {/* 3. Permission Mode (single unified 3-way selector, no duplicate autoApprove vs auto_yolo!) */}
          <div className={styles.permSection} data-testid="menu-permission-mode">
            <div className={styles.permLabel}>{t('chat.permissionMode')}</div>
            <div className={styles.permSegmented} role="radiogroup" aria-label={t('chat.permissionMode')}>
              {(['manual', 'workspace_safe', 'auto_yolo'] as PermissionProfileValue[]).map((mode) => {
                const check = evaluatePermissionProfileSwitch({
                  current: permProfile,
                  target: mode,
                  capabilities,
                  locked: Boolean(snapshot.permissionProfileLocked),
                  autoApproveToggle: snapshot.autoApproveToggle,
                });
                const label =
                  mode === 'manual'
                    ? t('chat.permManual')
                    : mode === 'workspace_safe'
                      ? t('chat.permWorkspace')
                      : t('chat.permAuto');
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={permProfile === mode}
                    disabled={menuBusy || (!check.allowed && permProfile !== mode)}
                    className={`${styles.permSegBtn} ${permProfile === mode ? styles.permSegActive : ''}`}
                    onClick={() => void handleSetPermissionProfile(mode)}
                    data-testid={`perm-mode-${mode}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. Archive / Close (inline 2-step confirmation) */}
          <button
            type="button"
            className={styles.menuRow}
            disabled={!capabilities.canManageSession || menuBusy}
            onClick={() => void handleToggleArchive()}
            data-testid="menu-action-archive"
          >
            <IconArchive size={18} />
            <span>{snapshot.archived ? t('chat.unarchive') : t('chat.archive')}</span>
          </button>

          {live && (
            confirmClose ? (
              <div className={styles.closeConfirmBox}>
                <div className={styles.closeConfirmText}>{t('chat.closeConfirm')}</div>
                <div className={styles.inlineBtns}>
                  <button
                    type="button"
                    className={styles.sheetSecBtn}
                    onClick={() => setConfirmClose(false)}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.sheetDangerBtn}
                    disabled={menuBusy}
                    onClick={() => void handleCloseSession()}
                    data-testid="menu-confirm-close-btn"
                  >
                    {t('chat.closeSession')}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className={`${styles.menuRow} ${styles.menuRowDanger}`}
                disabled={!capabilities.canManageSession || menuBusy}
                onClick={() => setConfirmClose(true)}
                data-testid="menu-action-close"
              >
                <IconTrash size={18} />
                <span>{t('chat.closeSession')}</span>
              </button>
            )
          )}
        </div>
      </BottomSheet>

      {/* Lightweight Model / Mode / Thought Bottom Sheet */}
      <BottomSheet
        open={activeSheet === 'config'}
        onClose={() => setActiveSheet(null)}
        title={t('chat.modelSettings')}
        testId="composer-config-sheet"
      >
        <div className={styles.configStack}>
          {configSettings.map((setting) => (
            <div key={setting.key} className={styles.configGroup}>
              <div className={styles.configGroupTitle}>{setting.name}</div>
              <div className={styles.configOptions}>
                {setting.type === 'boolean' ? (
                  <>
                    {[true, false].map((flag) => (
                      <button
                        key={String(flag)}
                        type="button"
                        className={`${styles.configOptBtn} ${setting.value === flag ? styles.configOptActive : ''}`}
                        disabled={!capabilities.canControl}
                        onClick={() => {
                          void handleChangeConfig(setting.target, flag);
                          setActiveSheet(null);
                        }}
                      >
                        {flag ? 'ON' : 'OFF'}
                      </button>
                    ))}
                  </>
                ) : (
                  setting.options.map((opt) => {
                    const active = opt.value === setting.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`${styles.configOptBtn} ${active ? styles.configOptActive : ''}`}
                        disabled={!capabilities.canControl}
                        onClick={() => {
                          void handleChangeConfig(setting.target, opt.value);
                          setActiveSheet(null);
                        }}
                        data-testid={`config-opt-${setting.key}-${opt.value}`}
                      >
                        {opt.name}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ))}
        </div>
      </BottomSheet>

      {/* Queue Sheet */}
      <BottomSheet
        open={activeSheet === 'queue'}
        onClose={() => setActiveSheet(null)}
        title={t('chat.queueTitle')}
        testId="chat-queue-sheet"
      >
        <div className={styles.queueStack}>
          {(snapshot.queue?.items ?? []).length === 0 ? (
            <div className={styles.emptyQueue}>{t('chat.queueEmpty')}</div>
          ) : (
            <>
              {capabilities.canWriteSession && (
                <button
                  type="button"
                  className={styles.queueToggleBtn}
                  onClick={() =>
                    void remoteRpc
                      .acpQueueSetPaused(snapshot.id, !snapshot.queue?.paused)
                      .catch((e) => onToast(normalizeCommandError(e).message))
                  }
                >
                  {snapshot.queue?.paused ? <IconPlay size={14} /> : <IconPause size={14} />}
                  <span>
                    {snapshot.queue?.paused ? t('chat.queueResume') : t('chat.queuePause')}
                  </span>
                </button>
              )}
              {(snapshot.queue?.items ?? []).map((item) => (
                <div key={item.id} className={styles.queueCard}>
                  <div className={styles.queueCardText}>{item.text}</div>
                  {capabilities.canWriteSession && (
                    <div className={styles.queueCardBtns}>
                      <button
                        type="button"
                        className={styles.sheetSecBtn}
                        onClick={() =>
                          void remoteRpc
                            .acpQueueSendNow(snapshot.id, item.id)
                            .catch((e) => onToast(normalizeCommandError(e).message))
                        }
                      >
                        {t('chat.queueSendNow')}
                      </button>
                      <button
                        type="button"
                        className={styles.sheetDangerGhost}
                        onClick={() =>
                          void remoteRpc
                            .acpQueueRemove(snapshot.id, item.id)
                            .catch((e) => onToast(normalizeCommandError(e).message))
                        }
                      >
                        {t('common.delete')}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      </BottomSheet>

      {/* Step / Subagent Detail Sheet */}
      <BottomSheet
        open={activeSheet === 'step' && inspectedStep !== null}
        onClose={() => {
          setActiveSheet(null);
          setInspectedStep(null);
        }}
        title={
          inspectedStep?.kind === 'subagent'
            ? t('chat.subagentDetailTitle')
            : t('chat.stepDetailTitle')
        }
        testId="step-detail-sheet"
      >
        {inspectedStep?.kind === 'tool' && (
          <div className={styles.detailStack}>
            <div className={styles.detailTitle}>
              {inspectedStep.item.title || inspectedStep.item.callId}
            </div>
            {inspectedStep.item.rawInput && (
              <pre className={styles.detailPre}>{inspectedStep.item.rawInput}</pre>
            )}
            {inspectedStep.item.output?.text && (
              <pre className={styles.detailPre}>{inspectedStep.item.output.text}</pre>
            )}
          </div>
        )}
        {inspectedStep?.kind === 'thought' && (
          <div className={styles.detailProse}>{inspectedStep.text}</div>
        )}
        {inspectedStep?.kind === 'subagent' && (
          <div className={styles.detailStack}>
            <div className={styles.detailTitle}>
              {inspectedStep.segment.item.title || inspectedStep.segment.item.sessionId}
            </div>
            {inspectedStep.segment.item.description && (
              <div className={styles.detailProse}>{inspectedStep.segment.item.description}</div>
            )}
            {inspectedStep.segment.item.summary && (
              <pre className={styles.detailPre}>{inspectedStep.segment.item.summary}</pre>
            )}
          </div>
        )}
      </BottomSheet>
    </div>
  );
}
