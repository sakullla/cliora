import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { codebuddyIcon } from './icon';

export const codebuddyUiAdapter: ToolUiAdapter = {
  // CodeBuddy documents image paths as an alternative to clipboard paste.
  attachmentPastes: (paths) => [paths.map(quoteAttachmentPath).join(' ')],
  remoteAgent: { root: '.codebuddy/agents', extension: 'md' },
  icon: codebuddyIcon,
  id: 'codebuddy',
};
