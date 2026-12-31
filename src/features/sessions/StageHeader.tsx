import type { MouseEvent, ReactNode } from 'react';
import { windowDragRegionProps, type WindowChrome } from '../../components/WindowControls';
import styles from './SessionWorkbench.module.css';

/** What the workbench gives the title bar of whichever view is in front. */
export type StageFrame = {
  /** The workbench is the page on screen. */
  active: boolean;
  /** Set when this bar is also the title bar of the window. */
  chrome: WindowChrome | null;
  /** Receives the place of the caption buttons. Only the bar in front may claim it. */
  captionSlotRef?: (node: HTMLElement | null) => void;
  /** Opens the session list where no sidebar shows it. */
  switcher?: ReactNode;
  /** The inbox, where the sidebar does not offer it. */
  inbox?: ReactNode;
};

/** The one title bar of the main area: window dragging, room for the window buttons, the session switcher. */
export function StageHeader({ frame, lead, tail, onDoubleClick }: {
  frame: StageFrame;
  lead: ReactNode;
  tail?: ReactNode;
  onDoubleClick?: (event: MouseEvent<HTMLElement>) => void;
}) {
  return <header className={styles.stageBar} data-window-titlebar={frame.chrome ?? undefined} {...windowDragRegionProps(frame.chrome)} onDoubleClick={onDoubleClick}>
    <div className={styles.stageLead}>{frame.switcher}{lead}</div>
    <div className={styles.stageTail}>{tail}</div>
    {frame.captionSlotRef && <span ref={frame.captionSlotRef} className={styles.captionSlot} data-chrome={frame.chrome ?? undefined} />}
  </header>;
}
