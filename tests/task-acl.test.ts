import { describe, expect, test } from 'vitest';
import {
  canIpcActorAccessGroup,
  canIpcActorManageTask,
  type TaskAclDeps,
} from '../src/task-acl.js';
import type { RegisteredGroup } from '../src/types.js';

function group(
  folder: string,
  overrides: Partial<RegisteredGroup> = {},
): RegisteredGroup {
  return {
    name: folder,
    folder,
    added_at: new Date(0).toISOString(),
    ...overrides,
  };
}

function deps(groups: Record<string, RegisteredGroup>): TaskAclDeps {
  return { lookupGroup: (jid) => groups[jid] };
}

/**
 * THESIS-34：IPC/MCP 面与 REST 面对同一行给出同一结论——目标存在即可达。
 * 归属列（created_by）不参与判断，Home 也没有额外旁路。
 */
describe('canIpcActorAccessGroup', () => {
  test('allows a registered workspace', () => {
    const groups = { 'web:mine': group('mine') };
    expect(canIpcActorAccessGroup('web:mine', deps(groups))).toBe(true);
  });

  test('does not consult created_by: a row owned by another account is reachable', () => {
    const groups = {
      'web:legacy': group('legacy', { created_by: 'retired-account' }),
    };
    expect(canIpcActorAccessGroup('web:legacy', deps(groups))).toBe(true);
  });

  test('allows a workspace row that has no created_by at all', () => {
    const groups = { 'web:ownerless': group('ownerless') };
    expect(canIpcActorAccessGroup('web:ownerless', deps(groups))).toBe(true);
  });

  test('denies an unregistered target', () => {
    expect(canIpcActorAccessGroup('web:ghost', deps({}))).toBe(false);
  });
});

describe('canIpcActorManageTask', () => {
  const task = (group_folder: string, chat_jid: string) => ({
    group_folder,
    chat_jid,
  });

  test('allows a task belonging to the agent own workspace, even without a chat row', () => {
    expect(
      canIpcActorManageTask('mine', task('mine', 'feishu:oc_x'), deps({})),
    ).toBe(true);
  });

  test('resolves cross-workspace tasks through their bound chat', () => {
    const groups = {
      'feishu:oc_other': group('other', { created_by: 'retired-account' }),
    };
    expect(
      canIpcActorManageTask(
        'mine',
        task('other', 'feishu:oc_other'),
        deps(groups),
      ),
    ).toBe(true);
  });

  test('denies a cross-workspace task whose bound chat no longer exists', () => {
    expect(
      canIpcActorManageTask(
        'adminhome',
        task('victim', 'feishu:oc_gone'),
        deps({}),
      ),
    ).toBe(false);
  });
});
