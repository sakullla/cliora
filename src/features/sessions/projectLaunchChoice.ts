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
