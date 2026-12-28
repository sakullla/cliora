import { useCallback } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError } from '../../lib/mobileClient';

const REASONS = {
  not_git_repo: 'changes.reason.noRepo',
  ssh_unverified: 'changes.reason.remote',
  ssh_unsupported: 'changes.reason.remote',
  endpoint_unsupported: 'changes.reason.remote',
  git_missing: 'changes.reason.noGit',
  no_checkpoint: 'changes.reason.noCheckpoint',
  checkpoint_gc: 'changes.reason.noCheckpoint',
  outside: 'changes.reason.path',
  symlink: 'changes.reason.path',
  unsupported_path: 'changes.reason.path',
  too_large: 'changes.tooLarge',
  binary: 'changes.binary',
  not_utf8: 'changes.binary',
  not_found: 'changes.reason.missing',
} as const;

/** The words for a reason code of the desktop. An unknown code is shown, so that it can be reported. */
export function useReasonText() {
  const { t } = useMobileI18n();
  return useCallback((reason: string | null | undefined) => {
    const key = REASONS[reason as keyof typeof REASONS];
    if (key) return t(key);
    return reason ? t('changes.reason.other', { reason }) : t('changes.reason.unknown');
  }, [t]);
}

export function useErrorText() {
  const { t } = useMobileI18n();
  return useCallback((failure: unknown) => {
    const error = normalizeCommandError(failure);
    if (error.code === 'forbidden_read_only') return t('changes.readOnly');
    if (error.code === 'forbidden_high_risk_locked') return t('changes.gitHighRiskLocked');
    if (isUnsupportedHostMethodError(failure)) return t('acp.unsupportedHostMethod');
    return error.message;
  }, [t]);
}
