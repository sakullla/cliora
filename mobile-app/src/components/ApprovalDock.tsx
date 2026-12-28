import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { collectBatchablePermissions } from '@cliora/features/sessions/acp/acpBatchApproval';
import { runBatchAskUserSubmit } from '@cliora/features/sessions/acp/askUserModel';
import {
  initialFormValues,
  validateForm,
  type FormErrors,
  type FormValue,
} from '@cliora/features/sessions/acp/composerModel';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  commandOf,
  followingRequest,
  permissionChoices,
  reconcileBatch,
  tapTooSoon,
  type BatchItem,
  type BatchMode,
  type BatchOutcome,
  type PendingEntry,
} from '../models/approvalModel';
import type { CapabilitySet } from '../models/companionModels';
import type {
  AcpSessionSnapshot,
  ActionAckPayload,
  ElicitationAction,
  SecretApprovalReadonlyNotice,
} from '../types/companion';
import { BatchSheet } from './chat/BatchSheet';
import { AccessRequest, ElicitationRequest, PermissionRequest, QuestionRequest } from './chat/Requests';
import type { InspectedStep } from './chat/StepDetail';
import { IconChevronLeft, IconChevronRight } from './Icons';
import { SecretExpiryCountdown } from './LiveTimers';
import { Button, IconButton, MoreMenu, type MenuAction } from './ui';
import styles from './ApprovalDock.module.css';

type ApprovalDockProps = {
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  /** The open requests that this phone has not answered yet. */
  entries: readonly PendingEntry[];
  secretNotices: readonly SecretApprovalReadonlyNotice[];
  capabilities: CapabilitySet;
  /** The person writes a message; the requests are one line until they come back. */
  writing: boolean;
  onWritingChange: (writing: boolean) => void;
  onAnswered: (requestIds: readonly string[]) => void;
  onSettled: () => Promise<unknown>;
  onInspect: (step: InspectedStep) => void;
  onToast: (message: string) => void;
};

/**
 * The area at the bottom that asks for a decision: what the CLI wants, the content that matters, the buttons.
 * It takes the place of the message box. A Prompt Secret is only ever a line of text here: it can be neither
 * approved nor read on a phone.
 */
export function ApprovalDock({
  hostId,
  snapshot,
  entries,
  secretNotices,
  capabilities,
  writing,
  onWritingChange,
  onAnswered,
  onSettled,
  onInspect,
  onToast,
}: ApprovalDockProps) {
  const { t } = useMobileI18n();
  const canAnswer = capabilities.canApproveStandard;

  const [currentId, setCurrentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ requestId: string | null; text: string } | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [forms, setForms] = useState<Record<string, Record<string, FormValue>>>({});
  const [formErrors, setFormErrors] = useState<{ requestId: string; errors: FormErrors } | null>(null);
  const [batch, setBatch] = useState<{ mode: BatchMode; items: BatchItem[] } | null>(null);
  const [outcome, setOutcome] = useState<{ mode: BatchMode; result: BatchOutcome } | null>(null);

  const ids = useMemo(() => entries.map((entry) => entry.requestId), [entries]);
  const orderRef = useRef<readonly string[]>([]);
  const shownId = followingRequest(orderRef.current, currentId, ids);
  const index = Math.max(0, ids.indexOf(shownId ?? ''));
  const current = entries[index] ?? null;

  const liveIds = useRef<readonly string[]>(ids);
  liveIds.current = ids;
  const busyRef = useRef(false);
  const shownAt = useRef(0);
  const areaRef = useRef<HTMLElement | null>(null);
  const focusInside = useRef(false);
  /** Requests answered here: when one of the others goes away, somebody else took care of it. */
  const ownAnswers = useRef(new Set<string>());

  useEffect(() => {
    if (currentId && currentId !== shownId && !ids.includes(currentId) && !ownAnswers.current.has(currentId)) {
      onToast(t('acp.alreadySettled'));
    }
    orderRef.current = ids;
    if (currentId !== shownId) setCurrentId(shownId);
  }, [ids, currentId, shownId, onToast, t]);

  // A finger that is still tapping must not answer the request that has just taken the place of the last one.
  useLayoutEffect(() => {
    shownAt.current = performance.now();
    // The button that was used is gone with its request; the keyboard stays in the area, on no button.
    if (focusInside.current && document.activeElement === document.body) areaRef.current?.focus({ preventScroll: true });
  }, [shownId, writing]);

  const settle = useCallback(async () => {
    try {
      await onSettled();
    } catch {
      // The next event of the conversation brings the state.
    }
  }, [onSettled]);

  const answered = (requestIds: readonly string[]) => {
    for (const id of requestIds) ownAnswers.current.add(id);
    onAnswered(requestIds);
  };

  /** Runs one decision at a time, only for a request that is on screen and still open. */
  const decide = async (requestId: string, send: () => Promise<ActionAckPayload | null>) => {
    if (!canAnswer || busyRef.current || tapTooSoon(shownAt.current, performance.now())) return;
    if (!liveIds.current.includes(requestId)) return;
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const ack = await send();
      if (ack && !ack.settled && !ack.already_settled) setProblem({ requestId, text: t('acp.review.uncertain') });
      else if (ack) {
        if (ack.already_settled) onToast(t('acp.alreadySettled'));
        answered([requestId]);
      }
    } catch (failure) {
      setProblem({ requestId, text: normalizeCommandError(failure).message });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    void settle();
  };

  const respondPermission = (requestId: string, optionId: string | null) =>
    void decide(requestId, () => remoteRpc.acpRespondPermission(snapshot.id, requestId, optionId, optionId === null, hostId));

  const respondElicitation = (entry: Extract<PendingEntry, { kind: 'elicitation' }>, action: ElicitationAction) => {
    let content: Record<string, unknown> | null = null;
    if (action === 'accept') {
      const schema = entry.item.requestedSchema ?? { properties: {} };
      const checked = validateForm(schema, forms[entry.requestId] ?? initialFormValues(schema));
      setFormErrors({ requestId: entry.requestId, errors: checked.errors });
      if (!checked.content) return;
      content = checked.content;
    }
    void decide(entry.requestId, () =>
      remoteRpc.acpRespondElicitation(snapshot.id, entry.requestId, action, content, hostId));
  };

  const addRule = (requestId: string) => {
    if (!capabilities.canManagePersistentRules) return;
    void decide(requestId, async () => {
      await remoteRpc.acpAddPermissionRule(snapshot.id, requestId, hostId);
      onToast(t('chat.persistentRuleAdded'));
      return null;
    });
  };

  /* ---------- Several questions: answered one after another, sent together ---------- */

  const questions = entries.filter((entry) => entry.kind === 'question');
  const unanswered = questions.filter((entry) => !answers[entry.requestId]);

  const submitAnswers = (requestId: string) =>
    void decide(requestId, async () => {
      const result = await runBatchAskUserSubmit(
        questions.map((entry) => ({
          kind: 'question' as const,
          requestId: entry.requestId,
          itemId: entry.item.id,
          optionId: answers[entry.requestId],
        })),
        {
          isStillPending: (id) => liveIds.current.includes(id),
          respondElicitation: async () => {},
          answerQuestion: async (id, optionId) => {
            const ack = await remoteRpc.acpRespondPermission(snapshot.id, id, optionId, false, hostId);
            if (!ack.settled && !ack.already_settled) throw new Error(t('acp.review.uncertain'));
          },
        },
      );
      answered(result.succeededIds);
      if (result.failed > 0) {
        setCurrentId(result.failedIds[0]);
        setProblem({ requestId: result.failedIds[0], text: result.failedErrors[0] ?? t('acp.review.uncertain') });
      }
      return null;
    });

  /* ---------- Several permissions at once: the list first, then the decision ---------- */

  const plan = useMemo(
    () => collectBatchablePermissions(
      entries.flatMap((entry) => (entry.kind === 'permission' ? [{ ...entry.tool, kind: 'tool' as const }] : [])),
    ),
    [entries],
  );

  const openBatch = (mode: BatchMode) => {
    const scopes = new Map(entries.flatMap((entry) =>
      entry.kind === 'permission'
        ? [[entry.requestId, commandOf(entry.tool) ?? entry.tool.permission.subject ?? entry.tool.permission.description]]
        : []));
    setOutcome(null);
    setBatch({
      mode,
      items: (mode === 'allow' ? plan.allowOnce : plan.rejectOnce)
        .map((item) => ({ ...item, scope: scopes.get(item.requestId) })),
    });
  };

  const batchItems = batch?.items.filter((item) => ids.includes(item.requestId)) ?? [];

  // The second tap of a double tap must not confirm a list nobody has read.
  const listedAt = useRef(0);
  useLayoutEffect(() => {
    listedAt.current = performance.now();
  }, [batch]);

  const submitBatch = async () => {
    if (!canAnswer || busyRef.current || !batch || batchItems.length === 0) return;
    if (tapTooSoon(listedAt.current, performance.now())) return;
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const ack = await remoteRpc.acpRespondBatchPermission(
        snapshot.id,
        batchItems.map((item) => ({ request_id: item.requestId, option_id: item.optionId, cancelled: false })),
        hostId,
      );
      if (ack.batch_results?.length) {
        const result = reconcileBatch(batchItems, ack.batch_results);
        answered([...result.settled, ...result.elsewhere].map((item) => item.requestId));
        setOutcome(result.failed.length + result.elsewhere.length > 0 ? { mode: batch.mode, result } : null);
      } else if (ack.settled || ack.already_settled) {
        answered(batchItems.map((item) => item.requestId));
        if (ack.already_settled) onToast(t('acp.alreadySettled'));
      } else {
        setProblem({ requestId: shownId, text: t('acp.review.uncertain') });
      }
    } catch (failure) {
      setProblem({ requestId: shownId, text: normalizeCommandError(failure).message });
    } finally {
      setBatch(null);
      busyRef.current = false;
      setBusy(false);
    }
    void settle();
  };

  // Losing the connection or the right to decide takes the open decision away.
  useEffect(() => {
    if (!canAnswer) setBatch(null);
  }, [canAnswer]);

  const secrets = secretNotices.filter((notice) => !notice.session_id || notice.session_id === snapshot.id);

  /* ---------- "More options" of the request on screen ---------- */

  const choices = current?.kind === 'permission' ? permissionChoices(current.tool.permission.options ?? []) : null;
  const once: MenuAction[] = [];
  const lasting: MenuAction[] = [];
  if (current?.kind === 'permission' && choices) {
    const { requestId, tool } = current;
    const locked = !capabilities.canManagePersistentRules;
    for (const { option, persistent } of choices.others) {
      (persistent ? lasting : once).push({
        id: option.kind === 'allow_always' ? 'always' : option.optionId,
        label: option.kind === 'allow_always' ? t('chat.approveAlways') : option.name,
        disabled: persistent && locked,
        onSelect: () => {
          if (!persistent || capabilities.canManagePersistentRules) respondPermission(requestId, option.optionId);
        },
      });
    }
    if (tool.permission.ruleCandidate) {
      lasting.push({
        id: 'rule',
        label: t('chat.addPersistentRule'),
        note: tool.permission.ruleCandidate.label,
        disabled: locked,
        onSelect: () => addRule(requestId),
      });
    }
  } else if (current?.kind === 'access') {
    once.push({
      id: 'session',
      label: t('chat.accessAllowSession'),
      onSelect: () => void decide(current.requestId, () =>
        remoteRpc.acpRespondAccess(snapshot.id, current.requestId, 'session', hostId)),
    });
  }
  const together: MenuAction[] = [];
  if (current?.kind === 'permission' && plan.canBatchAllow) {
    together.push({ id: 'allow-all', label: t('chat.approveAll', { count: plan.allowOnce.length }), onSelect: () => openBatch('allow') });
  }
  if (current?.kind === 'permission' && plan.canBatchReject) {
    together.push({ id: 'reject-all', label: t('chat.rejectAll', { count: plan.rejectOnce.length }), onSelect: () => openBatch('reject') });
  }
  const inspect: MenuAction[] = current?.kind === 'permission'
    ? [{ id: 'details', label: t('approval.details'), onSelect: () => onInspect({ kind: 'tool', item: current.tool }) }]
    : [];
  const groups = canAnswer
    ? [
        { actions: once },
        { title: lasting.some((action) => action.disabled) ? t('chat.persistentRuleLocked') : undefined, actions: lasting },
        { actions: together },
        { actions: inspect },
      ]
    : [{ actions: inspect }];
  const more = groups.some((group) => group.actions.length > 0)
    ? <MoreMenu groups={groups} label={t('approval.more')} testId="approval-more" />
    : null;

  /* ---------- Buttons ---------- */

  let buttons: React.ReactNode = null;
  if (current && canAnswer) {
    const { requestId } = current;
    if (current.kind === 'permission' && choices) {
      const { allow, reject } = choices;
      buttons = (
        <>
          <Button disabled={busy} onClick={() => respondPermission(requestId, reject?.optionId ?? null)} data-testid={`reject-once-${requestId}`}>
            {t('chat.reject')}
          </Button>
          <Button
            variant="primary"
            disabled={busy || !allow}
            onClick={() => allow && respondPermission(requestId, allow.optionId)}
            data-testid={`approve-once-${requestId}`}
          >
            {!allow || allow.kind === 'allow_once' ? t('chat.approveOnce') : allow.name}
          </Button>
        </>
      );
    } else if (current.kind === 'access') {
      buttons = (
        <>
          <Button
            disabled={busy}
            onClick={() => void decide(requestId, () => remoteRpc.acpRespondAccess(snapshot.id, requestId, 'deny', hostId))}
            data-testid={`access-deny-${requestId}`}
          >
            {t('chat.accessDeny')}
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void decide(requestId, () => remoteRpc.acpRespondAccess(snapshot.id, requestId, 'once', hostId))}
            data-testid={`access-allow-once-${requestId}`}
          >
            {t('chat.accessAllowOnce')}
          </Button>
        </>
      );
    } else if (current.kind === 'elicitation') {
      buttons = (
        <>
          <Button disabled={busy} onClick={() => respondElicitation(current, 'decline')} data-testid={`elicitation-decline-${requestId}`}>
            {t('chat.elicitationDecline')}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => respondElicitation(current, 'accept')} data-testid={`elicitation-submit-${requestId}`}>
            {current.item.mode === 'url' ? t('approval.openOnComputer') : t('chat.elicitationSubmit')}
          </Button>
        </>
      );
    } else if (current.kind === 'question') {
      const next = unanswered.find((entry) => entry.requestId !== requestId);
      buttons = (
        <>
          <Button disabled={busy} onClick={() => respondPermission(requestId, null)} data-testid="ask-user-cancel-btn">
            {t('approval.skipQuestion')}
          </Button>
          {next && answers[requestId] ? (
            <Button variant="primary" disabled={busy} onClick={() => setCurrentId(next.requestId)} data-testid="ask-user-next-btn">
              {t('approval.nextQuestion')}
            </Button>
          ) : (
            <Button variant="primary" disabled={busy || unanswered.length > 0} onClick={() => submitAnswers(requestId)} data-testid="ask-user-submit-btn">
              {questions.length > 1 ? t('acp.askUser.submitAll', { count: questions.length }) : t('acp.askUser.submit')}
            </Button>
          )}
        </>
      );
    }
  }

  const waiting = t('approval.waiting', { count: entries.length });
  return (
    <>
      {(secrets.length > 0 || current) && (
        <section
          ref={areaRef}
          tabIndex={-1}
          onFocus={() => {
            focusInside.current = true;
          }}
          onBlur={() => {
            focusInside.current = false;
          }}
          className={current && !writing ? styles.dock : styles.lines}
          aria-label={current ? waiting : undefined}
          data-testid="chat-approval-dock"
        >
          {secrets.map((notice, place) => (
            <p key={`${notice.source}-${notice.expires_at}-${place}`} className={styles.secret} data-testid="chat-secret-readonly-notice">
              {[t('approval.secret'), ...notice.aliases].join(' · ')}
              <SecretExpiryCountdown
                expiresAt={notice.expires_at}
                formatLabel={(time) => ` · ${t('wb.secretExpires', { time })}`}
                className={styles.expires}
              />
            </p>
          ))}

          {current && writing && (
            <button type="button" className={styles.back} onClick={() => onWritingChange(false)} data-testid="approval-return-btn">
              <span className={styles.dot} aria-hidden="true" />
              {waiting}
            </button>
          )}

          {current && !writing && (
            <div
              key={current.requestId}
              className={styles.request}
              data-testid="approval-dock-card"
              data-request-id={current.requestId}
              data-kind={current.kind}
            >
              <div className={styles.content}>
                {current.kind === 'permission' && (
                  <PermissionRequest tool={current.tool} directory={snapshot.directory} more={more} onToast={onToast} />
                )}
                {current.kind === 'access' && <AccessRequest item={current.item} more={more} />}
                {current.kind === 'question' && (
                  <QuestionRequest
                    item={current.item}
                    selected={answers[current.requestId] ?? ''}
                    disabled={busy || !canAnswer}
                    onSelect={(optionId) => setAnswers((all) => ({ ...all, [current.requestId]: optionId }))}
                  />
                )}
                {current.kind === 'elicitation' && (
                  <ElicitationRequest
                    item={current.item}
                    values={forms[current.requestId]}
                    errors={formErrors?.requestId === current.requestId ? formErrors.errors : {}}
                    disabled={busy || !canAnswer}
                    onChange={(values) => setForms((all) => ({ ...all, [current.requestId]: values }))}
                  />
                )}
              </div>
              {problem?.requestId === current.requestId && (
                <p className={styles.error} role="alert" data-testid="approval-error">{problem.text}</p>
              )}
              {buttons ? <div className={styles.buttons}>{buttons}</div> : (
                <p className={styles.readonly} data-testid="approval-readonly-note">
                  {capabilities.isReadOnly ? t('chat.readonlyApproval') : t('approval.offline')}
                </p>
              )}
              {(canAnswer || entries.length > 1) && (
                <div className={styles.foot}>
                  {canAnswer && (
                    <button type="button" className={styles.write} onClick={() => onWritingChange(true)} data-testid="approval-write-btn">
                      {t('approval.write')}
                    </button>
                  )}
                  {entries.length > 1 && (
                    <div className={styles.pager}>
                      <IconButton label={t('approval.previous')} disabled={index === 0} onClick={() => setCurrentId(ids[index - 1])} testId="approval-previous">
                        <IconChevronLeft size={20} />
                      </IconButton>
                      <span data-testid="approval-remaining">{t('approval.remaining', { count: entries.length - 1 })}</span>
                      <IconButton label={t('approval.next')} disabled={index === entries.length - 1} onClick={() => setCurrentId(ids[index + 1])} testId="approval-next">
                        <IconChevronRight size={20} />
                      </IconButton>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}
      <BatchSheet
        preview={batch && batchItems.length > 0 ? { mode: batch.mode, items: batchItems } : null}
        outcome={outcome?.result ?? null}
        retryable={outcome?.result.failed.filter((item) => ids.includes(item.requestId)) ?? []}
        canAnswer={canAnswer}
        busy={busy}
        onConfirm={() => void submitBatch()}
        onRetry={(items) => outcome && setBatch({ mode: outcome.mode, items: [...items] })}
        onCancel={() => setBatch(null)}
        onClose={() => {
          setBatch(null);
          setOutcome(null);
        }}
      />
    </>
  );
}
