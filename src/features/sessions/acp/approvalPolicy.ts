import type { AcpTimelineItem } from '../../../types/acp';

// Individual desktop approval is required for the secret broker. Check the
// whole payload before truncating any preview, including MCP's tool metadata.
const SECRET_OPERATION = /cliora[\s._-]*secret|secret[\s._-]*(?:read|exec|broker|approve|id\b|ids\b)|(?:read|use|prompt)[\s._-]*secret|--cliora-internal-secret/i;

export function needsSecretReview(item: AcpTimelineItem): boolean {
  const matches = (value?: string | null) => !!value && SECRET_OPERATION.test(value);
  if (item.kind === 'access') return matches(item.path) || matches(item.detail) || matches(item.userPath);
  if (item.kind === 'elicitation') return matches(item.message) || matches(item.url) || matches(JSON.stringify(item.requestedSchema ?? null));
  if (item.kind !== 'tool') return false;
  return matches(item.title) || matches(item.callId) || matches(item.rawInput)
    || matches(item.permission?.description) || matches(item.permission?.subject)
    || !!item.content?.some((entry) => entry.type === 'text' && matches(entry.text))
    || !!item.locations?.some((entry) => matches(entry.path))
    || !!item.permission?.options.some((option) => matches(option.name) || matches(option.optionId));
}
