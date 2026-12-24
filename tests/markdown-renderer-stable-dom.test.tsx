// @vitest-environment happy-dom
// ISSUE-90：回答流式更新时，已经显示的内容不能被整块重建。

import { expect, test } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { MarkdownRenderer } from '../web/src/components/chat/MarkdownRenderer';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

test('文字增加时，已有的段落和表格节点保持不变', () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const start = '# 标题\n\n第一句。\n\n| a |\n| - |\n| 1 |\n';
  const show = (content: string) =>
    act(() => {
      root.render(<MarkdownRenderer content={content} streaming />);
    });

  show(start);
  const nodes = ['h1', 'p', 'td'].map((s) => container.querySelector(s)!);
  show(`${start}\n后面又来了一段。`);

  expect(nodes.map((node) => node.isConnected)).toEqual([true, true, true]);
  act(() => root.unmount());
});
