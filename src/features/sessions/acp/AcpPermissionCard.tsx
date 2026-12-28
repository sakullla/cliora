import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { buildNumberedDiffRows } from '../../../lib/textDiff';
import type { AcpPermissionRequest, AcpRuleCandidate, AcpToolContent, AcpToolKind, AcpToolLocation } from '../../../types/acp';
import type { WorkbenchMenuNode } from '../workbenchMenuModel';
import { ruleScopeText } from './AcpAutoApproval';
import { AcpMoreMenu } from './AcpMoreMenu';
import { askUserCopy } from './askUserCopy';
import { commandTitleWithoutVerb, displayPath, visibleControls } from './acpView';
import cardStyles from './acp.module.css';
import styles from './acpComposer.module.css';

const PREVIEW_TARGETS_MAX = 3;
const PREVIEW_PARAM_INLINE_MAX = 120;
const PREVIEW_DIFF_LINES_MAX = 8;
const PREVIEW_DIFF_LINE_CHARS = 120;

function clipPreview(text: string, max: number): string {
  const clean = visibleControls(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

type PermissionPreviewData = {
  targets: string[];
  paramInline: string;
  paramDetail: string;
  diffStats: { added: number; removed: number; isBinary: boolean; extraDiffs: number } | null;
  diffLines: Array<{ op: 'insert' | 'delete'; text: string }>;
  omittedDiffLines: number;
  firstDiff?: { path: string; partial: boolean; truncated: boolean };
};

/** A command prefix or a change of spacing inside quotes may mean a different action. */
function repeatsTitle(title: string, value: string): boolean {
  return value === title || value === commandTitleWithoutVerb(title);
}

export function buildPermissionPreview(options: {
  cleanTitle: string;
  /** What the card body already says (the request's subject): parameters that only
   *  repeat it, or the title, fold away (D6). */
  shownText?: string;
  toolKind?: AcpToolKind;
  locations?: AcpToolLocation[];
  rawInput?: string | null;
  content?: AcpToolContent[];
  directory?: string;
}): PermissionPreviewData | null {
  const { cleanTitle, shownText = '', toolKind, locations, rawInput, content, directory } = options;
  const alreadyShown = (value: string) => value === shownText.trim() || repeatsTitle(cleanTitle, value);
  // A location, a diff and the raw parameters can point at the same file. Prefer
  // its precise locations, in order, and keep distinct lines (including line 0).
  const targetLines = new Map<string, Set<number>>();
  const addTarget = (rawPath: string, line?: number | null) => {
    const path = displayPath(directory, rawPath);
    if (!path) return;
    let lines = targetLines.get(path);
    if (!lines) {
      lines = new Set<number>();
      targetLines.set(path, lines);
    }
    if (line != null) lines.add(line);
  };
  for (const loc of locations ?? []) addTarget(loc.path, loc.line);
  const diffs = (content ?? []).filter((entry): entry is Extract<AcpToolContent, { type: 'diff' }> => entry.type === 'diff');
  for (const diff of diffs) addTarget(diff.path, null);

  let paramInline = '';
  let paramDetail = '';
  let parsedRecord: Record<string, unknown> | null = null;
  const trimmedInput = rawInput?.trim() ?? '';
  if (trimmedInput && trimmedInput !== cleanTitle) {
    try {
      const parsed = JSON.parse(trimmedInput) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        parsedRecord = record;
        const pathKey = ['file_path', 'filePath', 'path', 'target_file', 'filename']
          .find((key) => typeof record[key] === 'string' && (record[key] as string).trim());
        if (pathKey) addTarget((record[pathKey] as string).trim());
        const parts: string[] = [];
        for (const [key, value] of Object.entries(record)) {
          if (value == null || value === '' || key === pathKey || (parts.length >= 4 && key !== 'command')) continue;
          const valStr = typeof value === 'string' ? value : JSON.stringify(value);
          // Only the named command repeats the title. A different parameter can
          // have the same value and still change what the user would approve.
          if (!valStr || (key === 'command' && alreadyShown(valStr))) continue;
          if (key === 'command') parts.unshift(`${key}=${valStr}`);
          else parts.push(`${key}=${valStr.replace(/\s+/g, ' ')}`);
        }
        if (parts.length > 0) {
          paramInline = clipPreview(parts.slice(0, 4).join(' · '), PREVIEW_PARAM_INLINE_MAX);
          // rawInput is already bounded by the protocol. Let the reader check the
          // last argument as well, even when it does not fit in the inline summary.
          paramDetail = visibleControls(JSON.stringify(parsed, null, 2));
        }
      }
    } catch {
      // Plain commands and truncated JSON still have an inspectable text form.
      parsedRecord = null;
    }
    if (!parsedRecord && !alreadyShown(trimmedInput)) {
      paramInline = clipPreview(trimmedInput.replace(/[\r\n]+/g, ' '), PREVIEW_PARAM_INLINE_MAX);
      if (trimmedInput.length > PREVIEW_PARAM_INLINE_MAX || trimmedInput.includes('\n')) paramDetail = visibleControls(trimmedInput);
    }
  }

  let diffStats: PermissionPreviewData['diffStats'] = null;
  const diffLines: Array<{ op: 'insert' | 'delete'; text: string }> = [];
  let omittedDiffLines = 0;
  const populateDiffFromTexts = (oldStr: string | null, newStr: string, extraDiffs = 0) => {
    const computed = buildNumberedDiffRows(oldStr, newStr, { context: 0, lineLimit: 800 });
    diffStats = {
      added: computed.added,
      removed: computed.removed,
      isBinary: false,
      extraDiffs,
    };
    let totalChanged = 0;
    for (const row of computed.rows) {
      if (row.kind !== 'insert' && row.kind !== 'delete') continue;
      totalChanged += 1;
      if (diffLines.length < PREVIEW_DIFF_LINES_MAX) {
        diffLines.push({ op: row.kind, text: clipPreview(row.text, PREVIEW_DIFF_LINE_CHARS) });
      }
    }
    omittedDiffLines = Math.max(0, Math.max(totalChanged, computed.added + computed.removed) - diffLines.length);
  };
  if (diffs.length > 0) {
    const first = diffs[0];
    if (first.isBinary) {
      diffStats = { added: 0, removed: 0, isBinary: true, extraDiffs: Math.max(0, diffs.length - 1) };
    } else {
      populateDiffFromTexts(first.oldText, first.newText, Math.max(0, diffs.length - 1));
    }
  } else if (parsedRecord) {
    const oldVal = parsedRecord.old_string ?? parsedRecord.oldString ?? parsedRecord.old_text ?? parsedRecord.oldText ?? parsedRecord.old_str;
    const newVal = parsedRecord.new_string ?? parsedRecord.newString ?? parsedRecord.new_text ?? parsedRecord.newText ?? parsedRecord.new_str;
    const patchVal = parsedRecord.patch ?? parsedRecord.diff;
    const contentVal = parsedRecord.content ?? parsedRecord.file_text ?? parsedRecord.text;
    const hasPathTarget = targetLines.size > 0;
    if (typeof oldVal === 'string' || typeof newVal === 'string') {
      populateDiffFromTexts(typeof oldVal === 'string' ? oldVal : null, typeof newVal === 'string' ? newVal : '');
    } else if (typeof patchVal === 'string' && patchVal.trim()) {
      let added = 0;
      let removed = 0;
      let totalChanged = 0;
      for (const rawLine of patchVal.split(/\r?\n/)) {
        if (rawLine.startsWith('+++') || rawLine.startsWith('---')) continue;
        if (rawLine.startsWith('+')) {
          added += 1;
          totalChanged += 1;
          if (diffLines.length < PREVIEW_DIFF_LINES_MAX) {
            diffLines.push({ op: 'insert', text: clipPreview(rawLine.slice(1), PREVIEW_DIFF_LINE_CHARS) });
          }
        } else if (rawLine.startsWith('-')) {
          removed += 1;
          totalChanged += 1;
          if (diffLines.length < PREVIEW_DIFF_LINES_MAX) {
            diffLines.push({ op: 'delete', text: clipPreview(rawLine.slice(1), PREVIEW_DIFF_LINE_CHARS) });
          }
        }
      }
      if (added > 0 || removed > 0) {
        diffStats = { added, removed, isBinary: false, extraDiffs: 0 };
        omittedDiffLines = Math.max(0, totalChanged - diffLines.length);
      }
    } else if (typeof contentVal === 'string' && contentVal.length > 0 && (toolKind === 'edit' || hasPathTarget)) {
      populateDiffFromTexts(null, contentVal);
    }
  }

  if (!targetLines.size && !paramInline && !diffStats) return null;
  const targets: string[] = [];
  for (const [path, lines] of targetLines) {
    if (lines.size === 0) targets.push(path);
    for (const line of lines) targets.push(`${path}:${line}`);
  }
  const first = diffs[0];
  const firstDiff = first && {
    path: displayPath(directory, first.path),
    partial: first.partial,
    truncated: first.truncated,
  };
  return { targets, paramInline, paramDetail, diffStats, diffLines, omittedDiffLines, firstDiff };
}

function PermissionPreview({ preview }: { preview: PermissionPreviewData }) {
  const { t } = useTranslation();
  const [targetsOpen, setTargetsOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(true);
  const { targets, diffLines, diffStats, firstDiff, omittedDiffLines, paramInline, paramDetail } = preview;
  const visibleTargets = targetsOpen ? targets : targets.slice(0, PREVIEW_TARGETS_MAX);

  return <div className={cardStyles.permPreview} data-permission-preview="">
    {(targets.length > 0 || diffStats) && <div className={cardStyles.permPreviewRow}>
      {targets.length > 0 && <>
        <span className={cardStyles.permPreviewLabel}>{t('sessions.acpPermissionTarget')}</span>
        <div className={cardStyles.permPreviewTargets}>
          {visibleTargets.map((target, index) => <span key={index} data-permission-target="" dir="ltr">{visibleControls(target)}</span>)}
          {targets.length > PREVIEW_TARGETS_MAX && <button
            type="button"
            className={cardStyles.permPreviewToggle}
            data-permission-targets-toggle=""
            aria-expanded={targetsOpen}
            onClick={() => setTargetsOpen(!targetsOpen)}
          >
            <Icon name={targetsOpen ? 'chevronDown' : 'chevronRight'} size={12} />
            {targetsOpen ? t('sessions.acpPermissionHideTargets') : t('sessions.acpPermissionMoreTargets', { count: targets.length - PREVIEW_TARGETS_MAX })}
          </button>}
        </div>
      </>}
      {diffStats && <div className={cardStyles.permPreviewSummary}>
        {diffStats.isBinary
          ? <span>{t('sessions.acpDiffChangeBinary')}</span>
          : <span className={cardStyles.diffStats} data-permission-diff-stats="">
            {diffStats.added > 0 && <span className={cardStyles.diffAdded}>{t('sessions.acpDiffAdded', { count: diffStats.added })}</span>}
            {diffStats.removed > 0 && <span className={cardStyles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: diffStats.removed })}</span>}
          </span>}
        {diffLines.length > 0 && <button
          type="button"
          className={cardStyles.permPreviewToggle}
          data-permission-diff-toggle=""
          aria-expanded={diffOpen}
          onClick={() => setDiffOpen(!diffOpen)}
        >
          <Icon name={diffOpen ? 'chevronDown' : 'chevronRight'} size={12} />
          {t(diffOpen ? 'sessions.acpPermissionHideDiff' : 'sessions.acpPermissionShowDiff')}
        </button>}
      </div>}
    </div>}
    {firstDiff && diffStats && diffStats.extraDiffs > 0 && <span data-permission-extra-diffs="">
      {t('sessions.acpPermissionFirstDiff', { path: visibleControls(firstDiff.path), count: diffStats.extraDiffs })}
    </span>}
    {firstDiff?.partial && <span>{t('sessions.acpDiffPartial', { path: visibleControls(firstDiff.path) })}</span>}
    {firstDiff?.truncated && <span>{t('sessions.acpDiffTruncated')}</span>}
    {diffOpen && diffLines.length > 0 && <div className={cardStyles.permPreviewDiff} data-permission-inline-diff="" aria-label={t('sessions.acpPermissionDiffPreview')}>
      {diffLines.map((line, idx) => <div key={idx} className={cardStyles.permPreviewDiffLine} data-op={line.op}>
        {line.op === 'insert' ? '+' : '−'} {line.text}
      </div>)}
      {omittedDiffLines > 0 && <div className={cardStyles.permPreviewDiffMore} data-permission-diff-omitted={omittedDiffLines}>
        {t('sessions.acpPermissionDiffOmitted', { count: omittedDiffLines })}
      </div>}
    </div>}
    {paramInline && <div className={cardStyles.permPreviewRow}>
      <span className={cardStyles.permPreviewLabel}>{t('sessions.acpPermissionParams')}</span>
      {!detailsOpen && <code className={cardStyles.permPreviewInline} data-permission-params="">{paramInline}</code>}
      {paramDetail && <button
        type="button"
        className={cardStyles.permPreviewToggle}
        data-permission-preview-toggle=""
        aria-expanded={detailsOpen}
        onClick={() => setDetailsOpen(!detailsOpen)}
      >
        <Icon name={detailsOpen ? 'chevronDown' : 'chevronRight'} size={12} />
        {t(detailsOpen ? 'sessions.acpPermissionHideDetails' : 'sessions.acpPermissionShowDetails')}
      </button>}
    </div>}
    {detailsOpen && paramDetail && <pre className={cardStyles.permPreviewPre} data-permission-preview-details="">{paramDetail}</pre>}
  </div>;
}

/** A lasting choice never gets a single key: it must be a deliberate click or Enter. */
export function lastingOption(kind: string): boolean {
  return kind.startsWith('allow_always')
    || kind.includes('always')
    || kind.startsWith('allow_session')
    || kind.includes('session');
}

/** Only a single, unambiguous one-time choice gets primary weight. */
function optionVariant(kind: string, singleAllow: boolean): 'primary' | 'secondary' | 'quiet' {
  if (lastingOption(kind)) return 'secondary';
  if (!kind.startsWith('allow')) return 'quiet';
  return singleAllow ? 'primary' : 'secondary';
}

/** Digits 1..9 for every option in its order, so each badge names the key that reaches
 *  it (D6). A one-off option's digit answers; a lasting option's digit only moves the
 *  focus to it (see `digitAnswers`), so "always" still takes a deliberate Enter. */
export function digitShortcuts(options: AcpPermissionRequest['options']): Array<number | null> {
  return options.map((_, index) => (index < 9 ? index + 1 : null));
}

/** Whether pressing an option's digit answers with it, or only focuses it. */
export function digitAnswers(option: Pick<AcpPermissionRequest['options'][number], 'kind'>): boolean {
  return !lastingOption(option.kind);
}

/**
 * What the "⋯" of an approval holds: finding the step that asks, leaving the request
 * without an answer, and saving an "always allow" rule for this project and agent when the
 * host offered one (ADR-9). The rule comes last and alone, so opening the menu and pressing
 * Enter never saves it. No entry answers to a single key.
 */
function permissionMenuNodes(t: TFunction, { candidate, inline, onViewContext, onDismiss, onAllowAlways }: {
  candidate: AcpRuleCandidate | null;
  inline: boolean;
  onViewContext?: () => void;
  onDismiss: () => void;
  onAllowAlways: () => void;
}): WorkbenchMenuNode[] {
  const nodes: WorkbenchMenuNode[] = [];
  if (onViewContext) nodes.push(viewContextNode(t, onViewContext));
  nodes.push({
    kind: 'action',
    id: 'permission-dismiss',
    label: t('sessions.acpPermissionDismiss'),
    icon: 'clock',
    // The inline card leaves on Esc; the docked one only folds away.
    shortcut: inline ? 'Esc' : undefined,
    dataAttrs: { 'data-permission-dismiss': '' },
    onSelect: onDismiss,
  });
  if (candidate) {
    nodes.push({ kind: 'divider', id: 'permission-rule-divider' }, {
      kind: 'action',
      id: 'permission-always-rule',
      label: t('sessions.acpPermissionAlwaysRule', { scope: ruleScopeText(t, candidate) }),
      detail: t('sessions.acpPermissionAlwaysRuleHint'),
      icon: 'shield',
      dataAttrs: { 'data-permission-always-rule': '', 'data-rule-kind': candidate.toolKind },
      onSelect: onAllowAlways,
    });
  }
  return nodes;
}

/** Shows the step that asks, in the conversation behind the card. */
export function viewContextNode(t: TFunction, onSelect: () => void): WorkbenchMenuNode {
  return {
    kind: 'action',
    id: 'approval-context',
    label: t('sessions.acpAskDockViewContext'),
    icon: 'arrowUpRight',
    dataAttrs: { 'data-acp-ask-context': '' },
    onSelect,
  };
}

/**
 * An open authorization request (on the tool call that asked) or a userQuestion
 * prompt (docked in AcpAskUserDock or rendered inline). It answers exactly its own
 * request id; every option is disabled while an answer is in flight, so a double
 * click never answers twice.
 */
export function AcpPermissionCard({
  title,
  request,
  busy,
  docked = false,
  itemId,
  toolKind,
  locations,
  rawInput,
  content,
  directory,
  onAnswer,
  onAllowAlways,
  onViewContext,
  selectedOptionId,
  onSelectOption,
  onSubmitSelected,
  isLastStep = true,
  hideFooter = false,
  validationError = null,
}: {
  title: string;
  request: AcpPermissionRequest;
  busy: boolean;
  /** Compact docked layout inside AcpAskUserDock (omits redundant outer header). */
  docked?: boolean;
  itemId?: string;
  toolKind?: AcpToolKind;
  locations?: AcpToolLocation[];
  rawInput?: string | null;
  content?: AcpToolContent[];
  directory?: string;
  onAnswer: (requestId: string, optionId: string | null) => void | Promise<void>;
  /** Saves the request's "always allow" rule and allows it once (ADR-9). */
  onAllowAlways?: (requestId: string) => void | Promise<void>;
  /** Shows the step that asks (a docked request stands away from it). */
  onViewContext?: () => void;
  /** Controlled draft optionId when a userQuestion participates in batch Q&A (R9). */
  selectedOptionId?: string | null;
  onSelectOption?: (optionId: string) => void;
  onSubmitSelected?: () => void;
  isLastStep?: boolean;
  hideFooter?: boolean;
  validationError?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const uiCopy = askUserCopy(i18n.resolvedLanguage ?? i18n.language);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const permActionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  useEffect(() => {
    setSelectedIndex(null);
  }, [request.requestId]);

  const permissionPreview = useMemo(
    () => (!request.userQuestion
      ? buildPermissionPreview({ cleanTitle: title.trim(), shownText: request.subject ?? '', toolKind, locations, rawInput, content, directory })
      : null),
    [request.userQuestion, request.subject, title, toolKind, locations, rawInput, content, directory],
  );

  function handlePermActionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number, total: number) {
    if (busy || total < 2 || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      permActionRefs.current[(index + 1) % total]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      permActionRefs.current[(index - 1 + total) % total]?.focus();
    }
  }

  function handleQuestionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (busy || !request.options.length || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      const next = (index + 1) % request.options.length;
      setSelectedIndex(next);
      optionRefs.current[next]?.focus();
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = (index - 1 + request.options.length) % request.options.length;
      setSelectedIndex(next);
      optionRefs.current[next]?.focus();
      return;
    }
    if (
      event.key === 'Enter'
      && onSelectOption
      && isLastStep
      && selectedOptionId === request.options[index]?.optionId
      && onSubmitSelected
    ) {
      event.preventDefault();
      onSubmitSelected();
    }
  }

  function handleQuestionSectionKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (busy || !request.options.length || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    if (/^[1-9]$/.test(event.key)) {
      const idx = Number(event.key) - 1;
      if (idx >= 0 && idx < request.options.length) {
        event.preventDefault();
        setSelectedIndex(idx);
        optionRefs.current[idx]?.focus();
        if (onSelectOption) {
          onSelectOption(request.options[idx].optionId);
        }
      }
    }
  }

  if (request.userQuestion) {
    const cleanTitle = title.trim();
    const cleanSubject = request.subject?.trim() ?? '';
    const hasDistinctSubject = Boolean(cleanTitle && cleanSubject && cleanTitle.toLowerCase() !== cleanSubject.toLowerCase());
    const headingText = cleanTitle || cleanSubject;
    const leadText = hasDistinctSubject ? cleanSubject : '';
    const controlled = Boolean(onSelectOption);
    return <section
      className={docked ? styles.askDockedForm : cardStyles.card}
      role="group"
      aria-label={headingText || title}
      data-item-id={itemId}
      data-request-id={request.requestId}
      data-card="question"
      aria-busy={busy || undefined}
      onKeyDown={handleQuestionSectionKeyDown}
    >
      {!docked && <div className={cardStyles.cardHead}>
        <strong className={cardStyles.cardTitle}><Icon name="user" size={13} />{t('sessions.taskNeedsAnswer')}</strong>
      </div>}
      <div className={styles.askFieldHeader}>
        {headingText && <p className={styles.askStepTitle} data-ask-step-title="" data-permission-title="">{visibleControls(headingText)}</p>}
        {leadText && <p className={styles.askStepLead} data-ask-step-context="" data-permission-subject="">{visibleControls(leadText)}</p>}
        {request.description && <p className={styles.askStepDescription} data-ask-step-description="" data-permission-description="">{visibleControls(request.description)}</p>}
      </div>
      <div className={styles.choiceList} data-choice-mode="question">
        {request.options.map((option, index) => {
          const isSelected = controlled ? selectedOptionId === option.optionId : selectedIndex === index;
          return <button
            key={option.optionId}
            ref={(node) => { optionRefs.current[index] = node; }}
            type="button"
            className={styles.choiceCard}
            data-variant="secondary"
            data-option-kind={option.kind}
            data-choice-value={option.optionId}
            data-selected={isSelected || undefined}
            aria-pressed={controlled ? isSelected : undefined}
            aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
            disabled={busy}
            onFocus={() => setSelectedIndex(index)}
            onClick={() => {
              if (onSelectOption) onSelectOption(option.optionId);
              else void onAnswer(request.requestId, option.optionId);
            }}
            onKeyDown={(event) => handleQuestionKeyDown(event, index)}
          >
            {index < 9 && <span className={styles.choiceIndex} aria-hidden="true">{index + 1}</span>}
            {controlled && <span className={styles.choiceRadioMark} aria-hidden="true">{isSelected && <Icon name="check" size={10} />}</span>}
            <span className={styles.choiceCopy}>
              <span className={styles.choiceTitle}>{visibleControls(option.name)}</span>
            </span>
          </button>;
        })}
      </div>
      {validationError && <p className={styles.fieldError} role="alert">{validationError}</p>}
      {!hideFooter && <div className={styles.askFooter}>
        <div className={styles.askActions}>
          <button
            type="button"
            className={styles.button}
            data-variant="quiet"
            data-acp-ask-skip=""
            disabled={busy}
            onClick={() => onAnswer(request.requestId, null)}
          >
            {uiCopy.skipCancel}
          </button>
        </div>
        {request.options.length > 0 && <span className={styles.askShortcutHint}>{uiCopy.shortcutQuestionSingle}</span>}
      </div>}
    </section>;
  }

  const digits = digitShortcuts(request.options);
  const singleAllow = request.options.filter(({ kind }) => kind.startsWith('allow') && !lastingOption(kind)).length === 1;
  const moreMenu = <AcpMoreMenu
    label={t('sessions.acpPermissionMore')}
    disabled={busy}
    triggerAttrs={{ 'data-permission-more': '' }}
    buttonRef={(node) => { permActionRefs.current[request.options.length] = node; }}
    onTriggerKeyDown={(event) => handlePermActionKeyDown(event, request.options.length, request.options.length + 1)}
    nodes={() => permissionMenuNodes(t, {
      candidate: onAllowAlways ? request.ruleCandidate ?? null : null,
      inline: !docked,
      onViewContext,
      onDismiss: () => { void onAnswer(request.requestId, null); },
      onAllowAlways: () => { void Promise.resolve(onAllowAlways?.(request.requestId)).catch(() => {}); },
    })}
  />;

  // Keys act only while focus is inside this card: no global listener, so typing a
  // digit in the input never answers an approval. When docked inside AcpActionDock,
  // Esc bubbles up to minimize the dock and never denies/dismisses the request.
  function handleCardKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (busy || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    if (event.key === 'Escape') {
      if (docked) return;
      event.preventDefault();
      event.stopPropagation();
      void onAnswer(request.requestId, null);
      return;
    }
    if (!/^[1-9]$/.test(event.key)) return;
    const index = digits.indexOf(Number(event.key));
    if (index < 0) return;
    event.preventDefault();
    permActionRefs.current[index]?.focus();
    if (!digitAnswers(request.options[index])) return;
    void onAnswer(request.requestId, request.options[index].optionId);
  }

  if (docked) {
    const cleanTitle = title.trim();
    const cleanSubject = request.subject?.trim() ?? '';
    const showDistinctSubject = !!cleanSubject && !repeatsTitle(cleanTitle, cleanSubject);
    return <section
      className={styles.askDockedForm}
      role="group"
      aria-label={title}
      data-item-id={itemId}
      data-request-id={request.requestId}
      data-card="permission"
      data-docked="true"
      aria-busy={busy || undefined}
      onKeyDown={handleCardKeyDown}
    >
      {cleanTitle && <code className={styles.actionDockCommand} data-permission-title="">{visibleControls(cleanTitle)}</code>}
      {showDistinctSubject && <p className={styles.askPromptMessage} data-permission-subject="">{visibleControls(cleanSubject)}</p>}
      {request.description && <p className={styles.fieldHint} data-permission-description="">{visibleControls(request.description)}</p>}
      {permissionPreview && <PermissionPreview key={request.requestId} preview={permissionPreview} />}
      <div className={styles.askFooter}>
        <div className={styles.askActions}>
          {request.options.map((option, index) => <button
            key={option.optionId}
            ref={(node) => { permActionRefs.current[index] = node; }}
            type="button"
            className={cardStyles.action}
            data-variant={optionVariant(option.kind, singleAllow)}
            data-option-kind={option.kind}
            disabled={busy}
            onClick={() => onAnswer(request.requestId, option.optionId)}
            data-shortcut={digits[index] ?? undefined}
            aria-keyshortcuts={digits[index] != null ? String(digits[index]) : undefined}
            onKeyDown={(event) => handlePermActionKeyDown(event, index, request.options.length + 1)}
          >{option.name}{digits[index] != null && <kbd className={cardStyles.actionKbd} aria-hidden="true">{digits[index]}</kbd>}</button>)}
          {moreMenu}
        </div>
      </div>
    </section>;
  }

  return <section className={cardStyles.card} role="group" aria-label={title} data-request-id={request.requestId} data-card="permission" onKeyDown={handleCardKeyDown}>
    <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="shield" size={13} />{t('sessions.acpPermissionTitle')}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardPermission')}</span>
    </div>
    {/* v2 names what the request is about beside the tool title it was applied to. */}
    {request.subject && <p className={cardStyles.plainText} data-permission-subject="">{visibleControls(request.subject)}</p>}
    {request.description && <p className={cardStyles.plainText} data-permission-description="">{visibleControls(request.description)}</p>}
    {permissionPreview?.diffStats && <PermissionPreview key={request.requestId} preview={permissionPreview} />}
    <div className={cardStyles.cardActions}>
      {request.options.map((option, index) => <button
        key={option.optionId}
        ref={(node) => { permActionRefs.current[index] = node; }}
        type="button"
        className={cardStyles.action}
        data-variant={optionVariant(option.kind, singleAllow)}
        data-option-kind={option.kind}
        disabled={busy}
        onClick={() => onAnswer(request.requestId, option.optionId)}
        data-shortcut={digits[index] ?? undefined}
        aria-keyshortcuts={digits[index] != null ? String(digits[index]) : undefined}
        onKeyDown={(event) => handlePermActionKeyDown(event, index, request.options.length + 1)}
      >{option.name}{digits[index] != null && <kbd className={cardStyles.actionKbd} aria-hidden="true">{digits[index]}</kbd>}</button>)}
      {moreMenu}
    </div>
  </section>;
}
