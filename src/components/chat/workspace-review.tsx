'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  EyeOff,
  FileCheck,
  FileText,
  FlaskConical,
  Folder,
  Folders,
  FoldVertical,
  GitBranch,
  GitCommitHorizontal,
  Highlighter,
  Image,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  UnfoldVertical,
  WrapText,
} from 'lucide-react';
import type { FilePanelProps } from './file-panel';
import { WorkspaceFileIcon } from './workspace-file-icon';
import { FileCodeCorner, FileSearchCorner, SquareSplitHorizontal } from './workspace-icons';
import { WorkspaceMenu } from './workspace-files';
import { reviewDisplayPath, WorkspaceReviewTree } from './workspace-review-tree';
import { watchWorkspaceFolder } from '../../lib/workspace-file-events';
import { Tooltip } from '../ui/tooltip';
import { safeCopyTextToClipboard } from '../ui/copy-button';
import { updateWorkspaceTab, type WorkspaceTab } from '../../lib/side-workspace-store';
import { isWithinWorkspace, workspacePathKey, workspaceParent } from '../../lib/workspace-paths';
import {
  readWorkspaceRepositoryReview,
  readWorkspaceReviewCommits,
  type RepositoryReview,
  type RepositoryReviewCommit,
  type RepositoryReviewFile,
  type WorkspaceReviewScope,
} from '../../lib/workspace-review-data';
import { GIT_CHANGED_EVENT } from '../../lib/git/client';
import { WorkspaceTreePane } from './workspace-tree-pane';
import { WorkspaceImagePreview } from './workspace-image-preview';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import {
  buildFileDiffEntries,
  parseUnifiedPatch,
  recordedEditToFileDiffMetadata,
} from '../../lib/diff/diff-rendering';
import { isTestChangedFile } from '../../lib/diff/changed-file-kind';
import { PREFERRED_HIGHLIGHTER, DIFF_THEME_NAMES } from '../../lib/diff/syntax-highlighting';
import { useResolvedDiffTheme } from './diff-worker-pool';
import { AnnotatableDiffView } from './annotatable-diff-view';
import { useReviewComments } from '../../lib/review-comments-store';

type Line = NonNullable<FilePanelProps['diffLines']>[number];
type Scope = WorkspaceReviewScope;
type ReviewFile = RepositoryReviewFile;
type Repository = RepositoryReview & { key: string };
type CommitEntry = RepositoryReviewCommit & { scopeRoot: string; repositoryRoot: string };

const labels: Record<Scope, string> = {
  chat: 'Chat changes',
  working: 'Working tree',
  branch: 'Branch',
  commit: 'Commits',
};
const noFiles: ReviewFile[] = [];
const noCommits: CommitEntry[] = [];

export function WorkspaceReview({
  owner,
  tab,
  isActive = true,
  files,
  workspacePath,
  roots,
  rootsLoading,
  rootError,
  onAddFolder,
  onOpenFile,
}: {
  owner: string;
  tab: WorkspaceTab;
  isActive?: boolean;
  files: FilePanelProps[];
  workspacePath?: string | null;
  roots: string[];
  rootsLoading: boolean;
  rootError: string;
  onAddFolder: (path: string) => void;
  onOpenFile: (path: string, root?: string) => void;
}) {
  const paneVisible = useWorkspacePaneVisible();
  const visible = isActive && paneVisible;
  const resolvedTheme = useResolvedDiffTheme();
  const queuedComments = useReviewComments(owner);

  const [scope, setScope] = useState<Scope>(tab.review?.scope || 'chat');
  const [selected, setSelected] = useState(tab.review?.selected ?? tab.path ?? '');
  const [filter, setFilter] = useState(tab.review?.filter || '');
  const [expanded, setExpanded] = useState(tab.review?.expanded || false);
  const [split, setSplit] = useState(tab.review?.split || false);
  const [showTree, setShowTree] = useState(tab.review?.showTree ?? true);
  const [wrap, setWrap] = useState(tab.review?.wrap || false);
  const [loadFull, setLoadFull] = useState(tab.review?.loadFull ?? true);
  const [richPreview, setRichPreview] = useState(tab.review?.richPreview ?? true);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(tab.review?.ignoreWhitespace || false);
  const [wordDiffs, setWordDiffs] = useState(tab.review?.wordHighlights === 'enabled');
  const [viewed, setViewed] = useState<string[]>(tab.review?.viewed || []);
  const [hideViewed, setHideViewed] = useState(tab.review?.hideViewed || false);
  const [hideTests, setHideTests] = useState(tab.review?.hideTests || false);
  const [compactFolders, setCompactFolders] = useState(tab.review?.compactFolders ?? true);
  const [baseRefs, setBaseRefs] = useState<Record<string, string>>(tab.review?.baseRefs || {});
  const [commitSha, setCommitSha] = useState(tab.review?.commitSha || '');
  const [collapsedFiles, setCollapsedFiles] = useState<string[]>(tab.review?.collapsedFiles || []);
  const [branchQuery, setBranchQuery] = useState('');
  const [commitQuery, setCommitQuery] = useState('');
  const [commits, setCommits] = useState<CommitEntry[]>(noCommits);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [loading, setLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [previewFailed, setPreviewFailed] = useState('');
  const [repositoryState, setRepository] = useState<Repository | null>(null);
  const [diff, setDiff] = useState<{
    key: string;
    diffLines: Line[];
    patch?: string;
    notice?: string;
    truncated?: boolean;
  } | null>(null);

  const scroll = useRef<HTMLDivElement>(null);
  const api = typeof window !== 'undefined' ? (window as any).electronAPI : undefined;
  const rootsKey = JSON.stringify(roots);
  const reviewKey = JSON.stringify([owner, scope, roots, baseRefs, scope === 'commit' ? commitSha : '']);
  const repository = repositoryState?.key === reviewKey ? repositoryState : null;

  useEffect(() => {
    const nextReview = {
      scope,
      root: '',
      selected,
      filter,
      expanded,
      split,
      showTree,
      wrap,
      loadFull,
      richPreview,
      ignoreWhitespace,
      wordHighlights: (wordDiffs ? 'enabled' : 'disabled') as 'enabled' | 'disabled',
      viewed,
      hideViewed,
      hideTests,
      compactFolders,
      baseRefs,
      commitSha,
      collapsedFiles,
    };
    if (tab.review && JSON.stringify(tab.review) === JSON.stringify(nextReview)) return;
    updateWorkspaceTab(owner, tab.id, { review: nextReview });
  }, [
    owner, tab.id, tab.review, scope, selected, filter, expanded, split, showTree, wrap,
    loadFull, richPreview, ignoreWhitespace, wordDiffs, viewed, hideViewed, hideTests,
    compactFolders, baseRefs, commitSha, collapsedFiles,
  ]);

  const lastPathRequest = useRef(tab.reviewPathRequest);
  useEffect(() => {
    if (tab.reviewPathRequest !== lastPathRequest.current) {
      if (tab.review) {
        setSelected(tab.review.selected);
        setScope(tab.review.scope);
        setFilter(tab.review.filter);
        setShowTree(tab.review.showTree);
        setHideViewed(tab.review.hideViewed ?? false);
        setHideTests(tab.review.hideTests ?? false);
        setBaseRefs(tab.review.baseRefs || {});
        setCommitSha(tab.review.commitSha || '');
      } else if (tab.path) {
        setSelected(tab.path);
        setScope('chat');
      }
    }
    lastPathRequest.current = tab.reviewPathRequest;
  }, [tab.path, tab.review, tab.reviewPathRequest]);

  // Load newest 100 local commits when entering the Commits scope.
  useEffect(() => {
    if (!visible || scope !== 'commit' || !roots.length) {
      setCommitsLoading(false);
      return;
    }
    const controller = new AbortController();
    setCommitsLoading(true);
    void readWorkspaceReviewCommits(roots, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setCommits(list);
        if (!commitSha && list.length > 0) setCommitSha(list[0].hash);
      })
      .catch(() => {
        if (!controller.signal.aborted) setCommits(noCommits);
      })
      .finally(() => {
        if (!controller.signal.aborted) setCommitsLoading(false);
      });
    return () => controller.abort();
  }, [visible, scope, rootsKey, nonce]);

  useEffect(() => {
    if (!visible) return;
    if (scope === 'chat' || !roots.length || (scope === 'commit' && !commitSha)) {
      setLoading(false);
      setError('');
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void readWorkspaceRepositoryReview(roots, scope, baseRefs, controller.signal, commitSha)
      .then((data) => {
        if (controller.signal.aborted) return;
        const result = { ...data, key: reviewKey };
        setError('');
        setRepository((previous) => (JSON.stringify(previous) === JSON.stringify(result) ? previous : result));
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err.message || String(err));
        setRepository(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reviewKey, nonce, visible, commitSha]);

  const chatFiles = useMemo(
    () => (workspacePath ? files.filter((file) => isWithinWorkspace(file.filepath, workspacePath)) : files),
    [files, workspacePath],
  );
  const changed: ReviewFile[] = scope === 'chat' ? chatFiles : repository?.files || noFiles;
  const hiddenTestCount = useMemo(
    () =>
      hideTests
        ? changed.filter((file) => isTestChangedFile(reviewDisplayPath(file.filepath, roots))).length
        : 0,
    [changed, hideTests, roots],
  );
  const visibleFiles = useMemo(
    () =>
      changed.filter((file) => {
        if (filter && !file.filepath.toLowerCase().includes(filter.toLowerCase())) return false;
        if (hideViewed && viewed.includes(workspacePathKey(file.filepath))) return false;
        if (hideTests && isTestChangedFile(reviewDisplayPath(file.filepath, roots))) return false;
        return true;
      }),
    [changed, filter, hideViewed, hideTests, viewed, roots],
  );

  const active = changed.find((file) => workspacePathKey(file.filepath) === workspacePathKey(selected || '\0'));
  const activeIndex = active ? visibleFiles.indexOf(active) : -1;

  useEffect(() => {
    if (hideViewed && selected && viewed.includes(workspacePathKey(selected))) {
      setSelected(visibleFiles[0]?.filepath || '');
    }
  }, [hideViewed, viewed, selected, visibleFiles]);

  const diffKey = JSON.stringify([
    reviewKey,
    active?.repositoryRoot,
    active?.baseRef,
    active?.commitSha,
    active?.filepath,
    loadFull,
  ]);
  const watchKey = useMemo(
    () =>
      JSON.stringify(
        [
          ...new Set(
            [
              ...roots,
              ...(repository?.projects || []).map((project) => project.gitDirectory),
              ...changed.map((file) => workspaceParent(file.filepath)),
            ].filter(Boolean),
          ),
        ].slice(0, 40),
      ),
    [rootsKey, repository, changed],
  );

  useEffect(() => {
    if (!visible || scope === 'chat' || scope === 'commit' || !roots.length) return;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (!isAppVisible() || !document.hasFocus()) return;
      clearTimeout(pending);
      pending = setTimeout(() => setNonce((value) => value + 1), 600);
    };
    const stops = (JSON.parse(watchKey) as string[]).map((path) => watchWorkspaceFolder(path, refresh));
    const reconcile = setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    const unsubscribeVisibility = subscribeAppVisibility(refresh);
    window.addEventListener(GIT_CHANGED_EVENT, refresh);
    return () => {
      stops.forEach((stop) => stop());
      clearTimeout(pending);
      clearInterval(reconcile);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(GIT_CHANGED_EVENT, refresh);
      unsubscribeVisibility();
    };
  }, [rootsKey, scope, watchKey, visible]);

  useEffect(() => {
    setCopied('');
    scroll.current?.scrollTo(0, 0);
  }, [diffKey]);

  useEffect(() => {
    if (!visible) return;
    if (scope === 'chat' || !active?.relativePath || !active.repositoryRoot || !api?.workspaceReviewDiff) {
      setDiffLoading(false);
      return;
    }
    let disposed = false;
    setDiffLoading(true);
    void api
      .workspaceReviewDiff(
        active.repositoryRoot,
        active.relativePath,
        scope,
        loadFull,
        active.baseRef,
        scope === 'commit' ? active.commitSha || commitSha : '',
      )
      .then((result: { diffLines: Line[]; patch?: string; notice?: string; truncated?: boolean }) => {
        if (!disposed) {
          setDiff((previous) =>
            previous?.key === diffKey &&
            previous.patch === result.patch &&
            previous.notice === result.notice &&
            previous.truncated === result.truncated
              ? previous
              : { ...result, key: diffKey },
          );
        }
      })
      .catch((err: Error) => {
        if (!disposed) setDiff({ key: diffKey, diffLines: [], patch: '', notice: err.message || String(err) });
      })
      .finally(() => {
        if (!disposed) setDiffLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [diffKey, active?.relativePath, active?.repositoryRoot, active?.baseRef, active?.commitSha, commitSha, nonce, visible, scope]);

  const currentDiff = diff?.key === diffKey ? diff : null;

  const activeFileDiffs = useMemo(() => {
    if (!active) return [];
    if (scope === 'chat') {
      const metadata = recordedEditToFileDiffMetadata(active, loadFull, `chat:${active.filepath}`);
      return metadata ? [metadata] : [];
    }
    if (currentDiff?.patch) {
      return parseUnifiedPatch(currentDiff.patch, `git:${scope}:${active.filepath}`);
    }
    if (currentDiff?.diffLines?.length) {
      const fallback = recordedEditToFileDiffMetadata(
        { ...active, diffLines: currentDiff.diffLines },
        false,
        `git-lines:${scope}:${active.filepath}`,
      );
      return fallback ? [fallback] : [];
    }
    return [];
  }, [active, scope, loadFull, currentDiff]);

  const activeDiffEntries = useMemo(
    () =>
      buildFileDiffEntries(activeFileDiffs).map((entry) => ({
        ...entry,
        filePath: active?.filepath || entry.fileDiff.name || '',
        collapsed: collapsedFiles.includes(entry.fileKey),
      })),
    [activeFileDiffs, active?.filepath, collapsedFiles],
  );

  const counts = (file: ReviewFile) => ({
    added: file.linesAdded ?? file.diffLines?.filter((line) => line.type === 'added').length,
    removed: file.linesRemoved ?? file.diffLines?.filter((line) => line.type === 'removed').length,
  });
  const toggleViewed = (file: ReviewFile) => {
    const key = workspacePathKey(file.filepath);
    setViewed((current) => (current.includes(key) ? current.filter((item) => item !== key) : [...current, key]));
  };
  const copyPath = async (file: ReviewFile) => {
    const success = await safeCopyTextToClipboard(file.filepath);
    setCopied(success ? file.filepath : '');
    if (!success) setError('Could not copy this path.');
  };
  const totals = changed.reduce(
    (total, file) => {
      const count = counts(file);
      return { added: total.added + (count.added || 0), removed: total.removed + (count.removed || 0) };
    },
    { added: 0, removed: 0 },
  );
  const activeCounts = active ? counts(active) : null;
  const imagePreview =
    active &&
    scope !== 'branch' &&
    scope !== 'commit' &&
    richPreview &&
    !active.status?.includes('D') &&
    /\.(png|jpe?g|webp|gif|svg|avif|ico)$/i.test(active.filepath) &&
    previewFailed !== active.filepath;
  const navigate = (offset: number) => {
    const file = visibleFiles[activeIndex + offset];
    if (file) setSelected(file.filepath);
  };
  const activeCommit = commits.find((entry) => entry.hash === commitSha);
  const sectionId = scope === 'commit' ? `commit:${commitSha}` : scope === 'branch' ? `branch:${repository?.baseRef || 'HEAD'}` : scope;
  const sectionTitle =
    scope === 'commit'
      ? `Commit ${activeCommit?.shortHash || commitSha.slice(0, 7)}`
      : labels[scope];
  const fileCommentCount = active
    ? queuedComments.filter((item) => workspacePathKey(item.filePath) === workspacePathKey(active.filepath)).length
    : 0;

  return (
    <div className="eterx-workspace-review-view">
      <div className="eterx-workspace-file-toolbar">
        <WorkspaceMenu
          label="Review scope"
          trigger={
            <>
              <span>{labels[scope]}</span>
              <ChevronDown size={13} />
            </>
          }
        >
          {(Object.keys(labels) as Scope[]).map((value) => (
            <button
              role="menuitemradio"
              aria-checked={scope === value}
              key={value}
              onClick={() => {
                setScope(value);
                setSelected('');
                setError('');
              }}
            >
              <span>{labels[value]}</span>
              {scope === value && <Check size={13} />}
            </button>
          ))}
          {!workspacePath && api?.selectFolder && (
            <>
              <hr />
              <button
                role="menuitem"
                onClick={() => {
                  void api
                    .selectFolder()
                    .then((path: string | null) => {
                      if (path) {
                        onAddFolder(path);
                        setSelected('');
                        setScope('working');
                      }
                    })
                    .catch((err: Error) => setError(err.message || String(err)));
                }}
              >
                <Folder size={15} />
                <span>Add folder to this chat…</span>
              </button>
            </>
          )}
        </WorkspaceMenu>

        <span className="eterx-workspace-review-count">
          {visibleFiles.length} {visibleFiles.length === 1 ? 'file' : 'files'}
          {hiddenTestCount > 0 ? ` · ${hiddenTestCount} tests hidden` : ''}
        </span>
        {(loading || diffLoading || commitsLoading) && (
          <Loader2 size={13} className="animate-spin" aria-label="Updating changes" />
        )}

        <WorkspaceMenu label="Review options" trigger={<MoreHorizontal size={16} />}>
          <p className="eterx-workspace-menu-heading">Layout</p>
          <button role="menuitemradio" aria-checked={!split} onClick={() => setSplit(false)}>
            <FileText size={15} />
            <span>Unified diff</span>
            {!split && <Check size={13} />}
          </button>
          <button role="menuitemradio" aria-checked={split} onClick={() => setSplit(true)}>
            <SquareSplitHorizontal size={15} />
            <span>Side by side</span>
            {split && <Check size={13} />}
          </button>
          <button role="menuitemcheckbox" aria-checked={wrap} onClick={() => setWrap((value) => !value)}>
            <WrapText size={15} />
            <span>Wrap long lines</span>
            {wrap && <Check size={13} />}
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={richPreview}
            onClick={() => setRichPreview((value) => !value)}
          >
            <Image size={15} />
            <span>Preview images</span>
            {richPreview && <Check size={13} />}
          </button>
          <hr />
          <p className="eterx-workspace-menu-heading">Change detail</p>
          <button
            role="menuitemcheckbox"
            aria-checked={wordDiffs}
            onClick={() => setWordDiffs((value) => !value)}
          >
            <Highlighter size={15} />
            <span>Highlight changed words</span>
            {wordDiffs && <Check size={13} />}
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={ignoreWhitespace}
            onClick={() => setIgnoreWhitespace((value) => !value)}
          >
            <EyeOff size={15} />
            <span>Ignore whitespace changes</span>
            {ignoreWhitespace && <Check size={13} />}
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={loadFull}
            onClick={() => setLoadFull((value) => !value)}
          >
            <FileText size={15} />
            <span>Include surrounding code</span>
            {loadFull && <Check size={13} />}
          </button>
          <hr />
          <p className="eterx-workspace-menu-heading">File list</p>
          <button
            role="menuitemcheckbox"
            aria-checked={hideTests}
            onClick={() => setHideTests((value) => !value)}
          >
            <FlaskConical size={15} />
            <span>Hide test files</span>
            {hideTests && <Check size={13} />}
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={compactFolders}
            onClick={() => setCompactFolders((value) => !value)}
          >
            <Folder size={15} />
            <span>Compact folder paths</span>
            {compactFolders && <Check size={13} />}
          </button>
          <button
            role="menuitemcheckbox"
            aria-checked={hideViewed}
            onClick={() => setHideViewed((value) => !value)}
          >
            <FileCheck size={15} />
            <span>Show only unviewed files</span>
            {hideViewed && <Check size={13} />}
          </button>
          <button role="menuitem" disabled={!viewed.length} onClick={() => setViewed([])}>
            <RotateCcw size={15} />
            <span>Reset viewed files</span>
          </button>
          <hr />
          <button
            role="menuitem"
            onClick={() => {
              setError('');
              setPreviewFailed('');
              setNonce((value) => value + 1);
            }}
          >
            <RefreshCw size={15} />
            <span>Refresh changes</span>
          </button>
        </WorkspaceMenu>

        <Tooltip text={expanded ? 'Collapse unchanged lines' : 'Expand unchanged lines'}>
          <button
            aria-label="Toggle unchanged lines"
            aria-pressed={expanded}
            onClick={() => {
              setExpanded((value) => !value);
              if (!expanded) setLoadFull(true);
            }}
          >
            {expanded ? <FoldVertical size={16} /> : <UnfoldVertical size={16} />}
          </button>
        </Tooltip>
        <Tooltip text={hideTests ? 'Show test files' : 'Hide test files'}>
          <button
            aria-label="Toggle test files"
            aria-pressed={hideTests}
            onClick={() => setHideTests((value) => !value)}
          >
            <FlaskConical size={16} />
          </button>
        </Tooltip>
        <Tooltip text={split ? 'Unified diff' : 'Split diff'}>
          <button aria-label="Toggle split diff" aria-pressed={split} onClick={() => setSplit((value) => !value)}>
            <SquareSplitHorizontal size={16} />
          </button>
        </Tooltip>
        <Tooltip text={showTree ? 'Hide changed files' : 'Show changed files'}>
          <button
            aria-label="Toggle changed files"
            aria-pressed={showTree}
            onClick={() => setShowTree((value) => !value)}
          >
            <Folders size={16} />
          </button>
        </Tooltip>
      </div>

      {scope !== 'chat' && scope !== 'commit' && repository && (
        <div className="eterx-workspace-review-branch">
          <GitBranch size={13} />
          <span>
            {(repository.projects?.length || 0) > 1
              ? repository.projects!.length + ' folders'
              : repository.branch}
          </span>
          {scope === 'branch' && (
            <WorkspaceMenu
              label="Compare with branch"
              trigger={
                <>
                  <span>
                    → {repository.projects?.length === 1 ? repository.baseRef : 'Compare branches'}
                  </span>
                  <ChevronDown size={12} />
                </>
              }
              onOpen={() => setBranchQuery('')}
            >
              <div className="eterx-workspace-search">
                <FileSearchCorner size={13} />
                <input
                  aria-label="Search comparison branches"
                  placeholder="Search branches…"
                  value={branchQuery}
                  onChange={(event) => setBranchQuery(event.target.value)}
                />
              </div>
              {repository.projects?.map((project) => (
                <div key={project.scopeRoot}>
                  {repository.projects!.length > 1 && (
                    <p className="eterx-workspace-menu-heading">{project.scopeRoot}</p>
                  )}
                  {[...new Set([project.baseRef, 'HEAD', ...(project.references || [])])]
                    .filter((ref) => ref.toLowerCase().includes(branchQuery.toLowerCase()))
                    .map((ref) => (
                      <button
                        role="menuitemradio"
                        aria-checked={project.baseRef === ref}
                        key={ref}
                        onClick={() => {
                          setBaseRefs((current) => ({ ...current, [project.scopeRoot]: ref }));
                          setSelected('');
                        }}
                      >
                        <GitBranch size={14} />
                        <span>{ref}</span>
                        {project.baseRef === ref && <Check size={13} />}
                      </button>
                    ))}
                </div>
              ))}
            </WorkspaceMenu>
          )}
          <span className="eterx-workspace-review-totals">
            <span className="eterx-workspace-diff-added">+{totals.added}</span>
            <span className="eterx-workspace-diff-removed">−{totals.removed}</span>
          </span>
        </div>
      )}

      {scope === 'commit' && (
        <div className="eterx-workspace-review-branch">
          <GitCommitHorizontal size={13} />
          <WorkspaceMenu
            label="Select commit"
            trigger={
              <>
                <span className="truncate max-w-[220px]">
                  {activeCommit
                    ? `${activeCommit.shortHash} · ${activeCommit.subject}`
                    : commitsLoading
                      ? 'Loading commits…'
                      : 'Choose commit'}
                </span>
                <ChevronDown size={12} />
              </>
            }
            onOpen={() => setCommitQuery('')}
          >
            <div className="eterx-workspace-search">
              <FileSearchCorner size={13} />
              <input
                aria-label="Search commits"
                placeholder="Search commits…"
                value={commitQuery}
                onChange={(event) => setCommitQuery(event.target.value)}
              />
            </div>
            {commits
              .filter((entry) =>
                `${entry.shortHash} ${entry.subject} ${entry.author}`
                  .toLowerCase()
                  .includes(commitQuery.toLowerCase()),
              )
              .map((entry) => (
                <button
                  role="menuitemradio"
                  aria-checked={commitSha === entry.hash}
                  key={entry.hash}
                  onClick={() => {
                    setCommitSha(entry.hash);
                    setSelected('');
                  }}
                >
                  <GitCommitHorizontal size={14} />
                  <span className="truncate">
                    <strong>{entry.shortHash}</strong> {entry.subject}
                  </span>
                  {commitSha === entry.hash && <Check size={13} />}
                </button>
              ))}
            {!commits.length && !commitsLoading && (
              <p className="eterx-workspace-tree-status">No commits available.</p>
            )}
          </WorkspaceMenu>
          <span className="eterx-workspace-review-totals">
            <span className="eterx-workspace-diff-added">+{totals.added}</span>
            <span className="eterx-workspace-diff-removed">−{totals.removed}</span>
          </span>
        </div>
      )}

      {error && (
        <div className="eterx-workspace-inline-error" role="alert">
          {error}
          <button
            onClick={() => {
              setError('');
              setNonce((value) => value + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}
      {rootError && (
        <div className="eterx-workspace-inline-error" role="alert">
          {rootError}
        </div>
      )}
      {!!repository?.warnings?.length && (
        <details className="eterx-workspace-review-warnings">
          <summary>
            {repository.warnings.length}{' '}
            {repository.warnings.length === 1 ? 'folder unavailable' : 'folders unavailable'}
          </summary>
          {repository.warnings.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </details>
      )}

      <div className="eterx-workspace-review-body">
        <div className="eterx-workspace-diff-document">
          {active && (
            <div className="eterx-workspace-file-toolbar eterx-workspace-review-file-heading">
              <Tooltip text="All changed files">
                <button aria-label="Back to changed files" onClick={() => setSelected('')}>
                  <ArrowLeft size={15} />
                </button>
              </Tooltip>
              <WorkspaceFileIcon path={active.filepath} folder={active.directory} />
              <span className="eterx-workspace-breadcrumb">
                <strong>{active.filename}</strong>
              </span>
              {fileCommentCount > 0 && (
                <span className="eterx-review-comment-badge" title="Queued review comments for composer">
                  <MessageSquarePlus size={12} />
                  {fileCommentCount}
                </span>
              )}
              {activeCounts && ((activeCounts.added ?? 0) > 0 || (activeCounts.removed ?? 0) > 0) && (
                <span className="eterx-workspace-review-file-counts">
                  <span className="eterx-workspace-diff-added">+{activeCounts.added ?? 0}</span>
                  <span className="eterx-workspace-diff-removed">−{activeCounts.removed ?? 0}</span>
                </span>
              )}
              <Tooltip text={copied === active.filepath ? 'Copied' : 'Copy path'}>
                <button aria-label="Copy file path" onClick={() => void copyPath(active)}>
                  {copied === active.filepath ? <Check size={14} /> : <Copy size={14} />}
                </button>
              </Tooltip>
              <Tooltip text="Open in Files">
                <button
                  aria-label="Open in Files"
                  onClick={() => (active.directory ? onOpenFile('', active.filepath) : onOpenFile(active.filepath))}
                >
                  <FileCodeCorner size={15} />
                </button>
              </Tooltip>
              <Tooltip
                text={viewed.includes(workspacePathKey(active.filepath)) ? 'Mark as unviewed' : 'Mark as viewed'}
              >
                <button
                  aria-label="Mark file as viewed"
                  aria-pressed={viewed.includes(workspacePathKey(active.filepath))}
                  onClick={() => toggleViewed(active)}
                >
                  <Check size={15} />
                </button>
              </Tooltip>
            </div>
          )}

          {active && (
            <div className="eterx-workspace-review-navigation">
              <span>{reviewDisplayPath(active.filepath, roots)}</span>
              <span className="eterx-review-comment-hint">Select lines to comment for chat</span>
              <button
                aria-label="Previous changed file"
                disabled={activeIndex <= 0}
                onClick={() => navigate(-1)}
              >
                <ChevronLeft size={14} />
              </button>
              <small>
                {activeIndex >= 0 ? activeIndex + 1 : '–'} / {visibleFiles.length}
              </small>
              <button
                aria-label="Next changed file"
                disabled={activeIndex < 0 || activeIndex >= visibleFiles.length - 1}
                onClick={() => navigate(1)}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}

          <div
            ref={scroll}
            className="eterx-workspace-diff-scroll eterx-scrollbar"
            tabIndex={0}
            role="region"
            aria-label="File changes"
            data-split={split}
            data-wrap={wrap}
          >
            {!active && !!changed.length && (
              <div className="eterx-workspace-review-overview">
                <div className="eterx-workspace-review-overview-heading">
                  <strong>Changed files</strong>
                  <span>
                    {changed.filter((file) => viewed.includes(workspacePathKey(file.filepath))).length} /{' '}
                    {changed.length} viewed
                  </span>
                </div>
                {!showTree && (
                  <div className="eterx-workspace-search">
                    <FileSearchCorner size={14} />
                    <input
                      aria-label="Filter changes"
                      placeholder="Filter files…"
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                    />
                  </div>
                )}
                {visibleFiles.map((file) => {
                  const count = counts(file);
                  const done = viewed.includes(workspacePathKey(file.filepath));
                  return (
                    <div className="eterx-workspace-review-overview-row" key={file.filepath} data-viewed={done}>
                      <button
                        className="eterx-workspace-review-overview-open"
                        aria-label={'Review ' + file.filepath}
                        onClick={() => setSelected(file.filepath)}
                      >
                        <WorkspaceFileIcon path={file.filepath} folder={file.directory} />
                        <span>{reviewDisplayPath(file.filepath, roots)}</span>
                        {count.added != null && (
                          <small className="eterx-workspace-diff-added">+{count.added}</small>
                        )}
                        {count.removed != null && (
                          <small className="eterx-workspace-diff-removed">−{count.removed}</small>
                        )}
                        {file.status && <small className="eterx-workspace-review-status">{file.status}</small>}
                      </button>
                      <Tooltip text={done ? 'Mark as unviewed' : 'Mark as viewed'}>
                        <button
                          className="eterx-workspace-review-viewed"
                          aria-label={(done ? 'Mark as unviewed: ' : 'Mark as viewed: ') + file.filename}
                          aria-pressed={done}
                          onClick={() => toggleViewed(file)}
                        >
                          <Check size={14} />
                        </button>
                      </Tooltip>
                    </div>
                  );
                })}
                {!visibleFiles.length && (
                  <p className="eterx-workspace-tree-status">
                    {hideViewed && viewed.length
                      ? 'No unviewed files match this filter.'
                      : hideTests && hiddenTestCount
                        ? 'Only test files changed. Toggle tests to view them.'
                        : 'No matching files.'}
                  </p>
                )}
              </div>
            )}

            {active && imagePreview && (
              <WorkspaceImagePreview
                key={active.filepath}
                path={active.filepath}
                revision={`${active.updatedAt || 0}-${nonce}`}
                label="Current file"
                onError={() => setPreviewFailed(active.filepath)}
              />
            )}

            {active && !imagePreview && activeDiffEntries.length > 0 && (
              <AnnotatableDiffView
                owner={owner}
                codeViewKey={`${sectionId}:${active.filepath}:${resolvedTheme}`}
                files={activeDiffEntries}
                sectionId={sectionId}
                sectionTitle={sectionTitle}
                options={{
                  theme: DIFF_THEME_NAMES[resolvedTheme],
                  themeType: resolvedTheme,
                  preferredHighlighter: PREFERRED_HIGHLIGHTER,
                  diffStyle: split ? 'split' : 'unified',
                  overflow: wrap ? 'wrap' : 'scroll',
                  expandUnchanged: expanded,
                  lineDiffType: wordDiffs ? 'word-alt' : 'none',
                  disableFileHeader: false,
                  diffIndicators: 'bars',
                  hunkSeparators: 'line-info',
                  stickyHeaders: true,
                  parseDiffOptions: ignoreWhitespace ? { ignoreWhitespace: true } : undefined,
                }}
                onFileCollapsedChange={(fileKey, collapsed) => {
                  setCollapsedFiles((current) => {
                    const has = current.includes(fileKey);
                    if (collapsed && !has) return [...current, fileKey];
                    if (!collapsed && has) return current.filter((item) => item !== fileKey);
                    return current;
                  });
                }}
              />
            )}

            {(!changed.length || (active && !imagePreview && !activeDiffEntries.length)) && (
              <div className="eterx-workspace-empty">
                {rootsLoading || loading || diffLoading || commitsLoading ? (
                  <>
                    <Loader2 size={21} className="animate-spin" />
                    <p>Reading changes…</p>
                  </>
                ) : (
                  <>
                    <FileCodeCorner size={30} strokeWidth={1.5} />
                    <h3>{active ? 'No text diff' : 'No changes to show'}</h3>
                    <p>
                      {currentDiff?.notice ||
                        (active
                          ? 'Open this file in Files to see its contents.'
                          : scope === 'chat'
                            ? 'Completed edits from this conversation appear here.'
                            : scope === 'commit'
                              ? 'Pick a commit above to inspect its changes.'
                              : roots.length
                                ? 'No changes in these folders for this comparison.'
                                : 'Select a workspace or use files in this chat to start reviewing.')}
                    </p>
                  </>
                )}
              </div>
            )}

            {(currentDiff?.truncated || repository?.truncated) && (
              <p className="eterx-workspace-tree-status">
                Some content is omitted from this preview. Open Files for the complete file.
              </p>
            )}
          </div>
        </div>

        {showTree && (
          <WorkspaceTreePane owner={owner} tabId={tab.id} width={tab.treeWidth}>
            <div className="eterx-workspace-search">
              <FileSearchCorner size={14} />
              <input
                aria-label="Filter changed files"
                placeholder="Filter files…"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </div>
            <div className="eterx-workspace-tree-scroll eterx-scrollbar">
              <WorkspaceReviewTree
                files={visibleFiles}
                roots={roots}
                selected={active?.filepath}
                viewed={viewed}
                compact={compactFolders}
                onSelect={setSelected}
              />
              {!visibleFiles.length && (
                <p className="eterx-workspace-tree-status">
                  {loading ? 'Reading changes…' : filter ? 'No matching files' : 'No changed files'}
                </p>
              )}
            </div>
          </WorkspaceTreePane>
        )}
      </div>
    </div>
  );
}
