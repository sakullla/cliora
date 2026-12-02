import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpToolCall, AcpToolContent } from '../../../types/acp';
import { acpIsLive, acpTerminal } from '../acpSession';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpDiff } from './AcpDiff';
import { AcpImageFileCard, AcpToolImages } from './AcpImagePreview';
import { AcpTerminalOutput } from './AcpTerminalOutput';
import { splitMatchRuns } from './acpSearch';
import { displayPath, insideDirectory, locationTarget, splitImageSources, stripOuterCodeFence, visibleControls } from './acpView';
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

function isLong(text: string) {
  return text.length > LONG_TEXT || text.split('\n').length > LONG_LINES;
}

/**
 * The agent's own input for a call (R18). A structured result is what the reader came
 * for, so the JSON stays behind "原始输入" and is only rendered once it is opened: the
 * payload can be a large write parameter, and rendering it for every step would cost the
 * conversation time and space it does not need.
 */
function RawInput({ text, searchQuery = '', searchCase = false, forceExpand = false }: {
  text: string;
  searchQuery?: string;
  searchCase?: boolean;
  forceExpand?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const [all, setAll] = useState(false);
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!forceExpand || !trimmed) return;
    const hay = visibleControls(text);
    if (searchCase ? hay.includes(trimmed) : hay.toLowerCase().includes(trimmed.toLowerCase())) setAll(true);
  }, [forceExpand, searchQuery, searchCase, text]);
  return <div className={styles.toolText} data-acp-raw-input="">
    <button type="button" className={styles.linkAction} aria-expanded={all} aria-controls={bodyId} onClick={() => setAll((value) => !value)}>
      <Icon name="chevronRight" size={11} className={styles.disclosure} />
      {t('sessions.acpToolInput')}
    </button>
    {all && <div className={styles.inlineActions}>
      <AcpCopyButton text={text} label={t('sessions.acpToolInputCopy')} />
    </div>}
    {all && <pre id={bodyId} className={styles.toolPre}>{renderRuns(text, searchQuery, searchCase)}</pre>}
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

/** Plain tool text: shown whole when short, folded with a toggle when long. */
function FoldedText({ text, truncated, label, searchQuery = '', searchCase = false, forceExpand = false }: {
  text: string;
  truncated: boolean;
  label?: string;
  searchQuery?: string;
  searchCase?: boolean;
  forceExpand?: boolean;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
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
      {long && <button type="button" className={styles.linkAction} aria-expanded={all} onClick={() => setAll((value) => !value)}>{all ? t('sessions.acpShowLess') : t('sessions.acpShowAll')}</button>}
      {truncated && <span className={styles.truncated}>{t('sessions.acpTruncated')}</span>}
    </div>}
  </div>;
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
  snapshot,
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
  snapshot: AcpSessionSnapshot;
  onKillTerminal: (terminalId: string) => Promise<void>;
  /** Stops an agent-owned terminal the agent published `cancel` for. */
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  /** Find or locate opened the call: long text and diffs open to the match too. */
  forceOpen?: boolean;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const [openError, setOpenError] = useState('');
  const [allLocations, setAllLocations] = useState(false);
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

  function contentView(content: AcpToolContent, index: number) {
    switch (content.type) {
      case 'text': {
        const split = splitImageSources(content.text);
        if (!split.sources.length) return <FoldedText key={index} text={content.text} truncated={content.truncated} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />;
        return <div key={index} className={styles.toolTextGroup}>
          {split.text && <FoldedText text={split.text} truncated={content.truncated} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />}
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
            path={content.path}
            oldText={content.oldText}
            newText={content.newText}
            truncated={content.truncated}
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
          shownCommand={call.title}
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
        return <div key={index} className={styles.contentNote} data-content="session"><Icon name="branch" size={12} />{t('sessions.acpSessionContent', { id: content.sessionId })}</div>;
      default:
        return null;
    }
  }

  const title = call.title || call.callId;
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
    {title.length > LONG_TITLE && (!titleShown || title.includes('\n')) && <div className={styles.toolText} data-acp-tool-title="">
      <span className={styles.fieldLabel}>{t('sessions.acpStepCommand')}</span>
      <div className={styles.commandLine}>
        <code className={styles.commandText}>{renderRuns(title, searchQuery, searchCase)}</code>
        <AcpCopyButton text={title} label={t('sessions.acpStepCommandCopy')} />
      </div>
    </div>}
    {call.content.map(contentView)}
    {locations.length > 0 && <ul className={styles.locations} aria-label={t('sessions.acpLocations')}>
      {shownLocations.map((location, index) => {
        const target = locationTarget(location.path, location.line);
        const inside = !!onOpenPath && insideDirectory(snapshot.directory, location.path);
        // The link reads relative to the session directory; its hover text and the
        // opener keep the whole path. While finding, the whole path shows every hit.
        const shown = searchQuery.trim() ? target : locationTarget(displayPath(snapshot.directory, location.path), location.line);
        return <li key={index}>
          {inside
            ? <button type="button" className={styles.locationLink} title={t('sessions.acpLocationOpen', { path: target })} onClick={() => {
              setOpenError('');
              void onOpenPath?.(target).catch((value) => setOpenError(String((value as { message?: string })?.message ?? value)));
            }}><Icon name="file" size={12} /><span className={styles.locationPath}>{renderRuns(shown, searchQuery, searchCase)}</span></button>
            : <span className={styles.locationText} title={t('sessions.acpLocationOutside')} data-outside="">{renderRuns(target, searchQuery, searchCase)}</span>}
        </li>;
      })}
      {hiddenLocations > 0 && <li>
        <button type="button" className={styles.linkAction} data-acp-locations-more="" onClick={() => setAllLocations(true)}>
          {t('sessions.acpLocationsMore', { count: hiddenLocations })}
        </button>
      </li>}
    </ul>}
    {call.rawInput && <RawInput text={call.rawInput} searchQuery={searchQuery} searchCase={searchCase} forceExpand={forceOpen} />}
    {openError && <p className={styles.error} role="alert">{openError}</p>}
  </div>;
}
