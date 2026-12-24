import {
  commentsToSend,
  draftReviewNotes,
  normalizeReviewPath,
  reconcileDiffComments,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import { remoteRpc } from '../lib/mobileClient';
import type { AcpReviewFileDiff, AcpWorktreeFileDiff } from '../types/companion';

/**
 * Loads a file's worktree diff and review diff in a SINGLE merged `cliora-remote-v2` RPC
 * (`acp_get_worktree_file_diff` with `review_scope: 'all'`), avoiding transferring the same
 * file content twice. Falls back transparently to a separate `acp_review_file_diff` RPC only
 * when connected to an older host/mock that omits `review_diff`.
 */
export async function fetchReviewSources(
  sessionId: string,
  path: string,
  hostId?: string | null,
): Promise<{
  wt: AcpWorktreeFileDiff;
  review: AcpReviewFileDiff | null;
  texts: { before: string | null; after: string } | null;
}> {
  const merged = await remoteRpc.acpGetWorktreeFileDiffWithReview(sessionId, path, 'all', hostId);
  const wt = merged.diff;
  const review =
    merged.review_diff !== undefined
      ? (merged.review_diff ?? null)
      : await remoteRpc.acpReviewFileDiff(sessionId, 'all', path, hostId).catch(() => null);

  const texts =
    review?.available && (review.baseText != null || review.currentText != null)
      ? { before: review.baseText ?? null, after: review.currentText ?? '' }
      : !wt.isBinary && !wt.truncated
        ? { before: wt.oldText, after: wt.newText }
        : null;
  return { wt, review, texts };
}

/** Validate the generated review paragraphs again when the composer is actually submitted. */
export async function validateReviewDraft(
  key: string,
  text: string,
  sessionId: string,
  directory?: string | null,
  hostId?: string | null,
): Promise<boolean> {
  const notes = draftReviewNotes(key, text, directory);
  if (!notes || commentsToSend(notes).length !== notes.length) return false;
  if (!notes.length) return true;
  const changes = await remoteRpc.acpGetWorktreeDiff(sessionId, hostId);
  for (const file of new Set(notes.map((note) => normalizeReviewPath(note.path, directory)))) {
    const path = changes.files.find(
      (entry) => normalizeReviewPath(entry.path, directory) === file,
    )?.path;
    if (!path) return false;
    const { texts } = await fetchReviewSources(sessionId, path, hostId);
    if (!texts) return false;
    reconcileDiffComments(key, path, directory, texts.before, texts.after);
  }
  const current = draftReviewNotes(key, text, directory);
  return Boolean(
    current && current.length === notes.length && current.every((note) => notes.includes(note)),
  );
}
