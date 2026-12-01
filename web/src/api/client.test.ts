import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiError, apiFetch } from './client';

/**
 * BUG-06 (smoke 2026-11-30): apiFetch threw plain objects, so every store's
 * `err instanceof Error ? err.message : String(err)` rendered "[object Object]"
 * and the server's reason (e.g. a 409 "Skill in use by an agent") was lost.
 */
describe('apiFetch errors', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('non-2xx responses reject with an Error carrying status, message and body', async () => {
    const body = {
      error: '以下智能体正在使用该 Skill：资料管理员',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status: 409 })),
    );

    const err = await apiFetch('/api/skills/demo').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, message: body.error, body });
    expect(String(err)).not.toContain('[object Object]');
  });

  test('network failures reject with an Error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const err = await apiFetch('/api/skills').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ status: 0, message: 'Network error' });
  });
});
