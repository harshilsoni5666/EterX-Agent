import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildWorkPanelGitMenuItems,
  filterBranchRefs,
  formatBranchBadge,
  formatGitActionElapsed,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchDialogCopy,
  resolveWorkPanelQuickAction,
  sanitizeNewRefName,
  splitForMiddleTruncate,
} from '../src/components/chat/work-panel-git-logic';
import { mutateRepository, readGitView } from '../src/lib/git/server';
import type { GitBranch, GitFile, GitSnapshot } from '../src/lib/git/types';

const execFile = promisify(execFileCallback);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

function makeFile(filePath: string): GitFile {
  return {
    path: filePath,
    index: ' ',
    working: 'M',
    untracked: false,
    conflicted: false,
  };
}

function makeSnapshot(overrides: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    available: true,
    root: 'C:/repo',
    branch: 'feat/demo',
    head: 'abc1234',
    detached: false,
    upstream: 'origin/feat/demo',
    remotes: ['origin'],
    defaultBranch: 'main',
    isDefaultRef: false,
    aheadOfDefault: 0,
    provider: 'github',
    gitDirectory: 'C:/repo/.git',
    ahead: 0,
    behind: 0,
    files: [],
    operation: '',
    revision: 'rev-1',
    ...overrides,
  };
}

function testPureWorkPanelGitLogic() {
  assert.equal(sanitizeNewRefName('  feat/add login~^ flow  '), 'feat/add-login--flow');
  assert.equal(sanitizeNewRefName('/..weird@{ref}../'), 'weird-ref-');

  const worktreeBranch: GitBranch = {
    name: 'feat/other',
    current: false,
    remote: false,
    upstream: '',
    subject: 'Other worktree',
    worktree: 'C:/repo-wt',
    isDefault: false,
  };
  assert.equal(formatBranchBadge({ ...worktreeBranch, current: true }, 'C:/repo'), 'current');
  assert.equal(formatBranchBadge(worktreeBranch, 'C:/repo'), 'worktree');
  assert.equal(formatBranchBadge(worktreeBranch, 'C:/repo-wt'), null);
  assert.equal(formatBranchBadge({ current: false, remote: true, worktree: '', isDefault: false }, 'C:/repo'), 'remote');
  assert.equal(formatBranchBadge({ current: false, remote: false, worktree: '', isDefault: true }, 'C:/repo'), 'default');

  const refs: GitBranch[] = [
    { name: 'main', current: true, remote: false, upstream: 'origin/main', subject: 'init', worktree: 'C:/repo', isDefault: true },
    { name: 'feat/work-panel', current: false, remote: false, upstream: '', subject: 'ui', worktree: '', isDefault: false },
    { name: 'origin/release-v2', current: false, remote: true, upstream: '', subject: 'rel', worktree: '', isDefault: false },
  ];
  assert.deepEqual(filterBranchRefs(refs, 'work panel').map(item => item.name), ['feat/work-panel']);
  assert.deepEqual(filterBranchRefs(refs, 'RELEASE').map(item => item.name), ['origin/release-v2']);

  assert.equal(splitForMiddleTruncate('main'), null);
  const split = splitForMiddleTruncate('refactor/very-long-work-panel-branch-name-example');
  assert.ok(split);
  assert.equal(split.head + split.tail, 'refactor/very-long-work-panel-branch-name-example');
  assert.ok(split.tail.length >= 4);

  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [makeFile('a.ts')], remotes: [], upstream: '' }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Commit',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ branch: 'main', upstream: 'origin/main', isDefaultRef: true, files: [makeFile('a.ts')] }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Commit & push',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [makeFile('a.ts')], provider: 'github' }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Commit, push & PR',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [makeFile('a.ts')], provider: 'gitlab' }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Commit, push & MR',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [], remotes: [], upstream: '' }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Add remote',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [], behind: 2 }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Pull',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [], ahead: 2, isDefaultRef: false }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Push & create PR',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ files: [], ahead: 0, aheadOfDefault: 1, isDefaultRef: false }),
      { busy: false, hasOpenPr: false },
    ).label,
    'Create PR',
  );
  assert.equal(
    resolveWorkPanelQuickAction(
      makeSnapshot({ detached: true, branch: 'HEAD' }),
      { busy: false, hasOpenPr: false },
    ).disabled,
    true,
  );

  const itemsOnDefault = buildWorkPanelGitMenuItems(
    makeSnapshot({ branch: 'main', upstream: 'origin/main', isDefaultRef: true, ahead: 1, files: [makeFile('a.ts')] }),
    { busy: false, hasOpenPr: false },
  );
  assert.equal(itemsOnDefault.find(item => item.id === 'commit')?.disabled, false);
  assert.equal(itemsOnDefault.find(item => item.id === 'push')?.disabled, false);
  assert.equal(itemsOnDefault.find(item => item.id === 'pr')?.disabled, true);
  assert.ok(itemsOnDefault.find(item => item.id === 'pr')?.disabledReason?.includes('feature branch'));

  const itemsWithOpenPr = buildWorkPanelGitMenuItems(
    makeSnapshot({ ahead: 1, files: [] }),
    { busy: false, hasOpenPr: true },
  );
  assert.equal(itemsWithOpenPr.some(item => item.id === 'pr'), false);

  assert.equal(requiresDefaultBranchConfirmation('commit', true), false);
  assert.equal(requiresDefaultBranchConfirmation('commit_push', true), true);
  assert.equal(requiresDefaultBranchConfirmation('commit_push', false), false);

  const defaultDialog = resolveDefaultBranchDialogCopy({
    action: 'commit_push',
    branchName: 'main',
    hasChanges: true,
    provider: 'github',
  });
  assert.equal(defaultDialog.continueLabel, 'Commit & push to main');
  assert.equal(defaultDialog.featureUnavailableReason, null);

  const cleanPushDialog = resolveDefaultBranchDialogCopy({
    action: 'push',
    branchName: 'main',
    hasChanges: false,
    provider: 'github',
  });
  assert.ok(cleanPushDialog.featureUnavailableReason);

  assert.equal(formatGitActionElapsed(null, 5000), '');
  assert.equal(formatGitActionElapsed(1000, 15500), '14s');
  assert.equal(formatGitActionElapsed(0, 125_000), '2m 5s');
}

async function testStackedGitBackendFlow() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'eterx-work-panel-git-'));
  const bareDir = path.join(tempRoot, 'origin.git');
  const workDir = path.join(tempRoot, 'repo');

  try {
    await fs.mkdir(bareDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });
    await runGit(bareDir, ['init', '--bare', '--initial-branch=main']);

    await runGit(workDir, ['init', '--initial-branch=main']);
    await runGit(workDir, ['config', 'user.name', 'Test User']);
    await runGit(workDir, ['config', 'user.email', 'test@example.com']);
    await runGit(workDir, ['config', 'commit.gpgsign', 'false']);
    await runGit(workDir, ['config', 'tag.gpgsign', 'false']);

    await fs.writeFile(path.join(workDir, 'README.md'), '# Repo\n', 'utf8');
    await runGit(workDir, ['add', 'README.md']);
    await runGit(workDir, ['commit', '--no-gpg-sign', '-m', 'Initial commit']);
    await runGit(workDir, ['remote', 'add', 'origin', bareDir]);
    await runGit(workDir, ['push', '-u', 'origin', 'main']);
    await runGit(workDir, ['remote', 'set-head', 'origin', 'main']);

    const initialStatus = await readGitView(workDir, 'status', new URLSearchParams()) as GitSnapshot;
    assert.equal(initialStatus.available, true);
    assert.equal(initialStatus.branch, 'main');
    assert.equal(initialStatus.defaultBranch, 'main');
    assert.equal(initialStatus.isDefaultRef, true);
    assert.equal(initialStatus.aheadOfDefault, undefined);

    const branchView = await readGitView(workDir, 'branches', new URLSearchParams()) as { branches: GitBranch[] };
    const mainRef = branchView.branches.find(item => item.name === 'main' && !item.remote);
    assert.ok(mainRef);
    assert.equal(mainRef.current, true);
    assert.equal(mainRef.isDefault, true);

    await fs.writeFile(path.join(workDir, 'first.txt'), 'first file\n', 'utf8');
    await fs.writeFile(path.join(workDir, 'second.txt'), 'second file\n', 'utf8');

    const beforePartialStatus = await readGitView(workDir, 'status', new URLSearchParams()) as GitSnapshot;
    const partialCommit = await mutateRepository({
      action: 'stacked',
      root: workDir,
      revision: beforePartialStatus.revision,
      stackedAction: 'commit',
      message: 'Added first file only',
      paths: ['first.txt'],
      featureBranch: true,
      branchPrefix: 'feat/',
    });
    assert.ok(partialCommit.branch?.startsWith('feat/'));
    assert.ok(partialCommit.commit?.hash);

    const afterPartialStatus = await readGitView(workDir, 'status', new URLSearchParams()) as GitSnapshot;
    assert.equal(afterPartialStatus.available, true);
    assert.equal(afterPartialStatus.branch, partialCommit.branch);
    assert.equal(afterPartialStatus.isDefaultRef, false);
    assert.equal(afterPartialStatus.aheadOfDefault, 1);
    assert.deepEqual(afterPartialStatus.files.map(file => file.path), ['second.txt']);

    const pushResult = await mutateRepository({
      action: 'stacked',
      root: workDir,
      revision: afterPartialStatus.revision,
      stackedAction: 'commit_push',
      expectedBranch: afterPartialStatus.branch,
    });
    assert.equal(pushResult.pushed, true);
    assert.equal(await runGit(workDir, ['rev-parse', '--abbrev-ref', 'HEAD']), afterPartialStatus.branch);

    const remoteBranchHead = await runGit(bareDir, ['rev-parse', `refs/heads/${afterPartialStatus.branch}`]);
    const localHead = await runGit(workDir, ['rev-parse', 'HEAD']);
    assert.equal(remoteBranchHead, localHead);

    const beforeSwitchStatus = await readGitView(workDir, 'status', new URLSearchParams()) as GitSnapshot;
    await mutateRepository({
      action: 'switch-branch',
      root: workDir,
      revision: beforeSwitchStatus.revision,
      branch: 'main',
    });
    assert.equal(await runGit(workDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');

    const beforeCreateStatus = await readGitView(workDir, 'status', new URLSearchParams()) as GitSnapshot;
    await mutateRepository({
      action: 'create-branch',
      root: workDir,
      revision: beforeCreateStatus.revision,
      branch: 'topic/panel-check',
    });
    assert.equal(await runGit(workDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'topic/panel-check');
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

async function testSourceWiringRegression() {
  const repoRoot = path.resolve(__dirname, '..');
  const [pageSource, workPanelSource, gitControlSource] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'src/app/page.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'src/components/chat/work-panel.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'src/components/chat/work-panel-git.tsx'), 'utf8'),
  ]);

  assert.equal(pageSource.includes('Git Workspace'), false, 'header Git Workspace menu should stay removed');
  assert.equal(pageSource.includes('githubDropdownOpen'), false, 'header githubDropdownOpen state should stay removed');
  assert.equal(workPanelSource.includes('WorkPanelGitControls'), true);
  assert.equal(workPanelSource.includes('useWorkPanelGitStatus'), true);
  assert.equal(workPanelSource.includes('aria-label="Sources"'), true);
  assert.equal(workPanelSource.includes('aria-label="Task Plan"'), true);
  assert.equal(workPanelSource.includes('ScheduledWork'), true);
  assert.equal(workPanelSource.includes('Context'), true);

  assert.equal(gitControlSource.includes('Search refs...'), true);
  assert.equal(gitControlSource.includes('Create new ref'), true);
  assert.equal(gitControlSource.includes('Commit changes'), true);
  assert.equal(gitControlSource.includes('Check out feature branch &amp; continue') || gitControlSource.includes('Check out feature branch & continue'), true);
  assert.equal(gitControlSource.includes('Abort'), true);
}

async function main() {
  testPureWorkPanelGitLogic();
  await testStackedGitBackendFlow();
  await testSourceWiringRegression();
  console.log('Work Panel Git integration checks passed.');
}

void main();
