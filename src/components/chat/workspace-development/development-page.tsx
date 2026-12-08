'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, CircleAlert, FolderClosed, FolderGit2, GitBranch, GitFork, GitPullRequest, RefreshCw } from 'lucide-react';
import { GIT_CHANGED_EVENT, readGit, selectGitRemote } from '../../../lib/git/client';
import type { GitRepository } from '../../../lib/git/types';
import type { DevelopmentLink } from '../../../lib/development/links';
import { developmentViewNames, type DevelopmentView } from '../../../lib/development/types';
import type { DevelopmentWorkspaceActions } from '../../../lib/development/worktree-context';
import { isAbsolutePathLike, normalizePathForComparison } from '../../../lib/path-utils';
import { projectFolderName } from '../../../lib/project-folders';
import { developmentScopeResetKey } from '../../../lib/development/state';
import { ProjectFolderPicker, useProjectFolderBrowse } from '../../layout/project-folder-picker';
import { DevSelect } from './dev-controls';
import { WorkspaceIssues } from './issues';
import { WorkspacePullRequests } from './pull-requests';
import { ReadError } from './shared';
import { DevelopmentPageSkeleton } from './skeletons';
import styles from './development-page.module.css';

type RepositoryResult = { folder: string; revision: number; data?: GitRepository; error?: string };

export function DevelopmentPage({
  view, active, defaultFolder, chatFolder, chatId, gitReady, gitEnabled, initialItem,
  onNavigate, onOpenGitSettings, startIssueWork, draftReviewFix, reviewModel,
}: DevelopmentWorkspaceActions & {
  view: DevelopmentView;
  active: boolean;
  defaultFolder: string | null;
  chatFolder: string | null;
  chatId: string | null;
  gitReady: boolean;
  gitEnabled: boolean;
  initialItem?: DevelopmentLink;
  onNavigate: (view: DevelopmentView) => void;
  onOpenGitSettings: () => void;
}) {
  const [folderChoice, setFolderChoice] = useState(initialItem?.scope.root || undefined);
  const [remoteChoice, setRemoteChoice] = useState<{ folder: string; remote: string } | undefined>(() => initialItem?.scope.root
    ? { folder: initialItem.scope.root, remote: initialItem.scope.remote } : undefined);
  const [navigation, setNavigation] = useState<{ link: DevelopmentLink; request: number } | undefined>(() => initialItem
    ? { link: initialItem, request: 1 } : undefined);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerError, setPickerError] = useState('');
  const [revision, setRevision] = useState(0);
  const [repositoryResult, setRepositoryResult] = useState<RepositoryResult>();
  const [sessionNonce, setSessionNonce] = useState(0);
  const scopeIdentity = developmentScopeResetKey(chatId, defaultFolder);
  const previousScopeIdentity = useRef(scopeIdentity);
  const picker = useRef<HTMLDivElement>(null);
  const pickerMenu = useRef<HTMLDivElement>(null);
  const refreshRepository = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (previousScopeIdentity.current === scopeIdentity) return;
    previousScopeIdentity.current = scopeIdentity;
    setFolderChoice(initialItem?.scope.root || undefined);
    setRemoteChoice(initialItem?.scope.root
      ? { folder: initialItem.scope.root, remote: initialItem.scope.remote } : undefined);
    setNavigation(initialItem ? { link: initialItem, request: 1 } : undefined);
    setPickerOpen(false);
    setPickerError('');
    setRepositoryResult(undefined);
    setSessionNonce(value => value + 1);
  }, [initialItem, scopeIdentity]);

  const folder = folderChoice ?? defaultFolder ?? '';
  const current = repositoryResult?.folder === folder && gitEnabled ? repositoryResult : undefined;
  const repository = current?.data?.available ? current.data : undefined;
  const repositoryLoading = Boolean(folder && gitEnabled && (!gitReady || current?.revision !== revision));
  const remote = selectGitRemote(repository, remoteChoice?.folder === folder ? remoteChoice.remote : '');
  const root = repository?.root ?? '';
  const scope = useMemo(() => ({ root, remote }), [root, remote]);
  const scopeKey = `${scopeIdentity}:${sessionNonce}`;
  const browsingPulls = view === 'pull-requests';

  useEffect(() => {
    if (!active || !gitReady || !gitEnabled || !folder) return;
    const controller = new AbortController();
    void readGit<GitRepository>(folder, 'repository', {}, controller.signal).then(data => {
      if (!controller.signal.aborted) setRepositoryResult({ folder, revision, data });
    }).catch(error => {
      if (!controller.signal.aborted) setRepositoryResult({
        folder, revision, error: error instanceof Error ? error.message : 'Could not read this repository.',
      });
    });
    return () => controller.abort();
  }, [active, folder, gitEnabled, gitReady, revision]);

  useEffect(() => {
    if (!active || !gitEnabled) return;
    window.addEventListener(GIT_CHANGED_EVENT, refreshRepository);
    return () => window.removeEventListener(GIT_CHANGED_EVENT, refreshRepository);
  }, [active, gitEnabled, refreshRepository]);

  useEffect(() => {
    if (!pickerOpen) return;
    if (!active) {
      setPickerOpen(false);
      return;
    }
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!picker.current?.contains(event.target) && !pickerMenu.current?.contains(event.target)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [active, pickerOpen]);

  const selectFolder = (path: string | null) => {
    if (!path) return;
    setFolderChoice(path);
    setRemoteChoice(undefined);
    setNavigation(undefined);
    setPickerError('');
  };
  const browse = useProjectFolderBrowse('development', folder || null, !active || !gitEnabled,
    selectFolder, () => setPickerError('Could not open that folder. Choose or paste an absolute path.'), isAbsolutePathLike);

  const openItem = (link: DevelopmentLink) => {
    if (link.scope.root) {
      setFolderChoice(link.scope.root);
      setRemoteChoice({ folder: link.scope.root, remote: link.scope.remote });
    }
    setNavigation(previous => ({ link, request: (previous?.request ?? 0) + 1 }));
    onNavigate(link.item.kind === 'issue' ? 'issues' : 'pull-requests');
  };
  const issueEntry = navigation?.link.item.kind === 'issue' ? navigation : undefined;
  const pullEntry = navigation?.link.item.kind === 'pull-request' ? navigation : undefined;
  const sameChatFolder = Boolean(chatFolder && root && [root, folder].some(path =>
    normalizePathForComparison(path) === normalizePathForComparison(chatFolder),
  ));

  return (
    <section className={`eterx-git ${styles.page}`} aria-label={developmentViewNames[view]}>
      <div className={styles.toolbar}>
        <div ref={picker} className={styles.project}>
          <button className={styles.scopeButton} type="button" aria-haspopup="dialog" aria-expanded={pickerOpen}
            aria-label={folder ? `Repository folder · ${projectFolderName(folder)}` : 'Choose repository folder'}
            title={folder || undefined} disabled={!gitEnabled} onClick={() => setPickerOpen(open => !open)}>
            <FolderClosed size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>{folder ? projectFolderName(folder) : 'Choose repository'}</span>
            <ChevronDown size={13} className={styles.chevron} aria-hidden="true" />
          </button>
          {pickerOpen && active && (
            <ProjectFolderPicker
              workspacePath={folder || null}
              workspaceName={projectFolderName(folder)}
              locked={!gitEnabled}
              allowClear={false}
              absoluteOnly
              browseLabel="Browse folders…"
              portalAnchorRef={picker}
              menuRef={pickerMenu}
              portalAlign="start"
              onSelect={selectFolder}
              onBrowse={browse}
              onClose={() => {
                setPickerOpen(false);
                picker.current?.querySelector('button')?.focus({ preventScroll: true });
              }}
            />
          )}
        </div>
        {repository && repository.remotes.length > 0 && (
          <DevSelect
            ariaLabel="Git remote"
            value={remote}
            active={active}
            icon={<GitFork size={14} />}
            options={repository.remotes.map(name => ({ value: name, label: name }))}
            onValueChange={nextRemote => {
              setRemoteChoice({ folder, remote: nextRemote });
              setNavigation(undefined);
            }}
          />
        )}
        {repository?.branch && <span className={styles.branch} title={repository.branch}>
          <GitBranch size={14} aria-hidden="true" /><span>{repository.branch}</span>
        </span>}
        <div className={styles.toolbarEnd}>
          <div className="eterx-dev-segmented" role="group" aria-label="Development views">
            <button type="button" className={`eterx-dev-segmented-btn${view === 'pull-requests' ? ' is-active' : ''}`}
              aria-pressed={view === 'pull-requests'} onClick={() => onNavigate('pull-requests')}>
              <GitPullRequest size={14} aria-hidden="true" />Pull requests
            </button>
            <button type="button" className={`eterx-dev-segmented-btn${view === 'issues' ? ' is-active' : ''}`}
              aria-pressed={view === 'issues'} onClick={() => onNavigate('issues')}>
              <CircleAlert size={14} aria-hidden="true" />Issues
            </button>
          </div>
          {folder && gitEnabled && (
            <button type="button" className={`eterx-git-icon-button ${styles.refresh}${repositoryLoading ? ' is-spinning' : ''}`} title="Refresh repository"
              aria-label="Refresh repository" disabled={repositoryLoading} onClick={refreshRepository}>
              <RefreshCw size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {pickerError && <ReadError>{pickerError}</ReadError>}
      {current?.error && <ReadError retry={refreshRepository}>{current.error}</ReadError>}
      {current?.data?.available === false && (
        <ReadError retry={refreshRepository}>
          {current.data.reason === 'not-installed' ? 'Git is unavailable. Install Git and restart EterX.' : 'This folder is outside a Git repository.'}
        </ReadError>
      )}
      <div className={styles.surface} hidden={browsingPulls}>
        <WorkspaceIssues key={`${sessionNonce}:${issueEntry?.request ?? 0}`} source={scope} scopeKey={scopeKey}
          repositoryLoading={Boolean(gitEnabled && (!gitReady || (folder && repositoryLoading && !repository)))}
          active={active && !browsingPulls}
          chatId={chatId} initial={issueEntry?.link} onStart={startIssueWork} onOpenItem={openItem} />
      </div>
      <div className={styles.surface} hidden={!browsingPulls}>
        {!gitReady || (repositoryLoading && !repository) ? <DevelopmentPageSkeleton label="Reading repository…" />
          : gitEnabled && repository && remote ? (
            <WorkspacePullRequests key={`${sessionNonce}:${pullEntry?.request ?? 0}`} scope={scope} scopeKey={scopeKey}
              active={active && browsingPulls}
              chatId={chatId} initial={pullEntry?.link} branch={repository.detached ? '' : repository.branch}
              localHead={sameChatFolder ? repository.head : ''} reviewModel={reviewModel}
              onDraftFix={draftReviewFix} onOpenItem={openItem} />
          ) : <div className={`eterx-dev-empty ${styles.empty}`}>
            <FolderGit2 size={27} aria-hidden="true" />
            <strong>{!gitEnabled ? 'Git integration is off' : repository ? 'Add a Git remote' : 'Choose a Git repository'}</strong>
            {!gitEnabled
              ? <button type="button" className="eterx-git-button" onClick={onOpenGitSettings}>Open Git settings</button>
              : repository
                ? <span>Connect this repository to a GitHub or GitLab remote to open its requests.</span>
                : <span>Pick a local project folder to view its pull requests.</span>}
          </div>}
      </div>
    </section>
  );
}
