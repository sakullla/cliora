import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { FoldButton } from '../../../components/ui';
import type { AcpTerminal } from '../../../types/acp';
import { AcpCopyButton } from './AcpCopyButton';
import { useAcpContextTarget } from './acpContextTarget';
import { splitMatchRuns } from './acpSearch';
import { terminalText, visibleControls } from './acpView';
import { useViewMemory } from './acpRenderCache';
import styles from './acp.module.css';

function renderRuns(text: string, query: string, caseSensitive: boolean) {
  if (!query.trim()) return text;
  return splitMatchRuns(text, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/** The soft-wrap glyph of the quiet wrap toggles on command, terminal and code heads. */
export function WrapIcon({ size = 12 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M4 6h16M4 12h13a3 3 0 0 1 0 6h-4m2-2-2 2 2 2M4 18h5" />
  </svg>;
}

/** Output past this many lines folds behind "show all N lines" (ADR-4). */
const TERMINAL_LINES = 16;

/** Two spellings of one command line: the call's title often joins its lines with spaces. */
function sameCommand(command: string, shown: string): boolean {
  const flat = (value: string) => value.replace(/\s+/g, ' ').trim();
  return !!shown && flat(command) === flat(shown);
}

/**
 * A terminal a tool call embeds: the command, its live output as plain text, and
 * how it ended. While it runs, "Stop" ends its whole process tree through the
 * host; the output stays readable after it ends or is released. A terminal the
 * agent ran itself (`agentOwned`) is read-only: the host shows it but cannot
 * stop it, and it stops counting as running once the tool call that embeds it
 * has ended. Without a record the card says whether output is still expected
 * (`active`: the tool call is pending or in progress), or that the host dropped
 * the record past its retention bound (`omitted`) — never "no output" then.
 */
export function AcpTerminalOutput({ terminalId, terminal, live, active = false, omitted = false, onKill, onCancel, shownCommand = '', searchQuery = '', searchCase = false }: {
  terminalId: string;
  terminal: AcpTerminal | null;
  live: boolean;
  /** The tool call that embeds the terminal is still pending or in progress. */
  active?: boolean;
  /** The host dropped this terminal's record; its output was omitted, not empty. */
  omitted?: boolean;
  onKill: (terminalId: string) => Promise<void>;
  /** Stops this terminal through the agent; present only where it published `cancel`. */
  onCancel?: (terminalId: string) => Promise<void>;
  /** The command as the call around this terminal already shows it (its title, its full
   *  command block). The same command is not printed a second time in the head. */
  shownCommand?: string;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [wrap, setWrap] = useViewMemory(`terminal:${terminalId}:wrap`, true);
  const [expanded, setExpanded] = useViewMemory(`terminal:${terminalId}:all`, false);
  // Every arriving line is drawn in the frame it arrives (R24): the text is read once per
  // output value, so a growing command costs a string read and a text update, not a rescan.
  const output = terminal?.output ?? '';
  const text = useMemo(() => terminalText(output), [output]);
  // A long log is capped to 16 lines by default, fading out at the bottom once it ended;
  // only a log past that gets "show all N lines", so short output stays quiet (ADR-4).
  const lineCount = useMemo(() => (text ? text.replace(/\n$/, '').split('\n').length : 0), [text]);
  const longOutput = text.length > 1200 || lineCount > TERMINAL_LINES;
  const outputRef = useRef<HTMLPreElement | null>(null);
  const followRef = useRef(true);
  useLayoutEffect(() => {
    const node = outputRef.current;
    if (node && followRef.current) node.scrollTop = node.scrollHeight;
  }, [text]);

  const exit = terminal?.exitStatus;
  // Nothing more arrives for an agent's own command once its tool call ended.
  const ended = !terminal || !!exit || terminal.released || (terminal.agentOwned && !active);
  const running = !ended;
  const killable = !!terminal && running && live && !terminal.agentOwned;
  // An agent-owned terminal can only be stopped when the object itself published
  // `cancel`; a withdrawal removes the button with the next snapshot.
  const cancellable = !!terminal && running && live && terminal.agentOwned && !!terminal.cancel && !!onCancel;
  function stop() {
    if (busy || (!killable && !cancellable)) return;
    setBusy(true);
    setError('');
    void (killable ? onKill(terminalId) : onCancel!(terminalId))
      .catch((value) => setError(String((value as { message?: string })?.message ?? value)))
      .finally(() => setBusy(false));
  }
  // A right-click on the terminal copies its command or output, unfolds a long log and
  // stops it while it runs (ADR-6), through the same calls as its own buttons.
  const contextRef = useAcpContextTarget<HTMLDivElement>(() => ({
    kind: 'terminal',
    command: terminal?.command || undefined,
    output: text || undefined,
    wrap: text ? { on: wrap, toggle: () => setWrap((current) => !current) } : undefined,
    open: longOutput ? { on: expanded, toggle: () => setExpanded((current) => !current) } : undefined,
    stop: (killable || cancellable) && !busy ? stop : undefined,
  }));

  if (!terminal) {
    const state = omitted ? 'omitted' : live && active ? 'waiting' : 'empty';
    return <div className={styles.terminal} data-content="terminal" data-terminal-id={terminalId}>
      <p className={styles.note} data-terminal-state={state}>{t(state === 'omitted' ? 'sessions.acpTerminalOmitted' : state === 'waiting' ? 'sessions.acpTerminalWaiting' : 'sessions.acpTerminalNoOutput')}</p>
    </div>;
  }
  const status = exit
    ? exit.signal ? t('sessions.acpTerminalSignal', { signal: exit.signal }) : t('sessions.acpTerminalExit', { code: exit.exitCode ?? '?' })
    : terminal.agentOwned && ended ? t('sessions.acpTerminalEnded')
    : terminal.released ? t('sessions.acpTerminalReleased') : t('sessions.acpTerminalRunning');
  const failed = !!exit && (exit.signal != null || (exit.exitCode != null && exit.exitCode !== 0));
  const state = running ? 'running' : failed ? 'failed' : exit ? 'succeeded' : 'ended';
  return <div ref={contextRef} className={styles.terminal} data-content="terminal" data-acp-ctx="terminal" data-terminal-id={terminalId} data-state={state} data-running={running || undefined} data-failed={failed || undefined} data-agent-owned={terminal.agentOwned || undefined}>
    <div className={styles.terminalHead}>
      <Icon name="terminal" size={12} />
      {sameCommand(terminal.command, shownCommand)
        ? <span className={styles.terminalLabel} title={terminal.cwd}>{t('sessions.acpTerminalOutputLabel')}</span>
        : <code className={styles.terminalCommand} title={terminal.cwd}>{renderRuns(visibleControls(terminal.command), searchQuery, searchCase)}</code>}
      <span className={styles.terminalStatus} data-failed={failed || undefined} data-running={running || undefined} role="status">
        {running && <Icon name="refresh" size={11} className={styles.terminalSpinner} />}
        {status}
      </span>
      <span className={styles.cmdTools} data-acp-hover-tools="">
        {text && <button
          type="button"
          className={styles.iconAction}
          data-acp-terminal-wrap=""
          aria-pressed={wrap}
          aria-label={t('sessions.acpCodeWrap')}
          title={wrap ? t('sessions.acpCodeNoWrap') : t('sessions.acpCodeWrap')}
          onClick={() => setWrap((current) => !current)}
        >
          <WrapIcon />
        </button>}
        <AcpCopyButton text={terminalText(terminal.output)} label={t('sessions.acpCopyOutput')} />
      </span>
      {killable && <button type="button" className={styles.action} data-variant="danger" disabled={busy} onClick={stop}><Icon name="square" size={11} />{t('sessions.acpTerminalKill')}</button>}
      {cancellable && <button type="button" className={styles.action} data-variant="danger" data-work-cancel="terminal" disabled={busy} onClick={stop}><Icon name="square" size={11} />{t('sessions.acpCancelItem')}</button>}
    </div>
    {terminal.truncated && <p className={styles.truncatedNote}>{t('sessions.acpTerminalTruncated')}</p>}
    <pre ref={outputRef} className={styles.terminalOutput} data-wrap={wrap || undefined} data-expanded={expanded || undefined} data-folded={(longOutput && !expanded && !running) || undefined} tabIndex={0} aria-label={t('sessions.acpTerminalOutput', { command: terminal.command })} onScroll={(event) => {
      const node = event.currentTarget;
      followRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 8;
    }}>{text ? renderRuns(text, searchQuery, searchCase) : <span className={styles.muted} data-terminal-state={running ? 'waiting' : 'empty'}>{running ? t('sessions.acpTerminalWaiting') : t('sessions.acpTerminalNoOutput')}</span>}</pre>
    {longOutput && <div className={styles.cmdFoot}>
      <FoldButton
        expanded={expanded}
        className={styles.contentFold}
        data-acp-terminal-expand=""
        onClick={() => setExpanded((current) => !current)}
      >{expanded ? t('sessions.acpTerminalOutputCollapse') : t('sessions.acpTerminalOutputExpand', { count: lineCount })}</FoldButton>
    </div>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </div>;
}
