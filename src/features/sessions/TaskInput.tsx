import { useCallback, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type Ref, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { native } from '../../lib/native';
import { useRemoteIdentity } from '../../lib/remoteReads';
import type { AcpWorktreeChanges } from '../../types/acp';
import type { PromptContext, PromptSummary } from '../../types/prompts';
import { notifyPromptsChanged, promptContextKey } from '../prompts/usePromptQuery';
import { hasPromptTemplateVariables } from '../prompts/promptTemplate';
import { PromptTemplateDialog } from '../prompts/PromptTemplateDialog';
import { insertMention, mentionQuery, removeMentionToken, slashQuery } from './acp/composerModel';
import { useImeGuard } from '../../lib/useImeGuard';
import { useTaskMentions, type TaskMention } from './useTaskMentions';
import styles from './TaskInput.module.css';

type Starter = { kind: 'starter'; name: string; key: string; detail: string };
type Choice = TaskMention | Starter;
export type TaskInputActions = { open: (prefix: '@' | '/') => void };
type Props = Omit<ComponentPropsWithoutRef<'textarea'>, 'value' | 'onChange'> & {
  field: RefObject<HTMLTextAreaElement | null>;
  suggestions?: Ref<TaskInputActions>;
  active: boolean;
  source: string;
  directory: string | null;
  context: PromptContext | null;
  value: string;
  onChange: (text: string) => void;
  onCaret?: (position: number) => void;
  onReading: (busy: boolean) => void;
  onAttachChanges?: (changes: AcpWorktreeChanges) => void;
};

/** Shared task field for Home and the workbench. Suggestions only edit the draft.
 * The caller decides which shortcut starts a new session after the list closes. */
export function TaskInput({
  field, suggestions, active, source, directory, context, value, onChange, onKeyDown, onCaret, onReading, onAttachChanges, ...props
}: Props) {
  const { t } = useTranslation();
  const ime = useImeGuard();
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [caret, setCaret] = useState(0);
  const [range, setRange] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // Opening the toolbar suggestions must not change the draft. Only a selection
  // inserts text. Typing in the field resumes ordinary editing.
  const [manual, setManual] = useState<'@' | '/' | null>(null);
  const [selected, setSelected] = useState('');
  const [read, setRead] = useState<{ prompt: PromptSummary; failed: boolean } | null>(null);
  const [pendingTemplate, setPendingTemplate] = useState<{
    promptId: string;
    title: string;
    body: string;
    before: string;
    after: string;
    context: PromptContext;
  } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const host = useRemoteIdentity(context?.targetId);
  const scope = JSON.stringify([source, directory, host, context && promptContextKey(context)]);
  useLayoutEffect(() => { setPendingTemplate(null); }, [scope, value, active]);
  const enabled = active && focused && !range && !composing && !dismissed;
  const mention = enabled && manual !== '/' && (directory || context)
    ? (manual === '@' ? { query: '', start: caret } : mentionQuery(value, caret)) : null;
  const slash = enabled && !mention ? (manual === '/' ? '' : slashQuery(value, caret)?.toLowerCase()) : null;
  const mentions = useTaskMentions(directory, mention?.query ?? null, context, !!onAttachChanges, scope);
  const starters: Starter[] = slash == null ? [] : [
    { name: 'plan', detail: t('sessions.launcherSlashPlan') },
    { name: 'review', detail: t('sessions.launcherSlashReview') },
    { name: 'fix', detail: t('sessions.launcherSlashFix') },
    { name: 'test', detail: t('sessions.launcherSlashTest') },
  ].filter(item => item.name.includes(slash) || item.detail.toLowerCase().includes(slash))
    .map(item => ({ ...item, kind: 'starter', key: item.name }));
  const items: Choice[] = mention ? mentions.items : starters;
  const open = !!mention || starters.length > 0;
  // Do not make a prompt the implicit Enter target while files for this exact
  // query are loading. An explicit pointer or keyboard choice always wins.
  const chosen = items.findIndex(item => item.key === selected);
  const current = chosen >= 0 ? chosen : mention && mentions.pendingFolder ? -1 : 0;
  const choice = items[current];
  const reading = !!read && !read.failed;
  const error = read?.failed ? t('prompts.readFailed') : mentions.error;
  const loading = reading ? t('prompts.loading') : mentions.loading;
  const heading = mention ? t('sessions.launcherMentionTitle') : t('sessions.launcherSlashHintTitle');

  useImperativeHandle(suggestions, () => ({
    open(prefix) {
      const input = field.current;
      if (!active || !input) return;
      const end = input.selectionEnd;
      input.focus({ preventScroll: true });
      input.setSelectionRange(end, end);
      setCaret(end);
      setRange(false);
      setDismissed(false);
      setManual(prefix);
    },
  }), [active, field]);

  // Invalidate the body read on the same commit as the edit, host change or dismissal.
  useLayoutEffect(() => {
    setSelected('');
    setRead(null);
    return () => {
      controller.current?.abort();
      controller.current = null;
    };
  }, [enabled, scope, value, caret, manual]);
  useLayoutEffect(() => { if (!enabled) setManual(null); }, [enabled]);
  useLayoutEffect(() => {
    if (!reading) return;
    onReading(true);
    return () => onReading(false);
  }, [reading, onReading]);
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || pendingCaret.current === null) return;
    const next = pendingCaret.current;
    pendingCaret.current = null;
    input.focus({ preventScroll: true });
    input.setSelectionRange(next, next);
  }, [value, dismissed, field]);

  // Put the list outside the writing surface. Typing never moves the launch controls.
  useLayoutEffect(() => {
    const popup = menu.current;
    const card = field.current?.parentElement;
    if (!open || !popup || !card) return;
    function place() {
      const box = card!.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 20;
      const above = box.top - 56;
      const up = below < 190 && above > below;
      popup!.dataset.side = up ? 'above' : 'below';
      popup!.style.maxHeight = `${Math.min(310, Math.max(112, up ? above : below))}px`;
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(card);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [open, field]);
  useLayoutEffect(() => {
    const view = list.current;
    const option = view?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!option || !view) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < view.scrollTop) view.scrollTop = top;
    else if (bottom > view.scrollTop + view.clientHeight) view.scrollTop = bottom - view.clientHeight;
  }, [current, choice?.key, loading, error]);

  const track = useCallback((input: HTMLTextAreaElement) => {
    setRange(input.selectionStart !== input.selectionEnd);
    setCaret(input.selectionStart);
    onCaret?.(input.selectionStart);
  }, [onCaret]);
  // A programmatic caret move, including the attachment controls, has no key or click event.
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || !focused) return;
    const update = () => track(input);
    input.addEventListener('selectionchange', update);
    return () => input.removeEventListener('selectionchange', update);
  }, [field, focused, track]);
  function insert(next: { text: string; caret: number }) {
    pendingCaret.current = next.caret;
    setCaret(next.caret);
    onCaret?.(next.caret);
    setDismissed(true);
    onChange(next.text);
  }
  async function insertPrompt(prompt: PromptSummary) {
    if (!mention || !context || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setRead({ prompt, failed: false });
    try {
      const doc = await native.getPrompt(context, prompt.id, prompt.version, { signal: request.signal });
      if (request.signal.aborted) return;
      if (!doc?.body || doc.id !== prompt.id || doc.version !== prompt.version) throw new Error();
      // Keep both sides of the mention intact. Secret references stay opaque text.
      const before = value.slice(0, mention.start);
      const after = manual ? value.slice(caret) : value.slice(caret).replace(/^\S*/, '');
      if (hasPromptTemplateVariables(doc.body)) {
        setDismissed(true);
        setPendingTemplate({
          promptId: prompt.id,
          title: doc.title || prompt.title,
          body: doc.body,
          before,
          after,
          context,
        });
      } else {
        insert({ text: before + doc.body + after, caret: before.length + doc.body.length });
        void native.recordPromptUsage(context, prompt.id, null, true).then(notifyPromptsChanged).catch(() => {});
      }
    } catch {
      if (!request.signal.aborted) setRead({ prompt, failed: true });
    } finally {
      if (controller.current === request) controller.current = null;
    }
  }
  function apply(item: Choice) {
    if (reading) return;
    if (item.kind === 'starter') {
      const command = `/${item.name}`;
      const after = manual ? ` ${value}` : value.slice(caret).replace(/^\S*/, '');
      const text = after.trim() ? command + after : `${command} ${item.detail}`;
      insert({ text, caret: after.trim() ? command.length + (after.startsWith(' ') ? 1 : 0) : text.length });
    } else if (mention) {
      if (item.kind === 'file') {
        if (manual) {
          const before = value.slice(0, caret).replace(/\S$/, '$& ');
          const next = insertMention(before, before.length, before.length, item.path);
          insert({ ...next, text: next.text + value.slice(caret).replace(/^ /, '') });
        } else insert(insertMention(value, mention.start, caret, item.path));
      } else if (item.kind === 'git' && onAttachChanges) {
        onAttachChanges(item.changes);
        insert(manual ? { text: value, caret } : removeMentionToken(value, mention.start, caret));
      } else if (item.kind === 'prompt') void insertPrompt(item.prompt);
    }
  }
  function close() {
    setDismissed(true);
    field.current?.focus({ preventScroll: true });
  }
  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (ime.isImeEvent(event)) {
      // Keep the native candidate confirmation but stop the launcher's outer shortcuts.
      event.stopPropagation();
      return;
    }
    if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (open && !event.altKey && !event.shiftKey) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length && !reading) {
          const next = event.key === 'ArrowDown' ? current + 1 : (current <= 0 ? items.length : current) - 1;
          setSelected(items[next % items.length].key);
        }
        return;
      }
      if (event.key === 'Enter' || (event.key === 'Tab' && choice && !reading)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && choice && !reading) apply(choice);
        return;
      }
    }
    onKeyDown?.(event);
  }

  return <>
    <textarea {...props} ref={field} value={value}
      aria-autocomplete="list" aria-haspopup="listbox" aria-controls={open ? id : undefined}
      aria-activedescendant={open && choice ? `${id}-${current}` : undefined}
      onFocus={event => { setFocused(true); track(event.currentTarget); }}
      onBlur={event => {
        ime.reset();
        setComposing(false);
        if (!menu.current?.contains(event.relatedTarget)) setFocused(false);
      }}
      onCompositionStart={() => { ime.onCompositionStart(); setComposing(true); }}
      onCompositionEnd={() => { ime.onCompositionEnd(); setComposing(false); }}
      onChange={event => {
        setManual(null);
        pendingCaret.current = null;
        setDismissed(false);
        track(event.currentTarget);
        onChange(event.currentTarget.value);
      }}
      onSelect={event => track(event.currentTarget)}
      onKeyDown={handleKey}
    />
    {open && <div className={styles.popup} ref={menu}
      data-launcher-mention-menu={mention ? '' : undefined} data-launcher-slash-menu={!mention ? '' : undefined}
      onMouseDown={event => event.preventDefault()}
      onBlur={event => { if (event.relatedTarget !== field.current && !event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}
    >
      <div className={styles.header}>
        <strong>{heading}</strong>
        <span>{t('sessions.launcherSuggestionsKeys')}</span>
      </div>
      <div className={styles.list} ref={list} id={id} role="listbox" aria-label={heading} aria-busy={!!loading}>
        {items.map((item, index) => {
          const label = item.kind === 'git' ? t('sessions.launcherMentionGitCurrent')
            : item.kind === 'prompt' ? item.prompt.title : item.kind === 'file' ? item.path : `/${item.name}`;
          const detail = item.kind === 'git' ? t('sessions.launcherMentionGitCount', { count: item.changes.files.length })
            : item.kind === 'prompt' ? t('sessions.launcherMentionPrompts') : item.kind === 'starter' ? item.detail : '';
          return <button key={item.key} type="button" role="option" id={`${id}-${index}`} tabIndex={-1}
            aria-selected={index === current} aria-disabled={reading || undefined} data-kind={item.kind} title={[label, detail].filter(Boolean).join(' · ')}
            onMouseMove={() => { if (!reading) setSelected(item.key); }} onClick={() => apply(item)}>
            <Icon name={item.kind === 'git' ? 'gitCompare' : item.kind === 'prompt' ? 'library' : item.kind === 'file' ? 'file' : 'command'} size={15} />
            <span>{item.kind === 'file' ? <bdi dir="ltr">{label}</bdi> : label}</span>
            {detail && <small>{detail}</small>}
          </button>;
        })}
      </div>
      {error ? <div className={styles.message} role="alert">
        <span>{error}</span>
        <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={13} />} onClick={() => {
          field.current?.focus({ preventScroll: true });
          if (read?.failed) void insertPrompt(read.prompt);
          else mentions.reload();
        }}>{t('prompts.retry')}</Button>
      </div> : (loading || !items.length) && <p className={styles.message} role="status">{loading || mentions.empty}</p>}
    </div>}
    {pendingTemplate && (
      <PromptTemplateDialog
        open
        title={pendingTemplate.title}
        template={pendingTemplate.body}
        onCancel={() => {
          setPendingTemplate(null);
          field.current?.focus({ preventScroll: true });
        }}
        onConfirm={(rendered) => {
          const item = pendingTemplate;
          setPendingTemplate(null);
          insert({ text: item.before + rendered + item.after, caret: item.before.length + rendered.length });
          void native.recordPromptUsage(item.context, item.promptId, null, true).then(notifyPromptsChanged).catch(() => {});
        }}
      />
    )}
  </>;
}
