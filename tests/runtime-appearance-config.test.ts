import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'appearance-config-'));

vi.mock('../src/config.js', () => ({
  ASSISTANT_NAME: 'CKQClaw',
  DATA_DIR: tmpDir,
}));

const runtime = await import('../src/runtime-config.js');

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('system brand migration', () => {
  test('ignores a saved site name and keeps the main Agent appearance', () => {
    runtime.saveAppearanceConfig({
      aiName: 'Legacy bot',
      aiAvatarEmoji: '🦀',
      aiAvatarColor: '#123456',
      aiAvatarUrl: '/api/auth/avatars/system-agent-before.png',
      aiAvatarMode: 'brand',
    });

    const file = path.join(tmpDir, 'config', 'appearance.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).not.toHaveProperty('appName');
    fs.writeFileSync(file, JSON.stringify({ ...saved, appName: 'Team Claw' }));

    expect(runtime.getAppearanceConfig()).toEqual({
      appName: 'CKQClaw',
      aiName: 'Legacy bot',
      aiAvatarEmoji: '🦀',
      aiAvatarColor: '#123456',
      aiAvatarUrl: '/api/auth/avatars/system-agent-before.png',
      aiAvatarMode: 'brand',
    });
  });

  test('can clear the global main Agent image without resetting its fallback', () => {
    expect(runtime.saveAppearanceConfig({ aiAvatarUrl: null })).toMatchObject({
      aiAvatarEmoji: '🦀',
      aiAvatarColor: '#123456',
      aiAvatarUrl: null,
      aiAvatarMode: 'brand',
    });
  });
});
