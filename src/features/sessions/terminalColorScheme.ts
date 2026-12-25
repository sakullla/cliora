import type { Terminal } from '@xterm/xterm';
import type { TerminalTheme } from './terminalTheme';

/**
 * Color scheme reports (contour's `CSI ? 996 n` and mode 2031), which xterm.js does not have. A CLI
 * reads the background with OSC 10/11 when it starts; without these it cannot know that the app's
 * theme changed later, and keeps painting blocks for the old one. A program that turns mode 2031 on
 * is told about every change and asks for the colors again. One that never does is left alone: an
 * unasked report would arrive in its prompt as typed text.
 */
export function reportColorScheme(term: Pick<Terminal, 'parser'>, options: {
  scheme: () => TerminalTheme;
  send: (reply: string) => void;
  /** History is parsed again on a rebuilt screen: its modes still hold, its questions were answered. */
  replaying: () => boolean;
}): { changed: () => void; dispose: () => void } {
  let subscribed = false;
  const report = () => options.send(`\x1b[?997;${options.scheme() === 'dark' ? 1 : 2}n`);
  const mode = (on: boolean) => (params: (number | number[])[]) => {
    if (params.includes(2031)) subscribed = on;
    // The sequence can name other modes too, which are xterm's.
    return false;
  };
  const handlers = [
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, mode(true)),
    term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, mode(false)),
    term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => {
      if (params[0] !== 996 || options.replaying()) return false;
      report();
      return true;
    }),
    term.parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, (params) => {
      if (params[0] !== 2031 || options.replaying()) return false;
      options.send(`\x1b[?2031;${subscribed ? 1 : 2}$y`);
      return true;
    }),
  ];
  return {
    changed: () => { if (subscribed) report(); },
    dispose: () => handlers.forEach((handler) => handler.dispose()),
  };
}
