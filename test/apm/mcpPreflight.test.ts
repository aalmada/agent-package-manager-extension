import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMcpServer, testMcpServer } from '../../src/mcpPreflight';

const signal = () => new AbortController().signal;
const serverScript = `
const readline = require('node:readline');
readline.createInterface({input: process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === 'initialize'
    ? { protocolVersion: request.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'fixture', version: '1'} }
    : {tools: [{name: 'example', inputSchema: {type: 'object'}}]};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:request.id, result}) + '\\n');
});
`;

test('preflight checks launcher and environment references without disclosing values', async () => {
  const result = await checkMcpServer({
    command: process.execPath, env: { TOKEN: '${TOKEN}', OTHER: '${MISSING}' }, headers: { Authorization: 'Bearer ${TOKEN}' }
  }, process.cwd(), signal(), { TOKEN: 'synthetic-secret', PATH: process.env.PATH });
  assert.equal(result.status, 'failed');
  assert.match(result.details.join(' '), /MISSING/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
  const absent = await checkMcpServer({ command: 'apm-nonexistent-fixture' }, process.cwd(), signal(), { PATH: process.env.PATH });
  assert.equal(absent.status, 'failed');
  assert.match(absent.details.join(' '), /Launcher not found/);
  const empty = await checkMcpServer({ command: process.execPath, env: { EMPTY: '${EMPTY}' } }, process.cwd(), signal(), { EMPTY: '' });
  assert.equal(empty.status, 'passed');
  await assert.rejects(checkMcpServer({ command: process.execPath, env: [] }, process.cwd(), signal()), /settings are invalid/);
  assert.equal((await checkMcpServer({}, process.cwd(), signal())).status, 'unknown');
});

test('preflight sends only an explicit HEAD request to the configured URL', async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(401).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const result = await checkMcpServer({ url: `http://127.0.0.1:${address.port}/mcp` }, process.cwd(), signal());
    assert.equal(result.status, 'passed');
    assert.match(result.details.join(' '), /HTTP 401.*does not verify/);
    assert.deepEqual(requests, ['HEAD /mcp']);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('confirmed stdio test initializes and lists tools without running them', async () => {
  const result = await testMcpServer({ command: process.execPath, args: ['-e', serverScript] }, process.cwd(), signal());
  assert.deepEqual(result, { status: 'passed', details: ['Tools: example.'] });
  await assert.rejects(testMcpServer({ command: process.execPath, args: ['-e', serverScript], env: { TOKEN: '${TOKEN}' } },
    process.cwd(), signal()), /environment values or headers/);
});

test('confirmed HTTP test initializes and lists tools against a local server', async () => {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += String(chunk); });
    request.on('end', () => {
      if (request.method !== 'POST') { response.writeHead(405).end(); return; }
      const message = JSON.parse(body);
      methods.push(message.method);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [{ name: 'local_tool', inputSchema: { type: 'object' } }] };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const result = await testMcpServer({ url: `http://127.0.0.1:${address.port}/mcp`, transport: 'streamable-http' }, process.cwd(), signal());
    assert.deepEqual(result, { status: 'passed', details: ['Tools: local_tool.'] });
    assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('cancellation interrupts an SSE server that never sends its endpoint', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': waiting\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const controller = new AbortController();
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const run = testMcpServer({ url: `http://127.0.0.1:${address.port}/sse`, transport: 'sse' }, process.cwd(), controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(run, /cancelled/);
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('cancellation stops a server that does not respond to initialization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-test-'));
  const pidfile = join(root, 'pid');
  const controller = new AbortController();
  const run = testMcpServer({
    command: process.execPath,
    args: ['-e', `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`, pidfile]
  }, root, controller.signal);
  try {
    let pid = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { pid = Number(await readFile(pidfile, 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.ok(pid > 0, 'server started');
    controller.abort();
    await assert.rejects(run, /cancelled/);
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally {
    controller.abort();
    await run.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
