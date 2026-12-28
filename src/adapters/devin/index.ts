import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { devinIcon } from './icon';

export const devinUiAdapter: ToolUiAdapter = {
  // Devin's @ file context works without reading the CLI host's clipboard.
  attachmentPastes: (paths) => [paths.map((path) => `@${quoteAttachmentPath(path)}`).join(' ')],
  remoteAgent: { root: '.devin/agents', extension: 'md' },
  icon: devinIcon,
  id: 'devin',
};
