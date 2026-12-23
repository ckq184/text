import type { AppearanceConfig } from '../stores/auth';

const DEFAULT_AGENT_NAME = 'CKQClaw';

interface AgentDisplayIdentity {
  name: string;
  imageUrl?: string;
  emoji?: string;
  color?: string;
  fallbackChar: string;
}

interface AgentIdentityOptions {
  agentName?: string | null;
  messageSenderName?: string | null;
  avatarUrl?: string | null;
  avatarEmoji?: string | null;
  avatarColor?: string | null;
  mainAvatarUrl?: string | null;
  mainAvatarEmoji?: string | null;
  mainAvatarColor?: string | null;
}

/** 主智能体的头像设置；只有选了表情头像才用表情和颜色。 */
export function mainAvatarOptions(
  appearance: AppearanceConfig | null,
): Pick<
  AgentIdentityOptions,
  'mainAvatarUrl' | 'mainAvatarEmoji' | 'mainAvatarColor'
> {
  const useEmoji = appearance?.aiAvatarMode === 'emoji';
  return {
    mainAvatarUrl: appearance?.aiAvatarUrl,
    mainAvatarEmoji: useEmoji ? appearance.aiAvatarEmoji : undefined,
    mainAvatarColor: useEmoji ? appearance.aiAvatarColor : undefined,
  };
}

/**
 * Resolve a chat identity from the active Agent. A custom Agent only replaces
 * the global CKQClaw avatar when it owns at least one avatar field.
 */
export function resolveAgentDisplayIdentity({
  agentName,
  messageSenderName,
  avatarUrl,
  avatarEmoji,
  avatarColor,
  mainAvatarUrl,
  mainAvatarEmoji,
  mainAvatarColor,
}: AgentIdentityOptions = {}): AgentDisplayIdentity {
  const name =
    agentName?.trim() || messageSenderName?.trim() || DEFAULT_AGENT_NAME;
  const hasProfileOverride = !!(avatarUrl || avatarEmoji || avatarColor);
  const imageUrl = hasProfileOverride
    ? avatarUrl || undefined
    : mainAvatarUrl || undefined;
  const emoji = hasProfileOverride
    ? avatarEmoji || undefined
    : mainAvatarEmoji || undefined;
  const color = hasProfileOverride
    ? avatarColor || undefined
    : mainAvatarColor || undefined;

  return {
    name,
    imageUrl:
      imageUrl ||
      (!emoji ? `${import.meta.env.BASE_URL}icons/icon-192.png` : undefined),
    emoji,
    color,
    fallbackChar: name[0] || 'A',
  };
}
