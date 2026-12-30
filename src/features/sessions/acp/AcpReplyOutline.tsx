import { memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterSelect } from '../../../components/FilterSelect';
import { Icon } from '../../../components/Icon';
import { IconButton } from '../../../components/ui';
import { TimelineFollowContext } from './acpRenderCache';
import styles from './AcpReplyOutline.module.css';

/** Only the headings actually rendered as Markdown are destinations. A line of code
 * beginning with "#" isn't a heading, and two equal headings are two different stops. */
function renderedSections(prose: HTMLElement) {
  return Array.from(prose.querySelectorAll<HTMLElement>('[data-anchor]'), (node) => ({
    node,
    label: (node.textContent ?? '').replace(/\s+/g, ' ').trim(),
    depth: Number(node.tagName.slice(1)),
  })).filter(({ label }) => label);
}

/** Inside the same Suspense boundary as the reply. The message's own scroll position
 * is the source of truth, including when a virtualized row returns to the screen. */
export const AcpReplyOutline = memo(function AcpReplyOutline({ text }: { text: string }) {
  const { t } = useTranslation();
  const suspendFollow = useContext(TimelineFollowContext);
  const bar = useRef<HTMLDivElement | null>(null);
  const [sections, setSections] = useState<ReturnType<typeof renderedSections>>([]);
  const [active, setActive] = useState(0);
  const [room, setRoom] = useState(true);
  const pickedAt = useRef<number | null>(null);

  useLayoutEffect(() => {
    const prose = bar.current?.nextElementSibling;
    if (!(prose instanceof HTMLElement)) return;
    const items = renderedSections(prose);
    pickedAt.current = null;
    setSections(items.length >= 2 ? items : []);
  }, [text]);

  useLayoutEffect(() => {
    const nav = bar.current;
    const log = nav?.closest<HTMLElement>('[role="log"]');
    const prose = nav?.nextElementSibling;
    if (!nav || !log || !prose || !sections.length) return;
    let frame = 0;
    function measure() {
      frame = 0;
      if (!nav || !log || !prose || !log.clientHeight) return;
      const viewport = log.getBoundingClientRect();
      const body = prose.getBoundingClientRect();
      setRoom(viewport.height >= 160 && body.height > Math.min(520, viewport.height));
      if (body.bottom < viewport.top || body.top > viewport.bottom) return;
      // Several short final sections can all be visible at the bottom. Keep the
      // one explicitly chosen until the reader moves again.
      if (pickedAt.current !== null && Math.abs(log.scrollTop - pickedAt.current) < 1) return;
      pickedAt.current = null;
      const top = viewport.top + nav.offsetHeight + 12;
      let low = 0;
      let high = sections.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (sections[middle].node.getBoundingClientRect().top <= top) low = middle + 1;
        else high = middle;
      }
      setActive(low);
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const resize = new ResizeObserver(schedule);
    resize.observe(prose);
    resize.observe(log);
    resize.observe(nav);
    log.addEventListener('scroll', schedule, { passive: true });
    measure();
    return () => {
      log.removeEventListener('scroll', schedule);
      resize.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [sections]);

  const options = useMemo(() => {
    const root = sections.reduce((depth, item) => Math.min(depth, item.depth), 6);
    return [
      { value: '0', label: t('sessions.acpReplyStart'), icon: <Icon name="arrowUp" size={13} /> },
      ...sections.map(({ label, depth }, index) => ({
        value: String(index + 1), label,
        icon: <span className={styles.number} data-nested={depth > root || undefined}>
          {/^[0-9]+[.、)）]/.test(label) ? null : index + 1}
        </span>,
      })),
      { value: String(sections.length + 1), label: t('sessions.acpReplyEnd'), icon: <Icon name="arrowDown" size={13} /> },
    ];
  }, [sections, t]);

  function jump(index: number) {
    const nav = bar.current;
    const log = nav?.closest<HTMLElement>('[role="log"]');
    const body = nav?.parentElement;
    if (!nav || !log || !body || index < 0 || index >= options.length) return;
    const viewport = log.getBoundingClientRect();
    const heading = sections[index - 1];
    const distance = heading
      ? heading.node.getBoundingClientRect().top - viewport.top - nav.offsetHeight - 8
      : index === 0 ? body.getBoundingClientRect().top - viewport.top
        : (body.parentElement ?? body).getBoundingClientRect().bottom - viewport.bottom + 24;
    log.scrollTop += distance;
    pickedAt.current = log.scrollTop;
    setActive(index);
    suspendFollow();
  }

  const current = Math.min(active, options.length - 1);
  const label = t('sessions.acpReplyOutline');
  const previous = current === 1 ? t('sessions.acpReplyStart') : t('sessions.acpReplyPrevious');
  const next = current === sections.length ? t('sessions.acpReplyEnd') : t('sessions.acpReplyNext');
  return <div ref={bar} className={styles.bar} hidden={!sections.length || !room} data-acp-reply-outline=""
    role="group" aria-label={label} aria-live="off"
    onKeyDown={(event) => {
      // Navigation in the portalled table of contents must not move the log.
      if (event.currentTarget.contains(event.target as Node) && (event.key === 'Home' || event.key === 'End')) {
        event.preventDefault();
        jump(event.key === 'Home' ? 0 : options.length - 1);
      }
      if (['Home', 'End', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' '].includes(event.key)) event.stopPropagation();
    }}
  >
    {!!sections.length && room && <>
      <Icon name="list" size={15} />
      <FilterSelect
        variant="quiet"
        className={styles.select}
        panelClassName={styles.panel}
        label={`${label} · ${options[current].label}`}
        title={`${label} · ${options[current].label}`}
        searchLabel={t('sessions.acpReplySearch')}
        searchPlaceholder={t('sessions.acpReplySearch')}
        emptyText={t('sessions.acpReplyNoHeading')}
        options={options}
        value={String(current)}
        onChange={(value) => jump(Number(value))}
      />
      <span className={styles.count}>{current === 0
        ? t('sessions.acpReplySectionCount', { total: sections.length })
        : `${Math.min(current, sections.length)} / ${sections.length}`}</span>
      <IconButton size="sm" icon={<Icon name="chevronUp" size={14} />} aria-label={previous} title={previous}
        data-acp-reply-previous="" aria-disabled={!current || undefined} onClick={() => jump(current - 1)} />
      <IconButton size="sm" icon={<Icon name="chevronDown" size={14} />} aria-label={next} title={next}
        data-acp-reply-next="" aria-disabled={current === options.length - 1 || undefined} onClick={() => jump(current + 1)} />
    </>}
  </div>;
});
