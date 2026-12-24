import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { HistoryMessage } from '../../types/history';
import styles from './SessionSide.module.css';

const LABEL_LENGTH = 140;
const isQuestion = (item: HistoryMessage) => item.role === 'user' && item.kind !== 'project_context' && item.kind !== 'environment_context';

export type OutlineEntry = { id: string; text: string };

/** The questions of one conversation, in reading order. */
export function outlineOf(messages: readonly HistoryMessage[]): OutlineEntry[] {
  return messages.filter(isQuestion).map((item) => ({ id: item.id, text: item.text.slice(0, LABEL_LENGTH * 2).replace(/\s+/g, ' ').trim().slice(0, LABEL_LENGTH) }));
}

/** The question whose turn is under the top edge of the reader, or the first one above all of them. */
function readingQuestion(scroller: HTMLElement): string | null {
  const questions = scroller.querySelectorAll<HTMLElement>('[data-message-id][data-role="user"]:not([data-context])');
  if (!questions.length) return null;
  const edge = scroller.getBoundingClientRect().top + (Number.parseFloat(getComputedStyle(questions[0]).scrollMarginTop) || 0) + 8;
  let current = questions[0];
  for (const question of questions) {
    if (question.getBoundingClientRect().top > edge) break;
    current = question;
  }
  return current.dataset.messageId ?? null;
}

/** Lists the questions and jumps to one. It follows the scroller itself, so reading never re-renders the page. */
export function SessionOutline({ entries, scroller, onPick }: { entries: readonly OutlineEntry[]; scroller: RefObject<HTMLElement | null>; onPick: (id: string) => void }) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState<string | null>(null);
  // A question near the end cannot reach the top edge; it stays the current one until the reader scrolls on.
  const picked = useRef<{ id: string; scrollTop: number } | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const shown = useMemo(() => entries.map((entry) => entry.id).join('\u001f'), [entries]);
  useEffect(() => {
    const container = scroller.current;
    if (!container) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (picked.current && Math.abs(picked.current.scrollTop - container.scrollTop) <= 2) { setCurrent(picked.current.id); return; }
      picked.current = null;
      setCurrent(readingQuestion(container));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    schedule();
    container.addEventListener('scroll', schedule, { passive: true });
    return () => { cancelAnimationFrame(frame); container.removeEventListener('scroll', schedule); };
  }, [scroller, shown]);
  useEffect(() => {
    // Only the outline's own box moves; scrollIntoView could also move the page around it.
    const box = list.current;
    const item = current ? box?.querySelector<HTMLElement>('[aria-current]') : null;
    if (!box || !item) return;
    const outer = box.getBoundingClientRect(), inner = item.getBoundingClientRect();
    if (inner.top < outer.top) box.scrollTop += inner.top - outer.top;
    else if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom;
  }, [current]);
  if (!entries.length) return <p className={styles.outlineEmpty}>{t('records.outline.empty')}</p>;
  return <ol className={styles.outline} ref={list}>
    {entries.map((entry, index) => <li key={entry.id}>
      <button type="button" data-outline-id={entry.id} aria-current={entry.id === current ? 'location' : undefined} title={entry.text} onClick={() => {
        onPick(entry.id);
        picked.current = { id: entry.id, scrollTop: scroller.current?.scrollTop ?? 0 };
        setCurrent(entry.id);
      }}><span aria-hidden="true">{index + 1}</span><span>{entry.text || t('records.outline.untitled')}</span></button>
    </li>)}
  </ol>;
}
