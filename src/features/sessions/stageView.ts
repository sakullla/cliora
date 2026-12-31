/** What the main area of the workbench shows. Every view but `sessions` covers the panes, which stay mounted. */
export type StageView =
  | { kind: 'sessions' }
  | { kind: 'team'; teamId: string | null }
  | { kind: 'team-new' }
  | { kind: 'compare'; groupId: string };

export const SESSIONS_VIEW: StageView = { kind: 'sessions' };

/**
 * The view that can be shown now: a team view needs the feature switch, a comparison its group.
 * Without them the sessions come back.
 */
export function resolveStageView(view: StageView, available: { teams: boolean; compareGroupIds: readonly string[] }): StageView {
  if (view.kind === 'team' || view.kind === 'team-new') return available.teams ? view : SESSIONS_VIEW;
  if (view.kind === 'compare') return available.compareGroupIds.includes(view.groupId) ? view : SESSIONS_VIEW;
  return view;
}

/**
 * The session `step` places away in the switching order, or null when there is nothing to do.
 * From another view a single session is still a target: choosing it brings the sessions back.
 */
export function steppedSession(ids: readonly string[], current: string | null, step: 1 | -1, sessionsShown: boolean): string | null {
  if (!ids.length) return null;
  const index = current ? ids.indexOf(current) : -1;
  if (index < 0) return step > 0 ? ids[0] : ids[ids.length - 1];
  if (ids.length < 2 && sessionsShown) return null;
  return ids[(index + step + ids.length) % ids.length];
}
