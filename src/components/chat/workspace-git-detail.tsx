'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle, Archive, ArrowLeft, Check, ChevronLeft, ChevronRight, CodeXml, Copy, FileDiff,
  GitBranch, GitCommitHorizontal, Highlighter, Loader2, MoreHorizontal, RefreshCw,
  RotateCcw, Square, TerminalSquare, WrapText,
} from 'lucide-react';
import { diffLineNumber, diffLineNumberTitle } from '../../lib/diff-line-numbers';
import { readGit } from '../../lib/git/client';
import { gitPatchLines, parseGitPatch, type GitPatchFile } from '../../lib/git/patch';
import type { GitCommit, GitDiff, GitStash } from '../../lib/git/types';
import { Tooltip } from '../ui/tooltip';
import { diffWordRanges, HighlightedDiffCode, useDiffSyntax } from './diff-syntax';
import { DevActionMenu, PullFilePicker, type DevActionMenuItem } from './workspace-development/dev-controls';
import { GitPaneSkeleton } from './workspace-development/skeletons';
import { WorkspaceFileIcon } from './workspace-file-icon';

export type GitSelection =
  | { kind: 'file'; path: string; staged: boolean }
  | ({ kind: 'commit' } & GitCommit)
  | ({ kind: 'stash' } & GitStash);

export type GitReviewProgress = { path: string; viewed: ReadonlySet<string>; total: number };
const emptyProgress: GitReviewProgress = { path: '', viewed: new Set(), total: 0 };
type DiffSettings = { wrap: boolean; wordDiffs: boolean };

export function GitDetailHeader({ backLabel, onBack, children }: {
  backLabel: string; onBack: () => void; children: ReactNode;
}) {
  return <header className="eterx-git-detail-header">
    <button type="button" className="eterx-git-back" aria-label={'Back to ' + backLabel} onClick={onBack}>
      <ArrowLeft size={17} aria-hidden="true" /><span>{backLabel}</span>
    </button>
    {children}
  </header>;
}

function ChangeCounts({ added, removed }: { added: number; removed: number }) {
  return <span className="eterx-git-file-stats" aria-label={added + ' additions, ' + removed + ' deletions'}>
    <span className="is-added">+{added}</span><span className="is-removed">−{removed}</span>
  </span>;
}

const ROW_BATCH = 800;

function PatchLines({ file, wordDiffs }: { file: GitPatchFile; wordDiffs: boolean }) {
  const [limit, setLimit] = useState(ROW_BATCH);
  const lines = useMemo(() => gitPatchLines(file.patch), [file.patch]);
  const visible = useMemo(() => lines.slice(0, limit), [lines, limit]);
  const syntax = useDiffSyntax(visible, file.path);
  const changes = useMemo(() => wordDiffs ? diffWordRanges(visible) : undefined, [visible, wordDiffs]);
  return <>
    {file.previousPath && <p className="eterx-git-note">{file.status} from <code>{file.previousPath}</code></p>}
    {file.metadata && <p className="eterx-git-note">{file.metadata}</p>}
    {lines.length ? <div className="eterx-git-code-scroll eterx-scrollbar">
      <div className="eterx-git-code">
        {visible.map((line, index) => line.isGap
          ? <div className="eterx-git-hunk" key={index}>{line.content}</div>
          : <div className="eterx-git-code-line" key={index} data-kind={line.type}>
            <span title={diffLineNumberTitle(line, 'old')}>{diffLineNumber(line, 'old')}</span>
            <span title={diffLineNumberTitle(line, 'new')}>{diffLineNumber(line, 'new')}</span>
            <b aria-hidden="true">{line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' '}</b>
            <code><HighlightedDiffCode line={line} tokens={syntax?.get(line)} range={changes?.get(line)} /></code>
          </div>)}
      </div>
    </div> : <div className="eterx-git-placeholder">
      <FileDiff size={23} /><p>{file.binary ? 'Binary file. No text diff is available.' : 'No lines changed in this file.'}</p>
    </div>}
    {lines.length > limit && <button type="button" className="eterx-git-load-more" onClick={() => setLimit(value => value + ROW_BATCH)}>
      Show more lines ({lines.length - limit} remaining)
    </button>}
  </>;
}

function RevisionHeading({ selection, message }: {
  selection: Exclude<GitSelection, { kind: 'file' }>; message: string;
}) {
  const date = new Date(selection.date);
  const body = message.split('\n').slice(1).join('\n').trim();
  const commit = selection.kind === 'commit';
  return <>
    <h2>{selection.subject || (commit ? 'Untitled commit' : 'Saved changes')}</h2>
    <div className="eterx-git-byline">
      {commit ? <><GitCommitHorizontal size={17} /><strong>{selection.author}</strong></> : <><Archive size={15} /><code>{selection.ref}</code></>}
      {Number.isFinite(date.getTime()) && <time dateTime={selection.date}>{date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>}
    </div>
    {commit && selection.refs && <div className="eterx-git-refs"><GitBranch size={13} />{selection.refs}</div>}
    {commit && body && <details className="eterx-git-message">
      <summary>Commit message</summary><pre>{body}</pre>
    </details>}
  </>;
}

type GitDiffReaderProps = {
  root: string;
  selection: GitSelection;
  active: boolean;
  refreshKey: string;
  settings: DiffSettings;
  onSettings: (settings: DiffSettings) => void;
  progress?: GitReviewProgress;
  onProgress?: (progress: GitReviewProgress) => void;
  locked: boolean;
  fileStatus?: string;
  onChangeFileSide?: (staged: boolean) => void;
  onBack: () => void;
  onTerminal: () => void;
  onCopy: (text: string, label: string) => void;
  onDiscard?: (token: string) => void;
  menuItems: DevActionMenuItem[];
  actions?: ReactNode;
  notices: ReactNode;
};

// The parent keys this reader by repository and selection. Background status
// reads may update a working copy, but must never replace a different patch.
export function GitDiffReader({
  root, selection, active, refreshKey, locked, fileStatus, onChangeFileSide, onBack, onTerminal,
  onCopy, onDiscard, menuItems, actions, notices, settings, onSettings, progress, onProgress,
}: GitDiffReaderProps) {
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [raw, setRaw] = useState(false);
  const { wrap, wordDiffs } = settings;
  const [localProgress, setLocalProgress] = useState(emptyProgress);
  const { path: selectedPath, viewed } = progress ?? localProgress;
  const updateProgress = onProgress ?? setLocalProgress;
  const scroller = useRef<HTMLDivElement>(null);
  const fileStart = useRef<HTMLDivElement>(null);
  const localPath = selection.kind === 'file' ? selection.path : '';
  const backLabel = selection.kind === 'file' ? 'Changes' : selection.kind === 'commit' ? 'History' : 'Stashes';

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const options: Record<string, string> = selection.kind === 'file'
      ? { path: selection.path, staged: String(selection.staged) }
      : { hash: selection.hash };
    void readGit<GitDiff>(root, selection.kind === 'file' ? 'diff' : selection.kind, options, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setDiff(data);
      }).catch(reason => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [active, root, selection, refreshKey, retry]);

  const patch = useMemo(() => parseGitPatch(diff?.text || '', localPath, diff?.truncated), [diff?.text, localPath, diff?.truncated]);
  const { files, combined } = patch;
  const index = Math.max(0, files.findIndex(file => file.path === selectedPath));
  const file = files[index];
  const many = files.length > 1;
  const originalOnly = combined || patch.duplicatePaths || (!file && !!diff?.text && !patch.message);
  const showRaw = originalOnly || raw;
  const copyPath = localPath || (!showRaw ? file?.path : '');
  const selectFile = (path: string) => {
    if (!path || path === file?.path) return;
    // A long file can leave the scroll position below the next file's end.
    // Keep the selector in place when already scrolled past the summary.
    const container = scroller.current;
    if (container && fileStart.current) container.scrollTop = Math.min(container.scrollTop, fileStart.current.offsetTop);
    updateProgress({ path, viewed, total: files.length });
  };
  const toggleViewed = (path: string) => {
    const next = new Set(viewed);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    updateProgress({ path, viewed: next, total: files.length });
  };
  const canDiscard = !!onDiscard && !!diff?.token && !!diff.text && !/^Binary files /m.test(diff.text);
  const items: DevActionMenuItem[] = [
    ...menuItems,
    ...(copyPath ? [{
      id: 'path', label: 'Copy file path', icon: <Copy size={14} />,
      onSelect: () => onCopy(copyPath, 'File path'),
    }] : []),
    {
      id: 'words', label: wordDiffs ? 'Hide word highlights' : 'Show word highlights', icon: <Highlighter size={14} />,
      disabled: showRaw || !file?.patch, onSelect: () => onSettings({ ...settings, wordDiffs: !wordDiffs }),
    },
    {
      id: 'patch', label: diff?.truncated ? 'Copy partial Git output' : 'Copy Git output', icon: <CodeXml size={14} />,
      disabled: !diff?.text, onSelect: () => { if (diff?.text) onCopy(diff.text, 'Git output'); },
    },
    {
      id: 'refresh', label: 'Reload diff', icon: <RefreshCw size={14} />, disabled: loading,
      onSelect: () => setRetry(value => value + 1),
    },
    { id: 'terminal', label: 'Open repository terminal', icon: <TerminalSquare size={14} />, onSelect: onTerminal },
    ...(canDiscard ? [{
      id: 'discard', label: 'Discard unstaged changes…', icon: <RotateCcw size={14} />, danger: true,
      disabled: locked || loading || !!error, separatorBefore: true,
      onSelect: () => { if (diff?.token) onDiscard?.(diff.token); },
    }] : []),
  ];

  return <section className="eterx-git-detail" aria-label={selection.kind === 'file' ? 'File changes' : selection.kind === 'commit' ? 'Commit details' : 'Stash details'}
    onKeyDown={event => {
      if (!many || showRaw || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
      if ((event.target as HTMLElement).closest('input, textarea, [role="menu"], [role="listbox"]')) return;
      if (event.key === 'j' || event.key === 'k') {
        event.preventDefault();
        const next = files[index + (event.key === 'j' ? 1 : -1)];
        if (next) selectFile(next.path);
      }
    }}>
    <GitDetailHeader backLabel={backLabel} onBack={onBack}>
      {selection.kind === 'file'
        ? <span className="eterx-git-detail-scope">{selection.staged ? 'Staged' : 'Working tree'}</span>
        : <button type="button" className="eterx-git-hash" aria-label={selection.kind === 'commit' ? 'Copy full commit ID' : 'Copy stash ID'}
          title={selection.hash} onClick={() => onCopy(selection.hash, selection.kind === 'commit' ? 'Commit ID' : 'Stash ID')}>
          <code>{selection.kind === 'commit' ? selection.shortHash : selection.hash.slice(0, 8)}</code><Copy size={13} />
        </button>}
      <span className="eterx-git-spacer" />
      {loading && diff && <Loader2 size={14} className="animate-spin" aria-label="Refreshing diff" />}
      <Tooltip text="Wrap lines" showOnFocus>
        <button type="button" className="eterx-git-icon-button" aria-pressed={wrap} aria-label="Wrap lines"
          onClick={() => onSettings({ ...settings, wrap: !wrap })}><WrapText size={16} /></button>
      </Tooltip>
      <Tooltip text={showRaw ? 'Show formatted diff' : 'Show raw Git output'} showOnFocus>
        <button type="button" className="eterx-git-icon-button" aria-label="Raw Git output" aria-pressed={showRaw}
          disabled={!diff?.text || originalOnly} onClick={() => { setRaw(value => !value); scroller.current?.scrollTo(0, 0); }}><CodeXml size={16} /></button>
      </Tooltip>
      <DevActionMenu active={active} items={items} label="More diff actions" trigger={<MoreHorizontal size={17} />} />
    </GitDetailHeader>
    {notices}
    {error && <div className="eterx-git-notice is-error" role="alert">
      <AlertCircle size={16} /><span>{diff ? 'Showing the last loaded diff. ' : ''}{error}</span>
      <button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button>
    </div>}
    <div ref={scroller} className="eterx-git-reader eterx-scrollbar" data-wrap={wrap} role="region" aria-label="Changes" tabIndex={0}>
      <div className="eterx-git-summary">
        {selection.kind === 'file' ? <>
          <h2 className="eterx-git-file-title"><WorkspaceFileIcon path={selection.path} size={20} />{selection.path.split('/').pop()}</h2>
          {selection.path.includes('/') && <p className="eterx-git-full-path">{selection.path}</p>}
          {onChangeFileSide && <div className="eterx-git-file-side" role="group" aria-label="Changes to show">
            <button type="button" aria-pressed={!selection.staged} disabled={locked} onClick={() => onChangeFileSide(false)}>Unstaged</button>
            <button type="button" aria-pressed={selection.staged} disabled={locked} onClick={() => onChangeFileSide(true)}>Staged</button>
          </div>}
        </> : <RevisionHeading selection={selection} message={patch.message} />}
        <div className="eterx-git-summary-line">
          <div className="eterx-git-summary-counts">
            {selection.kind === 'file' ? <strong>{fileStatus}</strong> : !!files.length &&
              <strong>{files.length} {files.length === 1 ? 'file' : 'files'} {diff?.truncated ? 'in preview' : 'changed'}</strong>}
            {file && !combined && !diff?.truncated && (patch.additions > 0 || patch.deletions > 0) &&
              <ChangeCounts added={patch.additions} removed={patch.deletions} />}
            {many && !showRaw && <span>{viewed.size} of {files.length} viewed</span>}
          </div>
          {actions && <div className="eterx-git-detail-actions">{actions}</div>}
        </div>
      </div>
      {diff?.notice && <p className="eterx-git-note">{diff.notice}</p>}
      {diff?.truncated && <div className="eterx-git-notice is-warning"><AlertCircle size={15} />
        <span>Partial preview. Large patches are limited to 240 KB.</span><button type="button" onClick={onTerminal}>Open Terminal</button>
      </div>}
      {(combined || patch.duplicatePaths) && <p className="eterx-git-note">{combined ? 'Combined diff' : 'Multiple patches for one path'} shown in the original Git format.</p>}
      {loading && !diff ? <GitPaneSkeleton mode="diff" label="Loading diff…" />
        : !diff ? null
        : showRaw && diff.text ? <pre className="eterx-git-raw eterx-scrollbar">{diff.text}</pre>
        : file ? <>
          {many && <div ref={fileStart} />}
          {many && <div className="eterx-git-patch-nav">
            <PullFilePicker items={files} value={file.path} active={active} viewed={viewed} onSelect={selectFile} />
            <button type="button" className="eterx-git-icon-button" aria-label="Previous file" aria-keyshortcuts="k" title="Previous file (K)"
              disabled={!index} onClick={() => selectFile(files[index - 1].path)}><ChevronLeft size={16} /></button>
            <button type="button" className="eterx-git-icon-button" aria-label="Next file" aria-keyshortcuts="j" title="Next file (J)"
              disabled={index === files.length - 1} onClick={() => selectFile(files[index + 1].path)}><ChevronRight size={16} /></button>
          </div>}
          {selection.kind !== 'file' && <div className="eterx-git-patch-heading">
            <WorkspaceFileIcon path={file.path} size={16} />
            <code>{file.path}</code>
            <button type="button" className="eterx-git-icon-button" aria-label="Copy file path" onClick={() => onCopy(file.path, 'File path')}><Copy size={13} /></button>
            <span className="eterx-git-patch-status">{file.status}</span>
            {many && !file.binary && !file.incomplete && <ChangeCounts added={file.additions} removed={file.deletions} />}
            {many && <button type="button" className="eterx-git-viewed" aria-pressed={viewed.has(file.path)}
              disabled={file.incomplete} title={file.incomplete ? 'Only part of this file is loaded' : 'Mark this file as viewed'}
              onClick={() => toggleViewed(file.path)}>
              {viewed.has(file.path) ? <Check size={14} /> : <Square size={13} />}Viewed
            </button>}
          </div>}
          <PatchLines key={file.path} file={file} wordDiffs={wordDiffs} />
        </> : !diff.notice && <div className="eterx-git-placeholder"><FileDiff size={24} /><p>No text changes in this selection.</p></div>}
    </div>
  </section>;
}
