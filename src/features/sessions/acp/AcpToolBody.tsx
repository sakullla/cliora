import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { FoldButton } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import type { AcpToolCall, AcpToolContent } from '../../../types/acp';
import { useAcpCallSnapshot, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import { acpIsLive, acpTerminal } from '../acpSession';
import { AcpCopyButton } from './AcpCopyButton';
import { useAcpContextTarget } from './acpContextTarget';
import { AcpDiff } from './AcpDiff';
import { AcpImageFileCard, AcpToolImages } from './AcpImagePreview';
import { AcpTerminalOutput, WrapIcon } from './AcpTerminalOutput';
import { splitMatchRuns } from './acpSearch';
import { detailAddsToHeadline, toolDetail } from './toolTitle';
import { displayPath, formatCommandDuration, terminalText, insideDirectory, locationTarget, parseCommandOutput, shortSessionId, splitImageSources, stripOuterCodeFence, visibleControls, type SessionIdView } from './acpView';
import styles from './acp.module.css';

/** Text longer than this starts folded to a few lines, with "show all". */
const LONG_TEXT = 600;
const LONG_LINES = 8;
/** A step line cuts a long title; its body carries the whole thing, copyable. */
const LONG_TITLE = 48;
/** When a single tool call carries many diffs, keep only the first few open by default. */
const MULTI_DIFF_OPEN_LIMIT = 3;
/** When a single tool call lists many file locations, preview the first batch. */
const LOCATIONS_PREVIEW = 20;

/** Command output folds past this many lines, with a fade and "show all N lines" (ADR-4). */
const COMMAND_LINES = 16;

function isLong(text: string, lines = LONG_LINES) {
  return text.length > LONG_TEXT * (lines / LONG_LINES) || text.split('\n').length > lines;
}

/**
 * A session id as a short chip (R7): long generated ids read as their first 8 characters,
 * the whole id is the hover text, and a click copies the whole id.
 */
export function AcpSessionIdChip({ id }: { id: SessionIdView | string }) {
  const { t } = useTranslation();
  const view = typeof id === 'string' ? shortSessionId(id) : id;
  const [result, setResult] = useState<'' | 'copied' | 'failed'>('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!view) return null;
  const label = result === 'copied' ? t('sessions.acpCopied') : result === 'failed' ? t('sessions.acpCopyFailed') : t('sessions.acpCopySessionId', { id: view.full });
  return <button
    type="button"
    className={styles.sessionIdChip}
    data-acp-session-id={view.full}
    data-copy-result={result || undefined}
    aria-label={label}
    title={label}
    onClick={(event) => {
      // Sits beside a fold toggle: copying never opens or closes the card.
      event.stopPropagation();
      void writeClipboard(view.full).then((ok) => {
        setResult(ok ? 'copied' : 'failed');
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setResult(''), 1600);
      });
    }}
  >{view.short}</button>;
}

/**
 * The agent's own input for a call (R18). A structured result is what the reader came
 * for, so the JSON stays behind "原始输入" and is only rendered once it is opened: the
 * payload can be a large write parameter, and rendering it for every step would cost the
 * conversation time and space it does not need.
 */
/** The agent's input as fields a person can read: a JSON object becomes one row per key,
 *  a string value keeps its own line breaks (a SQL query, a shell command), and an MCP
 *  call's `{ server, tool, arguments }` envelope shows only its arguments, since the step
 *  line already names the server and the tool. Anything else stays as written. */
export function rawInputFields(text: string): Array<{ key: string; value: string }> | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  let body = parsed;
  if (isRecord(body) && isRecord(body.arguments) && ('tool' in body || 'server' in body)) body = body.arguments;
  if (!isRecord(body)) return null;
  const entries = Object.entries(body);
  if (!entries.length || entries.length > 24) return null;
  return entries.map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value) }));
}

function RawInput({ memoryKey, text, searchQuery = '', searchCase = false, forceExpand = false }: {
  memoryKey: string;
  text: string;
  searchQuery?: string;
  searchCase?: boolean;
  forceExpand?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const [all, setAll] = useViewMemory(`${memoryKey}:all`, false);
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!forceExpand || !trimmed) return;
    const hay = visibleControls(text);
    if (searchCase ? hay.includes(trimmed) : hay.toLowerCase().includes(trimmed.toLowerCase())) setAll(true);
  }, [forceExpand, searchQuery, searchCase, text]);
  const fields = useMemo(() => (all ? rawInputFields(text) : null), [all, text]);
  return <div className={styles.toolText} data-acp-raw-input="">
    <button type="button" className={styles.linkAction} aria-expanded={all} aria-controls={bodyId} onClick={() => setAll((value) => !value)}>
      <Icon name="chevronRight" size={11} className={styles.disclosure} />
      {t('sessions.acpToolInput')}
    </button>
    {all && <div id={bodyId} className={styles.toolPreWrap}>
      {fields
        ? <dl className={styles.rawFields}>
          {fields.map((field) => <div key={field.key} className={styles.rawField}>
            <dt>{renderRuns(field.key, searchQuery, searchCase)}</dt>
            <dd><pre className={styles.rawValue}>{renderRuns(field.value, searchQuery, searchCase)}</pre></dd>
          </div>)}
        </dl>
        : <pre className={styles.toolPre}>{renderRuns(text, searchQuery, searchCase)}</pre>}
      <AcpCopyButton text={text} label={t('sessions.acpToolInputCopy')} className={styles.toolPreCopy} />
    </div>}
  </div>;
}

/** What a typed diff says about itself, worded for the reader. A plain edit or a
 *  new file needs no extra line: the diff body says it. */
function diffLabel(content: Extract<AcpToolContent, { type: 'diff' }>): string {
  switch (content.change) {
    case 'delete': return 'sessions.acpDiffDelete';
    case 'rename': return 'sessions.acpDiffRename';
    case 'copy': return 'sessions.acpDiffCopy';
    case 'binary': return 'sessions.acpDiffBinary';
    case 'patch': return 'sessions.acpDiffPartial';
    default: return '';
  }
}

export function renderRuns(text: string, query: string, caseSensitive: boolean) {
  const safe = visibleControls(text);
  if (!query.trim()) return safe;
  return splitMatchRuns(safe, query, caseSensitive).map((run, index) => run.hit
    ? <mark key={index} className={styles.findMark}>{run.text}</mark>
    : run.text);
}

/** Structured mini-console card for shell execution text output: parses exit code /
 *  duration metadata, separates output surface, disables ligatures, and offers wrap + copy. */
function CommandOutputCard({ memoryKey, text, command, truncated, status, searchQuery = '', searchCase = false, forceExpand = false }: {
  memoryKey: string;
  text: string;
  /** The command the call ran, for the context menu's "copy command". */
  command?: string;
  truncated: boolean;
  status: AcpToolCall['status'];
  searchQuery?: string;
  searchCase?: boolean;
  forceExpand?: boolean;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useViewMemory(`${memoryKey}:all`, false);
  const [wrap, setWrap] = useViewMemory(`${memoryKey}:wrap`, true);
  const parsed = parseCommandOutput(text);
  const displayBody = parsed.body;
  const copyText = parsed.body || parsed.raw;
  const long = isLong(displayBody, COMMAND_LINES);
  const failed = (parsed.exitCode !== null && parsed.exitCode !== 0) || (parsed.exitCode === null && status === 'failed');
  const succeeded = parsed.exitCode === 0;
  const running = status === 'in_progress' || status === 'pending';
  const durationLabel = parsed.durationMs !== null ? formatCommandDuration(parsed.durationMs) : '';

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!forceExpand || !long || !trimmed) return;
    const hay = visibleControls(displayBody);
    const matched = searchCase ? hay.includes(trimmed) : hay.toLowerCase().includes(trimmed.toLowerCase());
    if (matched) setAll(true);
  }, [forceExpand, long, searchQuery, searchCase, displayBody]);

  // Running, success and failure read from the head alone (ADR-4): the exit chip stays
  // visible, while wrap and copy are a quiet icon group shown on hover or focus.
  const state = failed ? 'failed' : succeeded ? 'succeeded' : running ? 'running' : 'done';
  // The printed output reads like a terminal's to a right-click (ADR-6).
  const contextRef = useAcpContextTarget<HTMLDivElement>(() => ({
    kind: 'terminal',
    command: command || undefined,
    output: copyText || undefined,
    wrap: displayBody.trim() ? { on: wrap, toggle: () => setWrap((current) => !current) } : undefined,
    open: long ? { on: all, toggle: () => setAll((value) => !value) } : undefined,
  }));
  return <div ref={contextRef} data-acp-ctx="terminal" className={styles.cmdCard} data-acp-command-output="" data-state={state} data-failed={failed || undefined} data-succeeded={succeeded || undefined}>
    <div className={styles.cmdHead}>
      <Icon name="terminal" size={12} className={styles.cmdHeadIcon} />
      <span className={styles.cmdLabel}>{t('sessions.acpCommandOutput')}</span>
      {parsed.exitCode !== null
        ? <span className={styles.cmdExit} data-failed={failed || undefined} data-succeeded={succeeded || undefined} data-acp-command-exit={parsed.exitCode}>
            {t('sessions.acpTerminalExit', { code: parsed.exitCode })}
          </span>
        : failed && <span className={styles.cmdExit} data-failed="">{t('sessions.acpToolFailed')}</span>}
      {durationLabel && <span className={styles.cmdMeta} data-acp-command-duration="">{durationLabel}</span>}
      {parsed.lineCount > 0 && <span className={styles.cmdMeta} data-acp-command-lines="">{t('sessions.acpCommandLines', { count: parsed.lineCount })}</span>}
      <div className={styles.cmdTools} data-acp-hover-tools="">
        {displayBody.trim() && <button
          type="button"
          className={styles.iconAction}
          data-acp-command-wrap=""
          aria-pressed={wrap}
          aria-label={t('sessions.acpCodeWrap')}
          title={wrap ? t('sessions.acpCodeNoWrap') : t('sessions.acpCodeWrap')}
          onClick={() => setWrap((current) => !current)}
        >
          <WrapIcon />
        </button>}
        {copyText && <AcpCopyButton text={copyText} label={t('sessions.acpCopyToolOutput')} />}
      </div>
    </div>
    {displayBody.trim()
      ? <pre className={styles.cmdPre} data-wrap={wrap || undefined} data-folded={(long && !all) || undefined}>
          {renderRuns(displayBody, searchQuery, searchCase)}
        </pre>
      : <p className={styles.cmdEmpty}>{t('sessions.acpTerminalNoOutput')}</p>}
    {(long || truncated) && <div className={styles.cmdFoot}>
      {long && <FoldButton
        expanded={all}
        className={styles.contentFold}
        data-acp-command-expand=""
        onClick={() => setAll((value) => !value)}
      >{all ? t('sessions.acpShowLess') : t('sessions.acpShowAllLines', { count: parsed.lineCount > 0 ? parsed.lineCount : displayBody.split('\n').length })}</FoldButton>}
      {truncated && <span className={styles.truncated}>{t('sessions.acpTruncated')}</span>}
    </div>}
  </div>;
}

/** Plain tool text: shown whole when short, folded with a toggle when long. */
function FoldedText({ memoryKey, text, truncated, label, searchQuery = '', searchCase = false, forceExpand = false }: {
  memoryKey: string;
  text: string;
  truncated: boolean;
  label?: string;
  searchQuery?: string;
  searchCase?: boolean;
  forceExpand?: boolean;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useViewMemory(`${memoryKey}:all`, false);
  const cleaned = stripOuterCodeFence(text);
  const long = isLong(cleaned);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!forceExpand || !long || !trimmed) return;
    const hay = visibleControls(cleaned);
    const matched = searchCase ? hay.includes(trimmed) : hay.toLowerCase().includes(trimmed.toLowerCase());
    if (matched) setAll(true);
  }, [forceExpand, long, searchQuery, searchCase, cleaned]);

  return <div className={styles.toolText}>
    {label && <span className={styles.fieldLabel}>{label}</span>}
    <div className={styles.toolPreWrap}>
      <pre className={styles.toolPre} data-folded={(long && !all) || undefined}>{renderRuns(cleaned, searchQuery, searchCase)}</pre>
      {cleaned && <AcpCopyButton text={cleaned} label={t('sessions.acpCopyToolOutput')} className={styles.toolPreCopy} />}
    </div>
    {(long || truncated) && <div className={styles.inlineActions}>
      {long && <FoldButton expanded={all} className={styles.contentFold} onClick={() => setAll((value) => !value)}>{all ? t('sessions.acpShowLess') : t('sessions.acpShowAll')}</FoldButton>}
      {truncated && <span className={styles.truncated}>{t('sessions.acpTruncated')}</span>}
    </div>}
  </div>;
}

/** Everything a call printed, as its own copy buttons copy each piece (ADR-6). */
export function toolOutputText(call: AcpToolCall, snapshot: Pick<AcpTimelineRowState, 'terminals'>): string {
  const parts: string[] = [];
  for (const content of call.content) {
    if (content.type === 'text') {
      const body = splitImageSources(content.text).text;
      if (call.toolKind === 'execute') {
        const parsed = parseCommandOutput(body);
        parts.push(parsed.body || parsed.raw);
      } else {
        parts.push(stripOuterCodeFence(body));
      }
    } else if (content.type === 'terminal') {
      const terminal = acpTerminal(snapshot, content.terminalId);
      if (terminal?.output) parts.push(terminalText(terminal.output));
    }
  }
  if (!parts.some((part) => part.trim()) && call.output?.text) parts.push(call.output.text);
  return parts.filter((part) => part.trim()).join('\n\n');
}

/** One place a call touched. A right-click copies the whole path, mentions it in the
 *  message box, or opens it where the link itself may (ADR-6). */
function LocationItem({ path, openPath, children }: { path: string; openPath?: () => void; children: ReactNode }) {
  const contextRef = useAcpContextTarget<HTMLLIElement>(() => ({ kind: 'path', path, openPath }));
  return <li ref={contextRef} data-acp-ctx="path" data-acp-ctx-path={path}>{children}</li>;
}

/** What a folded call still shows on its one line: the first place it touched,
 *  relative to the session directory when it lies inside (the opened body keeps the
 *  whole path). */
export function toolSummaryOf(call: AcpToolCall, directory?: string | null): string {
  const location = call.locations[0];
  if (location) return locationTarget(displayPath(directory, location.path), location.line);
  const diff = call.content.find((content) => content.type === 'diff');
  return diff && diff.type === 'diff' ? displayPath(directory, diff.path) : '';
}

/**
 * The details of one tool call: its input, the content it reported (text, diff,
 * terminal, image or session notes) and the places it touched. The standalone tool
 * card and a work-process step both open to this same body.
 */
export function AcpToolBody({
  id,
  call,
  snapshot: rawSnapshot,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  forceOpen = false,
  titleShown = false,
  searchQuery = '',
  searchCase = false,
}: {
  id?: string;
  /** The line above already shows the whole title: no full-command block repeats it. */
  titleShown?: boolean;
  call: AcpToolCall;
  snapshot: AcpTimelineRowState;
  onKillTerminal: (terminalId: string) => Promise<void>;
  /** Stops an agent-owned terminal the agent published `cancel` for. */
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  /** Find or locate opened the call: long text and diffs open to the match too. */
  forceOpen?: boolean;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const snapshot = useAcpCallSnapshot(call, rawSnapshot);
  const { t } = useTranslation();
  const [openError, setOpenError] = useState('');
  const [allLocations, setAllLocations] = useViewMemory(`tool:${call.id}:locations`, false);
  const live = acpIsLive(snapshot);
  const firstImage = call.content.findIndex((content) => content.type === 'image');
  let totalDiffs = 0;
  for (const content of call.content) if (content.type === 'diff') totalDiffs += 1;
  let diffOrdinal = 0;

  // Pictures a CLI saved and named by path stand in for the frames it did not send.
  const imageSources = call.content.flatMap((content) => content.type === 'text' ? splitImageSources(content.text).sources : []);
  const imageEntries = call.content.filter((entry): entry is Extract<AcpToolContent, { type: 'image' }> => entry.type === 'image');
  const media = snapshot.media ?? [];
  const sourcedImages = imageSources.length > 0 && imageEntries.every((entry) => !entry.mediaId || !media.some((record) => record.id === entry.mediaId && !record.reason));
  let sourcesShown = false;
  const sourceCards = () => {
    if (sourcesShown) return null;
    sourcesShown = true;
    return <div key="image-sources" className={styles.toolMedia} data-content="image-source">
      {[...new Set(imageSources)].map((path) => <AcpImageFileCard key={path} path={path} onOpenPath={onOpenPath} />)}
    </div>;
  };

  // The line above names the call in short; the whole command, or patch, opens here as written.
  const terminal = call.content.find((content) => content.type === 'terminal');
  const terminalCommand = terminal?.type === 'terminal' ? acpTerminal(snapshot, terminal.terminalId)?.command : undefined;
  const detail = useMemo(() => toolDetail(call, terminalCommand), [call, terminalCommand]);
  const detailShown = (!titleShown && detail.text.length > LONG_TITLE) || detailAddsToHeadline(call, detail);

  function contentView(content: AcpToolContent, index: number) {
    if (detailShown && index === detail.contentIndex) return null;
    switch (content.type) {
      case 'text': {
        const split = splitImageSources(content.text);
        const renderText = (body: string) => (call.toolKind === 'execute'
          ? <CommandOutputCard memoryKey={`tool:${call.id}:${index}`} text={body} command={detail.text || undefined} truncated={content.truncated} status={call.status} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />
          : <FoldedText memoryKey={`tool:${call.id}:${index}`} text={body} truncated={content.truncated} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />);
        if (!split.sources.length) return <div key={index} className={styles.toolTextGroup}>{renderText(content.text)}</div>;
        return <div key={index} className={styles.toolTextGroup}>
          {split.text && renderText(split.text)}
          {firstImage < 0 && sourceCards()}
        </div>;
      }
      case 'diff': {
        // The kind of change says what the two sides mean: a deletion has no new
        // text, an added empty file is not a deletion, a rename names both paths,
        // and a binary or partial change is not a text diff.
        const label = diffLabel(content);
        const currentDiff = diffOrdinal;
        diffOrdinal += 1;
        return <div key={index} className={styles.diffBlock} data-diff-change={content.change}>
          {label && <p className={styles.fieldLabel} data-diff-label="">{t(label, { path: content.path, old: content.oldPath ?? '' })}</p>}
          {!content.isBinary && <AcpDiff
            memoryKey={`tool:${call.id}:${index}`}
            path={content.path}
            oldText={content.oldText}
            newText={content.newText}
            truncated={content.truncated}
            partial={content.partial || content.change === 'patch'}
            oldPath={content.oldPath}
            open={totalDiffs <= MULTI_DIFF_OPEN_LIMIT || currentDiff < MULTI_DIFF_OPEN_LIMIT}
            forceOpen={forceOpen}
            directory={snapshot.directory}
            onOpenPath={onOpenPath}
            searchQuery={searchQuery}
            searchCase={searchCase}
          />}
        </div>;
      }
      case 'terminal':
        return <AcpTerminalOutput
          key={index}
          terminalId={content.terminalId}
          terminal={acpTerminal(snapshot, content.terminalId)}
          live={live}
          active={call.status === 'pending' || call.status === 'in_progress'}
          omitted={(snapshot.omittedTerminalIds ?? []).includes(content.terminalId)}
          onKill={onKillTerminal}
          onCancel={onCancelWorkItem ? (terminalId) => onCancelWorkItem('terminal', terminalId, null) : undefined}
          shownCommand={detailShown ? detail.text : call.title}
          searchQuery={searchQuery}
          searchCase={searchCase}
        />;
      case 'image':
        // A picture a tool returned shows itself (R25): the real previews from the
        // records the host bound to this call, or the reason they cannot be shown. The
        // step never draws an empty frame or a mere type label. Every picture of the
        // call sits in one grid, placed where the first of them was, so several images
        // read as one result instead of one list per image.
        if (index !== firstImage) return null;
        // The frames carry no bytes but the text named the saved files: the files are the pictures.
        if (sourcedImages) return sourceCards();
        return <div key={`images-${index}`} className={styles.toolMedia} data-content="image" data-media-id={content.mediaId ?? undefined}>
          <AcpToolImages images={imageEntries} media={media} />
        </div>;
      case 'audio':
        // Audio is only ever played when the view can, and never from a restored
        // transcript on its own: the record is named, its bytes stay in the host.
        return <div key={index} className={styles.contentNote} data-content="audio" data-media-id={content.mediaId ?? undefined}><Icon name="info" size={12} />{t('sessions.acpAudioContent', { type: content.mimeType })}</div>;
      case 'session':
        return <div key={index} className={styles.contentNote} data-content="session"><Icon name="branch" size={12} />{t('sessions.acpSessionContent')}<AcpSessionIdChip id={content.sessionId} /></div>;
      default:
        return null;
    }
  }

  // A diff heading already names its path: the same path with no line is not repeated
  // under the call as a second, empty "place it touched". Identical targets fold too.
  const diffPaths = new Set(call.content.flatMap((content) => content.type === 'diff' ? [content.path] : []));
  const seen = new Set<string>();
  const locations = call.locations.filter((location) => {
    if (location.line == null && diffPaths.has(location.path)) return false;
    const target = locationTarget(location.path, location.line);
    if (seen.has(target)) return false;
    seen.add(target);
    return true;
  });

  const shownLocations = allLocations || searchQuery.trim() || locations.length <= LOCATIONS_PREVIEW
    ? locations
    : locations.slice(0, LOCATIONS_PREVIEW);
  const hiddenLocations = locations.length - shownLocations.length;

  return <div id={id} className={styles.toolBody}>
    {detailShown && <div className={styles.toolText} data-acp-tool-title="">
      <div className={styles.commandLine} data-execute={call.toolKind === 'execute' || undefined}>
        {call.toolKind === 'execute' && <span className={styles.commandPrompt} aria-hidden="true">$</span>}
        <code className={styles.commandText}>{renderRuns(detail.text, searchQuery, searchCase)}</code>
        <AcpCopyButton text={detail.text} label={t('sessions.acpStepCommandCopy')} className={styles.commandCopy} />
      </div>
      {!detail.complete && <span className={styles.truncated} data-acp-command-incomplete="">{t('sessions.acpCommandIncomplete')}</span>}
    </div>}
    {call.content.map(contentView)}
    {locations.length > 0 && <ul className={styles.locations} aria-label={t('sessions.acpLocations')}>
      {shownLocations.map((location, index) => {
        const target = locationTarget(location.path, location.line);
        const inside = !!onOpenPath && insideDirectory(snapshot.directory, location.path);
        // The link reads relative to the session directory; its hover text and the
        // opener keep the whole path. While finding, the whole path shows every hit.
        const shown = searchQuery.trim() ? target : locationTarget(displayPath(snapshot.directory, location.path), location.line);
        return <LocationItem key={index} path={location.path} openPath={inside ? () => {
          setOpenError('');
          void onOpenPath?.(target).catch((value) => setOpenError(String((value as { message?: string })?.message ?? value)));
        } : undefined}>
          {inside
            ? <button type="button" className={styles.locationLink} title={t('sessions.acpLocationOpen', { path: target })} onClick={() => {
              setOpenError('');
              void onOpenPath?.(target).catch((value) => setOpenError(String((value as { message?: string })?.message ?? value)));
            }}><Icon name="file" size={12} /><span className={styles.locationPath}>{renderRuns(shown, searchQuery, searchCase)}</span></button>
            : <span className={styles.locationText} title={t('sessions.acpLocationOutside')} data-outside="">{renderRuns(target, searchQuery, searchCase)}</span>}
        </LocationItem>;
      })}
      {hiddenLocations > 0 && <li>
        <button type="button" className={styles.linkAction} data-acp-locations-more="" onClick={() => setAllLocations(true)}>
          {t('sessions.acpLocationsMore', { count: hiddenLocations })}
        </button>
      </li>}
    </ul>}
    {/* A result reported only in rawOutput (an MCP call's result) shows when the call has no
        text or terminal of its own: otherwise the content already says what it returned. */}
    {call.output && !call.content.some((content) => content.type === 'text' || content.type === 'terminal') && <div className={styles.toolOutput} data-acp-tool-output="" data-error={call.output.error || undefined}>
      <FoldedText memoryKey={`tool:${call.id}:output`} text={call.output.text} truncated={false} label={t(call.output.error ? 'sessions.acpToolOutputError' : 'sessions.acpToolOutput')} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />
      {call.output.truncated && <span className={styles.truncated}>{t('sessions.acpToolOutputTruncated')}</span>}
    </div>}
    {call.rawInput && <RawInput memoryKey={`tool:${call.id}:input`} text={call.rawInput} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />}
    {openError && <p className={styles.error} role="alert">{openError}</p>}
  </div>;
}
