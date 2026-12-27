import { useEffect, useMemo, useState } from 'react';
import {
  collectBatchablePermissions,
  type BatchApprovalPlanItem,
} from '@cliora/features/sessions/acp/acpBatchApproval';
import {
  buildAskUserSteps,
  computeAskUserProgress,
  runBatchAskUserSubmit,
  validateAskUserSteps,
  type AskUserQuestionItem,
  type AskUserQuestionStep,
} from '@cliora/features/sessions/acp/askUserModel';
import type {
  AcpAccess,
  AcpElicitation,
  AcpSessionSnapshot,
  AcpToolCall,
} from '@cliora/types/acp';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  buildEffectiveElicitationContent,
  isPersistentPermissionOptionKind,
  type CapabilitySet,
} from '../models/companionModels';
import type {
  AccessDecision,
  ElicitationAction,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconLock,
  IconShield,
  IconSparkles,
  IconX,
} from './Icons';
import { SecretExpiryCountdown } from './LiveTimers';
import styles from './ApprovalDock.module.css';

type PendingEntry =
  | { kind: 'permission'; requestId: string; tool: AcpToolCall }
  | { kind: 'question'; requestId: string; item: AskUserQuestionItem }
  | { kind: 'access'; requestId: string; item: AcpAccess }
  | { kind: 'elicitation'; requestId: string; item: AcpElicitation };

type BatchPreviewItem = BatchApprovalPlanItem & {
  scope?: string;
};

type BatchPreviewState = {
  mode: 'allow' | 'reject';
  items: BatchPreviewItem[];
};

type BatchResultState = {
  mode: 'allow' | 'reject';
  settled: Array<{ requestId: string; title: string }>;
  alreadySettled: Array<{ requestId: string; title: string }>;
  failed: Array<BatchPreviewItem & { error?: string | null }>;
};

type ApprovalDockProps = {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  secretNotices: readonly SecretApprovalReadonlyNotice[];
  capabilities: CapabilitySet;
  onSettled: () => Promise<void>;
  onToast: (message: string) => void;
};

/**
 * One-tap Approval & Question Bottom Dock rendered directly in the Chat screen:
 * zero extra tap through collapsed warning bars or nested modal sheets.
 * Enforces Prompt Secrets security redline (read-only desktop notice only, zero approve/read buttons)
 * and R1 batch approval preview + per-item partial result reconciliation.
 */
export function ApprovalDock({
  hostId,
  snapshot,
  secretNotices,
  capabilities,
  onSettled,
  onToast,
}: ApprovalDockProps) {
  const { t } = useMobileI18n();
  const [activeIdx, setActiveIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({});
  const [batchPreview, setBatchPreview] = useState<BatchPreviewState | null>(null);
  const [batchResult, setBatchResult] = useState<BatchResultState | null>(null);

  // Clear ephemeral batch states when switching host or session
  useEffect(() => {
    setBatchPreview(null);
    setBatchResult(null);
    setError(null);
  }, [hostId, snapshot.id]);

  // Clear pending batch preview if device loses control/connection
  useEffect(() => {
    if (!capabilities.canApproveStandard) {
      setBatchPreview(null);
    }
  }, [capabilities.canApproveStandard]);

  const pendingSet = useMemo(() => new Set(snapshot.pending ?? []), [snapshot.pending]);

  const entries = useMemo<PendingEntry[]>(() => {
    if (pendingSet.size === 0) return [];
    const list: PendingEntry[] = [];
    const seen = new Set<string>();
    for (const item of snapshot.timeline ?? []) {
      if (item.kind === 'tool' && item.permission?.requestId) {
        const reqId = item.permission.requestId;
        if (!pendingSet.has(reqId) || seen.has(reqId)) continue;
        seen.add(reqId);
        if (item.permission.userQuestion) {
          list.push({ kind: 'question', requestId: reqId, item: item as AskUserQuestionItem });
        } else {
          list.push({ kind: 'permission', requestId: reqId, tool: item });
        }
      } else if (item.kind === 'access' && item.requestId && pendingSet.has(item.requestId) && !seen.has(item.requestId)) {
        seen.add(item.requestId);
        list.push({ kind: 'access', requestId: item.requestId, item });
      } else if (item.kind === 'elicitation' && item.requestId && pendingSet.has(item.requestId) && !seen.has(item.requestId)) {
        seen.add(item.requestId);
        list.push({ kind: 'elicitation', requestId: item.requestId, item });
      }
    }
    return list;
  }, [snapshot.timeline, pendingSet]);

  const livePendingTimeline = useMemo(
    () =>
      (snapshot.timeline ?? []).filter((item) => {
        if (item.kind === 'tool' && item.permission?.requestId) {
          return pendingSet.has(item.permission.requestId);
        }
        return false;
      }),
    [snapshot.timeline, pendingSet],
  );

  const scopeByRequestId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of livePendingTimeline) {
      if (item.kind === 'tool' && item.permission?.requestId) {
        const scope = item.permission.subject || item.permission.description || '';
        if (scope) map.set(item.permission.requestId, scope);
      }
    }
    return map;
  }, [livePendingTimeline]);

  const batchPlan = useMemo(
    () => collectBatchablePermissions(livePendingTimeline),
    [livePendingTimeline],
  );

  const sessionSecrets = useMemo(
    () => secretNotices.filter((n) => !n.session_id || n.session_id === snapshot.id),
    [secretNotices, snapshot.id],
  );

  useEffect(() => {
    if (activeIdx >= entries.length) {
      setActiveIdx(Math.max(0, entries.length - 1));
    }
  }, [entries.length, activeIdx]);

  const questionItems = useMemo(
    () =>
      entries
        .filter((e): e is Extract<PendingEntry, { kind: 'question' }> => e.kind === 'question')
        .map((e) => e.item),
    [entries],
  );

  const askSteps = useMemo(
    () =>
      buildAskUserSteps(questionItems).filter(
        (s): s is AskUserQuestionStep => s.kind === 'question',
      ),
    [questionItems],
  );

  const liveBatchPreviewItems = useMemo(
    () => (batchPreview ? batchPreview.items.filter((i) => pendingSet.has(i.requestId)) : []),
    [batchPreview, pendingSet],
  );

  const retryableFailedItems = useMemo(
    () => (batchResult ? batchResult.failed.filter((i) => pendingSet.has(i.requestId)) : []),
    [batchResult, pendingSet],
  );

  if (entries.length === 0 && sessionSecrets.length === 0 && !batchResult) return null;

  const current = entries[activeIdx] ?? entries[0] ?? null;

  const respondPermission = async (requestId: string, optionId: string | null, cancelled = false) => {
    if (!capabilities.canApproveStandard || busy) return;
    setBusy(true);
    setError(null);
    try {
      const ack = await remoteRpc.acpRespondPermission(
        snapshot.id,
        requestId,
        optionId,
        cancelled,
        hostId,
      );
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onSettled();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  const addPersistentRule = async (requestId: string) => {
    if (!capabilities.canManagePersistentRules || busy) return;
    setBusy(true);
    setError(null);
    try {
      await remoteRpc.acpAddPermissionRule(snapshot.id, requestId, hostId);
      onToast(t('chat.persistentRuleAdded'));
      await onSettled();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  const openBatchPreview = (mode: 'allow' | 'reject', customItems?: BatchPreviewItem[]) => {
    if (!capabilities.canApproveStandard || busy) return;
    const rawItems =
      customItems ??
      (mode === 'allow' ? batchPlan.allowOnce : batchPlan.rejectOnce).map((item) => ({
        ...item,
        scope: scopeByRequestId.get(item.requestId),
      }));
    const valid = rawItems.filter((item) => pendingSet.has(item.requestId));
    if (valid.length === 0) return;
    setError(null);
    setBatchPreview({ mode, items: valid });
  };

  const confirmBatchSubmit = async () => {
    if (!capabilities.canApproveStandard || busy || !batchPreview) return;
    const items = liveBatchPreviewItems;
    if (items.length === 0) {
      setBatchPreview(null);
      return;
    }
    const mode = batchPreview.mode;
    const byReqId = new Map(items.map((item) => [item.requestId, item]));
    const decisions = items.map((entry) => ({
      request_id: entry.requestId,
      option_id: entry.optionId,
      cancelled: false,
    }));
    setBusy(true);
    setError(null);
    try {
      const ack = await remoteRpc.acpRespondBatchPermission(snapshot.id, decisions, hostId);
      setBatchPreview(null);
      const results = ack.batch_results;
      if (Array.isArray(results) && results.length > 0) {
        const settled: BatchResultState['settled'] = [];
        const alreadySettled: BatchResultState['alreadySettled'] = [];
        const failed: BatchResultState['failed'] = [];
        for (const res of results) {
          const orig = byReqId.get(res.request_id);
          const title = orig?.title || res.request_id;
          if (res.status === 'settled') {
            settled.push({ requestId: res.request_id, title });
          } else if (res.status === 'already_settled') {
            alreadySettled.push({ requestId: res.request_id, title });
          } else {
            failed.push({
              itemId: orig?.itemId ?? res.request_id,
              requestId: res.request_id,
              optionId: orig?.optionId ?? '',
              title,
              scope: orig?.scope,
              error: res.error ?? null,
            });
          }
        }
        if (failed.length > 0 || alreadySettled.length > 0) {
          setBatchResult({ mode, settled, alreadySettled, failed });
        } else {
          setBatchResult(null);
        }
      } else {
        setBatchResult(null);
        if (ack.already_settled) onToast(t('acp.alreadySettled'));
      }
      await onSettled();
    } catch (err) {
      setBatchPreview(null);
      setError(normalizeCommandError(err).message);
      await onSettled();
    } finally {
      setBusy(false);
    }
  };

  const respondAccess = async (requestId: string, decision: AccessDecision) => {
    if (!capabilities.canApproveStandard || busy) return;
    setBusy(true);
    setError(null);
    try {
      const ack = await remoteRpc.acpRespondAccess(snapshot.id, requestId, decision, hostId);
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onSettled();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  const respondElicitation = async (item: AcpElicitation, action: ElicitationAction) => {
    if (!capabilities.canApproveStandard || busy || !item.requestId) return;
    const reqId = item.requestId;
    setBusy(true);
    setError(null);
    try {
      const content =
        action === 'accept'
          ? buildEffectiveElicitationContent(item.requestedSchema?.properties ?? {}, formValues[reqId] ?? {})
          : null;
      const ack = await remoteRpc.acpRespondElicitation(
        snapshot.id,
        reqId,
        action,
        content,
        hostId,
      );
      if (ack.already_settled) onToast(t('acp.alreadySettled'));
      await onSettled();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  const submitAskUser = async () => {
    if (!capabilities.canApproveStandard || busy || askSteps.length === 0) return;
    const validation = validateAskUserSteps(askSteps, {}, questionDrafts);
    if (!validation.valid) return;
    setBusy(true);
    setError(null);
    try {
      const result = await runBatchAskUserSubmit(validation.plan, {
        isCancelled: () => false,
        isStillPending: (reqId) => pendingSet.has(reqId),
        onSubmitFailed: () => {},
        respondElicitation: async () => {},
        answerQuestion: async (reqId, optionId) => {
          const ack = await remoteRpc.acpRespondPermission(
            snapshot.id,
            reqId,
            optionId,
            false,
            hostId,
          );
          if (!ack.settled && !ack.already_settled) {
            throw new Error(t('acp.review.uncertain'));
          }
        },
      });
      if (result.succeededIds.length > 0) {
        setQuestionDrafts((prev) => {
          const next = { ...prev };
          for (const id of result.succeededIds) delete next[id];
          return next;
        });
      }
      if (result.failed > 0 && result.failedErrors.length > 0) {
        setError(result.failedErrors[0]);
      }
      await onSettled();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.dockWrap} data-testid="chat-approval-dock">
      {/* Prompt Secrets Redline: Read-only desktop notice ONLY (NEVER approve/read on mobile) */}
      {sessionSecrets.map((notice, idx) => (
        <div
          key={`${notice.source}-${notice.expires_at}-${idx}`}
          className={styles.secretCard}
          data-testid="chat-secret-readonly-notice"
        >
          <span className={styles.secretIcon}>
            <IconLock size={15} />
          </span>
          <div className={styles.secretBody}>
            <div className={styles.secretTitle}>
              {notice.source || 'Prompt Secrets'} · {t('home.secretDesktopOnlyTag')}
            </div>
            <div className={styles.secretDesc}>
              {t('wb.secretCardNotice')}
              {notice.aliases.length > 0 && (
                <>
                  {' '}
                  ({notice.aliases.join(', ')})
                </>
              )}
              {' · '}
              <SecretExpiryCountdown
                expiresAt={notice.expires_at}
                formatLabel={(rem) => t('wb.secretExpires', { time: rem })}
              />
            </div>
          </div>
        </div>
      ))}

      {/* R1 Batch Result Panel: per-item settled / already_settled / failed breakdown */}
      {batchResult && (
        <div className={styles.batchResultCard} data-testid="batch-result-panel" role="status">
          <div className={styles.batchResultHead}>
            <span className={styles.batchResultTitle}>{t('chat.batchResultTitle')}</span>
            <button
              type="button"
              className={styles.dismissIconBtn}
              onClick={() => setBatchResult(null)}
              aria-label={t('common.close')}
              data-testid="batch-result-dismiss-btn"
            >
              <IconX size={14} />
            </button>
          </div>

          {batchResult.settled.length > 0 && (
            <div className={styles.batchGroup} data-testid="batch-result-settled">
              <div className={`${styles.batchGroupLabel} ${styles.batchGroupOk}`}>
                <IconCheck size={12} />
                <span>{t('chat.batchSettled', { count: batchResult.settled.length })}</span>
              </div>
              <ul className={styles.batchItemList}>
                {batchResult.settled.map((item) => (
                  <li key={item.requestId} className={styles.batchItemRow}>
                    <span className={styles.batchItemTitle}>{item.title}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {batchResult.alreadySettled.length > 0 && (
            <div className={styles.batchGroup} data-testid="batch-result-already-settled">
              <div className={styles.batchGroupLabel}>
                <span>{t('chat.batchAlreadySettled', { count: batchResult.alreadySettled.length })}</span>
              </div>
              <ul className={styles.batchItemList}>
                {batchResult.alreadySettled.map((item) => (
                  <li key={item.requestId} className={styles.batchItemRow}>
                    <span className={styles.batchItemTitleMuted}>{item.title}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {batchResult.failed.length > 0 && (
            <div className={styles.batchGroup} data-testid="batch-result-failed">
              <div className={`${styles.batchGroupLabel} ${styles.batchGroupFail}`}>
                <span>{t('chat.batchFailed', { count: batchResult.failed.length })}</span>
              </div>
              <ul className={styles.batchItemList}>
                {batchResult.failed.map((item) => (
                  <li key={item.requestId} className={styles.batchItemRow}>
                    <span className={styles.batchItemTitle}>{item.title}</span>
                    {item.error && <span className={styles.batchItemErr}>{item.error}</span>}
                  </li>
                ))}
              </ul>
              {capabilities.canApproveStandard && retryableFailedItems.length > 0 && (
                <button
                  type="button"
                  className={styles.batchRetryBtn}
                  disabled={busy}
                  onClick={() => openBatchPreview(batchResult.mode, retryableFailedItems)}
                  data-testid="batch-retry-failed-btn"
                >
                  {t('chat.batchRetryFailed', { count: retryableFailedItems.length })}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {current && (
        <div
          className={styles.card}
          data-testid="approval-dock-card"
          data-request-id={current.requestId}
          data-kind={current.kind}
        >
          <div className={styles.cardHead}>
            <span className={styles.kindChip}>
              {current.kind === 'question' ? (
                <IconSparkles size={13} />
              ) : (
                <IconShield size={13} />
              )}
              <span>
                {current.kind === 'question'
                  ? t('acp.askUser.title')
                  : current.kind === 'elicitation'
                    ? t('wb.attn.answer')
                    : t('wb.attn.approval')}
              </span>
            </span>

            {entries.length > 1 && (
              <div className={styles.stepper}>
                <button
                  type="button"
                  className={styles.stepNavBtn}
                  disabled={activeIdx === 0}
                  onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
                  aria-label="Previous"
                >
                  <IconChevronLeft size={14} />
                </button>
                <span className={styles.stepText}>
                  {t('chat.pendingStep', { current: activeIdx + 1, total: entries.length })}
                </span>
                <button
                  type="button"
                  className={styles.stepNavBtn}
                  disabled={activeIdx >= entries.length - 1}
                  onClick={() => setActiveIdx((i) => Math.min(entries.length - 1, i + 1))}
                  aria-label="Next"
                >
                  <IconChevronRight size={14} />
                </button>
              </div>
            )}
          </div>

          {/* 1. Standard Tool Permission */}
          {current.kind === 'permission' && (() => {
            const perm = current.tool.permission!;
            const options = perm.options ?? [];
            const allowOnce =
              options.find((o) => o.kind === 'allow_once') ??
              options.find((o) => !isPersistentPermissionOptionKind(o.kind) && !o.kind.includes('reject'));
            const allowAlways = capabilities.canManagePersistentRules
              ? options.find((o) => o.kind === 'allow_always')
              : null;
            const rejectOnce =
              options.find((o) => o.kind === 'reject_once') ??
              options.find((o) => o.kind.includes('reject'));

            return (
              <>
                <div className={styles.title}>{current.tool.title || perm.description || 'Permission'}</div>
                {(perm.subject || perm.description) && (
                  <div className={styles.subject}>
                    {perm.subject || perm.description}
                  </div>
                )}

                {capabilities.canApproveStandard ? (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={busy || !allowOnce}
                      onClick={() => allowOnce && void respondPermission(perm.requestId, allowOnce.optionId)}
                      data-testid={`approve-once-${perm.requestId}`}
                    >
                      {t('chat.approveOnce')}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={busy}
                      onClick={() =>
                        void respondPermission(
                          perm.requestId,
                          rejectOnce?.optionId ?? null,
                          !rejectOnce,
                        )
                      }
                      data-testid={`reject-once-${perm.requestId}`}
                    >
                      {t('chat.reject')}
                    </button>
                    {allowAlways && (
                      <button
                        type="button"
                        className={styles.ghostBtn}
                        disabled={busy}
                        onClick={() => void respondPermission(perm.requestId, allowAlways.optionId)}
                        data-testid={`approve-always-${perm.requestId}`}
                      >
                        {t('chat.approveAlways')}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className={styles.readonlyNote} data-testid="approval-readonly-note">
                    <IconLock size={13} />
                    <span>{t('chat.readonlyApproval')}</span>
                  </div>
                )}

                {/* Secondary gated persistent rule action (separated from primary buttons) */}
                {capabilities.canApproveStandard && perm.ruleCandidate && (
                  <div className={styles.ruleRow}>
                    {capabilities.canManagePersistentRules ? (
                      <button
                        type="button"
                        className={styles.ruleBtn}
                        disabled={busy}
                        onClick={() => void addPersistentRule(perm.requestId)}
                        data-testid={`add-permission-rule-${perm.requestId}`}
                      >
                        <IconShield size={13} />
                        <span>{t('chat.addPersistentRule')}</span>
                        <span className={styles.ruleBadge}>{perm.ruleCandidate.label}</span>
                      </button>
                    ) : (
                      <div
                        className={styles.ruleLockedHint}
                        data-testid={`add-permission-rule-locked-${perm.requestId}`}
                      >
                        <IconLock size={12} />
                        <span>{t('chat.persistentRuleLocked')}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* Batch Preview Confirmation or Batch Trigger Buttons */}
                {capabilities.canApproveStandard && batchPreview && liveBatchPreviewItems.length > 0 ? (
                  <div className={styles.batchPreview} data-testid="batch-preview-panel">
                    <div className={styles.batchPreviewTitle}>
                      {t('chat.batchPreviewTitle', { count: liveBatchPreviewItems.length })}
                    </div>
                    <div className={styles.batchPreviewDesc}>
                      {batchPreview.mode === 'allow'
                        ? t('chat.batchPreviewAllowDesc', { count: liveBatchPreviewItems.length })
                        : t('chat.batchPreviewRejectDesc', { count: liveBatchPreviewItems.length })}
                    </div>
                    <ul className={styles.batchPreviewList}>
                      {liveBatchPreviewItems.map((item) => (
                        <li
                          key={item.requestId}
                          className={styles.batchPreviewItem}
                          data-testid={`batch-preview-item-${item.requestId}`}
                        >
                          <span className={styles.batchItemTitle}>{item.title}</span>
                          {item.scope && (
                            <span className={styles.batchPreviewScope}>{item.scope}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                    <div className={styles.batchPreviewActions}>
                      <button
                        type="button"
                        className={styles.batchCancelBtn}
                        disabled={busy}
                        onClick={() => setBatchPreview(null)}
                        data-testid="batch-preview-cancel-btn"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className={
                          batchPreview.mode === 'allow'
                            ? styles.batchConfirmAllowBtn
                            : styles.batchConfirmRejectBtn
                        }
                        disabled={busy}
                        onClick={() => void confirmBatchSubmit()}
                        data-testid="batch-preview-confirm-btn"
                      >
                        {t('chat.batchPreviewConfirm')}
                      </button>
                    </div>
                  </div>
                ) : (
                  capabilities.canApproveStandard && batchPlan.hasBatchActions && (
                    <div className={styles.batchRow}>
                      {batchPlan.canBatchAllow && (
                        <button
                          type="button"
                          className={styles.batchAllowBtn}
                          disabled={busy}
                          onClick={() => openBatchPreview('allow')}
                          data-testid="approve-all-batch-btn"
                        >
                          {t('chat.approveAll', { count: batchPlan.allowOnce.length })}
                        </button>
                      )}
                      {batchPlan.canBatchReject && (
                        <button
                          type="button"
                          className={styles.batchRejectBtn}
                          disabled={busy}
                          onClick={() => openBatchPreview('reject')}
                          data-testid="reject-all-batch-btn"
                        >
                          {t('chat.rejectAll')}
                        </button>
                      )}
                    </div>
                  )
                )}
              </>
            );
          })()}

          {/* 2. AskUserQuestion */}
          {current.kind === 'question' && (() => {
            const step = askSteps.find((s) => s.requestId === current.requestId) ?? askSteps[0];
            if (!step) return null;
            const selected = questionDrafts[step.requestId] ?? '';
            const options = step.item.permission.options ?? [];
            const progress = computeAskUserProgress(
              askSteps,
              step.stepKey,
              {},
              questionDrafts,
              {},
              new Set(),
            );

            return (
              <>
                <div className={styles.title}>{step.title}</div>
                {step.promptMessage && <div className={styles.desc}>{step.promptMessage}</div>}
                <div className={styles.optionList} role="radiogroup" aria-label={step.title}>
                  {options.map((opt) => {
                    const checked = selected === opt.optionId;
                    return (
                      <button
                        key={opt.optionId}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        disabled={busy || !capabilities.canApproveStandard}
                        className={`${styles.optionBtn} ${checked ? styles.optionSelected : ''}`}
                        onClick={() =>
                          setQuestionDrafts((prev) => ({
                            ...prev,
                            [step.requestId]: opt.optionId,
                          }))
                        }
                        data-testid={`ask-opt-${step.requestId}-${opt.optionId}`}
                      >
                        <span className={`${styles.radio} ${checked ? styles.radioChecked : ''}`} />
                        <span className={styles.optionLabel}>{opt.name}</span>
                      </button>
                    );
                  })}
                </div>
                {capabilities.canApproveStandard ? (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={busy || !progress.allAnswered}
                      onClick={() => void submitAskUser()}
                      data-testid="ask-user-submit-btn"
                    >
                      {askSteps.length > 1
                        ? t('acp.askUser.submitAll', { count: askSteps.length })
                        : t('acp.askUser.submit')}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={busy}
                      onClick={() => void respondPermission(step.requestId, null, true)}
                      data-testid="ask-user-cancel-btn"
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                ) : (
                  <div className={styles.readonlyNote} data-testid="approval-readonly-note">
                    <IconLock size={13} />
                    <span>{t('chat.readonlyApproval')}</span>
                  </div>
                )}
              </>
            );
          })()}

          {/* 3. Outside-directory Access */}
          {current.kind === 'access' && (
            <>
              <div className={styles.title}>
                {current.item.accessKind.toUpperCase()} · {current.item.path}
              </div>
              {current.item.detail && <div className={styles.desc}>{current.item.detail}</div>}
              {capabilities.canApproveStandard ? (
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={busy}
                    onClick={() => void respondAccess(current.requestId, 'once')}
                    data-testid={`access-allow-once-${current.requestId}`}
                  >
                    {t('chat.accessAllowOnce')}
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={busy}
                    onClick={() => void respondAccess(current.requestId, 'deny')}
                    data-testid={`access-deny-${current.requestId}`}
                  >
                    {t('chat.accessDeny')}
                  </button>
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    disabled={busy}
                    onClick={() => void respondAccess(current.requestId, 'session')}
                  >
                    {t('chat.accessAllowSession')}
                  </button>
                </div>
              ) : (
                <div className={styles.readonlyNote} data-testid="approval-readonly-note">
                  <IconLock size={13} />
                  <span>{t('chat.readonlyApproval')}</span>
                </div>
              )}
            </>
          )}

          {/* 4. Elicitation Form */}
          {current.kind === 'elicitation' && (() => {
            const props = current.item.requestedSchema?.properties ?? {};
            const vals = formValues[current.requestId] ?? {};
            const fieldEntries = Object.entries(props);

            return (
              <>
                <div className={styles.title}>{current.item.message}</div>
                {fieldEntries.length > 0 && (
                  <div className={styles.formFields}>
                    {fieldEntries.map(([fieldKey, def]) => {
                      const label = String(def.title || fieldKey);
                      const enumVals = Array.isArray(def.enum) ? def.enum : null;
                      const isBool = def.type === 'boolean';
                      return (
                        <label key={fieldKey} className={styles.fieldRow}>
                          <span className={styles.fieldLabel}>{label}</span>
                          {enumVals ? (
                            <select
                              className={styles.fieldInput}
                              value={String(vals[fieldKey] ?? enumVals[0] ?? '')}
                              disabled={busy || !capabilities.canApproveStandard}
                              onChange={(e) =>
                                setFormValues((prev) => ({
                                  ...prev,
                                  [current.requestId]: { ...vals, [fieldKey]: e.target.value },
                                }))
                              }
                            >
                              {enumVals.map((opt) => (
                                <option key={String(opt)} value={String(opt)}>
                                  {String(opt)}
                                </option>
                              ))}
                            </select>
                          ) : isBool ? (
                            <input
                              type="checkbox"
                              checked={Boolean(vals[fieldKey])}
                              disabled={busy || !capabilities.canApproveStandard}
                              onChange={(e) =>
                                setFormValues((prev) => ({
                                  ...prev,
                                  [current.requestId]: { ...vals, [fieldKey]: e.target.checked },
                                }))
                              }
                            />
                          ) : (
                            <input
                              type={def.type === 'number' || def.type === 'integer' ? 'number' : 'text'}
                              className={styles.fieldInput}
                              value={String(vals[fieldKey] ?? '')}
                              disabled={busy || !capabilities.canApproveStandard}
                              onChange={(e) =>
                                setFormValues((prev) => ({
                                  ...prev,
                                  [current.requestId]: {
                                    ...vals,
                                    [fieldKey]:
                                      def.type === 'number' || def.type === 'integer'
                                        ? Number(e.target.value)
                                        : e.target.value,
                                  },
                                }))
                              }
                            />
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
                {capabilities.canApproveStandard ? (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={busy}
                      onClick={() => void respondElicitation(current.item, 'accept')}
                      data-testid={`elicitation-submit-${current.requestId}`}
                    >
                      {t('chat.elicitationSubmit')}
                    </button>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={busy}
                      onClick={() => void respondElicitation(current.item, 'decline')}
                      data-testid={`elicitation-decline-${current.requestId}`}
                    >
                      {t('chat.elicitationDecline')}
                    </button>
                  </div>
                ) : (
                  <div className={styles.readonlyNote} data-testid="approval-readonly-note">
                    <IconLock size={13} />
                    <span>{t('chat.readonlyApproval')}</span>
                  </div>
                )}
              </>
            );
          })()}

          {error && (
            <div className={styles.error} role="alert">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
