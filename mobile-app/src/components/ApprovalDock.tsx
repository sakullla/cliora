import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { collectBatchablePermissions } from '@cliora/features/sessions/acp/acpBatchApproval';
import { runBatchAskUserSubmit } from '@cliora/features/sessions/acp/askUserModel';
import {
  initialFormValues,
  validateForm,
  type FormErrors,
  type FormValue,
} from '@cliora/features/sessions/acp/composerModel';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { triggerHaptic } from '../lib/haptics';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import {
  commandOf,
  describePermission,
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
import { launchOutcomeUnknown } from '../models/launcherModels';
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
  /** Marks requests as being answered. The returned function takes the keys that were settled. */
  onAnswering: (requests: readonly PendingEntry[]) => (settled: readonly string[]) => void;
  onSettled: () => Promise<unknown>;
  onInspect: (step: InspectedStep) => void;
  /** Names the conversation once it was left. */
  onToast: (message: string) => void;
};

/** The desktop took the answer without saying that the request is settled. */
const NOT_CONFIRMED = { code: 'rpc_timeout', message: '' };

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
  onAnswering,
  onSettled,
  onInspect,
  onToast,
}: ApprovalDockProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const canAnswer = capabilities.canApproveStandard;

  // Requests are told apart by their key; an id can come back with another request.
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ key: string | null; text: string } | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [forms, setForms] = useState<Record<string, Record<string, FormValue>>>({});
  const [formErrors, setFormErrors] = useState<{ key: string; errors: FormErrors } | null>(null);
  const [batch, setBatch] = useState<{ mode: BatchMode; items: BatchItem[] } | null>(null);
  const [outcome, setOutcome] = useState<{ mode: BatchMode; result: BatchOutcome } | null>(null);

  const keys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const orderRef = useRef<readonly string[]>([]);
  const shownKey = followingRequest(orderRef.current, currentKey, keys);
  const index = Math.max(0, keys.indexOf(shownKey ?? ''));
  const current = entries[index] ?? null;
  // An answer that was sent before this page was left and opened again counts as well.
  const locked = busy || Boolean(current?.sending);

  const liveEntries = useRef(entries);
  liveEntries.current = entries;
  const isOpen = (key: string) => liveEntries.current.some((entry) => entry.key === key);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  /**
   * Why answers did not go through, on the request itself, or as a message once that or the whole conversation is
   * no longer on the screen. An answer without a result may have counted, so it is never called failed.
   */
  const report = (key: string | null, failures: readonly unknown[]) => {
    const isUnknown = (failure: unknown) => launchOutcomeUnknown(normalizeCommandError(failure));
    const reasons = [...new Set(failures.filter((failure) => !isUnknown(failure)).map(errorText))].join(' ');
    const unknown = failures.some(isUnknown);
    const left = !mounted.current;
    const text = [
      reasons && (left ? t('approval.failedIn', { error: reasons }) : reasons),
      unknown && t(left ? 'approval.unknownIn' : 'acp.review.uncertain'),
    ].filter(Boolean).join(' ');
    if (!left && key && isOpen(key)) setProblem({ key, text });
    else onToast(text);
  };
  const shownAt = useRef(0);
  const areaRef = useRef<HTMLElement | null>(null);
  const focusInside = useRef(false);
  /** Requests answered here: when one of the others goes away, somebody else took care of it. */
  const ownAnswers = useRef(new Set<string>());

  useEffect(() => {
    for (const entry of entries) if (entry.sending) ownAnswers.current.add(entry.key);
    if (currentKey && currentKey !== shownKey && !keys.includes(currentKey) && !ownAnswers.current.has(currentKey)) {
      onToast(t('acp.alreadySettled'));
    }
    orderRef.current = keys;
    if (currentKey !== shownKey) setCurrentKey(shownKey);
  }, [entries, keys, currentKey, shownKey, onToast, t]);

  // A finger that is still tapping must not answer the request that has just taken the place of the last one.
  useLayoutEffect(() => {
    shownAt.current = performance.now();
    // The button that was used is gone with its request; the keyboard stays in the area, on no button.
    if (focusInside.current && document.activeElement === document.body) areaRef.current?.focus({ preventScroll: true });
  }, [shownKey, writing]);

  const settle = useCallback(async () => {
    try {
      await onSettled();
    } catch {
      // The next event of the conversation brings the state.
    }
  }, [onSettled]);

  /** Before answers are sent. What was not settled in the end can be answered again. */
  const answering = (requests: readonly PendingEntry[]) => {
    const finish = onAnswering(requests);
    for (const { key } of requests) ownAnswers.current.add(key);
    return (settled: readonly string[]) => {
      for (const { key } of requests) if (!settled.includes(key)) ownAnswers.current.delete(key);
      finish(settled);
    };
  };

  /**
   * Runs one decision at a time, only for a request that is on screen and still open. `send` returns the keys
   * that were settled when it answered several requests.
   */
  const decide = async (
    entry: PendingEntry,
    send: () => Promise<ActionAckPayload | readonly string[] | null>,
    requests: readonly PendingEntry[] = [entry],
  ) => {
    if (!canAnswer || busyRef.current || tapTooSoon(shownAt.current, performance.now())) return;
    if (!isOpen(entry.key) || requests.some((request) => request.sending)) return;
    const { key } = entry;
    triggerHaptic('confirm');
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    const finish = answering(requests);
    let settled: readonly string[] = [];
    try {
      const ack = await send();
      if (ack && 'settled' in ack) {
        if (ack.settled || ack.already_settled) settled = [key];
        else report(key, [NOT_CONFIRMED]);
        if (ack.already_settled) onToast(t('acp.alreadySettled'));
      } else if (ack) settled = ack;
    } catch (failure) {
      report(key, [failure]);
    } finally {
      finish(settled);
      busyRef.current = false;
      setBusy(false);
    }
    void settle();
  };

  const respondPermission = (entry: PendingEntry, optionId: string | null) =>
    void decide(entry, () =>
      remoteRpc.acpRespondPermission(snapshot.id, entry.requestId, optionId, optionId === null, hostId));

  const respondElicitation = (entry: Extract<PendingEntry, { kind: 'elicitation' }>, action: ElicitationAction) => {
    let content: Record<string, unknown> | null = null;
    if (action === 'accept') {
      const schema = entry.item.requestedSchema ?? { properties: {} };
      const checked = validateForm(schema, forms[entry.key] ?? initialFormValues(schema));
      setFormErrors({ key: entry.key, errors: checked.errors });
      if (!checked.content) return;
      content = checked.content;
    }
    void decide(entry, () =>
      remoteRpc.acpRespondElicitation(snapshot.id, entry.requestId, action, content, hostId));
  };

  const addRule = (entry: PendingEntry) => {
    if (!capabilities.canManagePersistentRules) return;
    void decide(entry, async () => {
      await remoteRpc.acpAddPermissionRule(snapshot.id, entry.requestId, hostId);
      onToast(t('chat.persistentRuleAdded'));
      return null;
    });
  };

  /* ---------- Several questions: answered one after another, sent together ---------- */

  const questions = entries.filter((entry) => entry.kind === 'question');
  const unanswered = questions.filter((entry) => !answers[entry.key]);

  const submitAnswers = (shown: PendingEntry) =>
    void decide(shown, async () => {
      const failures: unknown[] = [];
      const keyOf = (id: string) => questions.find((entry) => entry.requestId === id)?.key ?? '';
      const result = await runBatchAskUserSubmit(
        questions.map((entry) => ({
          kind: 'question' as const,
          requestId: entry.requestId,
          itemId: entry.item.id,
          optionId: answers[entry.key],
        })),
        {
          isStillPending: (id) => isOpen(keyOf(id)),
          respondElicitation: async () => {},
          answerQuestion: async (id, optionId) => {
            try {
              const ack = await remoteRpc.acpRespondPermission(snapshot.id, id, optionId, false, hostId);
              if (!ack.settled && !ack.already_settled) throw NOT_CONFIRMED;
            } catch (failure) {
              failures.push(failure);
              throw failure;
            }
          },
        },
      );
      if (result.failed > 0) {
        const failed = keyOf(result.failedIds[0]);
        setCurrentKey(failed);
        report(failed, failures);
      }
      return result.succeededIds.map(keyOf);
    }, questions);

  /* ---------- Several permissions at once: the list first, then the decision ---------- */

  const plan = useMemo(
    () => collectBatchablePermissions(
      entries.flatMap((entry) => (entry.kind === 'permission' && !entry.sending ? [{ ...entry.tool, kind: 'tool' as const }] : [])),
    ),
    [entries],
  );

  const openBatch = (mode: BatchMode) => {
    const listed = new Map(entries.flatMap((entry) => {
      if (entry.kind !== 'permission' || entry.sending) return [];
      const { commandCut, contentCut, diffs } = describePermission(entry.tool, snapshot.directory);
      return [[entry.requestId, {
        key: entry.key,
        scope: commandOf(entry.tool) ?? entry.tool.permission.subject ?? entry.tool.permission.description,
        cut: commandCut || contentCut || diffs.some((diff) => diff.truncated),
      }] as const];
    }));
    setOutcome(null);
    setBatch({
      mode,
      items: (mode === 'allow' ? plan.allowOnce : plan.rejectOnce)
        .flatMap((item) => {
          const more = listed.get(item.requestId);
          return more ? [{ ...item, ...more }] : [];
        }),
    });
  };

  const batchItems = batch?.items.filter((item) => keys.includes(item.key)) ?? [];

  // The second tap of a double tap must not confirm a list nobody has read.
  const listedAt = useRef(0);
  useLayoutEffect(() => {
    listedAt.current = performance.now();
  }, [batch]);

  const submitBatch = async () => {
    if (!canAnswer || busyRef.current || !batch || batchItems.length === 0) return;
    if (tapTooSoon(listedAt.current, performance.now())) return;
    triggerHaptic('confirm');
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    const batchKeys = batchItems.map((item) => item.key);
    const finish = answering(entries.filter((entry) => batchKeys.includes(entry.key)));
    let done: readonly string[] = [];
    try {
      const ack = await remoteRpc.acpRespondBatchPermission(
        snapshot.id,
        batchItems.map((item) => ({ request_id: item.requestId, option_id: item.optionId, cancelled: false })),
        hostId,
      );
      if (ack.batch_results?.length) {
        const result = reconcileBatch(batchItems, ack.batch_results);
        done = [...result.settled, ...result.elsewhere].map((item) => item.key);
        if (mounted.current) setOutcome(result.failed.length + result.elsewhere.length > 0 ? { mode: batch.mode, result } : null);
        else if (result.failed.length > 0) onToast(t('approval.failedIn', { error: t('chat.batchFailed', { count: result.failed.length }) }));
      } else if (ack.settled || ack.already_settled) {
        done = batchKeys;
        if (ack.already_settled) onToast(t('acp.alreadySettled'));
      } else {
        report(shownKey, [NOT_CONFIRMED]);
      }
    } catch (failure) {
      report(shownKey, [failure]);
    } finally {
      finish(done);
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
    const { tool } = current;
    const noRules = !capabilities.canManagePersistentRules;
    for (const { option, persistent } of choices.others) {
      (persistent ? lasting : once).push({
        id: option.kind === 'allow_always' ? 'always' : option.optionId,
        label: option.kind === 'allow_always' ? t('chat.approveAlways') : option.name,
        disabled: locked || (persistent && noRules),
        onSelect: () => {
          if (!persistent || capabilities.canManagePersistentRules) respondPermission(current, option.optionId);
        },
      });
    }
    if (tool.permission.ruleCandidate) {
      lasting.push({
        id: 'rule',
        label: t('chat.addPersistentRule'),
        note: tool.permission.ruleCandidate.label,
        disabled: locked || noRules,
        onSelect: () => addRule(current),
      });
    }
  } else if (current?.kind === 'access') {
    once.push({
      id: 'session',
      label: t('chat.accessAllowSession'),
      disabled: locked,
      onSelect: () => void decide(current, () =>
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
        { title: lasting.length > 0 && !capabilities.canManagePersistentRules ? t('chat.persistentRuleLocked') : undefined, actions: lasting },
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
          <Button disabled={locked} onClick={() => respondPermission(current, reject?.optionId ?? null)} data-testid={`reject-once-${requestId}`}>
            {t('chat.reject')}
          </Button>
          <Button
            variant="primary"
            disabled={locked || !allow}
            onClick={() => allow && respondPermission(current, allow.optionId)}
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
            disabled={locked}
            onClick={() => void decide(current, () => remoteRpc.acpRespondAccess(snapshot.id, requestId, 'deny', hostId))}
            data-testid={`access-deny-${requestId}`}
          >
            {t('chat.accessDeny')}
          </Button>
          <Button
            variant="primary"
            disabled={locked}
            onClick={() => void decide(current, () => remoteRpc.acpRespondAccess(snapshot.id, requestId, 'once', hostId))}
            data-testid={`access-allow-once-${requestId}`}
          >
            {t('chat.accessAllowOnce')}
          </Button>
        </>
      );
    } else if (current.kind === 'elicitation') {
      buttons = (
        <>
          <Button disabled={locked} onClick={() => respondElicitation(current, 'decline')} data-testid={`elicitation-decline-${requestId}`}>
            {t('chat.elicitationDecline')}
          </Button>
          <Button variant="primary" disabled={locked} onClick={() => respondElicitation(current, 'accept')} data-testid={`elicitation-submit-${requestId}`}>
            {current.item.mode === 'url' ? t('approval.openOnComputer') : t('chat.elicitationSubmit')}
          </Button>
        </>
      );
    } else if (current.kind === 'question') {
      const next = unanswered.find((entry) => entry.key !== current.key);
      buttons = (
        <>
          <Button disabled={locked} onClick={() => respondPermission(current, null)} data-testid="ask-user-cancel-btn">
            {t('approval.skipQuestion')}
          </Button>
          {next && answers[current.key] ? (
            <Button variant="primary" disabled={locked} onClick={() => setCurrentKey(next.key)} data-testid="ask-user-next-btn">
              {t('approval.nextQuestion')}
            </Button>
          ) : (
            <Button variant="primary" disabled={locked || unanswered.length > 0} onClick={() => submitAnswers(current)} data-testid="ask-user-submit-btn">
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
              key={current.key}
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
                    selected={answers[current.key] ?? ''}
                    disabled={locked || !canAnswer}
                    onSelect={(optionId) => setAnswers((all) => ({ ...all, [current.key]: optionId }))}
                  />
                )}
                {current.kind === 'elicitation' && (
                  <ElicitationRequest
                    item={current.item}
                    values={forms[current.key]}
                    errors={formErrors?.key === current.key ? formErrors.errors : {}}
                    disabled={locked || !canAnswer}
                    onChange={(values) => setForms((all) => ({ ...all, [current.key]: values }))}
                  />
                )}
              </div>
              {problem?.key === current.key && (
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
                      <IconButton label={t('approval.previous')} disabled={index === 0} onClick={() => setCurrentKey(keys[index - 1])} testId="approval-previous">
                        <IconChevronLeft size={20} />
                      </IconButton>
                      <span data-testid="approval-remaining">{t('approval.remaining', { count: entries.length - 1 })}</span>
                      <IconButton label={t('approval.next')} disabled={index === entries.length - 1} onClick={() => setCurrentKey(keys[index + 1])} testId="approval-next">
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
        retryable={outcome?.result.failed.filter((item) => keys.includes(item.key)) ?? []}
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
