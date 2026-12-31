import type { AccountState } from '../../types/accounts';
import type { RegisteredToolWorkspace } from '../../types/native';

/** What the page read about one CLI that a person has to settle, the one that stops the most first. */
export type ToolProblem = 'missing' | 'recovery' | 'context' | 'dependency';
export type UsabilityProblem = ToolProblem | 'rebind' | 'account' | 'auth' | 'spent';
/** The state of the account the configuration in use signs in with; `none` when it uses no account. */
export type BoundAccount = 'none' | 'reading' | 'failed' | 'gone' | AccountState;
export type Usability =
  | { state: 'usable' }
  /** Nothing is known to be wrong, but the account or the quota has not answered. */
  | { state: 'unconfirmed'; reason: Exclude<BoundAccount, 'none' | 'signed_in'> | 'quota' }
  | { state: 'problem'; problem: UsabilityProblem; more: number };

type Read = Pick<RegisteredToolWorkspace, 'probe' | 'nativeContextError' | 'recoveryNeeded'>;

/** The diagnostics button and the line about the configuration in use read this one list, so they cannot disagree. */
export function toolProblems({ probe, nativeContextError, recoveryNeeded }: Read): ToolProblem[] {
  const selected = probe.installations.find(item => item.path === probe.selectedPath);
  const found: ToolProblem[] = [];
  if (selected?.status !== 'available') found.push('missing');
  if (recoveryNeeded?.length) found.push('recovery');
  if (nativeContextError) found.push('context');
  if ((probe.dependencies ?? []).some(item => item.status !== 'found')) found.push('dependency');
  return found;
}

/** Something about this CLI needs a person: its files, its record or what it depends on. */
export function toolNeedsAttention(workspace: Pick<RegisteredToolWorkspace, 'probe' | 'appliedFileState' | 'nativeContextError' | 'recoveryNeeded'>) {
  return workspace.appliedFileState === 'changed' || toolProblems(workspace).length > 0;
}

/** What stops the use first. A missing dependency breaks a part of the CLI, so it comes last. */
const ORDER: readonly UsabilityProblem[] = ['missing', 'recovery', 'rebind', 'context', 'account', 'auth', 'spent', 'dependency'];

/** Only the account of the configuration in use counts; another expired one changes nothing here. */
export function boundAccount(accountId: string | null, read: { accounts: readonly { id: string; state: AccountState }[]; loading: boolean; error: string }): BoundAccount {
  if (!accountId) return 'none';
  if (read.error) return 'failed';
  const account = read.accounts.find(item => item.id === accountId);
  return account ? account.state : read.loading ? 'reading' : 'gone';
}

/**
 * Whether the configuration in use can work, as far as this page knows; no request is made. A version
 * that Cliora cannot write only limits editing, so `nativeWrites` is no part of it.
 */
export function currentUsability({ tool, rebind, account, quotaReading, quotaAuth, quotaSpent }: {
  tool: Read;
  rebind: boolean;
  account: BoundAccount;
  /** The first reading of the saved quotas is still on its way. */
  quotaReading: boolean;
  /** The site refused the sign-in of a quota query of this configuration. */
  quotaAuth: boolean;
  quotaSpent: boolean;
}): Usability {
  const found = new Set<UsabilityProblem>(toolProblems(tool));
  if (rebind) found.add('rebind');
  if (account === 'expired' || account === 'error' || account === 'signed_out') found.add('account');
  if (quotaAuth) found.add('auth');
  if (quotaSpent) found.add('spent');
  // One cause is one problem: without its account the context cannot be entered and the quota cannot be read.
  if (found.has('rebind')) found.delete('context');
  if (found.has('account')) found.delete('auth');
  const [problem] = ORDER.filter(item => found.has(item));
  if (problem) return { state: 'problem', problem, more: found.size - 1 };
  if (account !== 'none' && account !== 'signed_in') return { state: 'unconfirmed', reason: account };
  return quotaReading ? { state: 'unconfirmed', reason: 'quota' } : { state: 'usable' };
}
