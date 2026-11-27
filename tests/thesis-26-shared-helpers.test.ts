import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';

import type { RegisteredGroup } from '../src/types.js';
import {
  FEISHU_IMAGE_MIME_EXTENSIONS,
  IMAGE_MIME_EXTENSIONS,
  imageExtensionForMime,
} from '../src/image-mime.js';
import {
  decodeBase64UrlPath,
  resolveFilePath,
} from '../src/file-route-paths.js';
import { formatElapsed } from '../src/utils.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thesis26-file-paths-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function hostGroup(customCwd: string): RegisteredGroup {
  return {
    name: 'Host Workspace',
    folder: 'host-workspace',
    added_at: '2026-11-27T00:00:00.000Z',
    executionMode: 'host',
    customCwd,
  };
}

describe('THESIS-26 shared image MIME map (B8)', () => {
  test('base map keeps the four avatar-accepted image types', () => {
    expect(IMAGE_MIME_EXTENSIONS).toEqual({
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
    });
    expect(Object.keys(IMAGE_MIME_EXTENSIONS)).not.toContain('image/bmp');
    expect(Object.keys(IMAGE_MIME_EXTENSIONS)).not.toContain('image/tiff');
  });

  test('feishu map keeps bmp/tiff for inbound attachment persistence', () => {
    expect(FEISHU_IMAGE_MIME_EXTENSIONS).toMatchObject({
      'image/bmp': '.bmp',
      'image/tiff': '.tiff',
    });
  });

  test('unknown types fall back to .jpg; explicit map selects its extension', () => {
    expect(imageExtensionForMime('image/tiff')).toBe('.jpg');
    expect(
      imageExtensionForMime('image/tiff', FEISHU_IMAGE_MIME_EXTENSIONS),
    ).toBe('.tiff');
    expect(imageExtensionForMime('application/octet-stream')).toBe('.jpg');
  });
});

describe('THESIS-26 shared request file path helpers (B5)', () => {
  test('base64url decode round-trips UTF-8 relative paths', () => {
    const relativePath = '目录/文件 名.txt';
    expect(
      decodeBase64UrlPath(
        Buffer.from(relativePath, 'utf8').toString('base64url'),
      ),
    ).toBe(relativePath);
  });

  test('resolves under a host customCwd', () => {
    const group = hostGroup(tmpRoot);
    expect(resolveFilePath(group, 'a/b.txt')).toBe(
      path.join(tmpRoot, 'a/b.txt'),
    );
  });

  test('still rejects path traversal above the root', () => {
    const group = hostGroup(tmpRoot);
    expect(() => resolveFilePath(group, '../escape.txt')).toThrow(
      'Path traversal detected',
    );
  });

  test('rejects an absolute path that escapes the root', () => {
    const group = hostGroup(tmpRoot);
    expect(() => resolveFilePath(group, '/etc/passwd')).toThrow(
      'Path traversal detected',
    );
  });
});

describe('THESIS-26 shared elapsed formatter (B6)', () => {
  test('formats milliseconds, seconds and minutes exactly as the cards did', () => {
    expect(formatElapsed(999)).toBe('999ms');
    expect(formatElapsed(1000)).toBe('1.0s');
    expect(formatElapsed(59_999)).toBe('60.0s');
    expect(formatElapsed(60_000)).toBe('1m 0s');
    expect(formatElapsed(61_000)).toBe('1m 1s');
  });
});
