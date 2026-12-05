import * as vscode from 'vscode';
import type { Scope } from './apm/types';

export function assertWorkspaceOpen(scope: Scope, message: string) {
  if (scope.kind === 'workspace' && !vscode.workspace.workspaceFolders?.some(folder =>
    folder.uri.scheme === 'file' && folder.uri.fsPath === scope.path)) {
    throw new Error(message);
  }
}
