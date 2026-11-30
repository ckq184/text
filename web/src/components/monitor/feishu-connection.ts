import type { ChannelAccount } from '../../stores/channel-accounts';

export type ConnectionTone = 'success' | 'warning' | 'error' | 'muted';

/** Monitor-page summary of Feishu transport state across channel accounts. */
export function describeFeishuConnection(
  accounts: Pick<ChannelAccount, 'provider' | 'status'>[] | null,
): { label: string; tone: ConnectionTone } {
  if (!accounts) return { label: '未知', tone: 'muted' };
  const feishu = accounts.filter((account) => account.provider === 'feishu');
  if (feishu.length === 0) return { label: '未配置', tone: 'muted' };
  const connected = feishu.filter(
    (account) => account.status === 'connected',
  ).length;
  if (connected === 0) return { label: '未连接', tone: 'error' };
  if (connected < feishu.length) {
    return { label: `已连接 ${connected}/${feishu.length}`, tone: 'warning' };
  }
  return { label: '已连接', tone: 'success' };
}
