import type { McpCommitResult, McpDraft, McpDraftPreview, McpDraftTargetRequest, McpTargetResult } from '../../types/resources.ts';

/** A preview is specific to a file and account, even for two entries of the same CLI. */
function targetKey(target: Pick<McpDraftTargetRequest, 'toolId' | 'scope' | 'projectPath' | 'contextId'>) {
  return JSON.stringify([target.toolId, target.scope, target.projectPath ?? null, target.contextId ?? null]);
}

export function pendingBatchTargets(targets: McpDraftTargetRequest[], result: McpCommitResult | null) {
  const written = new Set(result?.targets.filter(target => target.status === 'written').map(targetKey));
  return targets.filter(target => !written.has(targetKey(target)));
}

export function coversBatchTargets(expected: McpDraftTargetRequest[], actual: McpTargetResult[]) {
  if (expected.length !== actual.length) return false;
  const missing = new Set(expected.map(targetKey));
  return actual.every(target => target.operation !== 'remove' && missing.delete(targetKey(target))) && missing.size === 0;
}

/** Commit only reviewed targets, using their own hashes and tokens. */
export function batchWrites(expected: McpDraftTargetRequest[], preview: McpDraftPreview, replace: boolean): McpDraftTargetRequest[] | null {
  if (!coversBatchTargets(expected, preview.targets)) return null;
  const writes: McpDraftTargetRequest[] = [];
  for (const target of preview.targets) {
    if (target.status !== 'ready' && !(replace && target.status === 'conflict')) return null;
    const request = expected.find(item => targetKey(item) === targetKey(target))!;
    writes.push({
      ...request, baselineHash: target.baselineHash, previewToken: target.previewToken,
      allowReplace: target.status === 'conflict' && replace,
    });
  }
  return writes;
}

/** Saved definitions have a new version, even if a CLI write failed. */
export function recordBatchResult(draft: McpDraft, previous: McpCommitResult | null, next: McpCommitResult) {
  const written = previous?.targets.filter(target => target.status === 'written') ?? [];
  const { id, version, inLibrary } = next.definition;
  return {
    draft: { ...draft, id, expectedVersion: version, inLibrary: inLibrary !== false },
    result: { definition: next.definition, targets: [...written, ...next.targets] },
  };
}
