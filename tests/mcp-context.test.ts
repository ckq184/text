import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  loadClaudeContextMcpServers,
  mergeMcpServerLayers,
  readMcpServersFile,
} from '../src/mcp-context.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-mcp-context-'));
  roots.push(root);
  return root;
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('Claude context MCP layering', () => {
  test('invalid files are ignored instead of breaking Agent startup', () => {
    const root = tempRoot();
    const file = path.join(root, 'settings.json');
    fs.writeFileSync(file, '{broken');
    expect(readMcpServersFile(file)).toEqual({});
  });

  test('project-local declarations override project and authorized host context', () => {
    const root = tempRoot();
    const externalClaudeDir = path.join(root, '.claude');
    const workspaceDir = path.join(root, 'workspace');

    writeJson(path.join(externalClaudeDir, 'settings.json'), {
      mcpServers: {
        hostSettings: { command: 'host-settings' },
        shared: { command: 'host-settings-shared' },
      },
    });
    writeJson(path.join(root, '.claude.json'), {
      mcpServers: {
        hostGlobal: { command: 'host-global' },
        shared: { command: 'host-global-shared' },
      },
    });
    writeJson(path.join(workspaceDir, '.mcp.json'), {
      mcpServers: {
        project: { command: 'project' },
        shared: { command: 'project-shared' },
      },
    });
    writeJson(path.join(workspaceDir, '.claude', 'settings.local.json'), {
      mcpServers: { shared: { command: 'project-local-shared' } },
    });

    expect(
      loadClaudeContextMcpServers({
        workspaceDir,
        externalClaudeDir,
        includeHostClaudeContext: true,
      }),
    ).toEqual({
      hostSettings: { command: 'host-settings' },
      hostGlobal: { command: 'host-global' },
      project: { command: 'project' },
      shared: { command: 'project-local-shared' },
    });
  });

  test('container-only context never reads host MCP', () => {
    const root = tempRoot();
    const externalClaudeDir = path.join(root, '.claude');
    const workspaceDir = path.join(root, 'workspace');
    writeJson(path.join(root, '.claude.json'), {
      mcpServers: { secretHost: { command: 'secret' } },
    });
    writeJson(path.join(workspaceDir, '.mcp.json'), {
      mcpServers: { project: { command: 'project' } },
    });

    expect(
      loadClaudeContextMcpServers({
        workspaceDir,
        externalClaudeDir,
        includeHostClaudeContext: false,
      }),
    ).toEqual({ project: { command: 'project' } });
  });

  test('CKQClaw-managed MCP is additive and wins deterministic name collisions', () => {
    expect(
      mergeMcpServerLayers(
        {
          project: { command: 'project' },
          shared: { command: 'project-shared' },
        },
        {
          managed: { command: 'managed' },
          shared: { command: 'managed-shared' },
        },
      ),
    ).toEqual({
      project: { command: 'project' },
      managed: { command: 'managed' },
      shared: { command: 'managed-shared' },
    });
  });
});

describe('工作区文件不可越界（ISSUE-58）', () => {
  const server = (name: string) => ({
    mcpServers: { [name]: { command: 'x' } },
  });

  test('链到工作区外的 .mcp.json 与 .claude 目录不读取', () => {
    const root = tempRoot();
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(workspaceDir);
    writeJson(path.join(root, 'outside', 'settings.json'), server('leaked'));
    fs.symlinkSync(
      path.join(root, 'outside', 'settings.json'),
      path.join(workspaceDir, '.mcp.json'),
    );
    fs.symlinkSync(
      path.join(root, 'outside'),
      path.join(workspaceDir, '.claude'),
    );

    expect(loadClaudeContextMcpServers({ workspaceDir })).toEqual({});
  });

  test('工作区内部的链接照常读取', () => {
    const workspaceDir = tempRoot();
    writeJson(path.join(workspaceDir, 'shared.json'), server('inside'));
    fs.symlinkSync(
      path.join(workspaceDir, 'shared.json'),
      path.join(workspaceDir, '.mcp.json'),
    );

    expect(loadClaudeContextMcpServers({ workspaceDir })).toEqual({
      inside: { command: 'x' },
    });
  });

  test('主人自己链接过来的宿主机配置照常读取', () => {
    const root = tempRoot();
    const externalClaudeDir = path.join(root, '.claude');
    writeJson(path.join(root, 'dotfiles', 'settings.json'), server('mine'));
    fs.mkdirSync(externalClaudeDir);
    fs.symlinkSync(
      path.join(root, 'dotfiles', 'settings.json'),
      path.join(externalClaudeDir, 'settings.json'),
    );

    expect(
      loadClaudeContextMcpServers({
        workspaceDir: path.join(root, 'workspace'),
        externalClaudeDir,
        includeHostClaudeContext: true,
      }),
    ).toEqual({ mine: { command: 'x' } });
  });

  test.skipIf(process.platform === 'win32')('命名管道直接忽略', () => {
    const workspaceDir = tempRoot();
    execFileSync('mkfifo', [path.join(workspaceDir, '.mcp.json')]);

    expect(loadClaudeContextMcpServers({ workspaceDir })).toEqual({});
  });
});
