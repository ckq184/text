import fs from 'node:fs';
import path from 'node:path';
import { isRealpathInside } from './utils.js';

type McpServerMap = Record<string, Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Read only the MCP declaration from a Claude settings/.mcp.json file. */
export function readMcpServersFile(filePath: string): McpServerMap {
  try {
    // Opening a named pipe would block the whole server; links are followed.
    if (!fs.statSync(filePath).isFile()) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return {};
    return Object.fromEntries(
      Object.entries(parsed.mcpServers).filter(
        ([name, server]) => name.trim().length > 0 && isRecord(server),
      ),
    ) as McpServerMap;
  } catch {
    return {};
  }
}

/**
 * Claude-native MCP is project context, not a CKQClaw-managed user MCP
 * grant.  Materialize it explicitly so strict Agent MCP filtering cannot hide
 * it (and cannot accidentally re-enable unselected CKQClaw user servers).
 * Later/more-local sources win, matching Claude settings precedence.
 */
export function loadClaudeContextMcpServers(options: {
  workspaceDir: string;
}): McpServerMap {
  // The agent writes workspace files, so their links must stay inside it.
  const readWorkspaceFile = (...segments: string[]): McpServerMap => {
    const filePath = path.join(options.workspaceDir, ...segments);
    return isRealpathInside(filePath, options.workspaceDir)
      ? readMcpServersFile(filePath)
      : {};
  };
  const projectFile = readWorkspaceFile('.mcp.json');
  const projectSettings = readWorkspaceFile('.claude', 'settings.json');
  const projectLocalSettings = readWorkspaceFile(
    '.claude',
    'settings.local.json',
  );
  return {
    ...projectFile,
    ...projectSettings,
    ...projectLocalSettings,
  };
}

/** CKQClaw-managed MCP is an additive final layer. */
export function mergeMcpServerLayers(
  contextServers: McpServerMap,
  managedUserServers: McpServerMap,
): McpServerMap {
  return { ...contextServers, ...managedUserServers };
}
