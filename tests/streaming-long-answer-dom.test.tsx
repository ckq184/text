// @vitest-environment happy-dom
// 长回答流式时，前面已经显示的内容不能被裁掉。

import { expect, test } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { StreamingDisplay } from '../web/src/components/chat/StreamingDisplay';
import { useChatStore } from '../web/src/stores/chat';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

test('超过 3000 字的回答仍从开头显示', () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  act(() => {
    useChatStore.setState({
      streaming: {
        g: {
          partialText: `开头第一段。\n\n${'很长的内容。'.repeat(1000)}`,
          thinkingText: '',
          isThinking: false,
          activeTools: [],
          recentEvents: [],
          traceEvents: [],
          taskStates: {},
        } as never,
      },
    });
    root.render(<StreamingDisplay groupJid="g" isWaiting />);
  });

  expect(container.textContent).toContain('开头第一段。');
  act(() => root.unmount());
});
