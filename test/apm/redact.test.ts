import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containsUrlCredentials, redact, redactApmCommand, safePayload } from '../../src/apm/redact';

test('formatted APM commands redact option values and URL credentials', () => {
  assert.equal(redactApmCommand(['install', '--mcp', 'server', '--env', 'FOO=opaque-env',
    '--header', 'Cookie: opaque-cookie', '--url', 'https://host.test/mcp?token=opaque-url']),
  'apm install --mcp server --env FOO=[redacted] --header Cookie: [redacted] --url https://host.test/mcp?token=[redacted]');
});

test('logs and nested metadata remove credentials before reaching UI', () => {
  for (const text of ['https://user:password@host/repo', 'Authorization: Bearer abc123secret', '{"access_token":"sensitive-value"}', 'GITHUB_APM_PAT=value123', 'github_pat_0123456789']) {
    const output = redact(text);
    for (const secret of ['password@', 'abc123secret', 'sensitive-value', 'value123', 'github_pat_0123456789']) assert.ok(!output.includes(secret), output);
  }
  assert.deepEqual(safePayload({ nested: { password: 'private-value' }, description: 'Public documentation' }), { nested: { password: '[redacted]' }, description: 'Public documentation' });
  assert.deepEqual(safePayload({ description: 'token=example-value', other: 'visible' }), { description: 'token=[redacted]', other: 'visible' });
});

test('URL redaction covers token-only HTTP userinfo and passwords without hiding SSH usernames', () => {
  for (const source of ['https://example-user@host.test/repo', 'HTTP://example-user@host.test/repo', 'https://part-one@part-two@host.test/repo', 'ssh://git:example-value@host.test/repo']) {
    assert.equal(containsUrlCredentials(source), true);
    assert.match(redact(source), /\/\/\[redacted\]@host\.test/);
  }
  for (const source of ['ssh://git@host.test/repo', 'git@host.test:org/repo', 'https://host.test/repo']) {
    assert.equal(containsUrlCredentials(source), false);
    assert.equal(redact(source), source);
  }
});

test('credential query parameters and API key fields are rejected or redacted', () => {
  for (const name of ['api_key', '%61pi%5Fkey', 'access_token', 'X-Amz-Signature', 'sig']) {
    const url = `https://host.test/marketplace.json?${name}=synthetic-value&channel=stable`;
    assert.equal(containsUrlCredentials(url), true, name);
    assert.doesNotMatch(redact(url), /synthetic-value/);
    assert.match(redact(url), /channel=stable/);
  }
  const publicUrl = 'https://host.test/marketplace.json?channel=stable';
  assert.equal(containsUrlCredentials(publicUrl), false);
  assert.equal(redact(publicUrl), publicUrl);
  assert.deepEqual(safePayload({ env: { API_KEY: 'synthetic-value', ACCESS_KEY: 'synthetic-value', REGION: 'west' } }),
    { env: { API_KEY: '[redacted]', ACCESS_KEY: '[redacted]', REGION: 'west' } });
  assert.equal(redact('API_KEY=synthetic-value'), 'API_KEY=[redacted]');
  assert.equal(redact('{"api_key":"synthetic-value"}'), '{"api_key":"[redacted]"}');
});

test('plaintext assignments redact delimiters and URL-like values without hiding URL query parameters', () => {
  for (const [input, expected] of [
    ['password=synthetic-prefix&private-suffix', 'password=[redacted]'],
    ['token: synthetic-prefix#private-suffix', 'token: [redacted]'],
    ['api_key=https://host.test/path?part=private&suffix=private', 'api_key=[redacted]'],
    ['prefixhttps://synthetic-user@host.test/path', 'prefixhttps://[redacted]@host.test/path'],
    ['https://host.test/path#token=synthetic-prefix&private-suffix', 'https://host.test/path#token=[redacted]'],
    ['https://host.test/path?password=first&token=second&channel=stable#section',
      'https://host.test/path?password=[redacted]&token=[redacted]&channel=stable#section'],
    ['https://host.test/path?channel=stable password=synthetic&private',
      'https://host.test/path?channel=stable password=[redacted]']
  ]) {
    assert.equal(redact(input), expected);
  }
  assert.deepEqual(safePayload({ message: 'password=synthetic-prefix&private-suffix' }),
    { message: 'password=[redacted]' });
});
