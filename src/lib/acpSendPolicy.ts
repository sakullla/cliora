import type { AcpSessionSnapshot } from '../types/acp';

export type RunningSend = 'queue' | 'guide' | 'interrupt';
export type TurnAction = { turnId: string; interrupt: boolean };

type LiveTurn = Pick<AcpSessionSnapshot, 'state' | 'foreground' | 'pending' | 'agent' | 'hasSshOwner'>;

/** Older hosts have no actionTurnId. They can still queue safely. */
export function runningAlternative(session: LiveTurn, writable: boolean): RunningSend | null {
  if (!writable || session.state !== 'running' || session.pending.length || session.hasSshOwner
    || !session.foreground?.actionTurnId) return null;
  const steer = session.agent?.sessionCapabilities?.steer;
  return steer === true ? 'guide' : steer === false ? 'interrupt' : null;
}

/** Revalidate after confirmation, attachment preparation or a connection change.
 * A stale selection must never turn into another operation. */
export function turnAction(
  session: LiveTurn, writable: boolean, choice: RunningSend,
  selectedTurn: string | undefined, confirmed: boolean,
): TurnAction | null {
  if (!selectedTurn || session.foreground?.actionTurnId !== selectedTurn
    || runningAlternative(session, writable) !== choice
    || (choice === 'interrupt' && !confirmed)) return null;
  return { turnId: selectedTurn, interrupt: choice === 'interrupt' };
}

export function forceStopAvailable(stoppingSince: number | null | undefined, now: number, grace: number) {
  return stoppingSince != null && Number.isFinite(stoppingSince) && now - stoppingSince >= grace;
}
