import type {
  AcpElicitation,
  AcpElicitationField,
  AcpPermissionRequest,
  AcpTimelineItem,
} from '../../../types/acp';
import {
  fieldChoices,
  initialFormValues,
  normalizeElicitationCopy,
  normalizeElicitationField,
  validateForm,
  type FormErrors,
  type FormValue,
} from './composerModel.ts';
import { isAskUserItem, pendingRequest } from './acpView.ts';

export type ActionDockItem = Extract<AcpTimelineItem, { kind: 'elicitation' | 'tool' | 'access' }>;
export type AskUserElicitationItem = Extract<AcpTimelineItem, { kind: 'elicitation' }>;
export type AskUserQuestionItem = Extract<AcpTimelineItem, { kind: 'tool' }> & {
  permission: AcpPermissionRequest;
};
export type AskUserDockItem = AskUserElicitationItem | AskUserQuestionItem;

export type ApprovalDockItem = Extract<AcpTimelineItem, { kind: 'tool' | 'access' }>;

export type DockPartition = {
  askItems: AskUserDockItem[];
  approvalItems: ApprovalDockItem[];
};

export type AskUserFieldInputKind = 'single' | 'multi' | 'boolean' | 'text' | 'number';

export type AskUserStepField = {
  name: string;
  field: AcpElicitationField;
  required: boolean;
  labelKey: string | null;
  label: string;
  description: string | null;
  isNoteField: boolean;
  inputKind: AskUserFieldInputKind;
};

export type AskUserFormStep = {
  kind: 'form-field';
  stepKey: string;
  requestId: string;
  itemId: string;
  item: AskUserElicitationItem;
  subagent: string | null;
  primaryField: AskUserStepField | null;
  noteField: AskUserStepField | null;
  title: string;
  promptMessage: string | null;
  description: string | null;
  continuesInBackground: boolean;
  required: boolean;
  isSingleChoice: boolean;
  hasRequiredNote: boolean;
  canAutoAdvance: boolean;
};

export type AskUserUrlStep = {
  kind: 'url';
  stepKey: string;
  requestId: string;
  itemId: string;
  item: AskUserElicitationItem;
  subagent: string | null;
  title: string;
  promptMessage: string | null;
  description: string | null;
  continuesInBackground: boolean;
  required: boolean;
  isSingleChoice: false;
  hasRequiredNote: false;
  canAutoAdvance: false;
};

export type AskUserQuestionStep = {
  kind: 'question';
  stepKey: string;
  requestId: string;
  itemId: string;
  item: AskUserQuestionItem;
  subagent: string | null;
  title: string;
  promptMessage: string | null;
  description: string | null;
  continuesInBackground: false;
  required: boolean;
  isSingleChoice: true;
  hasRequiredNote: false;
  canAutoAdvance: true;
};

export type AskUserStep = AskUserFormStep | AskUserUrlStep | AskUserQuestionStep;

export type AskUserStepState = 'answered' | 'unanswered' | 'missing';

export type AskUserStepStatus = {
  stepKey: string;
  requestId: string;
  index: number;
  current: boolean;
  state: AskUserStepState;
  answered: boolean;
  missing: boolean;
  required: boolean;
};

export type AskUserProgress = {
  total: number;
  answered: number;
  missing: number;
  allAnswered: boolean;
  steps: AskUserStepStatus[];
};

export type BatchAskUserEntry =
  | { kind: 'elicitation'; requestId: string; itemId: string; content: Record<string, unknown> }
  | { kind: 'question'; requestId: string; itemId: string; optionId: string };

export type AskUserValidationResult = {
  valid: boolean;
  errorsByRequest: Record<string, FormErrors>;
  missingQuestionIds: string[];
  firstMissingStepKey: string | null;
  missingStepCount: number;
  plan: BatchAskUserEntry[];
};

export type BatchAskUserResult = {
  total: number;
  succeeded: number;
  expired: number;
  failed: number;
  succeededIds: string[];
  expiredIds: string[];
  failedIds: string[];
  failedErrors: string[];
};

export type BatchAskUserRunDeps = {
  isStillPending: (requestId: string) => boolean;
  isCancelled?: () => boolean;
  onBeforeSubmit?: (requestId: string) => void;
  onSubmitFailed?: (requestId: string) => void;
  respondElicitation: (
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content: Record<string, unknown> | null,
  ) => Promise<void>;
  answerQuestion: (requestId: string, optionId: string | null) => void | Promise<void>;
};

const HEURISTIC_NOTE_NAME = /^(?:.*[_-])?(?:note|notes|remark|remarks|comment|comments|additional|extra|other|custom)(?:[_-]?\d+)?$/i;
const HEURISTIC_NOTE_TITLE = /(?:备注|补充说明|其他说明|自定义回答|additional\s+(?:answer|note)|optional\s+note)/i;

function normalizeCompare(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[：:?？.。!！]+$/g, '')
    .toLowerCase();
}

export function fieldInputKind(field: AcpElicitationField): AskUserFieldInputKind {
  if (field.type === 'boolean') return 'boolean';
  if (field.type === 'array') return 'multi';
  if (fieldChoices(field).length > 0) return 'single';
  if (field.type === 'number' || field.type === 'integer') return 'number';
  return 'text';
}

/**
 * Determines whether a form field should be paired as the supplementary note input
 * beneath the immediately preceding primary question field.
 */
export function isSupplementaryNoteField(
  name: string,
  field: AcpElicitationField,
  isRequired: boolean,
  precedingPrimary: Pick<AskUserStepField, 'inputKind'> | null,
): boolean {
  if (!precedingPrimary) return false;
  if (field.type !== 'string') return false;
  if (fieldChoices(field).length > 0) return false;
  if (field.format && field.format.trim()) return false;
  const fieldCopy = normalizeElicitationField(name, field);
  if (fieldCopy.isNoteField) return true;
  if (isRequired) return false;
  if (
    precedingPrimary.inputKind !== 'single'
    && precedingPrimary.inputKind !== 'multi'
    && precedingPrimary.inputKind !== 'boolean'
  ) {
    return false;
  }
  const title = (field.title ?? '').trim();
  return HEURISTIC_NOTE_NAME.test(name.trim()) || HEURISTIC_NOTE_TITLE.test(title);
}

/** Splits Action Dock live items into AskUser items vs ordinary tool/access approvals. */
export function partitionActionDockItems(items: readonly ActionDockItem[]): DockPartition {
  const askItems: AskUserDockItem[] = [];
  const approvalItems: ApprovalDockItem[] = [];
  for (const item of items) {
    if (isAskUserItem(item)) {
      if (item.kind === 'elicitation') {
        askItems.push(item);
      } else if (item.kind === 'tool' && item.permission?.userQuestion) {
        askItems.push(item as AskUserQuestionItem);
      }
    } else if (item.kind === 'tool' || item.kind === 'access') {
      approvalItems.push(item);
    }
  }
  return { askItems, approvalItems };
}

export function findPrecedingAgentMessage(
  timeline: readonly AcpTimelineItem[],
  targetItemId: string,
  subagent: string | null,
): string | null {
  const index = timeline.findIndex((entry) => entry.id === targetItemId);
  if (index <= 0) return null;
  for (let i = index - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (entry.kind !== 'message') continue;
    if ((entry.subagent ?? null) !== (subagent ?? null)) continue;
    if (entry.role === 'user') return null;
    if (entry.role === 'agent' && entry.text.trim()) return entry.text;
  }
  return null;
}

function makeStepField(name: string, field: AcpElicitationField, requiredSet: Set<string>): AskUserStepField {
  const fieldCopy = normalizeElicitationField(name, field);
  return {
    name,
    field,
    required: requiredSet.has(name),
    labelKey: fieldCopy.labelKey,
    label: fieldCopy.label,
    description: fieldCopy.description,
    isNoteField: fieldCopy.isNoteField,
    inputKind: fieldInputKind(field),
  };
}

/**
 * Converts a single `AcpElicitation` (URL or single/multi-field form) into one or more
 * unified `AskUserStep` entries, automatically pairing each primary question field with
 * its immediately following supplementary note field.
 */
export function buildElicitationSteps(
  item: AskUserElicitationItem,
  precedingAgentText?: string | null,
): AskUserStep[] {
  const requestId = item.requestId ?? item.id;
  if (item.mode === 'url') {
    const copy = normalizeElicitationCopy(item.message, null, precedingAgentText);
    const title = copy.message || item.site || item.url || '';
    return [{
      kind: 'url',
      stepKey: `${requestId}::__url`,
      requestId,
      itemId: item.id,
      item,
      subagent: item.subagent ?? null,
      title,
      promptMessage: copy.message && !copy.redundantMessage ? copy.message : null,
      description: null,
      continuesInBackground: copy.continuesInBackground,
      required: false,
      isSingleChoice: false,
      hasRequiredNote: false,
      canAutoAdvance: false,
    }];
  }

  const schema = item.requestedSchema ?? { properties: {} };
  const requiredSet = new Set(schema.required ?? []);
  const copy = normalizeElicitationCopy(item.message, schema, precedingAgentText);
  const rawMessage = copy.message && !copy.redundantMessage ? copy.message : null;
  const entries = Object.entries(schema.properties ?? {});

  if (!entries.length) {
    return [{
      kind: 'form-field',
      stepKey: `${requestId}::__empty`,
      requestId,
      itemId: item.id,
      item,
      subagent: item.subagent ?? null,
      primaryField: null,
      noteField: null,
      title: copy.message || '',
      promptMessage: rawMessage,
      description: null,
      continuesInBackground: copy.continuesInBackground,
      required: false,
      isSingleChoice: false,
      hasRequiredNote: false,
      canAutoAdvance: false,
    }];
  }

  const paired: Array<{ primary: AskUserStepField; note: AskUserStepField | null }> = [];
  for (const [name, field] of entries) {
    const isReq = requiredSet.has(name);
    const last = paired[paired.length - 1];
    if (last && !last.note && isSupplementaryNoteField(name, field, isReq, last.primary)) {
      last.note = makeStepField(name, field, requiredSet);
      continue;
    }
    paired.push({ primary: makeStepField(name, field, requiredSet), note: null });
  }

  return paired.map(({ primary, note }) => {
    const fallbackMessage = copy.message || null;
    const useMessageAsTitle = paired.length === 1 && !primary.field.title?.trim() && Boolean(fallbackMessage);
    const title = useMessageAsTitle && fallbackMessage ? fallbackMessage : primary.label;
    const normTitle = normalizeCompare(title);
    const normDesc = normalizeCompare(primary.description);
    const normMsg = normalizeCompare(rawMessage);
    // Avoid repeating identical prompt prose if it already matches the step title or description.
    const promptMessage = !useMessageAsTitle && rawMessage && normMsg !== normTitle && normMsg !== normDesc
      ? rawMessage
      : null;
    const isSingleChoice = primary.inputKind === 'single';
    const hasRequiredNote = Boolean(note?.required);
    return {
      kind: 'form-field',
      stepKey: `${requestId}::${primary.name}`,
      requestId,
      itemId: item.id,
      item,
      subagent: item.subagent ?? null,
      primaryField: primary,
      noteField: note,
      title,
      promptMessage,
      description: primary.description,
      continuesInBackground: copy.continuesInBackground,
      required: primary.required || hasRequiredNote,
      isSingleChoice,
      hasRequiredNote,
      canAutoAdvance: isSingleChoice && !hasRequiredNote,
    };
  });
}

/** Converts a `userQuestion` tool item into a unified `AskUserQuestionStep`. */
export function buildQuestionStep(item: AskUserQuestionItem): AskUserQuestionStep {
  const { permission } = item;
  const requestId = permission.requestId || item.id;
  const cleanTitle = (item.title || '').trim();
  const cleanSubject = (permission.subject || '').trim();
  const cleanDescription = (permission.description || '').trim() || null;

  let title = cleanTitle || cleanSubject || item.callId;
  let promptMessage: string | null = null;
  if (cleanTitle && cleanSubject && normalizeCompare(cleanTitle) !== normalizeCompare(cleanSubject)) {
    title = cleanTitle;
    promptMessage = cleanSubject;
  } else if (!cleanTitle && cleanSubject) {
    title = cleanSubject;
  }
  const description = cleanDescription
    && normalizeCompare(cleanDescription) !== normalizeCompare(title)
    && normalizeCompare(cleanDescription) !== normalizeCompare(promptMessage)
    ? cleanDescription
    : null;

  return {
    kind: 'question',
    stepKey: `${requestId}::__question`,
    requestId,
    itemId: item.id,
    item,
    subagent: item.subagent ?? null,
    title,
    promptMessage,
    description,
    continuesInBackground: false,
    required: true,
    isSingleChoice: true,
    hasRequiredNote: false,
    canAutoAdvance: true,
  };
}

/** Flattens all pending AskUser items (single/multi-field elicitations & concurrent questions) into ordered steps. */
export function buildAskUserSteps(
  askItems: readonly AskUserDockItem[],
  timeline: readonly AcpTimelineItem[] = [],
): AskUserStep[] {
  const steps: AskUserStep[] = [];
  for (const item of askItems) {
    if (item.kind === 'elicitation') {
      const preceding = timeline.length
        ? findPrecedingAgentMessage(timeline, item.id, item.subagent ?? null)
        : null;
      steps.push(...buildElicitationSteps(item, preceding));
    } else if (item.kind === 'tool' && item.permission?.userQuestion) {
      steps.push(buildQuestionStep(item));
    }
  }
  return steps;
}

function isFieldValuePresent(field: AskUserStepField, value: FormValue | undefined, touched: boolean): boolean {
  if (field.inputKind === 'boolean') {
    return value === true || touched || typeof field.field.default === 'boolean';
  }
  if (field.inputKind === 'multi') {
    return Array.isArray(value) && value.length > 0;
  }
  return typeof value === 'string' && value.trim().length > 0;
}

/** Checks whether a single AskUser step currently has a valid/filled draft answer. */
export function isAskUserStepAnswered(
  step: AskUserStep,
  drafts: Readonly<Record<string, Record<string, FormValue>>>,
  questionDrafts: Readonly<Record<string, string>>,
  touchedFields?: Readonly<Record<string, ReadonlySet<string>>>,
): boolean {
  if (step.kind === 'url') {
    return step.item.decision === 'accepted' || step.item.decision === 'completed';
  }
  if (step.kind === 'question') {
    const selected = questionDrafts[step.requestId];
    return typeof selected === 'string' && selected.length > 0;
  }
  if (!step.primaryField) return true;
  const schema = step.item.requestedSchema ?? { properties: {} };
  const values = drafts[step.requestId] ?? initialFormValues(schema);
  const touched = touchedFields?.[step.requestId];
  const primaryAnswered = isFieldValuePresent(
    step.primaryField,
    values[step.primaryField.name],
    Boolean(touched?.has(step.primaryField.name)),
  );
  if (!primaryAnswered) return false;
  if (step.noteField?.required) {
    return isFieldValuePresent(
      step.noteField,
      values[step.noteField.name],
      Boolean(touched?.has(step.noteField.name)),
    );
  }
  return true;
}

/** Computes progress bar counts and per-step status (`current` / `answered` / `unanswered` / `missing`). */
export function computeAskUserProgress(
  steps: readonly AskUserStep[],
  activeStepKey: string | null,
  drafts: Readonly<Record<string, Record<string, FormValue>>>,
  questionDrafts: Readonly<Record<string, string>>,
  errorsByRequest: Readonly<Record<string, FormErrors>> = {},
  missingQuestionIds: ReadonlySet<string> = new Set(),
  touchedFields?: Readonly<Record<string, ReadonlySet<string>>>,
): AskUserProgress {
  let answered = 0;
  let missing = 0;
  const statuses: AskUserStepStatus[] = steps.map((step, index) => {
    const isAnswered = isAskUserStepAnswered(step, drafts, questionDrafts, touchedFields);
    let isMissing = false;
    if (step.kind === 'form-field') {
      const reqErrors = errorsByRequest[step.requestId];
      if (reqErrors) {
        if (step.primaryField && reqErrors[step.primaryField.name]) isMissing = true;
        if (step.noteField && reqErrors[step.noteField.name]) isMissing = true;
      }
    } else if (step.kind === 'question') {
      if (missingQuestionIds.has(step.requestId) && !isAnswered) isMissing = true;
    }

    if (isAnswered && !isMissing) answered += 1;
    if (isMissing) missing += 1;

    const state: AskUserStepState = isMissing ? 'missing' : isAnswered ? 'answered' : 'unanswered';
    return {
      stepKey: step.stepKey,
      requestId: step.requestId,
      index,
      current: step.stepKey === activeStepKey,
      state,
      answered: isAnswered && !isMissing,
      missing: isMissing,
      required: step.required,
    };
  });

  return {
    total: steps.length,
    answered,
    missing,
    allAnswered: steps.length > 0 && answered === steps.length && missing === 0,
    steps: statuses,
  };
}

/** Keeps the active step stable across updates, falling back cleanly when a step expires. */
export function resolveActiveStepKey(
  steps: readonly AskUserStep[],
  currentStepKey: string | null,
  preferredIndex = 0,
): string | null {
  if (!steps.length) return null;
  if (currentStepKey && steps.some((step) => step.stepKey === currentStepKey)) {
    return currentStepKey;
  }
  const clamped = Math.max(0, Math.min(steps.length - 1, preferredIndex));
  return steps[clamped]?.stepKey ?? steps[0].stepKey;
}

/** Whether picking a single-choice option on `step` at `stepIndex` should advance to the next step. */
export function shouldAutoAdvanceOnSingleSelect(
  step: AskUserStep | null | undefined,
  stepIndex: number,
  totalSteps: number,
): boolean {
  if (!step || totalSteps <= 1) return false;
  if (stepIndex < 0 || stepIndex >= totalSteps - 1) return false;
  return step.canAutoAdvance;
}

/**
 * Validates all submittable AskUser steps (form elicitations and userQuestions) in order,
 * returning field-level errors, missing question ids, the first missing step key to focus,
 * and the ordered serial submission plan when valid.
 */
export function validateAskUserSteps(
  steps: readonly AskUserStep[],
  drafts: Readonly<Record<string, Record<string, FormValue>>>,
  questionDrafts: Readonly<Record<string, string>>,
): AskUserValidationResult {
  const errorsByRequest: Record<string, FormErrors> = {};
  const missingQuestionIds: string[] = [];
  const plan: BatchAskUserEntry[] = [];
  const seenRequests = new Set<string>();

  for (const step of steps) {
    if (step.kind === 'url') continue;
    if (seenRequests.has(step.requestId)) continue;
    seenRequests.add(step.requestId);

    if (step.kind === 'form-field') {
      const schema = step.item.requestedSchema ?? { properties: {} };
      const values = drafts[step.requestId] ?? initialFormValues(schema);
      const checked = validateForm(schema, values);
      if (!checked.content) {
        errorsByRequest[step.requestId] = checked.errors;
      } else {
        plan.push({
          kind: 'elicitation',
          requestId: step.requestId,
          itemId: step.itemId,
          content: checked.content,
        });
      }
      continue;
    }

    if (step.kind === 'question') {
      const optionId = questionDrafts[step.requestId];
      if (!optionId) {
        missingQuestionIds.push(step.requestId);
      } else {
        plan.push({
          kind: 'question',
          requestId: step.requestId,
          itemId: step.itemId,
          optionId,
        });
      }
    }
  }

  const missingQuestionSet = new Set(missingQuestionIds);
  let firstMissingStepKey: string | null = null;
  let missingStepCount = 0;

  for (const step of steps) {
    let stepHasIssue = false;
    if (step.kind === 'form-field') {
      const reqErrors = errorsByRequest[step.requestId];
      if (reqErrors) {
        if (step.primaryField && reqErrors[step.primaryField.name]) stepHasIssue = true;
        if (step.noteField && reqErrors[step.noteField.name]) stepHasIssue = true;
      }
    } else if (step.kind === 'question') {
      if (missingQuestionSet.has(step.requestId)) stepHasIssue = true;
    }
    if (stepHasIssue) {
      missingStepCount += 1;
      if (!firstMissingStepKey) firstMissingStepKey = step.stepKey;
    }
  }

  return {
    valid: missingStepCount === 0 && plan.length > 0,
    errorsByRequest,
    missingQuestionIds,
    firstMissingStepKey,
    missingStepCount,
    plan,
  };
}

/** Counts distinct submittable (form/question) requestIds across AskUser steps. */
export function countSubmittableRequests(steps: readonly AskUserStep[]): number {
  const seen = new Set<string>();
  for (const step of steps) {
    if (step.kind === 'url') continue;
    seen.add(step.requestId);
  }
  return seen.size;
}

/**
 * Executes a validated AskUser submission plan strictly serially in order.
 * Verifies each request is still pending right before submitting: asynchronously expired
 * items are skipped under `expired`, individual failures are captured under `failed`
 * without halting remaining entries, and drafts for unsubmitted/failed requests are never
 * dropped by this runner.
 */
export async function runBatchAskUserSubmit(
  plan: readonly BatchAskUserEntry[],
  deps: BatchAskUserRunDeps,
): Promise<BatchAskUserResult> {
  const succeededIds: string[] = [];
  const expiredIds: string[] = [];
  const failedIds: string[] = [];
  const failedErrors: string[] = [];

  for (const entry of plan) {
    if (deps.isCancelled?.()) break;
    if (!deps.isStillPending(entry.requestId)) {
      expiredIds.push(entry.requestId);
      continue;
    }
    deps.onBeforeSubmit?.(entry.requestId);
    try {
      if (entry.kind === 'elicitation') {
        await deps.respondElicitation(entry.requestId, 'accept', entry.content);
      } else {
        await deps.answerQuestion(entry.requestId, entry.optionId);
      }
      succeededIds.push(entry.requestId);
    } catch (error) {
      deps.onSubmitFailed?.(entry.requestId);
      failedIds.push(entry.requestId);
      const message = String((error as { message?: string })?.message ?? error ?? '').trim();
      if (message) failedErrors.push(message);
    }
  }

  return {
    total: plan.length,
    succeeded: succeededIds.length,
    expired: expiredIds.length,
    failed: failedIds.length,
    succeededIds,
    expiredIds,
    failedIds,
    failedErrors,
  };
}

/** Helper to read an AskUser item's request id consistently. */
export function askRequestIdOf(item: ActionDockItem): string {
  return pendingRequest(item) ?? item.id;
}

/** Re-export for convenient type usage. */
export type { AcpElicitation };
