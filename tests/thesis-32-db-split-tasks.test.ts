/**
 * THESIS-32：db.ts 任务域拆分契约。
 *
 * 锁定四件事：
 * 1. 51 个任务函数与 5 个通知载荷类型由 src/db/tasks.ts 定义，src/db.ts 不再定义；
 * 2. src/db.ts 经 './db/tasks.js' 再导出全部函数与类型；
 * 3. 再导出恒等：db[name] === tasks[name]；
 * 4. 生产代码不得绕过 src/db.ts 直接导入 src/db/**。
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

/** 任务定义 / 运行 / 通知 / 日志访问器（base e3aa7dc: src/db.ts:1227–4530 + :8373–8388）。 */
const TASK_FUNCTIONS = [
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
  'recordTaskRunNotificationReceipt',
  'recordGroupWorkspaceProjectionFailureAndFinalize',
  'replaceTaskRunNotificationReceipt',
  'finalizeTaskRunNotificationIfPending',
  'claimNextTaskRunNotification',
  'finalizeExpiredTaskRunNotificationAttempts',
  'renewTaskRunNotificationLease',
  'completeTaskRunNotificationAttempt',
  'getNextTaskRunWakeAt',
  'getNextScheduledTaskWakeAt',
  'logTaskRun',
  'logTaskRunStart',
  'updateTaskRunLog',
  'cleanupStaleRunningLogs',
  'cleanupOldTaskRunLogs',
  'getTaskRunLogs',
] as const;

const TASK_TYPES = [
  'TaskRunTextNotificationPayload',
  'TaskRunAtomicNotificationPayload',
  'TaskRunNotificationPayload',
  'TaskRunNotificationReceipt',
  'ClaimedTaskRunNotification',
] as const;

/** 取 `export { ... } from './db/tasks.js'` 花括号内的名称集合。 */
function namesInExportBlock(source: string, kind: 'export' | 'export type') {
  const pattern = new RegExp(
    `${kind}\\s*\\{([^}]*)\\}\\s*from\\s*'\\./db/tasks\\.js'`,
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
  test('src/db/tasks.ts 定义 51 个任务函数', () => {
    const source = read('src/db/tasks.ts');
    expect(TASK_FUNCTIONS).toHaveLength(51);
    for (const name of TASK_FUNCTIONS) {
      expect(source, `${name} 应定义在 src/db/tasks.ts`).toMatch(
        new RegExp(`export function ${name}\\b`),
      );
    }
  });

  test('src/db/tasks.ts 定义 5 个通知载荷类型', () => {
    const source = read('src/db/tasks.ts');
    expect(TASK_TYPES).toHaveLength(5);
    for (const name of TASK_TYPES) {
      expect(source, `${name} 应定义在 src/db/tasks.ts`).toMatch(
        new RegExp(`export (interface|type) ${name}\\b`),
      );
    }
  });

  test('src/db.ts 不再定义任务域符号，只从 ./db/tasks.js 再导出', () => {
    const source = read('src/db.ts');
    for (const name of TASK_FUNCTIONS) {
      expect(source, `${name} 不应仍定义在 src/db.ts`).not.toMatch(
        new RegExp(`export function ${name}\\b`),
      );
    }
    for (const name of TASK_TYPES) {
      expect(source, `${name} 不应仍定义在 src/db.ts`).not.toMatch(
        new RegExp(`export (interface|type) ${name}\\b`),
      );
    }

    const valueExports = namesInExportBlock(source, 'export');
    for (const name of TASK_FUNCTIONS) {
      expect(valueExports, `src/db.ts 应再导出 ${name}`).toContain(name);
    }
    const typeExports = namesInExportBlock(source, 'export type');
    for (const name of TASK_TYPES) {
      expect(typeExports, `src/db.ts 应再导出类型 ${name}`).toContain(name);
    }
  });

  test('再导出恒等：db[name] === tasks[name]', async () => {
    const db = await import('../src/db.js');
    const tasks = await import('../src/db/tasks.js');
    for (const name of TASK_FUNCTIONS) {
      expect(typeof tasks[name], `${name} 应为函数`).toBe('function');
      expect(db[name], `${name} 经 db.js 再导出应恒等`).toBe(tasks[name]);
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

  test('src/db/tasks.ts 不以运行时值导入 ../db.js（避免反向环）', () => {
    const source = read('src/db/tasks.ts');
    // 允许 `typeof import('../db.js').storeMessageDirect` 这一处类型查询。
    const withoutTypeQuery = source.replace(
      /typeof\s+import\('\.\.\/db\.js'\)/g,
      '',
    );
    expect(withoutTypeQuery).not.toContain("'../db.js'");
    expect(withoutTypeQuery).not.toContain('"../db.js"');
  });

  test('生产入口仍可用：db.js 暴露 initDatabase 与任务访问器', async () => {
    const db = await import('../src/db.js');
    expect(typeof db.initDatabase).toBe('function');
    expect(typeof db.closeDatabase).toBe('function');
    expect(typeof db.createTask).toBe('function');
    expect(typeof db.getTaskRunLogs).toBe('function');
  });
});
