import { create } from 'zustand';
import { api } from '../api/client';
import { mcpServerEndpoint } from '../utils/mcp-servers';

export interface McpServer {
  id: string;
  // stdio type
  command?: string;
  args?: string[];
  envKeys?: string[];
  hasEnvSecrets?: boolean;
  // http/sse type
  type?: 'http' | 'sse';
  url?: string;
  headerKeys?: string[];
  hasHeaderSecrets?: boolean;
  // metadata
  enabled: boolean;
  importedFromHost?: boolean;
  /** @deprecated Older imported entries still expose this marker. */
  syncedFromHost?: boolean;
  description?: string;
  addedAt: string;
}

interface SyncHostResult {
  added: number;
  skipped: number;
  importedFrom?: string;
}

export interface McpServerCreate {
  id: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  type?: 'http' | 'sse';
  url?: string;
  headers?: Record<string, string>;
  description?: string;
}

interface McpServerUpdate {
  command?: string;
  args?: string[];
  env?: Record<string, string> | null;
  type?: 'http' | 'sse';
  url?: string;
  headers?: Record<string, string> | null;
  description?: string;
  enabled?: boolean;
}

interface McpServersState {
  servers: McpServer[];
  loading: boolean;
  error: string | null;
  syncing: boolean;

  loadServers: () => Promise<void>;
  addServer: (server: McpServerCreate) => Promise<void>;
  getServer: (id: string) => Promise<McpServer>;
  updateServer: (id: string, updates: McpServerUpdate) => Promise<void>;
  toggleServer: (id: string, enabled: boolean) => Promise<void>;
  deleteServer: (id: string) => Promise<void>;
  syncHostServers: () => Promise<SyncHostResult>;
}

function withSecretKeyDefaults(server: McpServer): McpServer {
  return {
    ...server,
    envKeys: server.envKeys ?? [],
    headerKeys: server.headerKeys ?? [],
  };
}

export const useMcpServersStore = create<McpServersState>((set, get) => ({
  servers: [],
  loading: false,
  error: null,
  syncing: false,

  loadServers: async () => {
    set({ loading: true });
    try {
      const data = await api.get<{ servers: McpServer[] }>('/api/mcp-servers');
      set({
        servers: data.servers.map(withSecretKeyDefaults),
        loading: false,
        error: null,
      });
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  addServer: async (server) => {
    try {
      await api.post('/api/mcp-servers', server);
      set({ error: null });
      await get().loadServers();
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  getServer: async (id) => {
    const data = await api.get<{ server: McpServer }>(mcpServerEndpoint(id));
    return withSecretKeyDefaults(data.server);
  },

  updateServer: async (id, updates) => {
    try {
      await api.patch(mcpServerEndpoint(id), updates);
      set({ error: null });
      await get().loadServers();
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  toggleServer: async (id, enabled) => {
    try {
      await api.patch(mcpServerEndpoint(id), {
        enabled,
      });
      set({ error: null });
      await get().loadServers();
    } catch (err) {
      // A row-level toggle failure must not replace the already loaded list
      // with the page-level loading error state. The card reports it inline.
      throw err;
    }
  },

  deleteServer: async (id) => {
    try {
      await api.delete(mcpServerEndpoint(id));
      set({ error: null });
      await get().loadServers();
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  },

  syncHostServers: async () => {
    set({ syncing: true, error: null });
    try {
      const result = await api.post<SyncHostResult>(
        '/api/mcp-servers/sync-host',
        {},
      );
      await get().loadServers();
      return result;
    } catch (err: any) {
      set({ error: err?.message || '同步失败，请稍后重试' });
      throw err;
    } finally {
      set({ syncing: false });
    }
  },
}));
