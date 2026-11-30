import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const indexSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src/index.ts'),
  'utf8',
);
const accountRuntimeSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src/im-callbacks/channel-accounts.ts'),
  'utf8',
);

describe('channel account startup contract', () => {
  test('startup connects only first-class accounts without legacy config projection', () => {
    // THESIS-31：连接装配已搬到 im-callbacks/channel-accounts.ts，负断言同步扩展。
    for (const source of [indexSource, accountRuntimeSource]) {
      expect(source).not.toMatch(/\bconnectUserIMChannels\b/);
      expect(source).not.toContain('ensureLegacyDefaultChannelAccount(');
      expect(source).not.toContain('migrateSystemIMToPerUser');
      expect(source).not.toContain('getUserFeishuConfig');
      expect(source).not.toContain('getUserQQConfig');
      expect(source).not.toContain('getUserWeChatConfig');
    }
    expect(indexSource).toContain(
      'listEnabledChannelAccounts().map((account) =>',
    );
    expect(indexSource).toContain('reloadChannelAccountById(account.id)');
  });

  test('first successful Feishu account connection starts the shared sync scheduler', () => {
    expect(accountRuntimeSource).toContain(
      "if (connected && account.provider === 'feishu')",
    );
    expect(accountRuntimeSource).toContain('ensureFeishuSyncScheduler();');
    expect(indexSource).toContain('imManager.syncAllFeishuGroups()');
    expect(indexSource).toContain('Feishu group sync failed; continuing');
  });
});
