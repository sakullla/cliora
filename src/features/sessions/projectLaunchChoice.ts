import type { LaunchEnvironmentSelection, LaunchMode } from '../../types/launch';
import type { WorkspaceSelection } from '../../types/workspaces';

export type ProjectLaunchChoice = { tool: string; interaction: 'acp' | 'terminal' };

// Deliberately omit permissions, credentials, endpoints and task content.
function key(host: string, workspace: string) {
  return 'cliora.launch.choice.v1.' + JSON.stringify([host, workspace]);
}

export function readProjectChoice(host: string, workspace: string): ProjectLaunchChoice | null {
  if (!workspace || workspace === '__home') return null;
  try {
    const value = JSON.parse(localStorage.getItem(key(host, workspace)) ?? 'null');
    if (typeof value?.tool === 'string' && value.tool && ['acp', 'terminal'].includes(value.interaction)) {
      return { tool: value.tool, interaction: value.interaction };
    }
  } catch { /* Storage may be disabled or the value malformed. */ }
  return null;
}

export function writeProjectChoice(host: string, workspace: string, choice: ProjectLaunchChoice | null): boolean {
  if (!workspace || workspace === '__home') return false;
  try {
    if (choice) localStorage.setItem(key(host, workspace), JSON.stringify({ tool: choice.tool, interaction: choice.interaction }));
    else localStorage.removeItem(key(host, workspace));
    return true;
  } catch { return false; }
}

const LAST_TOOL_KEY = 'cliora:workbench-last-tool';
/** The CLI the last launch from the launcher used: the next one starts there instead of the first tool. */
export function readLastLaunchTool(): string {
  try { return localStorage.getItem(LAST_TOOL_KEY) ?? ''; } catch { return ''; }
}
export function rememberLaunchTool(toolId: string) {
  try { localStorage.setItem(LAST_TOOL_KEY, toolId); } catch { /* The choice still holds for this window. */ }
}

/** What another page has already chosen for the launcher. What it leaves out follows the launcher's own defaults. */
export type LauncherPrefillRequest = {
  /** The host it belongs to; this computer when absent. */
  targetId?: string;
  projectId?: string;
  remoteProjectId?: string;
  directory?: string;
  /** The user's home folder, instead of the place used last. */
  home?: boolean;
  /** The business project member `directory` belongs to. */
  selection?: WorkspaceSelection;
  toolId?: string;
  interaction?: 'terminal' | 'acp';
  place?: 'worktree' | 'direct';
  /** The branch a new worktree starts from; the repository's default when absent. */
  base?: string;
  initialPrompt?: string;
  /** Optional environment variable groups and ephemeral inline overrides chosen in HomeComposer or another entry. */
  environment?: LaunchEnvironmentSelection;
  /** The mode the other page showed. The settings read by now may only make a start at once stricter. */
  shownMode?: LaunchMode;
  /** Start at once. The launcher stays open with everything in it when that fails. */
  submit?: boolean;
  /** Open the launcher directly in multi-CLI Compare mode (R2). */
  compare?: boolean;
};
