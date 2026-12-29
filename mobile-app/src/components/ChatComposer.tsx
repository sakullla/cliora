import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  acpSettings,
  insertMention,
  matchCommands,
  mentionQuery,
  slashQuery,
  type AcpSetting,
} from '@cliora/features/sessions/acp/composerModel';
import { visibleControls } from '@cliora/features/sessions/acp/acpView';
import { forceStopAvailable, runningAlternative, turnAction, type TurnAction } from '@cliora/lib/acpSendPolicy';
import { ACP_LEGACY_MODEL_CONFIG, type AcpAvailableCommand, type AcpSessionSnapshot } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { formatCompactImageSize, processImageAttachmentFile } from '../lib/imageAttachmentCompressor';
import { remoteRpc } from '../lib/mobileClient';
import { MAX_IMAGE_ATTACHMENTS, type CapabilitySet } from '../models/companionModels';
import type { RemoteAcpAttachment } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import type { MediaPreviewPayload } from './chat/LazyMediaImage';
import { PromptSheet } from './chat/PromptSheet';
import { SessionSettings } from './chat/SettingRow';
import { useVoiceDictation } from './chat/useVoiceDictation';
import { IconArrowUp, IconMic, IconPlus, IconX } from './Icons';
import { IconButton, ListGroup, ListRow } from './ui';
import styles from './ChatComposer.module.css';

export type DraftImageItem = {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  size: number;
};

type ChatComposerProps = {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  /** A turn runs or waits: a message joins the queue and the turn can be stopped. */
  turnActive: boolean;
  capabilities: CapabilitySet;
  draftText: string;
  draftImages: readonly DraftImageItem[];
  sending: boolean;
  /** The result of the last send is not known yet. */
  submissionLocked: boolean;
  stoppingSince: number | null;
  /** Put the caret in the input right away: the person has just asked to write. */
  autoFocus: boolean;
  /** True while speech is being heard. */
  dictatingRef: React.RefObject<boolean>;
  onDraftTextChange: (next: string | ((draft: string) => string)) => void;
  onAddImages: (items: DraftImageItem[]) => void;
  onRemoveImage: (id: string) => void;
  onPreviewImage?: (media: MediaPreviewPayload) => void;
  onSend: (text: string, attachments: RemoteAcpAttachment[]) => Promise<void>;
  onQueueOrSteer: (text: string, attachments: RemoteAcpAttachment[], action?: TurnAction) => Promise<void>;
  onStop: () => Promise<void>;
  onForceStop: () => Promise<void>;
  onChangeSetting: (target: AcpSetting['target'], value: string | boolean) => void;
  onOpenQueue: () => void;
  onToast: (message: string) => void;
};

const FORCE_STOP_GRACE_MS = 3000;
const MAX_INPUT_PX = 132;

/** One line: add, write, send. Everything that is not needed for that is behind "add" or appears when it applies. */
export function ChatComposer({
  hostId,
  snapshot,
  turnActive,
  capabilities,
  draftText,
  draftImages,
  sending,
  submissionLocked,
  stoppingSince,
  autoFocus,
  dictatingRef,
  onDraftTextChange,
  onAddImages,
  onRemoveImage,
  onPreviewImage,
  onSend,
  onQueueOrSteer,
  onStop,
  onForceStop,
  onChangeSetting,
  onOpenQueue,
  onToast,
}: ChatComposerProps) {
  const { t } = useMobileI18n();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  const [caret, setCaret] = useState(draftText.length);
  const caretRef = useRef(caret);
  caretRef.current = caret;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  const [menuIndex, setMenuIndex] = useState(0);
  const [sheet, setSheet] = useState<'add' | 'prompts' | null>(null);
  const [steerChosen, setSteerChosen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const writable = capabilities.canWriteSession;

  /* ---------- Draft ---------- */

  const placeCaret = useCallback((at: number, focus: boolean) => {
    caretRef.current = at;
    setCaret(at);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      if (focus) input.focus();
      if (document.activeElement === input) input.setSelectionRange(at, at);
    });
  }, []);
  const setDraft = useCallback((text: string, at: number, focus: boolean) => {
    onDraftTextChange(text);
    placeCaret(at, focus);
  }, [onDraftTextChange, placeCaret]);

  /**
   * Puts text where the caret is, or at the end when the input is not in use. The draft is read when the text
   * arrives, which can be after this input has gone.
   */
  const insert = useCallback((text: string, separator: ' ' | '\n', focus = false) => {
    let caretAfter = 0;
    onDraftTextChange((draft) => {
      const at = document.activeElement === inputRef.current ? Math.min(caretRef.current, draft.length) : draft.length;
      const before = draft.slice(0, at);
      const after = draft.slice(at);
      const lead = before && !/\s$/.test(before) ? separator : '';
      const trail = after && !/^\s/.test(after) ? separator : '';
      caretAfter = before.length + lead.length + text.length;
      return `${before}${lead}${text}${trail}${after}`;
    });
    placeCaret(caretAfter, focus);
  }, [onDraftTextChange, placeCaret]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(MAX_INPUT_PX, input.scrollHeight)}px`;
  }, [draftText]);

  const voice = useVoiceDictation({
    allowed: writable,
    onText: (text) => insert(text.trim(), ' '),
    onToast,
  });
  useLayoutEffect(() => {
    dictatingRef.current = voice.listening;
    return () => {
      dictatingRef.current = false;
    };
  }, [dictatingRef, voice.listening]);

  /* ---------- "/" and "@" while typing ---------- */

  const slash = slashQuery(draftText, caret);
  const mention = mentionQuery(draftText, caret);
  const mentionText = mention && dismissed !== `@${mention.query}` ? mention.query : null;
  const commands = slash !== null && dismissed !== `/${slash}` ? matchCommands(snapshot.commands ?? [], slash).slice(0, 8) : [];

  useEffect(() => {
    if (mentionText === null || !capabilities.isConnected) {
      setFiles([]);
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      remoteRpc.acpListFiles(snapshot.id, mentionText || null, 12, hostId).then(
        (result) => {
          if (!cancelled) setFiles(result.files ?? []);
        },
        () => {
          if (!cancelled) setFiles([]);
        },
      );
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionText, capabilities.isConnected, snapshot.id, hostId]);

  useEffect(() => {
    if (dismissed && !draftText.includes(dismissed)) setDismissed(null);
  }, [draftText, dismissed]);

  const activeMenuKind = commands.length > 0 ? 'slash' : (files.length > 0 && mentionText !== null ? 'mention' : null);
  const activeMenuLength = activeMenuKind === 'slash' ? commands.length : activeMenuKind === 'mention' ? files.length : 0;
  useEffect(() => {
    setMenuIndex(0);
  }, [activeMenuKind, activeMenuLength, slash, mentionText]);
  const safeMenuIndex = activeMenuLength > 0 ? Math.min(menuIndex, activeMenuLength - 1) : 0;

  const chooseCommand = (command: AcpAvailableCommand) => {
    const start = `/${command.name} `;
    // Text after the command stays: it may have been there first.
    setDraft(start + draftText.slice(caret).trimStart(), start.length, true);
  };

  const chooseFile = (path: string) => {
    if (!mention) return;
    const next = insertMention(draftText, mention.start, caret, path);
    setDraft(next.text, next.caret, true);
  };

  /* ---------- Pictures ---------- */

  const addPictureFiles = async (picked: readonly File[]) => {
    if (picked.length === 0) return;
    const room = MAX_IMAGE_ATTACHMENTS - draftImages.length;
    if (picked.length > room) onToast(t('acp.attachError.too_many'));
    let encoded = draftImages.reduce((sum, image) => sum + image.dataBase64.length, 0);
    const added: DraftImageItem[] = [];
    for (const file of picked.slice(0, Math.max(0, room))) {
      const image = await processImageAttachmentFile(file, encoded);
      if (!image.ok) {
        onToast(t(image.code === 'heic_unsupported' || image.code === 'aggregate_too_large'
          ? `acp.attachError.${image.code}` : 'acp.attachError.unsupported_mime'));
        continue;
      }
      encoded += image.dataBase64.length;
      added.push({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'photo.jpg',
        mimeType: image.mimeType,
        dataBase64: image.dataBase64,
        size: image.compressedSize,
      });
      if (image.compressed) onToast(t('chat.imageCompressed', { size: formatCompactImageSize(image.compressedSize) }));
    }
    if (added.length > 0) onAddImages(added);
  };

  const addPictures = async (list: FileList | null) => {
    const picked = Array.from(list ?? []);
    if (fileRef.current) fileRef.current.value = '';
    await addPictureFiles(picked);
  };

  /* ---------- Send and stop ---------- */

  const steerable = runningAlternative(snapshot, writable) === 'guide';
  const steer = steerable && steerChosen;
  const hasContent = draftText.trim().length > 0 || draftImages.length > 0;
  const canSend = writable && hasContent && !sending && !submissionLocked;

  const send = async () => {
    if (!canSend) return;
    const attachments = draftImages.map((image) => ({
      type: 'image' as const,
      mime_type: image.mimeType,
      data_base64: image.dataBase64,
    }));
    if (!turnActive) return onSend(draftText, attachments);
    const action = steer
      ? turnAction(snapshot, writable, 'guide', snapshot.foreground?.actionTurnId, false) ?? undefined
      : undefined;
    return onQueueOrSteer(draftText, attachments, action);
  };

  useEffect(() => {
    if (!stoppingSince) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [stoppingSince]);
  const stopping = snapshot.state === 'stopping';
  const canForce = stopping && forceStopAvailable(stoppingSince, now, FORCE_STOP_GRACE_MS);

  /* ---------- What "add" offers ---------- */

  const settings = useMemo(
    () => acpSettings(snapshot.config, ACP_LEGACY_MODEL_CONFIG, {
      mode: t('acp.settings.mode'),
      model: t('acp.settings.model'),
      thought: t('acp.settings.thought'),
    }),
    [snapshot.config, t],
  );
  const pictures = snapshot.agent?.promptCapabilities?.image !== false;
  const addThen = (action: () => void) => () => {
    setSheet(null);
    action();
  };

  const queued = snapshot.queue?.items?.length ?? 0;
  const visibleSuggestions = !turnActive && writable && !sending && !submissionLocked && !draftText.trim()
    ? (snapshot.suggestions ?? [])
    : [];
  const placeholder = !capabilities.isConnected ? t('chat.composerOffline') : t('chat.composerPlaceholder');
  const stopButton = (
    <button
      type="button"
      className={styles.round}
      disabled={!writable || stopping}
      aria-label={t('chat.stop')}
      title={t('chat.stop')}
      onClick={() => void onStop()}
      data-testid="composer-stop-btn"
    >
      <span className={styles.stop}><span className={styles.square} /></span>
    </button>
  );

  return (
    <div className={styles.wrap} data-testid="chat-composer">
      {commands.length > 0 && (
        <div className={styles.menu} data-toast-floor role="listbox" aria-label={t('chat.add.command')} data-testid="slash-menu">
          {commands.map((command, index) => (
            <button
              key={command.name}
              type="button"
              role="option"
              aria-selected={index === safeMenuIndex}
              className={`${styles.option} ${index === safeMenuIndex ? styles.optionActive : ''}`}
              onClick={() => chooseCommand(command)}
              data-testid={`slash-cmd-${command.name}`}
            >
              <span>/{command.name}</span>
              {command.description && <span className={styles.optionNote}>{command.description}</span>}
            </button>
          ))}
        </div>
      )}
      {commands.length === 0 && files.length > 0 && mentionText !== null && (
        <div className={styles.menu} data-toast-floor role="listbox" aria-label={t('chat.add.file')} data-testid="mention-menu">
          {files.map((path, index) => (
            <button
              key={path}
              type="button"
              role="option"
              aria-selected={index === safeMenuIndex}
              className={`${styles.option} ${index === safeMenuIndex ? styles.optionActive : ''}`}
              onClick={() => chooseFile(path)}
              data-testid={`mention-file-${path}`}
            >
              <span className={styles.file}>{path}</span>
            </button>
          ))}
        </div>
      )}

      {visibleSuggestions.length > 0 && (
        <div
          className={styles.suggestions}
          role="group"
          aria-label={t('chat.suggestionsLabel')}
          data-swipe-back-ignore="true"
          data-testid="composer-suggestions"
        >
          {visibleSuggestions.map((suggestion, index) => (
            <button
              key={`${index}:${suggestion.label}`}
              type="button"
              className={styles.suggestionChip}
              onClick={() => setDraft(suggestion.prompt, suggestion.prompt.length, true)}
              data-testid={`composer-suggestion-${index}`}
            >
              {visibleControls(suggestion.label)}
            </button>
          ))}
        </div>
      )}

      {voice.listening && (
        <div className={styles.state} role="status" data-testid="voice-listening-strip">
          <span className={styles.heard} data-testid="voice-interim-text">{voice.interim || t('chat.listening')}</span>
          <button type="button" className={styles.stateAction} onClick={voice.stop} data-testid="voice-stop-btn">
            {t('chat.voiceStop')}
          </button>
        </div>
      )}
      {stopping && (
        <div className={styles.state} role="status">
          <span>{t('acp.layer2.stopping')}</span>
          {canForce && (
            <button type="button" className={styles.force} disabled={!writable} onClick={() => void onForceStop()} data-testid="composer-force-stop-btn">
              {t('chat.forceStop')}
            </button>
          )}
        </div>
      )}
      {queued > 0 && (
        <button type="button" className={styles.queue} onClick={onOpenQueue} data-testid="composer-queue-strip">
          {snapshot.queue?.paused ? t('chat.queuedPaused', { count: queued }) : t('chat.queued', { count: queued })}
        </button>
      )}
      {turnActive && hasContent && steerable && (
        <div className={styles.modes} role="radiogroup" aria-label={t('chat.sendAs')}>
          <button type="button" role="radio" aria-checked={!steer} className={styles.mode} onClick={() => setSteerChosen(false)} data-testid="composer-mode-queue">
            {t('chat.queue')}
          </button>
          <button type="button" role="radio" aria-checked={steer} className={styles.mode} onClick={() => setSteerChosen(true)} data-testid="composer-steer-toggle">
            {t('chat.steer')}
          </button>
        </div>
      )}

      <div className={styles.box}>
        {draftImages.length > 0 && (
          <div className={styles.pictures} data-testid="composer-image-strip">
            {draftImages.map((image) => (
              <div key={image.id} className={styles.picture}>
                {onPreviewImage ? (
                  <button
                    type="button"
                    className={styles.pictureBtn}
                    onClick={() => onPreviewImage({ mimeType: image.mimeType, dataBase64: image.dataBase64, alt: image.name })}
                    aria-label={t('chat.previewAttachment', { name: image.name })}
                    data-testid={`composer-image-preview-${image.id}`}
                  >
                    <img src={`data:${image.mimeType};base64,${image.dataBase64}`} alt={image.name} />
                  </button>
                ) : (
                  <img src={`data:${image.mimeType};base64,${image.dataBase64}`} alt={image.name} />
                )}
                <button
                  type="button"
                  className={styles.remove}
                  onClick={() => onRemoveImage(image.id)}
                  aria-label={t('chat.removeImage', { name: image.name })}
                >
                  <span><IconX size={12} /></span>
                </button>
              </div>
            ))}
          </div>
        )}
        <div className={styles.line}>
          <IconButton label={t('chat.add')} disabled={!writable} onClick={() => setSheet('add')} testId="composer-add-btn">
            <IconPlus size={22} />
          </IconButton>
          <textarea
            ref={inputRef}
            rows={1}
            className={styles.input}
            value={draftText}
            disabled={!writable}
            autoFocus={autoFocus}
            placeholder={placeholder}
            aria-label={t('chat.composerPlaceholder')}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onChange={(event) => {
              onDraftTextChange(event.target.value);
              setCaret(event.target.selectionStart ?? event.target.value.length);
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length)}
            onPaste={(event) => {
              if (!writable) return;
              const clipboardItems = Array.from(event.clipboardData?.items ?? []);
              const pastedImages = clipboardItems
                .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                .map((item) => item.getAsFile())
                .filter((file): file is File => file !== null);
              if (pastedImages.length === 0) return;
              event.preventDefault();
              if (!pictures) {
                onToast(t('acp.attachError.capability_unsupported'));
                return;
              }
              void addPictureFiles(pastedImages);
            }}
            onKeyDown={(event) => {
              if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (activeMenuKind && activeMenuLength > 0) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setMenuIndex((idx) => (idx + 1) % activeMenuLength);
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setMenuIndex((idx) => (idx - 1 + activeMenuLength) % activeMenuLength);
                  return;
                }
                if ((event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) || event.key === 'Tab') {
                  event.preventDefault();
                  if (activeMenuKind === 'slash') chooseCommand(commands[safeMenuIndex]);
                  else chooseFile(files[safeMenuIndex]);
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setDismissed(activeMenuKind === 'slash' ? `/${slash}` : `@${mentionText}`);
                  return;
                }
              }
              if (event.key === 'Tab' && !event.shiftKey && visibleSuggestions.length > 0) {
                event.preventDefault();
                const first = visibleSuggestions[0].prompt;
                setDraft(first, first.length, true);
                return;
              }
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void send();
              }
            }}
            data-testid="chat-composer-input"
          />
          {turnActive && stopButton}
          {!turnActive && !hasContent && voice.supported ? (
            <IconButton label={t('chat.voiceStart')} disabled={!writable || voice.listening} onClick={voice.start} testId="composer-voice-btn">
              <IconMic size={22} />
            </IconButton>
          ) : (!turnActive || hasContent) && (
            <button
              type="button"
              className={styles.round}
              disabled={!canSend}
              aria-label={!turnActive ? t('chat.send') : steer ? t('chat.steer') : t('chat.queue')}
              title={!turnActive ? t('chat.send') : steer ? t('chat.steer') : t('chat.queue')}
              onClick={() => void send()}
              data-testid={turnActive ? 'composer-queue-btn' : 'composer-send-btn'}
            >
              <span className={styles.send}><IconArrowUp size={20} /></span>
            </button>
          )}
        </div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => void addPictures(event.target.files)}
        data-testid="composer-image-input"
      />
      <BottomSheet open={sheet === 'add'} onClose={() => setSheet(null)} title={t('chat.add')} testId="composer-add-sheet">
        <ListGroup>
          {pictures && <ListRow title={t('chat.add.image')} onClick={addThen(() => fileRef.current?.click())} testId="composer-attach-btn" />}
          <ListRow title={t('chat.add.prompt')} onClick={() => setSheet('prompts')} testId="composer-prompts-btn" />
          {(snapshot.commands?.length ?? 0) > 0 && (
            <ListRow title={t('chat.add.command')} end="/" onClick={addThen(() => setDraft(`/${draftText}`, 1, true))} testId="composer-command-btn" />
          )}
          {snapshot.services?.files !== false && (
            <ListRow title={t('chat.add.file')} end="@" onClick={addThen(() => insert('@', ' ', true))} testId="composer-mention-btn" />
          )}
          {voice.supported ? (
            (turnActive || hasContent) && (
              <ListRow title={t('chat.voiceStart')} onClick={addThen(voice.start)} testId="composer-add-voice-btn" />
            )
          ) : (
            <ListRow
              title={t('chat.voiceStart')}
              note={t('chat.voiceUnavailableShort')}
              onClick={addThen(voice.start)}
              testId="composer-add-voice-btn"
            />
          )}
        </ListGroup>
        <SessionSettings settings={settings} disabled={!capabilities.canControl} onChange={onChangeSetting} />
      </BottomSheet>
      <PromptSheet
        open={sheet === 'prompts'}
        hostId={hostId}
        connected={capabilities.isConnected}
        onInsert={(body) => insert(body, '\n')}
        onClose={() => setSheet(null)}
        onToast={onToast}
      />
    </div>
  );
}
