/**
 * Channel Pairing Code — generate & verify one-time codes for chat binding.
 *
 * - 6-character uppercase alphanumeric code (crypto random)
 * - 5-minute expiry, single use, one active code per channel account
 * - No periodic cleanup needed: generatePairingCode() enforces one code per
 *   channel account, and verifyPairingCode() lazily cleans expired entries on
 *   access.
 */
import crypto from 'crypto';

interface PairingEntry {
  accountId?: string;
  expiresAt: number; // epoch ms
}

const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CODE_LENGTH = 6;

// code → entry
const codes = new Map<string, PairingEntry>();
// accountId → code (one active code per channel account)
const accountCodes = new Map<string, string>();

function ownerKey(accountId?: string): string {
  return accountId || 'legacy';
}

function randomCode(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const limit = 256 - (256 % chars.length); // 252 — eliminates modulo bias
  let result = '';
  while (result.length < CODE_LENGTH) {
    const byte = crypto.randomBytes(1)[0];
    if (byte < limit) result += chars[byte % chars.length];
  }
  return result;
}

export function generatePairingCode(accountId?: string): {
  code: string;
  expiresAt: number;
  ttlSeconds: number;
} {
  // Revoke any previous code for this channel account
  const key = ownerKey(accountId);
  const prev = accountCodes.get(key);
  if (prev) codes.delete(prev);

  let code: string;
  do {
    code = randomCode();
  } while (codes.has(code)); // extremely unlikely collision

  const expiresAt = Date.now() + PAIRING_TTL_MS;
  codes.set(code, { accountId, expiresAt });
  accountCodes.set(key, code);

  return { code, expiresAt, ttlSeconds: PAIRING_TTL_MS / 1000 };
}

export function verifyPairingCode(code: string): { accountId?: string } | null {
  const entry = codes.get(code.toUpperCase());
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    // Expired — clean up
    codes.delete(code.toUpperCase());
    const key = ownerKey(entry.accountId);
    if (accountCodes.get(key) === code.toUpperCase()) {
      accountCodes.delete(key);
    }
    return null;
  }
  // Consume (single use)
  codes.delete(code.toUpperCase());
  const key = ownerKey(entry.accountId);
  if (accountCodes.get(key) === code.toUpperCase()) {
    accountCodes.delete(key);
  }
  return { accountId: entry.accountId };
}
