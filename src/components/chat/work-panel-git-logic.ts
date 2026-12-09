import type { GitBranch, GitSnapshot, GitStackedActionKind } from '../../lib/git/types';
import { workspacePathKey } from '../../lib/workspace-paths';

export type WorkPanelQuickAction =
  | { kind: 'stacked'; stackedAction: GitStackedActionKind; label: string; icon: 'commit' | 'push' | 'pr'; disabled: false }
  | { kind: 'pull'; label: string; icon: 'pull'; disabled: false }
  | { kind: 'open_git'; label: string; icon: 'push'; disabled: false; hint: string }
  | { kind: 'hint'; label: string; icon: 'commit' | 'push' | 'pr' | 'info'; disabled: true; hint: string };

export type WorkPanelGitMenuItem = {
  id: 'commit' | 'push' | 'pr';
  label: string;
  icon: 'commit' | 'push' | 'pr';
  disabled: boolean;
  disabledReason: string | null;
};

export type DefaultConfirmableAction = Exclude<GitStackedActionKind, 'commit'>;

export function sanitizeNewRefName(input: string): string {
  return input
    .trim()
    .replace(/[\s]+/g, '-')
    .replace(/[~^:?*[\]\\@{}\x00-\x20\x7f]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[/.]+|[/.]+$/g, '')
    .slice(0, 200);
}

export function formatBranchBadge(
  branch: Pick<GitBranch, 'current' | 'remote' | 'worktree' | 'isDefault'>,
  currentRoot: string,
): 'current' | 'worktree' | 'remote' | 'default' | null {
  if (branch.current) return 'current';
  if (branch.worktree && (!currentRoot || workspacePathKey(branch.worktree) !== workspacePathKey(currentRoot))) {
    return 'worktree';
  }
  if (branch.remote) return 'remote';
  if (branch.isDefault) return 'default';
  return null;
}

export function filterBranchRefs(branches: GitBranch[], query: string): GitBranch[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return branches;
  const sanitized = sanitizeNewRefName(trimmed).toLowerCase();
  return branches.filter(branch => {
    const target = branch.name.toLowerCase();
    return target.includes(trimmed) || (sanitized.length > 0 && target.includes(sanitized));
  });
}

export function splitForMiddleTruncate(value: string, tail?: number): { head: string; tail: string } | null {
  const chars = Array.from(value);
  let keep = tail ?? 10;
  if (tail === undefined) {
    const slash = chars.lastIndexOf('/');
    if (slash > 0 && slash < chars.length - 1) {
      const segment = chars.length - slash - 1;
      keep = segment <= 16 ? segment : 10;
    }
  }
  if (keep <= 0 || chars.length <= keep + 4) return null;
  let cut = chars.length - keep;
  const wordBreak = /[-_./]/;
  if (tail === undefined && !wordBreak.test(chars[cut - 1] ?? '')) {
    const startsWord = (index: number) => wordBreak.test(chars[index - 1] ?? '');
    let snapped = -1;
    for (let index = cut + 1; index <= chars.length - 4; index++) {
      if (startsWord(index)) {
        snapped = index;
        break;
      }
    }
    for (let index = cut - 1; snapped < 0 && index >= chars.length - 16 && index > 4; index--) {
      if (startsWord(index)) snapped = index;
    }
    if (snapped > 0) cut = snapped;
  }
  const boundary = chars.slice(0, cut).join('').length;
  return { head: value.slice(0, boundary), tail: value.slice(boundary) };
}

export function resolveWorkPanelQuickAction(
  status: GitSnapshot | null,
  { busy, hasOpenPr }: { busy: boolean; hasOpenPr: boolean },
): WorkPanelQuickAction {
  if (busy) {
    return { kind: 'hint', label: 'Commit', icon: 'commit', disabled: true, hint: 'Git action in progress.' };
  }
  if (!status) {
    return { kind: 'hint', label: 'Commit', icon: 'commit', disabled: true, hint: 'Git status is unavailable.' };
  }
  const hasBranch = !status.detached;
  const hasChanges = status.files.length > 0;
  const hasRemote = status.remotes.length > 0;
  const hasUpstream = Boolean(status.upstream);
  const isDefaultRef = Boolean(status.isDefaultRef);
  const isAhead = status.ahead > 0;
  const isBehind = status.behind > 0;
  const isDiverged = isAhead && isBehind;
  const aheadOfDefault = status.aheadOfDefault ?? status.ahead;
  const prTerm = status.provider === 'gitlab' ? 'MR' : 'PR';
  const prNoun = status.provider === 'gitlab' ? 'merge request' : 'pull request';

  if (!hasBranch) {
    return {
      kind: 'hint',
      label: 'Commit',
      icon: 'commit',
      disabled: true,
      hint: `Create and checkout a branch before pushing or opening a ${prNoun}.`,
    };
  }
  if (hasChanges) {
    if (isBehind || (!hasUpstream && !hasRemote)) {
      return { kind: 'stacked', stackedAction: 'commit', label: 'Commit', icon: 'commit', disabled: false };
    }
    if (hasOpenPr || isDefaultRef) {
      return { kind: 'stacked', stackedAction: 'commit_push', label: 'Commit & push', icon: 'push', disabled: false };
    }
    return {
      kind: 'stacked',
      stackedAction: 'commit_push_pr',
      label: `Commit, push & ${prTerm}`,
      icon: 'pr',
      disabled: false,
    };
  }
  if (!hasUpstream) {
    if (!hasRemote) {
      return {
        kind: 'open_git',
        label: 'Add remote',
        icon: 'push',
        disabled: false,
        hint: 'Add a Git remote in the Git workspace before pushing.',
      };
    }
    if (!isAhead) {
      return {
        kind: 'hint',
        label: hasOpenPr ? 'Commit' : 'Push',
        icon: hasOpenPr ? 'commit' : 'push',
        disabled: true,
        hint: hasOpenPr ? 'Branch is up to date. No action needed.' : 'No local commits to push.',
      };
    }
    if (hasOpenPr || isDefaultRef) {
      return { kind: 'stacked', stackedAction: 'push', label: 'Push', icon: 'push', disabled: false };
    }
    return { kind: 'stacked', stackedAction: 'create_pr', label: `Push & create ${prTerm}`, icon: 'pr', disabled: false };
  }
  if (isDiverged) {
    return {
      kind: 'hint',
      label: 'Sync ref',
      icon: 'info',
      disabled: true,
      hint: 'Branch has diverged from upstream. Rebase or merge first.',
    };
  }
  if (isBehind) {
    return { kind: 'pull', label: 'Pull', icon: 'pull', disabled: false };
  }
  if (isAhead) {
    if (hasOpenPr || isDefaultRef) {
      return { kind: 'stacked', stackedAction: 'push', label: 'Push', icon: 'push', disabled: false };
    }
    return { kind: 'stacked', stackedAction: 'create_pr', label: `Push & create ${prTerm}`, icon: 'pr', disabled: false };
  }
  if (hasOpenPr && hasUpstream) {
    return { kind: 'hint', label: 'Commit', icon: 'commit', disabled: true, hint: 'Branch is up to date. No action needed.' };
  }
  if (aheadOfDefault > 0 && !isDefaultRef) {
    return { kind: 'stacked', stackedAction: 'create_pr', label: `Create ${prTerm}`, icon: 'pr', disabled: false };
  }
  return { kind: 'hint', label: 'Commit', icon: 'commit', disabled: true, hint: 'Branch is up to date. No action needed.' };
}

export function buildWorkPanelGitMenuItems(
  status: GitSnapshot | null,
  { busy, hasOpenPr }: { busy: boolean; hasOpenPr: boolean },
): WorkPanelGitMenuItem[] {
  if (!status) return [];
  const hasBranch = !status.detached;
  const hasChanges = status.files.length > 0;
  const hasRemote = status.remotes.length > 0;
  const isDefaultRef = Boolean(status.isDefaultRef);
  const isAhead = status.ahead > 0;
  const isBehind = status.behind > 0;
  const aheadOfDefault = status.aheadOfDefault ?? status.ahead;
  const prTerm = status.provider === 'gitlab' ? 'MR' : 'PR';
  const prNoun = status.provider === 'gitlab' ? 'merge request' : 'pull request';

  const commitDisabledReason = busy
    ? 'Git action in progress.'
    : !hasChanges
      ? 'Worktree is clean. Make changes before committing.'
      : null;

  const commitItem: WorkPanelGitMenuItem = {
    id: 'commit',
    label: 'Commit',
    icon: 'commit',
    disabled: Boolean(commitDisabledReason),
    disabledReason: commitDisabledReason,
  };

  if (!hasRemote) {
    return [
      commitItem,
      {
        id: 'push',
        label: 'Push',
        icon: 'push',
        disabled: true,
        disabledReason: 'Add an "origin" remote before pushing.',
      },
      {
        id: 'pr',
        label: `Create ${prTerm}`,
        icon: 'pr',
        disabled: true,
        disabledReason: `Add an "origin" remote before creating a ${prNoun}.`,
      },
    ];
  }

  const pushDisabledReason = busy
    ? 'Git action in progress.'
    : !hasBranch
      ? 'Detached HEAD: check out a branch before pushing.'
      : isBehind
        ? 'Branch is behind upstream. Pull/rebase before pushing.'
        : !isAhead
          ? 'No local commits to push.'
          : null;

  const pushItem: WorkPanelGitMenuItem = {
    id: 'push',
    label: 'Push',
    icon: 'push',
    disabled: Boolean(pushDisabledReason),
    disabledReason: pushDisabledReason,
  };

  if (hasOpenPr) {
    return [commitItem, pushItem];
  }

  const hasPrDelta = !isDefaultRef && (aheadOfDefault > 0 || isAhead);
  const prDisabledReason = busy
    ? 'Git action in progress.'
    : !hasBranch
      ? `Detached HEAD: check out a branch before creating a ${prNoun}.`
      : isDefaultRef
        ? `Check out a feature branch before creating a ${prNoun} from ${status.branch}.`
        : isBehind
          ? `Branch is behind upstream. Pull/rebase before creating a ${prNoun}.`
          : !hasPrDelta
            ? `No local commits to include in a ${prNoun}.`
            : null;

  return [
    commitItem,
    pushItem,
    {
      id: 'pr',
      label: `Create ${prTerm}`,
      icon: 'pr',
      disabled: Boolean(prDisabledReason),
      disabledReason: prDisabledReason,
    },
  ];
}

export function requiresDefaultBranchConfirmation(
  action: GitStackedActionKind,
  isDefaultRef: boolean,
): action is DefaultConfirmableAction {
  return isDefaultRef && action !== 'commit';
}

export function resolveDefaultBranchDialogCopy({
  action,
  branchName,
  hasChanges,
  provider,
}: {
  action: DefaultConfirmableAction;
  branchName: string;
  hasChanges: boolean;
  provider?: 'github' | 'gitlab' | null;
}): {
  title: string;
  description: string;
  continueLabel: string;
  featureUnavailableReason: string | null;
} {
  const prTerm = provider === 'gitlab' ? 'MR' : 'PR';
  const prNoun = provider === 'gitlab' ? 'merge request' : 'pull request';
  const includesCommit = action === 'commit_push' || action === 'commit_push_pr';

  let featureUnavailableReason: string | null = null;
  if (!hasChanges) {
    featureUnavailableReason = `There are no changes to commit, so a feature branch can't be named. Create a branch yourself or continue on ${branchName}.`;
  } else if (action === 'push' || action === 'create_pr') {
    featureUnavailableReason = `This action doesn't commit your changes, so a feature branch can't be named. Create a branch yourself or continue on ${branchName}.`;
  }

  if (action === 'push' || action === 'commit_push') {
    if (includesCommit) {
      return {
        title: 'Commit & push to default ref?',
        description: `This action will commit and push changes on "${branchName}". You can continue on this ref or create a feature ref and run the same action there.`,
        continueLabel: `Commit & push to ${branchName}`,
        featureUnavailableReason,
      };
    }
    return {
      title: 'Push to default ref?',
      description: `This action will push local commits on "${branchName}". You can continue on this ref or create a feature ref and run the same action there.`,
      continueLabel: `Push to ${branchName}`,
      featureUnavailableReason,
    };
  }

  if (includesCommit) {
    return {
      title: `Commit, push & create ${prTerm} from default ref?`,
      description: `This action will commit, push, and create a ${prNoun} on "${branchName}". You can continue on this ref or create a feature ref and run the same action there.`,
      continueLabel: `Commit, push & create ${prTerm}`,
      featureUnavailableReason,
    };
  }
  return {
    title: `Push & create ${prTerm} from default ref?`,
    description: `This action will push local commits and create a ${prNoun} on "${branchName}". You can continue on this ref or create a feature ref and run the same action there.`,
    continueLabel: `Push & create ${prTerm}`,
    featureUnavailableReason,
  };
}

export function formatGitActionElapsed(startedAtMs: number | null, nowMs: number): string {
  if (startedAtMs === null) return '';
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000));
  if (elapsedSeconds < 60) return `${elapsedSeconds}s`;
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
