'use client';

import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, FileDiff, MessageSquarePlus } from 'lucide-react';
import { useDevelopmentRead } from '../../../lib/development/client';
import type { DevelopmentContext, DevelopmentScope, DiffLocation, ItemComment, ItemPage, PullFile, PullMutation, PullRequest } from '../../../lib/development/types';
import { PullFilePicker } from './dev-controls';
import { dateText, ItemMarkdown, ReadError, useConfirmedAction } from './shared';
import { PullDiffSkeleton } from './skeletons';

type PatchLine = { kind: 'header' | 'context' | 'added' | 'removed'; text: string; left?: number; right?: number };
const MAX_RENDERED_LINES = 1500;

function splitPatch(patch: string): PatchLine[] {
  let left = 0;
  let right = 0;
  let inHunk = false;
  return patch.split(/\r?\n/).filter((text, index, lines) => text || index < lines.length - 1).map(text => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) { [left, right] = [Number(header[1]), Number(header[2])]; inHunk = true; return { kind: 'header', text }; }
    if (!inHunk || text.startsWith('\\')) return { kind: 'header', text };
    if (text.startsWith('+')) return { kind: 'added', text, right: right++ };
    if (text.startsWith('-')) return { kind: 'removed', text, left: left++ };
    return { kind: 'context', text, left: left++, right: right++ };
  });
}

export function PullDiff({ scope, context, pull, comments, active, version, onPosted }: {
  scope: DevelopmentScope; context: DevelopmentContext; pull: PullRequest; comments: ItemComment[];
  active: boolean; version: number; onPosted: (message: string) => void;
}) {
  const [pages, setPages] = useState(['']);
  const [file, setFile] = useState('');
  const result = useDevelopmentRead<ItemPage<PullFile>>(scope, pull.headSha ? {
    action: 'pull-files', id: pull.id, head: pull.headSha, targetKey: context.target.key, cursor: pages.at(-1) || '', revision: String(version),
  } : null, active);
  const selected = result.data?.items.find(item => item.path === file) || result.data?.items[0];
  return <>
    {result.loading && !result.data && <PullDiffSkeleton label="Loading changed files…" />}
    {result.error && <ReadError retry={result.refresh}>{result.error}</ReadError>}
    {!pull.headSha && <ReadError>The provider hasn’t reported a revision for this request.</ReadError>}
    {result.data?.items.length === 0 && <div className="eterx-dev-empty"><FileDiff size={25} /><strong>No changed files</strong></div>}
    {!!result.data?.items.length && <div className="eterx-dev-file-picker">
      <PullFilePicker
        items={result.data.items}
        value={selected?.path || ''}
        active={active}
        onSelect={setFile}
      />
      {(pages.length > 1 || result.data.next) && <div className="eterx-dev-pager">
        <button type="button" disabled={pages.length === 1 || result.loading} onClick={() => { setPages(value => value.slice(0, -1)); setFile(''); }} aria-label="Previous page of files"><ChevronLeft size={15} /></button>
        <span>Page {pages.length}</span>
        <button type="button" disabled={!result.data.next || result.loading} onClick={() => {
          const next = result.data?.next;
          if (next) { setPages(value => [...value, next]); setFile(''); }
        }} aria-label="Next page of files"><ChevronRight size={15} /></button>
      </div>}
    </div>}
    {selected && <FilePatch key={pull.headSha + ':' + selected.path} file={selected} scope={scope} context={context}
      pull={pull} comments={comments.filter(item => item.location?.path === selected.path)} onPosted={onPosted} />}
  </>;
}

function FilePatch({ file, scope, context, pull, comments, onPosted }: {
  file: PullFile; scope: DevelopmentScope; context: DevelopmentContext; pull: PullRequest; comments: ItemComment[]; onPosted: (message: string) => void;
}) {
  const lines = useMemo(() => splitPatch(file.patch), [file.patch]);
  const [location, setLocation] = useState<DiffLocation>();
  const [body, setBody] = useState('');
  const action = useConfirmedAction<PullMutation>(scope, context, result => { setBody(''); setLocation(undefined); onPosted(result.message); });
  const selectLine = (line: PatchLine, side: 'left' | 'right') => {
    const number = side === 'left' ? line.left : line.right;
    const opposite = side === 'left' ? line.right : line.left;
    if (number) setLocation({ path: file.path, previousPath: file.previousPath, line: number, side, contextLine: opposite });
  };
  const counts = new Map<string, number>();
  for (const comment of comments) {
    if (!comment.location) continue;
    const key = comment.location.side + ':' + comment.location.line;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const lineButton = (line: PatchLine, side: 'left' | 'right') => {
    const number = side === 'left' ? line.left : line.right;
    if (!number) return <span />;
    if (side === 'left' && line.kind === 'context') return <span>{number}</span>;
    const total = counts.get(side + ':' + number) || 0;
    return <button type="button" aria-label={`Comment on ${side === 'left' ? 'old' : 'new'} line ${number}${total ? `, ${total} existing comments` : ''}`}
      data-has-comment={total > 0} disabled={Boolean(action.prompt)} aria-pressed={location?.side === side && location.line === number}
      onClick={() => selectLine(line, side)}>{number}</button>;
  };
  return <section className="eterx-dev-diff" aria-label={`Diff for ${file.path}`}>
    <header className="eterx-dev-diff-heading"><FileDiff size={14} /><code title={file.path}>{file.path}</code><span>{file.status}</span>
      <small className="is-added">+{file.additions}</small><small className="is-removed">−{file.deletions}</small>
    </header>
    {file.previousPath !== file.path && <p className="eterx-dev-meta">Renamed from {file.previousPath}</p>}
    {!file.patch && <p className="eterx-dev-meta">The provider didn’t return a text diff for this file.</p>}
    {file.patch && <p className="eterx-dev-meta">Select a line number to comment.</p>}
    {(file.truncated || lines.length > MAX_RENDERED_LINES) && <p className="eterx-dev-meta">Open the request on the provider to see the full diff.</p>}
    {!!file.patch && <div className="eterx-dev-patch" role="region" aria-label="Unified diff" tabIndex={0}>
      {lines.slice(0, MAX_RENDERED_LINES).map((line, index) => <div className={`eterx-dev-patch-line is-${line.kind}`} key={index}>
        {lineButton(line, 'left')}{lineButton(line, 'right')}<code>{line.text}</code>
      </div>)}
    </div>}
    {location && <div className="eterx-dev-line-comment">
      <form className="eterx-dev-form" onSubmit={event => {
        event.preventDefault();
        if (body.trim()) action.ask({
          title: `Post line comment on ${pull.label}?`, text: `${file.path} · ${location.side === 'left' ? 'old' : 'new'} line ${location.line}\n\n${body.trim()}`,
          input: { action: 'comment-pull-line', id: pull.id, expectedHead: pull.headSha, expectedBase: pull.base, location, body: body.trim() },
        });
      }}>
        <label>{location.side === 'left' ? 'Old' : 'New'} line {location.line}<textarea value={body} onChange={event => setBody(event.target.value)}
          rows={3} maxLength={30_000} disabled={Boolean(action.prompt)} placeholder="Write a line comment…" /></label>
        <div className="eterx-dev-actions">
          <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} onClick={() => { setLocation(undefined); setBody(''); }}>Cancel</button>
          <button type="submit" className="eterx-git-button" disabled={!body.trim() || Boolean(action.prompt)}><MessageSquarePlus size={14} />Review comment</button>
        </div>
      </form>
      {action.prompt}
      {action.error && <ReadError>{action.error}</ReadError>}
    </div>}
    {!!comments.length && <div className="eterx-dev-comments">{comments.map(comment => <article key={comment.id}>
      <header><strong>{comment.author || 'Unknown author'}</strong><small>{comment.location?.side === 'left' ? 'Old' : 'New'} line {comment.location?.line}</small><time>{dateText(comment.createdAt)}</time></header>
      <ItemMarkdown>{comment.body}</ItemMarkdown>
    </article>)}</div>}
  </section>;
}
