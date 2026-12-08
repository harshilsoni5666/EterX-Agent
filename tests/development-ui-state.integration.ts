import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DevelopmentLink } from '../src/lib/development/links';
import {
  advanceDevelopmentLink,
  clearDevelopmentLinkIfPresent,
  developmentScopeResetKey,
  developmentWorkspaceKey,
  shouldClearDevelopmentLinkOnNavigate,
} from '../src/lib/development/state';
import type { DevelopmentScope, DevelopmentTarget } from '../src/lib/development/types';

const rootDir = process.cwd();

function makeSampleLink(root = 'C:\\repos\\app', id = '42'): DevelopmentLink {
  const scope: DevelopmentScope = { root, remote: 'origin', tracker: 'repository' };
  const target: DevelopmentTarget = {
    key: 'github:owner/app',
    provider: 'github',
    project: 'owner/app',
    host: 'github.com',
    connected: true,
    connectionVersion: 1,
  };
  return {
    scope,
    target,
    item: {
      kind: 'pull-request',
      id,
      label: `#${id}`,
      title: 'Polish workspace dropdowns',
      state: 'open',
      status: 'Open',
      url: `https://github.com/owner/app/pull/${id}`,
      author: 'harshil',
      updatedAt: '2026-12-06T12:00:00Z',
    },
  };
}

// 1. advanceDevelopmentLink / clearDevelopmentLinkIfPresent semantics
{
  const initial = advanceDevelopmentLink(undefined, makeSampleLink());
  assert.equal(initial.request, 1);
  assert.equal(initial.item?.item.id, '42');

  const clearedByNav = advanceDevelopmentLink(initial);
  assert.equal(clearedByNav.request, 2);
  assert.equal(clearedByNav.item, undefined);

  // Navigating again with no active item must not spuriously increment request
  const stable = advanceDevelopmentLink(clearedByNav);
  assert.strictEqual(stable, clearedByNav);

  // clearDevelopmentLinkIfPresent increments only when a linked item was active
  const nextItem = advanceDevelopmentLink(stable, makeSampleLink('C:\\repos\\app', '99'));
  assert.equal(nextItem.request, 3);
  const clearedByChat = clearDevelopmentLinkIfPresent(nextItem);
  assert.equal(clearedByChat.request, 4);
  assert.equal(clearedByChat.item, undefined);
  assert.strictEqual(clearDevelopmentLinkIfPresent(clearedByChat), clearedByChat);
}

// 2. Scope & worktree isolation keys
{
  const k1 = developmentScopeResetKey('chat-a', 'C:\\Harshil projects\\EterX-Agent');
  const k2 = developmentScopeResetKey('chat-b', 'C:\\Harshil projects\\EterX-Agent');
  const k3 = developmentScopeResetKey('chat-a', 'D:\\other\\repo');
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);

  const target: Pick<DevelopmentTarget, 'key' | 'connectionVersion'> = {
    key: 'github:owner/app',
    connectionVersion: 2,
  };
  const worktreeA = developmentWorkspaceKey(
    { root: 'C:\\repo', remote: 'origin', tracker: 'repository' },
    target,
    'chat-a',
    'scope-1',
  );
  const worktreeB = developmentWorkspaceKey(
    { root: 'C:\\repo\\.workspaces\\feat-ui', remote: 'origin', tracker: 'repository' },
    target,
    'chat-a',
    'scope-1',
  );
  const otherConnection = developmentWorkspaceKey(
    { root: 'C:\\repo', remote: 'origin', tracker: 'repository' },
    { ...target, connectionVersion: 3 },
    'chat-a',
    'scope-1',
  );
  assert.notEqual(worktreeA, worktreeB, 'Distinct worktree paths must isolate workspace state');
  assert.notEqual(worktreeA, otherConnection, 'Connection updates must refresh workspace key');
}

// 3. shouldClearDevelopmentLinkOnNavigate
{
  const link = makeSampleLink();
  assert.equal(shouldClearDevelopmentLinkOnNavigate('chat', 'pull-requests', link), true);
  assert.equal(shouldClearDevelopmentLinkOnNavigate('issues', 'pull-requests', link), true);
  assert.equal(shouldClearDevelopmentLinkOnNavigate('pull-requests', 'pull-requests', link), false);
  assert.equal(shouldClearDevelopmentLinkOnNavigate('chat', 'pull-requests', undefined), false);
}

// 4. Static UI verification: no raw <select>/<datalist>/<Pending>, shimmers & popover CSS present
{
  const devDir = path.join(rootDir, 'src/components/chat/workspace-development');
  const files = fs.readdirSync(devDir).filter(file => file.endsWith('.tsx'));
  assert.ok(files.includes('dev-controls.tsx'));
  assert.ok(files.includes('skeletons.tsx'));

  for (const file of files) {
    const content = fs.readFileSync(path.join(devDir, file), 'utf8');
    assert.equal(/<select[\s>]/i.test(content), false, `${file} should not contain native <select>`);
    assert.equal(/<datalist[\s>]/i.test(content), false, `${file} should not contain native <datalist>`);
    assert.equal(/<Pending[\s>]/i.test(content), false, `${file} should use skeleton loaders instead of <Pending>`);
  }

  const gitContent = fs.readFileSync(path.join(rootDir, 'src/components/chat/workspace-git.tsx'), 'utf8');
  assert.equal(/<select[\s>]/i.test(gitContent), false, 'workspace-git.tsx should not contain native <select>');
  assert.ok(gitContent.includes('eterx-dev-tab-panel'), 'workspace-git.tsx should retain visited dev tab panels');
  assert.ok(gitContent.includes('ProjectFolderPicker'), 'workspace-git.tsx should use shared ProjectFolderPicker popover');
  assert.equal(/\bappearance\b/.test(gitContent), false, 'workspace-git.tsx should use floating ProjectFolderPicker popover');

  const devPageContent = fs.readFileSync(path.join(devDir, 'development-page.tsx'), 'utf8');
  assert.ok(devPageContent.includes('portalAnchorRef'), 'development-page.tsx should anchor ProjectFolderPicker via portal');
  assert.equal(/<ProjectFolderPicker[^>]*\bappearance\b/.test(devPageContent), false, 'development-page.tsx must not use legacy inline folder picker mode');

  const controlsContent = fs.readFileSync(path.join(devDir, 'dev-controls.tsx'), 'utf8');
  assert.ok(controlsContent.includes('EMPTY_VALUE_SENTINEL'), 'DevSelect must safely encode empty option values for Radix Select');

  const sharedContent = fs.readFileSync(path.join(devDir, 'shared.tsx'), 'utf8');
  assert.ok(sharedContent.includes('lastAction'), 'useConfirmedAction should preserve lastAction so inline form errors render properly');

  const issuesContent = fs.readFileSync(path.join(devDir, 'issues.tsx'), 'utf8');
  assert.ok(issuesContent.includes('TrackerChoicesSkeleton'), 'issues.tsx should show shimmer while Jira/Linear choices load');
  assert.ok(issuesContent.includes('kind="issue"'), 'issues.tsx should use issue-shaped split skeletons');

  const checksContent = fs.readFileSync(path.join(devDir, 'pull-checks.tsx'), 'utf8');
  assert.ok(checksContent.includes('eterx-dev-check-jobs-btn'), 'pull-checks.tsx button should not collide with .eterx-dev-check-jobs panel class');

  const pullsContent = fs.readFileSync(path.join(devDir, 'pull-requests.tsx'), 'utf8');
  assert.ok(pullsContent.includes('visitedTabs'), 'SelectedPull must retain visited tabs');
  assert.equal(/setMode\(['"](review|merge|manage)['"]\);?\s*setTab\(['"]overview['"]\)/.test(pullsContent), false);

  const cssContent = fs.readFileSync(path.join(rootDir, 'src/app/development-workspace.css'), 'utf8');
  assert.ok(cssContent.includes('[data-dev-popover="true"]'), 'CSS must define portal popover theme tokens');
  assert.ok(cssContent.includes('@keyframes devSkeletonSweep'), 'CSS must define shimmer animation');
  assert.ok(cssContent.includes('prefers-reduced-motion: reduce'), 'CSS must respect reduced motion');
  assert.ok(cssContent.includes('.eterx-dev-project-quick'), 'CSS must style quick project/team chips for Issues');
  assert.equal(/outline:\s*1px solid currentColor/.test(cssContent), false, 'Development CSS should avoid harsh solid currentColor focus boxes');

  const pageModuleCss = fs.readFileSync(path.join(devDir, 'development-page.module.css'), 'utf8');
  assert.ok(pageModuleCss.includes('small.eterx-dev-state'), 'Badge pill styling must target small.eterx-dev-state without squishing SVG ItemIcons');
  assert.equal(/\.refresh\s*\{[^}]*margin-left:\s*auto/.test(pageModuleCss), false, 'Top refresh button must stay grouped on the right instead of floating in the middle');
}

console.log('development-ui-state integration checks passed.');
