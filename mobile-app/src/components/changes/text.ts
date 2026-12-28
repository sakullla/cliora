import { useCallback } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { useErrorText as useCommonErrorText } from '../../i18n/errorText';
import { normalizeCommandError } from '../../lib/mobileClient';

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
  bare_repo: 'changes.reason.bare',
  git_failed: 'changes.reason.gitFailed',
  status_truncated: 'changes.reason.tooMany',
  invalid_repo_root: 'changes.reason.badRoot',
} as const;

const reasonKey = (reason: string | null | undefined) =>
  Object.hasOwn(REASONS, reason ?? '') ? REASONS[reason as keyof typeof REASONS] : null;

/** The words for a reason code of the desktop. A code itself is never shown. */
export function useReasonText() {
  const { t } = useMobileI18n();
  return useCallback((reason: string | null | undefined, of: 'file' | 'directory' = 'file') => (
    t(of === 'directory' && reason === 'not_found' ? 'changes.reason.noDirectory' : reasonKey(reason) ?? 'changes.reason.unknown')
  ), [t]);
}

/** What stays as it is however often it is read. Everything else can be put right on the desktop or pass. */
const LASTING = new Set(['not_git_repo', 'ssh_unverified', 'ssh_unsupported', 'endpoint_unsupported']);
export const canReadAgain = (reason: string | null | undefined) => !LASTING.has(reason ?? '');

export type Refusal = {
  message: string;
  /** Asking for the same thing again cannot work. */
  final: boolean;
  /** The content on the screen is not the current one. */
  outdated: boolean;
};

/** Why the desktop did not rewind or undo, and what to do next. Nothing was written in any of these cases. */
export function useRefusal() {
  const { t } = useMobileI18n();
  return useCallback((
    kind: 'hunk' | 'undo',
    { status, reason, paths = [] }: { status: string; reason?: string | null; paths?: string[] },
  ): Refusal => {
    if (status === 'turn_busy') return { message: t('changes.rewindBusy'), final: false, outdated: false };
    if (status === 'conflict') return { message: t('changes.rewindOutdated'), final: true, outdated: true };
    if (status === 'expired') return { message: t('changes.undoExpired'), final: true, outdated: true };
    if (status === 'changed_since_revert') {
      return { message: [t('changes.undoChanged'), ...paths].join('\n'), final: true, outdated: true };
    }
    const known = reasonKey(reason);
    const refused = t(kind === 'undo' ? 'changes.undoRefused' : 'changes.rewindRefused');
    return { message: `${refused}${known ? `\n${t(known)}` : ''}`, final: false, outdated: true };
  }, [t]);
}

/** The desktop refuses to rewind a whole turn with this sentence instead of a status. */
const TURN_BUSY = '当前轮次仍在运行';

export function useErrorText() {
  const { t } = useMobileI18n();
  const commonText = useCommonErrorText();
  return useCallback((failure: unknown) => {
    const error = normalizeCommandError(failure);
    if (error.code === 'forbidden_read_only') return t('changes.readOnly');
    if (error.code === 'forbidden_high_risk_locked') return t('changes.gitHighRiskLocked');
    if (error.message.includes(TURN_BUSY)) return t('changes.rewindBusy');
    return commonText(failure);
  }, [t, commonText]);
}
