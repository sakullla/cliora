import type { DoctorCheckItem } from '../../../types/native';
import type { CheckedItems } from './doctorModel';

export type RunTool = { id: string; name: string };
/** `stopping`: the check in progress ends first, the next ones are not started. */
export type RunPhase = 'idle' | 'running' | 'stopping' | 'stopped' | 'done';
export type RunState = {
  phase: RunPhase;
  /** The CLIs of this round; empty when none is enabled and only the computer is checked. */
  tools: readonly RunTool[];
  /** The one being checked. */
  current: RunTool | null;
  /** Its place in the round, from one. */
  position: number;
  checked: ReadonlyMap<string, CheckedItems>;
  failures: ReadonlyMap<string, unknown>;
  sharedSince: number;
};
type Check = (toolId: string | null) => Promise<{ items: readonly DoctorCheckItem[] }>;

const COMPUTER = '';
const EMPTY: RunState = { phase: 'idle', tools: [], current: null, position: 0, checked: new Map(), failures: new Map(), sharedSince: 0 };

/** The CLIs of a round without an answer and without a failure. */
export const unchecked = (state: RunState) => state.tools.filter(tool => !state.checked.has(tool.id) && !state.failures.has(tool.id));
export const busy = (state: RunState) => state.phase === 'running' || state.phase === 'stopping';

/**
 * Checks the CLIs one after the other and never writes. Every round has its own number; an answer of an
 * earlier one, or one that arrives after `dispose`, changes nothing.
 */
export function createDoctorRun(check: Check) {
  let state = EMPTY;
  let round = 0;
  let clock = 0;
  const listeners = new Set<() => void>();
  const set = (next: Partial<RunState>) => { state = { ...state, ...next }; for (const listener of listeners) listener(); };
  const without = <T,>(map: ReadonlyMap<string, T>, id: string) => { const next = new Map(map); next.delete(id); return next; };

  async function walk(mine: number, queue: readonly RunTool[]) {
    for (const tool of queue) {
      if (mine !== round) return;
      if (state.phase === 'stopping') break;
      set({ current: tool, position: state.tools.indexOf(tool) + 1, failures: without(state.failures, tool.id) });
      const startedAt = ++clock;
      try {
        const report = await check(tool.id || null);
        if (mine !== round) return;
        if (!Array.isArray(report?.items)) throw new TypeError('The diagnostics returned no list.');
        set({ checked: new Map(state.checked).set(tool.id, { items: report.items, startedAt }) });
      } catch (error) {
        if (mine !== round) return;
        set({ checked: without(state.checked, tool.id), failures: new Map(state.failures).set(tool.id, error) });
      }
    }
    if (mine === round) set({ phase: unchecked(state).length ? 'stopped' : 'done', current: null });
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    state: () => state,
    /** A new round; nothing of the last one stays. */
    start(tools: readonly RunTool[]) {
      const round_ = tools.length ? tools : [{ id: COMPUTER, name: '' }];
      state = { ...EMPTY, phase: 'running', tools: round_ };
      void walk(++round, round_);
    },
    /** The rest of a stopped round. */
    resume() {
      if (busy(state)) return;
      set({ phase: 'running' });
      void walk(++round, unchecked(state));
    },
    /** One CLI again; the answers of the others stay. */
    retry(toolId: string) {
      const tool = state.tools.find(item => item.id === toolId);
      if (busy(state) || !tool) return;
      set({ phase: 'running' });
      void walk(++round, [tool]);
    },
    stop() { if (state.phase === 'running') set({ phase: 'stopping' }); },
    /**
     * Reads the checks of the computer again, after something they report was changed. They come with
     * every CLI, so any one of the round answers for them. Older answers about the computer then no longer count.
     */
    async refreshShared(): Promise<readonly DoctorCheckItem[] | null> {
      const mine = round;
      const startedAt = ++clock;
      const tool = state.tools.find(item => state.checked.has(item.id)) ?? state.tools[0];
      const report = await check(tool?.id || null);
      if (mine !== round || !Array.isArray(report?.items)) return null;
      const items = report.items.filter(item => !item.toolId);
      // Kept apart from the CLI that was asked, whose own answer stays as it was.
      set({ checked: new Map(state.checked).set('shared:', { items, startedAt }), sharedSince: startedAt });
      return items;
    },
    dispose() { round++; state = EMPTY; },
  };
}
export type DoctorRun = ReturnType<typeof createDoctorRun>;
