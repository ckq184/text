import path from 'path';
import { logger } from '../logger.js';
import { DATA_DIR } from '../config.js';
import type { RegisteredGroup } from '../types.js';
import { deleteSkillForUser, installSkillForUser } from '../routes/skills.js';
import { writeIpcResultFile } from './safe-ipc-fs.js';

// register_group / install_skill / uninstall_skill 的 IPC 处理。
// install/uninstall 的回执目录按 sourceGroup 自行计算，不用外层的 tasksDir。
// registeredGroups 会被整体替换，必须经 getter 现读。

export interface IpcSkillRegistryInput {
  /** processTaskIpc 解析出的 IPC 请求 JSON（结构类型同壳层，any 语义保留）。 */
  data: any;
  sourceGroup: string;
  isHome?: boolean;
  getRegisteredGroups: () => Record<string, RegisteredGroup>;
  isAdminHostOnlyPolicyActive: () => boolean;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  SAFE_REQUEST_ID_RE: RegExp;
}

export function processIpcRegisterGroup(input: IpcSkillRegistryInput): void {
  const {
    data,
    sourceGroup,
    isHome,
    getRegisteredGroups,
    isAdminHostOnlyPolicyActive,
    registerGroup,
  } = input;
  // Only the Home workspace can register new groups
  if (!isHome) {
    logger.warn({ sourceGroup }, 'Unauthorized register_group attempt blocked');
    return;
  }
  if (data.jid && data.name && data.folder) {
    // Inherit created_by from the source group so onNewChat won't re-route
    const sourceEntry = Object.values(getRegisteredGroups()).find(
      (g) => g.folder === sourceGroup,
    );
    const execMode = isAdminHostOnlyPolicyActive()
      ? 'host'
      : data.executionMode === 'host' || data.executionMode === 'container'
        ? data.executionMode
        : undefined;
    try {
      registerGroup(data.jid, {
        name: data.name,
        folder: data.folder,
        added_at: new Date().toISOString(),
        containerConfig: data.containerConfig,
        created_by: sourceEntry?.created_by,
        executionMode: execMode,
      });
    } catch (err) {
      // registerGroup 校验 folder 名时会抛错。IPC 来源不可信（agent 进程
      // 可能被 prompt 注入），不要把异常冒泡到主消息循环。
      logger.warn(
        { jid: data.jid, folder: data.folder, err },
        'register_group rejected by validation',
      );
    }
  } else {
    logger.warn(
      { data },
      'Invalid register_group request - missing required fields',
    );
  }
}

export async function processIpcInstallSkill(
  input: IpcSkillRegistryInput,
): Promise<void> {
  const { data, sourceGroup, SAFE_REQUEST_ID_RE } = input;
  if (data.package && data.requestId) {
    const pkg = data.package;
    const requestId = data.requestId;
    if (!SAFE_REQUEST_ID_RE.test(requestId)) {
      logger.warn(
        { sourceGroup, requestId },
        'Rejected install_skill request with invalid requestId',
      );
      return;
    }
    const tasksDir = path.join(DATA_DIR, 'ipc', sourceGroup, 'tasks');
    const tasksDirResolved = path.resolve(tasksDir);
    const resultFileName = `install_skill_result_${requestId}.json`;
    const resultFilePath = path.resolve(tasksDir, resultFileName);
    if (!resultFilePath.startsWith(`${tasksDirResolved}${path.sep}`)) {
      logger.warn(
        { sourceGroup, requestId, resultFilePath },
        'Rejected install_skill request with unsafe result file path',
      );
      return;
    }

    try {
      const result = await installSkillForUser(pkg);
      writeIpcResultFile(resultFilePath, JSON.stringify(result));
      logger.info(
        { sourceGroup, pkg, success: result.success },
        'Skill installation via IPC completed',
      );
    } catch (err) {
      const errorResult = JSON.stringify({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
      writeIpcResultFile(resultFilePath, errorResult);
      logger.error(
        { sourceGroup, pkg, err },
        'Skill installation via IPC failed',
      );
    }
  } else {
    logger.warn(
      { data },
      'Invalid install_skill request - missing required fields',
    );
  }
}

export async function processIpcUninstallSkill(
  input: IpcSkillRegistryInput,
): Promise<void> {
  const { data, sourceGroup, SAFE_REQUEST_ID_RE } = input;
  if (data.skillId && data.requestId) {
    const skillId = data.skillId;
    const requestId = data.requestId;
    if (!SAFE_REQUEST_ID_RE.test(requestId)) {
      logger.warn(
        { sourceGroup, requestId },
        'Rejected uninstall_skill request with invalid requestId',
      );
      return;
    }
    const tasksDir = path.join(DATA_DIR, 'ipc', sourceGroup, 'tasks');
    const tasksDirResolved = path.resolve(tasksDir);
    const resultFileName = `uninstall_skill_result_${requestId}.json`;
    const resultFilePath = path.resolve(tasksDir, resultFileName);
    if (!resultFilePath.startsWith(`${tasksDirResolved}${path.sep}`)) {
      logger.warn(
        { sourceGroup, requestId, resultFilePath },
        'Rejected uninstall_skill request with unsafe result file path',
      );
      return;
    }

    try {
      const result = await deleteSkillForUser(skillId);
      writeIpcResultFile(resultFilePath, JSON.stringify(result));
      logger.info(
        { sourceGroup, skillId, success: result.success },
        'Skill uninstall via IPC completed',
      );
    } catch (err) {
      const errorResult = JSON.stringify({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
      writeIpcResultFile(resultFilePath, errorResult);
      logger.error(
        { sourceGroup, skillId, err },
        'Skill uninstall via IPC failed',
      );
    }
  } else {
    logger.warn(
      { data },
      'Invalid uninstall_skill request - missing required fields',
    );
  }
}
