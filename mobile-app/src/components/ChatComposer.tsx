import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  acpSettings,
  type AcpSetting,
} from '@cliora/features/sessions/acp/composerModel';
import { visibleControls } from '@cliora/features/sessions/acp/acpView';
import { forceStopAvailable, runningAlternative, turnAction, type TurnAction } from '@cliora/lib/acpSendPolicy';
import { ACP_LEGACY_MODEL_CONFIG, type AcpSessionSnapshot } from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { formatCompactImageSize } from '../lib/imageAttachmentCompressor';
import { useComposerPicker } from './chat/useComposerPicker';
import { clipboardPictures, pictureErrorKey, readPictures, type DraftImage } from '../models/draftPictures';
import type { CapabilitySet } from '../models/companionModels';
import type { RemoteAcpAttachment } from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { DraftPictures } from './DraftPictures';
import { PromptSheet } from './chat/PromptSheet';
import { SessionSettings } from './chat/SettingRow';
import { useVoiceDictation } from './chat/useVoiceDictation';
import { IconArrowUp, IconChevronRight, IconMic, IconPlus, IconX } from './Icons';
import { IconButton, ListGroup, ListRow } from './ui';
import styles from './ChatComposer.module.css';

type ChatComposerProps = {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  /** A turn runs or waits: a message joins the queue and the turn can be stopped. */
  turnActive: boolean;
  capabilities: CapabilitySet;
  draftText: string;
  draftImages: readonly DraftImage[];
  sending: boolean;
  /** The result of the last send is not known yet. */
  submissionLocked: boolean;
  stoppingSince: number | null;
  /** Put the caret in the input right away: the person has just asked to write. */
  autoFocus: boolean;
  /** True while speech is being heard. */
  dictatingRef: React.RefObject<boolean>;
  onDraftTextChange: (next: string | ((draft: string) => string)) => void;
  onAddImages: (items: DraftImage[]) => void;
  onRemoveImage: (id: string) => void;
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
  const insertion = useRef<{ draft: string; at: number } | null>(null);
  const [composing, setComposing] = useState(false);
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
      const saved = separator === '\n' ? insertion.current : null;
      const at = saved && saved.draft === draft ? saved.at
        : document.activeElement === inputRef.current ? Math.min(caretRef.current, draft.length) : draft.length;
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

  const picker = useComposerPicker({
    snapshot,
    hostId,
    draft: draftText,
    caret,
    enabled: writable && sheet === null,
    composing,
    setDraft,
  });

  /* ---------- Pictures ---------- */

  const pictures = snapshot.agent?.promptCapabilities?.image !== false;
  const batch = useRef<object | null>(null);
  const [reading, setReading] = useState(false);
  const [imageProblem, setImageProblem] = useState<ReturnType<typeof pictureErrorKey> | null>(null);
  const cancelPictures = () => {
    batch.current = null;
    setReading(false);
  };
  useLayoutEffect(() => {
    if (!pictures || !writable) cancelPictures();
    return () => { batch.current = null; };
  }, [hostId, snapshot.id, pictures, writable]);

  const addPictureFiles = async (picked: readonly File[]) => {
    if (!picked.length || batch.current || !writable || sending || submissionLocked) return;
    if (!pictures) {
      setImageProblem('acp.attachError.capability_unsupported');
      return;
    }
    const mine = {};
    batch.current = mine;
    setReading(true);
    setImageProblem(null);
    const result = await readPictures(draftImages, picked, () => batch.current === mine);
    if (!result || batch.current !== mine) return;
    cancelPictures();
    setImageProblem(result.problem ? pictureErrorKey(result.problem) : null);
    if (result.added.length) onAddImages(result.added);
    if (result.compressed) onToast(t('chat.imageCompressed', { size: formatCompactImageSize(result.compressed) }));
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
  const unsupported = !pictures && draftImages.length > 0;
  const canSend = writable && hasContent && !sending && !submissionLocked && !reading && !unsupported;

  const send = async () => {
    if (!canSend || batch.current) return;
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
  const addThen = (action: () => void) => () => {
    setSheet(null);
    action();
  };

  const queued = snapshot.queue?.items?.length ?? 0;
  const modeChoice = turnActive && hasContent && steerable;
  const queueSummary = t(snapshot.queue?.paused ? 'chat.queuedPaused' : 'chat.queued', { count: queued });
  const visibleSuggestions = !turnActive && writable && !sending && !submissionLocked && !reading && !hasContent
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
      {picker.panel}
      <div className={styles.extras}>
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
        {reading ? (
          <div className={styles.state} role="status" data-testid="composer-image-processing">
            <span>{t('newChat.imagesProcessing')}</span>
            <button type="button" className={styles.stateAction} onClick={cancelPictures}>{t('common.cancel')}</button>
          </div>
        ) : (imageProblem || unsupported) && (
          <div className={`${styles.state} ${styles.problem}`} role="alert" data-testid="composer-image-problem">
            <span>{t(imageProblem ?? 'acp.attachError.capability_unsupported')}</span>
            {!unsupported && (
              <IconButton label={t('common.close')} onClick={() => setImageProblem(null)}><IconX size={16} /></IconButton>
            )}
          </div>
        )}
      </div>
      {(queued > 0 || snapshot.queue?.paused || modeChoice) && (
        <div className={styles.routing}>
          {(queued > 0 || snapshot.queue?.paused) && (
            <button type="button" className={styles.queue} onClick={onOpenQueue} data-testid="composer-queue-strip"
              aria-haspopup="dialog" aria-label={queueSummary} data-paused={snapshot.queue?.paused || undefined}>
              <span>{modeChoice ? t(snapshot.queue?.paused ? 'chat.pausedCount' : 'chat.waitingCount', { count: queued }) : queueSummary}</span>
              <IconChevronRight size={15} />
            </button>
          )}
          {modeChoice && (
            <div className={styles.modes} role="radiogroup" aria-label={t('chat.sendAs')}>
              <button type="button" role="radio" aria-checked={!steer} aria-label={t('chat.queue')} className={styles.mode}
                onClick={() => setSteerChosen(false)} data-testid="composer-mode-queue">
                <span>{queued > 0 ? t('chat.queueShort') : t('chat.queue')}</span>
              </button>
              <button type="button" role="radio" aria-checked={steer} className={styles.mode}
                onClick={() => setSteerChosen(true)} data-testid="composer-steer-toggle">
                <span>{t('chat.steer')}</span>
              </button>
            </div>
          )}
        </div>
      )}
      <div className={styles.box}>
        <DraftPictures images={draftImages} disabled={reading || sending || submissionLocked} onRemove={id => {
          setImageProblem(null);
          onRemoveImage(id);
        }} />
        <div className={styles.line}>
          <IconButton label={t('chat.add')} disabled={!writable} onClick={() => {
            const at = inputRef.current?.selectionStart ?? caretRef.current;
            insertion.current = { draft: draftText, at };
            setCaret(at);
            setSheet('add');
          }} testId="composer-add-btn">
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
            {...picker.aria}
            onCompositionStart={() => {
              composingRef.current = true;
              setComposing(true);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              setComposing(false);
            }}
            onBlur={event => {
              setCaret(event.currentTarget.selectionStart);
              composingRef.current = false;
              setComposing(false);
            }}
            onChange={(event) => {
              onDraftTextChange(event.target.value);
              setCaret(event.target.selectionStart ?? event.target.value.length);
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length)}
            onPaste={(event) => {
              if (!writable) return;
              const pastedImages = clipboardPictures(event.clipboardData);
              if (pastedImages.length === 0) return;
              event.preventDefault();
              void addPictureFiles(pastedImages);
            }}
            onKeyDown={(event) => {
              if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (picker.keyDown(event)) return;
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
          {pictures && !reading && !sending && !submissionLocked && <ListRow title={t('chat.add.image')} onClick={addThen(() => fileRef.current?.click())} testId="composer-attach-btn" />}
          <ListRow title={t('chat.add.prompt')} onClick={() => setSheet('prompts')} testId="composer-prompts-btn" />
          {(snapshot.commands?.length ?? 0) > 0 && (
            <ListRow title={t('chat.add.command')} end="/" onClick={addThen(() => picker.show('slash'))} testId="composer-command-btn" />
          )}
          {snapshot.services?.files !== false && (
            <ListRow title={t('chat.add.file')} end="@" onClick={addThen(() => picker.show('mention'))} testId="composer-mention-btn" />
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
