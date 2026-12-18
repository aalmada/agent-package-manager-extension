import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, extname, isAbsolute, resolve, win32 } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'; // NOSONAR: legacy SSE servers still need this transport.
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { record } from './apm/adapters';
import { validateServerUrl } from './config/mcpServers';
import { McpStdioTransport } from './mcpStdioTransport';
import type { McpCheckResult } from './protocol';

const timeoutMs = 15_000;

function references(value: unknown): string[] {
  if (!record(value)) return [];
  const found = new Set<string>();
  for (const [key, item] of Object.entries(value)) {
    if (item === null && /^[A-Za-z_]\w*$/.test(key)) found.add(key);
    if (typeof item === 'string') {
      for (const match of item.matchAll(/\$\{([A-Za-z_]\w*)\}/g)) found.add(match[1]);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

function validateSettings(config: Record<string, unknown>) {
  for (const key of ['env', 'headers']) {
    if (config[key] !== undefined && config[key] !== null && !record(config[key])) {
      throw new Error('The server environment or header settings are invalid.');
    }
  }
}

async function executableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string'
      && ['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
    throw error;
  }
}

async function executableExists(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const searchPath = env.PATH ?? (process.platform === 'win32' ? process.env.PATH ?? '' : '/usr/bin:/bin');
  const paths = command.includes('/') || command.includes('\\') || isAbsolute(command)
    ? [resolve(cwd, command)]
    : searchPath.split(delimiter).map(path => resolve(cwd, path, command));
  const extensions = process.platform === 'win32' && !extname(command)
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')] : [''];
  const results = await Promise.all(paths.flatMap(path => extensions.map(extension => executableFile(path + extension))));
  return results.some(Boolean);
}

async function checkEndpoint(url: string, signal: AbortSignal): Promise<McpCheckResult> {
  if (validateServerUrl(url)) return { status: 'failed', details: ['Server URL is invalid or contains credentials.'] };
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    return { status: 'passed', details: [`Server responded to an unauthenticated HEAD request (HTTP ${response.status}); this does not verify MCP or authentication.`] };
  } catch {
    if (signal.aborted) throw new Error('MCP check cancelled.');
    return { status: 'failed', details: ['Could not reach the server with an unauthenticated HEAD request.'] };
  }
}

async function checkDestination(config: Record<string, unknown>, cwd: string, signal: AbortSignal, environment: NodeJS.ProcessEnv): Promise<McpCheckResult> {
  if (typeof config.command === 'string') {
    const found = await executableExists(config.command, cwd, environment);
    return { status: found ? 'passed' : 'failed', details: [found ? 'Launcher found on the extension host.' : 'Launcher not found on the extension host.'] };
  }
  if (typeof config.url === 'string') return checkEndpoint(config.url, signal);
  return { status: 'unknown', details: ['No installed server command or URL is available. Install declared servers first.'] };
}

/** Performs only explicitly requested checks; no configuration values leave the host. */
export async function checkMcpServer(config: Record<string, unknown>, cwd: string, signal: AbortSignal,
  environment: NodeJS.ProcessEnv = process.env): Promise<McpCheckResult> {
  validateSettings(config);
  if (signal.aborted) throw new Error('MCP check cancelled.');
  const names = [...new Set([...references(config.env), ...references(config.headers)])].sort((a, b) => a.localeCompare(b));
  const missing = names.filter(name => environment[name] === undefined);
  let environmentDetail = 'No environment variable references found.';
  if (missing.length) environmentDetail = `Missing environment variables: ${missing.join(', ')}.`;
  else if (names.length) environmentDetail = 'Referenced environment variables are set on the extension host.';
  const destination = await checkDestination(config, cwd, signal, environment);
  if (signal.aborted) throw new Error('MCP check cancelled.');
  return { status: missing.length ? 'failed' : destination.status, details: [environmentDetail, ...destination.details] };
}

function validateTestCommand(command: string | undefined) {
  if (command && /^docker(?:\.exe|\.cmd|\.bat)?$/i.test(win32.basename(command))) {
    throw new Error('Testing Docker-launched servers is not supported because container cleanup cannot be guaranteed. Use your agent to test this server.');
  }
}

function serverParameters(config: Record<string, unknown>) {
  validateSettings(config);
  if ((record(config.env) && Object.keys(config.env).length) || (record(config.headers) && Object.keys(config.headers).length)) {
    throw new Error('Testing servers with configured environment values or headers is not supported. Use your agent to test this server.');
  }
  const command = typeof config.command === 'string' ? config.command : undefined;
  const url = typeof config.url === 'string' ? config.url : undefined;
  const transportName = typeof config.transport === 'string' ? config.transport : config.type;
  const args = config.args === undefined ? [] : config.args;
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('The server arguments are invalid.');
  if (command && transportName && transportName !== 'stdio') throw new Error('The server transport does not match its command.');
  validateTestCommand(command);
  if (url && validateServerUrl(url)) throw new Error('The server URL is invalid or contains credentials.');
  if (!command && !url) throw new Error('No installed server command or URL is available. Install declared servers first.');
  if (!command) validateRemoteTransport(transportName);
  return { command, url, transportName, args };
}

function validateRemoteTransport(transport: unknown) {
  if (transport && (typeof transport !== 'string' || !['http', 'streamable-http', 'sse'].includes(transport))) throw new Error('This MCP transport is not supported.');
}

function boundedFetch(signal: AbortSignal): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, { ...init, redirect: 'error',
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    if (!response.body) return response;
    const reader = response.body.getReader();
    let bytes = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const part = await reader.read();
          if (part.done) { controller.close(); return; }
          bytes += part.value.byteLength;
          if (bytes > 1024 * 1024) {
            await reader.cancel();
            controller.error(new Error('MCP response exceeded the size limit.'));
          } else controller.enqueue(part.value);
        } catch (error) { controller.error(error); }
      },
      async cancel() { await reader.cancel(); }
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

function serverTransport(config: ReturnType<typeof serverParameters>, cwd: string, signal: AbortSignal): Transport {
  if (config.command) return new McpStdioTransport(config.command, config.args, cwd);
  const url = new URL(config.url!);
  const options = { fetch: boundedFetch(signal), requestInit: { redirect: 'error' as const } };
  if (config.transportName === 'sse') return new SSEClientTransport(url, options); // NOSONAR: legacy SSE servers still need this transport.
  return new StreamableHTTPClientTransport(url, options);
}

async function listTools(client: Client, transport: Transport, signal: AbortSignal): Promise<string[]> {
  await client.connect(transport, { signal, timeout: timeoutMs });
  const names: string[] = [], cursors = new Set<string>();
  if (!client.getServerCapabilities()?.tools) return names;
  let cursor: string | undefined;
  do {
    const result = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: timeoutMs }); // NOSONAR: each page depends on the previous cursor.
    for (const tool of result.tools) {
      if (!/^[\w.-]{1,128}$/.test(tool.name)) throw new Error('Server returned an invalid tool name.');
      names.push(tool.name);
    }
    cursor = result.nextCursor;
    if (names.length > 200 || (cursor && (cursors.has(cursor) || cursors.size >= 20))) throw new Error('Invalid MCP tool pagination.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return names;
}

/** Starts a server only after the caller has confirmed execution or network access. */
export async function testMcpServer(config: Record<string, unknown>, cwd: string, signal: AbortSignal): Promise<McpCheckResult> {
  const parameters = serverParameters(config);
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const transport = serverTransport(parameters, cwd, combined);
  const client = new Client({ name: 'apm-vscode-preflight', version: '1.0.0' });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= transport.close();
  let rejectAbort: (reason: Error) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abort = () => { void close().catch(() => undefined); rejectAbort(new Error('MCP test aborted.')); };
  combined.addEventListener('abort', abort, { once: true });
  try {
    combined.throwIfAborted();
    const tools = await Promise.race([aborted, listTools(client, transport, combined)]);
    return { status: 'passed', details: [tools.length ? `Tools: ${tools.join(', ')}.` : 'Server reports no tools.'] };
  } catch {
    if (signal.aborted) throw new Error('MCP test cancelled.');
    if (combined.aborted) throw new Error('MCP test timed out.');
    throw new Error('The MCP handshake or tool listing failed. Check the server configuration and its logs.');
  } finally {
    combined.removeEventListener('abort', abort);
    await close();
  }
}
