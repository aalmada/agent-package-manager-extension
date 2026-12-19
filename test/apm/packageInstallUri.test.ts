import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packageSourceFromUri, type PackageInstallUri } from '../../src/packageInstallUri';

const extensionId = 'antao-almada.apm-package-manager';

function packageUri(value: string): PackageInstallUri {
  const uri = new URL(value);
  return {
    authority: uri.host,
    path: uri.pathname,
    query: uri.search.slice(1),
    fragment: uri.hash.slice(1)
  };
}

test('package install URI decodes one complete package reference', () => {
  const source = 'owner/repository#v1.2.3+build%2Fmetadata';
  const uri = packageUri(`vscode://${extensionId}/install?package=${encodeURIComponent(source)}`);
  assert.equal(packageSourceFromUri(uri, extensionId), source);
});

test('package install URI rejects mismatched routes and ambiguous query parameters', () => {
  const cases = [
    `vscode://other.extension/install?package=owner%2Frepository`,
    `vscode://${extensionId}/other?package=owner%2Frepository`,
    `vscode://${extensionId}/install`,
    `vscode://${extensionId}/install?package=owner%2Frepository&package=another%2Frepository`,
    `vscode://${extensionId}/install?package=owner%2Frepository&source=another`,
    `vscode://${extensionId}/install?package=owner%2Frepository%26source%3Danother`
  ];
  for (const value of cases) assert.throws(() => packageSourceFromUri(packageUri(value), extensionId));
  assert.equal(packageSourceFromUri(packageUri(`vscode-insiders://${extensionId}/install?package=owner%2Frepository`), extensionId),
    'owner/repository');
});

test('package install URI rejects fragments, URL credentials, and control characters', () => {
  const cases = [
    `vscode://${extensionId}/install?package=owner%2Frepository#v1.2.3`,
    `vscode://${extensionId}/install?package=https%3A%2F%2Fuser%3Asecret%40example.com%2Fpackage`,
    `vscode://${extensionId}/install?package=owner%2Frepo%01`,
    `vscode://${extensionId}/install?package=owner%2Frepo%85`,
    `vscode://${extensionId}/install?package=owner%2Frepo%E2%80%AE`,
    `vscode://${extensionId}/install?package=owner%2Frepo%E2%80%8B`,
    `vscode://${extensionId}/install?package=%2Dglobal`,
    `vscode://${extensionId}/install?package=owner%2Frepo%20name`
  ];
  for (const value of cases) assert.throws(() => packageSourceFromUri(packageUri(value), extensionId));
});

test('package install URI rejects malformed encoding and encoded extra parameters', () => {
  const cases = [
    `vscode://${extensionId}/install?package=owner%2Frepo%ZZ`,
    `vscode://${extensionId}/install?package=owner%2Frepo%26source%3Danother`
  ];
  for (const value of cases) assert.throws(() => packageSourceFromUri(packageUri(value), extensionId));
});
