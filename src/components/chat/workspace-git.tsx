'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle, Archive, ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CircleDot, Copy,
  ExternalLink, FileDiff, FolderClosed, FolderOpen, GitBranch, GitCommitHorizontal, GitMerge,
  GitPullRequest, History, Loader2, Maximize2, Minus, MoreHorizontal, Plus, RefreshCw, Search,
  TerminalSquare, Trash2, UserRound, X,
} from 'lucide-react';
import { GitDetailHeader, GitDiffReader, type GitReviewProgress, type GitSelection } from './workspace-git-detail';
import { DevActionMenu, type DevActionMenuItem } from './workspace-development/dev-controls';
import type { DevelopmentLink } from '../../lib/development/links';
import type { DevelopmentWorkspaceActions } from '../../lib/development/worktree-context';
import { WorkspaceIssues } from './workspace-development/issues';
import { WorkspacePullRequests } from './workspace-development/pull-requests';
import { GitPaneSkeleton } from './workspace-development/skeletons';
import { ProjectFolderPicker, projectFolderName, useProjectFolderBrowse } from '../layout/project-folder-picker';
import { isAbsolutePathLike } from '../../lib/path-utils';
import { CHAT_GIT_COMMIT_EVENT, GIT_CHANGED_EVENT, mutateGit, readGit, selectGitRemote, useGitPreferences } from '../../lib/git/client';
import type { GitBranch as Branch, GitCommit, GitFile, GitMutation, GitStash, GitStatus, GitView } from '../../lib/git/types';
import { addWorkspaceTab, openWorkspaceReview, updateWorkspaceTab, type WorkspaceTab } from '../../lib/side-workspace-store';
import { createTerminal, showTerminal } from '../../lib/chat-terminal-store';
import { isAppVisible, useAppVisibility } from '../../lib/app-visibility';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import { watchWorkspaceFolder } from '../../lib/workspace-file-events';
import { appStorage } from '../../lib/client-storage';
import { safeCopyTextToClipboard } from '../ui/copy-button';
import { WorkspaceFileIcon } from './workspace-file-icon';
import { WorkspaceMenu } from './workspace-files';
import { Tooltip } from '../ui/tooltip';

type GitPage = GitSelection
  | { kind: 'branch'; name: string; remote: boolean }
  | { kind: 'compose' | 'create-branch' | 'save-stash' | 'remote' | 'identity' };
type ReturnPoint = { element: HTMLElement | null; scroll: number; root: string; view: GitView; composer: boolean };
type Confirmation = { title: string; detail: string; label: string; danger?: boolean; input: GitMutation };
type Lists = { key: string; branches?: Branch[]; commits?: GitCommit[]; stashes?: GitStash[]; hasMore?: boolean };
const views = [
  { id: 'changes', title: 'Changes', icon: FileDiff },
  { id: 'issues', title: 'Issues', icon: CircleDot },
  { id: 'pull-requests', title: 'Pull requests', icon: GitPullRequest },
  { id: 'branches', title: 'Branches', icon: GitBranch },
  { id: 'history', title: 'History', icon: History },
  { id: 'stashes', title: 'Stashes', icon: Archive },
] as const;
const basename = (value: string) => value.split(/[\\/]/).filter(Boolean).pop() || value;
const isStaged = (file: GitFile) => !file.untracked && !file.conflicted && file.index !== ' ';
const isUnstaged = (file: GitFile) => !file.conflicted && (file.untracked || file.working !== ' ');
const fullPath = (root: string, file: string) => root.replace(/[\\/]+$/, '') + '/' + file;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const dateLabel = (value: string) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); };
const statusLabels: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed' };
const statusLabel = (file: GitFile, staged: boolean) => file.conflicted ? 'Conflict' : file.untracked ? 'New file' : (statusLabels[staged ? file.index : file.working] || 'Modified');

function FileDiffStats({ file, staged }: { file: GitFile; staged: boolean }) {
  const stats = staged ? file.stagedStats : file.workingStats;
  const label = statusLabel(file, staged);
  if (file.conflicted) return <span className="eterx-git-file-state is-conflict" aria-description="Resolve conflicts to see line counts">Conflict</span>;
  if (stats?.binary) return <span className="eterx-git-file-state" aria-description={`${label} · Binary file`}>Binary</span>;
  if (!stats) return <span className="eterx-git-file-state" aria-description={`${label} · Line counts unavailable`}>{file.untracked ? 'New' : '—'}</span>;
  return <span className="eterx-git-file-stats" aria-description={`${label} · ${stats.added} lines added, ${stats.removed} lines removed`}>
    <span className="is-added">+{stats.added}</span><span className="is-removed">−{stats.removed}</span>
  </span>;
}

function GitFormPage({ backLabel, onBack, notices, title, children }: {
  backLabel: string; onBack: () => void; notices: ReactNode; title: string; children: ReactNode;
}) {
  return <section className="eterx-git-detail" aria-label={title}>
    <GitDetailHeader backLabel={backLabel} onBack={onBack}>
      <strong className="eterx-git-detail-scope">{title}</strong>
    </GitDetailHeader>
    {notices}
    <div className="eterx-git-editor eterx-scrollbar">{children}</div>
  </section>;
}

export function WorkspaceGit({ owner, chatId, tab, isActive, workspacePath, roots, rootsLoading, rootError, onAddFolder, onOpenFile, development }: {
  owner: string; chatId: string | null; tab: WorkspaceTab; isActive: boolean; workspacePath?: string | null; roots: string[]; rootsLoading: boolean; rootError: string;
  onAddFolder: (root: string) => void; onOpenFile: (path: string, root?: string) => void;
  development: DevelopmentWorkspaceActions;
}) {
  const preferences = useGitPreferences();
  const appVisible = useAppVisibility();
  const paneVisible = useWorkspacePaneVisible();
  const visible = appVisible && paneVisible;
  const enabled = preferences.ready && preferences.gitIntegration && preferences.gitWorkspaceEnabled;
  const [selectedRoot, setSelectedRoot] = useState(tab.root || tab.git?.root || '');
  const root = workspacePath || selectedRoot || roots[0] || '';
  const rootRef = useRef(root); rootRef.current = root;
  const [view, setView] = useState<GitView>(tab.gitNavigation?.view || tab.git?.view || 'changes');
  const [linkedItem, setLinkedItem] = useState<DevelopmentLink | undefined>(tab.gitNavigation?.item);
  const [linkNavigation, setLinkNavigation] = useState(0);
  const focusCommit = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, string>>(tab.git?.drafts || {});
  const [draftsLoaded, setDraftsLoaded] = useState('');
  const draftStorageKey = 'eterx_git_commit_drafts_' + owner;
  const [status, setStatus] = useState<{ key: string; data: GitStatus } | null>(null);
  const [statusError, setStatusError] = useState('');
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState('');
  const pending = useRef(false);
  const mounted = useRef(true);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string; transient?: boolean } | null>(null);
  const [lists, setLists] = useState<Lists | null>(null);
  const listRequest = useRef(0);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState<GitPage | null>(null);
  const [diffSettings, setDiffSettings] = useState({ wrap: true, wordDiffs: true });
  const [reviews, setReviews] = useState<Record<string, GitReviewProgress>>({});
  const selection = page?.kind === 'file' || page?.kind === 'commit' || page?.kind === 'stash' ? page : null;
  const overview = useRef<HTMLDivElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const listScroll = useRef<HTMLDivElement>(null);
  const returnPoint = useRef<ReturnPoint | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [branchDraft, setBranchDraft] = useState('');
  const [stashMessage, setStashMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [remoteChoice, setRemoteChoice] = useState('');
  const [remoteName, setRemoteName] = useState('origin');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [identity, setIdentity] = useState<{ root: string; name: string; email: string } | null>(null);
  const [identityAttempt, setIdentityAttempt] = useState(0);
  const [identityError, setIdentityError] = useState('');
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const folderAnchor = useRef<HTMLDivElement>(null);
  const folderMenu = useRef<HTMLDivElement>(null);
  const [fileLimit, setFileLimit] = useState(150);
  const currentStatus = status?.key === root ? status.data : null;
  const current = currentStatus?.available ? currentStatus : null;
  const repositoryRoot = current?.root || '';
  const repositoryRevision = current?.revision || '';
  const draftKey = current?.root || root;
  const commitMessage = drafts[draftKey] || '';
  const remote = selectGitRemote(current, remoteChoice);
  const remoteView = view === 'issues' || view === 'pull-requests';
  const developmentScope = useMemo(() => ({
    root: linkedItem?.scope.root || repositoryRoot || root, remote: linkedItem?.scope.remote ?? remote,
  }), [linkedItem?.scope.root, linkedItem?.scope.remote, repositoryRoot, root, remote]);
  const developmentViewKey = JSON.stringify([current?.root, remote, linkNavigation, linkedItem?.scope]);
  const [visitedDevState, setVisitedDevState] = useState<{
    scopeKey: string;
    views: Set<'issues' | 'pull-requests'>;
  }>(() => ({
    scopeKey: developmentViewKey,
    views: view === 'issues' || view === 'pull-requests' ? new Set([view]) : new Set(),
  }));
  const visitedDevViews = visitedDevState.scopeKey === developmentViewKey
    ? visitedDevState.views
    : view === 'issues' || view === 'pull-requests'
      ? new Set<'issues' | 'pull-requests'>([view])
      : new Set<'issues' | 'pull-requests'>();
  useEffect(() => {
    setVisitedDevState(current => {
      const base = current.scopeKey === developmentViewKey ? current.views : new Set<'issues' | 'pull-requests'>();
      if (view !== 'issues' && view !== 'pull-requests') {
        return current.scopeKey === developmentViewKey ? current : { scopeKey: developmentViewKey, views: base };
      }
      if (current.scopeKey === developmentViewKey && base.has(view)) return current;
      const next = new Set(base);
      next.add(view);
      return { scopeKey: developmentViewKey, views: next };
    });
  }, [developmentViewKey, view]);
  const listKey = JSON.stringify([current?.root, view]);
  const list = lists?.key === listKey ? lists : null;
  const selectedFile = selection?.kind === 'file' ? current?.files.find(file => file.path === selection.path) : undefined;
  const selectedBranch = page?.kind === 'branch' ? list?.branches?.find(item => item.name === page.name && item.remote === page.remote) : undefined;
  const selectedStash = selection?.kind === 'stash' ? list?.stashes?.find(item => item.hash === selection.hash && item.ref === selection.ref) : undefined;
  const viewTitle = views.find(item => item.id === view)?.title || 'Git';
  const query = filter.trim().toLowerCase();
  const branches = list?.branches?.filter(branch => branch.name.toLowerCase().includes(query));
  const commits = list?.commits?.filter(commit => [commit.subject, commit.author, commit.hash, commit.refs].join(' ').toLowerCase().includes(query));
  const stashes = list?.stashes?.filter(stash => [stash.subject, stash.ref, stash.hash].join(' ').toLowerCase().includes(query));
  const locked = !!busy || !!statusError || loading;
  const staged = useMemo(() => current?.files.filter(isStaged) || [], [current]);
  const unstaged = useMemo(() => current?.files.filter(isUnstaged) || [], [current]);
  const conflicts = useMemo(() => current?.files.filter(file => file.conflicted) || [], [current]);
  const canCommit = !!current && !locked && !!commitMessage.trim() && (staged.length > 0 || current.operation === 'MERGE_HEAD') && !conflicts.length && !current.detached && (!current.operation || current.operation === 'MERGE_HEAD');
  const refresh = useCallback(() => setNonce(value => value + 1), []);

  useEffect(() => {
    if (!feedback?.transient) return;
    const timer = setTimeout(() => setFeedback(null), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);

  const openPage = (next: GitPage) => {
    returnPoint.current = {
      element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scroll: listScroll.current?.scrollTop || 0, root, view, composer: next.kind === 'compose',
    };
    setFeedback(null);
    setConfirmation(null);
    if (next.kind === 'identity') { setIdentity(null); setIdentityError(''); }
    setPage(next);
  };
  const back = () => {
    setConfirmation(null);
    setPage(null);
  };
  // The list stays mounted, including its loaded history pages and commit
  // draft. Only restore focus if we're returning to that same repository.
  useLayoutEffect(() => {
    if (page) {
      if (reader.current && !reader.current.contains(document.activeElement)) {
        reader.current.querySelector<HTMLElement>('.eterx-git-back')?.focus({ preventScroll: true });
      }
      return;
    }
    const point = returnPoint.current;
    returnPoint.current = null;
    if (!point || point.root !== root || point.view !== view || !isActive) return;
    if (listScroll.current) listScroll.current.scrollTop = point.scroll;
    const origin = point.element;
    const target = origin && overview.current?.contains(origin) && !origin.matches(':disabled')
      ? origin
      : overview.current?.querySelector<HTMLElement>(point.composer ? '.eterx-git-commit-form textarea' : '.eterx-git-filter input')
        ?? overview.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    target?.focus({ preventScroll: true });
  }, [page, root, view, isActive]);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (tab.root) setSelectedRoot(tab.root); }, [tab.root]);
  useEffect(() => {
    if (!tab.gitNavigation || !isActive) return;
    setView(tab.gitNavigation.view);
    setLinkedItem(tab.gitNavigation.item);
    setLinkNavigation(value => value + 1);
    setFilter('');
    returnPoint.current = null;
    setConfirmation(null);
    setPage(null);
    focusCommit.current = Boolean(tab.gitNavigation.focusCommit);
    updateWorkspaceTab(owner, tab.id, { gitNavigation: undefined });
  }, [isActive, owner, tab.id, tab.gitNavigation]);
  useEffect(() => {
    if (!focusCommit.current || !isActive || !current || busy || view !== 'changes' || tab.gitNavigation) return;
    focusCommit.current = false;
    setPage({ kind: 'compose' });
  }, [isActive, current, view, busy, tab.gitNavigation]);
  useEffect(() => {
    if (!preferences.ready) return;
    try {
      const stored = JSON.parse(appStorage.getItem(draftStorageKey) || '{}');
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const safe = Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([key, value]) => [key, value.slice(0, 20_000)]));
        setDrafts(previous => ({ ...safe, ...previous }));
      }
    } catch { /* A malformed draft must not prevent repository access. */ }
    setDraftsLoaded(draftStorageKey);
  }, [preferences.ready, draftStorageKey]);
  useEffect(() => {
    if (draftsLoaded === draftStorageKey) appStorage.setItem(draftStorageKey, JSON.stringify(drafts));
  }, [draftStorageKey, draftsLoaded, drafts]);
  useEffect(() => {
    if (tab.git && tab.git.root === root && tab.git.view === view && JSON.stringify(tab.git.drafts) === JSON.stringify(drafts)) return;
    updateWorkspaceTab(owner, tab.id, { git: { root, view, drafts } });
  }, [owner, tab.id, tab.git, root, view, drafts]);
  useEffect(() => {
    returnPoint.current = null;
    setPage(null); setConfirmation(null); setFeedback(null); setFilter(''); setRemoteChoice(''); setIdentity(null);
    setRemoteName('origin'); setRemoteUrl(''); setBranchDraft(''); setStashMessage(''); setIncludeUntracked(false);
    setReviews({});
  }, [root]);
  useEffect(() => { setFileLimit(150); }, [filter, root]);

  useEffect(() => {
    if (!enabled || !isActive || !visible || !root || pending.current) return;
    const controller = new AbortController();
    let disposed = false;
    setLoading(true);
    void readGit<GitStatus>(root, 'status', { stats: 'true' }, controller.signal).then(data => {
      if (!disposed) { setStatus({ key: root, data }); setStatusError(''); }
    }).catch(error => { if (!disposed) setStatusError(messageOf(error)); }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; controller.abort(); };
  }, [root, nonce, enabled, isActive, visible]);

  useEffect(() => {
    if (!enabled || !isActive) return;
    const changed = () => { if (!pending.current) refresh(); };
    window.addEventListener(GIT_CHANGED_EVENT, changed);
    return () => window.removeEventListener(GIT_CHANGED_EVENT, changed);
  }, [enabled, isActive, refresh]);

  useEffect(() => {
    if (!enabled || !preferences.gitAutoDetect || !isActive || !visible || !root) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!isAppVisible() || pending.current) return;
      clearTimeout(timer); timer = setTimeout(refresh, 650);
    };
    const stops = [...new Set([root, current?.gitDirectory].filter((item): item is string => !!item))].map(path => watchWorkspaceFolder(path, schedule));
    const interval = setInterval(schedule, 20_000);
    window.addEventListener('focus', schedule);
    return () => { stops.forEach(stop => stop()); clearTimeout(timer); clearInterval(interval); window.removeEventListener('focus', schedule); };
  }, [enabled, preferences.gitAutoDetect, isActive, visible, root, current?.gitDirectory, refresh]);

  useEffect(() => {
    const request = ++listRequest.current;
    if (!enabled || !isActive || !visible || !repositoryRoot || view === 'changes' || remoteView) return;
    const controller = new AbortController();
    let disposed = false;
    setListLoading(true); setListError('');
    void readGit<Omit<Lists, 'key'>>(repositoryRoot, view, {}, controller.signal).then(data => {
      if (!disposed && listRequest.current === request) setLists(previous => {
        // Keep already loaded history pages when the branch tip is unchanged.
        if (view === 'history' && data.commits?.length && previous && previous.key === listKey && previous.commits && previous.commits.length > data.commits.length && previous.commits[0]?.hash === data.commits[0].hash) {
          return { ...data, key: listKey, commits: previous.commits, hasMore: previous.hasMore };
        }
        return { ...data, key: listKey };
      });
    }).catch(error => { if (!disposed && listRequest.current === request) setListError(messageOf(error)); }).finally(() => { if (!disposed && listRequest.current === request) setListLoading(false); });
    return () => { disposed = true; controller.abort(); };
  }, [enabled, isActive, visible, repositoryRoot, repositoryRevision, view, remoteView, listKey, nonce]);

  useEffect(() => {
    if (!page || !currentStatus) return;
    if (!currentStatus.available ||
        (page.kind === 'file' && (!selectedFile || (page.staged ? !isStaged(selectedFile) : !isUnstaged(selectedFile) && !selectedFile.conflicted))) ||
        (page.kind === 'branch' && list?.branches && !selectedBranch) ||
        (page.kind === 'stash' && list?.stashes && !selectedStash)) {
      setConfirmation(null);
      setPage(null);
    }
  }, [page, currentStatus, list, selectedFile, selectedBranch, selectedStash]);

  useEffect(() => {
    if (page?.kind !== 'identity' || !repositoryRoot) return;
    const controller = new AbortController();
    setIdentity(null);
    setIdentityError('');
    void readGit<{ name: string; email: string }>(repositoryRoot, 'identity', {}, controller.signal).then(value => {
      if (!controller.signal.aborted) setIdentity({ ...value, root: repositoryRoot });
    }).catch(error => { if (!controller.signal.aborted) setIdentityError(messageOf(error)); });
    return () => controller.abort();
  }, [repositoryRoot, page, identityAttempt]);

  const perform = async (input: GitMutation, label: string) => {
    if (pending.current || !enabled) return;
    const requestedRoot = root;
    pending.current = true; setBusy(label); setFeedback(null); setConfirmation(null);
    try {
      const result = await mutateGit(input);
      if (result.commit) {
        window.dispatchEvent(new CustomEvent(CHAT_GIT_COMMIT_EVENT, { detail: { chatId: owner, commit: result.commit } }));
      }
      if (!mounted.current || rootRef.current !== requestedRoot) return;
      setFeedback({ error: false, text: result.message });
      if (input.action === 'commit') setDrafts(previous => previous[draftKey] === input.message ? { ...previous, [draftKey]: '' } : previous);
      if (input.action === 'create-branch') setBranchDraft('');
      if (input.action === 'stash-save') setStashMessage('');
      if (input.action === 'add-remote') setRemoteUrl('');
      if (input.action === 'set-identity') setIdentity(null);
      if (page) setPage(open => open === page ? null : open);
    } catch (error) {
      if (mounted.current && rootRef.current === requestedRoot) setFeedback({ error: true, text: messageOf(error) });
    } finally {
      pending.current = false;
      if (mounted.current) { setBusy(''); refresh(); }
    }
  };
  const action = (action: GitMutation['action'], extra: Partial<GitMutation> = {}): GitMutation => ({ root: current?.root || root, revision: current?.revision, action, ...extra });
  const openTerminal = async () => {
    try {
      showTerminal(owner, 'right'); addWorkspaceTab(owner, 'terminal');
      // A new terminal ensures the shell belongs to this repository, even if
      // an existing session was opened for a different project.
      await createTerminal(owner, current?.root || root || undefined);
    } catch (error) { setFeedback({ error: true, text: messageOf(error) }); }
  };
  const applyFolder = useCallback((path: string | null) => {
    if (!path) return;
    onAddFolder(path);
    setSelectedRoot(path);
    setLinkedItem(undefined);
  }, [onAddFolder]);
  const folderLocked = !!busy || !!workspacePath || !(isActive && visible);
  const browseFolder = useProjectFolderBrowse(
    owner,
    root || null,
    folderLocked,
    applyFolder,
    () => setFeedback({ error: true, text: 'Could not open that folder. Choose or paste an absolute path.' }),
    isAbsolutePathLike,
  );
  useEffect(() => {
    if (!folderPickerOpen) return;
    if (folderLocked) {
      setFolderPickerOpen(false);
      return;
    }
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!folderAnchor.current?.contains(event.target) && !folderMenu.current?.contains(event.target)) {
        setFolderPickerOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [folderLocked, folderPickerOpen]);
  const chooseView = (next: GitView) => {
    if (next === view) return;
    setView(next); setPage(null); setFilter(''); setConfirmation(null); setLinkedItem(undefined);
  };
  const openDevelopmentItem = useCallback((link: DevelopmentLink) => {
    if (link.scope.root) setSelectedRoot(link.scope.root);
    if (link.scope.remote) setRemoteChoice(link.scope.remote);
    setLinkedItem(link);
    setLinkNavigation(value => value + 1);
    setPage(null);
    setFilter('');
    setConfirmation(null);
    setView(link.item.kind === 'issue' ? 'issues' : 'pull-requests');
  }, []);
  const confirm = (title: string, detail: string, label: string, input: GitMutation, danger = false) => setConfirmation({ title, detail, label, input: { ...input, confirmed: true }, danger });
  const pushBranch = () => {
    if (!current || locked || !remote) return;
    const destination = current.upstream.startsWith(remote + '/') ? current.upstream : remote + '/' + current.branch;
    const input = action('push', { remote });
    if (preferences.gitConfirmPush) confirm('Push this branch?', `Publish commits from ${current.branch} in ${current.root} to ${destination}.${current.upstream ? '' : ' This will also set the upstream for this branch.'} Uncommitted files are not included.`, 'Push branch', input);
    else void perform(input, 'Pushing…');
  };
  const copy = async (text: string, label: string) => {
    const ok = await safeCopyTextToClipboard(text);
    setFeedback({ error: !ok, transient: ok, text: ok ? label + ' copied.' : 'Could not copy to the clipboard.' });
  };
  const loadMoreHistory = async () => {
    if (!current || !list?.commits || listLoading) return;
    const request = ++listRequest.current;
    const capturedKey = listKey, capturedRoot = root;
    setListError('');
    setListLoading(true);
    try {
      const result = await readGit<{ commits: GitCommit[]; hasMore: boolean }>(current.root, 'history', { skip: String(list.commits.length) });
      if (mounted.current && rootRef.current === capturedRoot && listRequest.current === request) {
        const loaded = new Set(list.commits.map(commit => commit.hash));
        const additional = result.commits.filter(commit => !loaded.has(commit.hash));
        setLists(previous => previous?.key === capturedKey ? { ...previous, commits: [...(previous.commits || []), ...additional], hasMore: result.hasMore } : previous);
        return additional[0];
      }
    } catch (error) {
      if (mounted.current && listRequest.current === request) {
        if (page?.kind === 'commit') setFeedback({ error: true, text: messageOf(error) });
        else setListError(messageOf(error));
      }
    }
    finally { if (mounted.current && listRequest.current === request) setListLoading(false); }
  };
  const changeStage = (file: GitFile, staged: boolean) => {
    if (file.conflicted) {
      confirm('Mark conflict resolved?', 'Stage ' + file.path + ' after resolving its conflict markers.', 'Stage resolved file', action('stage', { paths: [file.path] }));
    } else {
      void perform(action(staged ? 'unstage' : 'stage', { paths: [file.path] }), staged ? 'Unstaging…' : 'Staging…');
    }
  };
  const historyNavigation = (selection: Extract<GitSelection, { kind: 'commit' }>) => {
    const index = commits?.findIndex(commit => commit.hash === selection.hash) ?? -1;
    if (index < 0 || !commits) return null;
    const newer = commits[index - 1];
    const older = commits[index + 1];
    const canLoad = !query && !!list?.hasMore && !listLoading;
    const navigate = async (commit?: GitCommit) => {
      const destination = commit || await loadMoreHistory();
      if (!destination) return;
      setPage(open => open === selection ? { kind: 'commit', ...destination } : open);
    };
    return <div className="eterx-git-commit-navigation" role="group" aria-label={query ? 'Matching commits' : 'Commit history'}>
      <button type="button" disabled={!newer} aria-label="Newer commit" title={newer?.subject || 'Newer commit'}
        onClick={() => void navigate(newer)}><ChevronLeft size={14} />Newer</button>
      <button type="button" disabled={!older && !canLoad} aria-label="Older commit" title={older?.subject || 'Older commit'}
        onClick={() => void navigate(older)}>Older{!older && listLoading ? <Loader2 size={14} className="animate-spin" /> : <ChevronRight size={14} />}</button>
    </div>;
  };
  const stashActions = (stash: GitStash): DevActionMenuItem[] => [
    {
      id: 'apply', label: 'Apply and keep stash', icon: <Archive size={15} />,
      disabled: locked || !!current?.operation || !!current?.files.length,
      description: current?.files.length ? 'Requires a clean working tree' : undefined,
      onSelect: () => confirm('Apply saved changes?', 'Apply ' + stash.ref + ' to ' + current?.branch + '. The saved stash will be kept.',
        'Apply stash', action('stash-apply', { stash: stash.ref, stashHash: stash.hash })),
    },
    {
      id: 'drop', label: 'Drop stash…', icon: <Trash2 size={15} />, danger: true, separatorBefore: true,
      disabled: locked || !!current?.operation,
      onSelect: () => confirm('Permanently drop this stash?', stash.ref + ' · ' + stash.subject + '. This removes the saved copy of these changes.',
        'Drop stash', action('stash-drop', { stash: stash.ref, stashHash: stash.hash }), true),
    },
  ];
  const branchActions = (branch: Branch): DevActionMenuItem[] => {
    if (!current) return [];
    const source = { branch: branch.name, branchSource: branch.remote ? 'remote' as const : 'local' as const };
    const squash = preferences.gitMergeMethod === 'squash';
    const dirty = !!current.files.length || !!current.operation;
    const items: DevActionMenuItem[] = [{
      id: 'copy', label: 'Copy branch name', icon: <Copy size={15} />, onSelect: () => void copy(branch.name, 'Branch name'),
    }];
    if (branch.current) return items;
    items.push({
      id: 'compare', label: 'Compare with current branch', icon: <FileDiff size={15} />, disabled: !current.head,
      onSelect: () => openWorkspaceReview(owner, {
        scope: 'branch', selected: '', filter: '', baseRefs: { [root]: (branch.remote ? 'refs/remotes/' : 'refs/heads/') + branch.name },
      }),
    }, {
      id: 'switch', label: 'Switch to branch', icon: <GitBranch size={15} />,
      disabled: locked || !!branch.worktree || dirty,
      description: branch.worktree ? 'Open in another worktree' : dirty ? 'Requires a clean working tree' : undefined,
      onSelect: () => confirm('Switch branch?', 'Switch from ' + current.branch + ' to ' + branch.name + '.', 'Switch branch', action('switch-branch', source)),
    }, {
      id: 'merge', label: (squash ? 'Squash into ' : 'Merge into ') + current.branch, icon: <GitMerge size={15} />,
      disabled: locked || current.detached || !current.head || dirty,
      description: dirty ? 'Requires a clean working tree' : undefined,
      onSelect: () => confirm(squash ? 'Squash into current branch?' : 'Merge into current branch?',
        branch.name + ' → ' + current.branch + (squash ? '. Combined changes will be staged for review.' : '. Git will fast-forward or create a merge commit.'),
        squash ? 'Squash branch' : 'Merge branch', action('merge', { ...source, method: preferences.gitMergeMethod })),
    });
    if (!branch.remote) items.push({
      id: 'delete', label: 'Delete merged branch…', icon: <Trash2 size={15} />, danger: true, separatorBefore: true,
      disabled: locked || !!branch.worktree || !!current.operation,
      onSelect: () => confirm('Delete local branch?', 'Delete ' + branch.name + '. Git will refuse if it contains unmerged work or is checked out in another worktree.',
        'Delete branch', action('delete-branch', { branch: branch.name }), true),
    });
    return items;
  };
  const openNewBranch = () => {
    setBranchDraft(preferences.gitBranchPrefix);
    openPage({ kind: 'create-branch' });
  };
  const renderFiles = (title: string, files: GitFile[], stagedGroup: boolean, conflictGroup = false) => {
    const matching = files.filter(file => file.path.toLowerCase().includes(query) || file.originalPath?.toLowerCase().includes(query));
    if (!matching.length) return null;
    return <section className="eterx-git-file-group" aria-label={title}>
      <div className="eterx-git-group-heading"><h3>{title} <span>{matching.length}</span></h3>{!conflictGroup && <button disabled={locked || !matching.length || matching.length > 500} aria-description={matching.length > 500 ? 'Stage or unstage up to 500 files at a time. Narrow the filter.' : undefined} onClick={() => void perform(action(stagedGroup ? 'unstage' : 'stage', { paths: matching.map(file => file.path) }), stagedGroup ? 'Unstaging…' : 'Staging…')}>{stagedGroup ? <Minus size={13} /> : <Plus size={13} />}{stagedGroup ? 'Unstage' : 'Stage'} {query ? 'matching' : 'all'}</button>}</div>
      {matching.slice(0, fileLimit).map(file => <div key={file.path} className="eterx-git-file-row">
        <button type="button" className="eterx-git-file-main" onClick={() => openPage({ kind: 'file', path: file.path, staged: stagedGroup })}
          aria-label={'Open ' + file.path + ', ' + statusLabel(file, stagedGroup)} title={file.path}>
          <WorkspaceFileIcon path={file.path} size={16} /><span className="eterx-git-file-name"><strong>{basename(file.path)}</strong><small>{file.originalPath ? file.originalPath + ' → ' + file.path : file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : ''}</small></span>
          <FileDiffStats file={file} staged={stagedGroup} />
        </button>
        <Tooltip text={stagedGroup ? 'Unstage file' : file.conflicted ? 'Stage resolved file' : 'Stage file'} showOnFocus>
          <button type="button" className="eterx-git-icon-button" aria-label={(stagedGroup ? 'Unstage ' : file.conflicted ? 'Mark resolved ' : 'Stage ') + file.path}
            disabled={locked} onClick={() => changeStage(file, stagedGroup)}>{stagedGroup ? <Minus size={15} /> : <Plus size={15} />}</button>
        </Tooltip>
      </div>)}
      {matching.length > fileLimit && <button className="eterx-git-load-more" onClick={() => setFileLimit(value => value + 150)}>Show more files</button>}
    </section>;
  };

  if (!preferences.ready) return <GitPaneSkeleton mode="preferences" label="Loading Git preferences…" />;
  if (!enabled) return <div className="eterx-workspace-empty"><GitBranch size={30} /><h3>Git workspace is off</h3><p>Enable Git integration and Git workspace tab in Settings → Git to use this panel.</p></div>;

  const notices = <>
    {(rootError || statusError) && <div className="eterx-git-notice is-error" role="alert"><AlertCircle size={15} /><span>{statusError || rootError}</span><button onClick={refresh} disabled={loading}>Retry</button></div>}
    {feedback && <div className={'eterx-git-notice' + (feedback.error ? ' is-error' : ' is-success')}
      data-transient={feedback.transient} role={feedback.error ? 'alert' : 'status'}>
      {feedback.error ? <AlertCircle size={15} /> : <Check size={15} />}
      <span>{feedback.text}</span>
      {!feedback.transient && <button aria-label="Dismiss message" onClick={() => setFeedback(null)}><X size={14} /></button>}
    </div>}
    {busy && <div className="eterx-git-progress" role="status"><Loader2 size={14} className="animate-spin" />{busy}</div>}
    {confirmation && <section className={'eterx-git-confirm' + (confirmation.danger ? ' is-danger' : '')} aria-label={confirmation.title}>
      <strong>{confirmation.title}</strong><p>{confirmation.detail}</p>
      {confirmation.input.action !== 'init' && confirmation.input.revision !== current?.revision && <p role="alert">The repository changed. Cancel and review the latest changes first.</p>}<div><button autoFocus onClick={() => setConfirmation(null)}>Cancel</button><button className="eterx-git-primary" disabled={locked || (confirmation.input.action !== 'init' && confirmation.input.revision !== current?.revision)} onClick={() => void perform(confirmation.input, confirmation.label + '…')}>{confirmation.label}</button></div>
    </section>}
  </>;

  const expandedCommit = page?.kind === 'compose';
  const commitForm = <form className="eterx-git-commit-form" onSubmit={event => {
    event.preventDefault();
    if (canCommit) void perform(action('commit', { message: commitMessage }), 'Committing…');
  }}>
    <header>
      <label htmlFor={'commit-message-' + tab.id}>Commit message</label>
      {expandedCommit ? <span>{commitMessage.length.toLocaleString()} / 20,000</span> :
        <Tooltip text="Expand commit editor" side="top" showOnFocus>
          <button type="button" className="eterx-git-icon-button" aria-label="Expand commit editor" onClick={() => openPage({ kind: 'compose' })}>
            <Maximize2 size={14} />
          </button>
        </Tooltip>}
    </header>
    <textarea id={'commit-message-' + tab.id} placeholder={expandedCommit ? 'Summarize your changes, then add a description…' : 'Describe what changed…'}
      autoFocus={expandedCommit} rows={expandedCommit ? 8 : 3} value={commitMessage} maxLength={20_000} disabled={!!busy}
      onChange={event => {
        const value = event.currentTarget.value;
        setDrafts(previous => ({ ...previous, [draftKey]: value }));
      }} onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }
      }} />
    <div>
      <span>{conflicts.length ? conflicts.length + ' conflicts to resolve' : staged.length + ' staged · ' + unstaged.length + ' unstaged'}</span>
      <button type="submit" className="eterx-git-primary" disabled={!canCommit} title="Commit staged changes (Ctrl or ⌘ + Enter)">
        <GitCommitHorizontal size={15} />Commit staged
      </button>
    </div>
  </form>;

  const renderDetail = (page: GitPage) => {
    if (!current) return null;
    if (selection) {
      const menuItems: DevActionMenuItem[] = [];
      let actions: ReactNode = selection.kind === 'commit' ? historyNavigation(selection) : null;
      let discard: ((token: string) => void) | undefined;
      if (selection.kind === 'file' && selectedFile) {
        const path = fullPath(current.root, selection.path);
        const stageLabel = selection.staged ? 'Unstage' : selectedFile.conflicted ? 'Mark resolved' : 'Stage file';
        actions = <>
          {selectedFile.working !== 'D' && selectedFile.index !== 'D' &&
            <button type="button" className="eterx-git-button" onClick={() => onOpenFile(path, current.root)}><ExternalLink size={14} />Open file</button>}
          <button type="button" className="eterx-git-primary" disabled={locked} onClick={() => changeStage(selectedFile, selection.staged)}>
            {selection.staged ? <Minus size={14} /> : <Plus size={14} />}{stageLabel}
          </button>
        </>;
        menuItems.push({
          id: 'review', label: 'Review working tree', icon: <FileDiff size={14} />,
          onSelect: () => openWorkspaceReview(owner, { scope: 'working', selected: path, filter: '' }),
        });
        if (!selection.staged && !selectedFile.untracked && !selectedFile.conflicted && !selectedFile.originalPath && !current.operation) {
          discard = token => confirm('Discard unstaged changes?',
            'Restore ' + selection.path + ' to its staged version. Its unstaged edits will be lost. Staged changes are kept.',
            'Discard changes', action('discard', { paths: [selection.path], token }), true);
        }
      }
      if (selectedStash) {
        const [apply, drop] = stashActions(selectedStash);
        menuItems.push(drop);
        actions = <>
          {apply.description && <span>{apply.description}</span>}
          <button type="button" className="eterx-git-button" disabled={apply.disabled} onClick={apply.onSelect}>{apply.icon}{apply.label}</button>
        </>;
      }
      // Only immutable Git objects can keep viewed marks across visits.
      const reviewKey = selection.kind === 'file' ? '' : selection.kind + ':' + selection.hash;
      return <GitDiffReader key={JSON.stringify([current.root, selection])} root={current.root} selection={selection}
        settings={diffSettings} onSettings={setDiffSettings} progress={reviews[reviewKey]}
        onProgress={reviewKey ? progress => setReviews(previous => ({ ...previous, [reviewKey]: progress })) : undefined}
        active={isActive && visible} locked={locked} refreshKey={selection.kind === 'file' ? current.revision + ':' + nonce : ''}
        fileStatus={selectedFile && selection.kind === 'file' ? statusLabel(selectedFile, selection.staged) : undefined}
        onChangeFileSide={selection.kind === 'file' && selectedFile && isStaged(selectedFile) && isUnstaged(selectedFile)
          ? staged => {
            if (selection.staged === staged) return;
            setConfirmation(null);
            setFeedback(null);
            setPage({ ...selection, staged });
          } : undefined}
        onBack={back} onCopy={copy} onTerminal={openTerminal} onDiscard={discard} actions={actions} menuItems={menuItems} notices={notices} />;
    }

    const form = (title: string, children: ReactNode) => <GitFormPage title={title} backLabel={viewTitle} notices={notices} onBack={back}>
      <div className="eterx-git-editor-context"><FolderClosed size={15} /><span>{projectFolderName(current.root)}</span>
        <ChevronRight size={12} /><GitBranch size={14} /><strong>{current.branch || 'Unborn branch'}</strong></div>
      {children}
    </GitFormPage>;

    if (page.kind === 'compose') return form('New commit', <>
      {commitForm}
      {current.detached ? <p className="eterx-git-note">Create a branch before committing from a detached HEAD.</p>
        : current.operation && current.operation !== 'MERGE_HEAD' ? <p className="eterx-git-note">Finish the current Git operation in Terminal before committing.</p>
        : !staged.length && !current.operation ? <p className="eterx-git-note">Stage files in Changes to include them in this commit. Your draft is saved.</p> : null}
      {!!staged.length && <section className="eterx-git-staged-summary">
        <h3>Staged files <span>{staged.length}</span></h3>
        {staged.slice(0, fileLimit).map(file => <div key={file.path}>
          <WorkspaceFileIcon path={file.path} size={16} /><code>{file.path}</code><FileDiffStats file={file} staged />
        </div>)}
        {staged.length > fileLimit && <button className="eterx-git-load-more" onClick={() => setFileLimit(value => value + 150)}>Show more files</button>}
      </section>}
    </>);

    if (page.kind === 'branch' && selectedBranch) return form('Branch details', <>
      <div className="eterx-git-summary">
        <h2><GitBranch size={19} />{selectedBranch.name}</h2>
        <div className="eterx-git-byline">
          {selectedBranch.current ? 'Current branch' : selectedBranch.remote ? 'Remote branch' : 'Local branch'}
          {selectedBranch.isDefault && <strong>Default</strong>}
          {selectedBranch.upstream && <code>Tracks {selectedBranch.upstream}</code>}
        </div>
        {selectedBranch.subject && <p>{selectedBranch.subject}</p>}
        {selectedBranch.worktree && <p className="eterx-git-full-path">{selectedBranch.worktree}</p>}
      </div>
      <div className="eterx-git-branch-actions">
        {branchActions(selectedBranch).map(item => <button key={item.id} type="button" disabled={item.disabled}
          data-danger={item.danger} onClick={item.onSelect}>
          {item.icon}<span>{item.label}{item.description && <small>{item.description}</small>}</span><ChevronRight size={15} />
        </button>)}
      </div>
    </>);

    if (page.kind === 'identity') return form('Commit author', identityError
      ? <div role="alert" className="eterx-git-notice is-error"><span>{identityError}</span><button onClick={() => setIdentityAttempt(value => value + 1)}>Retry</button></div>
      : identity?.root !== current.root ? <div className="eterx-git-progress" role="status"><Loader2 size={15} className="animate-spin" />Loading author…</div>
      : <form className="eterx-git-form" onSubmit={event => {
        event.preventDefault();
        if (!locked) void perform(action('set-identity', { name: identity.name, email: identity.email }), 'Saving identity…');
      }}>
        <label>Author name<input autoFocus value={identity.name} maxLength={200} disabled={!!busy} required
          onChange={event => setIdentity({ ...identity, name: event.target.value })} /></label>
        <label>Commit email<input type="email" value={identity.email} maxLength={320} disabled={!!busy} required
          onChange={event => setIdentity({ ...identity, email: event.target.value })} /></label>
        <p>These details appear in commits. Saving changes the author for this repository only.</p>
        <div className="eterx-git-form-actions"><button type="button" onClick={back}>Cancel</button>
          <button className="eterx-git-primary" disabled={locked || !identity.name.trim() || !identity.email.trim()}>Save identity</button>
        </div>
      </form>);

    if (page.kind === 'remote') return form('Add remote',
      <form className="eterx-git-form" onSubmit={event => {
        event.preventDefault();
        if (!locked) void perform(action('add-remote', { remote: remoteName, url: remoteUrl }), 'Adding remote…');
      }}>
        <label>Remote name<input autoFocus value={remoteName} onChange={event => setRemoteName(event.target.value)} placeholder="origin" disabled={!!busy} required /></label>
        <label>Repository URL<input value={remoteUrl} onChange={event => setRemoteUrl(event.target.value)} placeholder="https://host/owner/repository.git" disabled={!!busy} required /></label>
        <p>Uses your system Git credentials. Adding a remote does not push files.</p>
        <div className="eterx-git-form-actions"><button type="button" onClick={back}>Cancel</button>
          <button className="eterx-git-primary" disabled={locked || !remoteName.trim() || !remoteUrl.trim()}>Add remote</button>
        </div>
      </form>);

    if (page.kind === 'create-branch') return form('New branch',
      <form className="eterx-git-form" onSubmit={event => {
        event.preventDefault();
        if (!locked) void perform(action('create-branch', { branch: branchDraft.trim() }), 'Creating branch…');
      }}>
        <label>Branch name<input autoFocus placeholder="eterx/my-feature" value={branchDraft} maxLength={240} disabled={!!busy}
          onChange={event => setBranchDraft(event.target.value)} required /></label>
        <p>Starts from your current position and keeps existing edits.</p>
        <div className="eterx-git-form-actions"><button type="button" onClick={back}>Cancel</button>
          <button className="eterx-git-primary" disabled={locked || !branchDraft.trim() || !!current.operation}>Create &amp; switch</button>
        </div>
      </form>);

    if (page.kind === 'save-stash') {
      const count = current.files.filter(file => includeUntracked || !file.untracked).length;
      return form('New stash', <form className="eterx-git-form" onSubmit={event => {
        event.preventDefault();
        confirm('Save changes in a stash?', 'Save ' + (includeUntracked ? 'tracked edits and new untracked files' : 'tracked edits only') +
          ' and remove those changes from the working tree. Ignored files stay untouched.', 'Save stash', action('stash-save', { message: stashMessage, includeUntracked }));
      }}>
        <label>Stash message<input autoFocus placeholder="What are you working on?" value={stashMessage} maxLength={2000}
          disabled={!!busy} onChange={event => setStashMessage(event.target.value)} /></label>
        <label className="eterx-git-checkbox"><input type="checkbox" checked={includeUntracked} disabled={!!busy}
          onChange={event => setIncludeUntracked(event.target.checked)} />Include untracked files</label>
        <p>{count} {count === 1 ? 'file' : 'files'} will be saved and removed from the working tree.</p>
        <div className="eterx-git-form-actions"><button type="button" onClick={back}>Cancel</button>
          <button className="eterx-git-primary" disabled={locked || !current.head || !count || !!conflicts.length || !!current.operation}>
            <Archive size={14} />Save stash
          </button>
        </div>
      </form>);
    }
    return null;
  };

  const hasPage = !!page && !!current;
  return <div className="eterx-git eterx-git-workspace" aria-label="Git workspace" aria-busy={!!busy}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || (!confirmation && !hasPage)) return;
      if ((event.target as HTMLElement).closest('[data-dev-popover]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (confirmation) {
        setConfirmation(null);
        reader.current?.querySelector<HTMLElement>('.eterx-git-back')?.focus({ preventScroll: true });
      } else back();
    }}>
    {hasPage && <div ref={reader} className="eterx-git-page">{renderDetail(page)}</div>}
    <div ref={overview} className="eterx-git-overview" hidden={hasPage}>
    <div className="eterx-git-toolbar">
      <div ref={folderAnchor} className="eterx-git-folder-picker">
        <button
          type="button"
          className="eterx-git-folder-trigger"
          aria-haspopup="dialog"
          aria-expanded={folderPickerOpen}
          aria-label={root ? `Repository folder · ${projectFolderName(root)}` : 'Choose repository folder'}
          title={root || 'Choose repository folder'}
          disabled={!!busy || !!workspacePath}
          onClick={() => setFolderPickerOpen(open => !open)}
        >
          <FolderClosed size={14} strokeWidth={1.85} aria-hidden="true" />
          <span>{root ? projectFolderName(root) : 'Choose a folder'}</span>
          <ChevronDown size={12} className="eterx-git-folder-chevron" aria-hidden="true" />
        </button>
        {folderPickerOpen && !folderLocked && (
          <ProjectFolderPicker
            workspacePath={root || null}
            workspaceName={projectFolderName(root)}
            locked={folderLocked}
            allowClear={false}
            absoluteOnly
            browseLabel="Browse folders…"
            extraFolders={roots}
            portalAnchorRef={folderAnchor}
            menuRef={folderMenu}
            portalAlign="start"
            onSelect={applyFolder}
            onBrowse={() => void browseFolder()}
            onClose={() => {
              setFolderPickerOpen(false);
              folderAnchor.current?.querySelector('button')?.focus({ preventScroll: true });
            }}
          />
        )}
      </div>
      <Tooltip text="Refresh Git" showOnFocus><button className="eterx-git-icon-button" aria-label="Refresh Git" disabled={!!busy || loading || !root} onClick={refresh}><RefreshCw size={15} className={loading ? 'animate-spin' : ''} /></button></Tooltip>
      {current && <Tooltip text="Commit author settings" showOnFocus><button className="eterx-git-icon-button" aria-label="Commit author settings" disabled={!!busy} onClick={() => openPage({ kind: 'identity' })}><UserRound size={15} /></button></Tooltip>}
      <Tooltip text="Open repository terminal" showOnFocus><button className="eterx-git-icon-button" aria-label="Open repository terminal" disabled={!root} onClick={() => void openTerminal()}><TerminalSquare size={15} /></button></Tooltip>
    </div>
    {root && <div className="eterx-git-root" aria-description={current?.root || root}>{current?.root || root}</div>}
    {!hasPage && notices}

    {!root ? <div className="eterx-git-placeholder"><GitBranch size={30} strokeWidth={1.4} /><h3>Your repository, within reach</h3><p>{rootsLoading ? 'Finding your workspace folders…' : 'Choose a project to review changes, create commits, and manage branches.'}</p>{!rootsLoading && <button className="eterx-git-button" onClick={() => void browseFolder()}><FolderOpen size={15} />Choose project folder</button>}</div>
      : !currentStatus ? (loading
        ? <GitPaneSkeleton mode="repo" label="Reading repository…" />
        : <div className="eterx-git-placeholder"><p>Refresh to read this repository.</p></div>)
      : !currentStatus.available ? <div className="eterx-git-placeholder"><GitBranch size={30} strokeWidth={1.4} /><h3>{currentStatus.reason === 'not-installed' ? 'Git is not available' : 'Start versioning this project'}</h3><p>{currentStatus.reason === 'not-installed' ? 'Install Git and restart EterX so it is available on PATH.' : 'This folder is not in a Git repository. Initialize it, then choose which files belong in your first commit.'}</p>{currentStatus.reason === 'not-repository' && <button className="eterx-git-button" disabled={!!busy} onClick={() => confirm('Initialize a repository?', `Create a Git repository in ${root} with an initial branch named main. Files will remain unstaged.`, 'Initialize repository', action('init', { branch: 'main' }))}><Plus size={15} />Initialize repository</button>}</div>
      : <>
        <div className="eterx-git-branch-bar"><button className="eterx-git-current-branch" onClick={() => chooseView('branches')}><GitBranch size={15} /><strong>{currentStatus.branch || 'Unborn branch'}</strong><ChevronDown size={12} /></button><span className="eterx-git-track" aria-description={currentStatus.upstream || 'No tracking branch'}>{currentStatus.detached ? 'Detached HEAD' : !currentStatus.head ? 'No commits yet' : currentStatus.upstream || 'Local branch'}</span>{currentStatus.upstream && <span className="eterx-git-sync-count" aria-description="Compared with the last fetched upstream"><ArrowUp size={12} />{currentStatus.ahead}<ArrowDown size={12} />{currentStatus.behind}</span>}</div>
        {currentStatus.operation && <div className="eterx-git-notice is-warning"><AlertCircle size={15} /><span>{currentStatus.operation.replace(/_/g, ' ')} in progress. Resolve files here; use Terminal to continue or abort.</span></div>}
        {currentStatus.detached && <div className="eterx-git-notice is-warning"><GitBranch size={15} /><span>Create a branch to keep new commits attached to a branch.</span><button onClick={openNewBranch}>Create branch</button></div>}
        <div className="eterx-git-remote-bar">
          {currentStatus.remotes.length ? <>
            <div className="eterx-git-remote-picker">
              <WorkspaceMenu key={currentStatus.root} label={`Select remote, current: ${remote}`} disabled={!!busy} align="start" trigger={<><span aria-description={remote}>{remote}</span><ChevronDown size={12} aria-hidden="true" /></>}>
                <div className="eterx-workspace-menu-heading" role="presentation">Remotes</div>
                {currentStatus.remotes.map(name => <button key={name} type="button" role="menuitemradio" aria-checked={name === remote} onClick={() => { setRemoteChoice(name); setLinkedItem(undefined); }}><span>{name}</span><Check size={14} aria-hidden="true" /></button>)}
              </WorkspaceMenu>
            </div>
            <div className="eterx-git-remote-actions">
              <button disabled={locked} title="Update remote references without changing your files" onClick={() => void perform(action('fetch', { remote }), 'Fetching…')}><RefreshCw size={13} />Fetch</button>
              <button disabled={locked || !currentStatus.upstream.startsWith(remote + '/') || !!currentStatus.files.length || !!currentStatus.operation || currentStatus.detached} title="Fast-forward from the tracking branch; requires a clean working tree" onClick={() => void perform(action('pull', { remote }), 'Pulling…')}><ArrowDown size={13} />Pull</button>
              <button disabled={locked || !currentStatus.head || currentStatus.detached || !!currentStatus.operation} onClick={pushBranch}><ArrowUp size={13} />{currentStatus.upstream ? 'Push' : 'Publish'}</button>
              <Tooltip text="Add another remote" showOnFocus><button className="eterx-git-icon-button" aria-label="Add another remote" disabled={locked} onClick={() => { setRemoteName(''); openPage({ kind: 'remote' }); }}><Plus size={13} /></button></Tooltip>
            </div>
          </> : <><span>This repository is local</span><button disabled={locked} onClick={() => { setRemoteName('origin'); openPage({ kind: 'remote' }); }}><Plus size={13} />Add remote</button></>}
        </div>
        <div className="eterx-git-nav" role="tablist" aria-label="Git views">{views.map((item, index) => <button key={item.id} role="tab" title={item.title} aria-label={item.title} tabIndex={view === item.id ? 0 : -1} aria-selected={view === item.id} onClick={() => chooseView(item.id)} onKeyDown={event => { if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return; event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? views.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + views.length) % views.length; chooseView(views[next].id); (event.currentTarget.parentElement?.children[next] as HTMLButtonElement)?.focus(); }}><item.icon size={14} /><span>{item.title}</span>{item.id === 'changes' && currentStatus.files.length > 0 && <small>{currentStatus.files.length}</small>}</button>)}</div>
        {(view === 'issues' || visitedDevViews.has('issues')) && (
          <div className="eterx-dev-tab-panel" hidden={view !== 'issues'}>
            <WorkspaceIssues key={`issues:${developmentViewKey}`} source={developmentScope} scopeKey={developmentViewKey}
              active={isActive && visible && view === 'issues'} chatId={chatId} initial={linkedItem}
              onStart={development.startIssueWork} onOpenItem={openDevelopmentItem} />
          </div>
        )}
        {(view === 'pull-requests' || visitedDevViews.has('pull-requests')) && (
          <div className="eterx-dev-tab-panel" hidden={view !== 'pull-requests'}>
            <WorkspacePullRequests key={`pulls:${developmentViewKey}`} scope={developmentScope} scopeKey={developmentViewKey}
              active={isActive && visible && view === 'pull-requests'} chatId={chatId} initial={linkedItem}
              branch={!currentStatus.detached && currentStatus.root === developmentScope.root ? currentStatus.branch : ''}
              localHead={currentStatus.root === developmentScope.root ? currentStatus.head : ''} reviewModel={development.reviewModel}
              onDraftFix={development.draftReviewFix} onOpenItem={openDevelopmentItem} />
          </div>
        )}
        {!remoteView && <div className="eterx-git-list-pane" role="tabpanel" aria-label={viewTitle}>
            <div className="eterx-git-filter">
              <Search size={15} />
              <input type="search" aria-label={'Filter ' + viewTitle}
                placeholder={view === 'history' ? 'Find a commit, author, ref or SHA…' : 'Filter ' + viewTitle.toLowerCase() + '…'}
                value={filter} onChange={event => setFilter(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape' && filter) { event.preventDefault(); event.stopPropagation(); setFilter(''); }
                }} />
              {filter && <button type="button" aria-label="Clear filter" onClick={() => setFilter('')}><X size={14} /></button>}
            </div>
            {listError && view !== 'changes' && <div role="alert" className="eterx-git-notice is-error"><span>{listError}</span><button onClick={refresh}>Retry</button></div>}
            <div key={listKey} ref={listScroll} className="eterx-git-list-scroll eterx-scrollbar">
              {view === 'changes' && <>
                {renderFiles('Conflicts', conflicts, false, true)}{renderFiles('Staged changes', staged, true)}{renderFiles('Changes', unstaged, false)}
                {!currentStatus.files.length && <div className="eterx-git-placeholder"><span className="eterx-git-clean-icon"><Check size={24} /></span><h3>Working tree is clean</h3><p>{currentStatus.head ? 'Your changes are committed. Keep building.' : 'Add files to your project to make your first commit.'}</p></div>}
              </>}
              {view === 'branches' && <>
                <div className="eterx-git-group-heading">
                  <h3>Branches <span>{branches?.length || 0}</span></h3>
                  <button disabled={locked || !!currentStatus.operation} onClick={openNewBranch}><Plus size={14} />New branch</button>
                </div>
                {branches?.map(branch => <div key={(branch.remote ? 'remote:' : 'local:') + branch.name} className="eterx-git-branch-row">
                  <button type="button" className="eterx-git-branch-main" onClick={() => openPage({ kind: 'branch', name: branch.name, remote: branch.remote })}>
                    <GitBranch size={16} />
                    <span><strong title={branch.name}>{branch.name}</strong>
                      <small>{branch.current ? 'Current branch' : branch.remote ? 'Remote branch' : branch.worktree ? 'Open in another worktree' : branch.upstream || 'Local branch'}</small>
                      {branch.subject && <small>{branch.subject}</small>}
                    </span>
                    {branch.current && <Check size={16} className="eterx-git-current-check" />}
                  </button>
                  <DevActionMenu label={'Actions for ' + branch.name} active={isActive && visible && !hasPage}
                    items={branchActions(branch)} trigger={<MoreHorizontal size={16} />} />
                </div>)}
                {!listLoading && list?.branches?.length === 0 && <p className="eterx-git-note">Branches appear after the first commit. Your initial branch is {currentStatus.branch}.</p>}
              </>}
              {view === 'history' && <>
                {!!list?.commits?.length && <div className="eterx-git-group-heading">
                  <h3>{query ? 'Matching commits' : 'Commit history'} <span>{commits?.length}</span></h3>
                  <small>{list.hasMore ? list.commits.length + ' loaded' : currentStatus.branch}</small>
                </div>}
                <div className="eterx-git-timeline">
                  {commits?.map(commit => <div key={commit.hash} className="eterx-git-history-entry">
                    <button type="button" className="eterx-git-history-row" onClick={() => openPage({ kind: 'commit', ...commit })}>
                      <GitCommitHorizontal size={18} data-head={commit.hash === currentStatus.head} />
                      <span><strong>{commit.subject || 'Untitled commit'}</strong>
                        <small>{commit.author} · {dateLabel(commit.date)}</small>
                        {!!reviews['commit:' + commit.hash]?.viewed.size && <small className="eterx-git-review-progress">
                          <Check size={12} />{reviews['commit:' + commit.hash].viewed.size} of {reviews['commit:' + commit.hash].total} files viewed
                        </small>}
                        {commit.refs && <em title={commit.refs}><GitBranch size={12} />{commit.refs}</em>}
                      </span>
                    </button>
                    <button type="button" className="eterx-git-hash" aria-label={'Copy commit ID ' + commit.shortHash}
                      title="Copy full commit ID" onClick={() => void copy(commit.hash, 'Commit ID')}>
                      <code>{commit.shortHash}</code><Copy size={12} />
                    </button>
                  </div>)}
                </div>
                {!listLoading && list?.commits?.length === 0 && <div className="eterx-git-placeholder"><History size={26} /><h3>Your history starts here</h3><p>Stage files and create your first commit in Changes.</p></div>}
              </>}
              {view === 'stashes' && <>
                <div className="eterx-git-group-heading">
                  <h3>Stashes <span>{stashes?.length || 0}</span></h3>
                  <button type="button" disabled={locked || !currentStatus.head || !currentStatus.files.length || !!conflicts.length || !!currentStatus.operation}
                    onClick={() => openPage({ kind: 'save-stash' })}><Plus size={14} />New stash</button>
                </div>
                {stashes?.map(stash => <div key={stash.hash + stash.ref} className="eterx-git-stash-row">
                  <button type="button" className="eterx-git-stash-preview" onClick={() => openPage({ kind: 'stash', ...stash })}>
                    <Archive size={16} /><span><strong>{stash.subject}</strong><small>{stash.ref} · {dateLabel(stash.date)}</small></span>
                  </button>
                  <DevActionMenu label={'Actions for ' + stash.ref} active={isActive && visible && !hasPage}
                    items={stashActions(stash)} trigger={<MoreHorizontal size={16} />} />
                </div>)}
                {!listLoading && list?.stashes?.length === 0 && <div className="eterx-git-placeholder"><Archive size={25} /><h3>No saved stashes</h3><p>Set changes aside when you need a clean working tree.</p></div>}
              </>}
              {query && (view === 'changes' ? !!currentStatus.files.length && !currentStatus.files.some(file => file.path.toLowerCase().includes(query) || file.originalPath?.toLowerCase().includes(query))
                : !listError && !listLoading && (view === 'history' ? !!list?.commits?.length && !commits?.length
                  : view === 'branches' ? !!list?.branches?.length && !branches?.length : !!list?.stashes?.length && !stashes?.length)) &&
                <div className="eterx-git-placeholder"><Search size={22} /><h3>{view === 'history' ? 'No matches in loaded commits' : 'No matches'}</h3>
                  <button type="button" className="eterx-git-button" onClick={() => setFilter('')}>Clear filter</button>
                </div>}
              {view === 'history' && list?.hasMore && <button className="eterx-git-load-more" disabled={listLoading} onClick={() => void loadMoreHistory()}>
                Load older commits<ChevronDown size={14} />
              </button>}
              {view !== 'changes' && listLoading && !(
                (view === 'branches' && list?.branches?.length)
                || (view === 'history' && list?.commits?.length)
                || (view === 'stashes' && list?.stashes?.length)
              ) && <GitPaneSkeleton mode="list" label={`Loading ${view}…`} />}
              {view !== 'changes' && listLoading && (
                (view === 'branches' && !!list?.branches?.length)
                || (view === 'history' && !!list?.commits?.length)
                || (view === 'stashes' && !!list?.stashes?.length)
              ) && <div className="eterx-git-progress" role="status"><Loader2 size={14} className="animate-spin" />Loading more {view}…</div>}
            </div>
            {view === 'changes' && !expandedCommit && commitForm}
        </div>}
        <div className="eterx-git-footer"><span>{preferences.gitAutoDetect ? 'Auto-refresh on' : 'Manual refresh'} · {currentStatus.upstream ? 'Sync counts use last fetch' : 'Local repository'}</span><Tooltip text="Copy repository summary" side="top" showOnFocus><button aria-label="Copy repository summary" onClick={() => void copy(`${currentStatus.root}\nBranch: ${currentStatus.branch}\n${currentStatus.files.map(file => `${file.index}${file.working} ${file.path}`).join('\n')}`, 'Repository summary')}><Copy size={12} /></button></Tooltip></div>
      </>}
    </div>
  </div>;
}
