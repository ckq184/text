/**
 * THESIS-32 / SLIM-06a / SLIM-06b：db.ts 任务域拆分契约。
 *
 * 锁定五件事：
 * 1. 43 个任务函数由 src/db/tasks.ts 定义，8 个通知函数与 5 个通知载荷类型
 *    由 src/db/task-notifications.ts 定义，src/db.ts 不再定义；
 * 2. src/db.ts 分别经 './db/tasks.js' / './db/task-notifications.js' 再导出；
 * 3. 再导出恒等：db[name] 与归属模块同名值恒等；类型在运行时被擦除，
 *    归属由「唯一定义处 + db.ts 类型导出块」逐名字断言；
 * 4. 生产代码不得绕过 src/db.ts 直接导入 src/db/**；
 * 5. 通知模块不得导入 './tasks.js'，也不得运行时导入 ../db.js（避免反向环）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

/** 任务定义 / 运行 / 日志访问器（仍留在 src/db/tasks.ts）。 */
const REMAINING_TASK_FUNCTIONS = [
  'createTask',
  'getTaskById',
  'getAllTasks',
  'getDeletedTasks',
  'pauseWorkspaceTasksForRebuild',
  'restoreWorkspaceTasksAfterFailedRebuild',
  'updateTask',
  'updateTaskWithRevision',
  'softDeleteTaskWithRevision',
  'restoreTaskWithRevision',
  'permanentlyDeleteTasksWithRevisions',
  'getDueTaskDefinitionsV2',
  'createTaskRun',
  'materializeTaskOccurrence',
  'recordTaskRunContinuationRequest',
  'getTaskRunsPendingContinuation',
  'createContinuationTaskRun',
  'settleTaskRunNeedsHuman',
  'settleTaskRunContinuationAbandoned',
  'getTaskRunById',
  'getActiveTaskRunForTask',
  'getTaskRunsForTask',
  'getTaskRunsByStatus',
  'claimNextTaskRun',
  'markTaskRunExecutionStarted',
  'failExpiredStartedTaskRuns',
  'renewTaskRunLease',
  'releaseTaskRunForRetry',
  'completeTaskRun',
  'completeIsolatedTaskRunWithWorkspaceResultIntent',
  'storeScheduledGroupPromptAndCompleteRun',
  'finalizeDeliveredGroupTaskRun',
  'storeScheduledGroupWorkspaceResultAndFinalize',
  'cancelTaskRun',
  'cancelDeliveredGroupTaskRunWithWorkspaceIntent',
  'getNextTaskRunWakeAt',
  'getNextScheduledTaskWakeAt',
  'logTaskRun',
  'logTaskRunStart',
  'updateTaskRunLog',
  'cleanupStaleRunningLogs',
  'cleanupOldTaskRunLogs',
  'getTaskRunLogs',
] as const;

/** 已搬入 src/db/task-notifications.ts 的 8 个通知函数。 */
const NOTIFICATION_FUNCTIONS = [
  'recordTaskRunNotificationReceipt',
  'recordGroupWorkspaceProjectionFailureAndFinalize',
  'replaceTaskRunNotificationReceipt',
  'finalizeTaskRunNotificationIfPending',
  'claimNextTaskRunNotification',
  'finalizeExpiredTaskRunNotificationAttempts',
  'renewTaskRunNotificationLease',
  'completeTaskRunNotificationAttempt',
] as const;

/** 已搬入 src/db/task-notifications.ts 的 5 个通知载荷类型。 */
const NOTIFICATION_TYPES = [
  'TaskRunTextNotificationPayload',
  'TaskRunAtomicNotificationPayload',
  'TaskRunNotificationPayload',
  'TaskRunNotificationReceipt',
  'ClaimedTaskRunNotification',
] as const;

/** 取指定模块 `export { ... } from '...'` 花括号内的名称集合。 */
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function namesInExportBlock(
  source: string,
  kind: 'export' | 'export type',
  module: './db/tasks.js' | './db/task-notifications.js',
) {
  const pattern = new RegExp(
    `${kind}\\s*\\{([^}]*)\\}\\s*from\\s*'${escapeRegExp(module)}'`,
    'g',
  );
  const names = new Set<string>();
  for (const match of source.matchAll(pattern)) {
    for (const raw of match[1].split(',')) {
      const name = raw.trim().replace(/^type\s+/, '');
      if (name) names.add(name);
    }
  }
  return names;
}

describe('THESIS-32 db 任务域拆分', () => {
  test('任务函数按模块归属：43 个在 tasks.ts，8 个在 task-notifications.ts', () => {
    const tasks = read('src/db/tasks.ts');
    const notifications = read('src/db/task-notifications.ts');
    expect(REMAINING_TASK_FUNCTIONS).toHaveLength(43);
    expect(NOTIFICATION_FUNCTIONS).toHaveLength(8);
    expect(
      REMAINING_TASK_FUNCTIONS.length + NOTIFICATION_FUNCTIONS.length,
    ).toBe(51);
    for (const name of REMAINING_TASK_FUNCTIONS) {
      expect(tasks, `${name} 应定义在 src/db/tasks.ts`).toMatch(
        new RegExp(`export function ${name}\\b`),
      );
    }
    for (const name of NOTIFICATION_FUNCTIONS) {
      expect(tasks, `${name} 不应再定义于 src/db/tasks.ts`).not.toMatch(
        new RegExp(`(?:export )?function ${name}\\b`),
      );
      expect(
        notifications,
        `${name} 应定义在 src/db/task-notifications.ts`,
      ).toMatch(new RegExp(`export function ${name}\\b`));
    }
  });

  test('src/db/task-notifications.ts 定义 5 个通知载荷类型，tasks.ts 不再定义', () => {
    const notifications = read('src/db/task-notifications.ts');
    const tasks = read('src/db/tasks.ts');
    expect(NOTIFICATION_TYPES).toHaveLength(5);
    for (const name of NOTIFICATION_TYPES) {
      expect(
        notifications,
        `${name} 应定义在 src/db/task-notifications.ts`,
      ).toMatch(new RegExp(`export (interface|type) ${name}\\b`));
      expect(tasks, `${name} 不应再定义于 src/db/tasks.ts`).not.toMatch(
        new RegExp(`(?:export )?(interface|type) ${name}\\b`),
      );
    }
    // §4c 批准：TaskRunRow 随 A 段迁入，tasks.ts 仅类型回导。
    expect(notifications).toMatch(/export interface TaskRunRow\b/);
    expect(tasks).not.toMatch(/(?:export )?interface TaskRunRow\b/);
  });

  test('src/db.ts 不再定义任务域符号，按模块归属再导出', () => {
    const source = read('src/db.ts');
    for (const name of [
      ...REMAINING_TASK_FUNCTIONS,
      ...NOTIFICATION_FUNCTIONS,
    ]) {
      expect(source, `${name} 不应仍定义在 src/db.ts`).not.toMatch(
        new RegExp(`(?:export )?function ${name}\\b`),
      );
    }
    for (const name of NOTIFICATION_TYPES) {
      expect(source, `${name} 不应仍定义在 src/db.ts`).not.toMatch(
        new RegExp(`(?:export )?(interface|type) ${name}\\b`),
      );
    }

    const taskValueExports = namesInExportBlock(
      source,
      'export',
      './db/tasks.js',
    );
    const notificationValueExports = namesInExportBlock(
      source,
      'export',
      './db/task-notifications.js',
    );
    for (const name of REMAINING_TASK_FUNCTIONS) {
      expect(
        taskValueExports,
        `src/db.ts 应经 tasks.js 再导出 ${name}`,
      ).toContain(name);
      expect(
        notificationValueExports,
        `${name} 不应出现在 task-notifications.js 导出块`,
      ).not.toContain(name);
    }
    for (const name of NOTIFICATION_FUNCTIONS) {
      expect(
        notificationValueExports,
        `src/db.ts 应经 task-notifications.js 再导出 ${name}`,
      ).toContain(name);
      expect(
        taskValueExports,
        `${name} 不应出现在 tasks.js 导出块`,
      ).not.toContain(name);
    }

    const taskTypeExports = namesInExportBlock(
      source,
      'export type',
      './db/tasks.js',
    );
    const notificationTypeExports = namesInExportBlock(
      source,
      'export type',
      './db/task-notifications.js',
    );
    for (const name of NOTIFICATION_TYPES) {
      expect(
        notificationTypeExports,
        `src/db.ts 应经 task-notifications.js 再导出类型 ${name}`,
      ).toContain(name);
      expect(
        taskTypeExports,
        `${name} 不应出现在 tasks.js 类型导出块`,
      ).not.toContain(name);
    }
  });

  test('再导出恒等：db[name] 与归属模块定义一致', async () => {
    const db = await import('../src/db.js');
    const tasks = await import('../src/db/tasks.js');
    const notifications = await import('../src/db/task-notifications.js');
    for (const name of REMAINING_TASK_FUNCTIONS) {
      expect(typeof tasks[name], `${name} 应为函数`).toBe('function');
      expect(db[name], `${name} 经 db.js 再导出应恒等`).toBe(tasks[name]);
    }
    for (const name of NOTIFICATION_FUNCTIONS) {
      expect(typeof notifications[name], `${name} 应为函数`).toBe('function');
      expect(db[name], `${name} 经 db.js 再导出应恒等`).toBe(
        notifications[name],
      );
    }
  });

  test('生产代码不绕过 src/db.ts 直接导入 src/db/**', () => {
    const dbDir = path.join(root, 'src', 'db').split(path.sep).join('/');
    const offenders: string[] = [];
    const staticPattern =
      /(?:^|\n)\s*(?:import|export)\b[\s\S]*?from\s+(['"])([^'"]+)\1/g;
    const dynamicPattern = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;

    const walk = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      return entries.flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return entry.name.endsWith('.ts') ? [full] : [];
      });
    };

    for (const file of walk(path.join(root, 'src'))) {
      const relative = path.relative(root, file).split(path.sep).join('/');
      if (relative === 'src/db.ts' || relative.startsWith('src/db/')) continue;
      const source = fs.readFileSync(file, 'utf8');
      const specifiers = [
        ...source.matchAll(staticPattern),
        ...source.matchAll(dynamicPattern),
      ];
      for (const match of specifiers) {
        const specifier = match[2];
        if (!specifier.startsWith('.')) continue;
        const resolved = path
          .resolve(path.dirname(file), specifier)
          .split(path.sep)
          .join('/');
        if (resolved.startsWith(`${dbDir}/`)) {
          offenders.push(`${relative}: ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  test('db 子模块不以运行时值导入 ../db.js，通知模块也不导入 tasks.ts（避免反向环）', () => {
    for (const file of ['src/db/tasks.ts', 'src/db/task-notifications.ts']) {
      const source = read(file);
      // 允许 `typeof import('../db.js').storeMessageDirect` 这一处类型查询。
      const withoutTypeQuery = source.replace(
        /typeof\s+import\('\.\.\/db\.js'\)/g,
        '',
      );
      expect(withoutTypeQuery, file).not.toContain("'../db.js'");
      expect(withoutTypeQuery, file).not.toContain('"../db.js"');
    }
    const notifications = read('src/db/task-notifications.ts');
    expect(notifications).not.toContain("'./tasks.js'");
    expect(notifications).not.toContain('"./tasks.js"');
  });

  test('生产入口仍可用：db.js 暴露 initDatabase 与任务访问器', async () => {
    const db = await import('../src/db.js');
    expect(typeof db.initDatabase).toBe('function');
    expect(typeof db.closeDatabase).toBe('function');
    expect(typeof db.createTask).toBe('function');
    expect(typeof db.getTaskRunLogs).toBe('function');
  });
});
