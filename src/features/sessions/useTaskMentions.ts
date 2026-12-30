import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import type { AcpFileList, AcpWorktreeChanges } from '../../types/acp';
import type { PromptContext, PromptSummary } from '../../types/prompts';
import { usePromptQuery } from '../prompts/usePromptQuery';

export type TaskMention =
  | { kind: 'file'; key: string; path: string }
  | { kind: 'git'; key: string; changes: AcpWorktreeChanges }
  | { kind: 'prompt'; key: string; prompt: PromptSummary };

type ReadResult<T> = { request: () => Promise<T>; data: T | null };

/** Only a response for this exact read can be shown, including on the render before
 * effect cleanup. Closing the list or returning to the same folder starts a new read. */
function useFolderRead<T>(request: (() => Promise<T>) | null, delay: number) {
  const [response, setResponse] = useState<ReadResult<T> | null>(null);
  useEffect(() => {
    if (!request) {
      setResponse(null);
      return;
    }
    let current = true;
    const timer = window.setTimeout(() => {
      void request().then(data => {
        if (current) setResponse({ request, data });
      }, () => {
        if (current) setResponse({ request, data: null });
      });
    }, delay);
    return () => { current = false; window.clearTimeout(timer); };
  }, [request, delay]);
  const matching = request && response?.request === request;
  return {
    pending: !!request && !matching,
    failed: matching && !response.data,
    data: matching ? response.data : null,
  };
}

/** Directory lookups stay local. A remote host offers only its own scoped prompts. */
export function useTaskMentions(directory: string | null, query: string | null, context: PromptContext | null, includeChanges: boolean, source: string) {
  const { t } = useTranslation();
  const [retry, setRetry] = useState(0);
  const enabled = nativeAvailable && query !== null;
  const term = query ?? '';
  const folder = enabled ? directory : null;
  const git = !!folder && includeChanges && ['git', 'diff', 'changes', '变更'].some(keyword => keyword.includes(term.toLowerCase()));
  const files = useFolderRead(useMemo(() => !folder ? null : async () => {
    const result: AcpFileList = await native.workspaceListFiles(folder, term, 20);
    if (!Array.isArray(result?.files)) throw new Error();
    return result;
  }, [folder, term, retry]), 90);
  const changes = useFolderRead(useMemo(() => !git || !folder ? null : async () => {
    const result = await native.workspaceGitChanges(folder);
    if (!result || result.reason === 'read_failed' || !Array.isArray(result.files)) throw new Error();
    return result;
  }, [folder, git, retry]), 0);
  const prompts = usePromptQuery(context ?? { targetId: null }, { search: term, limit: 5, offset: 0 }, enabled && !!context, source);

  const items: TaskMention[] = [];
  const gitData = changes.data;
  if (gitData?.available && gitData.files.length) items.push({ kind: 'git', key: 'git', changes: gitData });
  for (const path of files.data?.files ?? []) items.push({ kind: 'file', key: `file:${path}`, path });
  // A stale page may belong to an earlier search. Suggestions must match the exact query.
  if (enabled && context && prompts.loaded && !prompts.error) {
    for (const prompt of prompts.page.items) items.push({ kind: 'prompt', key: `prompt:${prompt.id}`, prompt });
  }
  const error = files.failed ? t('sessions.launcherMentionFilesFailed')
    : changes.failed ? t('sessions.launcherMentionGitFailed')
    : enabled && context && !prompts.loading && prompts.error ? t('prompts.readFailed') : '';
  const loading = files.pending ? t('sessions.launcherMentionFilesLoading')
    : changes.pending ? t('sessions.launcherMentionGitLoading')
    : prompts.loading ? t('prompts.loading') : '';
  const empty = gitData?.available && query && !gitData.files.length ? t('sessions.launcherMentionGitEmpty')
    : folder ? t('sessions.launcherMentionFilesEmpty') : t('prompts.noMatches');
  return {
    items, loading, error, empty, pendingFolder: files.pending || changes.pending,
    reload() {
      if (files.failed || changes.failed) setRetry(n => n + 1);
      if (prompts.error) prompts.reload();
    },
  };
}
