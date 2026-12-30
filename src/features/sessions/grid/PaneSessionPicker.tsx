import { useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { MatchedText, matchesWords, searchWords } from '../../../components/MatchedText';
import { SearchField } from '../../../components/SearchField';
import { ToolIcon } from '../../../components/ToolIcon';
import type { RailSession } from '../railGroups';
import { sessionConfirmedEnded } from '../sessionState';
import { stableTitle } from '../SessionTitle';
import styles from './WorkbenchGrid.module.css';

interface PaneSessionPickerProps {
  sessions: readonly RailSession[];
  visible: readonly string[];
  replacing: string | null;
  onBack: () => void;
  onPick: (id: string) => void;
}

/** A deliberate choice across the current host, even if the sidebar is folded or filtered. */
export function PaneSessionPicker({ sessions, visible, replacing, onBack, onPick }: PaneSessionPickerProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const tokens = searchWords(query);
  const choices = sessions.flatMap(row => {
    const { session, name, groupLabel, branch, directory, archived } = row;
    const index = visible.indexOf(session.id);
    if (session.id === replacing || (index >= 0 && !replacing)) return [];
    const title = stableTitle(row.title);
    const place = [groupLabel, branch].filter(Boolean).join(' · ');
    if (!matchesWords(tokens, title, name, place, directory)) return [];
    // Offer unplaced, live conversations and terminals first. Keep archived items discoverable.
    const rank = index >= 0 ? 3 : archived ? 2 : sessionConfirmedEnded(session) ? 1 : 0;
    const hint = index >= 0 ? t('sessions.gridSwapWith', { pane: index + 1 })
      : archived ? t('sessions.archived')
        : sessionConfirmedEnded(session) ? t('sessions.ended') : '';
    return [{ id: session.id, toolId: session.toolId, title, name, place, directory, rank, hint }];
  }).sort((a, b) => a.rank - b.rank);

  function move(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const results = list.current?.querySelectorAll<HTMLButtonElement>('[data-pane-choice]');
    if (!results?.length) return;
    const searching = event.target === input.current;
    const current = Array.from(results).indexOf(event.target as HTMLButtonElement);
    if (searching && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      results[0].click();
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) && (searching || !['Home', 'End'].includes(event.key))) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? results.length - 1
      : event.key === 'ArrowDown' ? current + 1 : searching ? results.length - 1 : current - 1;
    (results[next] ?? input.current)?.focus();
  }

  return <div className={styles.sessionPicker} data-pane-picker="">
    <button type="button" className={styles.back} onClick={onBack} title={t('sessions.gridBack')}>
      <Icon name="arrowLeft" size={15} />
      <span>{replacing ? t('sessions.gridChangePane', { pane: visible.indexOf(replacing) + 1 }) : t('sessions.gridAddPane')}</span>
    </button>
    <SearchField label={t('sessions.gridSearch')} placeholder={t('sessions.gridSearch')} value={query} type="search"
      inputRef={input} autoFocus onChange={value => {
        setQuery(value);
        if (list.current) list.current.scrollTop = 0;
      }} onKeyDown={move} />
    <div className={styles.choices} ref={list} onKeyDown={move}>
      {choices.map(({ id, toolId, title, name, place, directory, hint }) => (
        <button type="button" key={id} className={styles.choice} data-pane-choice={id}
          onClick={() => onPick(id)} title={[title, directory, name, hint].filter(Boolean).join('\n')}>
          <ToolIcon toolId={toolId} size={18} />
          <span className={styles.choiceText}>
            <strong><MatchedText text={title} query={query} /></strong>
            <small><MatchedText text={[name, place].filter(Boolean).join(' · ')} query={query} /></small>
          </span>
          {hint && <span className={styles.choiceHint}>{hint}</span>}
        </button>
      ))}
      {!choices.length && <p className={styles.noMatch} role="status">{t('sessions.noFilterMatch')}</p>}
    </div>
  </div>;
}
