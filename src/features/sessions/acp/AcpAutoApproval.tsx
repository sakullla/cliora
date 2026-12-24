import { createContext, memo, useId, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpNotice, AcpPermissionProfile, AcpRuleBasis, AcpToolKind } from '../../../types/acp';
import { AcpCopyButton } from './AcpCopyButton';
import { useViewMemory } from './acpRenderCache';
import { toolKindView } from './acpView';
import { renderRuns } from './AcpToolBody';
import { parseAutoApprovalNotice } from './timelineModel';
import styles from './acp.module.css';

/**
 * The running conversation's auto-approval & tiered permission profile controls (ADR-9, R14).
 * Keeps `enabled` / `toggle` for quick Auto-YOLO toggling alongside `profile` / `setProfile`
 * for the 3-tier `Manual` / `Workspace Safe` / `Auto-YOLO` selector.
 */
export type AcpAutoApproveControl = {
  enabled: boolean;
  busy: boolean;
  toggle: (enabled: boolean) => Promise<void>;
  profile?: AcpPermissionProfile;
  locked?: boolean;
  canAutoYolo?: boolean;
  setProfile?: (profile: AcpPermissionProfile) => Promise<void>;
};

export const AcpAutoApproveContext = createContext<AcpAutoApproveControl | null>(null);

/** How a rule's scope reads: the command prefix it allows, or the kind of action. */
export function ruleScopeText(t: TFunction, rule: Pick<AcpRuleBasis, 'toolKind' | 'commandPrefix' | 'label'>): string {
  if (rule.commandPrefix) return t('sessions.acpRuleScopeCommand', { prefix: rule.commandPrefix });
  const kind = t(toolKindView(rule.toolKind as AcpToolKind).key);
  return t('sessions.acpRuleScopeKind', { kind });
}

/**
 * Quiet, single-line audit row for a host `yolo_allowed`, `profile_allowed`, or
 * `rule_allowed` notice.
 *
 * Replaces the old multi-line amber warning wall with a structured 1-line row
 * (muted shield badge + single-line truncated command/action + subtle decision
 * pill). Long or multi-line actions expand on click into a bounded, copyable
 * detail panel; search hits or locate actions open it automatically. A request a
 * saved rule or tiered permission profile allowed always expands and states its basis.
 */
export const AcpAutoApproval = memo(function AcpAutoApproval({
  item,
  embedded = false,
  forceOpen = false,
  locateNonce = 0,
  searchQuery = '',
  searchCase = false,
  findActive = false,
  located = false,
}: {
  item: AcpNotice;
  /** True inside `AcpProcess` so the row aligns quietly with step rows. */
  embedded?: boolean;
  forceOpen?: boolean;
  locateNonce?: number;
  searchQuery?: string;
  searchCase?: boolean;
  findActive?: boolean;
  located?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const parsed = useMemo(() => parseAutoApprovalNotice(item.text), [item.text]);
  const rule = item.rule ?? null;
  const profileBasis = item.profile ?? null;
  const expandable = parsed.expandable || !!rule || !!profileBasis;
  const [override, setOverride] = useViewMemory<boolean | null>(`auto:${item.id}`, null);
  const shouldOpen = forceOpen || findActive || located;
  const forceKey = shouldOpen ? `open:${locateNonce}:${findActive ? 1 : 0}` : '';
  const [prevForceKey, setPrevForceKey] = useState('');
  if (forceKey !== prevForceKey) {
    setPrevForceKey(forceKey);
    if (shouldOpen && expandable) setOverride(true);
  }
  const open = expandable && (override ?? false);
  const badgeLabel = rule
    ? t('sessions.acpRuleAllowedBadge')
    : item.code === 'profile_allowed' || profileBasis?.profile === 'workspace_safe'
      ? t('sessions.acpProfileAllowedBadge')
      : parsed.label || t('sessions.acpAutoAllowedBadge');
  const findState = findActive ? 'active' : undefined;

  const rowContent = <>
    {expandable && <Icon name="chevronRight" size={10} className={`${styles.disclosure} ${styles.autoApproveChevron}`} />}
    <span className={styles.autoApproveBadge} data-profile={profileBasis?.profile}>
      <Icon name="shield" size={11} />
      <span>{badgeLabel}</span>
      {parsed.separator && <span className={styles.srOnly}>{parsed.separator}</span>}
    </span>
    {parsed.compact && <span className={styles.autoApproveSubject} title={parsed.compact}>
      {renderRuns(parsed.compact, searchQuery, searchCase)}
    </span>}
    {parsed.option && <span className={styles.autoApproveOption}>
      {renderRuns(parsed.option, searchQuery, searchCase)}
    </span>}
  </>;

  return <div
    className={styles.autoApprove}
    data-item-id={item.id}
    data-step={embedded ? 'notice' : undefined}
    data-level={item.level}
    data-code={item.code || undefined}
    data-auto-approve=""
    data-rule-id={rule?.ruleId}
    data-profile-reason={profileBasis?.reasonCode}
    data-embedded={embedded || undefined}
    data-expandable={expandable || undefined}
    data-open={open || undefined}
    data-find-hit={findState}
    data-located={located || undefined}
  >
    {expandable
      ? <button
        type="button"
        className={styles.autoApproveRow}
        aria-expanded={open}
        aria-controls={bodyId}
        title={open ? t('sessions.acpAutoAllowedCollapse') : t('sessions.acpAutoAllowedExpand')}
        onClick={() => setOverride(!open)}
      >
        {rowContent}
      </button>
      : <div className={styles.autoApproveRow}>{rowContent}</div>}
    {open && <div id={bodyId} className={styles.autoApproveBody} data-auto-approve-body="">
      {rule && <p className={styles.autoApproveBasis} data-auto-approve-basis="">
        {t('sessions.acpRuleAllowedBasis', { scope: ruleScopeText(t, rule) })}
      </p>}
      {!rule && profileBasis && <p className={styles.autoApproveBasis} data-auto-approve-basis="" data-profile-basis={profileBasis.reasonCode}>
        {t('sessions.acpProfileAllowedBasis', { summary: profileBasis.summary })}
      </p>}
      <pre className={styles.autoApprovePre}>{renderRuns(parsed.subject, searchQuery, searchCase)}</pre>
      <AcpCopyButton text={parsed.subject} label={t('sessions.acpAutoAllowedCopy')} className={styles.autoApproveCopy} />
    </div>}
  </div>;
});
