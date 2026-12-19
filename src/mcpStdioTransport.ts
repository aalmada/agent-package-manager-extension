import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import spawn from 'cross-spawn';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

const execFileAsync = promisify(execFile);

export class McpStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly buffer = new ReadBuffer({ maxBufferSize: 1024 * 1024 });
  private child?: ChildProcess;
  private started?: Promise<void>;
  private closed?: Promise<void>;
  private closing?: Promise<void>;

  constructor(private readonly command: string, private readonly args: string[], private readonly cwd: string) {}

  async start(): Promise<void> {
    if (this.child) throw new Error('MCP transport already started.');
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: getDefaultEnvironment(),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
      windowsHide: true
    });
    this.child = child;
    this.closed = new Promise(resolve => child.once('close', () => {
      this.buffer.clear();
      this.onclose?.();
      resolve();
    }));
    child.stdout?.on('data', (chunk: Buffer) => {
      try {
        this.buffer.append(chunk);
        let message: JSONRPCMessage | null;
        while ((message = this.buffer.readMessage()) !== null) this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        void this.close().catch(closeError => this.onerror?.(closeError instanceof Error ? closeError : new Error(String(closeError))));
      }
    });
    child.stdout?.on('error', error => this.onerror?.(error));
    child.stdin?.on('error', error => this.onerror?.(error));
    child.on('error', error => this.onerror?.(error));
    this.started = new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    await this.started;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) throw new Error('MCP server is not connected.');
    await new Promise<void>((resolve, reject) => {
      stdin.write(serializeMessage(message), error => error ? reject(error) : resolve());
    });
  }

  async close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  private async terminate(pid: number): Promise<void> {
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot;
      if (!systemRoot) throw new Error('Cannot locate Windows taskkill to stop the MCP server process tree.');
      try {
        await execFileAsync(join(systemRoot, 'System32', 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      } catch {
        throw new Error('Could not terminate the MCP server process tree. The launcher may have already exited.');
      }
    } else {
      this.child?.stdin?.end();
      await this.waitForClose(250);
      if (this.signalGroup(pid, 'SIGTERM')) {
        await new Promise(resolve => setTimeout(resolve, 250));
        this.signalGroup(pid, 'SIGKILL');
      }
    }
  }

  private signalGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    try {
      // The launcher leads a separate process group, including ordinary wrapper children.
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH') return false;
      throw error;
    }
  }

  private async waitForClose(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.closed?.then(() => true) ?? Promise.resolve(true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      await this.started;
    } catch (error) {
      if (child.pid !== undefined) throw error;
    }
    if (child.pid !== undefined) await this.terminate(child.pid);
    if (!await this.waitForClose(5000)) throw new Error('MCP server process did not close after termination.');
  }
}
