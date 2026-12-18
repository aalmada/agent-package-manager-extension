import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { contentSecurityPolicy } from './csp';
import { renderResultMarkdown } from './markdown';

export function resultHtml(webview: vscode.Webview, extension: vscode.Uri, markdown: string): string {
  const nonce = randomBytes(18).toString('base64');
  const stylesheet = webview.asWebviewUri(vscode.Uri.joinPath(extension, 'dist', 'webview.css'));
  const body = renderResultMarkdown(markdown).html;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(webview.cspSource, nonce)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${stylesheet}">
</head><body><main class="result-preview">${body}</main></body></html>`;
}
