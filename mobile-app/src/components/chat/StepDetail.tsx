import { useCallback, useEffect, useState } from 'react';
import { activityCommandTitle, displayPath } from '@cliora/features/sessions/acp/acpView';
import { subagentTitle } from '@cliora/features/sessions/acp/subagentGroupModel';
import type { SubagentSegment } from '@cliora/features/sessions/acp/timelineModel';
import type { AcpSessionSnapshot, AcpSubagentHistory, AcpToolCall } from '@cliora/types/acp';
import { useErrorText } from '../../i18n/errorText';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, remoteRpc } from '../../lib/mobileClient';
import { commandOf, inputCut } from '../../models/approvalModel';
import type { CapabilitySet } from '../../models/companionModels';
import { MarkdownProse } from '../MarkdownProse';
import { Button } from '../ui';
import { DiffBlock } from './DiffBlock';
import { LazyMediaImage, type MediaPreviewPayload } from './LazyMediaImage';
import styles from './Detail.module.css';

export type InspectedStep =
  | { kind: 'tool'; item: AcpToolCall }
  | { kind: 'thought'; text: string }
  | { kind: 'subagent'; segment: SubagentSegment };

type StepDetailProps = {
  step: InspectedStep;
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  connected: boolean;
  capabilities?: CapabilitySet;
  onActionDone?: () => Promise<unknown> | void;
  onPreview: (media: MediaPreviewPayload) => void;
  onToast: (message: string) => void;
};

/** The text of a step can be selected and quoted like a reply. */
export function StepDetail(props: StepDetailProps) {
  return (
    <div className={styles.selectable} data-selection-area="step" data-quotable>
      <StepContent {...props} />
    </div>
  );
}

function StepContent({
  step,
  hostId,
  snapshot,
  connected,
  capabilities,
  onActionDone,
  onPreview,
  onToast,
}: StepDetailProps) {
  if (step.kind === 'thought') return <MarkdownProse text={step.text} onToast={onToast} />;
  if (step.kind === 'subagent') {
    return (
      <SubagentDetail
        segment={step.segment}
        hostId={hostId}
        sessionId={snapshot.id}
        connected={connected}
        capabilities={capabilities}
        onActionDone={onActionDone}
        onToast={onToast}
      />
    );
  }
  return (
    <ToolDetail
      tool={step.item}
      hostId={hostId}
      snapshot={snapshot}
      capabilities={capabilities}
      onActionDone={onActionDone}
      onPreview={onPreview}
      onToast={onToast}
    />
  );
}

/** Command, output and changes in their own form. The JSON the CLI sent opens on request only. */
function ToolDetail({
  tool,
  hostId,
  snapshot,
  capabilities,
  onActionDone,
  onPreview,
  onToast,
}: {
  tool: AcpToolCall;
  hostId: string | null;
  snapshot: AcpSessionSnapshot;
  capabilities?: CapabilitySet;
  onActionDone?: () => Promise<unknown> | void;
  onPreview: (media: MediaPreviewPayload) => void;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [raw, setRaw] = useState(false);
  const [acting, setActing] = useState(false);
  const canWrite = Boolean(capabilities?.canWriteSession);
  const command = commandOf(tool);
  const title = tool.title || tool.callId;
  const places = (tool.locations ?? [])
    .map((place) => `${displayPath(snapshot.directory, place.path)}${place.line != null ? `:${place.line}` : ''}`)
    .filter((place) => !title.includes(place.replace(/:\d+$/, '')));
  const state =
    tool.status === 'failed' ? t('acp.tool.failed')
      : tool.status === 'cancelled' ? t('acp.tool.cancelled')
        : tool.status === 'paused' ? t('acp.tool.paused')
          : tool.status === 'in_progress' ? t('acp.tool.in_progress')
            : null;
  const canCancelTool = canWrite
    && (tool.status === 'pending' || tool.status === 'in_progress')
    && Boolean(tool.capabilities?.includes('cancel'));

  const runAction = async (action: () => Promise<unknown>, doneMessage: string) => {
    if (acting) return;
    setActing(true);
    try {
      await action();
      await onActionDone?.();
      onToast(doneMessage);
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setActing(false);
    }
  };

  return (
    <div className={styles.stack}>
      {(!command || activityCommandTitle(title) !== command) && <div className={styles.name}>{title}</div>}
      {state && <div className={`${styles.meta} ${tool.status === 'failed' ? styles.failed : ''}`}>{state}</div>}
      {places.length > 0 && <div className={styles.meta}>{places.join('\n')}</div>}
      {command && <pre className={styles.output}>{command}</pre>}
      {canCancelTool && (
        <div>
          <Button
            variant="secondary"
            disabled={acting}
            onClick={() => void runAction(
              () => remoteRpc.acpCancelWorkItem(snapshot.id, 'tool', tool.callId, tool.subagent ?? null, hostId),
              t('chat.step.workItemCancelled'),
            )}
            data-testid="step-cancel-tool-btn"
          >
            {t('chat.step.cancelWorkItem')}
          </Button>
        </div>
      )}

      {(tool.content ?? []).map((part, index) => {
        switch (part.type) {
          case 'text':
            return (
              <div key={index}>
                <pre className={styles.output}>{part.text}</pre>
                {part.truncated && <p className={styles.note}>{t('approval.contentCut')}</p>}
              </div>
            );
          case 'diff':
            return <DiffBlock key={index} file={part} path={displayPath(snapshot.directory, part.path)} />;
          case 'terminal': {
            const terminal = snapshot.terminals?.find((item) => item.terminalId === part.terminalId);
            const exit = terminal?.exitStatus;
            const running = Boolean(terminal && !exit && !terminal.released);
            const canKillTerminal = canWrite && running && !terminal?.agentOwned;
            const canCancelTerminal = canWrite && running && Boolean(terminal?.agentOwned) && Boolean(terminal?.cancel);
            return (
              <div key={index} data-testid="tool-detail-terminal">
                {terminal && terminal.command !== command && <pre className={styles.output}>$ {terminal.command}</pre>}
                {terminal?.output && <pre className={styles.output}>{terminal.output}</pre>}
                {!exit ? (
                  <p className={styles.note}>{terminal ? t('acp.tool.in_progress') : t('acp.tool.terminalOmitted')}</p>
                ) : exit.exitCode ? (
                  <p className={`${styles.note} ${styles.failed}`}>{t('acp.tool.terminalExit', { code: exit.exitCode })}</p>
                ) : exit.signal ? (
                  <p className={styles.note}>{t('acp.tool.terminalSignal', { signal: exit.signal })}</p>
                ) : null}
                {canKillTerminal && terminal && (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={acting}
                      onClick={() => void runAction(
                        () => remoteRpc.acpKillTerminal(snapshot.id, terminal.terminalId, hostId),
                        t('chat.step.terminalKilled'),
                      )}
                      data-testid={`step-kill-terminal-${terminal.terminalId}`}
                    >
                      {t('chat.step.killTerminal')}
                    </Button>
                  </div>
                )}
                {canCancelTerminal && terminal && (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={acting}
                      onClick={() => void runAction(
                        () => remoteRpc.acpCancelWorkItem(
                          snapshot.id,
                          'terminal',
                          terminal.terminalId,
                          terminal.subagent ?? tool.subagent ?? null,
                          hostId,
                        ),
                        t('chat.step.workItemCancelled'),
                      )}
                      data-testid={`step-cancel-terminal-${terminal.terminalId}`}
                    >
                      {t('chat.step.cancelCommand')}
                    </Button>
                  </div>
                )}
              </div>
            );
          }
          case 'image':
            return part.mediaId ? (
              <LazyMediaImage
                key={index}
                hostId={hostId}
                sessionId={snapshot.id}
                mediaId={part.mediaId}
                mimeType={part.mimeType}
                onPreview={onPreview}
              />
            ) : null;
          case 'session':
            return <p key={index} className={styles.meta}>{t('acp.tool.sessionRef', { id: part.sessionId })}</p>;
          default:
            return null;
        }
      })}

      {tool.output?.text && (
        <pre className={`${styles.output} ${tool.output.error ? styles.failed : ''}`}>{tool.output.text}</pre>
      )}
      {tool.rawInput && (raw ? (
        <div>
          <pre className={styles.output} data-testid="step-raw-input">{prettyJson(tool.rawInput)}</pre>
          {inputCut(tool.rawInput) && <p className={styles.note}>{t('approval.contentCut')}</p>}
        </div>
      ) : (
        <div>
          <button type="button" className={styles.textButton} onClick={() => setRaw(true)} data-testid="step-raw-toggle">
            {t('chat.showRaw')}
          </button>
        </div>
      ))}
    </div>
  );
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function SubagentDetail({
  segment,
  hostId,
  sessionId,
  connected,
  capabilities,
  onActionDone,
  onToast,
}: {
  segment: SubagentSegment;
  hostId: string | null;
  sessionId: string;
  connected: boolean;
  capabilities?: CapabilitySet;
  onActionDone?: () => Promise<unknown> | void;
  onToast: (message: string) => void;
}) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const { item } = segment;
  const childId = item.referenceSessionId || item.sessionId;
  const [history, setHistory] = useState<AcpSubagentHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canCancelSubagent = Boolean(capabilities?.canWriteSession)
    && Boolean(item.capabilities?.includes('cancel'))
    && item.state !== 'completed'
    && item.state !== 'failed'
    && item.state !== 'cancelled'
    && item.state !== 'closed';

  const cancelSubagent = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await remoteRpc.acpCancelWorkItem(sessionId, 'session', item.sessionId, item.parent ?? null, hostId);
      await onActionDone?.();
      onToast(t('chat.step.workItemCancelled'));
    } catch (failure) {
      onToast(errorText(failure));
    } finally {
      setCancelling(false);
    }
  };

  const load = useCallback(async (offset: number) => {
    if (!childId) return;
    if (!connected) {
      setError(t('chat.subagentFailed'));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const page = await remoteRpc.acpSubagentHistory(sessionId, childId, { offset, limit: 50, hostId }, hostId);
      setError(page.error ?? null);
      setHistory((before) => (offset > 0 && before ? { ...page, items: [...before.items, ...page.items] } : page));
    } catch (failure) {
      setError(isUnsupportedHostMethodError(failure)
        ? t('acp.subagent.historyUnsupported')
        : errorText(failure) || t('chat.subagentFailed'));
    } finally {
      setLoading(false);
    }
  }, [childId, connected, hostId, sessionId, t]);

  useEffect(() => {
    void load(0);
  }, [load]);

  const title = subagentTitle(segment) || item.title || item.sessionId;
  const facts = [item.role, item.agentType, item.model].filter((fact) => fact && !title.includes(fact));
  const items = history?.items ?? [];
  return (
    <div className={styles.stack}>
      <div>
        <div className={styles.name}>{title}</div>
        {facts.length > 0 && <div className={styles.meta}>{facts.join(' · ')}</div>}
      </div>
      {canCancelSubagent && (
        <div>
          <Button
            variant="secondary"
            disabled={cancelling}
            onClick={() => void cancelSubagent()}
            data-testid="step-cancel-subagent-btn"
          >
            {t('chat.step.cancelWorkItem')}
          </Button>
        </div>
      )}
      {item.description && item.description !== title && <div className={styles.prose}>{item.description}</div>}
      {item.summary && <MarkdownProse text={item.summary} onToast={onToast} />}
      <section data-testid="subagent-history-list">
        <div className={styles.headingRow}>
          <h3 className={styles.heading}>{t('acp.subagent.transcriptHeading')}</h3>
          <button
            type="button"
            className={styles.textButton}
            disabled={loading}
            onClick={() => void load(0)}
            data-testid="subagent-history-reload-btn"
          >
            {error ? t('common.retry') : t('common.refresh')}
          </button>
        </div>
        {error && <p className={`${styles.meta} ${styles.failed}`} role="alert">{error}</p>}
        {items.length === 0 && !error && (
          <p className={styles.meta}>{loading ? t('chat.subagentLoading') : t('chat.subagentEmpty')}</p>
        )}
        {items.map((entry, index) => {
          if (entry.kind === 'message' && entry.text.trim()) {
            return (
              <div key={entry.id || index} className={styles.entry}>
                <MarkdownProse text={entry.text} onToast={onToast} />
              </div>
            );
          }
          if (entry.kind === 'tool') {
            return (
              <div key={entry.id || index} className={styles.entry}>
                <div className={`${styles.meta} ${entry.status === 'failed' ? styles.failed : ''}`}>{entry.title || entry.callId}</div>
                {entry.output?.text && <pre className={styles.output}>{entry.output.text}</pre>}
              </div>
            );
          }
          if (entry.kind === 'notice' && entry.text.trim()) {
            return <div key={entry.id || index} className={`${styles.entry} ${styles.meta}`}>{entry.text}</div>;
          }
          return null;
        })}
        {history?.truncated && <p className={styles.note}>{t('acp.subagent.historyTruncated')}</p>}
        {history?.nextOffset != null && (
          <button
            type="button"
            className={styles.textButton}
            disabled={loading}
            onClick={() => void load(history.nextOffset ?? 0)}
            data-testid="subagent-history-more-btn"
          >
            {t('acp.subagent.historyLoadMoreCount', { loaded: items.length, total: history.totalItems })}
          </button>
        )}
      </section>
    </div>
  );
}
