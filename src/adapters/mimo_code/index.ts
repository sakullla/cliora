import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { mimoCodeIcon } from './icon';

export const mimoCodeUiAdapter: ToolUiAdapter = {
  // MiMo pastePlainText processes dropped media paths in the TUI.
  attachmentPastes: (paths) => paths.map(quoteAttachmentPath),
  remoteAgent: { root: '.mimo/agents', extension: 'md' },
  icon: mimoCodeIcon,
  id: 'mimo_code',
};
