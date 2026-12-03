/**
 * Workspace group registration for every non-Web creation path (IM `/new`,
 * Agent `register_group` IPC).
 *
 * Extracted from src/index.ts. Owns registration validation: folder-name
 * safety, admin-host-only execution override, and untrusted containerConfig /
 * additional-mount policy. Web clients only learn about it via the
 * `broadcastGroupCreated` call, so the dependency is one-way: this module may
 * import ./web.js, never the reverse.
 */
import fs from 'node:fs';
import path from 'node:path';

import { GROUPS_DIR } from './config.js';
import { getActiveAccount, setRegisteredGroup } from './db.js';
import { canExecuteOnHost } from './host-execution-policy.js';
import { getRegisteredGroups } from './host-state.js';
import { logger } from './logger.js';
import {
  parseContainerConfig,
  validateAdditionalMountsStrict,
} from './mount-security.js';
import { getSystemSettings } from './runtime-config.js';
import type { RegisteredGroup } from './types.js';
import { broadcastGroupCreated } from './web.js';
import { isValidWorkspaceFolderName } from './workspace-folder.js';

/**
 * True when admin-host-only mode is on and the active account may execute on
 * the host. Registration then forces `executionMode: 'host'` regardless of the
 * caller-supplied mode.
 */
export function isAdminHostOnlyPolicyActive(): boolean {
  if (!getSystemSettings().adminHostOnlyMode) return false;
  return canExecuteOnHost(getActiveAccount());
}

/**
 * Single registration entry point for every non-Web path. Inputs arrive from
 * agent IPC, so folder-name and containerConfig/additional-mount validation
 * must stay in place before persisting, creating the folder and broadcasting.
 */
export function registerGroup(jid: string, group: RegisteredGroup): void {
  // 严格校验 folder 名：注册路径来自 IPC（agent register_group 工具）和直接调用，
  // folder 会直接拼到 path.join(GROUPS_DIR, ...) 上。任何含 `..`、绝对路径或
  // 路径分隔符的 folder 都会让 mkdir/写入跑出 GROUPS_DIR 之外（agent
  // bypass-permissions 模式下完全可达）。规则与典型 unix 目录命名一致。
  if (!group.folder || !isValidWorkspaceFolderName(group.folder)) {
    throw new Error(`registerGroup: invalid folder name: ${group.folder}`);
  }

  if (isAdminHostOnlyPolicyActive()) {
    group = { ...group, executionMode: 'host' };
  }

  // register_group is reachable from an agent IPC channel. Treat its
  // containerConfig as untrusted and apply the same structural, privilege and
  // filesystem policy checks as the HTTP creation route.
  const parsedContainerConfig = parseContainerConfig(group.containerConfig);
  if (parsedContainerConfig.error) {
    throw new Error(
      `registerGroup: invalid container config: ${parsedContainerConfig.error}`,
    );
  }
  const additionalMounts = parsedContainerConfig.config?.additionalMounts ?? [];
  if (additionalMounts.length > 0) {
    if (group.executionMode === 'host') {
      throw new Error(
        'registerGroup: additional mounts require container execution mode',
      );
    }
    if (!canExecuteOnHost(getActiveAccount())) {
      throw new Error(
        'registerGroup: host directory mounts require a currently active account',
      );
    }
    const validated = validateAdditionalMountsStrict(
      additionalMounts,
      group.name,
      group.is_home === true,
    );
    group = {
      ...group,
      containerConfig: {
        ...parsedContainerConfig.config,
        version: 1,
        additionalMounts: validated.map((mount) => mount.persisted),
      },
    };
  } else if (parsedContainerConfig.config) {
    group = { ...group, containerConfig: parsedContainerConfig.config };
  }

  getRegisteredGroups()[jid] = group;
  setRegisteredGroup(jid, group);

  // Create group folder
  const groupDir = path.join(GROUPS_DIR, group.folder);
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  // ISSUE-16 A(a)：非 Web 创建路径（IM /new、Agent register_group）通知
  // 已登录 Web 客户端刷新侧边栏；Web POST 创建路径不经此函数。
  broadcastGroupCreated(jid, group.folder, group.name);

  logger.info(
    { jid, name: group.name, folder: group.folder },
    'Group registered',
  );
}
