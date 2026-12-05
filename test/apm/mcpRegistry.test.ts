import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchMcpServer, searchMcpServers, mcpRegistryCommandEnvironment, needsMcpRegistryConfig, normalizeMcpServer, readConfiguredMcpRegistry, resolveMcpRegistry } from '../../src/apm/mcpRegistry';

test('registry resolution follows APM precedence and validation', () => {
  assert.deepEqual(resolveMcpRegistry({ env: {} }), { url: 'https://api.mcp.github.com', source: 'default' });
  assert.deepEqual(resolveMcpRegistry({ env: {}, configValue: 'http://Proxy.Example/mcp/' }), { url: 'http://proxy.example/mcp', source: 'config' });
  assert.deepEqual(resolveMcpRegistry({ env: { MCP_REGISTRY_URL: ' ' }, configValue: 'https://config.example' }), { url: 'https://config.example', source: 'config' });
  assert.deepEqual(resolveMcpRegistry({ env: { MCP_REGISTRY_URL: 'https://env.example' }, configValue: 'https://config.example' }), { url: 'https://env.example', source: 'environment' });
  assert.deepEqual(resolveMcpRegistry({ explicit: 'https://user:secret@custom.example/', env: { MCP_REGISTRY_URL: 'https://env.example' } }),
    { url: 'https://custom.example', source: 'explicit' }, 'Explicit wins and embedded credentials are never sent');
  assert.deepEqual(resolveMcpRegistry({ explicit: 'https://custom.example', env: { MCP_REGISTRY_URL: 'http://invalid-lower-priority.example' } }),
    { url: 'https://custom.example', source: 'explicit' }, 'An unused environment override is not validated');
  assert.throws(() => resolveMcpRegistry({ explicit: 'http://custom.example', env: {} }), /http:\/\//);
  assert.equal(resolveMcpRegistry({ explicit: 'http://custom.example', env: { MCP_REGISTRY_ALLOW_HTTP: 'yes' } }).url, 'http://custom.example');
  assert.throws(() => resolveMcpRegistry({ explicit: 'https://custom.example/?x=1', env: {} }), /query string/);
  assert.throws(() => resolveMcpRegistry({ explicit: 'ftp://custom.example', env: {} }), /http:\/\/ or https:\/\//);
});

test('proxy-only mode refuses registries other than the configured proxy', () => {
  assert.throws(() => resolveMcpRegistry({ env: { PROXY_REGISTRY_ONLY: '1' } }), /PROXY_REGISTRY_ONLY is set: refusing direct MCP registry lookup at https:\/\/api\.mcp\.github\.com/);
  assert.throws(() => resolveMcpRegistry({ explicit: 'https://other.example', env: { ARTIFACTORY_ONLY: 'true', MCP_REGISTRY_URL: 'https://proxy.example' } }), /refusing/);
  assert.equal(resolveMcpRegistry({ explicit: 'https://proxy.example/', env: { PROXY_REGISTRY_ONLY: 'yes' }, configValue: 'https://proxy.example' }).source, 'explicit');
  assert.equal(resolveMcpRegistry({ env: { PROXY_REGISTRY_ONLY: 'yes' }, configValue: 'https://proxy.example' }).url, 'https://proxy.example');
});

test('registry config is needed only when a fallback or proxy comparison requires it', () => {
  assert.equal(needsMcpRegistryConfig(undefined, {}), true);
  assert.equal(needsMcpRegistryConfig(undefined, { MCP_REGISTRY_URL: 'https://env.example' }), false);
  assert.equal(needsMcpRegistryConfig('https://explicit.example', {}), false);
  assert.equal(needsMcpRegistryConfig('https://explicit.example', { PROXY_REGISTRY_ONLY: '1' }), true);
  assert.equal(needsMcpRegistryConfig('https://explicit.example', { PROXY_REGISTRY_ONLY: '1', MCP_REGISTRY_URL: 'https://proxy.example' }), false);
});

test('registry report environment preserves configured HTTP opt-in without persisting it', () => {
  assert.deepEqual(mcpRegistryCommandEnvironment('http://registry.example'), {
    MCP_REGISTRY_URL: 'http://registry.example', MCP_REGISTRY_ALLOW_HTTP: '1'
  });
  assert.deepEqual(mcpRegistryCommandEnvironment('https://registry.example'), {
    MCP_REGISTRY_URL: 'https://registry.example'
  });
});

test('configured registry is read from APM config.json', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-mcp-registry-'));
  try {
    assert.equal(await readConfiguredMcpRegistry(home), undefined);
    await writeFile(join(home, 'config.json'), JSON.stringify({ mcp_registry_url: 'https://proxy.example' }));
    assert.equal(await readConfiguredMcpRegistry(home), 'https://proxy.example');
    await writeFile(join(home, 'config.json'), '[]');
    await assert.rejects(readConfiguredMcpRegistry(home), /must contain an object/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

const response = {
  server: {
    name: 'io.github.example/server', title: 'Example', description: 'Does things', version: '1.2.0',
    repository: { url: 'https://github.com/example/server', source: 'github' }, websiteUrl: 'javascript:alert(1)',
    packages: [{
      registryType: 'npm', identifier: '@example/server', version: '1.2.0', runtimeHint: 'npx', transport: { type: 'stdio' },
      environmentVariables: [{ name: 'API_KEY', description: 'Key', isRequired: true, isSecret: true, default: 'synthetic-default-value' }],
      runtimeArguments: [{ type: 'positional', valueHint: 'directory', value: '/synthetic/value' }],
      packageArguments: [{ type: 'named', name: '--mode', choices: ['a'], default: 'a' }]
    }],
    remotes: [{ type: 'streamable-http', url: 'https://mcp.example/', headers: [{ name: 'Authorization', isSecret: true, value: 'Bearer synthetic-token' }] }],
    _meta: { 'io.modelcontextprotocol.registry/publisher-provided': { github: { readme: '# Example', license: { name: 'MIT License' } } } }
  },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated', publishedAt: '2025-01-01T00:00:00Z', isLatest: true } }
};

test('normalization keeps display fields and drops input values and unsafe links', () => {
  const detail = normalizeMcpServer(response);
  assert.equal(detail.readme, '# Example');
  assert.equal(detail.license, 'MIT License');
  assert.equal(detail.status, 'deprecated');
  assert.equal(detail.websiteUrl, undefined);
  assert.equal(detail.repositoryUrl, 'https://github.com/example/server');
  assert.deepEqual(detail.packages[0].environmentVariables, [{ name: 'API_KEY', description: 'Key', required: true, secret: true }]);
  assert.deepEqual(detail.packages[0].arguments.map(input => input.name), ['directory', '--mode']);
  assert.deepEqual(detail.remotes, [{ type: 'streamable-http', url: 'https://mcp.example/', headers: [{ name: 'Authorization', required: false, secret: true }] }]);
  assert.doesNotMatch(JSON.stringify(detail), /synthetic/);
  assert.throws(() => normalizeMcpServer({ servers: [] }), /unexpected response/);
});

test('server lookups are anonymous v0.1 requests with clear failures', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const registry = { url: 'https://registry.example', source: 'default' as const };
  const detail = await fetchMcpServer('io.github.example/server', undefined, registry, async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify(response));
  });
  assert.equal(detail.name, 'io.github.example/server');
  assert.equal(requests[0].url, 'https://registry.example/v0.1/servers/io.github.example%2Fserver/versions/latest');
  assert.equal(requests[0].init.credentials, 'omit');
  assert.equal(requests[0].init.redirect, 'error');
  assert.deepEqual(requests[0].init.headers, { Accept: 'application/json' });

  await assert.rejects(fetchMcpServer('server', '1.0.0', registry, async () => new Response('', { status: 404 })), /no MCP server "server" at version 1\.0\.0.*v0\.1 API/);
  await assert.rejects(fetchMcpServer('server', undefined, registry, async () => new Response('', { status: 503 })), /HTTP 503/);
  await assert.rejects(fetchMcpServer('server', undefined, registry, async () => new Response('not json')), /invalid JSON/);
  await assert.rejects(fetchMcpServer('bad name', undefined, registry, async () => { throw new Error('must not fetch'); }), /not a valid/);
  await assert.rejects(fetchMcpServer('server', '../1', registry, async () => { throw new Error('must not fetch'); }), /not a valid/);
});

test('oversized UTF-8 registry bodies are cancelled while streaming', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(fetchMcpServer('server', undefined, { url: 'https://registry.example', source: 'default' },
    async () => new Response(body)), /response is too large/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);

  const utf8 = new TextEncoder().encode('é'.repeat(1_100_000));
  assert.ok(utf8.byteLength > 2 * 1024 * 1024);
  await assert.rejects(fetchMcpServer('server', undefined, { url: 'https://registry.example', source: 'default' },
    async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(utf8); } }))), /response is too large/);
});

test('registry search pages are anonymous latest-version requests summarized without READMEs', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const registry = { url: 'https://registry.example', source: 'default' as const };
  const entry = (name: string, extra: Record<string, unknown> = {}) => ({ server: { name, description: `${name} server`, version: '1.0.0', ...extra }, _meta: { readme: 'x'.repeat(1000) } });
  const page = await searchMcpServers(' issues ', 'cursor-1', registry, async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({
      servers: [
        entry('io.github.example/issues', { remotes: [{ type: 'streamable-http', url: 'https://mcp.example' }, { type: 'streamable-http', url: 'https://other.example' }],
          packages: [{ registryType: 'npm', identifier: '@example/issues', transport: { type: 'stdio' } }] }),
        entry('io.github.example/issues'), { server: { name: 'bad name' } }, 'not an entry'
      ],
      metadata: { nextCursor: 'cursor-2' }
    }));
  });
  const url = new URL(requests[0].url);
  assert.equal(url.origin + url.pathname, 'https://registry.example/v0.1/servers');
  assert.deepEqual(Object.fromEntries(url.searchParams), { limit: '20', version: 'latest', search: 'issues', cursor: 'cursor-1' });
  assert.equal(requests[0].init.credentials, 'omit');
  assert.equal(requests[0].init.redirect, 'error');
  assert.deepEqual(page, {
    servers: [{ name: 'io.github.example/issues', description: 'io.github.example/issues server', version: '1.0.0', remotes: ['streamable-http'], packages: ['npm'],
      transports: ['streamable-http', 'stdio'] }],
    nextCursor: 'cursor-2'
  }, 'Deduplicate names, drop invalid entries and READMEs, and keep the continuation');

  const listed = await searchMcpServers('', undefined, registry, async requested => {
    assert.equal(new URL(requested).searchParams.has('search'), false, 'An empty query lists servers');
    return new Response(JSON.stringify({ servers: [], metadata: { nextCursor: 'ignored' } }));
  });
  assert.deepEqual(listed, { servers: [] }, 'An empty page ends the listing');
  await assert.rejects(searchMcpServers('x', undefined, registry, async () => new Response('', { status: 404 })), /does not support listing.*v0\.1 API/);
  await assert.rejects(searchMcpServers('x', undefined, registry, async () => new Response(JSON.stringify({ items: [] }))), /unexpected response/);
});
