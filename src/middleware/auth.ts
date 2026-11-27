// Authentication and authorization middleware

import {
  lastActiveCache,
  LAST_ACTIVE_DEBOUNCE_MS,
  getCachedSessionWithUser,
  invalidateSessionCache,
} from '../web-context.js';
import { updateSessionLastActive, deleteUserSession } from '../db.js';
import { isSessionExpired, verifySessionToken } from '../auth.js';
import type { AuthUser } from '../types.js';
import {
  SESSION_COOKIE_NAME_SECURE,
  SESSION_COOKIE_NAME_PLAIN,
} from '../config.js';

/**
 * Extract ALL values for a given cookie name from the raw Cookie header.
 * Browsers may send duplicate cookies (same name, different attributes)
 * when old and new cookies coexist. parseCookie() only keeps one value,
 * so we try all of them and accept the first one that verifies.
 */
export function getAllCookieValues(
  cookieHeader: string | undefined,
  name: string,
): string[] {
  if (!cookieHeader) return [];
  const values: string[] = [];
  const prefix = name + '=';
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      values.push(trimmed.slice(prefix.length));
    }
  }
  return values;
}

/**
 * Try to verify a session token from a list of cookie values.
 * Returns the raw token from the first value that verifies, else null.
 */
export function tryVerifyAny(values: string[]): string | null {
  for (const v of values) {
    const token = verifySessionToken(v);
    if (token) return token;
  }
  return null;
}

export const authMiddleware = async (c: any, next: any) => {
  const cookieHeader: string | undefined = c.req.header('cookie');
  // Try both cookie names, preferring the secure variant
  const allValues = [
    ...getAllCookieValues(cookieHeader, SESSION_COOKIE_NAME_SECURE),
    ...getAllCookieValues(cookieHeader, SESSION_COOKIE_NAME_PLAIN),
  ];

  if (allValues.length === 0) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const token = tryVerifyAny(allValues);
  if (!token) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const session = getCachedSessionWithUser(token);
  if (!session) {
    invalidateSessionCache(token);
    return c.json({ error: 'Unauthorized' }, 401);
  }

  if (isSessionExpired(session.expires_at)) {
    deleteUserSession(token);
    invalidateSessionCache(token);
    return c.json({ error: 'Session expired' }, 401);
  }

  if (session.status === 'disabled') {
    return c.json({ error: 'Account disabled' }, 403);
  }
  if (session.status === 'deleted') {
    return c.json({ error: 'Account deleted' }, 403);
  }

  c.set('user', {
    id: session.user_id,
    username: session.username,
    role: session.role,
    status: session.status,
    display_name: session.display_name,
  } as AuthUser);
  c.set('sessionId', token);

  // Low-frequency last_active_at update (every 5 min)
  const now = Date.now();
  const lastUpdate = lastActiveCache.get(token) || 0;
  if (now - lastUpdate > LAST_ACTIVE_DEBOUNCE_MS) {
    lastActiveCache.set(token, now);
    try {
      updateSessionLastActive(token);
    } catch {
      /* best effort */
    }
  }

  await next();
};
