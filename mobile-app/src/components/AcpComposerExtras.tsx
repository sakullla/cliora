import { useEffect, useMemo, useState } from 'react';
import {
  acpRunPhase,
  activityCommandTitle,
  waitedSpan,
} from '@cliora/features/sessions/acp/acpView';
import {
  acpSettings,
  matchCommands,
  settingTriggerLabel,
  type AcpSetting,
} from '@cliora/features/sessions/acp/composerModel';
import {
  ACP_LEGACY_MODEL_CONFIG,
  type AcpAvailableCommand,
  type AcpPromptSuggestion,
  type AcpSessionSnapshot,
} from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import type { CapabilitySet } from '../models/companionModels';
import {
  IconBolt,
  IconCheck,
  IconChevronDown,
  IconEdit,
  IconFile,
  IconPause,
  IconPlay,
  IconRefresh,
  IconSparkles,
  IconX,
} from './Icons';
import { MobileSheet } from './MobileSheet';

// ---------------------------------------------------------------------------
// 1. Layer-2 Run Phase & Queue Peek/Steer Bar (R3)
// ---------------------------------------------------------------------------

export type AcpLayer2BarProps = {
  snapshot: AcpSessionSnapshot;
  turnActive: boolean;
  capabilities: CapabilitySet;
  busyAction: string | null;
  waitedMs: number;
  sendNowLabel?: string;
  onQueueSendNow: (itemId: string) => void;
  onQueueUpdate: (itemId: string, text: string) => Promise<boolean>;
  onQueueTogglePause: () => void;
  onQueueRemove: (itemId: string) => void;
  onOpenQueueTab: () => void;
};

export function AcpLayer2Bar({
  snapshot,
  turnActive,
  capabilities,
  busyAction,
  waitedMs,
  sendNowLabel,
  onQueueSendNow,
  onQueueUpdate,
  onQueueTogglePause,
  onQueueRemove,
  onOpenQueueTab,
}: AcpLayer2BarProps) {
  const { t } = useMobileI18n();
  const phase = useMemo(() => acpRunPhase(snapshot), [snapshot]);
  const queueItems = snapshot.queue?.items ?? [];
  const queuePaused = Boolean(snapshot.queue?.paused);
  const nextQueued = queueItems[0] ?? null;

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [queueExpanded, setQueueExpanded] = useState(false);

  useEffect(() => {
    if (editingItemId && (!nextQueued || nextQueued.id !== editingItemId)) {
      setEditingItemId(null);
      setEditingText('');
    }
  }, [editingItemId, nextQueued]);

  useEffect(() => {
    if (!nextQueued) setQueueExpanded(false);
  }, [nextQueued]);

  const runningToolTitle = useMemo(() => {
    const timeline = snapshot.timeline ?? [];
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const item = timeline[i];
      if (item.kind === 'tool' && !item.subagent && item.status === 'in_progress') {
        return activityCommandTitle(item.title || item.callId);
      }
    }
    return null;
  }, [snapshot.timeline]);

  const latestMainRole = useMemo(() => {
    const timeline = snapshot.timeline ?? [];
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const item = timeline[i];
      if (item.kind === 'message' && !item.subagent) return item.role;
      if (item.kind === 'turn') return null;
    }
    return null;
  }, [snapshot.timeline]);

  const showRunStatus = turnActive || Boolean(phase.compaction);
  const showQueuePeek = queueItems.length > 0;
  if (!showRunStatus && !showQueuePeek) return null;

  const span = showRunStatus ? waitedSpan(waitedMs) : null;
  const waitedLabel = span
    ? t('acp.layer2.waited', {
        time: span.minutes > 0 ? `${span.minutes}m ${span.seconds}s` : `${span.seconds}s`,
      })
    : null;

  let statusLabel = t('acp.layer2.thinking');
  if (snapshot.state === 'stopping') {
    statusLabel = t('acp.layer2.stopping');
  } else if (phase.compaction) {
    statusLabel = t('acp.layer2.compacting');
  } else if (phase.phase === 'waiting_permission') {
    statusLabel = t('acp.layer2.waitingApproval');
  } else if (phase.phase === 'waiting_answer') {
    statusLabel = t('acp.layer2.waitingAnswer');
  } else if (runningToolTitle) {
    statusLabel = t('acp.layer2.runningTool', { title: runningToolTitle });
  } else if (latestMainRole === 'agent') {
    statusLabel = t('acp.layer2.replying');
  } else if (latestMainRole === 'thought') {
    statusLabel = t('acp.layer2.thinking');
  }

  const isEditing = Boolean(nextQueued && editingItemId === nextQueued.id);

  const handleSaveInlineEdit = async () => {
    if (!nextQueued) return;
    const trimmed = editingText.trim();
    if (!trimmed) return;
    const ok = await onQueueUpdate(nextQueued.id, trimmed);
    if (ok) {
      setEditingItemId(null);
      setEditingText('');
    }
  };

  return (
    <div className="layer2-bar" data-testid="acp-layer2-bar">
      <div className="layer2-bar__primary">
        {showRunStatus && (
          <div className="layer2-bar__status" data-testid="acp-layer2-status">
            <span
              className={`layer2-dot ${
                phase.phase === 'waiting_permission' || phase.phase === 'waiting_answer'
                  ? 'layer2-dot--warn'
                  : 'layer2-dot--live'
              }`}
              aria-hidden="true"
            />
            <span className="layer2-bar__text">{statusLabel}</span>
            {waitedLabel && <span className="layer2-bar__waited">{waitedLabel}</span>}
          </div>
        )}

        {showQueuePeek && nextQueued && (
          <button
            type="button"
            className={`layer2-bar__queue-pill ${queueExpanded ? 'is-open' : ''}`}
            onClick={() => setQueueExpanded((prev) => !prev)}
            aria-expanded={queueExpanded}
            data-testid="acp-layer2-queue"
          >
            <span className="layer2-bar__queue-badge">{queueItems.length}</span>
            <span className="layer2-bar__queue-text">
              {queuePaused
                ? t('acp.layer2.queuePaused', { count: queueItems.length })
                : nextQueued.text}
            </span>
            <IconChevronDown
              size={11}
              className={`layer2-bar__queue-chev ${queueExpanded ? 'is-open' : ''}`}
            />
          </button>
        )}
      </div>

      {showQueuePeek && nextQueued && (queueExpanded || isEditing) && (
        <div className="layer2-bar__queue-drawer" data-testid="acp-layer2-queue-drawer">
          {isEditing ? (
            <div className="layer2-bar__edit-row" data-testid="layer2-queue-edit-row">
              <input
                type="text"
                className="layer2-bar__edit-input"
                value={editingText}
                onChange={(e) => setEditingText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSaveInlineEdit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditingItemId(null);
                    setEditingText('');
                  }
                }}
                data-testid="layer2-queue-edit-input"
              />
              <button
                type="button"
                className="btn btn--xs btn--primary"
                disabled={busyAction !== null || !editingText.trim()}
                onClick={() => void handleSaveInlineEdit()}
                data-testid="layer2-queue-edit-save"
              >
                {t('common.save')}
              </button>
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                disabled={busyAction !== null}
                onClick={() => {
                  setEditingItemId(null);
                  setEditingText('');
                }}
                data-testid="layer2-queue-edit-cancel"
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <div className="layer2-bar__queue-actions">
              {capabilities.canWriteSession && (
                <>
                  {sendNowLabel && <button
                    type="button"
                    className="btn btn--xs btn--primary"
                    disabled={busyAction !== null}
                    onClick={() => onQueueSendNow(nextQueued.id)}
                    data-testid="layer2-queue-send-now"
                  >
                    <IconBolt size={11} />
                    <span>{sendNowLabel}</span>
                  </button>}
                  <button
                    type="button"
                    className="btn btn--xs btn--ghost"
                    disabled={busyAction !== null}
                    onClick={() => {
                      setEditingItemId(nextQueued.id);
                      setEditingText(nextQueued.text);
                    }}
                    aria-label={t('common.edit')}
                    data-testid="layer2-queue-edit"
                  >
                    <IconEdit size={11} />
                  </button>
                  <button
                    type="button"
                    className="btn btn--xs btn--ghost"
                    disabled={busyAction !== null}
                    onClick={onQueueTogglePause}
                    aria-label={queuePaused ? t('queue.resume') : t('queue.pause')}
                    data-testid="layer2-queue-pause"
                  >
                    {queuePaused ? <IconPlay size={11} /> : <IconPause size={11} />}
                  </button>
                  <button
                    type="button"
                    className="btn btn--xs btn--ghost"
                    disabled={busyAction !== null}
                    onClick={() => onQueueRemove(nextQueued.id)}
                    aria-label={t('common.delete')}
                    data-testid="layer2-queue-remove"
                  >
                    <IconX size={11} />
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={onOpenQueueTab}
                data-testid="layer2-queue-manage"
              >
                {t('acp.layer2.openQueue')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Ended / Disconnected Session Recovery & Post-Reconnect Endpoint Resume (R3)
// ---------------------------------------------------------------------------

/**
 * Whether an endpoint session has reconnected (`transport.phase === 'ready'`) on a new
 * generation and still needs an explicit `acp_resume_session` call to replay/continue history.
 */
export function needsEndpointPostReconnectResume(snapshot: AcpSessionSnapshot): boolean {
  if (snapshot.transport?.target !== 'endpoint') return false;
  if (snapshot.transport.phase !== 'ready') return false;
  if (!snapshot.nativeSessionId) return false;
  const timeline = snapshot.timeline ?? [];
  let lastReconnectedIdx = -1;
  let lastResumedIdx = -1;
  for (let i = 0; i < timeline.length; i += 1) {
    const item = timeline[i];
    if (item.kind !== 'notice') continue;
    if (item.code === 'transportReconnected') lastReconnectedIdx = i;
    if (item.code === 'transportResumed') lastResumedIdx = i;
  }
  if (lastReconnectedIdx > lastResumedIdx) return true;
  return (snapshot.transport.generation ?? 0) > 1 && lastResumedIdx < 0;
}

export type AcpEndedRecoveryBarProps = {
  snapshot: AcpSessionSnapshot;
  capabilities: CapabilitySet;
  busyAction: string | null;
  onReconnect: () => void;
  onResumeEndpoint: () => void;
  onResumeLocal: () => void;
  onCloseSession: () => void;
};

export function AcpEndedRecoveryBar({
  snapshot,
  capabilities,
  busyAction,
  onReconnect,
  onResumeEndpoint,
  onResumeLocal,
  onCloseSession,
}: AcpEndedRecoveryBarProps) {
  const { t } = useMobileI18n();
  const [confirmClose, setConfirmClose] = useState(false);

  const isEndpoint = snapshot.transport?.target === 'endpoint';
  const isRemote = snapshot.transport?.target === 'remote';
  const canControl = capabilities.canControl;
  const canEndpointReconnect = isEndpoint && snapshot.transport?.phase !== 'ready';
  const canEndpointResume = isEndpoint && Boolean(snapshot.nativeSessionId);
  const supportsResume = Boolean(
    snapshot.agent?.sessionCapabilities?.resume ||
      (snapshot.connection?.version !== 2 && snapshot.agent?.loadSession),
  );
  const canLocalResume =
    !isEndpoint &&
    !isRemote &&
    supportsResume &&
    Boolean(snapshot.nativeSessionId) &&
    Boolean(snapshot.toolId) &&
    Boolean(snapshot.directory);

  return (
    <div className="notice-box notice-box--info ended-recovery" data-testid="acp-ended-notice">
      <div className="ended-recovery__text">
        {t('acp.endedHint', { reason: snapshot.endReason || snapshot.state })}
      </div>
      {canControl && (
        <div className="ended-recovery__actions" data-testid="acp-ended-recovery-actions">
          {canEndpointReconnect && (
            <button
              type="button"
              className="btn btn--xs btn--primary"
              disabled={busyAction !== null}
              onClick={onReconnect}
              data-testid="acp-reconnect-btn"
            >
              <IconRefresh size={12} />
              <span>{t('acp.ended.reconnect')}</span>
            </button>
          )}
          {canEndpointResume && (
            <button
              type="button"
              className="btn btn--xs btn--secondary"
              disabled={busyAction !== null}
              onClick={onResumeEndpoint}
              data-testid="acp-resume-btn"
            >
              <span>{t('acp.ended.resume')}</span>
            </button>
          )}
          {canLocalResume && (
            <button
              type="button"
              className="btn btn--xs btn--primary"
              disabled={busyAction !== null}
              onClick={onResumeLocal}
              data-testid="acp-resume-btn"
            >
              <IconRefresh size={12} />
              <span>{t('acp.ended.resume')}</span>
            </button>
          )}
          <button
            type="button"
            className={`btn btn--xs ${confirmClose ? 'btn--danger' : 'btn--danger-outline'}`}
            disabled={busyAction !== null}
            onClick={() => {
              if (!confirmClose) {
                setConfirmClose(true);
                window.setTimeout(() => setConfirmClose(false), 4500);
              } else {
                setConfirmClose(false);
                onCloseSession();
              }
            }}
            data-testid="acp-close-session-btn"
          >
            <span>{confirmClose ? t('acp.ended.closeConfirm') : t('acp.ended.close')}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function AcpEndpointResumeBar({
  capabilities,
  busyAction,
  onResumeEndpoint,
}: {
  capabilities: CapabilitySet;
  busyAction: string | null;
  onResumeEndpoint: () => void;
}) {
  const { t } = useMobileI18n();
  if (!capabilities.canControl) return null;

  return (
    <div
      className="notice-box notice-box--accent ended-recovery"
      data-testid="acp-endpoint-resume-bar"
    >
      <div className="ended-recovery__text">{t('acp.ended.endpointResumeHint')}</div>
      <div className="ended-recovery__actions">
        <button
          type="button"
          className="btn btn--xs btn--primary"
          disabled={busyAction !== null}
          onClick={onResumeEndpoint}
          data-testid="acp-resume-btn"
        >
          <IconRefresh size={12} />
          <span>{t('acp.ended.resume')}</span>
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Follow-up Suggestions Chips (R2)
// ---------------------------------------------------------------------------

export function AcpSuggestionsBar({
  suggestions,
  disabled,
  onPick,
}: {
  suggestions: readonly AcpPromptSuggestion[];
  disabled: boolean;
  onPick: (prompt: string) => void;
}) {
  const { t } = useMobileI18n();
  if (!suggestions.length) return null;

  return (
    <div
      className="suggestions-bar"
      aria-label={t('acp.suggestions.label')}
      data-testid="acp-suggestions-bar"
    >
      <div className="chip-scroll">
        {suggestions.map((sug, idx) => (
          <button
            key={`${idx}-${sug.label}`}
            type="button"
            className="chip suggestion-chip"
            disabled={disabled}
            onClick={() => onPick(sug.prompt)}
            data-testid={`acp-suggestion-chip-${idx}`}
          >
            <IconSparkles size={12} />
            <span>{sug.label || sug.prompt}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Slash Command Completion Menu (R2)
// ---------------------------------------------------------------------------

export function AcpSlashMenu({
  commands,
  query,
  onSelect,
  onClose,
}: {
  commands: readonly AcpAvailableCommand[];
  query: string;
  onSelect: (command: AcpAvailableCommand) => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  const matched = useMemo(
    () => matchCommands([...commands], query),
    [commands, query],
  );

  return (
    <div className="composer-menu" role="listbox" data-testid="acp-slash-menu">
      <div className="composer-menu__head">
        <span>{t('acp.slash.title')}</span>
        <button
          type="button"
          className="composer-menu__close"
          onClick={onClose}
          aria-label={t('common.close')}
        >
          <IconX size={13} />
        </button>
      </div>
      {matched.length === 0 ? (
        <div className="composer-menu__empty">{t('acp.slash.empty')}</div>
      ) : (
        <div className="composer-menu__list">
          {matched.slice(0, 12).map((cmd) => (
            <button
              key={cmd.name}
              type="button"
              role="option"
              className="composer-menu__item"
              onClick={() => onSelect(cmd)}
              data-testid={`slash-cmd-${cmd.name}`}
            >
              <span className="composer-menu__name mono-wrap">/{cmd.name}</span>
              {cmd.description && (
                <span className="composer-menu__desc">{cmd.description}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Workspace `@` File Mention Search Menu (R2)
// ---------------------------------------------------------------------------

export function AcpMentionMenu({
  sessionId,
  query,
  servicesFiles,
  servicesReason,
  onSelect,
  onClose,
}: {
  sessionId: string;
  query: string;
  servicesFiles: boolean;
  servicesReason: string | null;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const { t } = useMobileI18n();
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!servicesFiles) {
      setFiles([]);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    const timer = window.setTimeout(() => {
      remoteRpc
        .acpListFiles(sessionId, query, 30)
        .then((res) => {
          if (cancelled) return;
          setFiles(res.files ?? []);
        })
        .catch((err) => {
          if (cancelled) return;
          setError(
            isUnsupportedHostMethodError(err)
              ? t('acp.unsupportedHostMethod')
              : normalizeCommandError(err).message,
          );
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, query, servicesFiles, t]);

  const unavailableMessage =
    servicesReason === 'sshTargetChannelUnverified'
      ? t('acp.mention.unavailableSsh')
      : servicesReason === 'endpointTransportNoTargetAccess'
        ? t('acp.mention.unavailableEndpoint')
        : t('acp.mention.unavailable');

  return (
    <div className="composer-menu" role="listbox" data-testid="acp-mention-menu">
      <div className="composer-menu__head">
        <span>{t('acp.mention.title')}</span>
        <button
          type="button"
          className="composer-menu__close"
          onClick={onClose}
          aria-label={t('common.close')}
        >
          <IconX size={13} />
        </button>
      </div>

      {!servicesFiles ? (
        <div className="composer-menu__empty" data-testid="acp-mention-unavailable">
          {unavailableMessage}
        </div>
      ) : loading ? (
        <div className="composer-menu__empty">{t('acp.mention.loading')}</div>
      ) : error ? (
        <div className="composer-menu__empty composer-menu__empty--error">{error}</div>
      ) : files.length === 0 ? (
        <div className="composer-menu__empty">{t('acp.mention.empty')}</div>
      ) : (
        <div className="composer-menu__list">
          {files.map((path) => (
            <button
              key={path}
              type="button"
              role="option"
              className="composer-menu__item"
              onClick={() => onSelect(path)}
              data-testid={`mention-file-${path}`}
            >
              <span className="composer-menu__file-row">
                <IconFile size={13} />
                <span className="composer-menu__name mono-wrap">{path}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 6. Dynamic Mode / Model / Reasoning Config Controls (R2)
// ---------------------------------------------------------------------------

export function AcpConfigControls({
  snapshot,
  disabled,
  onSelectMode,
  onSelectConfig,
}: {
  snapshot: AcpSessionSnapshot;
  disabled: boolean;
  onSelectMode: (modeId: string, label: string) => void;
  onSelectConfig: (configId: string, value: unknown, label: string) => void;
}) {
  const { t } = useMobileI18n();
  const [activeSetting, setActiveSetting] = useState<AcpSetting | null>(null);

  const settings = useMemo(
    () =>
      acpSettings(snapshot.config, ACP_LEGACY_MODEL_CONFIG, {
        mode: t('acp.settings.mode'),
        model: t('acp.settings.model'),
        thought: t('acp.settings.thought'),
      }),
    [snapshot.config, t],
  );

  if (settings.length === 0) return null;

  const handleTrigger = (setting: AcpSetting) => {
    if (disabled) return;
    if (setting.type === 'boolean') {
      const nextVal = !Boolean(setting.value);
      if (setting.target.kind === 'config') {
        onSelectConfig(setting.target.configId, nextVal, `${setting.name}: ${String(nextVal)}`);
      }
      return;
    }
    setActiveSetting(setting);
  };

  return (
    <>
      <div className="config-pill-strip" data-testid="acp-config-controls">
        {settings.map((setting) => {
          const valLabel =
            setting.type === 'boolean'
              ? `${setting.name}: ${setting.value ? 'ON' : 'OFF'}`
              : settingTriggerLabel(setting, setting.value);
          return (
            <button
              key={setting.key}
              type="button"
              className={`config-pill ${setting.type === 'boolean' && setting.value ? 'is-active' : ''}`}
              disabled={disabled}
              onClick={() => handleTrigger(setting)}
              data-testid={`acp-setting-${setting.category || setting.key}`}
            >
              <span className="config-pill__label">{valLabel}</span>
              {setting.type === 'select' && <IconChevronDown size={11} />}
            </button>
          );
        })}
      </div>

      <MobileSheet
        open={Boolean(activeSetting)}
        onClose={() => setActiveSetting(null)}
        testId="acp-setting-sheet"
      >
        {activeSetting && (
          <>
            <div className="sheet__header">
              <div className="sheet__title-group">
                <h3 className="sheet__title">{activeSetting.name}</h3>
                {activeSetting.description && (
                  <span className="meta-text">{activeSetting.description}</span>
                )}
              </div>
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                onClick={() => setActiveSetting(null)}
              >
                {t('common.close')}
              </button>
            </div>
            <div className="sheet__body">
              <div className="switcher-list">
                {activeSetting.options.map((opt) => {
                  const isCurrent = String(activeSetting.value) === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`switcher-item ${isCurrent ? 'is-current' : ''}`}
                      disabled={disabled}
                      onClick={() => {
                        const target = activeSetting.target;
                        setActiveSetting(null);
                        if (isCurrent) return;
                        if (target.kind === 'mode') {
                          onSelectMode(opt.value, opt.name);
                        } else {
                          onSelectConfig(target.configId, opt.value, opt.name);
                        }
                      }}
                      data-testid={`acp-setting-opt-${opt.value}`}
                    >
                      <div className="switcher-item__main">
                        <span className="switcher-item__title">{opt.name}</span>
                        {opt.description && <span className="meta-text">{opt.description}</span>}
                      </div>
                      {isCurrent && <IconCheck size={16} />}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </MobileSheet>
    </>
  );
}
