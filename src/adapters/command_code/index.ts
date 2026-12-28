import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { commandCodeIcon } from './icon';

export const commandCodeUiAdapter: ToolUiAdapter = {
  // Command Code recognizes pasted image paths and unwraps quoting.
  attachmentPastes: (paths) => paths.map(quoteAttachmentPath),
  icon: commandCodeIcon,
  id: 'command_code',
};
