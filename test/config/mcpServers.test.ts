import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declaredMcpRegistryReference, declaredMcpServerOffset, describeMcpServers, mcpServerConfiguration, parseCommandLine, removeDeclaredMcpServer, validateCommandLine, validateServerName, validateServerUrl } from '../../src/config/mcpServers';
import { parseMessage } from '../../src/protocol';
import { redactArgs } from '../../src/apm/redact';

const manifest = `name: demo
dependencies:
  mcp:
    - io.github.example/server
    # Local fetch server
    - name: fetch
      registry: false
      command: npx
      args: [-y, '@modelcontextprotocol/server-fetch', --api-key, '-opaque-synthetic-credential', '--token=another-opaque-value']
      env:
        API_TOKEN: secret-value
    - name: api
      registry: https://registry.example.com
      transport: http
      url: https://example.com/mcp
      headers:
        Authorization: Bearer secret-header
devDependencies:
  mcp: [debug-server]
`;

test('MCP rows describe declarations and lockfile state without exposing setting values', () => {
  const lockfile = `mcp_servers: [io.github.example/server, fetch, from-package, from-bundle, leftover]
mcp_target_servers:
  claude: [fetch]
  copilot: [fetch, from-package]
mcp_configs:
  from-package: { name: from-package, registry: false, command: uvx, args: [tool] }
mcp_config_provenance:
  from-package: acme/plugin
  from-bundle: ['bundle:acme/skills']
deployments:
  - { target: mcp, value: fetch, owners: ['.'] }
`;
  const group = describeMcpServers('demo', manifest, lockfile);
  assert.equal(group.manifest, true);
  assert.deepEqual(group.servers.map(row => [row.name, row.origin, row.configured, row.dev === true]), [
    ['io.github.example/server', 'registry', true, false],
    ['fetch', 'selfDefined', true, false],
    ['api', 'customRegistry', false, false],
    ['debug-server', 'registry', false, true],
    ['from-package', 'dependency', true, false],
    ['from-bundle', 'dependency', true, false],
    ['leftover', 'stale', true, false]
  ]);
  const fetch = group.servers[1], api = group.servers[2], dependency = group.servers[4];
  assert.equal(fetch.detail, 'npx -y @modelcontextprotocol/server-fetch --api-key [redacted] --token=[redacted]');
  assert.deepEqual(fetch.targets, ['claude', 'copilot']);
  assert.deepEqual(fetch.settings, ['API_TOKEN']);
  assert.equal(api.transport, 'http');
  assert.deepEqual(api.settings, ['Authorization']);
  assert.deepEqual(dependency.requiredBy, ['acme/plugin']);
  assert.deepEqual(group.servers[5].requiredBy, ['acme/skills']);
  assert.equal(dependency.detail, 'uvx tool');
  assert.doesNotMatch(JSON.stringify(group), /secret-value|secret-header|opaque-synthetic-credential|another-opaque-value/);
});

test('MCP rows report invalid manifests and missing files without throwing', () => {
  const malformed = describeMcpServers('demo', 'dependencies:\n  mcp:\n    - name: api\n      headers: { X-Session: hidden-value\n', undefined).error ?? '';
  assert.match(malformed, /not valid YAML/);
  assert.doesNotMatch(malformed, /hidden-value/);
  assert.match(describeMcpServers('demo', 'dependencies:\n  mcp: fetch\n', undefined).error ?? '', /must be a list/);
  assert.match(describeMcpServers('demo', 'dependencies:\n  mcp:\n    - command: npx\n', undefined).error ?? '', /needs a name/);
  assert.match(describeMcpServers('demo', undefined, 'not: [valid').lockfileError ?? '', /invalid or has an unsupported/);
});

test('malformed or unsupported MCP lock state keeps declarations with unknown installation status', () => {
  for (const lockfile of ['mcp_servers: [secret-value', '[]', 'lockfile_version: 99', 'lockfile_version: [1]', 'mcp_servers: wrong',
    'mcp_servers: [good, 42]', 'mcp_target_servers: {copilot: wrong}', 'mcp_configs: []',
    'mcp_config_provenance: {server: [42]}', 'deployments: invalid']) {
    const group = describeMcpServers('demo', manifest, lockfile);
    assert.match(group.lockfileError ?? '', /invalid or has an unsupported/);
    assert.equal(group.error, undefined);
    assert.deepEqual(group.servers.map(row => row.configured), [null, null, null, null]);
    assert.doesNotMatch(JSON.stringify(group), /secret-value|secret-header/);
  }
  for (const version of ['1', '2', '3', '4']) {
    assert.equal(describeMcpServers('demo', manifest, `lockfile_version: ${version}\nmcp_servers: [fetch]`).servers[1].configured, true);
  }
  const unreadable = describeMcpServers('demo', manifest, undefined, 'Permission denied');
  assert.match(unreadable.lockfileError ?? '', /Permission denied/);
  assert.equal(unreadable.servers[1].configured, null);
});

test('removing an MCP server preserves comments and the rest of the manifest', () => {
  assert.equal(removeDeclaredMcpServer(manifest, 'io.github.example/server'), manifest.replace('    - io.github.example/server\n', ''));
  assert.equal(removeDeclaredMcpServer(manifest, 'api'), manifest.replace(/ {4}- name: api\n(?: {6}.*\n)+/, ''));
  assert.equal(removeDeclaredMcpServer(manifest, 'debug-server'), manifest.replace('mcp: [debug-server]', 'mcp: []'));
  const only = 'name: demo\ndependencies:\n  mcp:\n    - fetch # pinned\n  apm: [acme/tools]\n';
  assert.equal(removeDeclaredMcpServer(only, 'fetch'), 'name: demo\ndependencies:\n  mcp: []\n  apm: [acme/tools]\n');
  assert.equal(removeDeclaredMcpServer('dependencies:\r\n  mcp: [a, b]\r\n', 'a'), 'dependencies:\r\n  mcp: [b]\r\n');
  assert.throws(() => removeDeclaredMcpServer(manifest, 'missing'), /does not declare/);
  const shared = 'dependencies:\n  mcp: &shared\n    - a\n    - b\ndevDependencies:\n  mcp: *shared\n';
  assert.throws(() => removeDeclaredMcpServer(shared, 'a'), /Cannot safely change/);
});

test('wrapped stdio commands redact all option values', () => {
  const describe = (args: string) => describeMcpServers('demo', `dependencies:\n  mcp:\n    - name: wrapped\n      command: sh\n      args: ${args}\n`, undefined).servers[0].detail;
  assert.equal(describe(`[-c, 'server --token opaque-a --api-key="opaque b" --verbose']`), 'sh -c server --token [redacted] --api-key=[redacted] --verbose');
  assert.equal(describe(`[/c, "srv --password 'opaque c' --port 3"]`), "sh /c srv --password '[redacted]' --port [redacted]");
  assert.equal(describe(`[-c, 'srv --verbose --auth -opaque-d -k "opaque e" --x=opaque-f']`), 'sh -c srv --verbose --auth [redacted] -k "[redacted]" --x=[redacted]');
  assert.equal(describe(`[-c, 'server --auth "opaque-prefix --x=a sensitive-suffix"']`), 'sh -c server --auth "[redacted]"');
  assert.equal(describe(`['npx -y @scope/server']`), 'sh npx -y @scope/server');
});

test('direct stdio commands redact values of any option name', () => {
  const describe = (command: string, args: string) => describeMcpServers('demo', `dependencies:\n  mcp:\n    - name: direct\n      command: ${command}\n      args: ${args}\n`, undefined).servers[0].detail;
  assert.equal(describe('npx', `[-y, '@scope/server', --auth, opaque-a, -k, opaque-b, --x=opaque-c, --verbose, --port, '3']`),
    'npx -y @scope/server --auth [redacted] -k [redacted] --x=[redacted] --verbose --port [redacted]');
  assert.equal(describe('docker', `[run, -i, --rm, -e, FOO=opaque-d, image]`), 'docker run -i --rm -e [redacted] image');
  assert.deepEqual(redactArgs(['install', '--mcp', 'srv', '--transport', 'stdio', '--', 'npx', '-y', 'srv', '-k', 'opaque-e', '--x=opaque-f']),
    ['install', '--mcp', 'srv', '--transport', 'stdio', '--', 'npx', '-y', 'srv', '-k', '[redacted]', '--x=[redacted]']);
});

test('APM --env and --header values are redacted while keeping their names', () => {
  assert.deepEqual(redactArgs(['install', '--mcp', 'srv', '--env', 'DB_URL=opaque-a', '--env=SLACK=opaque-b', '--env', 'PASSTHROUGH',
    '--header', 'X-Api: opaque-c', '--header=Cookie:opaque-d', '--url', 'https://example.com/mcp']),
  ['install', '--mcp', 'srv', '--env', 'DB_URL=[redacted]', '--env=SLACK=[redacted]', '--env', 'PASSTHROUGH',
    '--header', 'X-Api: [redacted]', '--header=Cookie: [redacted]', '--url', 'https://example.com/mcp']);
});

test('MCP server offsets point at the declaration', () => {
  const offset = declaredMcpServerOffset(manifest, 'fetch');
  assert.equal(manifest.slice(offset, offset! + 'name: fetch'.length), 'name: fetch');
  assert.equal(declaredMcpServerOffset(manifest, 'missing'), undefined);
});

test('MCP inputs are tokenized and validated before reaching APM', () => {
  assert.deepEqual(parseCommandLine(`npx -y "@scope/a b" 'it''s' C:\\tools\\x "q\\"d"`), ['npx', '-y', '@scope/a b', 'its', 'C:\\tools\\x', 'q"d']);
  assert.deepEqual(parseCommandLine('cmd ""'), ['cmd', '']);
  assert.deepEqual(parseCommandLine('"\\\\fileserver\\share\\My MCP\\server.exe" -v'), ['\\\\fileserver\\share\\My MCP\\server.exe', '-v']);
  assert.throws(() => parseCommandLine('npx "open'), /Close the quoted/);
  assert.equal(validateCommandLine('npx -y server'), undefined);
  assert.match(validateCommandLine('  ') ?? '', /Enter the command/);
  assert.match(validateCommandLine('--flag') ?? '', /not an option/);
  assert.match(validateCommandLine('curl https://user:pass@example.com') ?? '', /credentials/);
  assert.equal(validateServerName('io.github.example/server'), undefined);
  for (const name of ['', '-x', 'two words', 'a\u0007b']) assert.ok(validateServerName(name), name);
  assert.equal(validateServerUrl('https://example.com/mcp'), undefined);
  for (const url of ['ftp://example.com', 'example.com', 'https://user:pass@example.com']) assert.ok(validateServerUrl(url), url);
});

test('MCP webview messages require a valid action, scope, and server name', () => {
  assert.deepEqual(parseMessage({ type: 'mcp', action: 'check', scope: 'global', name: 'fetch' }),
    { type: 'mcp', action: 'check', scope: 'global', name: 'fetch' });
  assert.deepEqual(parseMessage({ type: 'mcp', action: 'remove', scope: 'project', name: 'io.github.example/server', projectKey: 'workspace:/project' }),
    { type: 'mcp', action: 'remove', scope: 'project', name: 'io.github.example/server', projectKey: 'workspace:/project' });
  assert.deepEqual(parseMessage({ type: 'mcp', action: 'add' }), { type: 'mcp', action: 'add' });
  assert.deepEqual(parseMessage({ type: 'mcp', action: 'add', name: 'io.github.example/server' }), { type: 'mcp', action: 'add', name: 'io.github.example/server' });
  assert.deepEqual(parseMessage({ type: 'mcp', action: 'refreshDetails', scope: 'global', name: 'server' }), { type: 'mcp', action: 'refreshDetails', scope: 'global', name: 'server' });
  assert.deepEqual(parseMessage({ type: 'mcpServers' }), { type: 'mcpServers' });
  for (const message of [
    { type: 'mcp', action: 'run' },
    { type: 'mcp', action: 'test', scope: 'global' },
    { type: 'mcp', action: 'install', scope: 'project' },
    { type: 'mcp', action: 'add', scope: 'project', projectKey: 123 },
    { type: 'mcp', action: 'remove', scope: 'project' },
    { type: 'mcp', action: 'reveal', scope: 'other', name: 'a' },
    { type: 'mcp', action: 'details', scope: 'global', name: '-rf' },
    { type: 'mcp', action: 'details', scope: 'global', name: 'a b' },
    { type: 'mcp', action: 'report', scope: 'global' },
    { type: 'mcp', action: 'refreshDetails', name: 'server' }
  ]) assert.throws(() => parseMessage(message), JSON.stringify(message));
});

test('preflight uses installed configuration when present and rejects unknown servers', () => {
  const lock = 'mcp_servers: [fetch]\nmcp_configs:\n  fetch: {command: uvx, args: [server]}\n';
  assert.deepEqual(mcpServerConfiguration(manifest, lock, 'fetch'), { command: 'uvx', args: ['server'] });
  assert.equal(mcpServerConfiguration(manifest, undefined, 'fetch').command, 'npx');
  assert.throws(() => mcpServerConfiguration(manifest, undefined, 'missing'), /no longer available/);
  assert.throws(() => mcpServerConfiguration(manifest, 'mcp_configs: [bad]', 'fetch'), /invalid or has an unsupported/);
});

test('preflight looks up special server names using only own locked properties', () => {
  const declared = 'dependencies:\n  mcp:\n    - name: __proto__\n      command: declared-server\n';
  assert.equal(mcpServerConfiguration(declared, undefined, '__proto__').command, 'declared-server');
  assert.deepEqual(mcpServerConfiguration(undefined, 'mcp_servers: [__proto__]\n', '__proto__'), {});
  assert.deepEqual(mcpServerConfiguration(declared, 'mcp_configs:\n  __proto__: {command: locked-server}\n', '__proto__'),
    { command: 'locked-server' });
  assert.throws(() => mcpServerConfiguration(undefined, undefined, '__proto__'), /no longer available/);
});

test('registry references expose the raw registry and pin only to the host', () => {
  const source = `${manifest}  # pinned\n`.replace('    - io.github.example/server\n', '    - name: io.github.example/server\n      version: 1.2.0\n');
  assert.deepEqual(declaredMcpRegistryReference(source, 'io.github.example/server'), { version: '1.2.0' });
  assert.deepEqual(declaredMcpRegistryReference(source, 'api'), { registry: 'https://registry.example.com' });
  assert.deepEqual(declaredMcpRegistryReference(source, 'fetch'), { registry: false });
  assert.deepEqual(declaredMcpRegistryReference(source, 'debug-server'), {});
  assert.equal(declaredMcpRegistryReference(source, 'missing'), undefined);
});

test('registry references resolve YAML aliases using the document context', () => {
  const source = `sharedRegistry: &sharedRegistry https://registry.example
sharedVersion: &sharedVersion 1.2.3
dependencies:
  mcp:
    - name: aliased
      registry: *sharedRegistry
      version: *sharedVersion
`;
  assert.deepEqual(declaredMcpRegistryReference(source, 'aliased'), {
    registry: 'https://registry.example', version: '1.2.3'
  });
});
