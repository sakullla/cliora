import { needsSecretReview } from './approvalPolicy.ts';
import type { AcpPermissionOption, AcpPermissionRequest, AcpTimelineItem } from '../../../types/acp';

export type OrdinaryPermissionToolItem = Extract<AcpTimelineItem, { kind: 'tool' }> & {
  permission: AcpPermissionRequest;
};

export type BatchApprovalPlanItem = {
  itemId: string;
  requestId: string;
  optionId: string;
  title: string;
};

export type BatchApprovalPlan = {
  /** Ordinary tool permissions that declare an explicit `allow_once` option. */
  allowOnce: BatchApprovalPlanItem[];
  /** Ordinary tool permissions that declare an explicit `reject_once` option. */
  rejectOnce: BatchApprovalPlanItem[];
  /** True only when at least 2 ordinary permissions offer `allow_once`. */
  canBatchAllow: boolean;
  /** True only when at least 2 ordinary permissions offer `reject_once`. */
  canBatchReject: boolean;
  /** True when at least one safe batch action (allow-once or reject-once) has >= 2 items. */
  hasBatchActions: boolean;
  /** Number of unique requests covered by the currently enabled batch action(s). */
  eligibleCount: number;
};

export type BatchApprovalResult = {
  total: number;
  succeeded: number;
  expired: number;
  failed: number;
  failedErrors: string[];
  entries: Array<BatchApprovalPlanItem & {
    outcome: 'succeeded' | 'expired' | 'failed' | 'unknown';
    reason?: 'denied' | 'busy' | 'expired' | 'unavailable';
  }>;
};

function failureReason(error: unknown) {
  const issue = error as { code?: string; message?: string };
  const message = String(issue?.code ?? '') + ' ' + String(issue?.message ?? error);
  if (/denied|forbidden|unauthori[sz]ed|read.?only|拒绝|无权|权限|只读/i.test(message)) return 'denied';
  if (/busy|in.?flight|忙|处理中/i.test(message)) return 'busy';
  if (/expired|stale|not.?pending|失效|过期|已处理/i.test(message)) return 'expired';
  return 'unavailable';
}

/** A lost transport reply is not a rejection. Only a fresh session can be used to reconcile it. */
export function deliveryUncertain(error: unknown): boolean {
  const issue = error as { code?: string; message?: string };
  return /timeout|timed?[_ ]?out|disconnect|connection (?:reset|lost|closed)|broken pipe|unexpected eof|no[_ ]?ack|unknown[_ ]?(?:result|delivery)|超时|连接.*(?:断开|中断|丢失)|未确认|结果未知|回执丢失/i
    .test(String(issue?.code ?? '') + ' ' + String(issue?.message ?? error));
}

export type BatchApprovalRunDeps = {
  /** Live pending check executed immediately before each serial submission. */
  isStillPending: (requestId: string) => boolean;
  /** Hook called right before submitting a still-pending request (e.g. to mark as user-submitted). */
  onBeforeSubmit?: (requestId: string) => void;
  /** Hook called when a submission rejects (e.g. to unmark as user-submitted). */
  onSubmitFailed?: (requestId: string) => void;
  /** Optional abort check (e.g. component unmounted). */
  isCancelled?: () => boolean;
  /** Submits one permission answer. Executed strictly serially (awaited one by one). */
  answer: (requestId: string, optionId: string) => void | Promise<void>;
};

/**
 * Strictly matches an unambiguous, explicit one-time allow option (`kind === 'allow_once'`).
 * Never matches permanent (`allow_always`), session (`allow_session`), or unknown kinds,
 * and returns `null` when multiple `allow_once` choices exist so ambiguous decisions stay individual.
 */
export function findOnceAllowOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | null {
  let match: AcpPermissionOption | null = null;
  for (const option of options) {
    if (option.kind !== 'allow_once') continue;
    if (!option.optionId?.trim()) return null;
    if (match) return null;
    match = option;
  }
  return match && options.some((other) => other !== match && other.optionId === match.optionId) ? null : match;
}

/**
 * Strictly matches an unambiguous, explicit one-time reject option (`kind === 'reject_once'`).
 * Never matches permanent (`reject_always`), session, or unknown kinds,
 * and returns `null` when multiple `reject_once` choices exist so ambiguous decisions stay individual.
 */
export function findOnceRejectOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | null {
  let match: AcpPermissionOption | null = null;
  for (const option of options) {
    if (option.kind !== 'reject_once') continue;
    if (!option.optionId?.trim()) return null;
    if (match) return null;
    match = option;
  }
  return match && options.some((other) => other !== match && other.optionId === match.optionId) ? null : match;
}

/**
 * Returns true only for ordinary tool permission requests (`kind === 'tool'` with a
 * non-question `permission` request). Excludes out-of-workspace `access` cards,
 * AskUser questions (`userQuestion === true`), and form/URL `elicitation` prompts.
 */
export function isOrdinaryPermissionItem(item: AcpTimelineItem): item is OrdinaryPermissionToolItem {
  return (
    item.kind === 'tool'
    && Boolean(item.permission)
    && !item.permission?.userQuestion
    && Boolean(item.permission?.requestId)
    && !needsSecretReview(item)
  );
}

/**
 * Collects safe batchable one-time permission actions from live Action Dock items.
 * Enforces the safety boundary: only ordinary tool permissions with explicit
 * `allow_once` / `reject_once` options are eligible, and batch controls are only
 * enabled when >= 2 items qualify.
 */
export function collectBatchablePermissions(liveItems: readonly AcpTimelineItem[]): BatchApprovalPlan {
  const allowOnce: BatchApprovalPlanItem[] = [];
  const rejectOnce: BatchApprovalPlanItem[] = [];
  const seen = new Set<string>();

  for (const item of liveItems) {
    if (!isOrdinaryPermissionItem(item)) continue;
    const { permission } = item;
    if (seen.has(permission.requestId)) continue;
    seen.add(permission.requestId);

    const title = item.title || item.callId;
    const allowOption = findOnceAllowOption(permission.options);
    if (allowOption) {
      allowOnce.push({
        itemId: item.id,
        requestId: permission.requestId,
        optionId: allowOption.optionId,
        title,
      });
    }
    const rejectOption = findOnceRejectOption(permission.options);
    if (rejectOption) {
      rejectOnce.push({
        itemId: item.id,
        requestId: permission.requestId,
        optionId: rejectOption.optionId,
        title,
      });
    }
  }

  const canBatchAllow = allowOnce.length >= 2;
  const canBatchReject = rejectOnce.length >= 2;
  const eligibleIds = new Set<string>();
  if (canBatchAllow) {
    for (const entry of allowOnce) eligibleIds.add(entry.requestId);
  }
  if (canBatchReject) {
    for (const entry of rejectOnce) eligibleIds.add(entry.requestId);
  }

  return {
    allowOnce,
    rejectOnce,
    canBatchAllow,
    canBatchReject,
    hasBatchActions: canBatchAllow || canBatchReject,
    eligibleCount: eligibleIds.size,
  };
}

/**
 * Executes a batch approval plan serially in order. Before each entry, verifies the
 * request is still pending; asynchronously withdrawn/expired entries are skipped and
 * tallied under `expired`, while individual submission failures are captured under
 * `failed` without halting the remaining entries.
 */
export async function runBatchApproval(
  plan: readonly BatchApprovalPlanItem[],
  deps: BatchApprovalRunDeps,
): Promise<BatchApprovalResult> {
  let succeeded = 0;
  let expired = 0;
  let failed = 0;
  const failedErrors: string[] = [];
  const entries: BatchApprovalResult['entries'] = [];

  for (const entry of plan) {
    if (deps.isCancelled?.()) break;
    if (!deps.isStillPending(entry.requestId)) {
      expired += 1;
      entries.push({ ...entry, outcome: 'expired' });
      continue;
    }
    deps.onBeforeSubmit?.(entry.requestId);
    try {
      await deps.answer(entry.requestId, entry.optionId);
      succeeded += 1;
      entries.push({ ...entry, outcome: 'succeeded' });
    } catch (error) {
      deps.onSubmitFailed?.(entry.requestId);
      failed += 1;
      const reason = deliveryUncertain(error) ? 'unknown' : failureReason(error);
      entries.push(reason === 'unknown' ? { ...entry, outcome: 'unknown' }
        : { ...entry, outcome: 'failed', reason });
      failedErrors.push(reason);
    }
  }

  return {
    total: plan.length,
    succeeded,
    expired,
    failed,
    failedErrors,
    entries,
  };
}
