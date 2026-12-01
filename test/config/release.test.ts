import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('manual Marketplace publishing validates CI and publishes its VSIX with OIDC', () => {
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
      publish: { needs: string; permissions: Record<string, string>; steps: { uses?: string; run?: string }[] };
    };
  };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.jobs.validate.needs, 'validate-ref');
  assert.equal(workflow.jobs.validate.uses, './.github/workflows/ci.yml');
  assert.equal(workflow.jobs.publish.needs, 'validate');
  assert.equal(workflow.jobs.publish.permissions['id-token'], 'write');
  assert.ok(workflow.jobs.publish.steps.some(step => step.uses?.startsWith('actions/download-artifact@')));
  const publish = workflow.jobs.publish.steps.find(step => step.run?.includes('vsce publish'));
  assert.match(publish?.run ?? '', /vsce publish --oidc --packagePath/);
  for (const step of [...ci.jobs.test.steps, ...workflow.jobs.publish.steps]) {
    if (step.uses?.startsWith('actions/')) assert.match(step.uses, /^actions\/[\w-]+@[0-9a-f]{40}$/);
  }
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
