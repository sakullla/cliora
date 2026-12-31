import type { DoctorCheckItem, DoctorFixAction, DoctorSeverity, DoctorToolFiles } from '../../../types/native';

/**
 * What the diagnostics show, from what the backend found. The backend writes its titles in Chinese, so
 * only the stable part of an id, the severity and the kind of an action choose the words here; its own
 * text stays available as the original message.
 */

export type FindingGroup = 'fix' | 'review' | 'ok';
/** `known` is the dictionary entry; without one the words come from the category and the severity. */
export type FindingText = { known: string | null; name: string };
export type FindingAction = {
  kind: 'install' | 'config' | 'recovery' | 'accounts' | 'mcp' | 'copy' | 'link';
  toolId: string | null;
  command?: string;
  url?: string;
  /** The product behind a known download page, so that two links are told apart. */
  product?: string;
};
export type Finding = {
  key: string;
  group: FindingGroup;
  severity: DoctorSeverity;
  category: string;
  toolId: string | null;
  toolName: string | null;
  text: FindingText;
  /** Every different thing the backend said under this id, the most severe first. */
  messages: { title: string; detail: string }[];
  primary: FindingAction | null;
  others: FindingAction[];
};

/** The answer for one CLI, and when its check began. */
export type CheckedItems = { items: readonly DoctorCheckItem[]; startedAt: number; files?: DoctorToolFiles | null };
/** How far the check of one CLI is, for what is said beside it. */
export type CheckStage = 'waiting' | 'checking' | 'failed' | 'stopped' | 'done';

const RANK: Record<string, number> = { error: 0, warning: 1, info: 2, ok: 3 };
const rank = (severity: string) => RANK[severity] ?? 1;

/** The entries of `tools.doctor.items`: the id without its CLI, then the severity. */
export const KNOWN_FINDINGS: Readonly<Record<string, FindingGroup>> = {
  'env_path.error': 'fix', 'env_path.ok': 'ok',
  'env_toolchain.warning': 'review', 'env_toolchain.ok': 'ok',
  'env_proxy.warning': 'review', 'env_proxy.ok': 'ok',
  'config_pending-transactions.error': 'fix',
  'install.error': 'fix', 'install.warning': 'fix', 'install.ok': 'ok',
  'dep.warning': 'fix',
  'config-context.error': 'fix', 'config-conflict.warning': 'fix', 'config-syntax.error': 'fix', 'config-perm.warning': 'review', 'config-ok.ok': 'ok',
  'acp.warning': 'fix', 'acp.ok': 'ok',
  'account-managed.warning': 'fix', 'account-managed.ok': 'ok',
  'account-native.warning': 'review', 'account-native.info': 'ok',
  'mcp-bin.warning': 'fix', 'mcp-source.warning': 'review', 'mcp-ok.ok': 'ok',
};
export const FINDING_CATEGORIES = ['environment', 'installation', 'configuration', 'acp', 'account', 'mcp'] as const;

const DOWNLOADS: Readonly<Record<string, string>> = { 'git-scm.com': 'Git', 'nodejs.org': 'Node.js' };
function productOf(url: string) {
  try { return DOWNLOADS[new URL(url).hostname]; } catch { return undefined; }
}

/** Checks of the computer itself come back with every CLI. */
const isShared = (item: DoctorCheckItem) => !item.toolId;
const keyOf = (item: DoctorCheckItem) => isShared(item) ? item.id : `${item.toolId}|${item.id}`;

function textOf(item: DoctorCheckItem): FindingText {
  const [prefix, second = '', ...rest] = item.id.split(':');
  // `env:path` names a check; in `install:codex` and `dep:codex:Git Bash` the second part is the CLI.
  const id = isShared(item) && second ? `${prefix}_${second}` : prefix;
  const known = `${id}.${item.severity}`;
  return { known: known in KNOWN_FINDINGS ? known : null, name: rest.join(':') };
}

function groupOf(text: FindingText, severity: string): FindingGroup {
  if (text.known) return KNOWN_FINDINGS[text.known];
  return severity === 'error' ? 'fix' : severity === 'ok' ? 'ok' : 'review';
}

/** What an action can really do here. One that leads nowhere is left out. */
function actionOf(action: DoctorFixAction, item: DoctorCheckItem, reachable: (toolId: string, place: 'accounts' | 'mcp' | 'config' | 'install') => boolean): FindingAction | null {
  const toolId = action.toolId || item.toolId || null;
  const open = (kind: 'install' | 'config' | 'accounts' | 'mcp'): FindingAction | null => toolId && reachable(toolId, kind) ? { kind, toolId } : null;
  const link = (): FindingAction | null => action.url && /^https?:\/\//i.test(action.url) ? { kind: 'link', toolId, url: action.url, ...(productOf(action.url) && { product: productOf(action.url) }) } : null;
  const copy = (): FindingAction | null => action.command?.trim() ? { kind: 'copy', toolId, command: action.command } : null;
  switch (action.kind) {
    case 'open_install': case 'open_acp_bridge': return open('install');
    case 'open_config': return open('config');
    case 'open_recovery': return { kind: 'recovery', toolId: null };
    case 'open_accounts': return open('accounts');
    case 'open_mcp': return open('mcp');
    case 'copy_command': return copy();
    case 'open_url': return link();
    // A kind this version does not know: use what it carries.
    default: return copy() ?? link() ?? open('config');
  }
}

const sameAction = (a: FindingAction, b: FindingAction) => a.kind === b.kind && a.toolId === b.toolId && a.command === b.command && a.url === b.url;

/**
 * One list from the answers of all CLIs. A shared check counts once; when its answers differ the most
 * severe one leads and the others stay readable behind it. `sharedSince` drops shared answers from
 * before a newer reading of the computer.
 */
export function findings(checked: Iterable<CheckedItems>, reachable: (toolId: string, place: 'accounts' | 'mcp' | 'config' | 'install') => boolean, sharedSince = 0): Finding[] {
  const merged = new Map<string, DoctorCheckItem[]>();
  for (const { items, startedAt } of checked) for (const item of items) {
    if (isShared(item) && startedAt < sharedSince) continue;
    const key = keyOf(item);
    const same = merged.get(key) ?? [];
    if (!same.some(other => other.severity === item.severity && other.title === item.title && other.detail === item.detail)) same.push(item);
    merged.set(key, same);
  }
  const list = [...merged].map(([key, items]): Finding => {
    items.sort((a, b) => rank(a.severity) - rank(b.severity));
    const item = items[0];
    const text = textOf(item);
    const group = groupOf(text, item.severity);
    const actions: FindingAction[] = [];
    // The way to fix it comes from the answers that report the problem, not from a milder one.
    for (const source of items) if (source.severity === item.severity) for (const action of source.actions ?? []) {
      const usable = actionOf(action, source, reachable);
      if (usable && !actions.some(other => sameAction(other, usable))) actions.push(usable);
    }
    // Every problem of a CLI has a page here, also when the backend names only a document or nothing.
    if (group !== 'ok' && item.toolId && !actions.some(action => action.kind !== 'copy' && action.kind !== 'link')) {
      const kind = item.category === 'installation' || item.category === 'acp' ? 'install' : 'config';
      if (reachable(item.toolId, kind)) actions.push({ kind, toolId: item.toolId });
    }
    const primary = actions.find(action => action.kind !== 'copy' && action.kind !== 'link') ?? actions[0] ?? null;
    return {
      key, group, severity: item.severity, category: item.category,
      toolId: item.toolId ?? null, toolName: item.toolName ?? null, text,
      messages: items.map(({ title, detail }) => ({ title: title ?? '', detail: detail ?? '' })),
      primary, others: actions.filter(action => action !== primary),
    };
  });
  const order: Record<FindingGroup, number> = { fix: 0, review: 1, ok: 2 };
  // A stable sort: within one severity the CLIs keep the order in which they were checked.
  return list.sort((a, b) => order[a.group] - order[b.group] || rank(a.severity) - rank(b.severity));
}
