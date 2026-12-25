import { Badge } from '@/components/ui/badge';
import {
  PolicyResourcePicker,
  type PolicyResourceOption,
} from './PolicyResourcePicker';
import type {
  RuntimePolicyMode,
  SkillSourcePolicy,
} from '@/utils/agent-runtime-policy';

interface AgentSkillsPolicyEditorProps {
  managedPolicy: SkillSourcePolicy;
  onManagedModeChange: (mode: RuntimePolicyMode) => void;
  onManagedIdsChange: (ids: string[]) => void;
  managedOptions: PolicyResourceOption[];
  loading?: boolean;
  error?: string | null;
  managedError?: string | null;
}

export function AgentSkillsPolicyEditor({
  managedPolicy,
  onManagedModeChange,
  onManagedIdsChange,
  managedOptions,
  loading,
  error,
  managedError,
}: AgentSkillsPolicyEditorProps) {
  return (
    <div className="space-y-6">
      <SkillSourceSection
        title="CKQClaw Skills"
        description="控制 CKQClaw 为这个智能体附加的用户级 Skills；系统内置 Skills 始终生效。"
      >
        <PolicyModeCards
          label="CKQClaw Skills 使用方式"
          value={managedPolicy.mode}
          onChange={onManagedModeChange}
          options={[
            {
              value: 'inherit',
              label: '全部已启用',
              description: '自动使用当前已启用的全部用户 Skills。',
            },
            {
              value: 'custom',
              label: '选择部分',
              description: '只允许明确选择的用户 Skills。',
            },
            {
              value: 'disabled',
              label: '不使用',
              description: '不加载用户级 Skills。',
            },
          ]}
        />
        {managedPolicy.mode === 'custom' && (
          <PolicyResourcePicker
            label="选择 CKQClaw Skills"
            options={managedOptions}
            selectedIds={managedPolicy.ids}
            onChange={onManagedIdsChange}
            loading={loading}
            error={error}
            emptyText="没有已启用的用户 Skill"
          />
        )}
        {managedError && <InlineError message={managedError} />}
      </SkillSourceSection>

      <SkillSourceSection
        title="工作区 Skills"
        description="随实际运行的工作区自动加载，不能在智能体级别固定选择。创建后可在“最终生效能力”中按工作区预览。"
        badge="自动"
      />
    </div>
  );
}

function SkillSourceSection({
  title,
  description,
  badge,
  children,
}: {
  title: string;
  description: string;
  badge?: string;
  children?: React.ReactNode;
}) {
  return (
    <section className="space-y-4 border-t border-border pt-5 first:border-t-0 first:pt-0">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">{title}</h3>
          {badge && <Badge variant="outline">{badge}</Badge>}
        </div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {description}
        </p>
      </div>
      {children}
    </section>
  );
}

export function PolicyModeCards({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: RuntimePolicyMode;
  onChange: (mode: RuntimePolicyMode) => void;
  options: Array<{
    value: RuntimePolicyMode;
    label: string;
    description: string;
  }>;
}) {
  return (
    <div
      className="grid gap-3 md:grid-cols-3"
      role="radiogroup"
      aria-label={label}
    >
      {options.map((option, index) => {
        const checked = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              const direction =
                event.key === 'ArrowRight' || event.key === 'ArrowDown'
                  ? 1
                  : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                    ? -1
                    : 0;
              if (direction === 0) return;
              event.preventDefault();
              const nextIndex =
                (index + direction + options.length) % options.length;
              const buttons =
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                  '[role="radio"]',
                );
              buttons?.[nextIndex]?.focus();
              onChange(options[nextIndex]!.value);
            }}
            className={`flex min-h-24 flex-col rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
              checked
                ? 'border-primary bg-primary/5'
                : 'border-border hover:bg-muted/50'
            }`}
          >
            <span className="flex items-center gap-2 text-sm font-medium text-foreground">
              {option.label}
            </span>
            <span className="mt-1 text-[11px] leading-5 text-muted-foreground">
              {option.description}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function InlineError({ message }: { message: string }) {
  return (
    <p role="alert" className="text-xs text-destructive">
      {message}
    </p>
  );
}
