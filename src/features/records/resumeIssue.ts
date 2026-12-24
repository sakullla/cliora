import { extractLaunchStage, failureReason, isRemoteFailure } from '../../lib/feedback';
import type { HistoryDetail } from '../../types/history';

/**
 * Why a record cannot be continued, by its way out: `tool` is fixed on the tools page, `directory`
 * by choosing or relinking a directory, `identity` never (only a new session helps), `source` by
 * reading the log again, `remote` and `other` by trying again.
 */
export type ResumeIssueKind = 'tool' | 'directory' | 'identity' | 'source' | 'remote' | 'other';
export type ResumeIssue = { kind: ResumeIssueKind; text: string };

/** The record itself says it cannot be continued. */
export function recordIssue(detail: Pick<HistoryDetail, 'session' | 'resumeReason' | 'resumeBlock'>): ResumeIssue | null {
  if (!detail.resumeReason) return null;
  const { nativeId, stale } = detail.session;
  const kind = detail.resumeBlock === 'missing_id' || !nativeId ? 'identity'
    // The block names the cause the text describes; `stale` decides only when there is none.
    : detail.resumeBlock === 'missing_directory' ? 'directory'
    : detail.resumeBlock === 'source_unreadable' || stale ? 'source' : 'directory';
  return { kind, text: detail.resumeReason };
}

/** The launch planner refused; the structured stage decides, never the wording. */
export function planIssue(error: unknown, fallback: string): ResumeIssue {
  const stage = extractLaunchStage(error);
  const kind = stage === 'tool' || stage === 'configuration' || stage === 'skills' ? 'tool'
    // Directories of a remote host cannot be chosen or relinked from here.
    : isRemoteFailure(error) ? 'remote' : stage === 'project_directory' ? 'directory' : 'other';
  return { kind, text: failureReason(error, fallback) };
}
