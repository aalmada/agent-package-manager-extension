import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { duplicateSkillGroups, readSkillCopies } from '../../src/apm/skillCopies';

test('skill inventory preserves project and user deployment provenance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-skill-copies-'));
  try {
    await mkdir(join(root, '.agents', 'skills', 'review'), { recursive: true });
    await writeFile(join(root, '.agents', 'skills', 'review', 'SKILL.md'), '# Review\n');
    await writeFile(join(root, 'apm.lock.yaml'), [
      'dependencies:',
      '  - name: review-package',
      '    repo_url: acme/review-package',
      '    version: 1.2.3',
      '    depth: 1',
      '    deployed_files:',
      '      - .agents/skills/review/SKILL.md',
      'deployments:',
      '  - kind: project-relative',
      '    value: .agents/skills/review/SKILL.md',
      '    active_owner: acme/review-package',
      ''
    ].join('\n'));
    const scope = { kind: 'workspace' as const, label: 'project', path: root };
    const copies = await readSkillCopies(scope);
    assert.equal(copies.length, 1);
    assert.equal(copies[0].name, 'review');
    assert.equal(copies[0].relativePath, '.agents/skills/review/SKILL.md');
    assert.equal(copies[0].absolutePath, await realpath(join(root, '.agents', 'skills', 'review', 'SKILL.md')));
    assert.equal(copies[0].deploymentRoot, root);
    assert.equal(copies[0].packageName, 'review-package');
    assert.equal(copies[0].version, '1.2.3');
    assert.equal(copies[0].activeOwner, true);
    assert.equal(copies[0].direct, true);
    assert.deepEqual(copies[0].ownershipClaims, ['review-package']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('duplicate skill groups reject symlink escapes and match names case-insensitively', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-skill-link-'));
  const external = await mkdtemp(join(tmpdir(), 'apm-skill-external-'));
  try {
    await mkdir(join(root, '.agents', 'skills'), { recursive: true });
    await mkdir(join(external, 'review'));
    await writeFile(join(external, 'review', 'SKILL.md'), '# External\n');
    await symlink(join(external, 'review'), join(root, '.agents', 'skills', 'review'));
    await writeFile(join(root, 'apm.lock.yaml'), [
      'dependencies:',
      '  - repo_url: acme/review-package',
      '    deployed_files:',
      '      - .agents/skills/review/SKILL.md',
      ''
    ].join('\n'));
    await assert.rejects(readSkillCopies({ kind: 'workspace', label: 'project', path: root }), /symlink escapes/);
  } finally {
    await Promise.all([rm(root, { recursive: true, force: true }), rm(external, { recursive: true, force: true })]);
  }

  const base = {
    relativePath: '.agents/skills/review/SKILL.md', absolutePath: '/project/.agents/skills/review/SKILL.md',
    deploymentRoot: '/project',
    packageName: 'acme/review', version: '1.0.0', source: 'acme/review', direct: true, activeOwner: true,
    ownershipClaims: ['acme/review']
  };
  const copies = [
    { ...base, name: 'Review', scope: { kind: 'workspace' as const, label: 'project', path: '/project' } },
    { ...base, name: 'review', absolutePath: '/user/.agents/skills/review/SKILL.md',
      deploymentRoot: '/user',
      scope: { kind: 'global' as const, label: 'User', path: '/user' } }
  ];
  assert.equal(duplicateSkillGroups(copies)[0].copies.length, 2);
});

test('root project skills and custom user deployment roots are included', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-skill-home-'));
  const metadata = join(home, '.custom-apm');
  try {
    await mkdir(join(home, '.agents', 'skills', 'root-skill'), { recursive: true });
    await mkdir(metadata, { recursive: true });
    await writeFile(join(home, '.agents', 'skills', 'root-skill', 'SKILL.md'), '# Root\n');
    await writeFile(join(metadata, 'apm.lock.yaml'), [
      'dependencies: []',
      'local_deployed_files:',
      '  - .agents/skills/root-skill/SKILL.md',
      'deployments:',
      '  - kind: project-relative',
      '    value: .agents/skills/root-skill/SKILL.md',
      '    active_owner: "."',
      ''
    ].join('\n'));
    const copies = await readSkillCopies(
      { kind: 'global', label: 'User', path: metadata }, home
    );
    assert.equal(copies.length, 1);
    assert.equal(copies[0].packageName, 'User project root');
    assert.equal(copies[0].activeOwner, true);
    assert.deepEqual(copies[0].ownershipClaims, ['User project root']);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('malformed lockfile collections are explicit inventory errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-skill-invalid-'));
  try {
    await writeFile(join(root, 'apm.lock.yaml'), 'dependencies: not-a-list\n');
    await assert.rejects(readSkillCopies({ kind: 'workspace', label: 'project', path: root }),
      /dependencies must be a list/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('duplicate skill groups merge multiple ownership claims for one physical path', () => {
  const base = {
    name: 'review', relativePath: '.agents/skills/review/SKILL.md',
    absolutePath: '/project/.agents/skills/review/SKILL.md',
    deploymentRoot: '/project',
    scope: { kind: 'workspace' as const, label: 'project', path: '/project' },
    packageName: 'owner/first', version: '1.0.0', source: 'owner/first',
    direct: true, activeOwner: true as boolean | null, ownershipClaims: ['owner/first']
  };
  const groups = duplicateSkillGroups([
    base,
    { ...base, packageName: 'owner/second', ownershipClaims: ['owner/second'] },
    { ...base, absolutePath: '/user/.agents/skills/review/SKILL.md', relativePath: '.agents/skills/review/SKILL.md',
      deploymentRoot: '/user',
      scope: { kind: 'global' as const, label: 'User', path: '/user' } }
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].copies.length, 2);
  assert.deepEqual(groups[0].copies[0].ownershipClaims, ['owner/first', 'owner/second']);
});

test('inventory keeps metadata from the recorded active owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-skill-active-owner-'));
  try {
    await mkdir(join(root, '.agents', 'skills', 'review'), { recursive: true });
    await writeFile(join(root, '.agents', 'skills', 'review', 'SKILL.md'), '# Review\n');
    await writeFile(join(root, 'apm.lock.yaml'), [
      'dependencies:',
      '  - repo_url: owner/first',
      '    version: 1.0.0',
      '    depth: 1',
      '    deployed_files:',
      '      - .agents/skills/review/SKILL.md',
      '  - repo_url: owner/second',
      '    version: 2.0.0',
      '    depth: 2',
      '    deployed_files:',
      '      - .agents/skills/review/SKILL.md',
      'deployments:',
      '  - kind: project-relative',
      '    value: .agents/skills/review/SKILL.md',
      '    active_owner: owner/second',
      ''
    ].join('\n'));
    const copies = await readSkillCopies({ kind: 'workspace', label: 'project', path: root });
    assert.equal(copies.length, 1);
    assert.equal(copies[0].packageName, 'owner/second');
    assert.equal(copies[0].version, '2.0.0');
    assert.equal(copies[0].source, 'owner/second');
    assert.equal(copies[0].direct, false);
    assert.equal(copies[0].activeOwner, true);
    assert.deepEqual(copies[0].ownershipClaims, ['owner/first', 'owner/second']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
