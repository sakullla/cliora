import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MatchedText } from '@cliora/components/MatchedText';
import { insertMention, matchCommands, mentionQuery, slashQuery, startComposerPicker } from '@cliora/features/sessions/acp/composerModel';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import { remoteRpc } from '../../lib/mobileClient';
import type { AcpSessionSnapshot } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { IconX } from '../Icons';
import { Button, IconButton, SearchField } from '../ui';
import styles from './ComposerPicker.module.css';

type Mode = 'slash' | 'mention';
type Params = {
  snapshot: AcpSessionSnapshot;
  hostId: string | null;
  draft: string;
  caret: number;
  enabled: boolean;
  composing: boolean;
  setDraft: (text: string, caret: number, focus: boolean) => void;
};
type Result = { key: string; files: string[]; error: string | null; truncated: boolean };

/** A button opens a separate search. Only an explicit selection edits the draft at its saved caret. */
export function useComposerPicker({ snapshot, hostId, draft, caret, enabled, composing, setDraft }: Params) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const [dialog, setDialog] = useState<{ mode: Mode; caret: number } | null>(null);
  const [search, setSearch] = useState('');
  const [searchComposing, setSearchComposing] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [index, setIndex] = useState(0);
  const slash = snapshot.commands?.length ? slashQuery(draft, caret) : null;
  const mention = snapshot.services?.files === false ? null : mentionQuery(draft, caret);
  const inline = slash !== null ? 'slash' : mention ? 'mention' : null;
  const token = inline ? JSON.stringify([inline, draft, caret]) : null;
  const mode = dialog?.mode ?? (enabled && !composing && token !== dismissed ? inline : null);
  const query = dialog ? search.trim() : (slash ?? mention?.query ?? '');
  const isFile = mode === 'mention';
  const limit = dialog ? 50 : 12;
  const fileKey = isFile && enabled && !searchComposing ? JSON.stringify([snapshot.id, hostId, query, limit, attempt]) : null;
  const page = fileKey && result?.key === fileKey ? result : null;
  const waiting = isFile && !page;
  const commands = mode === 'slash' ? matchCommands(snapshot.commands ?? [], query.replace(/^\//, '')) : [];
  const choices = isFile ? (page?.files ?? []) : commands.map(command => command.name);
  const selected = Math.min(index, choices.length - 1);
  const visible = !!dialog || (mode !== null && (isFile || choices.length > 0));
  const title = t(isFile ? 'chat.add.file' : 'chat.add.command');

  useEffect(() => {
    if (dismissed && dismissed !== token) setDismissed(null);
  }, [token, dismissed]);
  useEffect(() => {
    if (!enabled && dialog) setDialog(null);
  }, [enabled, dialog]);

  useEffect(() => {
    if (!fileKey) {
      setResult(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      remoteRpc.acpListFiles(snapshot.id, query || null, limit, hostId).then(
        response => {
          if (active) setResult({ key: fileKey, files: [...new Set(response.files ?? [])], error: null, truncated: response.truncated });
        },
        reason => {
          if (active) setResult({ key: fileKey, files: [], error: errorText(reason), truncated: false });
        },
      );
    }, query ? 150 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [fileKey, query, limit, hostId, snapshot.id, errorText, attempt]);

  useLayoutEffect(() => {
    setIndex(0);
    if (list.current) list.current.scrollTop = 0;
  }, [mode, query, dialog]);
  useLayoutEffect(() => {
    const host = list.current;
    const item = host?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!host || !item) return;
    const box = host.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < box.top) host.scrollTop -= box.top - row.top;
    else if (row.bottom > box.bottom) host.scrollTop += row.bottom - box.bottom;
  }, [selected, page, dialog]);

  function show(mode: Mode) {
    setSearch('');
    setSearchComposing(false);
    setDialog({ mode, caret });
  }
  function close() {
    setDismissed(token);
    setDialog(null);
    setSearchComposing(false);
  }
  useBackHandler(BACK_PRIORITY.SESSION_OVERLAY, visible && !dialog, () => {
    close();
    return true;
  }, { id: 'composer-choices' });

  function choose(choice: string) {
    if (!enabled || !choice || !mode || waiting || composing || searchComposing) return;
    if (mode === 'slash') {
      const start = `/${choice} `;
      const rest = draft.startsWith('/') ? draft.replace(/^\/\S*\s*/, '') : draft;
      setDraft(start + rest, start.length, true);
    } else {
      const base = dialog ? startComposerPicker(draft, dialog.caret, '@') : { text: draft, caret };
      const location = mentionQuery(base.text, base.caret);
      if (!location) return;
      const next = insertMention(base.text, location.start, base.caret, choice);
      setDraft(next.text, next.caret, true);
    }
    close();
  }

  function keyDown(event: KeyboardEvent) {
    if (!visible || event.nativeEvent.isComposing || event.keyCode === 229 || composing || searchComposing) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return true;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !choices.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((selected + choices.length + (event.key === 'ArrowDown' ? 1 : -1)) % choices.length);
      return true;
    }
    if (event.key === 'Enter' || (event.key === 'Tab' && !dialog)) {
      event.preventDefault();
      choose(choices[selected]);
      return true;
    }
    return false;
  }

  const options = (
    <div ref={list} className={styles.results} id={listId} role="listbox" aria-label={title} aria-busy={waiting}
      data-testid={isFile ? 'mention-menu' : 'slash-menu'}>
      {choices.map((choice, i) => {
        const split = isFile ? choice.lastIndexOf('/') : -1;
        const label = isFile ? choice.slice(split + 1) : `/${choice}`;
        const description = isFile ? choice.slice(0, split + 1) : commands[i].description;
        return (
          <button type="button" role="option" id={`${listId}-${i}`} key={choice}
            aria-selected={selected === i} className={styles.option}
            onPointerDown={event => { if (event.pointerType === 'mouse') event.preventDefault(); }}
            onClick={() => choose(choice)}
            data-testid={isFile ? `mention-file-${choice}` : `slash-cmd-${choice}`}>
            <span><MatchedText text={label} query={query} /></span>
            {description && <span className={styles.note}><MatchedText text={description} query={query} /></span>}
          </button>
        );
      })}
      {page?.truncated && <p className={styles.note}>{t('chat.filesTruncated')}</p>}
    </div>
  );
  const hint = waiting ? t('common.loading') : page?.error || (!choices.length && t('chat.searchNoMatches'));
  const content = (
    <>
      {hint && (
        <div className={styles.message} role={page?.error ? 'alert' : 'status'}>
          <span>{hint}</span>
          {page?.error && <Button onClick={() => setAttempt(count => count + 1)} data-testid="composer-files-retry">{t('common.retry')}</Button>}
          {!dialog && <IconButton label={t('common.close')} onClick={close}><IconX size={18} /></IconButton>}
        </div>
      )}
      {options}
    </>
  );
  const aria = visible ? {
    'aria-autocomplete': 'list' as const,
    'aria-controls': listId,
    'aria-activedescendant': selected >= 0 ? `${listId}-${selected}` : undefined,
  } : {};

  return {
    show,
    keyDown,
    aria: dialog ? {} : aria,
    panel: dialog ? (
      <BottomSheet open tall title={title} onClose={close} testId="composer-picker">
        <div className={styles.search}>
          <SearchField value={search} label={t(isFile ? 'chat.findFile' : 'chat.findCommand')} autoFocus onChange={setSearch}
            onCompositionStart={() => setSearchComposing(true)} onCompositionEnd={() => setSearchComposing(false)}
            onBlur={() => setSearchComposing(false)} onKeyDown={keyDown} testId="composer-picker-input" {...aria} />
        </div>
        <div className={styles.inside}>{content}</div>
      </BottomSheet>
    ) : visible ? <div className={styles.menu} data-toast-floor>{content}</div> : null,
  };
}
