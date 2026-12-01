import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogDiagnosis, catalogReport } from '../../src/apm/catalogDiagnostics';

test('catalog diagnostics distinguish strong evidence without claiming ambiguous causes', () => {
  const cases = [
    ['No authorized account can access https://github.com/org/repo', 'access', true],
    ['No marketplace.json found', 'manifest', true],
    ['Invalid marketplace manifest JSON: Unexpected token', 'malformed', false],
    ['Duplicate plugin name in team', 'malformed', false],
    ["fatal: couldn't find remote ref release", 'ref', false],
    ['The project-declared marketplace has no cached manifest yet.', 'uncached', false],
    ['Repository service rate limit reached for anonymous requests', 'unknown', false],
    ['network unavailable', 'unknown', false]
  ] as const;
  for (const [message, kind, authenticationRelevant] of cases) {
    const result = catalogDiagnosis(message);
    assert.equal(result.kind, kind, message);
    assert.equal(result.authenticationRelevant, authenticationRelevant, message);
  }
});

test('catalog reports retain scope and evidence while redacting URL credentials', () => {
  const report = catalogReport({ name: 'team', source: 'https://example:secret@git.test/org/team', ref: 'release' },
    'project', '/workspace/project', 'team: authentication failed');
  assert.match(report, /Scope: Project \(\/workspace\/project\)/);
  assert.match(report, /Source: https:\/\/\[redacted\]@git\.test\/org\/team/);
  assert.match(report, /authentication failed/);
  assert.doesNotMatch(report, /example:secret/);
});
