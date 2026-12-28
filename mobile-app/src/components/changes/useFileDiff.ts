import { useCallback, useEffect, useRef, useState } from 'react';
import { reconcileDiffComments } from '@cliora/features/sessions/acp/diffCommentsModel';
import { fetchReviewSources, type DiffReviewScope } from '../../models/diffReviewHelper';
import type { AcpReviewFileDiff, AcpWorktreeFileDiff } from '../../types/companion';
import { useErrorText } from './text';

export type FileDiff = {
  path: string;
  scope: DiffReviewScope;
  worktree: AcpWorktreeFileDiff;
  review: AcpReviewFileDiff | null;
  texts: { before: string | null; after: string } | null;
};

/** The two sides of one file. A refresh keeps what is on the screen until the new content is there. */
export function useFileDiff(options: {
  sessionId: string;
  hostId?: string | null;
  path: string;
  scope: DiffReviewScope;
  commentKey: string;
  directory: string | null;
  refreshToken: number;
}) {
  const { sessionId, hostId, path, scope, commentKey, directory, refreshToken } = options;
  const errorText = useErrorText();
  const sequence = useRef(0);
  const [file, setFile] = useState<FileDiff | null>(null);
  const [failure, setFailure] = useState<{ path: string; scope: DiffReviewScope; text: string } | null>(null);

  const load = useCallback(async () => {
    const id = ++sequence.current;
    try {
      const { wt, review, texts } = await fetchReviewSources(sessionId, path, hostId, scope);
      if (sequence.current !== id) return;
      if (texts) reconcileDiffComments(commentKey, path, directory, texts.before, texts.after, scope);
      setFile({ path, scope, worktree: wt, review, texts });
      setFailure(null);
    } catch (error) {
      if (sequence.current === id) setFailure({ path, scope, text: errorText(error) });
    }
  }, [sessionId, hostId, path, scope, commentKey, directory, errorText]);

  useEffect(() => {
    void load();
    return () => { sequence.current += 1; };
  }, [load, refreshToken]);

  const isCurrent = (item: { path: string; scope: DiffReviewScope } | null) => item?.path === path && item.scope === scope;
  return {
    file: isCurrent(file) ? file : null,
    error: isCurrent(failure) ? failure!.text : null,
    load,
    retry: () => {
      setFailure(null);
      void load();
    },
  };
}
