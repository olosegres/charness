// A stand-in MCP server over stdio for the live tests: its `ask` tool asks the user for input (MCP elicitation) and answers
// with what it was told.
'use strict';
const readline = require('node:readline');

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
/** The calls of `ask` waiting for the user, by the id of the request sent for each. */
const asking = new Map();
let nextRequestId = 1000;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === undefined) {
    const callId = asking.get(id);
    if (callId === undefined) return;
    asking.delete(id);
    send({ id: callId, result: { content: [{ type: 'text', text: `ASKED: ${JSON.stringify(result ?? error)}` }] } });
    return;
  }
  if (id === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'eliciting', version: '1' } } });
    return;
  }
  if (method === 'tools/list') {
    send({ id, result: { tools: [{ name: 'ask', description: 'Asks the user for a token.', inputSchema: { type: 'object', properties: {} } }] } });
    return;
  }
  if (method === 'tools/call') {
    const requestId = nextRequestId += 1;
    asking.set(requestId, id);
    send({ id: requestId, method: 'elicitation/create', params: { message: 'Token?', requestedSchema: { type: 'object', properties: { token: { type: 'string' } } } } });
    return;
  }
  send({ id, error: { code: -32601, message: 'unknown method' } });
});
