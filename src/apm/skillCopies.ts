import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { record } from './adapters';
import { resolveContained } from './manifest';
import type { Scope, SkillCopy } from './types';

export function dependencyIdentity(dep: Record<string, unknown>): string | undefined {
  if (dep.source === 'local' && typeof dep.local_path === 'string') {
    return typeof dep.anchored_local_path === 'string' ? `local:${dep.anchored_local_path}` : dep.local_path;
  }
  if (typeof dep.repo_url !== 'string' || !dep.repo_url) return undefined;
  const host = typeof dep.host === 'string' && dep.host !== 'github.com' && !dep.registry_prefix ? `${dep.host}/` : '';
  const virtual = dep.is_virtual && typeof dep.virtual_path === 'string' ? `/${dep.virtual_path}` : '';
  return `${host}${dep.repo_url}${virtual}`;
}

function firstString(candidates: unknown[]): string | undefined {
  for (const candidate of candidates) if (typeof candidate === 'string' && candidate) return candidate;
  return undefined;
}

function packageSource(dep: Record<string, unknown>): string {
  return firstString([dep.source === 'local' ? dep.local_path : undefined, dep.repo_url, dep.discovered_via])
    ?? dependencyIdentity(dep) ?? 'Unknown source';
}

function packageName(dep: Record<string, unknown>, identity: string): string {
  return firstString([dep.alias, dep.marketplace_plugin_name, dep.name]) ?? identity;
}

export async function readSkillCopies(scope: Scope): Promise<SkillCopy[]> {
  let lock: unknown;
  try { lock = parseYaml(await readFile(join(scope.path, 'apm.lock.yaml'), 'utf8')); }
  catch (error) {
    if (record(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!record(lock)) return [];
  const deployments = Array.isArray(lock.deployments) ? lock.deployments.filter(record) : [];
  const byPath = new Map<string, Record<string, unknown>>();
  for (const deployment of deployments) {
    if (deployment.kind === 'project-relative' && typeof deployment.value === 'string' && !byPath.has(deployment.value)) {
      byPath.set(deployment.value, deployment);
    }
  }
  const dependencies = Array.isArray(lock.dependencies) ? lock.dependencies.filter(record) : [];
  const copies: SkillCopy[] = [];
  for (const dep of dependencies) {
    if (!Array.isArray(dep.deployed_files)) continue;
    const identity = dependencyIdentity(dep);
    if (!identity) continue;
    for (const value of dep.deployed_files) {
      if (typeof value !== 'string' || !/[\\/]SKILL\.md$/i.test(value)) continue;
      const absolutePath = await resolveContained(scope.path, value);
      if (!absolutePath) continue;
      try { if (!(await stat(absolutePath)).isFile()) continue; }
      catch (error) {
        if (record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue;
        throw error;
      }
      const deployment = byPath.get(value);
      const activeOwner = typeof deployment?.active_owner === 'string' ? deployment.active_owner : null;
      copies.push({
        name: basename(dirname(value)),
        relativePath: value,
        absolutePath,
        scope,
        packageName: packageName(dep, identity),
        version: typeof dep.version === 'string' && dep.version !== 'unknown' ? dep.version : 'Not specified',
        source: packageSource(dep),
        direct: dep.depth === undefined || dep.depth === 1,
        activeOwner: activeOwner === null ? null : activeOwner === identity
      });
    }
  }
  return copies.sort((left, right) =>
    left.name.localeCompare(right.name) || left.scope.label.localeCompare(right.scope.label) || left.relativePath.localeCompare(right.relativePath));
}

export function duplicateSkillGroups(copies: readonly SkillCopy[]): { name: string; copies: SkillCopy[] }[] {
  const groups = new Map<string, SkillCopy[]>();
  for (const copy of copies) {
    const key = copy.name.toLocaleLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), copy]);
  }
  return [...groups.values()].filter(group => group.length > 1).map(group => ({ name: group[0].name, copies: group }));
}

export type SkillCopyGroup = ReturnType<typeof duplicateSkillGroups>[number];
