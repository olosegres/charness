import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';

/** Where the bot's MCP server listens and the token an agent calls it with, as the bot hands both to the agent's CLI or server. */
export interface BotMcpEndpoint {
  url?: string;
  headers?: Record<string, string>;
}

/** @description Call `toolName` of the bot's MCP server the way an agent does; the result's text, behind `error: ` for a refused call. */
export async function callBotMcpTool(server: BotMcpEndpoint, clientName: string, toolName: string, args: Record<string, unknown>): Promise<string> {
  if (!server.url) throw new Error('the bot MCP server has no url');
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } }));
  try {
    const result = CallToolResultSchema.parse(await client.callTool({ name: toolName, arguments: args }));
    const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    return result.isError ? `error: ${text}` : text;
  } finally {
    await client.close();
  }
}
