import { describe, expect, test } from 'vitest';
import {
  ACCOUNT_CAPABILITY_LOCK_KEY,
  withCapabilityScopeLocks,
} from '../src/capability-lock.js';

describe('account capability lock', () => {
  test('serializes Agent policy validation/commit with a capability mutation', async () => {
    const events: string[] = [];
    let releasePolicy!: () => void;
    let markPolicyStarted!: () => void;
    const policyGate = new Promise<void>((resolve) => {
      releasePolicy = resolve;
    });
    const policyStarted = new Promise<void>((resolve) => {
      markPolicyStarted = resolve;
    });
    const policy = withCapabilityScopeLocks(
      [ACCOUNT_CAPABILITY_LOCK_KEY],
      async () => {
        events.push('policy:validate');
        markPolicyStarted();
        await policyGate;
        events.push('policy:commit');
      },
    );
    await policyStarted;
    const mutation = withCapabilityScopeLocks(
      [ACCOUNT_CAPABILITY_LOCK_KEY],
      () => events.push('mutation'),
    );
    expect(events).toEqual(['policy:validate']);
    releasePolicy();
    await Promise.all([policy, mutation]);
    expect(events).toEqual(['policy:validate', 'policy:commit', 'mutation']);
  });

  test('serializes two capability mutations on the single account key', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const first = withCapabilityScopeLocks(
      [ACCOUNT_CAPABILITY_LOCK_KEY],
      async () => {
        events.push('mcp:check-references');
        markFirstStarted();
        await gate;
        events.push('mcp:delete');
      },
    );
    await firstStarted;
    const second = withCapabilityScopeLocks([ACCOUNT_CAPABILITY_LOCK_KEY], () =>
      events.push('policy:commit'),
    );
    expect(events).toEqual(['mcp:check-references']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual([
      'mcp:check-references',
      'mcp:delete',
      'policy:commit',
    ]);
  });

  test('acquires multiple keys without deadlocking on reversed key order', async () => {
    const events: string[] = [];
    const first = withCapabilityScopeLocks(['b', 'a'], async () => {
      // Yield so an unsorted implementation can acquire the other order and
      // deadlock before this callback finishes.
      await new Promise((resolve) => setTimeout(resolve, 0));
      events.push('first');
    });
    const second = withCapabilityScopeLocks(['a', 'b'], () => {
      events.push('second');
    });

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('deadlock')), 1000);
    });
    try {
      await Promise.race([Promise.all([first, second]), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    expect(events.sort()).toEqual(['first', 'second']);
  });
});
