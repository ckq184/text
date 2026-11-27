import { beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

vi.mock('../web/src/api/client', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

import { api } from '../web/src/api/client';
import {
  useMcpServersStore,
  type McpServer,
} from '../web/src/stores/mcp-servers';
import {
  buildMcpPolicyOptions,
  mcpServerEndpoint,
} from '../web/src/utils/mcp-servers';

const server = (overrides: Partial<McpServer> = {}): McpServer => ({
  id: 'github',
  command: 'npx',
  enabled: true,
  addedAt: '2026-07-14T00:00:00.000Z',
  ...overrides,
});

describe('single-list MCP frontend behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useMcpServersStore.setState({
      servers: [],
      loading: false,
      error: null,
      syncing: false,
    });
  });

  test('loads one list without scope or conflict bookkeeping', async () => {
    vi.mocked(api.get).mockResolvedValue({
      servers: [
        server({ envKeys: undefined, headerKeys: undefined }),
        server({ id: 'remote', type: 'http', url: 'https://example.test' }),
      ],
    });

    await useMcpServersStore.getState().loadServers();

    expect(api.get).toHaveBeenCalledWith('/api/mcp-servers');
    const state = useMcpServersStore.getState();
    expect(state.servers.map((item) => item.id)).toEqual(['github', 'remote']);
    expect(state.servers[0]).toMatchObject({ envKeys: [], headerKeys: [] });
    expect(state.servers[0]).not.toHaveProperty('source');
    expect(state.servers[0]).not.toHaveProperty('sourceKey');
    expect(state.servers[0]).not.toHaveProperty('memberAccess');
  });

  test('uses bare id endpoints for detail, update, toggle and delete', async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce({ servers: [] })
      .mockResolvedValueOnce({ server: server() })
      .mockResolvedValue({ servers: [] });
    vi.mocked(api.post).mockResolvedValue({ server: server() });
    vi.mocked(api.patch).mockResolvedValue({ success: true });
    vi.mocked(api.delete).mockResolvedValue({ success: true });

    const store = useMcpServersStore.getState();
    await store.addServer({
      id: 'platform',
      command: 'platform-mcp',
    });
    expect(api.post).toHaveBeenCalledWith('/api/mcp-servers', {
      id: 'platform',
      command: 'platform-mcp',
    });

    await store.getServer('git/hub');
    expect(api.get).toHaveBeenCalledWith('/api/mcp-servers/git%2Fhub');

    await store.updateServer('platform', { description: 'updated' });
    expect(api.patch).toHaveBeenCalledWith('/api/mcp-servers/platform', {
      description: 'updated',
    });

    await store.toggleServer('github', false);
    expect(api.patch).toHaveBeenCalledWith('/api/mcp-servers/github', {
      enabled: false,
    });

    await store.deleteServer('github');
    expect(api.delete).toHaveBeenCalledWith('/api/mcp-servers/github');
  });

  test('Agent picker values are bare ids and exclude disabled servers', () => {
    const options = buildMcpPolicyOptions([
      server(),
      server({ id: 'disabled', enabled: false }),
      server({ id: 'remote', type: 'http', url: 'https://example.test' }),
    ]);

    expect(options.map((option) => option.id)).toEqual(['github', 'remote']);
    expect(options[0].name).toBe('github');
    expect(mcpServerEndpoint('github')).toBe('/api/mcp-servers/github');
  });

  test('MCP UI and store no longer expose scope or member access', () => {
    const files = [
      'web/src/pages/McpServersPage.tsx',
      'web/src/components/mcp-servers/AddMcpServerDialog.tsx',
      'web/src/components/mcp-servers/McpServerCard.tsx',
      'web/src/components/mcp-servers/McpServerDetail.tsx',
      'web/src/stores/mcp-servers.ts',
      'web/src/utils/mcp-servers.ts',
    ];
    for (const file of files) {
      const source = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
      for (const removed of [
        'memberAccess',
        'sourceKey',
        'McpServerSource',
        '?source=',
        'conflictSources',
        'runtimeAvailable',
      ]) {
        expect(source, `${file} still contains ${removed}`).not.toContain(
          removed,
        );
      }
    }
    const page = fs.readFileSync(
      path.join(process.cwd(), 'web/src/pages/McpServersPage.tsx'),
      'utf8',
    );
    expect(page).not.toContain('系统 MCP');
    expect(page).not.toContain('我的 MCP');
  });

  test('toggle failures preserve the loaded list and reject for row-level feedback', async () => {
    const current = server();
    useMcpServersStore.setState({
      servers: [current],
      error: null,
    });
    vi.mocked(api.patch).mockRejectedValue(new Error('connection refused'));

    await expect(
      useMcpServersStore.getState().toggleServer(current.id, false),
    ).rejects.toThrow('connection refused');

    expect(useMcpServersStore.getState()).toMatchObject({
      servers: [current],
      error: null,
    });
  });

  test('renders selection and toggle as sibling native controls', () => {
    const filePath = path.join(
      process.cwd(),
      'web/src/components/mcp-servers/McpServerCard.tsx',
    );
    const source = ts.createSourceFile(
      filePath,
      fs.readFileSync(filePath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const nativeButtons: ts.JsxElement[] = [];
    const switches: ts.JsxSelfClosingElement[] = [];
    const customButtonRoles: ts.JsxAttribute[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isJsxElement(node) &&
        node.openingElement.tagName.getText(source) === 'button'
      ) {
        nativeButtons.push(node);
      }
      if (
        ts.isJsxSelfClosingElement(node) &&
        node.tagName.getText(source) === 'Switch'
      ) {
        switches.push(node);
      }
      if (ts.isJsxAttribute(node) && node.name.getText(source) === 'role') {
        const value = node.initializer?.getText(source).replaceAll('"', '');
        if (value === 'button') customButtonRoles.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(nativeButtons).toHaveLength(1);
    expect(switches).toHaveLength(1);
    expect(customButtonRoles).toHaveLength(0);
    expect(
      nativeButtons[0].openingElement.attributes.properties.some(
        (attribute) =>
          ts.isJsxAttribute(attribute) &&
          attribute.name.getText(source) === 'aria-pressed',
      ),
    ).toBe(true);

    let ancestor: ts.Node | undefined = switches[0].parent;
    while (ancestor) {
      expect(nativeButtons).not.toContain(ancestor);
      ancestor = ancestor.parent;
    }
  });
});
