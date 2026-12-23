import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { groupLabel } from '../web/src/lib/group-label';
import { getMessagePreview } from '../web/src/lib/message-presentation';

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('ISSUE-47 list labels', () => {
  test('a preview leaves out folded reasoning, closed or cut off', () => {
    expect(
      getMessagePreview(
        '<details>\n<summary>x</summary>\n想法</details>\n\n你好\n世界',
      ),
    ).toBe('你好 世界');
    expect(getMessagePreview('开头 <details><summary>x')).toBe('开头');
    expect(getMessagePreview(undefined)).toBe('');
    expect(getMessagePreview('query_interrupted')).toBe('已停止');
  });

  test('the monitor shows workspace names instead of internal ids', () => {
    const groups = { 'web:a': { name: '工作区甲' } };
    expect(groupLabel(groups, 'web:a')).toBe('工作区甲');
    expect(groupLabel(groups, 'web:a#agent:1')).toBe('工作区甲（子会话）');
    expect(groupLabel(groups, 'web:a#task:1')).toBe('工作区甲（定时任务）');
    expect(groupLabel(groups, 'web:gone')).toBe('web:gone');
  });
});

describe('session sidebar copy', () => {
  test('uses useful empty-state copy without repeating context implementation details', () => {
    const sidebar = read('web/src/components/chat/SessionSidebar.tsx');
    const chatView = read('web/src/components/chat/ChatView.tsx');

    expect(sidebar).not.toContain('使用独立上下文');
    expect(sidebar).toContain("messagePreview(session) || '暂无消息'");
    expect(sidebar).not.toContain("messagePreview(session) || '独立上下文'");
    expect(chatView).toContain(
      "getMessagePreview(lastMainContent ?? group.lastMessage) || '暂无消息'",
    );
  });

  test('keeps Web session creation available alongside channel-native topics', () => {
    const sidebar = read('web/src/components/chat/SessionSidebar.tsx');
    const chatView = read('web/src/components/chat/ChatView.tsx');
    const routes = read('src/routes/agents.ts');

    expect(sidebar).toContain('{onCreateSession && (');
    expect(sidebar).not.toContain('canModify');
    expect(sidebar).not.toContain('!isTopicWorkspace && onCreateSession');
    expect(sidebar).toContain("'新建 Web 会话'");
    expect(sidebar).toContain("const sessionNoun = '会话'");
    expect(sidebar).toContain("{title || '会话'}");
    expect(sidebar).toContain(
      'onBindSession ? () => onBindSession(null) : undefined',
    );
    expect(sidebar).toContain('onBindSession && !nativeManaged');
    expect(chatView).toContain('isCreatingSession={creatingSession}');
    expect(chatView).toContain("'创建 Web 会话失败'");
    expect(routes).not.toContain(
      'Native thread workspaces do not support manual sessions',
    );
    expect(routes).toContain("source_kind: 'manual'");
  });
});
