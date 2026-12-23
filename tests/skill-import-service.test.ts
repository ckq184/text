import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  importSkillsFromGit,
  importSkillsFromZip,
  runCommandWithDirectoryQuota,
} from '../src/skill-import-service.js';

let tempDir: string;
let targetRoot: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-import-test-'));
  targetRoot = path.join(tempDir, 'skills');
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function createSkillArchive(skills: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [id, description] of Object.entries(skills)) {
    zip.addFile(
      `bundle/${id}/SKILL.md`,
      Buffer.from(`---\nname: ${id}\ndescription: ${description}\n---\n`),
    );
    zip.addFile(
      `bundle/${id}/references/example.md`,
      Buffer.from('# reference'),
    );
  }
  return zip.toBuffer();
}

const MB = 1024 * 1024;

/** 返回中央目录各记录的起始偏移（测试包无注释，签名扫描即可）。 */
function centralRecords(zip: Buffer): number[] {
  const offsets: number[] = [];
  const signature = Buffer.from('504b0102', 'hex');
  for (let at = zip.indexOf(signature); at >= 0; ) {
    offsets.push(at);
    at = zip.indexOf(signature, at + 4);
  }
  return offsets;
}

/** 导入并返回期间经 fs.writeSync 落盘的总字节数（adm-zip 解压走这里）。 */
function importExpectingRejection(archive: Buffer, message: RegExp): number {
  const spy = vi.spyOn(fs, 'writeSync');
  try {
    expect(() =>
      importSkillsFromZip({ archive, archiveName: 'lie.zip', targetRoot }),
    ).toThrow(message);
    return spy.mock.calls.reduce(
      (total, call) => total + (call[1] as Uint8Array).byteLength,
      0,
    );
  } finally {
    spy.mockRestore();
  }
}

describe('skill import service', () => {
  test('imports multiple skills from a ZIP archive', () => {
    const result = importSkillsFromZip({
      archive: createSkillArchive({
        review: 'Review code',
        research: 'Research',
      }),
      archiveName: 'skills.zip',
      targetRoot,
    });

    expect(result).toEqual({
      installed: ['research', 'review'],
      sourceUrl: 'skills.zip',
    });
    expect(
      fs.readFileSync(path.join(targetRoot, 'review', 'SKILL.md'), 'utf8'),
    ).toContain('Review code');
    expect(
      fs.existsSync(
        path.join(targetRoot, 'research', 'references', 'example.md'),
      ),
    ).toBe(true);
  });

  test('does not overwrite an existing skill unless replace is explicit', () => {
    fs.mkdirSync(path.join(targetRoot, 'review'), { recursive: true });
    fs.writeFileSync(path.join(targetRoot, 'review', 'SKILL.md'), 'existing');

    expect(() =>
      importSkillsFromZip({
        archive: createSkillArchive({ review: 'replacement' }),
        archiveName: 'skills.zip',
        targetRoot,
      }),
    ).toThrow('Skill already exists: review');
    expect(
      fs.readFileSync(path.join(targetRoot, 'review', 'SKILL.md'), 'utf8'),
    ).toBe('existing');

    importSkillsFromZip({
      archive: createSkillArchive({ review: 'replacement' }),
      archiveName: 'skills.zip',
      targetRoot,
      replace: true,
    });
    expect(
      fs.readFileSync(path.join(targetRoot, 'review', 'SKILL.md'), 'utf8'),
    ).toContain('replacement');
  });

  test('rolls back installed directories when metadata commit fails', () => {
    fs.mkdirSync(path.join(targetRoot, 'review'), { recursive: true });
    fs.writeFileSync(path.join(targetRoot, 'review', 'SKILL.md'), 'existing');

    expect(() =>
      importSkillsFromZip({
        archive: createSkillArchive({ review: 'replacement' }),
        archiveName: 'skills.zip',
        targetRoot,
        replace: true,
        commit: () => {
          throw new Error('manifest write failed');
        },
      }),
    ).toThrow('manifest write failed');
    expect(
      fs.readFileSync(path.join(targetRoot, 'review', 'SKILL.md'), 'utf8'),
    ).toBe('existing');
  });

  test('terminates a command when its working data exceeds the quota', async () => {
    const watchDir = path.join(tempDir, 'quota');
    fs.mkdirSync(watchDir);
    const writer = [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      'const root = process.argv[1]',
      'for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(root, String(i)), Buffer.alloc(512 * 1024))',
      'setInterval(() => {}, 1000)',
    ].join(';');

    await expect(
      runCommandWithDirectoryQuota({
        command: process.execPath,
        args: ['-e', writer, watchDir],
        watchDir,
        maxBytes: 1024 * 1024,
        timeoutMs: 5_000,
        pollIntervalMs: 10,
      }),
    ).rejects.toThrow('size limit');
  });

  test.each([0, 16])(
    'rejects a compressed entry that declares %i bytes but expands past the limit',
    (declared) => {
      const zip = new AdmZip();
      zip.addFile('lie/big.bin', Buffer.alloc(26 * MB));
      const archive = zip.toBuffer();
      expect(archive.byteLength).toBeLessThan(MB);
      // 未压缩大小：本地头偏移 22，中央目录记录偏移 24。
      archive.writeUInt32LE(declared, 22);
      archive.writeUInt32LE(declared, centralRecords(archive)[0] + 24);

      expect(importExpectingRejection(archive, /larger than/)).toBe(0);
      expect(fs.existsSync(targetRoot)).toBe(false);
    },
  );

  test('counts stored entry bytes even when the declared size is zero', () => {
    const zip = new AdmZip();
    for (const name of ['a', 'b', 'c']) {
      zip.addFile(`lie/${name}`, Buffer.alloc(name === 'a' ? 9 * MB : 1, 1));
      zip.getEntry(`lie/${name}`)!.header.method = 0;
    }
    const archive = zip.toBuffer();
    const [first, ...rest] = centralRecords(archive);
    archive.writeUInt32LE(0, first + 24);
    // 其余记录复用第一项的数据：压缩包低于上传上限，解出的总量却超限。
    for (const record of rest) {
      archive.copy(archive, record + 16, first + 16, first + 28);
      archive.copy(archive, record + 42, first + 42, first + 46);
    }

    expect(importExpectingRejection(archive, /too large/)).toBe(0);
    expect(fs.existsSync(targetRoot)).toBe(false);
  });

  // adm-zip 读目录时会为每级父目录各建一份完整路径，占用随层级平方增长。
  test.each([
    ['too deep', 'd/'.repeat(33)],
    ['too long', `${'n'.repeat(1025)}/`],
  ])('rejects a %s entry name before the directory tree is built', (_, dir) => {
    const zip = new AdmZip();
    zip.addFile(`${dir}SKILL.md`, Buffer.from('# deep'));
    expect(
      importExpectingRejection(zip.toBuffer(), /too long or too deep/),
    ).toBe(0);
    expect(fs.existsSync(targetRoot)).toBe(false);
  });

  test('checks the entry count before reading any entry', () => {
    const zip = new AdmZip();
    for (let i = 0; i < 1001; i += 1) zip.addFile(`f/${i}`, Buffer.alloc(0));
    const archive = zip.toBuffer();
    // 破坏首条记录的名字长度：若先读条目，报的就不是条目数错误。
    archive.writeUInt16LE(0xffff, centralRecords(archive)[0] + 28);
    expect(importExpectingRejection(archive, /invalid number of entries/)).toBe(
      0,
    );
  });

  test('imports a skill nested as deep as the limit allows', () => {
    const zip = new AdmZip();
    zip.addFile('ok/SKILL.md', Buffer.from('---\nname: ok\n---\n'));
    zip.addFile(`ok/${'d/'.repeat(31)}文件.md`, Buffer.from('x'));
    const result = importSkillsFromZip({
      archive: zip.toBuffer(),
      archiveName: 'ok.zip',
      targetRoot,
    });
    expect(result.installed).toEqual(['ok']);
    expect(
      fs.existsSync(path.join(targetRoot, 'ok', 'd/'.repeat(31), '文件.md')),
    ).toBe(true);
  });

  test('rejects path traversal and unsafe Git URLs before writing files', async () => {
    const zip = new AdmZip();
    zip.addFile('safe/SKILL.md', Buffer.from('# unsafe'));
    zip.getEntries()[0].entryName = '../escaped/SKILL.md';
    expect(() =>
      importSkillsFromZip({
        archive: zip.toBuffer(),
        archiveName: 'unsafe.zip',
        targetRoot,
      }),
    ).toThrow(/path traversal|unsafe absolute path/);

    await expect(
      importSkillsFromGit({ url: 'https://127.0.0.1/skills.git', targetRoot }),
    ).rejects.toThrow('Refused Git URL');
    expect(fs.existsSync(targetRoot)).toBe(false);
  });
});
