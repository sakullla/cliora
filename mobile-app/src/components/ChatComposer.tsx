import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  acpSettings,
  insertMention,
  matchCommands,
  mentionQuery,
  settingInlineLabel,
  slashQuery,
} from '@cliora/features/sessions/acp/composerModel';
import {
  forceStopAvailable,
  runningAlternative,
  turnAction,
  type TurnAction,
} from '@cliora/lib/acpSendPolicy';
import { ACP_LEGACY_MODEL_CONFIG, type AcpAvailableCommand, type AcpSessionSnapshot } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { remoteRpc } from '../lib/mobileClient';
import {
  formatCompactImageSize,
  processImageAttachmentFile,
} from '../lib/imageAttachmentCompressor';
import {
  MAX_IMAGE_ATTACHMENTS,
  type CapabilitySet,
} from '../models/companionModels';
import type { RemoteAcpAttachment } from '../types/companion';
import {
  IconArrowUp,
  IconFile,
  IconImage,
  IconSliders,
  IconStopCircle,
  IconX,
} from './Icons';
import styles from './ChatComposer.module.css';

export type DraftImageItem = {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  size: number;
};

type ChatComposerProps = {
  snapshot: AcpSessionSnapshot;
  turnActive: boolean;
  capabilities: CapabilitySet;
  draftText: string;
  draftImages: readonly DraftImageItem[];
  sending: boolean;
  stoppingSince: number | null;
  onDraftTextChange: (next: string) => void;
  onAddImages: (items: DraftImageItem[]) => void;
  onRemoveImage: (id: string) => void;
  onSend: (text: string, attachments: RemoteAcpAttachment[]) => Promise<void>;
  onQueueOrSteer: (
    text: string,
    attachments: RemoteAcpAttachment[],
    action?: TurnAction,
  ) => Promise<void>;
  onStop: () => Promise<void>;
  onForceStop: () => Promise<void>;
  onOpenConfigSheet: () => void;
  onOpenQueueSheet: () => void;
  onToast: (message: string) => void;
};

const FORCE_STOP_GRACE_MS = 3000;

export function ChatComposer({
  snapshot,
  turnActive,
  capabilities,
  draftText,
  draftImages,
  sending,
  stoppingSince,
  onDraftTextChange,
  onAddImages,
  onRemoveImage,
  onSend,
  onQueueOrSteer,
  onStop,
  onForceStop,
  onOpenConfigSheet,
  onOpenQueueSheet,
  onToast,
}: ChatComposerProps) {
  const { t } = useMobileI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  const [caretPos, setCaretPos] = useState(0);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [sendMode, setSendMode] = useState<'queue' | 'steer'>('queue');

  // Force-stop grace timer
  useEffect(() => {
    if (!stoppingSince) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [stoppingSince]);

  const canForceStop =
    snapshot.state === 'stopping' &&
    forceStopAvailable(stoppingSince, nowMs, FORCE_STOP_GRACE_MS);

  // Auto-resize textarea smoothly (1 to 5 lines)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(24, el.scrollHeight))}px`;
  }, [draftText]);

  // Slash & @ Mention query detection
  const activeSlash = useMemo(() => {
    const q = slashQuery(draftText, caretPos);
    if (q === null) return null;
    if (dismissedToken === `/${q}`) return null;
    return q;
  }, [draftText, caretPos, dismissedToken]);

  const matchedCommands = useMemo<AcpAvailableCommand[]>(() => {
    if (activeSlash === null) return [];
    return matchCommands(snapshot.commands ?? [], activeSlash).slice(0, 8);
  }, [snapshot.commands, activeSlash]);

  const activeMention = useMemo(() => {
    const m = mentionQuery(draftText, caretPos);
    if (!m) return null;
    if (dismissedToken === `@${m.query}`) return null;
    return m;
  }, [draftText, caretPos, dismissedToken]);

  useEffect(() => {
    if (!activeMention || !capabilities.isConnected) {
      setMentionFiles([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      remoteRpc
        .acpListFiles(snapshot.id, activeMention.query || null, 12)
        .then((res) => {
          if (!cancelled) setMentionFiles(res.files ?? []);
        })
        .catch(() => {
          if (!cancelled) setMentionFiles([]);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeMention, capabilities.isConnected, snapshot.id]);

  // Reset dismissed token once text changes away
  useEffect(() => {
    if (!dismissedToken) return;
    if (!draftText.includes(dismissedToken)) setDismissedToken(null);
  }, [draftText, dismissedToken]);

  const settingsList = useMemo(
    () =>
      acpSettings(snapshot.config, ACP_LEGACY_MODEL_CONFIG, {
        mode: 'Mode',
        model: 'Model',
        thought: 'Thought',
      }),
    [snapshot.config],
  );
  const configSummary = useMemo(() => {
    const parts = settingsList
      .slice(0, 2)
      .map((s) => settingInlineLabel(s, s.value).text)
      .filter(Boolean);
    return parts.join(' · ') || t('chat.modelSettings');
  }, [settingsList, t]);

  const imageSupported = snapshot.agent?.promptCapabilities?.image !== false;
  const altMode = runningAlternative(snapshot, capabilities.canWriteSession);
  const supportsSteer = altMode === 'guide';

  const queueCount = snapshot.queue?.items?.length ?? 0;

  const buildAttachments = useCallback((): RemoteAcpAttachment[] => {
    return draftImages.map((img) => ({
      type: 'image' as const,
      mime_type: img.mimeType,
      data_base64: img.dataBase64,
    }));
  }, [draftImages]);

  const handleSelectCommand = (cmd: AcpAvailableCommand) => {
    const next = `/${cmd.name} `;
    onDraftTextChange(next);
    setCaretPos(next.length);
    setDismissedToken(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  };

  const handleSelectFile = (filePath: string) => {
    if (!activeMention) return;
    const inserted = insertMention(draftText, activeMention.start, caretPos, filePath);
    onDraftTextChange(inserted.text);
    setCaretPos(inserted.caret);
    setDismissedToken(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(inserted.caret, inserted.caret);
      }
    });
  };

  const handleFilesChosen = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const remainingSlots = MAX_IMAGE_ATTACHMENTS - draftImages.length;
    if (remainingSlots <= 0) {
      onToast(t('acp.attachError.too_many'));
      return;
    }
    const existingEncoded = draftImages.reduce((acc, i) => acc + i.dataBase64.length, 0);
    let runningEncoded = existingEncoded;
    const added: DraftImageItem[] = [];

    for (const file of Array.from(fileList).slice(0, remainingSlots)) {
      const res = await processImageAttachmentFile(file, runningEncoded);
      if (!res.ok) {
        if (res.code === 'heic_unsupported') {
          onToast(t('acp.attachError.heic_unsupported'));
        } else if (res.code === 'aggregate_too_large') {
          onToast(t('acp.attachError.aggregate_too_large'));
        } else {
          onToast(t('acp.attachError.unsupported_mime'));
        }
        continue;
      }
      runningEncoded += res.dataBase64.length;
      added.push({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'photo.jpg',
        mimeType: res.mimeType,
        dataBase64: res.dataBase64,
        size: res.compressedSize,
      });
      if (res.compressed) {
        onToast(t('chat.imageCompressed', { size: formatCompactImageSize(res.compressedSize) }));
      }
    }
    if (added.length > 0) onAddImages(added);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const hasContent = draftText.trim().length > 0 || draftImages.length > 0;
  const canSubmit = capabilities.canWriteSession && hasContent && !sending;

  const handlePrimaryAction = async () => {
    if (!canSubmit) return;
    const attachments = buildAttachments();
    if (turnActive) {
      let action: TurnAction | undefined;
      if (supportsSteer && sendMode === 'steer') {
        const resolved = turnAction(
          snapshot,
          capabilities.canWriteSession,
          'guide',
          snapshot.foreground?.actionTurnId,
          false,
        );
        if (resolved) action = resolved;
      }
      await onQueueOrSteer(draftText, attachments, action);
    } else {
      await onSend(draftText, attachments);
    }
  };

  const placeholder = capabilities.isReadOnly
    ? t('chat.composerReadonly')
    : !capabilities.isConnected
      ? t('chat.composerOffline')
      : !capabilities.canWriteSession
        ? t('chat.composerEnded')
        : t('chat.composerPlaceholder');

  const showSlashOverlay = activeSlash !== null && matchedCommands.length > 0;
  const showMentionOverlay = activeMention !== null && (mentionLoading || mentionFiles.length > 0);

  return (
    <div className={styles.wrap} data-testid="chat-composer">
      {/* Compact '/' Slash Command Overlay (sits cleanly above virtual keyboard) */}
      {showSlashOverlay && (
        <div className={styles.overlayMenu} role="listbox" data-testid="slash-menu">
          {matchedCommands.map((cmd) => (
            <button
              key={cmd.name}
              type="button"
              role="option"
              className={styles.overlayItem}
              onClick={() => handleSelectCommand(cmd)}
              data-testid={`slash-cmd-${cmd.name}`}
            >
              <span className={styles.cmdName}>/{cmd.name}</span>
              {cmd.description && <span className={styles.cmdDesc}>{cmd.description}</span>}
            </button>
          ))}
        </div>
      )}

      {/* Compact '@' File Mention Overlay (sits cleanly above virtual keyboard) */}
      {!showSlashOverlay && showMentionOverlay && (
        <div className={styles.overlayMenu} role="listbox" data-testid="mention-menu">
          {mentionLoading && mentionFiles.length === 0 ? (
            <div className={styles.overlayHint}>{t('common.loading')}</div>
          ) : (
            mentionFiles.map((filePath) => (
              <button
                key={filePath}
                type="button"
                role="option"
                className={styles.overlayItem}
                onClick={() => handleSelectFile(filePath)}
                data-testid={`mention-file-${filePath}`}
              >
                <IconFile size={14} className={styles.fileIcon} />
                <span className={styles.filePath}>{filePath}</span>
              </button>
            ))
          )}
        </div>
      )}

      {/* Quiet Queue Strip if items are queued */}
      {queueCount > 0 && (
        <button
          type="button"
          className={styles.queueStrip}
          onClick={onOpenQueueSheet}
          data-testid="composer-queue-strip"
        >
          <span className={styles.queueDot} />
          <span className={styles.queueText}>
            {t('acp.layer2.queued', { count: queueCount })}
          </span>
          <span className={styles.queuePeek}>
            {snapshot.queue?.items?.[0]?.text ?? ''}
          </span>
        </button>
      )}

      {/* Main Input Capsule */}
      <div className={styles.capsule}>
        {draftImages.length > 0 && (
          <div className={styles.imageStrip} data-testid="composer-image-strip">
            {draftImages.map((img) => (
              <div key={img.id} className={styles.imageThumb}>
                <img
                  src={`data:${img.mimeType};base64,${img.dataBase64}`}
                  alt={img.name}
                  className={styles.thumbImg}
                />
                <button
                  type="button"
                  className={styles.thumbRemove}
                  onClick={() => onRemoveImage(img.id)}
                  aria-label={t('common.delete')}
                >
                  <IconX size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          className={styles.textarea}
          value={draftText}
          disabled={!capabilities.canWriteSession}
          placeholder={placeholder}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onChange={(e) => {
            onDraftTextChange(e.target.value);
            setCaretPos(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => {
            const target = e.currentTarget;
            setCaretPos(target.selectionStart ?? target.value.length);
          }}
          onKeyDown={(e) => {
            if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape' && (showSlashOverlay || showMentionOverlay)) {
              e.preventDefault();
              if (activeSlash !== null) setDismissedToken(`/${activeSlash}`);
              else if (activeMention) setDismissedToken(`@${activeMention.query}`);
              return;
            }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canSubmit) {
              e.preventDefault();
              void handlePrimaryAction();
            }
          }}
          data-testid="chat-composer-input"
        />

        <div className={styles.toolbar}>
          <div className={styles.leftTools}>
            {imageSupported && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className={styles.hiddenInput}
                  onChange={(e) => void handleFilesChosen(e.target.files)}
                  data-testid="composer-image-input"
                />
                <button
                  type="button"
                  className={styles.toolBtn}
                  disabled={!capabilities.canWriteSession}
                  onClick={() => fileInputRef.current?.click()}
                  aria-label={t('chat.attachImage')}
                  data-testid="composer-attach-btn"
                >
                  <IconImage size={18} />
                </button>
              </>
            )}

            {settingsList.length > 0 && (
              <button
                type="button"
                className={styles.configChip}
                disabled={!capabilities.canControl}
                onClick={onOpenConfigSheet}
                data-testid="composer-config-chip"
              >
                <IconSliders size={14} />
                <span className={styles.configLabel}>{configSummary}</span>
              </button>
            )}
          </div>

          <div className={styles.rightActions}>
            {turnActive && (
              <>
                {hasContent && supportsSteer && (
                  <button
                    type="button"
                    className={styles.modeToggleBtn}
                    onClick={() => setSendMode((m) => (m === 'queue' ? 'steer' : 'queue'))}
                    data-testid="composer-steer-toggle"
                  >
                    {sendMode === 'steer' ? t('chat.steer') : t('chat.queue')}
                  </button>
                )}

                {hasContent && (
                  <button
                    type="button"
                    className={styles.queueBtn}
                    disabled={!canSubmit}
                    onClick={() => void handlePrimaryAction()}
                    data-testid="composer-queue-btn"
                  >
                    {supportsSteer && sendMode === 'steer' ? t('chat.steer') : t('chat.queue')}
                  </button>
                )}

                <button
                  type="button"
                  className={`${styles.stopBtn} ${canForceStop ? styles.forceStopBtn : ''}`}
                  disabled={!capabilities.canWriteSession}
                  onClick={() => void (canForceStop ? onForceStop() : onStop())}
                  data-testid={canForceStop ? 'composer-force-stop-btn' : 'composer-stop-btn'}
                >
                  <IconStopCircle size={15} />
                  <span>{canForceStop ? t('chat.forceStop') : t('chat.stop')}</span>
                </button>
              </>
            )}

            {!turnActive && (
              <button
                type="button"
                className={styles.sendBtn}
                disabled={!canSubmit}
                onClick={() => void handlePrimaryAction()}
                data-testid="composer-send-btn"
              >
                <IconArrowUp size={16} />
                <span>{t('chat.send')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
