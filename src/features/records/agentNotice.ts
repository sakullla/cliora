export type AgentNotice = { source: string; state: string; body: string };

/**
 * The readable parts of an `agent_notification`: who reports, in which state, and the Markdown it
 * brings. Null when the text holds anything else, so the caller shows the original and drops nothing.
 */
export function readAgentNotice(text: string): AgentNotice | null {
  const payload = /^\s*<([\w-]+)>([\s\S]*)<\/\1>\s*$/.exec(text)?.[2] ?? text;
  let value: unknown;
  try { value = JSON.parse(payload); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { status, ...rest } = value as Record<string, unknown>;
  const sources = Object.values(rest);
  if (sources.length > 1 || sources.some((item) => typeof item !== 'string')) return null;
  const source = (sources[0] as string | undefined) ?? '';
  if (typeof status === 'string') return { source, state: status, body: '' };
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
  const states = Object.entries(status);
  if (states.length !== 1) return null;
  const [state, body] = states[0];
  if (body !== null && typeof body !== 'string') return null;
  return { source, state, body: body ?? '' };
}
