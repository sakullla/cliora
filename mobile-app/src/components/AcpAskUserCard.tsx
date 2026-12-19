import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildAskUserSteps,
  computeAskUserProgress,
  resolveActiveStepKey,
  runBatchAskUserSubmit,
  shouldAutoAdvanceOnSingleSelect,
  validateAskUserSteps,
  type AskUserQuestionItem,
  type AskUserQuestionStep,
} from '@cliora/features/sessions/acp/askUserModel';
import { useMobileI18n } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import type { CapabilitySet } from '../models/companionModels';
import { IconCheck, IconSparkles } from './Icons';

export type AcpAskUserCardProps = {
  hostId: string;
  sessionId: string;
  submitting: boolean;
  setSubmitting: (value: boolean) => void;
  items: readonly AskUserQuestionItem[];
  questionDrafts: Record<string, string>;
  setQuestionDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  pendingSet: ReadonlySet<string>;
  capabilities: CapabilitySet;
  disabled?: boolean;
  onSettled: () => Promise<void>;
  onToast: (message: string) => void;
  onError: (message: string) => void;
};

/**
 * Dedicated multi-step AskUserQuestion interaction card (R3) for ACP `permission.userQuestion`
 * requests, powered by desktop's pure `askUserModel.ts` progression & serial submission runner.
 */
export function AcpAskUserCard({
  hostId,
  sessionId,
  submitting,
  setSubmitting,
  items,
  questionDrafts,
  setQuestionDrafts,
  pendingSet,
  capabilities,
  disabled = false,
  onSettled,
  onToast,
  onError,
}: AcpAskUserCardProps) {
  const { t } = useMobileI18n();
  const steps = useMemo(
    () =>
      buildAskUserSteps(items).filter(
        (step): step is AskUserQuestionStep => step.kind === 'question',
      ),
    [items],
  );

  const [activeStepKey, setActiveStepKey] = useState<string | null>(
    () => steps[0]?.stepKey ?? null,
  );
  const [missingIds, setMissingIds] = useState<ReadonlySet<string>>(() => new Set());
  // A closed sheet ends this run. Its parent keeps the submission lock until the RPC resolves.
  const pending = useRef(pendingSet);
  const generation = useRef(0);
  const running = useRef(false);
  useLayoutEffect(() => { pending.current = pendingSet; }, [pendingSet]);
  useLayoutEffect(() => () => {
    generation.current += 1;
  }, [hostId, sessionId, capabilities.canApproveStandard]);

  useEffect(() => {
    const currentIndex = steps.findIndex((s) => s.stepKey === activeStepKey);
    const resolved = resolveActiveStepKey(steps, activeStepKey, currentIndex >= 0 ? currentIndex : 0);
    if (resolved !== activeStepKey) {
      setActiveStepKey(resolved);
    }
  }, [steps, activeStepKey]);

  const progress = useMemo(
    () => computeAskUserProgress(steps, activeStepKey, {}, questionDrafts, {}, missingIds),
    [steps, activeStepKey, questionDrafts, missingIds],
  );

  if (steps.length === 0) return null;

  const activeIndex = Math.max(
    0,
    steps.findIndex((s) => s.stepKey === activeStepKey),
  );
  const currentStep = steps[activeIndex] ?? steps[0];
  const currentSelected = questionDrafts[currentStep.requestId] ?? '';
  const options = currentStep.item.permission.options ?? [];
  const isActionDisabled = disabled || submitting || !hostId || !capabilities.canApproveStandard;

  const handleSelectOption = (requestId: string, optionId: string) => {
    if (isActionDisabled) return;
    setQuestionDrafts((prev) => ({ ...prev, [requestId]: optionId }));
    if (missingIds.has(requestId)) {
      const nextMissing = new Set(missingIds);
      nextMissing.delete(requestId);
      setMissingIds(nextMissing);
    }
    if (shouldAutoAdvanceOnSingleSelect(currentStep, activeIndex, steps.length)) {
      const nextStep = steps[activeIndex + 1];
      if (nextStep) {
        setActiveStepKey(nextStep.stepKey);
      }
    }
  };

  const handleSubmit = async () => {
    if (isActionDisabled || running.current) return;
    const validation = validateAskUserSteps(steps, {}, questionDrafts);
    if (!validation.valid) {
      setMissingIds(new Set(validation.missingQuestionIds));
      if (validation.firstMissingStepKey) {
        setActiveStepKey(validation.firstMissingStepKey);
        const missingIdx = steps.findIndex((s) => s.stepKey === validation.firstMissingStepKey);
        if (missingIdx >= 0) {
          onError(t('acp.askUser.requiredMissing', { step: missingIdx + 1 }));
        }
      }
      return;
    }

    const run = generation.current;
    let uncertain = false;
    running.current = true;
    setSubmitting(true);
    let anyAlreadySettled = false;
    try {
      const result = await runBatchAskUserSubmit(validation.plan, {
        isCancelled: () => uncertain || generation.current !== run,
        isStillPending: (reqId) => pending.current.has(reqId),
        onSubmitFailed: () => { uncertain = true; },
        respondElicitation: async () => {},
        answerQuestion: async (reqId, optionId) => {
          const ack = await remoteRpc.acpRespondPermission(sessionId, reqId, optionId, false, hostId);
          if (!ack.settled && !ack.already_settled) throw new Error(t('acp.review.uncertain'));
          if (ack.already_settled) {
            anyAlreadySettled = true;
          }
        },
      });

      if (generation.current === run && (anyAlreadySettled || result.expired > 0)) {
        onToast(t('acp.alreadySettled'));
      }
      if (result.failed > 0 && result.failedErrors.length > 0) {
        onError(t('acp.review.uncertain') + ' · ' + result.failedErrors[0]);
      }
      if (result.succeededIds.length > 0) {
        setQuestionDrafts((prev) => {
          const next = { ...prev };
          for (const id of result.succeededIds) {
            delete next[id];
          }
          return next;
        });
      }
      await onSettled();
    } catch (err) {
      onError(
        isUnsupportedHostMethodError(err)
          ? t('acp.unsupportedHostMethod')
          : normalizeCommandError(err).message,
      );
    } finally {
      running.current = false;
      setSubmitting(false);
    }
  };

  const handleCancelCurrent = async () => {
    if (isActionDisabled || running.current || !pending.current.has(currentStep.requestId)) return;
    running.current = true;
    setSubmitting(true);
    try {
      const ack = await remoteRpc.acpRespondPermission(
        sessionId,
        currentStep.requestId,
        null,
        true,
        hostId,
      );
      if (ack.already_settled) {
        onToast(t('acp.alreadySettled'));
      }
      await onSettled();
    } catch (err) {
      onError(normalizeCommandError(err).message);
    } finally {
      running.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="dock-card dock-card--ask-user"
      data-testid="acp-ask-user-card"
      data-request-id={currentStep.requestId}
    >
      <div className="ask-user__head">
        <span className="pill pill--info">
          <IconSparkles size={11} />
          <span>{t('acp.askUser.title')}</span>
        </span>
        {steps.length > 1 && (
          <span className="meta-text" data-testid="ask-user-progress">
            {t('acp.askUser.stepProgress', {
              current: activeIndex + 1,
              total: steps.length,
            })}
          </span>
        )}
      </div>

      {steps.length > 1 && (
        <div className="ask-user__steps" role="tablist">
          {progress.steps.map((st, idx) => (
            <button
              key={st.stepKey}
              type="button"
              role="tab"
              aria-selected={st.current}
              className={`ask-user__step-pill ${st.current ? 'is-current' : ''} ${
                st.state === 'answered'
                  ? 'is-answered'
                  : st.state === 'missing'
                    ? 'is-missing'
                    : ''
              }`}
              onClick={() => setActiveStepKey(st.stepKey)}
              data-testid={`ask-user-step-${idx}`}
            >
              {st.state === 'answered' ? <IconCheck size={11} /> : <span>{idx + 1}</span>}
            </button>
          ))}
        </div>
      )}

      <div className="dock-card__title">{currentStep.title}</div>
      {currentStep.promptMessage && (
        <div className="body-text">{currentStep.promptMessage}</div>
      )}
      {currentStep.description && <div className="meta-text">{currentStep.description}</div>}

      <div className="ask-user__options" role="radiogroup" aria-label={currentStep.title}>
        {options.map((opt) => {
          const selected = currentSelected === opt.optionId;
          return (
            <button
              key={opt.optionId}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`ask-user__option ${selected ? 'is-selected' : ''}`}
              disabled={isActionDisabled}
              onClick={() => handleSelectOption(currentStep.requestId, opt.optionId)}
              data-testid={`ask-user-opt-${currentStep.requestId}-${opt.optionId}`}
            >
              <span className={`ask-user__radio ${selected ? 'is-selected' : ''}`} />
              <span className="ask-user__option-label">{opt.name}</span>
            </button>
          );
        })}
      </div>

      {capabilities.canApproveStandard && (
        <div className="ask-user__footer">
          <div className="ask-user__nav">
            {steps.length > 1 && (
              <>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  disabled={submitting || activeIndex === 0}
                  onClick={() => {
                    const prev = steps[activeIndex - 1];
                    if (prev) setActiveStepKey(prev.stepKey);
                  }}
                  data-testid="ask-user-prev-btn"
                >
                  {t('acp.askUser.prev')}
                </button>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  disabled={submitting || activeIndex >= steps.length - 1}
                  onClick={() => {
                    const next = steps[activeIndex + 1];
                    if (next) setActiveStepKey(next.stepKey);
                  }}
                  data-testid="ask-user-next-btn"
                >
                  {t('acp.askUser.next')}
                </button>
              </>
            )}
            <button
              type="button"
              className="btn btn--xs btn--ghost"
              disabled={isActionDisabled}
              onClick={() => void handleCancelCurrent()}
              data-testid="ask-user-cancel-btn"
            >
              {t('acp.askUser.cancel')}
            </button>
          </div>
          <button
            type="button"
            className="btn btn--xs btn--primary"
            disabled={isActionDisabled || !progress.allAnswered}
            onClick={() => void handleSubmit()}
            data-testid="ask-user-submit-btn"
          >
            {steps.length > 1
              ? t('acp.askUser.submitAll', { count: steps.length })
              : t('acp.askUser.submit')}
          </button>
        </div>
      )}
    </div>
  );
}
