import { describe, expect, test, vi } from 'vitest';
import {
  ChannelRouteRejectedError,
  matchesChannelAccountAuthorization,
  matchesChannelPairTarget,
  matchesPairingAccount,
  parseChannelPairingCode,
  resolveAdmittedChannelRoute,
} from '../src/channel-admission.js';

describe('channel admission', () => {
  test('parses only a complete /pair command', () => {
    expect(parseChannelPairingCode('/pair abc123')).toBe('abc123');
    expect(parseChannelPairingCode(' /PAIR ABC123 ')).toBe('ABC123');
    expect(parseChannelPairingCode('/pair')).toBeNull();
    expect(parseChannelPairingCode('/pair one extra')).toBeNull();
    expect(parseChannelPairingCode('hello /pair abc123')).toBeNull();
  });

  test('configured route resolver is authoritative and fails closed', () => {
    expect(resolveAdmittedChannelRoute('qq:source')).toEqual({
      targetJid: 'qq:source',
      routing: null,
    });
    expect(resolveAdmittedChannelRoute('qq:source', () => null)).toBeNull();
    expect(
      resolveAdmittedChannelRoute('qq:source', () => ({
        effectiveJid: 'web:workspace#agent:session',
        agentId: 'session',
      })),
    ).toEqual({
      targetJid: 'web:workspace#agent:session',
      routing: {
        effectiveJid: 'web:workspace#agent:session',
        agentId: 'session',
      },
    });
  });

  test('a resolver that rejects with binding_unresolved is normalised to a null route', () => {
    // im-manager's scopeConnectOpts wrapper reports "resolver returned null"
    // by throwing; the helper must restore its documented fail-closed null so
    // the caller's dropped branch (not the retry catch) handles the message.
    expect(
      resolveAdmittedChannelRoute('feishu:chat', () => {
        throw new ChannelRouteRejectedError(
          'feishu:chat',
          'binding_unresolved',
        );
      }),
    ).toBeNull();
  });

  test('every other rejection or failure still propagates so the caller can retry', () => {
    const inactive = new ChannelRouteRejectedError(
      'feishu:chat',
      'connection_inactive',
    );
    expect(() =>
      resolveAdmittedChannelRoute('feishu:chat', () => {
        throw inactive;
      }),
    ).toThrow(inactive);

    // An unmarked rejection (e.g. streaming-card account mismatch) is not a
    // routing verdict and must never be swallowed.
    const unmarked = new ChannelRouteRejectedError('feishu:chat');
    expect(() =>
      resolveAdmittedChannelRoute('feishu:chat', () => {
        throw unmarked;
      }),
    ).toThrow(unmarked);

    expect(() =>
      resolveAdmittedChannelRoute('feishu:chat', () => {
        throw new Error('resolver exploded');
      }),
    ).toThrow('resolver exploded');
  });

  test('passes native context metadata to an authoritative resolver', () => {
    const resolver = vi.fn(() => ({
      effectiveJid: 'web:workspace',
      agentId: null,
    }));
    const context = { nativeContextType: 'thread', contextId: '42' };
    expect(
      resolveAdmittedChannelRoute('feishu:group#thread:42', resolver, context),
    ).toMatchObject({ targetJid: 'web:workspace' });
    expect(resolver).toHaveBeenCalledWith('feishu:group#thread:42', context);
  });

  test('rejects stale account rows and isolates two bots sharing one external chat id', () => {
    const base = {
      groupAccountId: 'bot-a',
      allowLegacyUnscoped: false,
    };
    expect(
      matchesChannelAccountAuthorization({
        ...base,
        scopedAccountId: 'bot-a',
        expectedAccountId: 'bot-a',
      }),
    ).toBe(true);
    expect(
      matchesChannelAccountAuthorization({
        ...base,
        scopedAccountId: 'bot-b',
        expectedAccountId: 'bot-a',
      }),
    ).toBe(false);
    expect(
      matchesChannelAccountAuthorization({
        ...base,
        scopedAccountId: 'bot-a',
        groupAccountId: 'stale-bot',
        expectedAccountId: 'bot-a',
      }),
    ).toBe(false);
    expect(
      matchesChannelAccountAuthorization({
        ...base,
        scopedAccountId: null,
        groupAccountId: 'legacy-bot',
        expectedAccountIsLegacyDefault: true,
      }),
    ).toBe(true);
  });

  test('pairing cannot overwrite another account binding', () => {
    expect(
      matchesChannelPairTarget({
        scopedAccountId: 'bot-a',
        existingGroupAccountId: 'bot-a',
        expectedAccountId: 'bot-a',
      }),
    ).toBe(true);
    expect(
      matchesChannelPairTarget({
        scopedAccountId: 'bot-b',
        existingGroupAccountId: 'bot-b',
        expectedAccountId: 'bot-a',
      }),
    ).toBe(false);
    expect(
      matchesChannelPairTarget({
        scopedAccountId: 'bot-a',
        existingGroupAccountId: 'stale-bot',
        expectedAccountId: 'bot-a',
      }),
    ).toBe(false);
  });

  test('pairing codes are bound to the account that generated them', () => {
    expect(
      matchesPairingAccount({
        codeAccountId: 'bot-a',
        currentAccountId: 'bot-a',
      }),
    ).toBe(true);
    expect(
      matchesPairingAccount({
        codeAccountId: 'bot-b',
        currentAccountId: 'bot-a',
      }),
    ).toBe(false);
    expect(
      matchesPairingAccount({
        codeAccountId: undefined,
        currentAccountId: 'bot-a',
      }),
    ).toBe(false);
    expect(
      matchesPairingAccount({
        codeAccountId: undefined,
        currentAccountId: undefined,
        allowLegacyUnscoped: true,
      }),
    ).toBe(true);
  });
});
