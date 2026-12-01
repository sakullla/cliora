import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './acp.module.css';

/**
 * Interactive left-border rail for expanded process/step/thought/subagent blocks (R4).
 * Provides a ~14px clickable hit area over the vertical guide border; clicking collapses
 * the section and, if its header was scrolled above the viewport, smoothly brings the
 * header back near the top of the timeline scroll container.
 */
export function AcpCollapseRail({
  label,
  onCollapse,
  headerRef,
  className,
}: {
  /** Human-readable section name for screen readers (e.g. "工作过程" or step title). */
  label?: string;
  onCollapse: () => void;
  /** Header element of the collapsible section; brought into view when scrolled above. */
  headerRef?: RefObject<HTMLElement | null>;
  className?: string;
}) {
  const { t } = useTranslation();
  const hint = t('sessions.acpCollapseRail');
  const ariaLabel = label ? t('sessions.acpCollapseSection', { label }) : hint;

  function handleClick() {
    const header = headerRef?.current ?? null;
    const scroller = header?.closest<HTMLElement>('[role="log"]') ?? null;
    const headerAbove = !!(
      header
      && scroller
      && header.getBoundingClientRect().top < scroller.getBoundingClientRect().top
    );

    onCollapse();

    if (headerAbove && header && scroller) {
      window.requestAnimationFrame(() => {
        if (!header.isConnected || !scroller.isConnected) return;
        const headerRect = header.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        const delta = headerRect.top - scrollerRect.top - 12;
        if (Math.abs(delta) < 1) return;
        const reduced = typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (typeof scroller.scrollBy === 'function') {
          scroller.scrollBy({ top: delta, behavior: reduced ? 'auto' : 'smooth' });
        } else {
          scroller.scrollTop += delta;
        }
      });
    }
  }

  return <button
    type="button"
    className={className ? `${styles.collapseRail} ${className}` : styles.collapseRail}
    data-acp-collapse-rail=""
    aria-label={ariaLabel}
    title={hint}
    onClick={handleClick}
  />;
}
