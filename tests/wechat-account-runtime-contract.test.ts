import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const accountRuntimeSource = fs.readFileSync(
  path.join(process.cwd(), 'src/im-callbacks/channel-accounts.ts'),
  'utf8',
);

describe('WeChat first-class account runtime contract', () => {
  test('connects account-scoped authorization and pairing to the default workspace', () => {
    const start = accountRuntimeSource.indexOf(
      "} else if (account.provider === 'wechat') {",
    );
    const end = accountRuntimeSource.length;
    const branch = accountRuntimeSource.slice(start, end);

    expect(branch).toMatch(
      /isChatAuthorized:\s*buildIsChatAuthorized\(\s*account\.id,\s*account\.is_legacy_default,?\s*\)/,
    );
    expect(branch).toContain('onPairAttempt: buildOnPairAttempt(');
    expect(branch).toContain('workspace.jid');
  });

  test('maps iLink session expiry to revoked authorization and disconnected transport', () => {
    const start = accountRuntimeSource.indexOf(
      "} else if (account.provider === 'wechat') {",
    );
    const end = accountRuntimeSource.length;
    const branch = accountRuntimeSource.slice(start, end);

    expect(branch).toContain("state.status === 'expired'");
    expect(branch).toMatch(
      /updateChannelAccountAuthStatus\(\s*account\.id,\s*'revoked'/,
    );
    expect(branch).toMatch(
      /updateChannelAccountStatus\(\s*account\.id,\s*'disconnected'/,
    );
  });

  test('uses a durable cursor as a replay boundary instead of applying startup stale filtering', () => {
    const start = accountRuntimeSource.indexOf(
      "} else if (account.provider === 'wechat') {",
    );
    const end = accountRuntimeSource.length;
    const branch = accountRuntimeSource.slice(start, end);
    expect(branch).toContain('ignoreMessagesBefore: secret.getUpdatesBuf');
    expect(branch).toContain('onUpdatesBuf: (cursor: string) =>');
    expect(branch).toContain('saveChannelAccountSecret(');
    expect(branch).not.toContain('getUserWeChatConfig');
    expect(branch).not.toContain('saveUserWeChatConfig');
  });
});
