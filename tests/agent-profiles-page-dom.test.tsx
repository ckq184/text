// @vitest-environment happy-dom

import { afterEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

const mocks = vi.hoisted(() => {
  const profile = {
    id: 'research-profile',
    owner_user_id: 'admin-user',
    name: '调研智能体',
    identity_prompt: '',
    soul_prompt: '',
    agents_prompt: '',
    tools_prompt: '',
    prompt_mode: 'append' as const,
    include_claude_preset: true,
    avatar_emoji: null,
    avatar_color: null,
    avatar_url: null,
    runtime_policy: {
      context: {
        auto_compact_window: 0,
        auto_compact_percentage: 80,
      },
      skills: {
        mode: 'inherit' as const,
        ids: [],
      },
      mcp: { mode: 'inherit' as const, ids: [] },
    },
    identity_hash: 'hash-1',
    version: 1,
    is_default: false,
    status: 'active' as const,
    created_at: '2026-07-26T00:00:00.000Z',
    updated_at: '2026-07-26T00:00:00.000Z',
  };
  return {
    profile,
    profiles: [profile],
    governanceByProfile: {} as Record<string, unknown>,
    updateProfile: vi.fn(async () => profile),
    loadProfiles: vi.fn(async () => undefined),
    loadGovernance: vi.fn(async () => ({
      profile,
      workspaces: [],
      channel_mounts: [],
      runtime_cleanup_pending: false,
    })),
    retryRuntimeCleanup: vi.fn(async () => undefined),
    loadSkills: vi.fn(async () => undefined),
    loadMcp: vi.fn(async () => undefined),
  };
});

vi.mock('../web/src/stores/agent-profiles', () => ({
  useAgentProfilesStore: () => ({
    profiles: mocks.profiles,
    loading: false,
    profilesError: null,
    loadProfiles: mocks.loadProfiles,
    loadProfileGovernance: mocks.loadGovernance,
    retryRuntimeCleanup: mocks.retryRuntimeCleanup,
    loadPromptVersions: vi.fn(async () => []),
    restorePromptVersion: vi.fn(),
    governanceByProfile: mocks.governanceByProfile,
    governanceLoading: {},
    governanceErrors: {},
    createProfile: vi.fn(),
    updateProfile: mocks.updateProfile,
    uploadProfileAvatar: vi.fn(),
    removeProfileAvatar: vi.fn(),
    deleteProfile: vi.fn(),
    setWorkspaceAgentProfile: vi.fn(),
  }),
}));

vi.mock('../web/src/stores/auth', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({
      user: { id: 'admin-user', role: 'admin' },
      appearance: null,
    }),
}));

vi.mock('../web/src/stores/skills', () => ({
  useSkillsStore: (selector: (state: unknown) => unknown) =>
    selector({
      skills: [
        {
          id: 'research',
          name: 'research',
          description: 'Research Skill',
          source: 'user',
          enabled: true,
        },
      ],
      loading: false,
      error: null,
      loadSkills: mocks.loadSkills,
    }),
}));

vi.mock('../web/src/stores/mcp-servers', () => ({
  useMcpServersStore: (selector: (state: unknown) => unknown) =>
    selector({
      servers: [],
      loading: false,
      error: null,
      loadServers: mocks.loadMcp,
    }),
}));

vi.mock('../web/src/components/agents/AgentPromptEditor', () => ({
  AgentPromptEditor: () => null,
}));
vi.mock('../web/src/components/agents/AgentPromptVersionHistory', () => ({
  AgentPromptVersionHistory: () => null,
}));
vi.mock('../web/src/components/agents/EffectiveCapabilitiesPreview', () => ({
  EffectiveCapabilitiesPreview: () => null,
}));
vi.mock('../web/src/components/agents/AgentGovernanceSection', () => ({
  AgentGovernanceSection: () => null,
}));
vi.mock('../web/src/components/agents/PolicyResourcePicker', () => ({
  PolicyResourcePicker: ({ label }: { label: string }) => <div>{label}</div>,
}));
vi.mock('../web/src/components/common/EmojiAvatar', () => ({
  EmojiAvatar: () => <div />,
}));
vi.mock('../web/src/components/common/EmojiPicker', () => ({
  EmojiPicker: () => <div />,
}));
vi.mock('../web/src/components/common/ColorPicker', () => ({
  ColorPicker: () => <div />,
}));

const { AgentProfilesPage } =
  await import('../web/src/pages/AgentProfilesPage');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  mocks.governanceByProfile = {};
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('智能体运行时清理重试', () => {
  test('刷新页面后恢复待清理提示，失败后可再次重试且不重新保存', async () => {
    mocks.governanceByProfile = {
      'research-profile': {
        profile: mocks.profile,
        workspaces: [],
        channel_mounts: [],
        runtime_cleanup_pending: true,
      },
    };
    mocks.retryRuntimeCleanup.mockRejectedValueOnce({
      status: 503,
      message: '工作区运行时清理失败',
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const router = createMemoryRouter(
      [{ path: '/agent-profiles', element: <AgentProfilesPage /> }],
      { initialEntries: ['/agent-profiles?agent=research-profile'] },
    );
    await act(async () => {
      root?.render(<RouterProvider router={router} />);
    });
    await vi.waitFor(() =>
      expect(container?.textContent).toContain(
        '智能体配置已保存，但工作区运行时清理未完成',
      ),
    );

    for (const attempt of [1, 2]) {
      const retryCleanup = Array.from(
        container!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent?.includes('重试清理'));
      expect(retryCleanup?.disabled).toBe(false);
      await act(async () => {
        retryCleanup!.click();
      });
      await vi.waitFor(() =>
        expect(mocks.retryRuntimeCleanup).toHaveBeenCalledTimes(attempt),
      );
    }
    expect(mocks.retryRuntimeCleanup).toHaveBeenLastCalledWith(
      'research-profile',
    );
    expect(mocks.updateProfile).not.toHaveBeenCalled();
  });
});
