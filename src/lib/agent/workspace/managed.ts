import type { ManagedWorkspace } from '../../managed-workspaces';

export const managedWorkspaces = require('../../../../electron/managed-workspaces') as {
  create(options: { chatId: string; kind: 'sandbox' | 'worktree'; sourcePath?: string | null; days?: number; branchHint?: string }): Promise<ManagedWorkspace>;
  inspect(path: string): Promise<ManagedWorkspace | null>;
  list(chatId?: string): ManagedWorkspace[];
  findByPath(path: string): ManagedWorkspace | null;
  update(id: string, action: string, options?: { days?: number; name?: unknown; expectedBranch?: unknown }): Promise<ManagedWorkspace>;
  acquireWorkspaceLease(path: string): (() => void) & { setProcess?: (pid?: number) => void };
  acquireRestoreLock(path: string, chatId: string): () => void;
  cleanupExpiredWorkspaces(): Promise<void>;
  startWorkspaceCleanup(): void;
  retentionDays(): number;
};
