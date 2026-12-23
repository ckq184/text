/**
 * ISSUE-47: index.html asks `/api/auth/me` before the app starts. On the login
 * page that answer is 401; using it after a login sent the user back to login.
 */
import { afterEach, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../web/src/api/client', () => ({ api, apiFetch: vi.fn() }));
vi.mock('../web/src/utils/messageSnapshotCache', () => ({
  clearMessageSnapshotCache: vi.fn(async () => undefined),
}));

const { useAuthStore } = await import('../web/src/stores/auth');

afterEach(() => vi.unstubAllGlobals());

test('a login is not undone by the 401 fetched before it', async () => {
  vi.stubGlobal('window', {
    __authPrewarm: Promise.resolve(new Response(null, { status: 401 })),
  });
  const user = { id: 'u', username: 'owner' };
  api.post.mockResolvedValue({ success: true, user });
  api.get.mockResolvedValue({ user });

  await useAuthStore.getState().login('owner', 'test-pass');
  await useAuthStore.getState().checkAuth();

  expect(useAuthStore.getState().authenticated).toBe(true);
  expect(api.get).toHaveBeenCalledWith('/api/auth/me');
});

test('without a login the early answer is used, not asked again', async () => {
  useAuthStore.setState({ authenticated: false, user: null });
  api.get.mockReset().mockResolvedValue({ initialized: true });
  vi.stubGlobal('window', {
    __authPrewarm: Promise.resolve(new Response(null, { status: 401 })),
  });

  await useAuthStore.getState().checkAuth();

  expect(useAuthStore.getState().authenticated).toBe(false);
  expect(api.get).not.toHaveBeenCalledWith('/api/auth/me');
});
