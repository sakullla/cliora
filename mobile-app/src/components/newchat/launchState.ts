import { createHostState } from './hostState';

export type LaunchProblem =
  | { kind: 'failed'; text: string }
  /** No answer came: a session may be running. Only the person can say that it is safe to start again. */
  | { kind: 'unknown' }
  /** The host is too old for an option. Starting without it needs a second, explicit tap. */
  | { kind: 'compat' };

type HostLaunch = {
  /** A start is on its way. It goes on when the page is left or another desktop is chosen. */
  starting: boolean;
  problem: LaunchProblem | null;
  /** Counts the starts that worked: the draft of this desktop was used up. */
  finished: number;
};

/** Kept per desktop and outside of the page, so that coming back neither starts twice nor loses the result. */
export const launchState = createHostState<HostLaunch>({ starting: false, problem: null, finished: 0 });
