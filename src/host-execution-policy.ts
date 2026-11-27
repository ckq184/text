import type { User } from './types.js';

/**
 * Host execution is a live privilege, not a property inherited forever from
 * a workspace row. Callers must resolve the CKQClaw account from the database
 * at the point of execution (`getActiveAccount()`) and pass that current
 * record here.
 */
export function canExecuteOnHost(
  account: Pick<User, 'status'> | null | undefined,
): boolean {
  return account?.status === 'active';
}

export const HOST_EXECUTION_FORBIDDEN_ERROR =
  'Host execution requires a currently active account';
