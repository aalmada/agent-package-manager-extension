import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandOutcome, formatCommandResult, presentCommandOutput } from '../../src/apm/presentation';
import { renderMarkdown, renderResultMarkdown } from '../../src/views/markdown';

test('command outcomes preserve command, scope, status, and cancellation', () => {
  const failed = commandOutcome({ stdout: 'partial', stderr: 'diagnostic', exitCode: 2 },
    'apm marketplace check', 'Project');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.command, 'apm marketplace check');
  assert.equal(failed.scope, 'Project');

  const cancelled = commandOutcome({ stdout: 'partial', stderr: '', exitCode: -1 },
    'apm install', 'User', { cancelled: true, error: 'APM operation cancelled.' });
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.error!, /cancelled/);

  const failedWithZeroExit = commandOutcome({ stdout: '', stderr: '', exitCode: 0 },
    'apm audit', 'Project', { error: 'APM operation timed out.' });
  assert.equal(failedWithZeroExit.status, 'failed');
});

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
  assert.match(presentCommandOutput('{"command":"echo ready | cat"}').body, /echo ready \\\\?\| cat/);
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
  assert.match(report, /## Redacted original output/);
  assert.match(report, /<summary>View APM stdout and stderr<\/summary>/);
  assert.match(report, /### stdout[\s\S]*partial table/);
  assert.match(report, /### stderr[\s\S]*lockfile missing/);
  assert.match(report, /lockfile missing/);
  const rendered = renderResultMarkdown(report).html;
  assert.match(rendered, /<details>/);
  assert.match(rendered, /<summary>View APM stdout and stderr<\/summary>/);
  assert.doesNotMatch(renderMarkdown(report).html, /<details>/, 'README rendering keeps raw HTML disabled');
  assert.doesNotMatch(renderResultMarkdown(`${report}\n<script>alert(1)</script>`).html, /script|alert\(1\)/,
    'Result rendering sanitizes raw HTML outside the supported report markup');
});

test('execution errors render as diagnostics without replacing captured streams', () => {
  const report = formatCommandResult({
    title: 'Timed out audit',
    status: 'failed',
    exitCode: -1,
    stdout: 'partial stdout',
    stderr: 'partial stderr',
    error: 'APM operation timed out; partial changes may remain.'
  });
  assert.match(report, /## Diagnostics[\s\S]*partial stderr[\s\S]*APM operation timed out/);
  assert.match(report, /### stdout[\s\S]*partial stdout/);
  assert.match(report, /### stderr[\s\S]*partial stderr/);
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
  assert.match(report, /<summary>View APM stdout and stderr<\/summary>[\s\S]*### stdout[\s\S]*\{"passed":true\}/);
});
