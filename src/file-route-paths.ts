import { validateAndResolvePath } from './file-manager.js';
import type { RegisteredGroup } from './types.js';

/**
 * File-panel root override: host workspaces with customCwd serve that directory
 * as the panel root. Shared by routes/files.ts and the request path helpers.
 */
export function getFileRootOverride(
  group: RegisteredGroup,
): string | undefined {
  return group.executionMode === 'host' && group.customCwd
    ? group.customCwd
    : undefined;
}

/** Decode the base64url path segment used by file-panel routes. */
export function decodeBase64UrlPath(encodedPath: string): string {
  return Buffer.from(encodedPath, 'base64url').toString('utf-8');
}

/** Resolve a panel-relative path under the workspace root (or customCwd). */
export function resolveFilePath(
  group: RegisteredGroup,
  relativePath: string,
): string {
  return validateAndResolvePath(
    group.folder,
    relativePath,
    getFileRootOverride(group),
  );
}
