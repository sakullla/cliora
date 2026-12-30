import {
  activityCommandTitle,
  displayPath,
  visibleMessageText,
} from '@cliora/features/sessions/acp/acpView';
import { processRichEntries, type ProcessRichEntry, type TimelineSegment } from '@cliora/features/sessions/acp/timelineModel';
import { subagentTitle } from '@cliora/features/sessions/acp/subagentGroupModel';
import type { useMobileI18n } from '../../i18n/mobileI18n';

export type Translate = ReturnType<typeof useMobileI18n>['t'];

/** One step of the work as one line. */
export function stepTitle(entry: ProcessRichEntry, directory: string, t: Translate): string {
  switch (entry.kind) {
    case 'tool': {
      const raw = (entry.title || entry.callId || '').trim();
      if (entry.toolKind === 'execute') return activityCommandTitle(raw) || raw;
      const path = entry.locations?.length ? displayPath(directory, entry.locations[0].path) : '';
      if (path && !raw.includes(path)) return raw ? `${raw} · ${path}` : path;
      return raw || t('chat.step');
    }
    case 'message':
      return visibleMessageText(entry).trim().split('\n')[0]?.slice(0, 72)
        || (entry.role === 'thought' ? t('chat.step.thought') : t('chat.step'));
    case 'subagent':
      return subagentTitle(entry) || entry.item.title || t('chat.step.subagent');
    case 'notice':
      return entry.text;
    case 'compaction':
      return t(entry.status === 'completed' ? 'acp.compaction.completed'
        : entry.status === 'failed' ? 'acp.compaction.failed' : 'acp.compaction.running');
    case 'access':
      return displayPath(directory, entry.path);
    case 'elicitation':
      return entry.message || t('chat.step.question');
  }
}

/** Search the same title and output that a step can show in the conversation. */
export function stepSearchText(entry: ProcessRichEntry, directory: string, t: Translate) {
  const title = stepTitle(entry, directory, t);
  if (entry.kind === 'tool') return [title, entry.output?.text, ...(entry.content ?? [])
    .map(part => part.type === 'text' ? part.text : part.type === 'diff' ? part.path : '')].filter(Boolean).join('\n');
  if (entry.kind === 'message') return visibleMessageText(entry) || title;
  return title;
}

/** What the search inside a conversation looks at. */
export function segmentSearchText(segment: TimelineSegment, directory: string, t: Translate): string {
  switch (segment.kind) {
    case 'item': {
      const { item } = segment;
      if (item.kind === 'message') return visibleMessageText(item);
      if (item.kind === 'notice') return item.text;
      if (item.kind === 'compaction') return item.summary || '';
      if (item.kind !== 'tool') return '';
      return [
        stepTitle(item, directory, t),
        item.rawInput ?? '',
        item.output?.text ?? '',
        ...(item.content ?? []).map((part) =>
          part.type === 'text' ? part.text : part.type === 'diff' ? `${part.path} ${part.newText}` : ''),
      ].join('\n');
    }
    case 'startup':
      return segment.items.map(visibleMessageText).join('\n');
    case 'process':
      return processRichEntries(segment)
        .map(entry => stepSearchText(entry, directory, t))
        .join('\n');
    case 'subagent':
      return [subagentTitle(segment), segment.item.title, segment.item.description, segment.item.summary]
        .filter(Boolean).join('\n');
    case 'subagentGroup':
      return segment.subagents
        .map((one) => `${subagentTitle(one)} ${one.item.title ?? ''} ${one.item.summary ?? ''}`)
        .join('\n');
    case 'toolGroup':
      return segment.items.map((item) => stepTitle(item, directory, t)).join('\n');
  }
}

/** Stays the same while the row grows and while older rows arrive above it. */
export function segmentKey(segment: TimelineSegment | undefined): string {
  if (!segment) return '';
  return segment.kind === 'item' ? segment.item.id : segment.id;
}
