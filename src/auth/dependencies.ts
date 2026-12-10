import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { record } from '../apm/adapters';
import { readOptional } from '../apm/manifest';
import { defaultGithubOrigin, qualifyHostlessSource, repositoryFromPackageSource, type Repository, type RepositoryHost } from './repositories';

function manifestDefaultOrigin(document: Record<string, unknown>, fallback: string): string {
  if (document.default_host === undefined || document.default_host === null) return fallback;
  const host = typeof document.default_host === 'string' ? document.default_host : '';
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(host)) {
    throw new Error('Invalid default_host in apm.yml: use a bare hostname.');
  }
  return `https://${host.toLowerCase()}`;
}

/** Reads only the manifest's shorthand host for a remote version lookup. */
export async function dependencyDefaultOrigin(root: string): Promise<string> {
  const fallback = defaultGithubOrigin();
  const text = await readOptional(join(root, 'apm.yml'));
  if (text === undefined) return fallback;
  const document: unknown = parseYaml(text);
  if (!record(document)) throw new Error('Cannot read authentication context from apm.yml: expected an object.');
  return manifestDefaultOrigin(document, fallback);
}

/** Read dependency expressions without invoking APM or accessing remote repositories. */
export async function dependencyContext(root: string): Promise<{ expressions: string[]; defaultOrigin: string }> {
  const expressions: string[] = [];
  let defaultOrigin = defaultGithubOrigin();
  for (const name of ['apm.yml', 'apm.lock.yaml']) {
    const text = await readOptional(join(root, name));
    if (text === undefined) continue;
    const document: unknown = parseYaml(text);
    if (!record(document)) throw new Error(`Cannot read authentication context from ${name}: expected an object.`);
    if (name === 'apm.yml') defaultOrigin = manifestDefaultOrigin(document, defaultOrigin);
    for (const dependencies of [document.dependencies, document.devDependencies]) {
      const entries = Array.isArray(dependencies) ? dependencies : record(dependencies) && Array.isArray(dependencies.apm) ? dependencies.apm : [];
      for (const value of entries) {
        if (typeof value === 'string') expressions.push(value);
        else if (record(value)) {
          if (value.source === 'local' || (typeof value.repo_url === 'string' && value.repo_url.startsWith('_local/'))) continue;
          if (typeof value.name === 'string' && typeof value.marketplace === 'string') expressions.push(`${value.name}@${value.marketplace}`);
          if (typeof value.host === 'string' && typeof value.repo_url === 'string') expressions.push(`https://${value.host}/${value.repo_url}`);
          else for (const field of ['git', 'repo', 'repository', 'url', 'repo_url']) {
            if (typeof value[field] === 'string') expressions.push(value[field]);
          }
        }
      }
    }
  }
  return { expressions, defaultOrigin };
}

export async function dependencyRepositories(root: string, hosts: readonly RepositoryHost[]): Promise<Repository[]> {
  const { expressions, defaultOrigin } = await dependencyContext(root);
  return expressions.map(source => repositoryFromPackageSource(qualifyHostlessSource(source, defaultOrigin), hosts))
    .filter((repository): repository is Repository => repository !== undefined);
}
