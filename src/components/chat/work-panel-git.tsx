'use client';

import * as Dialog from '@radix-ui/react-dialog';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  CloudDownload,
  CloudUpload,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Info,
  Loader2,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { isAppVisible, subscribeAppVisibility, useAppVisibility } from '../../lib/app-visibility';
import { useDevelopmentLinks } from '../../lib/development/links';
import {
  CHAT_GIT_COMMIT_EVENT,
  GIT_CHANGED_EVENT,
  mutateGit,
  readGit,
  readGitStatus,
  selectGitRemote,
} from '../../lib/git/client';
import type {
  GitBranch as BranchRef,
  GitSnapshot,
  GitStackedActionKind,
  GitStatus,
} from '../../lib/git/types';
import { openWorkspaceGit } from '../../lib/side-workspace-store';
import { workspacePathKey } from '../../lib/workspace-paths';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { Tooltip } from '../ui/tooltip';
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
  type DefaultConfirmableAction,
  type WorkPanelGitMenuItem,
  type WorkPanelQuickAction,
} from './work-panel-git-logic';

const SUCCESS_TTL_MS = 10_000;

function GitHubGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="currentColor">
      <path
        fillRule="evenodd"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  );
}

function ActionIcon({
  kind,
  provider,
  size = 15,
}: {
  kind: 'commit' | 'push' | 'pull' | 'pr' | 'info';
  provider?: 'github' | 'gitlab' | null;
  size?: number;
}) {
  if (kind === 'commit') return <GitCommitHorizontal size={size} aria-hidden="true" />;
  if (kind === 'push') return <CloudUpload size={size} aria-hidden="true" />;
  if (kind === 'pull') return <CloudDownload size={size} aria-hidden="true" />;
  if (kind === 'pr') {
    return provider === 'gitlab'
      ? <GitPullRequest size={size} aria-hidden="true" />
      : <GitHubGlyph className="eterx-work-panel-gh-icon" />;
  }
  return <Info size={size} aria-hidden="true" />;
}

export function MiddleTruncatedRef({ value, className }: { value: string; className?: string }) {
  const split = useMemo(() => splitForMiddleTruncate(value), [value]);
  const headRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const head = headRef.current;
    if (!head || !split) {
      setOverflowing(false);
      return;
    }
    const measure = () => {
      const next = head.scrollWidth > head.clientWidth + 1;
      setOverflowing(prev => (prev === next ? prev : next));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(head);
    if (head.parentElement) observer.observe(head.parentElement);
    measure();
    return () => observer.disconnect();
  }, [split, value]);

  if (!split) {
    return (
      <span className={`eterx-work-panel-middle-ref ${className || ''}`} title={value}>
        <span className="eterx-work-panel-middle-whole">{value}</span>
      </span>
    );
  }

  return (
    <span className={`eterx-work-panel-middle-ref ${className || ''}`} title={value} data-overflow={overflowing}>
      <span ref={headRef} className="eterx-work-panel-middle-head">{split.head}</span>
      <span className="eterx-work-panel-middle-tail">{overflowing ? `…${split.tail}` : split.tail}</span>
    </span>
  );
}

function ElapsedTimer({ startedAtMs }: { startedAtMs: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  const text = formatGitActionElapsed(startedAtMs, nowMs);
  return text ? <span className="eterx-work-panel-git-elapsed">{text}</span> : null;
}

export function useWorkPanelGitStatus(root: string, enabled: boolean, autoDetect: boolean) {
  const visible = useAppVisibility();
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; data: GitSnapshot | null }>();
  const status = enabled && root && snapshot?.key === root ? snapshot.data : null;

  const refresh = useCallback(() => {
    setRevision(value => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !visible || !root) return;
    const controller = new AbortController();
    void readGit<GitStatus>(root, 'status', { stats: 'true' }, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) {
          setSnapshot({ key: root, data: data.available ? data : null });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSnapshot(prev => (prev?.key === root ? prev : { key: root, data: null }));
        }
      });
    return () => controller.abort();
  }, [enabled, root, visible, revision]);

  useEffect(() => {
    if (!enabled || !visible || !root) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!isAppVisible()) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => setRevision(value => value + 1), 350);
    };
    const unsubscribeVisibility = subscribeAppVisibility(schedule);
    window.addEventListener(GIT_CHANGED_EVENT, schedule);
    const interval = autoDetect ? setInterval(schedule, 30_000) : undefined;
    if (autoDetect) window.addEventListener('focus', schedule);
    return () => {
      clearTimeout(timeout);
      clearInterval(interval);
      unsubscribeVisibility();
      window.removeEventListener(GIT_CHANGED_EVENT, schedule);
      window.removeEventListener('focus', schedule);
    };
  }, [enabled, autoDetect, visible, root]);

  return { status, refresh };
}

function fileDiffCounts(file: GitSnapshot['files'][number]) {
  const added = (file.stagedStats?.added ?? 0) + (file.workingStats?.added ?? 0);
  const removed = (file.stagedStats?.removed ?? 0) + (file.workingStats?.removed ?? 0);
  const binary = Boolean(file.stagedStats?.binary || file.workingStats?.binary);
  return { added, removed, binary };
}

function StartTruncatedPath({ path, dimmed }: { path: string; dimmed?: boolean }) {
  return (
    <span className={`eterx-git-modal-file-path ${dimmed ? 'is-excluded' : ''}`} title={path}>
      {path}
    </span>
  );
}

type PendingDefaultAction = {
  action: DefaultConfirmableAction;
  branchName: string;
  commitMessage?: string;
  filePaths?: string[];
};

type InlineSuccess = {
  title: string;
  description?: string;
  url?: string;
  expiresAtMs: number;
};

type WorkPanelGitControlsProps = {
  owner: string;
  chatId: string;
  repoRoot: string;
  fallbackBranch?: string;
  status: GitSnapshot | null;
  refreshStatus: () => void;
  showGitActions: boolean;
  workspaceLocked: boolean;
  canSwitchWorktree: boolean;
  branchPrefix: string;
  selectedModel?: { provider?: string; modelId?: string } | null;
  openMenu: 'branch' | 'actions' | null;
  onOpenMenuChange: (menu: 'branch' | 'actions' | null) => void;
  onSelectWorkspace: (path: string | null) => void;
  onClosePanel: (restoreFocus?: boolean) => void;
};

export function WorkPanelGitControls({
  owner,
  chatId,
  repoRoot,
  fallbackBranch,
  status,
  refreshStatus,
  showGitActions,
  workspaceLocked,
  canSwitchWorktree,
  branchPrefix,
  selectedModel,
  openMenu,
  onOpenMenuChange,
  onSelectWorkspace,
  onClosePanel,
}: WorkPanelGitControlsProps) {
  const visible = useAppVisibility();
  const branchOpen = openMenu === 'branch';
  const actionsOpen = openMenu === 'actions';

  const branchAnchorRef = useRef<HTMLDivElement>(null);
  const branchMenuRef = useRef<HTMLDivElement>(null);
  const branchSearchRef = useRef<HTMLInputElement>(null);
  const branchListRef = useRef<HTMLDivElement>(null);
  const actionAnchorRef = useRef<HTMLDivElement>(null);
  const actionMenuRef = useRef<HTMLDivElement>(null);

  const [branchQuery, setBranchQuery] = useState('');
  const [branchesState, setBranchesState] = useState<{ root: string; items: BranchRef[] } | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const [busyState, setBusyState] = useState<{ label: string; startedAtMs: number } | null>(null);
  const [inlineSuccess, setInlineSuccess] = useState<InlineSuccess | null>(null);
  const [actionError, setActionError] = useState('');
  const [recentPrUrl, setRecentPrUrl] = useState<{ branch: string; url: string } | null>(null);

  const [commitDialogOpen, setCommitDialogOpen] = useState(false);
  const [dialogCommitMessage, setDialogCommitMessage] = useState('');
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [isEditingFiles, setIsEditingFiles] = useState(false);
  const [pendingDefaultAction, setPendingDefaultAction] = useState<PendingDefaultAction | null>(null);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const rootRef = useRef(repoRoot);
  rootRef.current = repoRoot;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setInlineSuccess(null);
    setActionError('');
    setBranchesError('');
    setExcludedFiles(new Set());
    setIsEditingFiles(false);
    setPendingDefaultAction(null);
  }, [repoRoot, status?.branch]);

  useEffect(() => {
    if (!inlineSuccess) return;
    const delay = Math.max(0, inlineSuccess.expiresAtMs - Date.now());
    const timer = setTimeout(() => {
      setInlineSuccess(current => (current === inlineSuccess ? null : current));
    }, delay);
    return () => clearTimeout(timer);
  }, [inlineSuccess]);

  const activeRoot = status?.root || repoRoot;
  const activeBranch = status?.branch || fallbackBranch || 'Current branch';

  const links = useDevelopmentLinks(chatId);
  const linkedOpenPr = useMemo(() => {
    if (!status || status.detached) return null;
    return links.find(link =>
      link.item.kind === 'pull-request' &&
      (link.item.state === 'open' || link.item.state === 'draft') &&
      (!link.scope.root || workspacePathKey(link.scope.root) === workspacePathKey(status.root)),
    ) || null;
  }, [links, status]);

  const hasOpenPr = Boolean(
    linkedOpenPr || (recentPrUrl && status && !status.detached && recentPrUrl.branch === status.branch),
  );

  // Refresh branches whenever the branch picker opens.
  useEffect(() => {
    if (!branchOpen || !activeRoot || !visible) return;
    const controller = new AbortController();
    setBranchesLoading(true);
    setBranchesError('');
    void readGit<{ branches: BranchRef[] }>(activeRoot, 'branches', {}, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) {
          setBranchesState({ root: activeRoot, items: result.branches || [] });
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setBranchesError(error instanceof Error ? error.message : 'Could not load branches.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setBranchesLoading(false);
      });
    return () => controller.abort();
  }, [branchOpen, activeRoot, visible]);

  useEffect(() => {
    if (branchOpen) {
      setBranchQuery('');
      setHighlightedIndex(0);
      requestAnimationFrame(() => branchSearchRef.current?.focus({ preventScroll: true }));
    }
  }, [branchOpen]);

  useEffect(() => {
    if (!openMenu) return;
    const [anchor, menu] = openMenu === 'branch'
      ? [branchAnchorRef, branchMenuRef]
      : [actionAnchorRef, actionMenuRef];
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!anchor.current?.contains(event.target) && !menu.current?.contains(event.target)) {
        onOpenMenuChange(null);
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [openMenu, onOpenMenuChange]);

  const branches = useMemo(
    () => (branchesState?.root === activeRoot ? branchesState.items : []),
    [branchesState, activeRoot],
  );
  const filteredBranches = useMemo(() => filterBranchRefs(branches, branchQuery), [branches, branchQuery]);
  const sanitizedNewRef = useMemo(() => sanitizeNewRefName(branchQuery), [branchQuery]);
  const hasExactBranch = useMemo(
    () => Boolean(sanitizedNewRef && branches.some(b => !b.remote && b.name.toLowerCase() === sanitizedNewRef.toLowerCase())),
    [branches, sanitizedNewRef],
  );
  const showCreateRef = Boolean(sanitizedNewRef && !hasExactBranch && !status?.operation);

  type PickerOption =
    | { kind: 'branch'; branch: BranchRef; badge: ReturnType<typeof formatBranchBadge>; disabled: boolean; disabledTitle?: string }
    | { kind: 'create'; name: string };

  const pickerOptions: PickerOption[] = useMemo(() => {
    const items: PickerOption[] = filteredBranches.map(branch => {
      const badge = formatBranchBadge(branch, activeRoot);
      const isOtherWorktree = badge === 'worktree';
      const disabled = Boolean(
        busyState ||
        (isOtherWorktree && (workspaceLocked || !canSwitchWorktree)),
      );
      const disabledTitle = isOtherWorktree && workspaceLocked
        ? 'Stop the current turn to switch worktrees.'
        : isOtherWorktree && !canSwitchWorktree
          ? 'Checked out in another worktree.'
          : undefined;
      return { kind: 'branch', branch, badge, disabled, disabledTitle };
    });
    if (showCreateRef) {
      items.push({ kind: 'create', name: sanitizedNewRef });
    }
    return items;
  }, [filteredBranches, activeRoot, busyState, workspaceLocked, canSwitchWorktree, showCreateRef, sanitizedNewRef]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [branchQuery]);

  const busy = Boolean(busyState);
  const quickAction = useMemo<WorkPanelQuickAction>(
    () => resolveWorkPanelQuickAction(status, { busy, hasOpenPr }),
    [status, busy, hasOpenPr],
  );
  const menuItems = useMemo<WorkPanelGitMenuItem[]>(
    () => buildWorkPanelGitMenuItems(status, { busy, hasOpenPr }),
    [status, busy, hasOpenPr],
  );
  const hasAnyEnabledMenuItem = menuItems.some(item => !item.disabled);
  const visibleSuccess = inlineSuccess && inlineSuccess.expiresAtMs > Date.now() ? inlineSuccess : null;

  const ensureFreshStatus = useCallback(async (): Promise<GitSnapshot | null> => {
    if (!activeRoot) return null;
    try {
      const fresh = await readGitStatus(activeRoot);
      return fresh.available ? fresh : null;
    } catch {
      return status;
    }
  }, [activeRoot, status]);

  const runMutationWithFeedback = useCallback(async (
    label: string,
    execute: (current: GitSnapshot) => Promise<{
      title: string;
      description?: string;
      url?: string;
      prBranch?: string;
    }>,
  ): Promise<boolean> => {
    if (busyRef.current || !activeRoot) return false;
    busyRef.current = true;
    setActionError('');
    setInlineSuccess(null);
    setBusyState({ label, startedAtMs: Date.now() });
    const requestedRoot = activeRoot;
    try {
      const latest = (await ensureFreshStatus()) || status;
      if (!latest) throw new Error('Git repository status is unavailable.');
      const outcome = await execute(latest);
      if (!mountedRef.current || rootRef.current !== requestedRoot) return true;
      setInlineSuccess({
        title: outcome.title,
        description: outcome.description,
        url: outcome.url,
        expiresAtMs: Date.now() + SUCCESS_TTL_MS,
      });
      if (outcome.url && outcome.prBranch) {
        setRecentPrUrl({ branch: outcome.prBranch, url: outcome.url });
      }
      refreshStatus();
      return true;
    } catch (error) {
      if (mountedRef.current && rootRef.current === requestedRoot) {
        setActionError(error instanceof Error ? error.message : String(error));
        refreshStatus();
      }
      return false;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyState(null);
    }
  }, [activeRoot, ensureFreshStatus, refreshStatus, status]);

  const handleSelectPickerOption = async (option: PickerOption) => {
    if (option.kind === 'branch') {
      if (option.disabled) return;
      onOpenMenuChange(null);
      if (option.branch.current) return;
      if (option.badge === 'worktree' && option.branch.worktree) {
        onSelectWorkspace(option.branch.worktree);
        return;
      }
      await runMutationWithFeedback(`Switching to ${option.branch.name}...`, async latest => {
        const result = await mutateGit({
          root: latest.root,
          revision: latest.revision,
          action: 'switch-branch',
          branch: option.branch.name,
          branchSource: option.branch.remote ? 'remote' : 'local',
        });
        return { title: result.message || `Switched to ${option.branch.name}` };
      });
      return;
    }
    onOpenMenuChange(null);
    await runMutationWithFeedback(`Creating ${option.name}...`, async latest => {
      const result = await mutateGit({
        root: latest.root,
        revision: latest.revision,
        action: 'create-branch',
        branch: option.name,
      });
      return { title: result.message || `Created ${option.name}` };
    });
  };

  const executeStackedAction = useCallback(async ({
    stackedAction,
    commitMessage,
    filePaths,
    featureBranch = false,
    expectedBranch,
    skipDefaultPrompt = false,
  }: {
    stackedAction: GitStackedActionKind;
    commitMessage?: string;
    filePaths?: string[];
    featureBranch?: boolean;
    expectedBranch?: string;
    skipDefaultPrompt?: boolean;
  }): Promise<boolean> => {
    const currentStatus = status;
    if (!currentStatus) return false;

    if (
      !skipDefaultPrompt &&
      !featureBranch &&
      requiresDefaultBranchConfirmation(stackedAction, Boolean(currentStatus.isDefaultRef)) &&
      !currentStatus.detached
    ) {
      setPendingDefaultAction({
        action: stackedAction,
        branchName: currentStatus.branch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
      });
      return false;
    }

    const progressLabel = featureBranch
      ? 'Preparing feature branch...'
      : stackedAction === 'commit'
        ? (commitMessage?.trim() ? 'Committing...' : 'Generating commit message...')
        : stackedAction === 'push'
          ? 'Pushing...'
          : stackedAction === 'create_pr'
            ? 'Preparing PR...'
            : (commitMessage?.trim() ? 'Committing & pushing...' : 'Generating commit message...');

    return runMutationWithFeedback(progressLabel, async latest => {
      const remote = selectGitRemote(latest, '');
      const result = await mutateGit({
        action: 'stacked',
        root: latest.root,
        revision: latest.revision,
        stackedAction,
        ...(commitMessage ? { message: commitMessage } : {}),
        ...(filePaths ? { paths: filePaths } : {}),
        ...(featureBranch ? { featureBranch: true } : {}),
        ...(expectedBranch ? { expectedBranch } : {}),
        ...(remote ? { remote } : {}),
        ...(branchPrefix ? { branchPrefix } : {}),
        ...(selectedModel ? { selectedModel } : {}),
      });
      if (result.commit) {
        window.dispatchEvent(new CustomEvent(CHAT_GIT_COMMIT_EVENT, { detail: { chatId: owner, commit: result.commit } }));
      }
      const pr = result.pullRequest;
      const title = pr
        ? (pr.status === 'opened_existing'
          ? `Opened PR${pr.id ? ` #${pr.id}` : ''}`
          : `Created PR${pr.id ? ` #${pr.id}` : ''}`)
        : stackedAction === 'commit_push'
          ? 'Committed & pushed'
          : stackedAction === 'commit'
            ? 'Committed'
            : stackedAction === 'push'
              ? 'Pushed'
              : result.message;
      const description = pr ? pr.title : result.commit?.subject;
      return {
        title,
        description,
        url: pr?.url,
        prBranch: pr?.headBranch || result.branch || latest.branch,
      };
    });
  }, [branchPrefix, owner, runMutationWithFeedback, selectedModel, status]);

  const handleQuickActionClick = () => {
    if (quickAction.disabled) {
      setActionError(quickAction.hint);
      return;
    }
    if (quickAction.kind === 'open_git') {
      openWorkspaceGit(owner, activeRoot, 'changes');
      onClosePanel();
      return;
    }
    if (quickAction.kind === 'pull') {
      void runMutationWithFeedback('Pulling...', async latest => {
        const remote = selectGitRemote(latest, '');
        const result = await mutateGit({
          root: latest.root,
          revision: latest.revision,
          action: 'pull',
          ...(remote ? { remote } : {}),
        });
        return { title: 'Pulled', description: result.message };
      });
      return;
    }
    if (quickAction.kind === 'stacked') {
      void executeStackedAction({ stackedAction: quickAction.stackedAction });
    }
  };

  const handleMenuItemClick = (item: WorkPanelGitMenuItem) => {
    if (item.disabled) return;
    onOpenMenuChange(null);
    if (item.id === 'commit') {
      setIsEditingFiles(false);
      setCommitDialogOpen(true);
      return;
    }
    if (item.id === 'push') {
      void executeStackedAction({ stackedAction: 'push' });
      return;
    }
    void executeStackedAction({ stackedAction: 'create_pr' });
  };

  const allFiles = useMemo(() => status?.files ?? [], [status?.files]);
  const selectedFiles = useMemo(
    () => allFiles.filter(file => !excludedFiles.has(file.path)),
    [allFiles, excludedFiles],
  );
  const allSelected = selectedFiles.length === allFiles.length;
  const noneSelected = selectedFiles.length === 0;
  const selectedTotals = useMemo(() => {
    return selectedFiles.reduce((acc, file) => {
      const counts = fileDiffCounts(file);
      return { added: acc.added + counts.added, removed: acc.removed + counts.removed };
    }, { added: 0, removed: 0 });
  }, [selectedFiles]);

  const submitCommitDialog = async (featureBranch: boolean) => {
    if (!status || noneSelected) return;
    const message = dialogCommitMessage.trim();
    const chosenPaths = allSelected ? undefined : selectedFiles.map(f => f.path);
    const branchSnapshot = status.detached ? undefined : status.branch;
    setCommitDialogOpen(false);
    setDialogCommitMessage('');
    setIsEditingFiles(false);

    const committed = await executeStackedAction({
      stackedAction: 'commit',
      ...(message ? { commitMessage: message } : {}),
      ...(chosenPaths ? { filePaths: chosenPaths } : {}),
      ...(branchSnapshot ? { expectedBranch: branchSnapshot } : {}),
      featureBranch,
      skipDefaultPrompt: true,
    });
    if (committed) {
      setExcludedFiles(new Set());
    } else if (message) {
      setDialogCommitMessage(current => current || message);
    }
  };

  const confirmPendingDefaultBranch = (featureBranch: boolean) => {
    if (!pendingDefaultAction) return;
    const pending = pendingDefaultAction;
    setPendingDefaultAction(null);
    void executeStackedAction({
      stackedAction: pending.action,
      ...(pending.commitMessage ? { commitMessage: pending.commitMessage } : {}),
      ...(pending.filePaths ? { filePaths: pending.filePaths } : {}),
      featureBranch,
      expectedBranch: pending.branchName,
      skipDefaultPrompt: true,
    });
  };

  const handleBranchSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onOpenMenuChange(null);
      branchAnchorRef.current?.querySelector('button')?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (pickerOptions.length) {
        setHighlightedIndex(prev => (prev + 1) % pickerOptions.length);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (pickerOptions.length) {
        setHighlightedIndex(prev => (prev - 1 + pickerOptions.length) % pickerOptions.length);
      }
      return;
    }
    if (event.key === 'Enter' && pickerOptions.length) {
      event.preventDefault();
      const chosen = pickerOptions[Math.min(highlightedIndex, pickerOptions.length - 1)];
      if (chosen) void handleSelectPickerOption(chosen);
    }
  };

  const defaultCopy = pendingDefaultAction && status
    ? resolveDefaultBranchDialogCopy({
        action: pendingDefaultAction.action,
        branchName: pendingDefaultAction.branchName,
        hasChanges: status.files.length > 0,
        provider: status.provider,
      })
    : null;

  const branchMenuId = useId();
  const actionMenuId = useId();

  return (
    <>
      <div ref={branchAnchorRef} className="eterx-work-panel-select-wrap">
        <button
          type="button"
          className="eterx-work-panel-row eterx-work-panel-select-row"
          disabled={!showGitActions || busy}
          title={activeBranch}
          aria-label={`Branch: ${activeBranch}`}
          aria-haspopup="dialog"
          aria-expanded={branchOpen}
          aria-controls={branchOpen ? branchMenuId : undefined}
          onClick={() => {
            setActionError('');
            onOpenMenuChange(branchOpen ? null : 'branch');
          }}
        >
          <span className="eterx-work-panel-select-label">
            <GitBranch size={16} aria-hidden="true" />
            <MiddleTruncatedRef value={activeBranch} />
          </span>
          <span className="eterx-work-panel-select-icon" aria-hidden="true">
            <ChevronDown size={14} data-open={branchOpen} />
          </span>
        </button>

        {branchOpen && (
          <AdaptiveMenu
            id={branchMenuId}
            role="dialog"
            aria-label="Branch picker"
            className="eterx-work-panel-branch-menu"
            portalAnchorRef={branchAnchorRef}
            menuRef={branchMenuRef}
            preferredSide="bottom"
            allowFlip
            heightLimit={310}
            matchAnchorWidth
            onClick={event => event.stopPropagation()}
          >
            <label className="eterx-work-panel-branch-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={branchSearchRef}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                aria-label="Search refs"
                placeholder="Search refs..."
                value={branchQuery}
                onChange={event => setBranchQuery(event.target.value)}
                onKeyDown={handleBranchSearchKeyDown}
              />
              {branchQuery && (
                <button
                  type="button"
                  className="eterx-work-panel-branch-clear"
                  aria-label="Clear branch search"
                  onClick={() => setBranchQuery('')}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </label>

            {branchesError && <p role="alert" className="eterx-work-panel-notice">{branchesError}</p>}

            <div
              ref={branchListRef}
              className="eterx-work-panel-branch-list eterx-scrollbar"
              data-menu-scroll-region
              role="listbox"
              aria-label="Git refs"
            >
              {branchesLoading && !branches.length && (
                <div className="eterx-work-panel-branch-empty">
                  <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                  <span>Loading refs...</span>
                </div>
              )}
              {!branchesLoading && !pickerOptions.length && (
                <div className="eterx-work-panel-branch-empty">No refs found.</div>
              )}
              {pickerOptions.map((option, index) => {
                const highlighted = index === highlightedIndex;
                if (option.kind === 'create') {
                  return (
                    <button
                      key={`create:${option.name}`}
                      type="button"
                      role="option"
                      aria-selected={highlighted}
                      data-highlighted={highlighted || undefined}
                      className="eterx-work-panel-branch-option eterx-work-panel-branch-create"
                      onMouseEnter={() => setHighlightedIndex(index)}
                      onClick={() => void handleSelectPickerOption(option)}
                    >
                      <Plus size={14} aria-hidden="true" />
                      <span className="eterx-work-panel-branch-create-text">
                        Create new ref &ldquo;{option.name}&rdquo;
                      </span>
                    </button>
                  );
                }
                const { branch, badge, disabled, disabledTitle } = option;
                return (
                  <button
                    key={(branch.remote ? 'remote:' : 'local:') + branch.name}
                    type="button"
                    role="option"
                    disabled={disabled}
                    aria-selected={branch.current}
                    data-highlighted={highlighted || undefined}
                    data-current={branch.current || undefined}
                    title={disabledTitle || branch.name}
                    className="eterx-work-panel-branch-option"
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => void handleSelectPickerOption(option)}
                  >
                    <MiddleTruncatedRef value={branch.name} className="eterx-work-panel-branch-name" />
                    {badge && <span className="eterx-work-panel-branch-badge">{badge}</span>}
                  </button>
                );
              })}
            </div>
          </AdaptiveMenu>
        )}
      </div>

      {showGitActions && (
        <div
          ref={actionAnchorRef}
          role="group"
          aria-label="Git actions"
          className="eterx-work-panel-split-group"
          data-open={actionsOpen || undefined}
          data-busy={busy || undefined}
        >
          {busyState ? (
            <button type="button" className="eterx-work-panel-row eterx-work-panel-split-primary" disabled>
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              <span className="eterx-work-panel-label">{busyState.label}</span>
              <ElapsedTimer startedAtMs={busyState.startedAtMs} />
            </button>
          ) : visibleSuccess ? (
            <button
              type="button"
              className="eterx-work-panel-row eterx-work-panel-split-primary"
              title={visibleSuccess.description || visibleSuccess.title}
              onClick={() => {
                if (visibleSuccess.url && typeof window !== 'undefined') {
                  window.open(visibleSuccess.url, '_blank', 'noopener,noreferrer');
                } else {
                  setInlineSuccess(null);
                }
              }}
            >
              <Check size={15} className="eterx-work-panel-git-success-icon" aria-hidden="true" />
              <span className="eterx-work-panel-label">{visibleSuccess.title}</span>
              {visibleSuccess.url && <ExternalLink size={12} className="eterx-work-panel-git-external" aria-hidden="true" />}
            </button>
          ) : (
            <Tooltip text={quickAction.disabled ? quickAction.hint : quickAction.label} side="bottom">
              <button
                type="button"
                className="eterx-work-panel-row eterx-work-panel-split-primary"
                aria-disabled={quickAction.disabled || undefined}
                data-disabled={quickAction.disabled || undefined}
                onClick={handleQuickActionClick}
              >
                <ActionIcon kind={quickAction.icon} provider={status?.provider} />
                <span className="eterx-work-panel-label">{quickAction.label}</span>
              </button>
            </Tooltip>
          )}

          {!busyState && (
            <>
              <span className="eterx-work-panel-split-separator" aria-hidden="true" />
              <Tooltip text="Git action options" side="bottom" disabled={actionsOpen}>
                <button
                  type="button"
                  className="eterx-work-panel-row eterx-work-panel-split-secondary"
                  aria-label="Git action options"
                  aria-haspopup="menu"
                  aria-expanded={actionsOpen}
                  aria-controls={actionsOpen ? actionMenuId : undefined}
                  disabled={!status || (!hasAnyEnabledMenuItem && !menuItems.length)}
                  onClick={() => {
                    setActionError('');
                    onOpenMenuChange(actionsOpen ? null : 'actions');
                  }}
                >
                  <ChevronDown size={14} data-open={actionsOpen} aria-hidden="true" />
                </button>
              </Tooltip>
            </>
          )}

          {actionsOpen && (
            <AdaptiveMenu
              id={actionMenuId}
              role="menu"
              aria-label="Git action options"
              className="eterx-work-panel-action-menu"
              portalAnchorRef={actionAnchorRef}
              menuRef={actionMenuRef}
              preferredSide="bottom"
              allowFlip
              heightLimit={240}
              matchAnchorWidth
              onClick={event => event.stopPropagation()}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onOpenMenuChange(null);
                  actionAnchorRef.current?.querySelector<HTMLButtonElement>('.eterx-work-panel-split-secondary')?.focus({ preventScroll: true });
                }
              }}
            >
              {menuItems.map(item => {
                const row = (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    aria-disabled={item.disabled || undefined}
                    disabled={item.disabled}
                    className="eterx-work-panel-action-menu-item"
                    onClick={() => handleMenuItemClick(item)}
                  >
                    <ActionIcon kind={item.icon} provider={status?.provider} />
                    <span>{item.label}</span>
                  </button>
                );
                if (item.disabled && item.disabledReason) {
                  return (
                    <Tooltip key={item.id} text={item.disabledReason} side="left">
                      <span className="eterx-work-panel-action-disabled-wrap">{row}</span>
                    </Tooltip>
                  );
                }
                return row;
              })}
            </AdaptiveMenu>
          )}
        </div>
      )}

      {actionError && (
        <div role="alert" className="eterx-work-panel-git-error">
          <AlertCircle size={13} aria-hidden="true" />
          <div className="eterx-work-panel-git-error-body">
            <span>{actionError}</span>
            {/(connect|account|pull request)/i.test(actionError) && status?.remotes.length ? (
              <button
                type="button"
                className="eterx-work-panel-git-error-link"
                onClick={() => {
                  openWorkspaceGit(owner, activeRoot, 'pull-requests');
                  onClosePanel();
                }}
              >
                Open Pull requests
              </button>
            ) : null}
          </div>
          <button type="button" aria-label="Dismiss Git error" onClick={() => setActionError('')}>
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      <Dialog.Root
        open={commitDialogOpen}
        onOpenChange={open => {
          setCommitDialogOpen(open);
          if (!open) {
            setDialogCommitMessage('');
            setExcludedFiles(new Set());
            setIsEditingFiles(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="eterx-git-modal-backdrop" />
          <Dialog.Content className="eterx-git-modal" aria-describedby={undefined}>
            <div className="eterx-git-modal-header">
              <Dialog.Title className="eterx-git-modal-title">Commit changes</Dialog.Title>
              <Dialog.Description className="eterx-git-modal-description">
                Review and confirm your commit. Leave the message blank to auto-generate one.
              </Dialog.Description>
            </div>

            <div className="eterx-git-modal-summary">
              <div className="eterx-git-modal-meta-grid">
                <span className="eterx-git-modal-meta-key">Folder</span>
                <span className="eterx-git-modal-meta-val">{activeRoot.split(/[\\/]/).filter(Boolean).pop() || activeRoot}</span>
                <span className="eterx-git-modal-meta-key">Branch</span>
                <span className="eterx-git-modal-meta-branch">
                  <span>{status?.detached ? '(detached HEAD)' : activeBranch}</span>
                  {status?.isDefaultRef && <span className="eterx-git-modal-default-tag">Default branch</span>}
                </span>
              </div>

              <div className="eterx-git-modal-files-section">
                <div className="eterx-git-modal-files-head">
                  <div className="eterx-git-modal-files-title">
                    {isEditingFiles && allFiles.length > 0 && (
                      <input
                        type="checkbox"
                        aria-label="Include all files"
                        checked={allSelected}
                        ref={el => { if (el) el.indeterminate = !allSelected && !noneSelected; }}
                        onChange={() => {
                          setExcludedFiles(allSelected ? new Set(allFiles.map(f => f.path)) : new Set());
                        }}
                      />
                    )}
                    <span>Files</span>
                    {!allSelected && !isEditingFiles && (
                      <span className="eterx-git-modal-files-subset">({selectedFiles.length} of {allFiles.length})</span>
                    )}
                  </div>
                  {allFiles.length > 0 && (
                    <button
                      type="button"
                      className="eterx-git-modal-edit-btn"
                      onClick={() => setIsEditingFiles(prev => !prev)}
                    >
                      {isEditingFiles ? 'Done' : 'Edit'}
                    </button>
                  )}
                </div>

                {!allFiles.length ? (
                  <p className="eterx-git-modal-empty">none</p>
                ) : (
                  <>
                    <div className="eterx-git-modal-files-list eterx-scrollbar">
                      {allFiles.map(file => {
                        const isExcluded = excludedFiles.has(file.path);
                        const counts = fileDiffCounts(file);
                        return (
                          <div key={file.path} className="eterx-git-modal-file-row">
                            {isEditingFiles && (
                              <input
                                type="checkbox"
                                aria-label={`Include ${file.path}`}
                                checked={!isExcluded}
                                onChange={() => {
                                  setExcludedFiles(prev => {
                                    const next = new Set(prev);
                                    if (next.has(file.path)) next.delete(file.path);
                                    else next.add(file.path);
                                    return next;
                                  });
                                }}
                              />
                            )}
                            <StartTruncatedPath path={file.path} dimmed={isExcluded} />
                            <span className="eterx-git-modal-file-stats">
                              {isExcluded ? (
                                <span className="is-excluded">Excluded</span>
                              ) : counts.binary ? (
                                <span className="is-excluded">Binary</span>
                              ) : (
                                <>
                                  <span className="is-added">+{counts.added}</span>
                                  <span className="is-sep"> / </span>
                                  <span className="is-removed">-{counts.removed}</span>
                                </>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    <div className="eterx-git-modal-totals">
                      <span className="is-added">+{selectedTotals.added}</span>
                      <span className="is-sep"> / </span>
                      <span className="is-removed">-{selectedTotals.removed}</span>
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="eterx-git-modal-message">
              <label htmlFor="eterx-work-panel-commit-message">Commit message (optional)</label>
              <textarea
                id="eterx-work-panel-commit-message"
                rows={3}
                maxLength={20_000}
                placeholder="Leave empty to auto-generate"
                value={dialogCommitMessage}
                onChange={event => setDialogCommitMessage(event.target.value)}
                onKeyDown={event => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && !noneSelected) {
                    event.preventDefault();
                    void submitCommitDialog(false);
                  }
                }}
              />
            </div>

            <div className="eterx-git-modal-footer">
              <button type="button" className="eterx-git-modal-btn" onClick={() => setCommitDialogOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="eterx-git-modal-btn"
                disabled={noneSelected || Boolean(status?.operation)}
                onClick={() => void submitCommitDialog(true)}
              >
                Commit on new branch
              </button>
              <button
                type="button"
                className="eterx-git-modal-btn is-primary"
                disabled={noneSelected || Boolean(status?.detached)}
                onClick={() => void submitCommitDialog(false)}
              >
                Commit
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={pendingDefaultAction !== null}
        onOpenChange={open => { if (!open) setPendingDefaultAction(null); }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="eterx-git-modal-backdrop" />
          <Dialog.Content className="eterx-git-modal is-wide" aria-describedby={undefined}>
            <div className="eterx-git-modal-header">
              <Dialog.Title className="eterx-git-modal-title">
                {defaultCopy?.title || 'Run action on default ref?'}
              </Dialog.Title>
              <Dialog.Description className="eterx-git-modal-description">
                {defaultCopy?.description}
              </Dialog.Description>
              {defaultCopy?.featureUnavailableReason && (
                <p className="eterx-git-modal-hint">{defaultCopy.featureUnavailableReason}</p>
              )}
            </div>
            <div className="eterx-git-modal-footer is-split">
              <button type="button" className="eterx-git-modal-btn is-start" onClick={() => setPendingDefaultAction(null)}>
                Abort
              </button>
              <button type="button" className="eterx-git-modal-btn" onClick={() => confirmPendingDefaultBranch(false)}>
                {defaultCopy?.continueLabel || 'Continue'}
              </button>
              <button
                type="button"
                className="eterx-git-modal-btn is-primary"
                disabled={Boolean(defaultCopy?.featureUnavailableReason)}
                onClick={() => confirmPendingDefaultBranch(true)}
              >
                Check out feature branch &amp; continue
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
