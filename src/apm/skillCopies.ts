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
  return firstString([dep.source === 'local' ? dep.local_path : undefined, dependencyIdentity(dep), dep.discovered_via])
    ?? 'Unknown source';
}

function packageName(dep: Record<string, unknown>, identity: string): string {
  return firstString([dep.alias, dep.marketplace_plugin_name, dep.name]) ?? identity;
}

function lockArray(lock: Record<string, unknown>, key: string): unknown[] {
  const value = lock[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`Cannot read APM skill inventory: lockfile ${key} must be a list.`);
  if (value.some(entry => !record(entry))) throw new Error(`Cannot read APM skill inventory: lockfile ${key} contains an invalid entry.`);
  return value;
}

function deployedFiles(dep: Record<string, unknown>, key: string): string[] {
  const value = dep[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new Error(`Cannot read APM skill inventory: ${key} must be a list of paths.`);
  }
  return value as string[];
}

export async function readSkillCopies(scope: Scope, deploymentRoot = scope.path): Promise<SkillCopy[]> {
  let lock: unknown;
  try { lock = parseYaml(await readFile(join(scope.path, 'apm.lock.yaml'), 'utf8')); }
  catch (error) {
    if (record(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!record(lock)) throw new Error('Cannot read APM skill inventory: apm.lock.yaml must contain a mapping.');
  const deployments = lockArray(lock, 'deployments').filter(record);
  const byPath = new Map<string, Record<string, unknown>>();
  for (const deployment of deployments) {
    if (deployment.kind === 'project-relative' && typeof deployment.value === 'string' && !byPath.has(deployment.value)) {
      byPath.set(deployment.value, deployment);
    }
  }
  const dependencies = lockArray(lock, 'dependencies').filter(record);
  const copies = new Map<string, SkillCopy>();
  const add = async (value: string, dep: Record<string, unknown>, identity: string, projectRoot = false) => {
    if (!/[\\/]SKILL\.md$/i.test(value)) return;
    const absolutePath = await resolveContained(deploymentRoot, value);
    if (!absolutePath) return;
    try { if (!(await stat(absolutePath)).isFile()) return; }
    catch (error) {
      if (record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return;
      throw error;
    }
    const deployment = byPath.get(value);
    const activeOwner = typeof deployment?.active_owner === 'string' ? deployment.active_owner : null;
    const claim = projectRoot ? `${scope.label} project root` : packageName(dep, identity);
    const candidate: SkillCopy = {
      name: basename(dirname(value)),
      relativePath: value.replaceAll('\\', '/'),
      absolutePath,
      deploymentRoot,
      scope,
      packageName: claim,
      version: projectRoot ? 'Project file' : typeof dep.version === 'string' && dep.version !== 'unknown' ? dep.version : 'Not specified',
      source: projectRoot ? `${scope.label} project` : packageSource(dep),
      direct: projectRoot || dep.depth === undefined || dep.depth === 1,
      activeOwner: activeOwner === null ? null : activeOwner === identity || projectRoot && activeOwner === '.',
      ownershipClaims: [claim]
    };
    const existing = copies.get(absolutePath);
    if (existing) {
      const claims = [...new Set([...existing.ownershipClaims, claim])];
      const preferred = candidate.activeOwner === true && existing.activeOwner !== true ? candidate : existing;
      preferred.ownershipClaims = claims;
      if (existing.activeOwner === true || candidate.activeOwner === true) preferred.activeOwner = true;
      else if (existing.activeOwner === null && candidate.activeOwner === null) preferred.activeOwner = null;
      else preferred.activeOwner = false;
      copies.set(absolutePath, preferred);
      return;
    }
    copies.set(absolutePath, candidate);
  };
  for (const dep of dependencies) {
    const identity = dependencyIdentity(dep);
    if (!identity) continue;
    for (const value of deployedFiles(dep, 'deployed_files')) await add(value, dep, identity);
  }
  for (const value of deployedFiles(lock, 'local_deployed_files')) await add(value, {}, '.', true);
  return [...copies.values()].sort((left, right) =>
    left.name.localeCompare(right.name) || left.scope.label.localeCompare(right.scope.label) || left.relativePath.localeCompare(right.relativePath));
}

export function duplicateSkillGroups(copies: readonly SkillCopy[]): { name: string; copies: SkillCopy[] }[] {
  const groups = new Map<string, SkillCopy[]>();
  const byPath = new Map<string, SkillCopy>();
  for (const copy of copies) {
    const existing = byPath.get(copy.absolutePath);
    if (existing) {
      existing.ownershipClaims = [...new Set([...existing.ownershipClaims, ...copy.ownershipClaims])];
      if (copy.activeOwner === true && existing.activeOwner !== true) byPath.set(copy.absolutePath, { ...copy, ownershipClaims: existing.ownershipClaims });
      continue;
    }
    byPath.set(copy.absolutePath, copy);
  }
  for (const copy of byPath.values()) {
    const key = copy.name.toLocaleLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), copy]);
  }
  return [...groups.values()].filter(group => group.length > 1).map(group => ({ name: group[0].name, copies: group }));
}

export type SkillCopyGroup = ReturnType<typeof duplicateSkillGroups>[number];
