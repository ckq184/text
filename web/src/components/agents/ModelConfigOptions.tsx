import { SelectContent, SelectItem } from '@/components/ui/select';
import type { useAgentProfilesStore } from '../../stores/agent-profiles';

type Store = ReturnType<typeof useAgentProfilesStore.getState>;

/** 模型配置下拉框的选项：跟随系统默认，加上每个已有配置。 */
export function ModelConfigOptions({
  modelConfigs,
  defaultModelConfigId,
}: Pick<Store, 'modelConfigs' | 'defaultModelConfigId'>) {
  return (
    <SelectContent>
      <SelectItem value="inherit">
        跟随系统默认
        {defaultModelConfigId
          ? `（${modelConfigs.find((item) => item.id === defaultModelConfigId)?.name ?? '当前默认'}）`
          : '（尚未配置）'}
      </SelectItem>
      {modelConfigs.map((model) => (
        <SelectItem key={model.id} value={model.id}>
          {model.name}
          {model.anthropic_model ? ` · ${model.anthropic_model}` : ''}
          {!model.enabled ? '（仅显式使用）' : ''}
        </SelectItem>
      ))}
    </SelectContent>
  );
}
