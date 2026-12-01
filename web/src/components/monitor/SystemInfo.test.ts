import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { describeFeishuConnection } from './feishu-connection';

/**
 * BUG-01 (smoke 2026-11-30): the monitor page's "飞书连接" row rendered a
 * hard-coded green "已连接" even with no Feishu account configured.
 */
describe('describeFeishuConnection', () => {
  test('no Feishu account reads as not configured', () => {
    expect(
      describeFeishuConnection([{ provider: 'qq', status: 'connected' }]),
    ).toEqual({ label: '未配置', tone: 'muted' });
  });

  test('a connected Feishu account reads as connected', () => {
    expect(
      describeFeishuConnection([{ provider: 'feishu', status: 'connected' }]),
    ).toEqual({ label: '已连接', tone: 'success' });
  });

  test('partially connected accounts show the count', () => {
    expect(
      describeFeishuConnection([
        { provider: 'feishu', status: 'connected' },
        { provider: 'feishu', status: 'disconnected' },
      ]),
    ).toEqual({ label: '已连接 1/2', tone: 'warning' });
  });

  test('configured but disconnected accounts read as not connected', () => {
    expect(
      describeFeishuConnection([{ provider: 'feishu', status: 'error' }]),
    ).toEqual({ label: '未连接', tone: 'error' });
  });

  test('unknown when the account list could not be loaded', () => {
    expect(describeFeishuConnection(null)).toEqual({
      label: '未知',
      tone: 'muted',
    });
  });

  test('SystemInfo no longer hard-codes the connected badge', () => {
    const source = readFileSync(
      new URL('./SystemInfo.tsx', import.meta.url),
      'utf8',
    );
    expect(source).toContain('describeFeishuConnection');
    expect(source).not.toMatch(/>\s*已连接\s*</);
  });
});
