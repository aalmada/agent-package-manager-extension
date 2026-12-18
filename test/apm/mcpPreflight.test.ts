import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMcpServer, testMcpServer } from '../../src/mcpPreflight';

const signal = () => new AbortController().signal;
async function assertStopped(pid: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
      throw error;
    }
    if (process.platform === 'linux') {
      try {
        if (/^\d+ \(.*\) Z /.test(await readFile(`/proc/${pid}/stat`, 'utf8'))) return;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
        throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Process ${pid} is still running`);
}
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

test('preflight resolves relative and empty PATH entries against the server working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-path-'));
  try {
    await mkdir(join(root, 'bin'));
    const extension = process.platform === 'win32' ? '.EXE' : '';
    const launcher = `apm-path-fixture${extension}`;
    await writeFile(join(root, 'bin', launcher), '');
    await writeFile(join(root, launcher), '');
    await chmod(join(root, 'bin', launcher), 0o755);
    await chmod(join(root, launcher), 0o755);
    const name = process.platform === 'win32' ? 'apm-path-fixture' : launcher;
    for (const path of ['./bin', '']) {
      const result = await checkMcpServer({ command: name }, root, signal(), { PATH: path, PATHEXT: '.EXE' });
      assert.equal(result.status, 'passed', `PATH=${path}`);
      const missing = await checkMcpServer({ command: name }, tmpdir(), signal(), { PATH: path, PATHEXT: '.EXE' });
      assert.equal(missing.status, 'failed', `PATH=${path} in a different working directory`);
    }
    if (process.platform !== 'win32') {
      const noPath = await checkMcpServer({ command: name }, root, signal(), {});
      assert.equal(noPath.status, 'failed', 'an unset PATH does not search the working directory on POSIX');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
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

test('stdio tests reject direct Docker launchers before starting a process', async () => {
  for (const command of ['docker', '/usr/local/bin/docker', 'C:\\tools\\docker.exe', 'docker.cmd']) {
    await assert.rejects(testMcpServer({ command, args: ['run', '-i', '--rm', 'example'] }, process.cwd(), signal()),
      /Docker-launched servers is not supported/);
  }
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
    await assertStopped(pid);
  } finally {
    controller.abort();
    await run.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('cancellation during process startup settles without leaving the transport open', async () => {
  const controller = new AbortController();
  const run = testMcpServer({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }, process.cwd(), controller.signal);
  controller.abort();
  await assert.rejects(run, /cancelled/);
});

test('testing an unavailable launcher reports a failure', async () => {
  const expected = process.platform === 'win32' ? /handshake|Could not terminate the MCP server process tree/ : /handshake/;
  await assert.rejects(testMcpServer({ command: 'apm-nonexistent-fixture' }, process.cwd(), signal()), expected);
});

test('stdio tests allow graceful shutdown before terminating a server', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-graceful-'));
  const marker = join(root, 'closed');
  const script = `
    const fs = require('node:fs');
    process.stdin.resume();
    process.stdin.on('end', () => { fs.writeFileSync(process.argv[1], 'graceful'); process.exit(0); });
    ${serverScript}
  `;
  try {
    const result = await testMcpServer({ command: process.execPath, args: ['-e', script, marker] }, root, signal());
    assert.equal(result.status, 'passed');
    assert.equal(await readFile(marker, 'utf8'), 'graceful');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stdio cancellation gives an unresponsive server time to handle SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-term-'));
  const marker = join(root, 'term');
  const started = join(root, 'started');
  const controller = new AbortController();
  const script = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => { fs.writeFileSync(process.argv[1], 'graceful'); process.exit(0); });
    fs.writeFileSync(process.argv[2], 'started');
    setInterval(() => {}, 1000);
  `;
  const run = testMcpServer({ command: process.execPath, args: ['-e', script, marker, started] }, root, controller.signal);
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await readFile(started); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.equal(await readFile(started, 'utf8'), 'started');
    controller.abort();
    await assert.rejects(run, /cancelled/);
    assert.equal(await readFile(marker, 'utf8'), 'graceful');
  } finally {
    controller.abort();
    await run.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('stdio cancellation force-stops a server that ignores graceful shutdown', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-force-'));
  const pidfile = join(root, 'pid');
  const controller = new AbortController();
  const script = `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const run = testMcpServer({ command: process.execPath, args: ['-e', script, pidfile] }, root, controller.signal);
  try {
    let pid = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { pid = Number(await readFile(pidfile, 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.ok(pid > 0, 'server started');
    const start = Date.now();
    controller.abort();
    await assert.rejects(run, /cancelled/);
    assert.ok(Date.now() - start < 5000, 'shutdown is bounded');
    await assertStopped(pid);
  } finally {
    controller.abort();
    await run.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('cancellation stops a launcher and its server child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-tree-'));
  const pidfile = join(root, 'pid');
  const controller = new AbortController();
  const wrapper = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
  `;
  const run = testMcpServer({ command: process.execPath, args: ['-e', wrapper, pidfile] }, root, controller.signal);
  try {
    let pids: number[] = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      try { pids = JSON.parse(await readFile(pidfile, 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.equal(pids.length, 2, 'launcher and server started');
    controller.abort();
    await assert.rejects(run, /cancelled/);
    for (const pid of pids) await assertStopped(pid);
  } finally {
    controller.abort();
    await run.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('a successful handshake stops a launcher and its server child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-tree-'));
  const pidfile = join(root, 'pid');
  const wrapper = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
    ${serverScript}
  `;
  try {
    const result = await testMcpServer({ command: process.execPath, args: ['-e', wrapper, pidfile] }, root, signal());
    assert.equal(result.status, 'passed');
    const pids: number[] = JSON.parse(await readFile(pidfile, 'utf8'));
    for (const pid of pids) await assertStopped(pid);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an exited launcher does not leave its child running on POSIX', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-tree-'));
  const pidfile = join(root, 'pid');
  const wrapper = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(process.argv[1], String(child.pid));
    process.exit(0);
  `;
  try {
    await assert.rejects(testMcpServer({ command: process.execPath, args: ['-e', wrapper, pidfile] }, root, signal()), /handshake/);
    const pid = Number(await readFile(pidfile, 'utf8'));
    await assertStopped(pid);
  } finally { await rm(root, { recursive: true, force: true }); }
});
