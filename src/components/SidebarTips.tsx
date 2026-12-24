import { useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';

/**
 * Names for the folded sidebar's icons, on hover and on keyboard focus. Any element inside `host`
 * with `data-tip` has one: the first line is its name, the others are details. The label is drawn
 * outside the sidebar, which clips its content, and only repeats what the element already tells
 * assistive tech.
 */
export function SidebarTips({ host, active }: { host: RefObject<HTMLElement | null>; active: boolean }) {
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  useEffect(() => {
    const node = host.current;
    if (!active || !node) return;
    let current: HTMLElement | null = null;
    const hide = () => { current = null; setTip(null); };
    const show = (target: EventTarget | null) => {
      const owner = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null;
      if (!owner?.dataset.tip || owner.getAttribute('aria-expanded') === 'true') { hide(); return; }
      current = owner;
      const box = owner.getBoundingClientRect();
      setTip({ text: owner.dataset.tip, top: box.top + box.height / 2, left: node.getBoundingClientRect().right + 4 });
    };
    const onOver = (event: PointerEvent) => { if (event.pointerType !== 'touch') show(event.target); };
    const onFocus = (event: FocusEvent) => { if (event.target instanceof Element && event.target.matches(':focus-visible')) show(event.target); };
    const onScroll = () => { if (current) show(current); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') hide(); };
    node.addEventListener('pointerover', onOver);
    node.addEventListener('pointerleave', hide);
    node.addEventListener('pointerdown', hide);
    node.addEventListener('focusin', onFocus);
    node.addEventListener('focusout', hide);
    node.addEventListener('keydown', onKey);
    node.addEventListener('scroll', onScroll, true);
    return () => {
      node.removeEventListener('pointerover', onOver);
      node.removeEventListener('pointerleave', hide);
      node.removeEventListener('pointerdown', hide);
      node.removeEventListener('focusin', onFocus);
      node.removeEventListener('focusout', hide);
      node.removeEventListener('keydown', onKey);
      node.removeEventListener('scroll', onScroll, true);
      hide();
    };
  }, [host, active]);
  if (!tip) return null;
  const [name, ...details] = tip.text.split('\n');
  return createPortal(<div className="sidebar-tip" aria-hidden="true" style={{ top: `clamp(28px, ${tip.top}px, calc(100dvh - 28px))`, left: tip.left }}>
    <strong>{name}</strong>{details.length > 0 && <span>{details.join('\n')}</span>}
  </div>, document.body);
}
