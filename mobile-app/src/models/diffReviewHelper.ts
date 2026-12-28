import { remoteRpc } from '../lib/mobileClient';
import type { AcpReviewFileDiff, AcpWorktreeFileDiff } from '../types/companion';

export type DiffReviewScope = 'turn' | 'all' | 'worktree';

export const DIFF_REVIEW_SCOPES: readonly DiffReviewScope[] = ['turn', 'all', 'worktree'] as const;

/**
 * Resolve normalized `{ before, after }` diff text sources for a given review scope.
 * - For `turn`, an explicit unavailable `review` response yields `null` instead of silently
 *   falling back to the full worktree diff so callers can show the scope-specific reason.
 * - For `all` / `worktree` (or legacy hosts omitting `review`), falls back to the worktree diff
 *   when text is neither binary nor truncated.
 */
export function resolveReviewTexts(
  scope: DiffReviewScope,
  wt: Pick<AcpWorktreeFileDiff, 'isBinary' | 'truncated' | 'oldText' | 'newText'>,
  review: Pick<AcpReviewFileDiff, 'available' | 'baseText' | 'currentText'> | null,
): { before: string | null; after: string } | null {
  if (review?.available && (review.baseText != null || review.currentText != null)) {
    return { before: review.baseText ?? null, after: review.currentText ?? '' };
  }
  if (scope === 'turn' && review && !review.available) {
    return null;
  }
  if (!wt.isBinary && !wt.truncated) {
    return { before: wt.oldText, after: wt.newText };
  }
  return null;
}

/**
 * Loads a file's worktree diff and review diff for `scope` (`turn` | `all` | `worktree`) in a
 * SINGLE merged `cliora-remote-v2` RPC (`acp_get_worktree_file_diff` with `review_scope`),
 * avoiding transferring the same file content twice. Falls back transparently to a separate
 * `acp_review_file_diff` RPC only when connected to an older host/mock that omits `review_diff`.
 */
export async function fetchReviewSources(
  sessionId: string,
  path: string,
  hostId?: string | null,
  scope: DiffReviewScope = 'all',
): Promise<{
  scope: DiffReviewScope;
  wt: AcpWorktreeFileDiff;
  review: AcpReviewFileDiff | null;
  texts: { before: string | null; after: string } | null;
}> {
  const merged = await remoteRpc.acpGetWorktreeFileDiffWithReview(sessionId, path, scope, hostId);
  const wt = merged.diff;
  const review =
    merged.review_diff !== undefined
      ? (merged.review_diff ?? null)
      : await remoteRpc.acpReviewFileDiff(sessionId, scope, path, hostId).catch(() => null);

  const texts = resolveReviewTexts(scope, wt, review);
  return { scope, wt, review, texts };
}
