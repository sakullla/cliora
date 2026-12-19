import icon from '../../assets/tools/copilot.svg';
import type { ToolUiAdapter } from '../contract';
import { nativeSettingsEditor } from '../NativeSettingsEditor';

export const copilotUiAdapter: ToolUiAdapter = {
  id: 'copilot',
  primaryRole: 'settings',
  remoteAgent: { root: '.copilot/agents', extension: 'md' },
  icon: { light: icon, source: 'src/assets/tools/copilot.svg' },
  configuration: {
    Editor: nativeSettingsEditor({
      name: 'GitHub Copilot CLI',
      labels: {
        model: 'Default model', contextTier: 'Context window', beep: 'Beep when attention is needed',
        notifications: 'Task notifications', showReasoning: 'Show reasoning summaries',
        memory: 'Use GitHub-hosted memories',
      },
      zh: '使用 /model 查看可用模型。登录和账号切换在 Copilot 终端完成。',
      en: 'Use /model to list available models. Sign in and switch accounts in the Copilot terminal.',
    }),
  },
};
