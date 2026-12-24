import type { Page } from '@playwright/test';

/** Runs in the page: named commands answer only after `releaseCommand`, or with what `answers` holds. */
function wrapInvoke(names: string[]) {
  const app = window as any;
  const invoke = app.__TAURI_INTERNALS__.invoke;
  const state = app.__held = { names: new Set(names), waiting: [] as Array<() => void>, answers: {} as Record<string, any>, seen: [] as Array<{ command: string; args: any }> };
  app.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
    state.seen.push({ command, args });
    if (state.names.has(command)) await new Promise<void>(resolve => state.waiting.push(resolve));
    const answer = state.answers[command];
    if (answer?.fails) throw { message: answer.fails };
    return answer ? answer.value : invoke(command, args);
  };
}

/** Holds commands of the page as it is now. */
export const holdCommands = (page: Page, ...names: string[]) => page.evaluate(wrapInvoke, names);
/** Holds commands from the next load on, including those the app sends while it starts. */
export const holdCommandsOnLoad = (page: Page, ...names: string[]) => page.addInitScript(wrapInvoke, names);
export const heldCommands = (page: Page) => page.evaluate(() => (window as any).__held.waiting.length as number);
export const answerCommand = (page: Page, command: string, answer: { value?: unknown; fails?: string }) => page.evaluate(([command, answer]) => { (window as any).__held.answers[command as string] = answer; }, [command, answer] as const);
export const releaseCommands = (page: Page) => page.evaluate(() => { const held = (window as any).__held; held.names.clear(); held.waiting.splice(0).forEach((go: () => void) => go()); });
export const launchRequests = (page: Page) => page.evaluate(() => (window as any).__held.seen.filter((call: any) => call.command === 'launch_cli').map((call: any) => call.args.request ?? call.args));
