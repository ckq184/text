/**
 * ISSUE-49：断网、机器人离线或渠道账号停用时，不得自动删除已绑定的聊天。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

const groups = vi.hoisted(() => ({
  current: {} as Record<string, Record<string, unknown>>,
}));

vi.mock('../src/db.js', () => ({
  getAgent: () => undefined,
  getRegisteredGroup: () => undefined,
}));
vi.mock('../src/host-state.js', () => ({
  getRegisteredGroups: () => groups.current,
}));
vi.mock('../src/im-manager.js', () => ({
  imManager: {
    getChatInfo: async () => null,
    sendMessage: async () => {
      throw new Error('offline');
    },
  },
}));
vi.mock('../src/im-delivery/outbox.js', () => ({
  deliverScopedChannelOutput: async () => false,
}));
vi.mock('../src/workspace-interaction-runtime.js', () => ({
  buildInteractionTextOutboxPayload: () => ({}),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

const { checkImBindingsHealth } = await import('../src/im-callbacks/health.js');
const { setImCallbacksHost } = await import('../src/im-callbacks/host.js');
const { sendImWithRetry } = await import('../src/im-delivery/send.js');
const { setImDeliveryHost } = await import('../src/im-delivery/host.js');

const remove = vi.fn();
const unbind = vi.fn(() => true);
setImCallbacksHost({
  removeImGroupRecord: remove,
  unbindImGroup: unbind,
} as any);
setImDeliveryHost({ removeImGroupRecord: remove } as any);

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('an unreachable chat keeps its record and binding', () => {
  test('after three health checks that cannot reach it', async () => {
    groups.current = {
      'web:main': {},
      'feishu:oc_bound': { target_main_jid: 'web:main' },
    };
    for (let i = 0; i < 3; i++) await checkImBindingsHealth();
    expect(remove).not.toHaveBeenCalled();
    expect(unbind).not.toHaveBeenCalled();
  });

  test('after three failed sends', async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i++) {
      const sent = sendImWithRetry('feishu:oc_bound', 'hi', []);
      await vi.runAllTimersAsync();
      await expect(sent).resolves.toBe(false);
    }
    expect(remove).not.toHaveBeenCalled();
  });

  test('orphaned bindings are still repaired', async () => {
    groups.current = {
      'feishu:oc_orphan': { target_main_jid: 'web:gone' },
    };
    await checkImBindingsHealth();
    expect(unbind).toHaveBeenCalledWith(
      'feishu:oc_orphan',
      expect.stringContaining('Orphaned main conversation binding'),
    );
    expect(remove).not.toHaveBeenCalled();
  });
});
