import {
  memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent, type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button, IconButton } from '../../../components/ui';
import { native, nativeAvailable } from '../../../lib/native';
import { modLabel } from '../../../lib/shortcut';
import type { AcpAttachment } from '../../../types/acp';
import type { TeamMemberRecord } from '../../../types/team';
import {
  ACP_IMAGE_BYTES, ACP_IMAGE_LIMIT, ACP_IMAGE_TYPES, baseName, readBase64, validateImageDataUrl,
} from '../../sessions/acp/composerModel';
import { MAX_MAILBOX_BYTES, utf8ByteLength } from '../teamModel';
import { TeamTaskPicker } from '../TeamTaskPicker';
import { activeMentionCaret, hasMentionTrigger, insertMention, mailRecipient, mentionAt, mentionChoices } from './mentions';
import { BROADCAST, type TeamViewState } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type Mail = TeamViewState['mail'];

type PopoverChoice =
  | { kind: 'member'; id: string; name: string; toolId: string; detail?: string }
  | { kind: 'file'; path: string };

const MAX_FILE_MENTIONS = 10;

type Props = {
  teamId: string;
  workspaceDir: string;
  members: readonly TeamMemberRecord[];
  hasTasks: boolean;
  readDraft: () => Mail;
  resetSeq: number;
  busy: boolean;
  sending: boolean;
  error: string;
  onSyncDraft: (next: Mail) => void;
  onSend: (to: string, draft: Mail) => void;
};

/**
 * Permanent bottom unified Command Composer (R2, R11):
 * - Zero-JS-reflow CSS Grid mirror auto-sizing + local `contain: layout style`
 * - Local draft state with silent memory sync so typing never re-renders TeamPage or main canvases
 * - `React.memo` boundary + `bodyRef`/`caretRef` + O(1) `@` short-circuit so ordinary typing & IME
 *   never trigger redundant `onSelect` re-renders or regex/file scans
 * - Supports `@member` / `@everyone` / `@file`, image & file attachments, `Cmd/Ctrl+Enter` send,
 *   and lightweight secondary options (`inboxOnly`, linked task).
 */
export const TeamCommandBar = memo(function TeamCommandBar({
  teamId,
  workspaceDir,
  members,
  hasTasks,
  readDraft,
  resetSeq,
  busy,
  sending,
  error,
  onSyncDraft,
  onSend,
}: Props) {
  const { t, i18n } = useTranslation();
  const listId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const caretRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const nextCaretRef = useRef<number | null>(null);

  // Isolated draft state: keystrokes stay inside TeamCommandBar and sync silently to team memory.
  const [mail, setMail] = useState<Mail>(() => readDraft());
  const mailRef = useRef<Mail>(mail);
  const bodyRef = useRef<string>(mail.body);
  const seenResetRef = useRef(resetSeq);

  function patchMail(patch: Partial<Mail>) {
    const next: Mail = { ...mailRef.current, ...patch };
    mailRef.current = next;
    bodyRef.current = next.body;
    setMail(next);
    onSyncDraft(next);
  }

  useEffect(() => {
    if (resetSeq === seenResetRef.current) return;
    seenResetRef.current = resetSeq;
    const next = readDraft();
    mailRef.current = next;
    bodyRef.current = next.body;
    setMail(next);
    setAsking(false);
    setMentionCaret(null);
    setDismissed(null);
  }, [resetSeq, readDraft]);

  // Only populated while the caret sits inside an active `@`/`＠` mention context.
  const [mentionCaret, setMentionCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<{ start: number; text: string } | null>(null);
  const [active, setActive] = useState(0);
  const [asking, setAsking] = useState(false);
  const [fileResults, setFileResults] = useState<string[]>([]);
  const [attachError, setAttachError] = useState('');

  const everyone = t('sessions.teamMailboxBroadcast');
  const lead = useMemo(() => members.find((member) => member.isLead) ?? null, [members]);
  const defaultTo = lead?.id ?? BROADCAST;

  const people = useMemo(() => members.map((member, index) => {
    const same = members.filter((other) => other !== member && other.name.trim().toLowerCase() === member.name.trim().toLowerCase());
    const role = member.role.trim();
    const detail = !same.length ? undefined : role && !same.some((other) => other.role.trim() === role) ? role : `#${index + 1}`;
    return { id: member.id, name: member.name, toolId: member.toolId, detail };
  }), [members]);

  const targets = useMemo(() => [
    ...people,
    ...['zh', 'en'].map((language) => ({ id: BROADCAST, name: i18n.getFixedT(language)('sessions.teamMailboxBroadcast') })),
  ], [people, i18n]);

  // O(1) short-circuit: skip mention regex scanning completely when the body has no `@` or `＠`.
  const hasAtSign = hasMentionTrigger(mail.body);
  // Empty `mail.to` defaults to Team Lead; explicit `BROADCAST` persists in memory.state.mail.to.
  const effectiveTo = mail.to || defaultTo;
  const baseRecipient = targets.some((target) => target.id === effectiveTo) ? effectiveTo : defaultTo;
  const recipient = useMemo(() => {
    if (!hasAtSign) {
      return { to: baseRecipient, key: '', issue: null };
    }
    return mailRecipient({ ...mail, to: baseRecipient }, targets, BROADCAST);
  }, [hasAtSign, mail, baseRecipient, targets]);

  const nameOf = (id: string) => {
    const person = people.find((item) => item.id === id);
    return person ? person.name + (person.detail ? ` (${person.detail})` : '') : everyone;
  };

  const mention = !hasAtSign || mentionCaret === null || composingRef.current
    ? null
    : mentionAt(mail.body, mentionCaret);
  const mentionHidden = !!mention && dismissed?.start === mention.start && mail.body.startsWith(dismissed.text, mention.start);
  const activeMention = mention && !mentionHidden ? mention : null;

  // Query workspace files only when `@` popover is actively open.
  const mentionQuery = activeMention?.query ?? null;
  useEffect(() => {
    if (mentionQuery === null || !nativeAvailable || !workspaceDir.trim()) {
      setFileResults((prev) => (prev.length ? [] : prev));
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      void native.workspaceListFiles(workspaceDir, mentionQuery, MAX_FILE_MENTIONS).then(
        (res) => {
          if (current) setFileResults(Array.isArray(res?.files) ? res.files : []);
        },
        () => {
          if (current) setFileResults([]);
        },
      );
    }, 90);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [mentionQuery, workspaceDir]);

  const choices = useMemo<PopoverChoice[]>(() => {
    if (!activeMention) return [];
    const memberMatches = mentionChoices(activeMention.query, [
      ...people,
      { id: BROADCAST, name: everyone, toolId: '', detail: undefined },
    ]).map((item): PopoverChoice => ({ kind: 'member', ...item }));
    const fileMatches = fileResults.map((path): PopoverChoice => ({ kind: 'file', path }));
    return [...memberMatches, ...fileMatches];
  }, [activeMention, people, everyone, fileResults]);

  const open = choices.length > 0;
  const current = open ? Math.min(active, choices.length - 1) : 0;

  useEffect(() => { setActive(0); }, [activeMention?.start, activeMention?.query]);
  useEffect(() => {
    if (dismissed && !mail.body.startsWith(dismissed.text, dismissed.start)) setDismissed(null);
  }, [mail.body, dismissed]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${current}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, current, listId]);
  useLayoutEffect(() => {
    if (nextCaretRef.current === null) return;
    inputRef.current?.setSelectionRange(nextCaretRef.current, nextCaretRef.current);
    caretRef.current = nextCaretRef.current;
    nextCaretRef.current = null;
  }, [mail.body]);

  const attachments = mail.attachments ?? [];

  function syncMentionCaret(text: string, selectionStart: number | null, selectionEnd: number | null = selectionStart) {
    caretRef.current = selectionStart;
    if (composingRef.current) return;
    if (selectionStart !== selectionEnd) {
      setMentionCaret((prev) => (prev === null ? prev : null));
      return;
    }
    const nextCaret = activeMentionCaret(text, selectionStart);
    setMentionCaret((prev) => (prev === nextCaret ? prev : nextCaret));
  }

  function choose(index: number) {
    if (!activeMention || mentionCaret === null) return;
    const picked = choices[index];
    if (!picked) return;
    const currentBody = mailRef.current.body;
    if (picked.kind === 'member') {
      const next = insertMention(currentBody, mentionCaret, activeMention.start, picked, targets);
      if (next.body !== currentBody) nextCaretRef.current = next.caret;
      setMentionCaret(null);
      setDismissed({ start: activeMention.start, text: '@' + picked.name.trim() });
      setAsking(false);
      patchMail({ body: next.body, mention: next.mention });
      return;
    }
    const head = currentBody.slice(0, activeMention.start) + '@' + picked.path;
    const tail = currentBody.slice(mentionCaret);
    const nextBody = head + (/^\s/.test(tail) ? '' : ' ') + tail;
    nextCaretRef.current = head.length + 1;
    setMentionCaret(null);
    setDismissed({ start: activeMention.start, text: '@' + picked.path });
    const currentAttachments = mailRef.current.attachments ?? [];
    const nextAttachments = currentAttachments.some((item) => item.type === 'file' && item.path === picked.path)
      ? currentAttachments
      : [...currentAttachments, { type: 'file', path: picked.path } as AcpAttachment];
    patchMail({ body: nextBody, attachments: nextAttachments });
  }

  function handleBodyChange(nextValue: string, selectionStart: number | null) {
    setAsking(false);
    patchMail({ body: nextValue });
    syncMentionCaret(nextValue, selectionStart, selectionStart);
  }

  function handleSelect(selectionStart: number, selectionEnd: number) {
    syncMentionCaret(bodyRef.current, selectionStart, selectionEnd);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!blocked) submit();
      return;
    }
    if (!open || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key === 'ArrowDown') setActive((current + 1) % choices.length);
    else if (event.key === 'ArrowUp') setActive((current + choices.length - 1) % choices.length);
    else if (event.key === 'Enter' || event.key === 'Tab') choose(current);
    else if (event.key === 'Escape') setDismissed({ start: activeMention!.start, text: mail.body[activeMention!.start] });
    else return;
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
  }

  async function handlePickFiles() {
    if (!nativeAvailable) return;
    setAttachError('');
    try {
      const selected = await openFileDialog({ multiple: true, directory: false, defaultPath: workspaceDir || undefined });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      const currentAttachments = mailRef.current.attachments ?? [];
      const next = [...currentAttachments];
      for (const path of paths) {
        if (!path || next.some((item) => item.type === 'file' && item.path === path)) continue;
        next.push({ type: 'file', path });
      }
      patchMail({ attachments: next });
    } catch {
      setAttachError(t('sessions.launcherFilePickFailed'));
    }
  }

  async function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...(event.clipboardData?.files ?? [])].filter((file) => ACP_IMAGE_TYPES.includes(file.type));
    if (!files.length) return;
    event.preventDefault();
    setAttachError('');
    const currentAttachments = mailRef.current.attachments ?? [];
    const currentImages = currentAttachments.filter((item) => item.type === 'image').length;
    const next = [...currentAttachments];
    for (const file of files) {
      if (currentImages + (next.length - currentAttachments.length) >= ACP_IMAGE_LIMIT) {
        setAttachError(t('sessions.teamCommandImageLimit'));
        break;
      }
      if (file.size > ACP_IMAGE_BYTES) {
        setAttachError(t('sessions.teamCommandImageTooLarge'));
        continue;
      }
      try {
        const dataBase64 = await readBase64(file);
        const valid = await validateImageDataUrl(file.type, dataBase64);
        if (!valid) continue;
        next.push({ type: 'image', mimeType: file.type, dataBase64 });
      } catch {
        // Ignore unreadable image blob.
      }
    }
    if (next.length !== currentAttachments.length) {
      patchMail({ attachments: next });
    }
  }

  function removeAttachment(index: number) {
    const currentAttachments = mailRef.current.attachments ?? [];
    const next = currentAttachments.filter((_, idx) => idx !== index);
    patchMail({ attachments: next });
  }

  function pick(to: string) {
    setAsking(false);
    patchMail(recipient.key ? { to, mention: { to, key: recipient.key } } : { to });
  }

  function submit() {
    if (recipient.to === null) setAsking(true);
    else onSend(recipient.to, mailRef.current);
  }

  const targetHasTerminal = useMemo(() => {
    if (!attachments.length) return false;
    if (recipient.to === BROADCAST) return members.some((member) => member.launchMode === 'terminal');
    const target = members.find((member) => member.id === recipient.to);
    return target?.launchMode === 'terminal';
  }, [attachments.length, recipient.to, members]);

  const bytes = utf8ByteLength(mail.body);
  const tooLong = bytes > MAX_MAILBOX_BYTES;
  const blocked = !mail.body.trim() || tooLong || busy;

  const recipientOptions = useMemo(() => [
    ...(lead ? [{ value: lead.id, label: `${lead.name} (${t('sessions.teamLeadBadge')})` }] : []),
    { value: BROADCAST, label: everyone },
    ...people
      .filter((person) => person.id !== lead?.id)
      .map(({ id, name, detail }) => ({ value: id, label: name, detail })),
  ], [lead, everyone, people, t]);

  return (
    <div className={styles.commandBarWrap}>
      <div className={styles.commandBar} data-team-composer="" data-team-command-bar="" aria-busy={sending}>
        {open && (
          <ul
            className={styles.mentions}
            id={listId}
            role="listbox"
            aria-label={t('sessions.teamMailMentionList')}
            data-team-mentions=""
          >
            {choices.map((choice, index) => (
              <li
                key={choice.kind === 'member' ? `m:${choice.id}` : `f:${choice.path}`}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === current}
                data-team-mention={choice.kind === 'member' ? choice.id : `file:${choice.path}`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => { if (index !== current) setActive(index); }}
                onClick={() => choose(index)}
              >
                {choice.kind === 'member' ? (
                  <>
                    {choice.toolId ? <ToolIcon toolId={choice.toolId} size={16} /> : <Icon name="user" size={15} />}
                    <span data-name="">{choice.name}</span>
                    {choice.detail && <span data-detail="">{choice.detail}</span>}
                  </>
                ) : (
                  <>
                    <Icon name="file" size={14} />
                    <span data-name="">{choice.path}</span>
                    <span data-detail="">{t('sessions.teamCommandFileRef')}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}

        {error && <p className={styles.error} role="alert" data-team-error="">{t('sessions.teamMailNotSent')} {error}</p>}
        {attachError && <p className={styles.error} role="alert">{attachError}</p>}

        {attachments.length > 0 && (
          <div className={styles.commandTray} data-team-attachments="">
            {attachments.map((att, index) => (
              <span key={index} className={styles.attachChip}>
                <Icon name={att.type === 'image' ? 'image' : 'file'} size={12} />
                <span>{att.type === 'file' ? baseName(att.path) : t('sessions.teamCommandImageChip', { index: index + 1 })}</span>
                <button
                  type="button"
                  className={styles.attachRemove}
                  aria-label={t('common.dialog.close')}
                  onClick={() => removeAttachment(index)}
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {targetHasTerminal && (
          <p className={styles.quiet} data-team-attachment-terminal-hint="">
            {t('sessions.teamCommandAttachmentTerminalHint')}
          </p>
        )}

        {mail.optionsOpen && (
          <div className={styles.composerOptions}>
            {hasTasks && (
              <TeamTaskPicker
                teamId={teamId}
                label={t('sessions.teamMailLinkTask')}
                selected={mail.task ? [mail.task] : []}
                onChange={([task]) => patchMail({ task: task ?? null })}
              />
            )}
            <label className={styles.check}>
              <input
                type="checkbox"
                data-team-inbox-only=""
                checked={mail.inboxOnly}
                onChange={(event) => patchMail({ inboxOnly: event.currentTarget.checked })}
              />
              <span>{t('sessions.teamMailboxInboxOnly')}</span>
            </label>
          </div>
        )}

        {/* R11 zero-JS-reflow CSS Grid mirror container with local layout/style containment */}
        <div className={styles.commandInputGrid}>
          <div aria-hidden="true" className={styles.commandInputMirror}>
            {`${mail.body}\u200b`}
          </div>
          <textarea
            ref={inputRef}
            className={styles.commandInput}
            rows={1}
            data-team-mailbox-input=""
            aria-label={t('sessions.teamCommandPlaceholder')}
            placeholder={t('sessions.teamCommandPlaceholder', { shortcut: `${modLabel}+Enter` })}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={open ? listId : undefined}
            aria-activedescendant={open ? `${listId}-${current}` : undefined}
            value={mail.body}
            onChange={(event) => handleBodyChange(event.currentTarget.value, event.currentTarget.selectionStart)}
            onSelect={(event) => handleSelect(event.currentTarget.selectionStart, event.currentTarget.selectionEnd)}
            onBlur={() => {
              composingRef.current = false;
              if (mentionCaret !== null) setMentionCaret(null);
            }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const nextValue = event.currentTarget.value;
              const pos = event.currentTarget.selectionStart;
              if (nextValue !== bodyRef.current) {
                patchMail({ body: nextValue });
              }
              syncMentionCaret(nextValue, pos, event.currentTarget.selectionEnd);
            }}
            onPaste={(event) => void handlePaste(event)}
            onKeyDown={handleKeyDown}
          />
        </div>

        {bytes > MAX_MAILBOX_BYTES * 0.75 && (
          <span className={styles.quiet} data-over={tooLong || undefined} role={tooLong ? 'alert' : undefined}>
            {tooLong ? t('sessions.teamMailboxTooLarge') : `${bytes} / ${MAX_MAILBOX_BYTES} B`}
          </span>
        )}

        {asking && recipient.issue && (
          <div className={styles.composerOptions} data-team-mail-who={recipient.issue.kind}>
            <p className={styles.warnBanner} role="alert">
              {t(`sessions.teamMailWho_${recipient.issue.kind}`, { name: recipient.issue.name })}
            </p>
            <div className={styles.whoButtons}>
              {recipient.issue.choices.map((to) => (
                <Button
                  key={to}
                  size="sm"
                  data-team-mail-to={to}
                  disabled={blocked}
                  onClick={() => { setAsking(false); onSend(to, mailRef.current); }}
                >
                  {t('sessions.teamMailSendTo', { name: nameOf(to) })}
                </Button>
              ))}
            </div>
          </div>
        )}

        {sending && <span className={styles.quiet} role="status" data-team-mail-sending="">{t('sessions.teamMailSending')}</span>}

        <div className={styles.composerBar}>
          <FilterSelect
            className={styles.recipient}
            label={t('sessions.teamMailboxRecipient')}
            value={recipient.to ?? ''}
            placeholder={t('sessions.teamMailPickRecipient')}
            triggerData={{ 'data-team-mail-recipient': recipient.to ?? '' }}
            options={recipientOptions}
            onChange={pick}
          />
          {nativeAvailable && (
            <IconButton
              size="sm"
              aria-label={t('sessions.teamCommandAttachFile')}
              title={t('sessions.teamCommandAttachFile')}
              data-team-attach-file=""
              icon={<Icon name="paperclip" size={14} />}
              onClick={() => void handlePickFiles()}
            />
          )}
          <IconButton
            size="sm"
            aria-label={t('sessions.teamMailOptions')}
            title={t('sessions.teamMailOptions')}
            aria-expanded={mail.optionsOpen}
            data-team-mail-options=""
            data-active={mail.inboxOnly || !!mail.task || undefined}
            icon={<Icon name="sliders" size={14} />}
            onClick={() => patchMail({ optionsOpen: !mailRef.current.optionsOpen })}
          />
          <Button
            size="sm"
            variant="secondary"
            data-team-mailbox-send=""
            loading={sending}
            disabled={blocked}
            onClick={submit}
          >
            {t('sessions.teamMailboxSend')}
          </Button>
        </div>
      </div>
    </div>
  );
});
