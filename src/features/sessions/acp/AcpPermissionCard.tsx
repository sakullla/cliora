import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { buildNumberedDiffRows } from '../../../lib/textDiff';
import type { AcpPermissionRequest, AcpRuleCandidate, AcpToolContent, AcpToolKind, AcpToolLocation } from '../../../types/acp';
import { ruleScopeText } from './AcpAutoApproval';
import { askUserCopy } from './askUserCopy';
import { displayPath, visibleControls } from './acpView';
import cardStyles from './acp.module.css';
import styles from './acpComposer.module.css';

const PREVIEW_PARAM_INLINE_MAX = 120;
const PREVIEW_PARAM_DETAIL_MAX = 1200;
const PREVIEW_DIFF_LINES_MAX = 8;
const PREVIEW_DIFF_LINE_CHARS = 120;

function clipPreview(text: string, max: number): string {
  const clean = visibleControls(text).trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

type PermissionPreviewData = {
  targets: string[];
  moreTargets: number;
  paramInline: string;
  paramDetail: string;
  diffStats: { added: number; removed: number; isBinary: boolean; extraDiffs: number } | null;
  diffLines: Array<{ op: 'insert' | 'delete'; text: string }>;
  omittedDiffLines: number;
  hasExpandableDetails: boolean;
};

/** Whitespace-insensitive text for comparing a parameter with what the card already shows. */
function squash(text: string): string {
  return visibleControls(text).replace(/\s+/g, ' ').trim().toLowerCase();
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
  const shownHaystack = squash(`${cleanTitle}\n${shownText}`);
  const alreadyShown = (value: string) => {
    const text = squash(value);
    return !!text && shownHaystack.includes(text);
  };
  const targetList: string[] = [];
  const seenTargets = new Set<string>();
  const addTarget = (rawPath: string, line?: number | null) => {
    const shown = displayPath(directory, rawPath);
    if (!shown) return;
    const label = line != null ? `${shown}:${line}` : shown;
    if (seenTargets.has(label)) return;
    seenTargets.add(label);
    targetList.push(label);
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
        const inputPath = record.file_path ?? record.filePath ?? record.path ?? record.target_file ?? record.filename;
        if (typeof inputPath === 'string' && inputPath.trim()) {
          addTarget(inputPath.trim(), null);
        }
        const values = Object.values(record)
          .filter((value) => value != null && value !== '')
          .map((value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? ''));
        // Every parameter is already the command or subject the card shows: say it once.
        const redundant = values.length > 0 && values.every(alreadyShown);
        const parts: string[] = [];
        for (const [key, value] of Object.entries(record)) {
          if (value == null || value === '') continue;
          const valStr = typeof value === 'string' ? value : JSON.stringify(value);
          if (!valStr) continue;
          parts.push(`${key}=${valStr.replace(/\s+/g, ' ')}`);
          if (parts.length >= 4) break;
        }
        const summary = parts.join(' · ');
        const pretty = JSON.stringify(parsed, null, 2);
        if (summary && summary !== cleanTitle && !redundant) {
          paramInline = clipPreview(summary, PREVIEW_PARAM_INLINE_MAX);
          if (pretty.length > PREVIEW_PARAM_INLINE_MAX || pretty.includes('\n')) {
            paramDetail = clipPreview(pretty, PREVIEW_PARAM_DETAIL_MAX);
          }
        }
      } else if (!alreadyShown(trimmedInput)) {
        paramInline = clipPreview(trimmedInput.replace(/\s+/g, ' '), PREVIEW_PARAM_INLINE_MAX);
        if (trimmedInput.length > PREVIEW_PARAM_INLINE_MAX || trimmedInput.includes('\n')) {
          paramDetail = clipPreview(trimmedInput, PREVIEW_PARAM_DETAIL_MAX);
        }
      }
    } catch {
      if (!alreadyShown(trimmedInput)) {
        paramInline = clipPreview(trimmedInput.replace(/\s+/g, ' '), PREVIEW_PARAM_INLINE_MAX);
        if (trimmedInput.length > PREVIEW_PARAM_INLINE_MAX || trimmedInput.includes('\n')) {
          paramDetail = clipPreview(trimmedInput, PREVIEW_PARAM_DETAIL_MAX);
        }
      }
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
    const hasPathTarget = targetList.length > 0;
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

  if (!targetList.length && !paramInline && !diffStats) return null;
  const targets = targetList.slice(0, 3);
  const moreTargets = Math.max(0, targetList.length - targets.length);
  const hasExpandableDetails = Boolean(paramDetail || diffLines.length > 0);
  return { targets, moreTargets, paramInline, paramDetail, diffStats, diffLines, omittedDiffLines, hasExpandableDetails };
}

/** A lasting choice never gets a single key: it must be a deliberate click or Enter. */
export function lastingOption(kind: string): boolean {
  return kind.startsWith('allow_always')
    || kind.includes('always')
    || kind.startsWith('allow_session')
    || kind.includes('session');
}

/** The agent's own options decide the button weight: allowing this once is the
 *  primary choice; allowing always / for the session is a lasting decision, so it
 *  stays secondary and is never the easiest button to hit; a reject option stays quiet. */
function optionVariant(kind: string): 'primary' | 'secondary' | 'quiet' {
  if (lastingOption(kind)) return 'secondary';
  return kind.startsWith('allow') ? 'primary' : 'quiet';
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
 * The card's secondary "⋯" menu (ADR-9): "always allow this kind of action" saves a rule
 * for this project and agent and allows the request once. It exists only when the host
 * offered a rule for this request, binds no single key, and keeps Esc to itself.
 */
function PermissionRuleMenu({ candidate, busy, onSelect }: {
  candidate: AcpRuleCandidate;
  busy: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRef = useRef<HTMLButtonElement | null>(null);
  const scope = ruleScopeText(t, candidate);
  useEffect(() => {
    if (!open) return undefined;
    itemRef.current?.focus({ preventScroll: true });
    const close = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [open]);
  useEffect(() => { if (busy) setOpen(false); }, [busy]);
  // Anchor in viewport coordinates so .askDock's overflow:hidden never clips the menu
  // and narrow viewports (e.g. 720px) keep the full label inside the screen.
  useLayoutEffect(() => {
    if (!open) {
      setMenuStyle(null);
      return undefined;
    }
    const place = () => {
      const button = buttonRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const menu = menuRef.current;
      const margin = 12;
      const gap = 6;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const maxWidth = Math.max(120, Math.min(360, vw - margin * 2));
      const measuredWidth = menu ? menu.getBoundingClientRect().width : 0;
      const width = measuredWidth > 0 ? Math.min(maxWidth, measuredWidth) : maxWidth;
      const left = Math.min(Math.max(margin, rect.left), Math.max(margin, vw - width - margin));
      const aboveRoom = rect.top - margin - gap;
      const belowRoom = vh - rect.bottom - margin - gap;
      const menuHeight = menu ? menu.getBoundingClientRect().height : 48;
      const placeAbove = aboveRoom >= menuHeight || aboveRoom >= belowRoom;
      const next: CSSProperties = placeAbove
        ? {
          position: 'fixed',
          left,
          bottom: Math.max(margin, vh - rect.top + gap),
          top: 'auto',
          maxHeight: Math.max(64, aboveRoom),
        }
        : {
          position: 'fixed',
          left,
          top: Math.max(margin, rect.bottom + gap),
          bottom: 'auto',
          maxHeight: Math.max(64, belowRoom),
        };
      setMenuStyle((current) => (
        current
        && current.left === next.left
        && current.top === next.top
        && current.bottom === next.bottom
        && current.maxHeight === next.maxHeight
      ) ? current : next);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      place();
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, scope]);
  return <span ref={rootRef} className={cardStyles.permRuleMenuWrap}>
    <button
      ref={buttonRef}
      type="button"
      className={cardStyles.action}
      data-variant="quiet"
      data-permission-more=""
      aria-label={t('sessions.acpPermissionMore')}
      title={t('sessions.acpPermissionMore')}
      aria-haspopup="menu"
      aria-expanded={open}
      disabled={busy}
      onClick={() => setOpen((value) => !value)}
    ><Icon name="more" size={14} /></button>
    {open && <div
      ref={menuRef}
      role="menu"
      className={cardStyles.permRuleMenu}
      style={menuStyle ?? undefined}
      aria-label={t('sessions.acpPermissionMore')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          buttonRef.current?.focus();
        }
      }}
    >
      <button
        ref={itemRef}
        type="button"
        role="menuitem"
        className={cardStyles.permRuleMenuItem}
        data-permission-always-rule=""
        data-rule-kind={candidate.toolKind}
        disabled={busy}
        title={t('sessions.acpPermissionAlwaysRuleHint')}
        onKeyDown={(event) => { if (/^[1-9]$/.test(event.key)) event.stopPropagation(); }}
        onClick={() => {
          setOpen(false);
          onSelect();
        }}
      >
        <Icon name="shield" size={12} />
        <span>{t('sessions.acpPermissionAlwaysRule', { scope })}</span>
      </button>
    </div>}
  </span>;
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
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [inlineDiffOpen, setInlineDiffOpen] = useState(true);

  useEffect(() => {
    setSelectedIndex(null);
    setDetailsOpen(false);
    setInlineDiffOpen(true);
  }, [request.requestId]);

  const permissionPreview = useMemo(
    () => (!request.userQuestion
      ? buildPermissionPreview({ cleanTitle: title.trim(), shownText: request.subject ?? '', toolKind, locations, rawInput, content, directory })
      : null),
    [request.userQuestion, request.subject, title, toolKind, locations, rawInput, content, directory],
  );
  const dockedPreview = docked ? permissionPreview : null;
  const inlineCardDiffPreview = !docked && permissionPreview && permissionPreview.diffLines.length > 0 ? permissionPreview : null;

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
  const ruleMenu = request.ruleCandidate && onAllowAlways
    ? <PermissionRuleMenu
      candidate={request.ruleCandidate}
      busy={busy}
      onSelect={() => { void Promise.resolve(onAllowAlways(request.requestId)).catch(() => {}); }}
    />
    : null;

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
    // The command reads once (D6): a subject the title already contains is not repeated.
    const showDistinctSubject = !!cleanSubject && !squash(cleanTitle).includes(squash(cleanSubject));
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
      {cleanTitle && <div className={styles.actionDockSubject}>
        <code className={styles.actionDockCommand} data-permission-title="">{visibleControls(cleanTitle)}</code>
      </div>}
      {showDistinctSubject && <p className={styles.askPromptMessage} data-permission-subject="">{visibleControls(cleanSubject)}</p>}
      {request.description && <p className={styles.fieldHint} data-permission-description="">{visibleControls(request.description)}</p>}
      {dockedPreview && <div className={cardStyles.permPreview} data-permission-preview="">
        {dockedPreview.targets.length > 0 && <div className={cardStyles.permPreviewRow}>
          <span className={cardStyles.permPreviewLabel}>{t('sessions.acpPermissionTarget')}</span>
          <span className={cardStyles.permPreviewTargets}>
            {dockedPreview.targets.map((target) => <code key={target} className={cardStyles.permPreviewChip} title={target}>{target}</code>)}
            {dockedPreview.moreTargets > 0 && <span className={cardStyles.permPreviewChip}>+{dockedPreview.moreTargets}</span>}
          </span>
          {dockedPreview.diffStats && !dockedPreview.diffStats.isBinary && (dockedPreview.diffStats.added > 0 || dockedPreview.diffStats.removed > 0) && <span className={cardStyles.diffStats} data-permission-diff-stats="">
            {dockedPreview.diffStats.added > 0 && <span className={cardStyles.diffAdded}>{t('sessions.acpDiffAdded', { count: dockedPreview.diffStats.added })}</span>}
            {dockedPreview.diffStats.removed > 0 && <span className={cardStyles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: dockedPreview.diffStats.removed })}</span>}
          </span>}
          {dockedPreview.diffLines.length > 0 && <button
            type="button"
            className={cardStyles.permPreviewToggle}
            data-permission-diff-toggle=""
            aria-expanded={inlineDiffOpen}
            onClick={() => setInlineDiffOpen((current) => !current)}
          >
            <Icon name={inlineDiffOpen ? 'chevronDown' : 'chevronRight'} size={11} />
            <span>{t(inlineDiffOpen ? 'sessions.acpPermissionHideDiff' : 'sessions.acpPermissionShowDiff')}</span>
          </button>}
          {dockedPreview.paramDetail && <button
            type="button"
            className={cardStyles.permPreviewToggle}
            data-permission-preview-toggle=""
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((current) => !current)}
          >
            <Icon name={detailsOpen ? 'chevronDown' : 'chevronRight'} size={11} />
            <span>{t(detailsOpen ? 'sessions.acpPermissionHideDetails' : 'sessions.acpPermissionShowDetails')}</span>
          </button>}
        </div>}
        {(dockedPreview.paramInline || (!dockedPreview.targets.length && dockedPreview.diffStats)) && <div className={cardStyles.permPreviewRow}>
          {dockedPreview.paramInline && <>
            <span className={cardStyles.permPreviewLabel}>{t('sessions.acpPermissionParams')}</span>
            <code className={cardStyles.permPreviewInline} data-permission-params="" title={dockedPreview.paramInline}>{dockedPreview.paramInline}</code>
          </>}
          {!dockedPreview.targets.length && dockedPreview.diffStats && !dockedPreview.diffStats.isBinary && (dockedPreview.diffStats.added > 0 || dockedPreview.diffStats.removed > 0) && <span className={cardStyles.diffStats} data-permission-diff-stats="">
            {dockedPreview.diffStats.added > 0 && <span className={cardStyles.diffAdded}>{t('sessions.acpDiffAdded', { count: dockedPreview.diffStats.added })}</span>}
            {dockedPreview.diffStats.removed > 0 && <span className={cardStyles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: dockedPreview.diffStats.removed })}</span>}
          </span>}
          {!dockedPreview.targets.length && dockedPreview.diffLines.length > 0 && <button
            type="button"
            className={cardStyles.permPreviewToggle}
            data-permission-diff-toggle=""
            aria-expanded={inlineDiffOpen}
            onClick={() => setInlineDiffOpen((current) => !current)}
          >
            <Icon name={inlineDiffOpen ? 'chevronDown' : 'chevronRight'} size={11} />
            <span>{t(inlineDiffOpen ? 'sessions.acpPermissionHideDiff' : 'sessions.acpPermissionShowDiff')}</span>
          </button>}
          {!dockedPreview.targets.length && dockedPreview.paramDetail && <button
            type="button"
            className={cardStyles.permPreviewToggle}
            data-permission-preview-toggle=""
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((current) => !current)}
          >
            <Icon name={detailsOpen ? 'chevronDown' : 'chevronRight'} size={11} />
            <span>{t(detailsOpen ? 'sessions.acpPermissionHideDetails' : 'sessions.acpPermissionShowDetails')}</span>
          </button>}
        </div>}
        {inlineDiffOpen && dockedPreview.diffLines.length > 0 && <div className={cardStyles.permPreviewDetails} data-permission-inline-diff="">
          <div className={cardStyles.permPreviewDiff} aria-label={t('sessions.acpPermissionDiffPreview')}>
            {dockedPreview.diffLines.map((line, idx) => <div key={idx} className={cardStyles.permPreviewDiffLine} data-op={line.op}>
              {line.op === 'insert' ? '+' : '−'} {line.text}
            </div>)}
            {dockedPreview.omittedDiffLines > 0 && <div className={cardStyles.permPreviewDiffMore} data-permission-diff-omitted={dockedPreview.omittedDiffLines}>
              {t('sessions.acpPermissionDiffOmitted', { count: dockedPreview.omittedDiffLines })}
            </div>}
          </div>
        </div>}
        {detailsOpen && dockedPreview.paramDetail && <div className={cardStyles.permPreviewDetails} data-permission-preview-details="">
          <pre className={cardStyles.permPreviewPre}>{dockedPreview.paramDetail}</pre>
        </div>}
      </div>}
      <div className={styles.askFooter}>
        <div className={styles.askActions}>
          {request.options.map((option, index) => <button
            key={option.optionId}
            ref={(node) => { permActionRefs.current[index] = node; }}
            type="button"
            className={cardStyles.action}
            data-variant={optionVariant(option.kind)}
            data-option-kind={option.kind}
            disabled={busy}
            onClick={() => onAnswer(request.requestId, option.optionId)}
            data-shortcut={digits[index] ?? undefined}
            aria-keyshortcuts={digits[index] != null ? String(digits[index]) : undefined}
            onKeyDown={(event) => handlePermActionKeyDown(event, index, request.options.length + 1)}
          >{option.name}{digits[index] != null && <kbd className={cardStyles.actionKbd} aria-hidden="true">{digits[index]}</kbd>}</button>)}
          <button
            ref={(node) => { permActionRefs.current[request.options.length] = node; }}
            type="button"
            className={cardStyles.action}
            data-variant="quiet"
            disabled={busy}
            onClick={() => onAnswer(request.requestId, null)}
            onKeyDown={(event) => handlePermActionKeyDown(event, request.options.length, request.options.length + 1)}
          >{t('sessions.acpPermissionDismiss')}</button>
          {ruleMenu}
        </div>
        <span className={styles.askShortcutHint}>{t('sessions.acpActionDockShortcutHint', { defaultValue: '数字键快速响应 · Esc 最小化' })}</span>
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
    {inlineCardDiffPreview && <div className={cardStyles.permPreview} data-permission-preview="">
      {inlineCardDiffPreview.targets.length > 0 && <div className={cardStyles.permPreviewRow}>
        <span className={cardStyles.permPreviewLabel}>{t('sessions.acpPermissionTarget')}</span>
        <span className={cardStyles.permPreviewTargets}>
          {inlineCardDiffPreview.targets.map((target) => <code key={target} className={cardStyles.permPreviewChip} title={target}>{target}</code>)}
        </span>
        {inlineCardDiffPreview.diffStats && !inlineCardDiffPreview.diffStats.isBinary && (inlineCardDiffPreview.diffStats.added > 0 || inlineCardDiffPreview.diffStats.removed > 0) && <span className={cardStyles.diffStats} data-permission-diff-stats="">
          {inlineCardDiffPreview.diffStats.added > 0 && <span className={cardStyles.diffAdded}>{t('sessions.acpDiffAdded', { count: inlineCardDiffPreview.diffStats.added })}</span>}
          {inlineCardDiffPreview.diffStats.removed > 0 && <span className={cardStyles.diffRemoved}>{t('sessions.acpDiffRemoved', { count: inlineCardDiffPreview.diffStats.removed })}</span>}
        </span>}
      </div>}
      <div className={cardStyles.permPreviewDetails} data-permission-inline-diff="">
        <div className={cardStyles.permPreviewDiff} aria-label={t('sessions.acpPermissionDiffPreview')}>
          {inlineCardDiffPreview.diffLines.map((line, idx) => <div key={idx} className={cardStyles.permPreviewDiffLine} data-op={line.op}>
            {line.op === 'insert' ? '+' : '−'} {line.text}
          </div>)}
          {inlineCardDiffPreview.omittedDiffLines > 0 && <div className={cardStyles.permPreviewDiffMore} data-permission-diff-omitted={inlineCardDiffPreview.omittedDiffLines}>
            {t('sessions.acpPermissionDiffOmitted', { count: inlineCardDiffPreview.omittedDiffLines })}
          </div>}
        </div>
      </div>
    </div>}
    <div className={cardStyles.cardActions}>
      {request.options.map((option, index) => <button
        key={option.optionId}
        ref={(node) => { permActionRefs.current[index] = node; }}
        type="button"
        className={cardStyles.action}
        data-variant={optionVariant(option.kind)}
        data-option-kind={option.kind}
        disabled={busy}
        onClick={() => onAnswer(request.requestId, option.optionId)}
        data-shortcut={digits[index] ?? undefined}
        aria-keyshortcuts={digits[index] != null ? String(digits[index]) : undefined}
        onKeyDown={(event) => handlePermActionKeyDown(event, index, request.options.length + 1)}
      >{option.name}{digits[index] != null && <kbd className={cardStyles.actionKbd} aria-hidden="true">{digits[index]}</kbd>}</button>)}
      <button
        ref={(node) => { permActionRefs.current[request.options.length] = node; }}
        type="button"
        className={cardStyles.action}
        data-variant="quiet"
        disabled={busy}
        onClick={() => onAnswer(request.requestId, null)}
        aria-keyshortcuts="Escape"
        onKeyDown={(event) => handlePermActionKeyDown(event, request.options.length, request.options.length + 1)}
      >{t('sessions.acpPermissionDismiss')}<kbd className={cardStyles.actionKbd} aria-hidden="true">Esc</kbd></button>
      {ruleMenu}
    </div>
  </section>;
}
