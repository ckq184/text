import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

/** ISSUE-58：服务不跟随容器放下的链接，也不打开它放下的命名管道。 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'container-links-'));
const previousHome = process.env.HOME;

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { buildVolumeMounts } = await import('../src/container-runner.js');
const { saveDownloadedFile } = await import('../src/im-downloader.js');

beforeAll(() => {
  fs.mkdirSync(path.join(root, 'db'), { recursive: true });
  // 宿主机 Claude 配置指向临时家目录，不读开发者的真实文件。
  process.env.HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  db.initDatabase();
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function mount(folder: string) {
  buildVolumeMounts(
    {
      name: folder,
      folder,
      added_at: new Date().toISOString(),
      is_home: false,
    } as never,
    false,
  );
}

function sessionDir(folder: string): string {
  const dir = path.join(root, 'sessions', folder, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 工作区外的目录，里面一个文件。 */
function victim(name: string): { dir: string; file: string } {
  const dir = path.join(root, 'victims', name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'keep.txt');
  fs.writeFileSync(file, 'keep');
  return { dir, file };
}

describe('容器可写的会话目录', () => {
  test.each(['skills', 'orphaned-skills'])(
    '%s 是链接时只删链接，目标目录不变',
    (name) => {
      const folder = `dir-link-${name}`;
      const target = victim(folder);
      const session = sessionDir(folder);
      fs.symlinkSync(target.dir, path.join(session, name));
      // skills 里有真实条目时，服务才会把它们移进 orphaned-skills。
      if (name === 'orphaned-skills') {
        fs.mkdirSync(path.join(session, 'skills', 'stray'), {
          recursive: true,
        });
      }

      mount(folder);

      expect(fs.readdirSync(target.dir)).toEqual(['keep.txt']);
    },
  );

  test.each(['settings.json', '.ckqclaw-native-settings.json', '.claude.json'])(
    '%s 是链接时只删链接，目标文件不变',
    (name) => {
      const folder = `file-link-${name.replace(/\W/g, '')}`;
      const target = victim(folder);
      const link = path.join(sessionDir(folder), name);
      fs.symlinkSync(target.file, link);

      mount(folder);

      expect(fs.readFileSync(target.file, 'utf8')).toBe('keep');
      expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    },
  );

  test.skipIf(process.platform === 'win32')(
    'settings.json 是命名管道时不会卡住',
    () => {
      const folder = 'fifo-settings';
      const pipe = path.join(sessionDir(folder), 'settings.json');
      execFileSync('mkfifo', [pipe]);

      mount(folder);

      expect(fs.lstatSync(pipe, { throwIfNoEntry: false })).toBeUndefined();
    },
  );
});

describe('渠道文件落盘', () => {
  const today = new Date().toISOString().slice(0, 10);

  test.each([
    ['downloads', ['downloads']],
    ['日期目录', ['downloads', 'feishu', today]],
  ])('%s 链到工作区外时拒绝写入', async (_label, segments) => {
    const folder = `download-link-${segments.length}`;
    const target = victim(folder);
    const link = path.join(root, 'groups', folder, ...segments);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target.dir, link);

    await expect(
      saveDownloadedFile(folder, 'feishu', 'note.txt', Buffer.from('x')),
    ).rejects.toThrow(/outside the workspace/);
    expect(fs.readdirSync(target.dir)).toEqual(['keep.txt']);
  });
});
