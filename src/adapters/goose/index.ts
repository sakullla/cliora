import type { ToolUiAdapter } from '../contract';
import { gooseIcon } from './icon';
import { nativeSettingsEditor } from '../NativeSettingsEditor';

export const gooseUiAdapter: ToolUiAdapter = {
  id: 'goose',
  primaryRole: 'settings',
  remoteAgent: { root: '.agents/agents', extension: 'md' },
  icon: gooseIcon,
  configuration: {
    Editor: nativeSettingsEditor({
      name: 'Goose',
      labels: {
        provider: 'Active provider', model: 'Provider model', GOOSE_MODE: 'Tool execution',
        GOOSE_MAX_TOKENS: 'Max tokens per response', GOOSE_MAX_TURNS: 'Maximum turns',
      },
      providerField: 'provider',
      zh: '运行 goose configure 添加供应商和凭据。模型只对当前供应商生效，环境变量可覆盖文件设置。',
      en: 'Run goose configure to add providers and credentials. The model applies to the selected provider. Environment variables override these settings.',
    }),
  },
};
