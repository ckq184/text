import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

import { ApiError, api } from '../api/client';
import { useSkillsStore } from './skills';

/**
 * BUG-06: "delete all user Skills" failed silently — the store let the error
 * escape and the page's catch assumed the store had handled it.
 */
describe('skills store delete-all failure', () => {
  beforeEach(() => {
    vi.mocked(api.delete).mockReset();
    useSkillsStore.setState({ error: null });
  });

  test('surfaces the server reason with the referencing agents', async () => {
    vi.mocked(api.delete).mockRejectedValue(
      new ApiError(409, '一个或多个 Skill 正被智能体使用', {
        error: '一个或多个 Skill 正被智能体使用',
        referencedByProfiles: [
          { id: 'p1', name: '资料管理员', skillIds: ['demo-utc-clock'] },
        ],
      }),
    );

    await expect(
      useSkillsStore.getState().deleteAllUserSkills(),
    ).rejects.toBeInstanceOf(ApiError);

    expect(useSkillsStore.getState().error).toBe(
      '一个或多个 Skill 正被智能体使用：资料管理员',
    );
  });
});
