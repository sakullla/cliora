import { useMemo, useState } from 'react';
import { activityCommandTitle, resolveSubagentOutcome } from '@cliora/features/sessions/acp/acpView';
import {
  processRichEntries,
  type ProcessRichEntry,
  type SubagentSegment,
  type TimelineSegment,
} from '@cliora/features/sessions/acp/timelineModel';
import type { AcpToolCall } from '@cliora/types/acp';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { IconChevronDown } from '../Icons';
import type { InspectedStep } from './StepDetail';
import { stepTitle } from './timelineText';
import styles from './Process.module.css';

type Inspect = (step: InspectedStep) => void;

// Opened work stays open while its row is out of the list and after the conversation is left.
const openedBySession = new Map<string, Set<string>>();

/** All work of a turn in one line: what happens now, or how much was done. A tap shows the steps. */
export function ProcessLine({
  memoryKey,
  segment,
  directory,
  onInspect,
  onBeforeToggle,
}: {
  memoryKey: string;
  segment: Extract<TimelineSegment, { kind: 'process' }>;
  directory: string;
  onInspect: Inspect;
  onBeforeToggle: () => void;
}) {
  const { t } = useMobileI18n();
  const [, redraw] = useState(0);
  const open = openedBySession.get(memoryKey)?.has(segment.id) ?? false;
  const entries = useMemo(() => processRichEntries(segment), [segment]);
  const { activity, summary } = segment;
  // A request that waits is told by the area at the bottom, not here as well.
  const live = !segment.ended && activity !== null && activity.kind !== 'waiting';

  const toggle = () => {
    onBeforeToggle();
    const opened = openedBySession.get(memoryKey) ?? new Set<string>();
    openedBySession.set(memoryKey, opened);
    if (!opened.delete(segment.id)) opened.add(segment.id);
    redraw((count) => count + 1);
  };

  let label: string;
  if (live) {
    label = activity.kind === 'running' ? activityCommandTitle(activity.title) || t('chat.processRunning')
      : activity.kind === 'thinking' ? t('acp.layer2.thinking')
        : activity.kind === 'replying' ? t('acp.layer2.replying')
          : t('chat.processRunning');
  } else {
    const steps = Math.max(1, summary.steps - (summary.waiting ?? 0) || entries.length);
    label = summary.files > 0
      ? t('chat.processDoneFiles', { steps, files: summary.files })
      : t('chat.processDone', { steps });
  }

  return (
    <div data-testid={`process-capsule-${segment.id}`}>
      <button
        type="button"
        className={styles.line}
        aria-expanded={open}
        onClick={toggle}
        data-testid={`process-toggle-${segment.id}`}
      >
        {live && <span className={styles.live} aria-hidden="true" />}
        <span className={styles.label}>{label}</span>
        {summary.failed > 0 && <span className={styles.failed}>{t('chat.processFailed', { count: summary.failed })}</span>}
        <IconChevronDown size={14} className={open ? styles.caretOpen : styles.caret} />
      </button>
      {open && (
        <div className={styles.steps} data-testid={`process-body-${segment.id}`}>
          {entries.map((entry, index) => (
            <Step key={'id' in entry ? entry.id : index} entry={entry} directory={directory} turnOpen={!segment.ended} onInspect={onInspect} />
          ))}
        </div>
      )}
    </div>
  );
}

function Step({
  entry,
  directory,
  turnOpen,
  onInspect,
}: {
  entry: ProcessRichEntry;
  directory: string;
  turnOpen: boolean;
  onInspect: Inspect;
}) {
  const { t } = useMobileI18n();
  if (entry.kind === 'tool') return <ToolLine tool={entry} directory={directory} onInspect={onInspect} />;
  if (entry.kind === 'subagent') return <SubagentLine segment={entry} turnOpen={turnOpen} onInspect={onInspect} />;
  const title = stepTitle(entry, directory, t);
  if (entry.kind === 'message') {
    return (
      <button type="button" className={styles.line} onClick={() => onInspect({ kind: 'thought', text: entry.text })}>
        <span className={styles.label}>{title}</span>
      </button>
    );
  }
  return <div className={styles.line}><span className={styles.label}>{title}</span></div>;
}

export function ToolLine({ tool, directory, onInspect }: { tool: AcpToolCall; directory: string; onInspect: Inspect }) {
  const { t } = useMobileI18n();
  const running = tool.status === 'in_progress' || tool.status === 'pending';
  return (
    <button
      type="button"
      className={styles.line}
      onClick={() => onInspect({ kind: 'tool', item: tool })}
      data-testid={`process-step-${tool.id}`}
    >
      {running && <span className={styles.live} aria-hidden="true" />}
      <span className={styles.label}>{stepTitle({ kind: 'tool', ...tool }, directory, t)}</span>
      {tool.status === 'failed' && <span className={styles.failed}>{t('acp.tool.failed')}</span>}
    </button>
  );
}

export function SubagentLine({
  segment,
  turnOpen,
  onInspect,
}: {
  segment: SubagentSegment;
  turnOpen: boolean;
  onInspect: Inspect;
}) {
  const { t } = useMobileI18n();
  const outcome = resolveSubagentOutcome(segment.item, turnOpen);
  return (
    <button
      type="button"
      className={styles.line}
      onClick={() => onInspect({ kind: 'subagent', segment })}
      data-testid={`process-subagent-${segment.id}`}
    >
      {outcome === 'running' && <span className={styles.live} aria-hidden="true" />}
      <span className={styles.label}>{t('chat.subagentLine', { title: stepTitle(segment, '', t) })}</span>
      {outcome === 'failed' && <span className={styles.failed}>{t('acp.subagent.state.failed')}</span>}
      {outcome === 'action' && <span className={styles.waiting}>{t('acp.subagent.state.action')}</span>}
    </button>
  );
}
