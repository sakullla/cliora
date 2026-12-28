import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { clineIcon } from './icon';

export const clineUiAdapter: ToolUiAdapter = {
  // Cline resolves image @mentions into prompt attachments.
  attachmentPastes: (paths) => [paths.map((path) => `@${quoteAttachmentPath(path)}`).join(' ')],
  icon: clineIcon,
  id: 'cline',
};
