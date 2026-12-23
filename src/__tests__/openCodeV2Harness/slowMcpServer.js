// A stand-in MCP server over stdio for the live tests: `slow` answers after `ms` milliseconds, `echo` at once.
'use strict';
const readline = require('node:readline');

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const tools = ['slow', 'echo'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { ms: { type: 'number' } } } }));

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'bot', version: '1' } } });
    return;
  }
  if (method === 'tools/list') {
    send({ id, result: { tools } });
    return;
  }
  if (method === 'tools/call') {
    const answer = () => send({ id, result: { content: [{ type: 'text', text: `MCP-${params.name}-DONE` }] } });
    if (params.name === 'slow') setTimeout(answer, params.arguments.ms);
    else answer();
    return;
  }
  send({ id, error: { code: -32601, message: 'unknown method' } });
});
