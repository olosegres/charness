// A stand-in MCP server over stdio for the live tests: its `ask` tool asks the user for input (MCP elicitation) and answers
// with what it was told. The argument `form` picks what it asks (`forms` below).
'use strict';
const readline = require('node:readline');

const objectForm = (message, properties, required) => ({ message, requestedSchema: { type: 'object', properties, ...(required ? { required } : {}) } });
const forms = {
  // Every field type an elicitation can carry.
  ticket: objectForm('File a ticket?', {
    project: { type: 'string', title: 'Project', enum: ['alpha', 'beta'], enumNames: ['Alpha', 'Beta'] },
    labels: { type: 'array', title: 'Labels', items: { type: 'string', enum: ['bug', 'ui'] }, minItems: 1 },
    count: { type: 'integer', title: 'Count', minimum: 1, maximum: 10, default: 2 },
    ratio: { type: 'number', title: 'Ratio' },
    urgent: { type: 'boolean', title: 'Urgent' },
    summary: { type: 'string', title: 'Summary', minLength: 3 },
  }, ['project', 'labels', 'summary']),
  link: { mode: 'url', message: 'Sign in please', url: 'https://example.com/sign-in', elicitationId: 'e1' },
  // More options than a topic's keyboard holds.
  crowded: objectForm('Which one?', { pick: { type: 'string', enum: Array.from({ length: 31 }, (_, index) => `item-${index + 1}`) } }, ['pick']),
};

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
    send({ id, result: { tools: [{ name: 'ask', description: 'Asks the user for input.', inputSchema: { type: 'object', properties: { form: { type: 'string' } } } }] } });
    return;
  }
  if (method === 'tools/call') {
    const requestId = nextRequestId += 1;
    asking.set(requestId, id);
    send({ id: requestId, method: 'elicitation/create', params: forms[params.arguments?.form ?? 'ticket'] });
    return;
  }
  send({ id, error: { code: -32601, message: 'unknown method' } });
});
