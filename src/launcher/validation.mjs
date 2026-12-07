import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { startMcp } from '../mcp.mjs';

export function validationEndpoint(port, token) {
  return startMcp({ port, token, makeServer: () => {
    const server = new Server({ name: 'codex-bridge-connection-validation', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, () => {
      throw new McpError(ErrorCode.InvalidRequest, 'Task calls are disabled during connection validation');
    });
    return server;
  } });
}
