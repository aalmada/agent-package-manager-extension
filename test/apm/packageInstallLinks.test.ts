import assert from 'node:assert/strict';
import test from 'node:test';
import { packageInstallLink } from '../../src/packageInstallLinks';
import { packageSourceFromUri } from '../../src/packageInstallUri';

const reference = 'owner/repository#main';
const uri = 'vscode://publisher.extension/install?package=owner%2Frepository%23main';
const redirect = `https://vscode.dev/redirect?url=${encodeURIComponent(uri).replace(/[!'()*]/g, character =>
  `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`;

test('creates an editor-specific install URI with an encoded package ref', () => {
  const generated = packageInstallLink(reference, 'vscode-insiders', 'publisher.extension', 'uri');
  assert.equal(generated, 'vscode-insiders://publisher.extension/install?package=owner%2Frepository%23main');
  const parsed = new URL(generated);
  assert.equal(packageSourceFromUri({
    authority: parsed.host,
    path: parsed.pathname,
    query: decodeURIComponent(parsed.search.slice(1)),
    fragment: parsed.hash.slice(1)
  }, 'publisher.extension'), reference);
});

test('creates GitHub-ready Markdown links and badges using a vscode.dev redirect', () => {
  assert.equal(packageInstallLink(reference, 'vscode', 'publisher.extension', 'markdown'),
    `[Install with APM](${redirect})`);
  assert.equal(packageInstallLink(reference, 'vscode', 'publisher.extension', 'badge'),
    `[![Install with APM](https://img.shields.io/badge/Install%20with-APM-blue?logo=visualstudiocode)](${redirect})`);
});

test('rejects invalid package sources and malformed editor identifiers', () => {
  assert.throws(() => packageInstallLink('owner/repo&other=value', 'vscode', 'publisher.extension', 'uri'), /unsupported/);
  assert.throws(() => packageInstallLink('owner/repo', 'bad scheme', 'publisher.extension', 'uri'), /this editor/);
});
