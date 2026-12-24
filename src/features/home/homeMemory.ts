import type { Project } from '../../types/launch';
import type { RemoteProject, RemoteTarget } from '../../types/remote';
import type { HistorySession } from '../../types/history';

/**
 * What the home page last showed, for as long as the app runs. The page unmounts when another one
 * opens; starting from the last data gives it its full height in the first frame, so the shell can
 * put the scroll position back before anything is inserted above it. Every read still runs and
 * replaces this, and nothing here is written to disk.
 *
 * It is for display only. Whatever happens once (revealing, focusing, opening an editor) or starts a
 * CLI waits for the current read.
 */
export const homeMemory: {
  projects?: Project[];
  profileNames?: Record<string, Record<string, string> | null>;
  remoteTargets?: RemoteTarget[];
  remoteProjects?: RemoteProject[];
  /** Rows shown for one search, order, filter and host. */
  projectRows?: { key: string; limit: number };
  attentionOnly?: boolean;
  /** The last tray repair this page took on; App keeps the request after the page is left. */
  handledRepair?: number;
  /** Recent sessions, for the managed tools they were read with. */
  sessions?: { tools: string; items: HistorySession[] };
} = {};
