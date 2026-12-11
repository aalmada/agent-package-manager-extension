import * as vscode from 'vscode';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ApmClient } from '../apm/client';
import type { ExecutionResult } from '../apm/types';
import { record, summarizeOutput } from '../apm/adapters';
import { cliSettings, direction, normalize, pushArguments, same, sameCliValue, settingValue, type CliValue } from './cliConfig';
import { addArguments, defaultName, parseEntry } from './marketplaces';

const CONFIG = 'apm.sync.config';
/** State from the removed `apm.marketplaces` setting synchronization. */
const RETIRED = ['apm.sync.marketplaces', 'apm.sync.legacyMarketplacesMigrated'];
const RETIRED_SETTINGS = ['marketplaces', 'marketplaceEntries'];
const SEEDED = 'apm.marketplaces.defaultSeeded';
const DEFAULT_MARKETPLACE = 'https://github.com/netfabric/intelligentium';

function summary(result: ExecutionResult) {
  return summarizeOutput(result) || `exit code ${result.exitCode}`;
}

/** Keeps `apm.config.*` mirrored with the user's APM config.json and seeds the default marketplace once. */
export class SettingsSync {
  private running?: Promise<void>;
  private again = false;
  private seedAttempted = false;
  constructor(
    private readonly state: vscode.Memento,
    private readonly client: () => ApmClient,
    private readonly log: (text: string) => void,
    private readonly reportError: (message: string) => void,
    private readonly serialize: (operation: () => Promise<void>) => Promise<void>
  ) {}

  sync(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.run().finally(() => {
      this.running = undefined;
      if (this.again) { this.again = false; void this.sync(); }
    });
    return this.running;
  }

  /** Resolves once no synchronization is running, so readers observe the CLI configuration the settings imply. */
  async settled(): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
  }

  async retry(): Promise<void> {
    while (this.running) await this.running;
    this.seedAttempted = false;
    await this.sync();
  }

  private async run() {
    if (!vscode.workspace.isTrusted) return;
    await this.serialize(async () => {
      if (!vscode.workspace.isTrusted) return;
      // A saved setting can survive when extension state does not, such as in a fresh profile.
      const settings = vscode.workspace.getConfiguration('apm');
      if (RETIRED.some(key => this.state.get(key) !== undefined) ||
        RETIRED_SETTINGS.some(key => settings.inspect(key)?.globalValue !== undefined)) await this.state.update(SEEDED, true);
      for (const key of RETIRED) if (this.state.get(key) !== undefined) await this.state.update(key, undefined);
      try { await this.config(); } catch (error) { this.reportError(error instanceof Error ? error.message : String(error)); }
      try { await this.seedDefaultMarketplace(); } catch (error) { this.log(`Settings: could not add the default marketplace: ${error instanceof Error ? error.message : String(error)}\n`); }
    });
  }

  /** Registers the default marketplace once, only when APM has no marketplaces yet. */
  private async seedDefaultMarketplace() {
    if (this.seedAttempted || this.state.get<boolean>(SEEDED)) return;
    this.seedAttempted = true;
    const client = this.client();
    const registered = await (client.getCommandMarketplaces?.(['marketplace', 'list']) ?? client.getMarketplaces());
    if (registered.length) { await this.state.update(SEEDED, true); return; }
    const entry = parseEntry(DEFAULT_MARKETPLACE);
    const args = addArguments({ ...entry, name: defaultName(entry) });
    this.log(`Settings: apm ${args.join(' ')}\n`);
    const result = await client.execute(args, { timeoutMs: 5 * 60_000 });
    const effective = await (client.getCommandMarketplaces?.(args) ?? client.getMarketplaces());
    if (result.exitCode !== 0 || !effective.length) throw new Error(summary(result));
    await this.state.update(SEEDED, true);
  }

  private async readConfig(client: ApmClient): Promise<Record<string, unknown>> {
    try {
      const data: unknown = JSON.parse(await readFile(join(client.home, '.apm', 'config.json'), 'utf8'));
      if (!record(data)) throw new Error('APM config.json must contain an object.');
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }

  private async config() {
    const client = this.client(), settings = vscode.workspace.getConfiguration('apm');
    let file = await this.readConfig(client);
    const last = this.state.get<Record<string, unknown>>(CONFIG, {}), next: Record<string, unknown> = { ...last };
    for (const definition of cliSettings) {
      const desired = normalize(definition, settings.get(definition.setting));
      let actual = normalize(definition, file[definition.file]);
      const equals = (a: unknown, b: unknown) => sameCliValue(definition, a, b);
      const way = direction(desired, actual, last[definition.key], settings.inspect(definition.setting)?.globalValue !== undefined, equals);
      if (way === 'push') {
        const current = normalize(definition, vscode.workspace.getConfiguration('apm').get(definition.setting));
        if (!same(current, desired)) { this.again = true; continue; }
        this.log(`Settings: apm ${pushArguments(definition, desired).join(' ')}\n`);
        const result = await client.execute(pushArguments(definition, desired));
        file = await this.readConfig(client);
        actual = normalize(definition, file[definition.file]);
        if (result.exitCode === 0 && equals(actual, desired)) { next[definition.key] = desired; continue; }
        this.reportError(`APM could not apply setting ${definition.key}: ${result.exitCode === 0 ? 'the persisted value differs from the requested value' : summary(result)}.`);
      }
      if (way !== 'none') {
        const current = normalize(definition, vscode.workspace.getConfiguration('apm').get(definition.setting));
        if (same(current, desired)) await this.write(`apm.${definition.setting}`, settingValue(definition, actual));
        else this.again = true;
      }
      next[definition.key] = actual;
    }
    await this.state.update(CONFIG, next);
  }

  private async write(key: string, value: CliValue | undefined) {
    const [section, ...rest] = key.split('.');
    await vscode.workspace.getConfiguration(section).update(rest.join('.'), value, vscode.ConfigurationTarget.Global);
  }
}
