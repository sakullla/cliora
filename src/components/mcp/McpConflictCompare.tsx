import { useTranslation } from 'react-i18next';
import { MASKED_VALUE, mcpComparisonText } from '../../lib/mcpMask';
import type { McpTargetResult } from '../../types/resources';
import { ConflictCompare } from '../configuration/ConflictCompare';

/** Shared, read-only comparison for write, distribution and removal previews. */
export function McpConflictCompare({ target, title, banner, nextLabel, busy }: {
  target: Pick<McpTargetResult, 'existing' | 'proposed'>;
  title?: string;
  banner?: string;
  nextLabel?: string;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const current = mcpComparisonText(target.existing);
  const next = mcpComparisonText(target.proposed);
  return <ConflictCompare
    title={title}
    banner={banner}
    currentContent={current}
    nextContent={next}
    format="json"
    busy={busy}
    actions={false}
    labels={{
      current: t('tools.mcp.conflictCurrent'),
      next: nextLabel ?? t('tools.mcp.conflictNext'),
      same: current.includes(MASKED_VALUE) ? t('tools.mcp.conflictMasked') : undefined,
    }}
    onUseNext={() => undefined}
    onKeepCurrent={() => undefined}
  />;
}
