import { beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  deletedFolders: [] as string[],
  blocked: [] as string[][],
  unblocked: [] as string[][],
  safetyBlocked: false,
  profiles: [] as any[],
  workspaces: new Map<string, any[]>(),
  sessions: { 'u1-inherit-folder': 'old-session' } as Record<string, string>,
}));

vi.mock('../src/db.js', () => ({
  deleteWorkspaceSessions: (folder: string) =>
    state.deletedFolders.push(folder),
  listAgentProfiles: () => state.profiles,
}));

vi.mock('../src/web-context.js', () => ({
  getWebDeps: () => ({
    sessions: state.sessions,
    queue: {
      blockGroupsForRuntimeSafety: (jids: string[]) => state.blocked.push(jids),
      unblockGroupsForRuntimeSafety: (jids: string[]) =>
        state.unblocked.push(jids),
      isGroupRuntimeSafetyBlocked: () => state.safetyBlocked,
    },
  }),
}));

vi.mock('../src/agent-profile-runtime.js', () => ({
  listWorkspaceGroupsForAgentProfile: (profileId: string) =>
    state.workspaces.get(profileId) ?? [],
  getWorkspaceRuntimeJids: (_deps: unknown, folder: string) => [
    `web:${folder}`,
  ],
  quiesceWorkspaceRunnersAroundCommit: async (
    _deps: unknown,
    targets: Array<{ folder: string }>,
    _options: unknown,
    commit: () => Promise<unknown> | unknown,
  ) => ({
    value: await commit(),
    runtimeJids: targets.map((target) => `web:${target.folder}`),
  }),
}));

const runtime = await import('../src/capability-runtime-mutation.js');

function profile(id: string, mcp: { mode: string; ids: string[] }) {
  return {
    id,
    runtime_policy: {
      mcp,
      skills: { mode: 'disabled', ids: [] },
    },
  };
}

function workspace(folder: string) {
  return [{ jid: `web:${folder}`, group: { folder } }];
}

beforeEach(() => {
  state.deletedFolders.length = 0;
  state.blocked.length = 0;
  state.unblocked.length = 0;
  state.safetyBlocked = false;
  state.profiles.length = 0;
  state.workspaces.clear();
  state.sessions = { 'u1-inherit-folder': 'old-session' };
});

describe('capability runtime mutation invalidation', () => {
  test('MCP mutation targets every inherit or bare-id custom Agent', async () => {
    state.profiles.push(
      profile('u1-inherit', { mode: 'inherit', ids: [] }),
      profile('u1-disabled', { mode: 'disabled', ids: [] }),
      profile('u2-custom', { mode: 'custom', ids: ['platform'] }),
      // Legacy prefixed references no longer identify the managed server, so
      // they must not quiesce that Agent's workspaces on a platform mutation.
      profile('u2-other', { mode: 'custom', ids: ['system:platform'] }),
    );
    state.workspaces.set('u1-inherit', workspace('u1-inherit-folder'));
    state.workspaces.set('u1-disabled', workspace('u1-disabled-folder'));
    state.workspaces.set('u2-custom', workspace('u2-custom-folder'));
    state.workspaces.set('u2-other', workspace('u2-other-folder'));

    let committed = false;
    const result = await runtime.mutateCapabilityAroundRuntimeQuiesce(
      {
        kind: 'mcp',
        ids: ['platform'],
      },
      'MCP updated',
      () => {
        committed = true;
      },
    );

    expect(committed).toBe(true);
    expect(state.deletedFolders.sort()).toEqual([
      'u1-inherit-folder',
      'u2-custom-folder',
    ]);
    expect(state.sessions).not.toHaveProperty('u1-inherit-folder');
    expect(state.unblocked).toEqual([
      ['web:u1-inherit-folder', 'web:u2-custom-folder'],
    ]);
    expect(result.invalidatedRuntimeJids).toBe(2);
  });

  test('repairs a prior safety block before a retry can resume work', async () => {
    state.profiles.push(profile('u1-inherit', { mode: 'inherit', ids: [] }));
    state.workspaces.set('u1-inherit', workspace('u1-inherit-folder'));
    state.safetyBlocked = true;

    const repaired = await runtime.repairCapabilityRuntimeSafetyBlock(
      {
        kind: 'mcp',
        ids: ['private'],
      },
      'retry cleanup',
    );

    expect(repaired).toBe(1);
    expect(state.deletedFolders).toEqual(['u1-inherit-folder']);
    expect(state.unblocked).toEqual([['web:u1-inherit-folder']]);
  });
});
