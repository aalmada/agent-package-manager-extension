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
    assert.equal(copies[0].packageName, 'review-package');
    assert.equal(copies[0].version, '1.2.3');
    assert.equal(copies[0].activeOwner, true);
    assert.equal(copies[0].direct, true);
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
    packageName: 'acme/review', version: '1.0.0', source: 'acme/review', direct: true, activeOwner: true
  };
  const copies = [
    { ...base, name: 'Review', scope: { kind: 'workspace' as const, label: 'project', path: '/project' } },
    { ...base, name: 'review', absolutePath: '/user/.agents/skills/review/SKILL.md',
      scope: { kind: 'global' as const, label: 'User', path: '/user' } }
  ];
  assert.equal(duplicateSkillGroups(copies)[0].copies.length, 2);
});
