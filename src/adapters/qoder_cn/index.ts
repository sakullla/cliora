import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { qoderCnIcon } from './icon';
import { QoderConfigurationEditor } from './ConfigurationEditor';

export const qoderCnUiAdapter: ToolUiAdapter = {
  // Qoder file mentions attach image files without its Alt+V clipboard shortcut.
  attachmentPastes: (paths) => [paths.map((path) => `@${quoteAttachmentPath(path)}`).join(' ')],
  icon: qoderCnIcon,
  id: 'qoder_cn',
  configuration: { Editor: QoderConfigurationEditor },
};
