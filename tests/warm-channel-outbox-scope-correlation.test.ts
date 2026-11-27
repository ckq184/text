import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-outbox-scope-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
fs.mkdirSync(storeDir, { recursive: true });
fs.mkdirSync(groupsDir, { recursive: true });

vi.mock('../src/config.js', () => ({
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { ChannelTurnRuntime } = await import('../src/channel-turn-runtime.js');
const { ActiveChannelOutboxScopeRegistry } =
  await import('../src/channel-outbox-runtime-scope.js');

const repoRoot = process.cwd();
// ISSUE-15：Windows（core.autocrlf=true）检出为 CRLF，section() 的起止串与
// '\n' 正则锚点统一按 LF 匹配，读源先归一行尾（LF 环境零变化）。
const read = (relativePath: string) =>
  fs
    .readFileSync(path.join(repoRoot, relativePath), 'utf8')
    .replace(/\r\n/g, '\n');

function section(source: string, start: string, end: string): string {
  const startIndex = source.indexOf(start);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  const endIndex = source.indexOf(end, startIndex + start.length);
  expect(endIndex).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

// A legacy QQ C2C address: no account fragment, no thread, no root. This is the
// shape that first exposed the regression, because Proactive mode makes the MCP
// send the only delivery path.
const c2cJid = 'qq:c2c:openid-fixture';
const route = {
  provider: 'qq',
  accountId: 'bot-fixture',
  sourceJid: c2cJid,
  chatId: 'c2c:openid-fixture',
  rootId: null,
  threadId: null,
};

// Warm admission owns two distinct ids for one turn:
//   - the native/durable message id, which keys Turn idempotency
//   - a random IPC deliveryId, which is what the runner echoes back on output
const nativeMessageId = 'msg-warm-fixture';
const ipcDeliveryId = 'delivery-warm-fixture';

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('warm channel outbox scope correlation', () => {
  test('a warm turn runtime is still keyed by the native message id', () => {
    const runtime = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: nativeMessageId,
    });
    try {
      // Guards the durable-idempotency fix: warm admission must NOT go back to
      // seeding the runtime from the random deliveryId.
      expect(runtime.inputTurnId).toBe(nativeMessageId);
      expect(runtime.inputTurnId).not.toBe(ipcDeliveryId);
    } finally {
      runtime.dispose();
    }
  });

  test('scope bound with the deliveryId resolves the runner-reported input', () => {
    const registry = new ActiveChannelOutboxScopeRegistry();
    const runtime = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: `${nativeMessageId}-resolves`,
    });
    try {
      const scope = registry.bind('workspace', {
        ...route,
        turnRunId: runtime.runId,
        // What the fixed warm call sites pass explicitly.
        inputTurnId: ipcDeliveryId,
        logicalBaseChatJid: 'web:workspace-at-admission',
        owner: 'owner-warm',
      });

      expect(registry.resolveInput('workspace', ipcDeliveryId, c2cJid)).toEqual(
        scope,
      );
      expect(registry.resolveToken('workspace', scope.token, c2cJid)).toEqual(
        scope,
      );
      expect(
        registry.resolveInput('workspace', ipcDeliveryId, c2cJid)
          ?.logicalBaseChatJid,
      ).toBe('web:workspace-at-admission');
    } finally {
      runtime.dispose();
    }
  });

  test('scope bound with the native message id cannot resolve the deliveryId', () => {
    const registry = new ActiveChannelOutboxScopeRegistry();
    const runtime = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: `${nativeMessageId}-regression`,
    });
    try {
      // Reproduces the regression: binding from runtime.inputTurnId on the warm
      // path leaves the registry keyed by an id the runner never reports, so
      // every MCP-sent output fails closed before reaching the connector.
      registry.bind('workspace', {
        ...route,
        turnRunId: runtime.runId,
        inputTurnId: runtime.inputTurnId,
        owner: 'owner-warm-regression',
      });

      expect(
        registry.resolveInput('workspace', ipcDeliveryId, c2cJid),
      ).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  test('resolveInput still refuses a matching id on a different route', () => {
    const registry = new ActiveChannelOutboxScopeRegistry();
    registry.bind('workspace', {
      ...route,
      turnRunId: 'turn-route-fence',
      inputTurnId: ipcDeliveryId,
      owner: 'owner-route-fence',
    });

    expect(
      registry.resolveInput('workspace', ipcDeliveryId, 'qq:c2c:other-fixture'),
    ).toBeNull();
  });
});

describe('warm channel outbox scope wiring contract', () => {
  test('bindChannelOutboxScope takes an explicit correlation id, defaulting to the runtime', () => {
    // THESIS-30：作用域绑定自 src/index.ts 迁至 src/im-delivery/outbox.ts。
    const outbox = read('src/im-delivery/outbox.ts');
    const signature = section(
      outbox,
      'function bindChannelOutboxScope(',
      'return activeChannelOutboxScopes.bind(',
    );
    expect(signature).toMatch(
      /inputTurnId:\s*string\s*\|\s*undefined\s*=\s*runtime\.inputTurnId/,
    );
    const body = section(
      outbox,
      'return activeChannelOutboxScopes.bind(',
      'function channelOutboxRefForInput(',
    );
    // The bound scope must carry the parameter, never re-derive it.
    expect(body).toMatch(/\n\s*inputTurnId,\n/);
    expect(body).not.toMatch(/inputTurnId:\s*runtime\.inputTurnId/);
  });

  test('both warm admissions bind the scope with the IPC deliveryId', () => {
    const host = read('src/index.ts');

    const mainAdmission = section(
      host,
      'activeRouteAdmissions.set(\n    mainAdmissionKey,',
      'admittedWarmMainInputs.set(inputTurnId, {',
    );
    expect(mainAdmission).toMatch(
      /bindChannelOutboxScope\(\s*mainAdmissionKey,[\s\S]*?\n\s*inputTurnId,\n\s*\);/,
    );
    expect(mainAdmission).toMatch(/logicalBaseChatJid:\s*chatJid/);
    // The runtime itself stays on the native message id (durable idempotency).
    expect(mainAdmission).toMatch(
      /externalMessageId:\s*inputCursor\?\.id \?\? inputTurnId/,
    );

    const agentAdmission = section(
      host,
      'activeRouteAdmissions.set(\n    agentAdmissionKey,',
      'admittedWarmAgentInputs.set(inputTurnId, {',
    );
    expect(agentAdmission).toMatch(
      /bindChannelOutboxScope\(\s*agentAdmissionKey,[\s\S]*?\n\s*inputTurnId,\n\s*\);/,
    );
    expect(agentAdmission).toMatch(
      /externalMessageId:\s*inputCursor\?\.id \?\? inputTurnId/,
    );
  });

  test('cold turns keep relying on the runtime default', () => {
    const host = read('src/index.ts');
    // On the cold path the runtime is started from lastProcessed.id, which is
    // also the ContainerInput.turnId the runner reports, so the default is
    // already correct and must not be overridden with an unrelated id.
    for (const scopeSetter of [
      'channelOutboxScopesByInput.set(lastProcessed.id, channelOutboxScope);',
      'agentChannelOutboxScopesByInput.set(\n        lastProcessed.id,',
    ]) {
      expect(host).toContain(scopeSetter);
    }
    expect(host).toContain('externalMessageId: lastProcessed.id,');
  });

  test('the runtime correlates warm output with its IPC deliveryId', () => {
    const tools = read('container/agent-runner/src/mcp-tools.ts');
    // Counterpart of the host-side fix. If this ever changes back to the plain
    // turn id, the host must be revisited in the same commit.
    expect(tools).toMatch(/data\.inputTurnId = ctx\.currentInputTurnId;/);
  });

  test('an unresolvable scope logs the correlation id it failed to match', () => {
    // THESIS-30：deliverScopedChannelOutput 与 channelOutboxRefForInput 已迁至
    // src/im-delivery/outbox.ts。
    const outbox = read('src/im-delivery/outbox.ts');
    const suppression = section(
      outbox,
      'async function deliverScopedChannelOutput(',
      'Suppressed channel side effect because its exact outbox scope is unavailable',
    );
    expect(suppression).toMatch(/scopeToken:\s*ref\.scopeToken,/);
    // `missing:<inputTurnId>` is the token shape that makes a correlation-key
    // mismatch distinguishable from a genuinely expired scope.
    expect(outbox).toMatch(/scopeToken:\s*scope\?\.token \?\? `missing:\$\{/);
  });

  test('text and image IPC projection both recover the frozen logical base', () => {
    // ISSUE-12 波 4 单元 4.3/4.4：text 与 image 两投影分支分别迁入
    // src/ipc/message-delivery.ts 与 src/ipc/image-delivery.ts，双投影断言
    // 改为两新模块合计仍为 2；THESIS-30 后 bindChannelOutboxScope 已迁
    // src/im-delivery/outbox.ts，resolveIpcOutputRuntimeChatJid 仍留守 index.ts。
    const host = read('src/index.ts');
    const textBranch = read('src/ipc/message-delivery.ts');
    const imageBranch = read('src/ipc/image-delivery.ts');
    const textMatches =
      textBranch.match(/runtimeChatJid:\s*resolveIpcOutputRuntimeChatJid\(/g) ??
      [];
    const imageMatches =
      imageBranch.match(
        /runtimeChatJid:\s*resolveIpcOutputRuntimeChatJid\(/g,
      ) ?? [];
    expect(textMatches.length + imageMatches.length).toBe(2);
    expect(host).toMatch(
      /logicalBaseChatJid:\s*chatJid[\s\S]*?function resolveIpcOutputRuntimeChatJid/,
    );
  });
});
