import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCommandResult, presentCommandOutput } from '../../src/apm/presentation';

test('CLI tables render as Markdown tables with concise summaries', () => {
  const output = [
    '+----------------------+---------+',
    '| Package              | Status  |',
    '|----------------------+---------|',
    '| owner/first          | active  |',
    '| owner/second-package |         |',
    '|                      | pending |',
    '+----------------------+---------+'
  ].join('\n');
  const presentation = presentCommandOutput(output);
  assert.equal(presentation.summary, 'APM returned 2 rows.');
  assert.match(presentation.body, /\| Package \| Status \|/);
  assert.match(presentation.body, /\| owner\/second-package \| pending \|/);
});

test('flat JSON arrays render as Markdown tables', () => {
  const presentation = presentCommandOutput(JSON.stringify([
    { target: 'copilot', status: 'active', deploy_dir: '.github/' },
    { target: 'claude', status: 'inactive', deploy_dir: '.claude/' }
  ]));
  assert.equal(presentation.summary, 'APM returned 2 items.');
  assert.match(presentation.body, /\| target \| status \| deploy\\_dir \|/);
  assert.match(presentation.body, /\| copilot \| active \| \.github\/ \|/);
});

test('trees retain structure and simple output stays concise', () => {
  const tree = presentCommandOutput('.\n`-- owner/package@1.0.0\n    `-- 2 skills');
  assert.match(tree.body, /```text\n\.[\s\S]*`-- owner\/package/);
  assert.equal(presentCommandOutput('owner/package@1.0.0').body, 'owner/package@1.0.0');
});

test('complete reports normalize metadata, diagnostics, and raw output', () => {
  const report = formatCommandResult({
    title: 'Dependency report',
    status: 'failed',
    command: 'apm deps tree',
    scope: 'Project',
    exitCode: 1,
    stdout: 'partial table',
    stderr: 'lockfile missing'
  });
  assert.match(report, /# Dependency report/);
  assert.match(report, /\| Status \| Failed \|/);
  assert.match(report, /\| Command \| apm deps tree \|/);
  assert.match(report, /## Diagnostics/);
  assert.match(report, /<summary>View exact APM output<\/summary>/);
  assert.match(report, /lockfile missing/);
});

test('specialized reports remain the primary result while raw JSON is preserved', () => {
  const report = formatCommandResult({
    title: 'Workspace audit',
    status: 'success',
    exitCode: 0,
    stdout: '{"passed":true}',
    display: 'Result: Passed\nScan coverage: Complete\nFindings returned: 0'
  });
  assert.match(report, /Result: Passed[\s\S]*Scan coverage: Complete/);
  assert.match(report, /<summary>View exact APM output<\/summary>[\s\S]*\{"passed":true\}/);
});
