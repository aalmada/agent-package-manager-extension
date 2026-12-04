import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parse } from 'yaml';

test('Marketplace metadata identifies the public repository and uses a PNG icon', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
    name: string; publisher: string; repository: { url: string }; icon: string;
  };
  assert.equal(`${manifest.publisher}.${manifest.name}`, 'antao-almada.apm-package-manager');
  assert.equal(manifest.repository.url, 'https://github.com/aalmada/agent-package-manager-extension.git');
  const icon = readFileSync(manifest.icon);
  assert.deepEqual(icon.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(icon.readUInt32BE(16), 256);
  assert.equal(icon.readUInt32BE(20), 256);
});

test('manual publishing validates CI and distributes its VSIX with scoped permissions', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
    on: Record<string, unknown>; jobs: { test: { env: { APM_CI_VERSION: string }; steps: { uses?: string }[] } };
  };
  const contract = JSON.parse(readFileSync('src/apm/contract.json', 'utf8')) as { version: string };
  assert.ok(Object.hasOwn(ci.on, 'workflow_call'));
  assert.equal(ci.jobs.test.env.APM_CI_VERSION, contract.version);
  const workflow = parse(readFileSync('.github/workflows/publish.yml', 'utf8')) as {
    on: Record<string, unknown>;
    jobs: {
      validate: { needs: string; uses: string };
      publish: { needs: string; permissions: Record<string, string>; steps: { uses?: string; run?: string; with?: Record<string, string> }[] };
      'open-vsx': { needs: string; permissions: Record<string, string>; steps: { uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[] };
      'github-release': { needs: string; permissions: Record<string, string>; steps: { uses?: string; run?: string; with?: Record<string, string> }[] };
    };
  };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.jobs.validate.needs, 'validate-ref');
  assert.equal(workflow.jobs.validate.uses, './.github/workflows/ci.yml');
  assert.equal(workflow.jobs.publish.needs, 'validate');
  assert.equal(workflow.jobs.publish.permissions['id-token'], 'write');
  const publish = workflow.jobs.publish.steps.find(step => step.run?.includes('vsce publish'));
  assert.match(publish?.run ?? '', /vsce publish --oidc --packagePath/);
  assert.deepEqual(workflow.jobs['open-vsx'].permissions, { contents: 'read', 'id-token': 'write' });
  assert.deepEqual(workflow.jobs['github-release'].permissions, { contents: 'write' });
  const openVsx = workflow.jobs['open-vsx'].steps.find(step => step.run?.includes('ovsx publish'));
  assert.equal(openVsx?.env?.OVSX_PAT, undefined);
  assert.match(openVsx?.run ?? '', /ovsx publish "\$\{packages\[0\]\}" --trusted-publishing/);
  for (const job of [workflow.jobs.publish, workflow.jobs['open-vsx'], workflow.jobs['github-release']]) {
    assert.equal(job.needs, 'validate');
    const artifact = job.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    assert.equal(artifact?.with?.name, 'apm-ubuntu-latest');
    assert.equal(artifact?.with?.path, 'release');
    for (const step of job.steps) {
      if (step.uses?.startsWith('actions/')) assert.match(step.uses, /^actions\/[\w-]+@[0-9a-f]{40}$/);
    }
  }
  for (const step of ci.jobs.test.steps) {
    if (step.uses?.startsWith('actions/')) assert.match(step.uses, /^actions\/[\w-]+@[0-9a-f]{40}$/);
  }
});

test('release jobs require one validated package and reject an existing tag', { skip: process.platform === 'win32' }, () => {
  const workflow = parse(readFileSync('.github/workflows/publish.yml', 'utf8')) as {
    jobs: Record<string, { steps: { run?: string }[] }>;
  };
  const openVsx = workflow.jobs['open-vsx'].steps.find(step => step.run?.includes('ovsx publish'))!.run!;
  const release = workflow.jobs['github-release'].steps.find(step => step.run?.includes('gh release create'))!.run!;
  const dir = mkdtempSync(join(tmpdir(), 'apm-release-test-'));
  try {
    mkdirSync(join(dir, 'release'));
    writeFileSync(join(dir, 'package.json'), '{"version":"1.2.3"}');
    const log = join(dir, 'calls');
    writeFileSync(join(dir, 'git'), '#!/bin/bash\nif [ "${EXISTING_TAG:-}" = yes ]; then echo "abc refs/tags/v1.2.3"; fi\nif [ "${FAIL_GIT:-}" = yes ]; then exit 1; fi\n', { mode: 0o755 });
    for (const command of ['gh', 'npx']) {
      writeFileSync(join(dir, command), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CALLS"\n', { mode: 0o755 });
    }
    const run = (script: string, extra: Record<string, string> = {}) => {
      writeFileSync(log, '');
      const result = spawnSync('bash', ['-e', '-c', script], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, CALLS: log, OVSX_PAT: '',
          GITHUB_REPOSITORY: 'owner/repo', GITHUB_SHA: 'abc123', ...extra }
      });
      return { result, calls: readFileSync(log, 'utf8') };
    };
    assert.notEqual(run(openVsx).result.status, 0);
    assert.notEqual(run(release).result.status, 0);
    writeFileSync(join(dir, 'release', 'package.vsix'), '');
    const published = run(openVsx);
    assert.equal(published.result.status, 0, published.result.stderr);
    assert.match(published.calls, /^ovsx publish release\/package\.vsix --trusted-publishing\n$/);
    const created = run(release);
    assert.equal(created.result.status, 0, created.result.stderr);
    assert.match(created.calls, /release create v1\.2\.3 release\/package\.vsix --repo owner\/repo --target abc123/);
    const tagFailures: Record<string, string>[] = [{ EXISTING_TAG: 'yes' }, { FAIL_GIT: 'yes' }];
    for (const extra of tagFailures) {
      const rejected = run(release, extra);
      assert.notEqual(rejected.result.status, 0);
      assert.equal(rejected.calls, '');
    }
    writeFileSync(join(dir, 'release', 'second.vsix'), '');
    assert.notEqual(run(openVsx).result.status, 0);
    assert.notEqual(run(release).result.status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('canary failure creates at most one open issue without granting the test job write access', { skip: process.platform === 'win32' }, () => {
  const workflow = parse(readFileSync('.github/workflows/apm-canary.yml', 'utf8')) as {
    permissions: Record<string, string>;
    jobs: { latest: { permissions?: Record<string, string> }; notify: {
      needs: string; if: string; permissions: Record<string, string>; steps: { run: string; uses?: string }[]
    } };
  };
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.latest.permissions, undefined);
  assert.deepEqual(workflow.jobs.notify.permissions, { issues: 'write' });
  assert.equal(workflow.jobs.notify.needs, 'latest');
  assert.match(workflow.jobs.notify.if, /needs\.latest\.result == 'failure'/);
  assert.match(workflow.jobs.notify.if, /default_branch/);
  assert.ok(workflow.jobs.notify.steps.every(step => !step.uses));
  const dir = mkdtempSync(join(tmpdir(), 'apm-canary-test-'));
  try {
    const log = join(dir, 'calls');
    writeFileSync(join(dir, 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "$GH_TEST_LOG"
if [ "$1" = api ]; then
  if [ "\${GH_TEST_FAIL:-}" = yes ]; then exit 1; fi
  printf '%s' "\${GH_TEST_EXISTING:-}"
fi
`, { mode: 0o755 });
    const run = (existing: string, fail = false) => {
      writeFileSync(log, '');
      const result = spawnSync('bash', ['-c', workflow.jobs.notify.steps[0].run], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GH_TEST_LOG: log, GH_TEST_EXISTING: existing,
          GH_TEST_FAIL: fail ? 'yes' : '', GITHUB_REPOSITORY: 'owner/repo', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '123' }
      });
      return { result, calls: readFileSync(log, 'utf8') };
    };
    const created = run('');
    assert.equal(created.result.status, 0, created.result.stderr);
    assert.match(created.calls, /issue create --repo owner\/repo/);
    assert.match(created.calls, /https:\/\/github\.com\/owner\/repo\/actions\/runs\/123/);
    const duplicate = run('42');
    assert.equal(duplicate.result.status, 0, duplicate.result.stderr);
    assert.doesNotMatch(duplicate.calls, /issue create/);
    const failed = run('', true);
    assert.notEqual(failed.result.status, 0);
    assert.doesNotMatch(failed.calls, /issue create/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
