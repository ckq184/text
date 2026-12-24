// @vitest-environment happy-dom
// ISSUE-57：读取失败不能编辑保存；有未保存修改时关闭要先确认。

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));

vi.mock('../web/src/api/client', () => ({
  api: { get: mocks.get, put: mocks.put, post: vi.fn(), delete: vi.fn() },
  apiFetch: vi.fn(),
  computeUploadTimeoutMs: vi.fn(),
}));
vi.mock('../web/src/api/ws', () => ({
  wsManager: { send: vi.fn(), on: vi.fn(() => vi.fn()) },
}));

const { FilePanel } = await import('../web/src/components/chat/FilePanel');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let readFails = false;
const confirm = vi.fn(() => false);

const tick = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
const click = async (label: string) => {
  const el = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!el) throw new Error(`找不到按钮：${label}`);
  await act(async () => el.click());
  await tick();
};
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.includes(text),
  );
const textarea = () => document.querySelector('textarea');
const dialog = () => document.querySelector('[role="dialog"]');
async function type(value: string) {
  const el = textarea()!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const pressEscape = async () => {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await tick();
};

beforeEach(async () => {
  readFails = false;
  confirm.mockClear().mockReturnValue(false);
  window.confirm = confirm;
  mocks.put.mockReset().mockResolvedValue({});
  mocks.get.mockImplementation(async (path: string) => {
    if (path.includes('/files/content/')) {
      if (readFails) throw new Error('File too large');
      return { content: 'original' };
    }
    return {
      currentPath: '',
      files: ['notes.txt', 'notes.md'].map((name) => ({
        name,
        path: name,
        type: 'file',
        size: 8,
        modifiedAt: '2026-01-01T00:00:00.000Z',
        isSystem: false,
      })),
    };
  });
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root.render(<FilePanel groupJid="web:main" />));
  await tick();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

const openText = async () => {
  // 列表按名字排序：notes.md 在前，notes.txt 在后。
  const edits = document.querySelectorAll<HTMLElement>(
    '[aria-label="编辑文件"]',
  );
  await act(async () => edits[edits.length - 1].click());
  await tick();
};
const openMarkdown = async () => {
  await act(async () => button('notes.md')!.click());
  await tick();
};

const editors = [
  { name: '文本编辑器', open: openText, close: '关闭编辑器' },
  {
    name: 'Markdown 编辑器',
    open: async () => {
      await openMarkdown();
      await click('编辑');
    },
    close: '关闭',
  },
];

describe.each(editors)('ISSUE-57 $name', ({ open, close }) => {
  test('读取失败时显示错误，不能编辑和保存', async () => {
    readFails = true;
    await open();

    expect(dialog()?.textContent).toContain('无法读取文件内容');
    expect(textarea()).toBeNull();
    const save = button('保存');
    expect(save === undefined || save.disabled).toBe(true);
  });

  test('有未保存修改时，Esc 和关闭按钮先确认', async () => {
    await open();
    await type('changed');

    await pressEscape();
    await click(close);

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(textarea()?.value).toBe('changed');

    confirm.mockReturnValue(true);
    await click(close);
    expect(dialog()).toBeNull();
  });

  test('没有修改时直接关闭', async () => {
    await open();

    await pressEscape();

    expect(confirm).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  test('保存过程中不能继续输入，避免新内容被当成已保存', async () => {
    let finish = () => {};
    mocks.put.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await open();
    await type('changed');

    await act(async () => button('保存')!.click());
    expect(textarea()!.readOnly).toBe(true);

    await act(async () => finish());
    expect(textarea()!.readOnly).toBe(false);
  });
});
