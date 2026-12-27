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
import {
  isUnsupportedHostMethodError,
  normalizeCommandError,
  remoteRpc,
} from '../lib/mobileClient';
import {
  formatCompactImageSize,
  processImageAttachmentFile,
} from '../lib/imageAttachmentCompressor';
import {
  MAX_IMAGE_ATTACHMENTS,
  type CapabilitySet,
} from '../models/companionModels';
import type { RemoteAcpAttachment, RemotePromptSummary } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import {
  IconArrowUp,
  IconBookOpen,
  IconFile,
  IconImage,
  IconLock,
  IconMic,
  IconMicOff,
  IconSliders,
  IconStar,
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

type SpeechRecognitionAlternativeLike = {
  transcript?: string;
};

type SpeechRecognitionResultLike = {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
};

type SpeechRecognitionEventLike = {
  resultIndex?: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike | undefined;
  };
};

type SpeechRecognitionErrorEventLike = {
  error?: string;
};

type SpeechRecognitionInstanceLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type SpeechRecognitionCtorLike = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtorLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtorLike;
    webkitSpeechRecognition?: SpeechRecognitionCtorLike;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

type ChatComposerProps = {
  hostId?: string | null;
  snapshot: AcpSessionSnapshot;
  turnActive: boolean;
  capabilities: CapabilitySet;
  draftText: string;
  draftImages: readonly DraftImageItem[];
  sending: boolean;
  submissionLocked?: boolean;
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
  hostId = null,
  snapshot,
  turnActive,
  capabilities,
  draftText,
  draftImages,
  sending,
  submissionLocked = false,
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
  const { t, locale } = useMobileI18n();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const draftTextRef = useRef(draftText);
  draftTextRef.current = draftText;
  const onDraftTextChangeRef = useRef(onDraftTextChange);
  onDraftTextChangeRef.current = onDraftTextChange;

  const [caretPos, setCaretPos] = useState(0);
  const caretPosRef = useRef(0);
  caretPosRef.current = caretPos;
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [sendMode, setSendMode] = useState<'queue' | 'steer'>('queue');

  // Prompt template picker sheet state
  const [promptSheetOpen, setPromptSheetOpen] = useState(false);
  const [promptQuery, setPromptQuery] = useState('');
  const [promptItems, setPromptItems] = useState<RemotePromptSummary[]>([]);
  const [promptLoading, setPromptLoading] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [promptInsertingId, setPromptInsertingId] = useState<string | null>(null);

  // Voice dictation state (native Web SpeechRecognition — draft only, NEVER auto-send)
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const interimRef = useRef('');
  const voiceErroredRef = useRef(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceInterim, setVoiceInterim] = useState('');
  const speechCtor = getSpeechRecognitionCtor();
  const voiceSupported = Boolean(speechCtor);

  const stopVoiceDictation = useCallback((abort = false) => {
    const rec = recognitionRef.current;
    if (!rec) return;
    if (abort) {
      voiceErroredRef.current = true;
      interimRef.current = '';
      setVoiceInterim('');
      setVoiceListening(false);
      recognitionRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
    }
    try {
      if (abort) rec.abort();
      else rec.stop();
    } catch {
      // Ignore already-stopped recognition errors
    }
  }, []);

  useEffect(() => {
    return () => {
      stopVoiceDictation(true);
    };
  }, [stopVoiceDictation]);

  // Abort active voice dictation and reset transient composer overlays on in-place session/host switch
  useEffect(() => {
    stopVoiceDictation(true);
    setPromptSheetOpen(false);
    setCaretPos(draftTextRef.current.length);
  }, [hostId, snapshot.id, stopVoiceDictation]);

  useEffect(() => {
    if (!capabilities.canWriteSession && voiceListening) {
      stopVoiceDictation(true);
    }
  }, [capabilities.canWriteSession, voiceListening, stopVoiceDictation]);

  const appendTextToDraft = useCallback((snippet: string) => {
    const cleaned = snippet.trim();
    if (!cleaned) return;
    const current = draftTextRef.current;
    const el = textareaRef.current;
    const isFocused = typeof document !== 'undefined' && el !== null && document.activeElement === el;
    const pos = isFocused
      ? Math.max(0, Math.min(el.selectionStart ?? caretPosRef.current, current.length))
      : current.length;
    const before = current.slice(0, pos);
    const after = current.slice(pos);
    const needLeadingSpace = before.length > 0 && !/[\s\n]$/.test(before);
    const needTrailingSpace = after.length > 0 && !/^[\s\n]/.test(after);
    const inserted = `${needLeadingSpace ? ' ' : ''}${cleaned}${needTrailingSpace ? ' ' : ''}`;
    const next = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    draftTextRef.current = next;
    caretPosRef.current = nextCaret;
    onDraftTextChangeRef.current(next);
    setCaretPos(nextCaret);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta && document.activeElement === ta) {
        ta.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }, []);

  const handleToggleVoice = () => {
    if (!capabilities.canWriteSession) return;
    if (voiceListening) {
      stopVoiceDictation(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      onToast(t('chat.voiceUnsupported'));
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = locale === 'zh' ? 'zh-CN' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      voiceErroredRef.current = false;
      interimRef.current = '';
      setVoiceInterim('');

      rec.onresult = (event) => {
        let finalChunk = '';
        let interimChunk = '';
        const startIdx = typeof event.resultIndex === 'number' ? event.resultIndex : 0;
        for (let i = startIdx; i < event.results.length; i += 1) {
          const res = event.results[i];
          const transcript = res?.[0]?.transcript ?? '';
          if (!transcript) continue;
          if (res?.isFinal) finalChunk += transcript;
          else interimChunk += transcript;
        }
        if (finalChunk.trim()) {
          appendTextToDraft(finalChunk);
        }
        interimRef.current = interimChunk;
        setVoiceInterim(interimChunk);
      };

      rec.onerror = (event) => {
        voiceErroredRef.current = true;
        interimRef.current = '';
        setVoiceInterim('');
        setVoiceListening(false);
        recognitionRef.current = null;
        const code = event?.error ?? '';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          onToast(t('chat.voiceDenied'));
        } else if (code !== 'aborted' && code !== 'no-speech') {
          onToast(t('acp.voice.error'));
        }
      };

      rec.onend = () => {
        if (!voiceErroredRef.current && interimRef.current.trim()) {
          appendTextToDraft(interimRef.current);
        }
        interimRef.current = '';
        setVoiceInterim('');
        setVoiceListening(false);
        recognitionRef.current = null;
      };

      recognitionRef.current = rec;
      setVoiceListening(true);
      rec.start();
    } catch {
      recognitionRef.current = null;
      setVoiceListening(false);
      onToast(t('acp.voice.error'));
    }
  };

  // Load prompt templates when sheet is open
  useEffect(() => {
    if (!promptSheetOpen) return;
    if (!capabilities.isConnected) {
      setPromptItems([]);
      setPromptError(t('prompt.offlineHint'));
      setPromptLoading(false);
      return;
    }
    let cancelled = false;
    setPromptLoading(true);
    setPromptError(null);
    const timer = window.setTimeout(() => {
      remoteRpc
        .promptsList({ query: promptQuery.trim() || null, limit: 30, hostId })
        .then((res) => {
          if (!cancelled) setPromptItems(res.items ?? []);
        })
        .catch((err) => {
          if (cancelled) return;
          if (isUnsupportedHostMethodError(err)) {
            setPromptError(t('prompt.unsupportedHost'));
          } else {
            setPromptError(normalizeCommandError(err).message);
          }
          setPromptItems([]);
        })
        .finally(() => {
          if (!cancelled) setPromptLoading(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [promptSheetOpen, promptQuery, capabilities.isConnected, hostId, t]);

  const handleInsertPrompt = async (id: string) => {
    if (promptInsertingId) return;
    setPromptInsertingId(id);
    try {
      const doc = await remoteRpc.promptsGet(id, hostId);
      const rawBody = doc.body ?? '';
      if (rawBody) {
        const current = draftTextRef.current;
        const el = textareaRef.current;
        const isFocused = typeof document !== 'undefined' && el !== null && document.activeElement === el;
        const pos = isFocused
          ? Math.max(0, Math.min(el.selectionStart ?? caretPosRef.current, current.length))
          : current.length;
        const before = current.slice(0, pos);
        const after = current.slice(pos);
        const sepBefore = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
        const sepAfter = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
        const next = `${before}${sepBefore}${rawBody}${sepAfter}${after}`;
        const nextCaret = before.length + sepBefore.length + rawBody.length;
        draftTextRef.current = next;
        caretPosRef.current = nextCaret;
        onDraftTextChangeRef.current(next);
        setCaretPos(nextCaret);
      }
      setPromptSheetOpen(false);
      onToast(t('acp.composer.promptInserted'));
    } catch (err) {
      onToast(normalizeCommandError(err).message);
    } finally {
      setPromptInsertingId(null);
    }
  };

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
        .acpListFiles(snapshot.id, activeMention.query || null, 12, hostId)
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
  }, [activeMention, capabilities.isConnected, snapshot.id, hostId]);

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
  const canSubmit = capabilities.canWriteSession && hasContent && !sending && !submissionLocked;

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

      {/* Voice Listening Banner (draft-only dictation, NEVER auto-sends) */}
      {voiceListening && (
        <div className={styles.voiceStrip} data-testid="voice-listening-strip" role="status">
          <span className={styles.voicePulse} aria-hidden="true" />
          <div className={styles.voiceBody}>
            <span className={styles.voiceLabel}>{t('chat.voiceListening')}</span>
            {voiceInterim && (
              <span className={styles.voiceInterim} data-testid="voice-interim-text">
                {voiceInterim}
              </span>
            )}
          </div>
          <button
            type="button"
            className={styles.voiceStopBtn}
            onClick={() => stopVoiceDictation(false)}
            data-testid="voice-stop-btn"
          >
            {t('chat.voiceStop')}
          </button>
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

            <button
              type="button"
              className={styles.toolBtn}
              disabled={!capabilities.canWriteSession}
              onClick={() => setPromptSheetOpen(true)}
              aria-label={t('chat.promptsTitle')}
              data-testid="composer-prompts-btn"
            >
              <IconBookOpen size={17} />
            </button>

            {voiceSupported && (
              <button
                type="button"
                className={`${styles.toolBtn} ${voiceListening ? styles.toolBtnVoiceActive : ''}`}
                disabled={!capabilities.canWriteSession}
                aria-pressed={voiceListening}
                aria-label={voiceListening ? t('chat.voiceStop') : t('chat.voiceStart')}
                onClick={handleToggleVoice}
                data-testid="composer-voice-btn"
              >
                {voiceListening ? <IconMicOff size={17} /> : <IconMic size={17} />}
              </button>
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
              <>
                <span className={styles.shortcutHint}>{t('chat.shortcutSendHint')}</span>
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
              </>
            )}
          </div>
        </div>
      </div>

      {/* Read-only Prompt Template Picker Sheet (preserves {{cliora-secret:...}} placeholders verbatim) */}
      <BottomSheet
        open={promptSheetOpen}
        onClose={() => setPromptSheetOpen(false)}
        title={t('chat.promptsTitle')}
        testId="prompt-picker-sheet"
      >
        <div className={styles.promptSheetStack}>
          <input
            type="search"
            className={styles.promptSearchInput}
            value={promptQuery}
            onChange={(e) => setPromptQuery(e.target.value)}
            placeholder={t('prompt.searchPlaceholder')}
            data-testid="prompt-search-input"
          />

          <div className={styles.promptNotice}>
            <IconLock size={12} />
            <span>{t('chat.promptsSecretNotice')}</span>
          </div>

          {promptLoading ? (
            <div className={styles.promptEmpty}>{t('prompt.loading')}</div>
          ) : promptError ? (
            <div className={styles.promptError} role="alert">
              {promptError}
            </div>
          ) : promptItems.length === 0 ? (
            <div className={styles.promptEmpty}>{t('chat.promptsEmpty')}</div>
          ) : (
            <div className={styles.promptList}>
              {promptItems.map((item) => (
                <div key={item.id} className={styles.promptCard} data-testid={`prompt-item-${item.id}`}>
                  <div className={styles.promptCardBody}>
                    <div className={styles.promptCardTitleRow}>
                      {item.favorite && <IconStar size={12} className={styles.promptStar} />}
                      <span className={styles.promptCardTitle}>{item.title}</span>
                      {item.has_secret_refs && (
                        <span className={styles.promptSecretBadge}>
                          {t('prompt.secretRefsBadge')}
                        </span>
                      )}
                    </div>
                    {item.preview && (
                      <div className={styles.promptCardPreview}>{item.preview}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    className={styles.promptInsertBtn}
                    disabled={promptInsertingId !== null}
                    onClick={() => void handleInsertPrompt(item.id)}
                    data-testid={`prompt-insert-${item.id}`}
                  >
                    {promptInsertingId === item.id ? t('prompt.inserting') : t('prompt.insertBtn')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </BottomSheet>
    </div>
  );
}
