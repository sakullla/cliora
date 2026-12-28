import i18n from '../../i18n';
import type { ToolUiAdapter } from '../contract';
import { cursorIcon } from './icon';

export const cursorUiAdapter: ToolUiAdapter = {
  remoteAgent: { root: '.cursor/agents', extension: 'md' },
  icon: cursorIcon,
  id: 'cursor',
  plugins: { get installLabel() { return i18n.t('tools.adapters.cursor.installLabel'); } },
};
