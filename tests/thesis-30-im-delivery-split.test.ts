import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

/**
 * THESIS-30 结构契约：IM 投递、系统通知、任务附件、指示器与周期性流式缓冲
 * 已从 src/index.ts 迁至 src/im-delivery/**，且新模块不反向依赖宿主编排文件。
 */

const root = path.resolve(import.meta.dirname, '..');
const read = (relative: string): string =>
  fs.readFileSync(path.join(root, relative), 'utf8');

const MODULE_FUNCTIONS: Record<string, string[]> = {
  'src/im-delivery/outbox.ts': [
    'bindChannelOutboxScope',
    'channelOutboxRefForInput',
    'deliverScopedChannelOutput',
  ],
  'src/im-delivery/send.ts': [
    'retryImOperation',
    'sendImWithRetry',
    'clearImSendFailureCount',
  ],
  'src/im-delivery/notices.ts': [
    'deliverChannelManualReconciliationNotice',
    'deliverIndependentChannelSystemNotice',
    'resolveSystemNoticeRoute',
    'deliverProactiveTailInterruptionNotice',
    'deliverContainerImageUnavailableNotice',
    'deliverProactiveFinalFallback',
    'resolveDurableChannelRoute',
    'sendSystemMessage',
  ],
  'src/im-delivery/attachments.ts': [
    'sendTaskImageWithRetry',
    'sendTaskFileWithRetry',
  ],
  'src/im-delivery/indicators.ts': [
    'setTyping',
    'clearStandaloneProcessingIndicator',
    'clearStandaloneProcessingIndicatorsForMessages',
    'trackProcessingIndicator',
    'untrackProcessingIndicator',
    'trackTypingIndicator',
    'untrackTypingIndicator',
    'clearTrackedTypingIndicator',
    'clearTrackedProcessingIndicators',
  ],
  'src/im-delivery/streaming-buffer.ts': [
    'encodeJidForFilename',
    'decodeJidFromFilename',
    'flushStreamingBuffer',
    'recoverStreamingBuffer',
    'cleanStreamingBufferDir',
    'startStreamingBuffer',
    'stopStreamingBuffer',
  ],
};

const MODULE_STATE: Record<string, string[]> = {
  'src/im-delivery/outbox.ts': ['ChannelOutboxDeliveryRef'],
  'src/im-delivery/send.ts': [
    'IM_SEND_MAX_RETRIES',
    'IM_SEND_RETRY_DELAY_MS',
    'imSendFailCounts',
    'IM_SEND_FAIL_THRESHOLD',
  ],
  'src/im-delivery/notices.ts': ['CHANNEL_MANUAL_RECONCILIATION_NOTICE'],
  'src/im-delivery/indicators.ts': [
    'trackedProcessingIndicators',
    'trackedTypingIndicators',
  ],
  'src/im-delivery/streaming-buffer.ts': [
    'STREAMING_BUFFER_DIR',
    'STREAMING_BUFFER_INTERVAL_MS',
    'streamingBufferInterval',
  ],
};

const ALL_FUNCTIONS = Object.values(MODULE_FUNCTIONS).flat();
const ALL_STATE = Object.values(MODULE_STATE).flat();

/** 剥离块注释与行注释，避免注释里的伪声明满足结构断言。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function definesFunction(source: string, name: string): boolean {
  return new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*(?:<[^>]*>)?\\s*\\(`,
  ).test(stripComments(source));
}

function declaresState(source: string, name: string): boolean {
  return new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|interface)\\s+${name}\\b`,
  ).test(stripComments(source));
}

function importBlock(source: string, modulePath: string): string {
  const escaped = modulePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(
    new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'${escaped}'`),
  );
  return match?.[1] ?? '';
}

describe('THESIS-30 IM 投递拆分边界', () => {
  const index = read('src/index.ts');

  test('index.ts 不再定义被搬函数与模块状态', () => {
    for (const name of ALL_FUNCTIONS) {
      expect(definesFunction(index, name), `${name} 仍定义在 index.ts`).toBe(
        false,
      );
    }
    for (const name of ALL_STATE) {
      expect(declaresState(index, name), `${name} 仍声明在 index.ts`).toBe(
        false,
      );
    }
  });

  test('index.ts 经新模块 import 全部搬出符号', () => {
    expect(index).toMatch(/from '\.\/im-delivery\/outbox\.js'/);
    expect(index).toMatch(/from '\.\/im-delivery\/send\.js'/);
    expect(index).toMatch(/from '\.\/im-delivery\/notices\.js'/);
    expect(index).toMatch(/from '\.\/im-delivery\/attachments\.js'/);
    expect(index).toMatch(/from '\.\/im-delivery\/indicators\.js'/);
    expect(index).toMatch(/from '\.\/im-delivery\/streaming-buffer\.js'/);
    expect(index).toMatch(/from '\.\/im-delivery\/host\.js'/);

    const expected: Record<string, string[]> = {
      './im-delivery/outbox.js': [
        'bindChannelOutboxScope',
        'channelOutboxRefForInput',
        'ChannelOutboxDeliveryRef',
      ],
      './im-delivery/send.js': ['sendImWithRetry', 'clearImSendFailureCount'],
      './im-delivery/notices.js': [
        'sendSystemMessage',
        'deliverChannelManualReconciliationNotice',
        'deliverProactiveTailInterruptionNotice',
        'deliverContainerImageUnavailableNotice',
        'deliverProactiveFinalFallback',
      ],
      './im-delivery/attachments.js': [
        'sendTaskImageWithRetry',
        'sendTaskFileWithRetry',
      ],
      './im-delivery/indicators.js': [
        'setTyping',
        'clearStandaloneProcessingIndicator',
        'clearStandaloneProcessingIndicatorsForMessages',
        'trackProcessingIndicator',
        'untrackProcessingIndicator',
        'trackTypingIndicator',
        'clearTrackedTypingIndicator',
        'clearTrackedProcessingIndicators',
      ],
      './im-delivery/streaming-buffer.js': [
        'cleanStreamingBufferDir',
        'recoverStreamingBuffer',
        'startStreamingBuffer',
        'stopStreamingBuffer',
      ],
      './im-delivery/host.js': ['setImDeliveryHost'],
    };

    for (const [modulePath, names] of Object.entries(expected)) {
      const block = importBlock(index, modulePath);
      expect(block, `缺少 import：${modulePath}`).not.toBe('');
      for (const name of names) {
        expect(block, `${modulePath} 的 import 缺少 ${name}`).toMatch(
          new RegExp(`\\b${name}\\b`),
        );
      }
    }
  });

  test('每个新模块定义其负责的函数与状态', () => {
    for (const [relativePath, names] of Object.entries(MODULE_FUNCTIONS)) {
      const source = read(relativePath);
      for (const name of names) {
        expect(
          definesFunction(source, name),
          `${relativePath} 未定义 ${name}`,
        ).toBe(true);
      }
    }
    for (const [relativePath, names] of Object.entries(MODULE_STATE)) {
      const source = read(relativePath);
      for (const name of names) {
        expect(
          declaresState(source, name),
          `${relativePath} 未声明 ${name}`,
        ).toBe(true);
      }
    }
  });

  test('新模块不反向 import 宿主编排文件', () => {
    const files = fs
      .readdirSync(path.join(root, 'src/im-delivery'))
      .filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const file of files) {
      const source = read(`src/im-delivery/${file}`);
      expect(source, `${file} 反向 import index`).not.toMatch(
        /['"]\.\.\/index(?:\.(?:js|ts|mjs))?['"]/,
      );
    }
  });

  test('宿主动作经 host 注入，失败计数复位改走 send 模块', () => {
    expect(index).toMatch(
      /setImDeliveryHost\(\{[\s\S]*?removeImGroupRecord,[\s\S]*?sendMessageWithOutcome,[\s\S]*?\}\);/,
    );
    const host = read('src/im-delivery/host.ts');
    expect(host).toMatch(
      /removeImGroupRecord\(jid: string, reason: string\): void;/,
    );
    expect(host).toMatch(/sendMessageWithOutcome\(/);
    expect(host).toMatch(/export function setImDeliveryHost\(/);

    // 计数 Map 已迁出：命令运行时复位、软解绑、整组移除各恰好一处复位。
    expect(index).not.toContain('imSendFailCounts');
    const resetSites = [
      index.slice(
        index.indexOf('resetImFailureCounters: (jid) => {'),
        index.indexOf(
          'createAutoImConversationAgent,',
          index.indexOf('resetImFailureCounters: (jid) => {'),
        ),
      ),
      index.slice(
        index.indexOf('function unbindImGroup('),
        index.indexOf('function removeImGroupRecord('),
      ),
      index.slice(
        index.indexOf('export function removeImGroupRecord('),
        index.indexOf('function resolveEffectiveFolder('),
      ),
    ];
    for (const site of resetSites) {
      expect(site).not.toBe('');
      expect(site.match(/clearImSendFailureCount\(jid\)/g)).toHaveLength(1);
    }
  });

  test('index.ts 顶部导览标注投递簇已迁出', () => {
    expect(index.slice(0, 2000)).toContain('src/im-delivery/**');
  });
});
