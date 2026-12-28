import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../components/Icon';
import rowMenuStyles from '../../components/RowMenu.module.css';
import styles from './SessionWorkbench.module.css';
import {
  computeAnchoredMenuPosition,
  computeRootMenuPosition,
  computeSubmenuPosition,
  type MenuPoint,
  type MenuRect,
  type SubmenuPosition,
  type WorkbenchMenuAction,
  type WorkbenchMenuNode,
  type WorkbenchMenuSubmenu,
} from './workbenchMenuModel';

const MENU_ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)';
const SUBMENU_HOVER_OPEN_MS = 100;
const SUBMENU_HOVER_CLOSE_MS = 120;
const ESTIMATED_SUBMENU_WIDTH = 224;

export type WorkbenchMenuProps = {
  /** Identity key for the current menu instance (e.g. kind + sessionId + anchor). */
  menuKey: string;
  nodes: readonly WorkbenchMenuNode[];
  anchor: { x: number; y: number };
  /** The button the menu belongs to; the menu then never covers it. */
  anchorRect?: MenuRect;
  ariaLabel: string;
  trigger: HTMLElement | null;
  fallbackFocusSelector?: string;
  onFallbackFocus?: () => void;
  onClose: () => void;
};

function enabledMenuItems(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return [...container.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR)];
}

export function WorkbenchMenu({
  menuKey,
  nodes,
  anchor,
  anchorRect,
  ariaLabel,
  trigger,
  fallbackFocusSelector,
  onFallbackFocus,
  onClose,
}: WorkbenchMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<number>(0);
  const focusSubmenuOnOpenRef = useRef(false);
  const openedByHoverIdRef = useRef<string | null>(null);
  const restoredOnCloseRef = useRef(false);
  const triggerRef = useRef<HTMLElement | null>(trigger);
  triggerRef.current = trigger;
  const lastMenuKeyRef = useRef(menuKey);

  const [rootBox, setRootBox] = useState<MenuPoint | null>(null);
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);
  const [submenuBox, setSubmenuBox] = useState<SubmenuPosition | null>(null);

  const openSubmenu = useMemo<WorkbenchMenuSubmenu | null>(() => {
    if (!openSubmenuId) return null;
    for (const node of nodes) {
      if (node.kind === 'submenu' && node.id === openSubmenuId) return node;
    }
    return null;
  }, [nodes, openSubmenuId]);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = 0;
    }
  }, []);

  const restoreTriggerFocus = useCallback(() => {
    restoredOnCloseRef.current = true;
    const currentTrigger = triggerRef.current;
    if (currentTrigger?.isConnected) {
      currentTrigger.focus({ preventScroll: true });
      return;
    }
    if (fallbackFocusSelector) {
      const node = document.querySelector<HTMLElement>(fallbackFocusSelector);
      if (node) {
        node.focus({ preventScroll: true });
        return;
      }
    }
    onFallbackFocus?.();
  }, [fallbackFocusSelector, onFallbackFocus]);

  const closeAndRestoreFocus = useCallback(() => {
    clearHoverTimer();
    openedByHoverIdRef.current = null;
    onClose();
    restoreTriggerFocus();
  }, [clearHoverTimer, onClose, restoreTriggerFocus]);

  const closeSubmenuToParent = useCallback((submenuId?: string | null) => {
    clearHoverTimer();
    const targetId = submenuId ?? openSubmenuId;
    focusSubmenuOnOpenRef.current = false;
    openedByHoverIdRef.current = null;
    if (targetId) {
      const parent = rootRef.current?.querySelector<HTMLButtonElement>(`[data-submenu-id="${CSS.escape(targetId)}"]`);
      parent?.focus({ preventScroll: true });
    }
    setOpenSubmenuId(null);
    setSubmenuBox(null);
  }, [clearHoverTimer, openSubmenuId]);

  // Clear timer and restore focus on unmount if focus fell to body.
  useEffect(() => {
    return () => {
      clearHoverTimer();
      if (restoredOnCloseRef.current) return;
      const active = document.activeElement;
      const lost = !active || active === document.body || !active.isConnected;
      if (!lost || !document.hasFocus()) return;
      const currentTrigger = triggerRef.current;
      if (currentTrigger?.isConnected) {
        currentTrigger.focus({ preventScroll: true });
      }
    };
  }, [clearHoverTimer]);

  // Measure and clamp root menu position, reset submenu on menuKey transitions, and focus first enabled item.
  useLayoutEffect(() => {
    const keyChanged = lastMenuKeyRef.current !== menuKey;
    if (keyChanged) {
      lastMenuKeyRef.current = menuKey;
      clearHoverTimer();
      focusSubmenuOnOpenRef.current = false;
      openedByHoverIdRef.current = null;
      restoredOnCloseRef.current = false;
      setOpenSubmenuId(null);
      setSubmenuBox(null);
    }
    const node = rootRef.current;
    if (!node) return;
    const size = { width: node.offsetWidth, height: node.offsetHeight };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const next = anchorRect
      ? computeAnchoredMenuPosition(anchorRect, size, viewport)
      : computeRootMenuPosition(anchor, size, viewport);
    setRootBox((prev) => (prev && prev.left === next.left && prev.top === next.top ? prev : next));
    const active = document.activeElement;
    if (keyChanged || !active || (!node.contains(active) && !submenuRef.current?.contains(active))) {
      enabledMenuItems(node)[0]?.focus({ preventScroll: true });
    }
  }, [menuKey, anchor.x, anchor.y, anchorRect, nodes, clearHoverTimer]);

  // Measure and clamp submenu portal position, flipping left when right edge is tight.
  useLayoutEffect(() => {
    if (!openSubmenu) {
      setSubmenuBox((prev) => (prev === null ? prev : null));
      return;
    }
    const rootNode = rootRef.current;
    const subNode = submenuRef.current;
    if (!rootNode || !subNode) return;
    const parentBtn = rootNode.querySelector<HTMLButtonElement>(`[data-submenu-id="${CSS.escape(openSubmenu.id)}"]`);
    if (!parentBtn) return;
    const rootRect = rootNode.getBoundingClientRect();
    const parentRect = parentBtn.getBoundingClientRect();
    const pos = computeSubmenuPosition(
      {
        left: parentRect.left,
        top: parentRect.top,
        right: parentRect.right,
        bottom: parentRect.bottom,
        width: parentRect.width,
        height: parentRect.height,
      },
      { width: subNode.offsetWidth, height: subNode.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      {
        rootRect: {
          left: rootRect.left,
          top: rootRect.top,
          right: rootRect.right,
          bottom: rootRect.bottom,
          width: rootRect.width,
          height: rootRect.height,
        },
      },
    );
    setSubmenuBox((prev) => (prev && prev.left === pos.left && prev.top === pos.top && prev.side === pos.side ? prev : pos));
    if (focusSubmenuOnOpenRef.current) {
      focusSubmenuOnOpenRef.current = false;
      enabledMenuItems(subNode)[0]?.focus({ preventScroll: true });
    }
  }, [openSubmenu, rootBox]);

  // Global outside-click, Escape, resize, blur, and scroll dismissal.
  useEffect(() => {
    const insideMenus = (target: EventTarget | null) =>
      target instanceof Node
      && Boolean(rootRef.current?.contains(target) || submenuRef.current?.contains(target));

    const onMouseDown = (event: Event) => {
      if (insideMenus(event.target)) return;
      clearHoverTimer();
      openedByHoverIdRef.current = null;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (openSubmenuId) {
        closeSubmenuToParent(openSubmenuId);
        return;
      }
      closeAndRestoreFocus();
    };
    const closeImmediate = () => {
      clearHoverTimer();
      openedByHoverIdRef.current = null;
      onClose();
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (insideMenus(target)) return;
      // Ignore unrelated inner scrollers (e.g. a streaming ACP timeline auto-scrolling).
      const currentTrigger = triggerRef.current;
      if (currentTrigger && target instanceof Node && target !== document && !target.contains(currentTrigger)) return;
      closeImmediate();
    };

    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', closeImmediate);
    window.addEventListener('blur', closeImmediate);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', closeImmediate);
      window.removeEventListener('blur', closeImmediate);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [openSubmenuId, clearHoverTimer, onClose, closeSubmenuToParent, closeAndRestoreFocus]);

  const wouldFlipLeft = useCallback(() => {
    if (submenuBox) return submenuBox.side === 'left';
    const rootRect = rootRef.current?.getBoundingClientRect();
    if (!rootRect) return false;
    return window.innerWidth - rootRect.right - 8 < ESTIMATED_SUBMENU_WIDTH + 4;
  }, [submenuBox]);

  const openSubmenuKeyboard = useCallback((id: string) => {
    clearHoverTimer();
    openedByHoverIdRef.current = null;
    if (openSubmenuId === id && submenuRef.current) {
      enabledMenuItems(submenuRef.current)[0]?.focus({ preventScroll: true });
      return;
    }
    focusSubmenuOnOpenRef.current = true;
    setOpenSubmenuId(id);
  }, [clearHoverTimer, openSubmenuId]);

  const handleRootKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = enabledMenuItems(rootRef.current);
    if (!items.length) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      closeAndRestoreFocus();
      return;
    }
    const active = document.activeElement as HTMLButtonElement | null;
    const submenuId = active?.dataset.submenuId;
    if (submenuId) {
      const openByArrow = event.key === 'ArrowRight' || (event.key === 'ArrowLeft' && wouldFlipLeft());
      if (openByArrow || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        openSubmenuKeyboard(submenuId);
        return;
      }
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = active ? items.indexOf(active) : -1;
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    const target = items[next];
    if (openSubmenuId && target?.dataset.submenuId !== openSubmenuId) {
      clearHoverTimer();
      openedByHoverIdRef.current = null;
      setOpenSubmenuId(null);
      setSubmenuBox(null);
    }
    target?.focus();
  }, [closeAndRestoreFocus, wouldFlipLeft, openSubmenuKeyboard, openSubmenuId, clearHoverTimer]);

  const handleSubmenuKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = enabledMenuItems(submenuRef.current);
    if (event.key === 'Tab') {
      event.preventDefault();
      closeAndRestoreFocus();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenuToParent(openSubmenuId);
      return;
    }
    const backKey = event.key === 'ArrowLeft' || (event.key === 'ArrowRight' && submenuBox?.side === 'left');
    if (backKey) {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenuToParent(openSubmenuId);
      return;
    }
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const active = document.activeElement as HTMLButtonElement | null;
    const index = active ? items.indexOf(active) : -1;
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }, [closeAndRestoreFocus, closeSubmenuToParent, openSubmenuId, submenuBox?.side]);

  const scheduleSubmenuOpen = useCallback((id: string) => {
    clearHoverTimer();
    if (openSubmenuId === id) return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = 0;
      focusSubmenuOnOpenRef.current = false;
      openedByHoverIdRef.current = id;
      setOpenSubmenuId(id);
    }, openSubmenuId ? SUBMENU_HOVER_CLOSE_MS : SUBMENU_HOVER_OPEN_MS);
  }, [clearHoverTimer, openSubmenuId]);

  const scheduleSubmenuClose = useCallback(() => {
    clearHoverTimer();
    if (!openSubmenuId) return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = 0;
      openedByHoverIdRef.current = null;
      setOpenSubmenuId(null);
      setSubmenuBox(null);
    }, SUBMENU_HOVER_CLOSE_MS);
  }, [clearHoverTimer, openSubmenuId]);

  const renderAction = (node: WorkbenchMenuAction, inSubmenu: boolean) => (
    <button
      key={node.id}
      type="button"
      role="menuitem"
      disabled={node.disabled}
      data-danger={node.danger ? 'true' : undefined}
      aria-pressed={node.ariaPressed}
      aria-description={node.ariaDescription}
      title={node.title}
      {...node.dataAttrs}
      onMouseEnter={!inSubmenu ? scheduleSubmenuClose : undefined}
      onClick={(event) => {
        event.stopPropagation();
        clearHoverTimer();
        openedByHoverIdRef.current = null;
        node.onSelect?.();
        if (!node.keepOpen) onClose();
      }}
    >
      <Icon name={node.icon} size={14} />
      {node.detail
        ? <span className={styles.menuText}><span>{node.label}</span><small>{node.detail}</small></span>
        : <span className={node.ellipsis ? styles.menuEllipsis : undefined}>{node.label}</span>}
      {node.badge !== undefined && (
        <span className={styles.menuCount} data-tone={node.badgeTone && node.badgeTone !== 'default' ? node.badgeTone : undefined}>
          {node.badge}
        </span>
      )}
      {node.checked && (
        <span className={styles.menuCheck}>
          <Icon name="check" size={14} />
        </span>
      )}
      {node.shortcut && <kbd>{node.shortcut}</kbd>}
    </button>
  );

  const renderNodes = (list: readonly WorkbenchMenuNode[], inSubmenu: boolean) =>
    list.map((node) => {
      if (node.kind === 'divider') {
        return <span key={node.id} className={styles.menuDivider} role="separator" />;
      }
      if (node.kind === 'action') {
        return renderAction(node, inSubmenu);
      }
      const isOpen = openSubmenuId === node.id;
      return (
        <button
          key={node.id}
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={isOpen}
          disabled={node.disabled}
          title={node.title}
          data-submenu-id={node.id}
          data-submenu-open={isOpen ? 'true' : undefined}
          {...node.dataAttrs}
          onMouseEnter={() => scheduleSubmenuOpen(node.id)}
          onClick={(event) => {
            event.stopPropagation();
            clearHoverTimer();
            focusSubmenuOnOpenRef.current = false;
            const wasOpenedByHover = openedByHoverIdRef.current === node.id;
            openedByHoverIdRef.current = null;
            setOpenSubmenuId((current) => {
              if (current === node.id) {
                return wasOpenedByHover ? node.id : null;
              }
              return node.id;
            });
          }}
        >
          <Icon name={node.icon} size={14} />
          <span>{node.label}</span>
          {node.badge !== undefined && (
            <span className={styles.menuCount} data-tone={node.badgeTone && node.badgeTone !== 'default' ? node.badgeTone : undefined}>
              {node.badge}
            </span>
          )}
          <span className={styles.menuChevron} aria-hidden="true">
            <Icon name="chevronRight" size={12} />
          </span>
        </button>
      );
    });

  return createPortal(
    <>
      <div
        ref={rootRef}
        className={`${rowMenuStyles.rowMenuList} ${styles.contextMenu}`}
        role="menu"
        aria-label={ariaLabel}
        data-workbench-menu="root"
        style={rootBox ?? { top: 0, left: -10000 }}
        onKeyDown={handleRootKeyDown}
        onContextMenu={(event) => event.preventDefault()}
      >
        {renderNodes(nodes, false)}
      </div>
      {openSubmenu && (
        <div
          ref={submenuRef}
          className={`${rowMenuStyles.rowMenuList} ${styles.contextMenu} ${styles.submenuPortal}`}
          role="menu"
          aria-label={openSubmenu.label}
          data-workbench-menu="submenu"
          data-submenu-for={openSubmenu.id}
          data-submenu-side={submenuBox?.side}
          style={submenuBox ? { top: submenuBox.top, left: submenuBox.left } : { top: 0, left: -10000 }}
          onMouseEnter={clearHoverTimer}
          onKeyDown={handleSubmenuKeyDown}
          onContextMenu={(event) => event.preventDefault()}
        >
          {renderNodes(openSubmenu.items, true)}
        </div>
      )}
    </>,
    document.body,
  );
}
