import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChildSession, HistoryDetail, HistoryMessage } from '../../types/history';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { ToolIcon } from '../../components/ToolIcon';
import { writeClipboard } from '../../lib/clipboard';
import MessageMarkdown from './MessageMarkdown';
import { ChildCluster } from './SessionAssociation';
import { timelineRows } from './sessionTimeline';
import { useDisclosure } from './useDisclosure';
import type { ReadingSettings } from './readingContext';
import i18n from '../../i18n';
import styles from './SessionReader.module.css';

const readerLocale = () => i18n.language === 'en' ? 'en-US' : 'zh-CN';

const CLAMP_LENGTH = 1800;
const noChildren: readonly ChildSession[] = [];

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const parts: Array<string | React.JSX.Element> = [];
  let offset = 0;
  let index = text.toLowerCase().indexOf(query.toLowerCase());
  while (index !== -1) {
    parts.push(text.slice(offset, index), <mark key={index}>{text.slice(index, index + query.length)}</mark>);
    offset = index + query.length;
    index = text.toLowerCase().indexOf(query.toLowerCase(), offset);
  }
  parts.push(text.slice(offset));
  return <>{parts}</>;
}

const Message = memo(function Message({ item, toolId, toolName, raw, query, current, renderMarkdown }: {
  item: HistoryMessage; toolId: string; toolName: string; raw: boolean; query: string; current: boolean; renderMarkdown: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState('');
  const approximate = item.timestampSource !== 'native';
  const timeSource = item.timestampSource === 'turn' ? t('records.reader.timeTurn') : item.timestampSource === 'session' ? t('records.reader.timeSession') : t('records.reader.timeUnknown');
  const user = item.role === 'user';
  const context = item.kind === 'project_context' ? t('records.reader.contextProject') : item.kind === 'environment_context' ? t('records.reader.contextEnv') : null;
  const collapsedContext = context && !expanded && !raw && !query;
  const role = user ? t('records.reader.you') : item.role === 'assistant' ? toolName : (item.role === 'system' ? t('records.reader.roleSystem') : item.role === 'tool' ? t('records.reader.roleTool') : item.role);
  const clamped = item.text.length > CLAMP_LENGTH && !expanded && !query && !raw;
  const text = clamped ? item.text.slice(0, CLAMP_LENGTH) : item.text;
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(''), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const isUserBubble = user && !context;
  return <article className={styles.message} data-message-id={item.id} data-role={item.role} data-context={!!context || undefined} data-current-match={current || undefined}>
    {collapsedContext ? <button type="button" className={styles.contextToggle} aria-expanded={false} onClick={() => setExpanded(true)}><Icon name="folder" size={14} /><span>{context}</span><span>{t('records.reader.expand')}</span></button> : (
    <div className={isUserBubble ? styles.userColumn : styles.messageContent}>
      <header className={styles.messageHead}>
        {context ? <span className={styles.contextMark} aria-hidden="true"><Icon name="folder" size={13} /></span>
          : !user && <span className={styles.agentMark} aria-hidden="true">{item.role === 'assistant' ? <ToolIcon toolId={toolId} size={16} /> : <Icon name={item.role === 'tool' ? 'terminal' : 'info'} size={13} />}</span>}
        <strong>{context ?? role}</strong>
        <time title={item.timestamp === null ? t('records.format.timeUnknown') : `${new Date(item.timestamp).toLocaleString(readerLocale())}${approximate ? ` · ${timeSource}` : ''}`}>{item.timestamp === null ? t('records.format.timeUnknown') : `${approximate ? t('records.reader.approxPrefix') : ''}${new Date(item.timestamp).toLocaleTimeString(readerLocale(), { hour: '2-digit', minute: '2-digit' })}`}</time>
        <button type="button" aria-label={copied || t('records.reader.copy')} title={t('records.reader.copy')} onClick={() => void writeClipboard(item.text).then((ok) => setCopied(ok ? t('records.reader.copied') : t('records.reader.copyFailed')))}>
          <Icon name={copied === t('records.reader.copied') ? 'check' : 'copy'} size={14} />{copied && <span role="status">{copied}</span>}
        </button>
      </header>
      <div className={`${styles.prose} ${isUserBubble ? styles.userBubble : ''} ${context ? styles.contextProse : ''} ${clamped ? styles.clamped : ''}`}>
        {raw || user || query || !renderMarkdown ? <p className={styles.raw}><Highlight text={text} query={query} /></p>
          : <MessageMarkdown text={text} />}
      </div>
      {(context || item.text.length > CLAMP_LENGTH) && !query && !raw && <button type="button" className={styles.expand} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? context ? t('records.reader.collapseContext') : t('records.reader.collapseLong') : t('records.reader.expandFull', { count: item.text.length.toLocaleString() })}</button>}
    </div>
    )}
  </article>;
});

export const SessionReader = memo(function SessionReader({ detail, toolName, children = noChildren, onOpenChild, context, onContextChange, notice, jumpRef, outline, facts }: {
  detail: HistoryDetail;
  toolName: string;
  children?: readonly ChildSession[];
  onOpenChild?: (key: string) => void;
  /** Reading settings saved when this conversation was last read; restored on mount only. */
  context?: ReadingSettings;
  onContextChange?: (settings: ReadingSettings) => void;
  /** Feedback about the shown conversation, kept in the sticky toolbar. */
  notice?: ReactNode;
  /** Receives the jump to one message, for an outline outside the reader. */
  jumpRef?: RefObject<((id: string) => void) | null>;
  /** The question outline as a menu, where it has no column of its own. */
  outline?: ReactNode;
  /** The record's details as a menu, likewise. The toolbar stays in view, so looking them up keeps the place. */
  facts?: ReactNode;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(context?.query ?? '');
  const [findOpen, setFindOpen] = useState(context?.findOpen ?? false);
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  // Only a find the reader opens takes focus; a restored find stays where it was.
  const focusFind = useRef(false);
  const optionsRef = useDisclosure();
  const outlineRef = useDisclosure();
  const factsRef = useDisclosure();
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [onlyQuestions, setOnlyQuestions] = useState(context?.onlyQuestions ?? false);
  const [raw, setRaw] = useState(context?.raw ?? false);
  const [current, setCurrent] = useState(context?.current ?? 0);
  const initialSearch = context?.findOpen ? (context?.query ?? '').trim() : '';
  const findKey = useRef(`${initialSearch}\u0000${context?.onlyQuestions ?? false}`);
  const contextChange = useRef(onContextChange); contextChange.current = onContextChange;
  useEffect(() => { contextChange.current?.({ query, findOpen, onlyQuestions, raw, current }); }, [query, findOpen, onlyQuestions, raw, current]);
  useEffect(() => {
    if (!findOpen || !focusFind.current) return;
    focusFind.current = false;
    findInput.current?.focus();
    findInput.current?.select();
  }, [findOpen]);
  useEffect(() => {
    const element = toolbarRef.current;
    if (!element) return;
    const measure = () => setToolbarHeight(element.offsetHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const root = useRef<HTMLDivElement>(null);
  const steppedPrompt = useRef<{ index: number; scrollTop: number } | null>(null);
  const [rendered, setRendered] = useState(() => new Set(detail.messages.slice(0, 8).map((item) => item.id)));
  const search = findOpen ? query.trim() : '';
  const visible = useMemo(() => detail.messages.filter((item) => !onlyQuestions || item.role === 'user'), [detail.messages, onlyQuestions]);
  const userPromptIds = useMemo(
    () => visible.filter((item) => item.role === 'user' && item.kind !== 'project_context' && item.kind !== 'environment_context').map((item) => item.id),
    [visible],
  );
  const rows = useMemo(() => timelineRows(visible, onlyQuestions ? [] : children), [visible, children, onlyQuestions]);
  const displayBlocks = useMemo(() => {
    const blocks: Array<
      | { kind: 'message'; item: HistoryMessage; at: number | null; changedDay: boolean; date: string }
      | { kind: 'children'; items: ChildSession[]; at: number | null; changedDay: boolean; date: string }
    > = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const stamp = row.at;
      const previous = index === 0 ? undefined : rows[index - 1];
      const previousStamp = previous?.at;
      const changedDay = previousStamp === undefined || (previousStamp === null ? 'unknown' : new Date(previousStamp).toDateString()) !== (stamp === null ? 'unknown' : new Date(stamp).toDateString());
      const date = !changedDay ? '' : stamp === null ? t('records.reader.dateUnknown') : new Date(stamp).toLocaleDateString(readerLocale(), { year: 'numeric', month: 'long', day: 'numeric' });
      if (row.kind === 'child') {
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'children' && !changedDay) {
          last.items.push(row.child);
        } else {
          blocks.push({ kind: 'children', items: [row.child], at: stamp, changedDay, date });
        }
      } else {
        blocks.push({ kind: 'message', item: row.item, at: stamp, changedDay, date });
      }
    }
    return blocks;
  }, [rows, t]);
  const matches = useMemo(() => search ? visible.filter((item) => item.text.toLowerCase().includes(search.toLowerCase())).map((item) => ({ item })) : [], [visible, search]);
  // A restored match index is clamped when the conversation now has fewer matches.
  const selected = matches.length ? Math.min(current, matches.length - 1) : 0;
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      const ids = entries.filter((entry) => entry.isIntersecting).map((entry) => {
        observer.unobserve(entry.target);
        return (entry.target as HTMLElement).dataset.messageId!;
      });
      if (ids.length) setRendered((old) => new Set([...old, ...ids]));
    }, { root: root.current?.parentElement, rootMargin: '600px 0px' });
    root.current?.querySelectorAll('[data-role="assistant"]').forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [detail.messages, onlyQuestions]);
  function revealMatch(id: string) {
    const message = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    (message?.querySelector('mark') ?? message)?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }
  function jump(index: number) {
    if (!matches.length) return;
    const next = (index + matches.length) % matches.length;
    setCurrent(next);
    revealMatch(matches[next].item.id);
  }
  function jumpFirst() {
    const first = visible[0];
    if (!first) return;
    steppedPrompt.current = null;
    const scroller = root.current?.parentElement;
    if (scroller) scroller.scrollTo({ top: 0, behavior: 'instant' });
    else root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(first.id)}"]`)?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  function jumpLatest() {
    const latest = visible[visible.length - 1];
    if (!latest) return;
    steppedPrompt.current = null;
    setRendered((old) => new Set([...old, latest.id]));
    requestAnimationFrame(() => {
      root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(latest.id)}"]`)
        ?.scrollIntoView({ block: 'end', behavior: 'instant' });
    });
  }
  function stepQuestion(direction: -1 | 1) {
    if (userPromptIds.length < 2 || !root.current) return;
    const scroller = root.current.parentElement;
    const elements = userPromptIds
      .map((id) => ({ id, node: root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`) ?? null }))
      .filter((entry): entry is { id: string; node: HTMLElement } => !!entry.node);
    if (elements.length < 2) return;
    const liveToolbarHeight = toolbarRef.current?.offsetHeight ?? toolbarHeight;
    const scrollMarginTop = liveToolbarHeight > 0 ? liveToolbarHeight + 16 : (Number.parseFloat(getComputedStyle(elements[0].node).scrollMarginTop) || 145);
    const anchorY = (scroller?.getBoundingClientRect().top ?? 0) + scrollMarginTop;
    const lastStep = steppedPrompt.current;
    let targetIndex: number;
    if (lastStep && lastStep.index < elements.length && Math.abs((scroller?.scrollTop ?? 0) - lastStep.scrollTop) <= 4) {
      targetIndex = (lastStep.index + direction + elements.length) % elements.length;
    } else if (direction === 1) {
      if ((scroller?.scrollTop ?? 0) <= 4 && elements[0].node.getBoundingClientRect().top >= (scroller?.getBoundingClientRect().top ?? 0)) {
        targetIndex = 1;
      } else {
        const found = elements.findIndex((entry) => entry.node.getBoundingClientRect().top > anchorY + 16);
        targetIndex = found >= 0 ? found : 0;
      }
    } else {
      let found = -1;
      for (let i = elements.length - 1; i >= 0; i--) {
        if (elements[i].node.getBoundingClientRect().top < anchorY - 16) { found = i; break; }
      }
      targetIndex = found >= 0 ? found : elements.length - 1;
    }
    revealQuestion(elements[targetIndex], targetIndex);
  }
  function revealQuestion(target: { id: string; node: HTMLElement }, targetIndex: number) {
    const messageIndex = detail.messages.findIndex((item) => item.id === target.id);
    const nextReply = messageIndex >= 0 ? detail.messages[messageIndex + 1] : undefined;
    if (nextReply?.role === 'assistant') setRendered((old) => old.has(nextReply.id) ? old : new Set([...old, nextReply.id]));
    target.node.scrollIntoView({ block: 'start', behavior: 'instant' });
    steppedPrompt.current = { index: targetIndex, scrollTop: root.current?.parentElement?.scrollTop ?? 0 };
  }
  useEffect(() => {
    if (!jumpRef) return;
    jumpRef.current = (id) => {
      const node = root.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      if (node) revealQuestion({ id, node }, userPromptIds.indexOf(id));
    };
    return () => { jumpRef.current = null; };
  });
  useEffect(() => {
    // The restored match and scroll place belong to the page; only a changed find or filter
    // starts again from the first match.
    const key = `${search}\u0000${onlyQuestions}`;
    if (findKey.current === key) return;
    findKey.current = key;
    setCurrent(0);
    if (search && matches.length) revealMatch(matches[0].item.id);
  }, [search, onlyQuestions]);
  return <div className={styles.reader} data-reader-root="" aria-label={t('records.reader.label')} ref={root} style={toolbarHeight > 0 ? { '--reader-toolbar-h': `${toolbarHeight + 16}px` } as CSSProperties : undefined}>
    <div ref={toolbarRef} className={styles.readerToolbar}>
      <div className={styles.readerTitle}>{onlyQuestions && <strong>{t('records.reader.onlyQuestions')}</strong>}<span>{t('records.reader.messageCount', { count: visible.length.toLocaleString() })}{raw ? t('records.reader.rawSuffix') : ''}</span>
        {detail.session.messageCount > detail.messages.length && <span title={t('records.reader.indexedTitle')}>{t('records.reader.indexed', { count: detail.session.messageCount.toLocaleString() })}</span>}
      </div>
      <div className={styles.readerOptions}>
        <button type="button" ref={findButton} data-reader-find="" aria-label={t('records.reader.findAria')} aria-expanded={findOpen} onClick={() => { const next = !findOpen; focusFind.current = next; setFindOpen(next); }}><Icon name="search" size={14} />{t('records.reader.find')}</button>
        {facts && <details className={styles.readingOptions} data-wide="" ref={factsRef}><summary aria-label={t('records.facts.title')}>{t('records.facts.short')}</summary><div data-padded="" role="region" aria-label={t('records.facts.title')}>{facts}</div></details>}
        {outline && <details className={styles.readingOptions} data-wide="" ref={outlineRef} onToggle={(event) => setOutlineOpen(event.currentTarget.open)}><summary>{t('records.outline.title')}</summary><div onClick={(event) => {
          if (!(event.target as Element).closest('[data-outline-id]') || !outlineRef.current) return;
          outlineRef.current.open = false;
        }}>{outlineOpen && outline}</div></details>}
        <details className={styles.readingOptions} data-active={(onlyQuestions || raw) || undefined} ref={optionsRef}><summary>{t('records.reader.options')}</summary><div>
        <label><input type="checkbox" checked={onlyQuestions} onChange={(event) => setOnlyQuestions(event.target.checked)} />{t('records.reader.onlyQuestions')}</label>
        <label><input type="checkbox" checked={raw} onChange={(event) => setRaw(event.target.checked)} />{t('records.reader.showRaw')}</label>
        </div></details>
        {!onlyQuestions && userPromptIds.length > 1 && <span className={styles.promptStepper}>
          <button type="button" title={t('records.reader.prevQuestionTitle')} onClick={() => stepQuestion(-1)}>{t('records.reader.prevQuestion')}</button>
          <button type="button" title={t('records.reader.nextQuestionTitle')} onClick={() => stepQuestion(1)}>{t('records.reader.nextQuestion')}</button>
        </span>}
        {visible.length > 4 && <button type="button" title={t('records.reader.firstTitle')} onClick={jumpFirst}><Icon name="arrowUp" size={14} />{t('records.reader.first')}</button>}
        <button type="button" title={t('records.reader.latestTitle')} onClick={jumpLatest}><Icon name="arrowDown" size={14} />{t('records.reader.latest')}</button>
      </div>
      {findOpen && <div className={styles.find} data-field-frame="">
        <Icon name="search" size={14} /><input ref={findInput} aria-label={t('records.reader.findAria')} placeholder={t('records.reader.findPlaceholder')} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Enter') { event.preventDefault(); jump(selected + (event.shiftKey ? -1 : 1)); }
          if (event.key === 'Escape') { event.stopPropagation(); setFindOpen(false); findButton.current?.focus(); }
        }} />
        {search && <><span role="status">{matches.length ? t('records.reader.matchCount', { current: selected + 1, total: matches.length }) : t('records.reader.noMatch')}</span><button type="button" disabled={!matches.length} aria-label={t('records.reader.prevMatch')} title={`${t('records.reader.prevMatch')} (Shift+Enter)`} onClick={() => jump(selected - 1)}>↑</button><button type="button" disabled={!matches.length} aria-label={t('records.reader.nextMatch')} title={`${t('records.reader.nextMatch')} (Enter)`} onClick={() => jump(selected + 1)}>↓</button><button type="button" className={styles.findClear} aria-label={t('records.reader.clearFind')} title={t('records.reader.clearFind')} onClick={() => { setQuery(''); findInput.current?.focus(); }}><Icon name="close" size={16} /></button></>}
      </div>}
      {search && <small className={styles.findHint}>{t('records.reader.findHint')}</small>}
      {notice}
    </div>
    <div className={styles.messages}>
      {displayBlocks.map((block, index) => {
        if (block.kind === 'children') {
          return <div key={`children:${block.items[0].key}:${index}`}>{block.changedDay && <div className={styles.dayDivider}>{block.date}</div>}{onOpenChild && <ChildCluster items={block.items} onOpen={onOpenChild} />}</div>;
        }
        const item = block.item;
        return <div key={item.id}>{block.changedDay && <div className={styles.dayDivider}>{block.date}</div>}<Message item={item} toolId={detail.session.toolId} toolName={toolName} raw={raw} query={search} current={matches[selected]?.item.id === item.id} renderMarkdown={rendered.has(item.id)} /></div>;
      })}
      {!visible.length && <div className={styles.empty}><Icon name="records" size={24} /><h3>{onlyQuestions ? t('records.reader.emptyQuestions') : t('records.reader.emptyTitle')}</h3><p>{onlyQuestions ? t('records.reader.emptyQuestionsHint') : t('records.reader.emptyHint')}</p>{onlyQuestions && <Button size="sm" onClick={() => setOnlyQuestions(false)}>{t('records.reader.viewAll')}</Button>}</div>}
    </div>
  </div>;
});
