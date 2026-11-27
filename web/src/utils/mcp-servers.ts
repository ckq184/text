interface ManagedMcpServer {
  id: string;
  enabled: boolean;
  description?: string;
}

export function mcpServerEndpoint(id: string): string {
  return `/api/mcp-servers/${encodeURIComponent(id)}`;
}

export function buildMcpPolicyOptions<T extends ManagedMcpServer>(
  servers: T[],
) {
  return servers
    .filter((server) => server.enabled)
    .map((server) => ({
      id: server.id,
      name: server.id,
      description: server.description,
    }));
}
