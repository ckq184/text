type LockState = {
  tail: Promise<void>;
  references: number;
};

type KeyedLocks = Map<string, LockState>;

const capabilityLocks: KeyedLocks = new Map();
const agentProfileLocks: KeyedLocks = new Map();

/**
 * Single-account installs have one account-scoped capability store. The lock
 * no longer needs a per-user or per-scope segment: Skills, MCP servers and
 * Agent policy commits all serialize on this key.
 */
export const ACCOUNT_CAPABILITY_LOCK_KEY = 'account';

async function acquireLock(
  locks: KeyedLocks,
  key: string,
): Promise<() => void> {
  let state = locks.get(key);
  if (!state) {
    state = { tail: Promise.resolve(), references: 0 };
    locks.set(key, state);
  }
  state.references += 1;
  const previous = state.tail;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  state.tail = previous.then(() => gate);
  await previous;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    state!.references -= 1;
    if (state!.references === 0 && locks.get(key) === state) {
      locks.delete(key);
    }
  };
}

/**
 * Multiple keys are always acquired in lexical order, so opposite A→B/B→A
 * operations cannot deadlock. References include queued holders and are
 * removed in the exceptional path as well as success.
 */
async function withKeyedLocks<T>(
  locks: KeyedLocks,
  keys: string[],
  operation: () => Promise<T> | T,
): Promise<T> {
  const ordered = Array.from(new Set(keys)).sort();
  const releases: Array<() => void> = [];
  try {
    for (const key of ordered) releases.push(await acquireLock(locks, key));
    return await operation();
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) {
      releases[index]();
    }
  }
}

/** Serializes Agent policy validation/commit with capability mutations. */
export function withCapabilityScopeLocks<T>(
  keys: string[],
  operation: () => Promise<T> | T,
): Promise<T> {
  return withKeyedLocks(capabilityLocks, keys, operation);
}

/** Serialize membership/config mutations by top-level AgentProfile. */
export function withAgentProfileLocks<T>(
  profileIds: string[],
  operation: () => Promise<T> | T,
): Promise<T> {
  return withKeyedLocks(agentProfileLocks, profileIds, operation);
}
