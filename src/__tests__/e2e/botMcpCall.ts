import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

/** Where the bot's MCP server listens and the token an agent calls it with, as the bot hands both to the agent's CLI or server. */
export interface BotMcpEndpoint {
  url?: string;
  headers?: Record<string, string>;
}

/** An agent's open connection to the bot's MCP server. */
export interface BotMcpConnection {
  /** Call `toolName`; the result's text, behind `error: ` for a refused call. */
  callTool: (toolName: string, args: Record<string, unknown>) => Promise<string>;
  close: () => Promise<void>;
}

/** @description Connect to the bot's MCP server the way an agent does: one client for all its calls, those made together too. */
export async function connectBotMcp(server: BotMcpEndpoint, clientName: string): Promise<BotMcpConnection> {
  if (!server.url) throw new Error('the bot MCP server has no url');
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } }));
  return {
    callTool: async (toolName, args) => {
      const result = CallToolResultSchema.parse(await client.callTool({ name: toolName, arguments: args }));
      const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
      return result.isError ? `error: ${text}` : text;
    },
    close: () => client.close(),
  };
}

/** @description One call of `toolName` over a connection of its own ({@link connectBotMcp}). */
export async function callBotMcpTool(server: BotMcpEndpoint, clientName: string, toolName: string, args: Record<string, unknown>): Promise<string> {
  const connection = await connectBotMcp(server, clientName);
  try {
    return await connection.callTool(toolName, args);
  } finally {
    await connection.close();
  }
}
