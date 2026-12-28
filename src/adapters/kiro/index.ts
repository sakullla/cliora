import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { kiroIcon } from './icon';

export const kiroUiAdapter: ToolUiAdapter = {
  // Kiro reads image paths from prompts; /paste reads the CLI host clipboard.
  attachmentPastes: (paths) => [paths.map(quoteAttachmentPath).join(' ')],
  icon: kiroIcon,
  id: 'kiro',
};
