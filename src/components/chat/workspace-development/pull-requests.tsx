'use client';

import { useEffect, useState } from 'react';
import { ArrowRight, Ban, CircleDot, FileDiff, GitBranch, GitMerge, GitPullRequest, MessageSquare, MoreHorizontal, Pencil, RefreshCw, RotateCcw, ScanLine, ShieldCheck } from 'lucide-react';
import { useDevelopmentRead } from '../../../lib/development/client';
import { refreshDevelopmentLink, setPullWatch, useDevelopmentLinks, type DevelopmentLink } from '../../../lib/development/links';
import { openWorkspaceDevelopment } from '../../../lib/side-workspace-store';
import { providerNames, type DevelopmentContext, type DevelopmentScope, type MergeMethod, type Provider, type PullDiscussion, type PullMutation, type PullRequest } from '../../../lib/development/types';
import { developmentWorkspaceKey } from '../../../lib/development/state';
import { DevActionMenu, DevSelect, type DevActionMenuItem } from './dev-controls';
import { PullDiff } from './pull-diff';
import { PullChecksSection } from './pull-checks';
import { PullReviewPanel } from './pull-review';
import { PullWatchActivity, PullWatchButton } from './pull-watch';
import { AccountForm, dateText, ItemMarkdown, LinkItemButton, ProviderLink, ReadError, RepositoryAccount, StatePill, useConfirmedAction, WorkItemBrowser, WorkItemReader } from './shared';
import { DevelopmentContextSkeleton, PullDiscussionSkeleton, WorkItemDetailSkeleton } from './skeletons';

type ReviewControls = { localHead: string; reviewModel: string; onDraftFix: (prompt: string) => void };
const mergeLabels: Record<MergeMethod, string> = { squash: 'Squash and merge', merge: 'Create a merge commit', rebase: 'Rebase and merge' };

export function WorkspacePullRequests({ scope, scopeKey, active, chatId, branch, initial, onOpenItem, ...review }: ReviewControls & {
  scope: DevelopmentScope; scopeKey?: string; active: boolean; chatId: string | null; branch: string; initial?: DevelopmentLink;
  onOpenItem?: (link: DevelopmentLink) => void;
}) {
  const [accountSetup, setAccountSetup] = useState<Provider | null>(null);
  useEffect(() => {
    setAccountSetup(null);
  }, [scope.root, scope.remote, scopeKey]);
  const context = useDevelopmentRead<DevelopmentContext>(scope, scope.remote ? { action: 'context' } : null, active);
  if (!scope.remote) return <div className="eterx-dev"><div className="eterx-dev-empty"><GitPullRequest size={26} /><strong>Add a Git remote</strong><span>Pull requests belong to a GitHub or GitLab repository.</span></div></div>;
  const noun = context.data?.target.provider === 'gitlab' ? 'merge requests' : 'pull requests';
  return <div className="eterx-dev" aria-label={noun}>
    {context.loading && !context.data && <DevelopmentContextSkeleton label="Opening repository…" />}
    {context.error && <ReadError retry={context.refresh}>{context.error}</ReadError>}
    {context.error && <div className="eterx-dev-actions">
      <button type="button" className="eterx-git-button" onClick={() => setAccountSetup('github')}>Connect GitHub</button>
      <button type="button" className="eterx-git-button" onClick={() => setAccountSetup('gitlab')}>Connect GitLab</button>
    </div>}
    {accountSetup && <AccountForm key={accountSetup} provider={accountSetup} onSaved={() => { setAccountSetup(null); context.refresh(); }} onCancel={() => setAccountSetup(null)} />}
    {context.data && <RepositoryAccount key={context.data.target.key} context={context.data} refresh={context.refresh} />}
    {context.data?.target.connected && <PullWorkspace key={developmentWorkspaceKey(scope, context.data.target, chatId, scopeKey)} scope={scope}
      context={context.data} active={active} chatId={chatId} branch={branch} noun={noun}
      initialId={initial?.target.key === context.data.target.key ? initial.item.id : ''} review={review} onOpenItem={onOpenItem} />}
  </div>;
}

function PullWorkspace({ scope, context, active, chatId, branch, noun, initialId, review, onOpenItem }: {
  scope: DevelopmentScope; context: DevelopmentContext; active: boolean; chatId: string | null; branch: string; noun: string; initialId: string;
  review: ReviewControls; onOpenItem?: (link: DevelopmentLink) => void;
}) {
  const [selected, setSelected] = useState(initialId);
  const [version, setVersion] = useState(0);
  const [feedback, setFeedback] = useState('');
  const update = (message: string, id?: string) => { setFeedback(message); if (id) setSelected(id); setVersion(value => value + 1); };
  return <>
    {feedback && <div className="eterx-git-notice" role="status"><span>{feedback}</span><button type="button" onClick={() => setFeedback('')}>Dismiss</button></div>}
    <div className={`eterx-dev-content${selected ? ' has-detail' : ''}`}>
      <WorkItemBrowser<PullRequest> scope={scope} target={context.target} noun={noun} query="pulls" active={active} selected={selected}
        onSelect={setSelected} onCreate={() => setSelected('new')} version={version} />
      {selected && <WorkItemReader key={selected} active={active} listLabel={noun[0].toUpperCase() + noun.slice(1)}
        label={selected === 'new' ? 'New request' : 'Request details'} onBack={() => setSelected('')}>
        {selected === 'new' ? <NewPull scope={scope} context={context} active={active} branch={branch} chatId={chatId} onUpdated={update} />
          : <SelectedPull scope={scope} context={context} active={active} id={selected} chatId={chatId} version={version} onUpdated={update} review={review} onOpenItem={onOpenItem} />}
      </WorkItemReader>}
    </div>
  </>;
}

function NewPull({ scope, context, active, branch, chatId, onUpdated }: {
  scope: DevelopmentScope; context: DevelopmentContext; active: boolean; branch: string; chatId: string | null; onUpdated: (message: string, id?: string) => void;
}) {
  const issues = useDevelopmentLinks(chatId).filter(link => link.item.kind === 'issue');
  const [related, setRelated] = useState(issues[0]?.item.url || '');
  const [head, setHead] = useState(branch);
  const [base, setBase] = useState(context.defaultBranch || '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [draft, setDraft] = useState(true);
  const action = useConfirmedAction<PullMutation>(scope, context, result => {
    let message = result.message;
    if (chatId && result.item?.id) {
      const issue = issues.find(link => link.item.url === related);
      try { setPullWatch(chatId, { scope, target: context.target, item: result.item, relatedIssue: issue ? { targetKey: issue.target.key, id: issue.item.id } : undefined }, true); }
      catch { message += ' Link it to this chat from the request details.'; }
    }
    onUpdated(message, result.item?.id);
  });
  const kind = context.target.provider === 'gitlab' ? 'merge request' : 'pull request';
  const canPreview = !!head.trim() && !!base.trim() && head.trim() !== base.trim() && !!title.trim() && !action.prompt;
  return <>
    <h2>New {kind}</h2>
    <p className="eterx-dev-meta">Push the source branch from the Git toolbar before opening the request.</p>
    <form className="eterx-dev-form" onSubmit={event => {
      event.preventDefault();
      if (!canPreview) return;
      const issue = issues.find(link => link.item.url === related);
      const reference = issue && issue.item.url ? 'Refs ' + (issue.target.key === context.target.key ? issue.item.label : issue.item.url) : '';
      const body = [description.trim(), reference].filter(Boolean).join('\n\n');
      action.ask({
        title: `Create ${draft ? 'draft ' : ''}${kind}?`,
        text: `${head.trim()} → ${base.trim()}\n\n${title.trim()}${body ? `\n\n${body}` : ''}`,
        input: { action: 'create-pull', title: title.trim(), body, head: head.trim(), base: base.trim(), draft },
      });
    }}>
      <fieldset disabled={Boolean(action.prompt)}>
        <div className="eterx-dev-branches-form">
          <label>Source branch<input value={head} onChange={event => setHead(event.target.value)} required maxLength={240} placeholder="feature/branch" /></label>
          <label>Target branch<input value={base} onChange={event => setBase(event.target.value)} required maxLength={240} placeholder="main" /></label>
        </div>
        <label>Title<input value={title} onChange={event => setTitle(event.target.value)} required maxLength={255} /></label>
        <label>Description<textarea rows={5} value={description} onChange={event => setDescription(event.target.value)} maxLength={28_000} /></label>
        {!!issues.length && (
          <div className="eterx-dev-picker-field">
            <span>Related issue</span>
            <DevSelect
              ariaLabel="Related issue"
              placeholder="No related issue"
              value={related}
              active={active}
              disabled={Boolean(action.prompt)}
              options={[
                { value: '', label: 'No related issue' },
                ...issues
                  .filter(link => link.item.url)
                  .map(link => ({ value: link.item.url!, label: `${link.item.label} · ${link.item.title}` })),
              ]}
              onValueChange={setRelated}
            />
          </div>
        )}
        <label className="eterx-dev-check"><input type="checkbox" checked={draft} onChange={event => setDraft(event.target.checked)} />Open as draft</label>
      </fieldset>
      <button type="submit" className="eterx-git-button" disabled={!canPreview}>Review request</button>
    </form>
    {action.prompt}
    {action.error && <ReadError>{action.error}</ReadError>}
  </>;
}

function SelectedPull({ scope, context, active, id, chatId, version, onUpdated, review, onOpenItem }: {
  scope: DevelopmentScope; context: DevelopmentContext; active: boolean; id: string; chatId: string | null; version: number;
  onUpdated: (message: string) => void; review: ReviewControls; onOpenItem?: (link: DevelopmentLink) => void;
}) {
  type PullTab = 'overview' | 'files' | 'checks' | 'discussion' | 'agent-review';
  const [tab, setTab] = useState<PullTab>('overview');
  const [visitedTabs, setVisitedTabs] = useState<Set<PullTab>>(() => new Set(['overview']));
  const selectTab = (next: PullTab) => {
    setTab(next);
    setVisitedTabs(current => current.has(next) ? current : new Set([...current, next]));
  };
  const [mode, setMode] = useState<'review' | 'merge' | 'manage'>();
  const [details, setDetails] = useState({ title: '', body: '' });
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [verdict, setVerdict] = useState<'approve' | 'request-changes' | 'comment'>('comment');
  const methods = context.mergeMethods || ['squash', 'merge'] as const;
  const [preferredMethod, setMethod] = useState<MergeMethod>('squash');
  const method = methods.find(item => item === preferredMethod) || methods[0];
  const { target } = context;
  const links = useDevelopmentLinks(chatId);
  const linked = links.find(link => link.target.key === target.key && link.item.kind === 'pull-request' && link.item.id === id);
  const watch = linked?.watch;
  const related = linked?.relatedIssue;
  const relatedIssue = related && links.find(link => link.item.kind === 'issue' && link.item.id === related.id && link.target.key === related.targetKey);
  const revisionKey = JSON.stringify([version, watch?.last?.head, watch?.last?.base, watch?.last?.item.updatedAt, watch?.last?.item.state, watch?.last?.comments, watch?.last?.reviews]);
  const resource = useDevelopmentRead<PullRequest>(scope, { action: 'pull', id, targetKey: target.key, revision: revisionKey }, active);
  const discussion = useDevelopmentRead<PullDiscussion>(scope, { action: 'pull-discussion', id, targetKey: target.key, revision: revisionKey }, active && Boolean(resource.data));
  const pull = resource.data;
  const action = useConfirmedAction<PullMutation>(scope, context, (result, input) => {
    if (input.action === 'comment-pull') setNote('');
    if (input.action === 'review-pull') setText('');
    if (chatId && result.item?.id) {
      const updated = { scope, target, item: result.item };
      if (watch?.enabled) setPullWatch(chatId, updated, true);
      else refreshDevelopmentLink(chatId, updated);
    }
    setMode(undefined);
    onUpdated(result.message);
  });
  useEffect(() => {
    if (chatId && pull) refreshDevelopmentLink(chatId, { scope, target, item: pull });
  }, [chatId, pull, scope, target]);
  if (!pull) return resource.error ? <ReadError retry={resource.refresh}>{resource.error}</ReadError> : <WorkItemDetailSkeleton kind="pull" label="Loading request…" />;
  const isOpen = pull.state === 'open' || pull.state === 'draft';
  const reviewAllowed = isOpen && Boolean(pull.headSha && pull.base);
  const mergeAllowed = pull.state === 'open' && pull.mergeability !== 'conflict' && Boolean(pull.headSha && pull.base && method);
  const reviewLabel = verdict === 'request-changes' ? 'Request changes' : verdict === 'approve' ? 'Approve' : 'Comment';
  const revision = { id, expectedHead: pull.headSha, expectedBase: pull.base };
  const link = { scope, target, item: pull };
  const requestState = (state: 'ready' | 'draft' | 'close' | 'reopen', title: string) => action.ask({
    title: `${title} ${pull.label}?`,
    text: `${pull.title}\n${pull.head} → ${pull.base} · ${pull.headSha.slice(0, 8)}${state === 'ready' ? '\nThe provider can notify requested reviewers.' : ''}`,
    input: { ...revision, action: 'set-pull-state', state },
  });
  return <>
    <div className="eterx-dev-detail-heading">
      <span><code>{pull.label}</code><StatePill item={pull} /></span>
      <button type="button" className={`eterx-git-icon-button${resource.loading || discussion.loading ? ' is-spinning' : ''}`} aria-label="Refresh request" disabled={resource.loading} onClick={() => { resource.refresh(); discussion.refresh(); }}><RefreshCw size={14} /></button>
      <ProviderLink url={pull.url} label={`Open request in ${providerNames[target.provider]}`} />
    </div>
    <h2>{pull.title}</h2>
    <p className="eterx-dev-meta">{[pull.author && `Opened by ${pull.author}`, dateText(pull.updatedAt) && `Updated ${dateText(pull.updatedAt)}`].filter(Boolean).join(' · ')}</p>
    <div className="eterx-dev-branch-flow">
      <GitBranch size={14} aria-hidden="true" /><code title={pull.fork ? pull.fork + ':' + pull.head : pull.head}>{pull.fork ? pull.fork + ':' : ''}{pull.head}</code>
      <ArrowRight size={13} aria-label="into" /><code title={pull.base}>{pull.base}</code>
      {pull.headSha && <small title={pull.headSha}>{pull.headSha.slice(0, 8)}</small>}
    </div>
    <div className="eterx-dev-actions">
      <LinkItemButton chatId={chatId} scope={scope} target={target} item={pull} onError={action.setError} />
      {(isOpen || watch?.enabled) && <PullWatchButton chatId={chatId} link={link} onError={action.setError} />}
      {reviewAllowed && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} aria-expanded={mode === 'review'}
        onClick={() => setMode(mode === 'review' ? undefined : 'review')}><ShieldCheck size={14} />Review</button>}
      {mergeAllowed && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} aria-expanded={mode === 'merge'}
        onClick={() => setMode(mode === 'merge' ? undefined : 'merge')}><GitMerge size={14} />Merge</button>}
      {pull.state === 'draft' && reviewAllowed && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)}
        onClick={() => { setMode(undefined); requestState('ready', 'Mark ready for review'); }}>Ready for review</button>}
      {pull.headSha && pull.base && (
        <DevActionMenu
          label="Manage request"
          active={active}
          disabled={Boolean(action.prompt)}
          trigger={<MoreHorizontal size={17} aria-hidden="true" />}
          items={[
            {
              id: 'edit-details',
              label: mode === 'manage' ? 'Close title & description editor' : 'Edit title & description',
              icon: <Pencil size={14} />,
              onSelect: () => {
                if (mode === 'manage') {
                  setMode(undefined);
                  return;
                }
                setDetails({ title: pull.title, body: pull.description });
                setMode('manage');
              },
            },
            ...(pull.state === 'open' ? [{
              id: 'move-draft',
              label: 'Move to draft',
              description: 'Mark request as work in progress',
              icon: <CircleDot size={14} />,
              separatorBefore: true,
              onSelect: () => {
                setMode(undefined);
                requestState('draft', 'Move to draft');
              },
            }] : []),
            ...(isOpen ? [{
              id: 'close-request',
              label: 'Close request',
              icon: <Ban size={14} />,
              danger: true,
              separatorBefore: pull.state !== 'open',
              onSelect: () => {
                setMode(undefined);
                requestState('close', 'Close');
              },
            }] : []),
            ...(pull.state === 'closed' ? [{
              id: 'reopen-request',
              label: 'Reopen request',
              icon: <RotateCcw size={14} />,
              separatorBefore: true,
              onSelect: () => {
                setMode(undefined);
                requestState('reopen', 'Reopen');
              },
            }] : []),
          ] satisfies DevActionMenuItem[]}
        />
      )}
    </div>
    {mode === 'manage' && <section className="eterx-dev-assessment" aria-label="Manage request">
      <form className="eterx-dev-form" onSubmit={event => {
        event.preventDefault();
        if (details.title.trim()) action.ask({
          title: `Update ${pull.label}?`, text: [details.title.trim(), details.body.trim()].filter(Boolean).join('\n\n'),
          input: { ...revision, action: 'update-pull', title: details.title.trim(), body: details.body.trim() },
        });
      }}>
        <label>Title<input value={details.title} onChange={event => setDetails({ ...details, title: event.target.value })} maxLength={255} disabled={Boolean(action.prompt)} required /></label>
        <label>Description<textarea value={details.body} onChange={event => setDetails({ ...details, body: event.target.value })} rows={4} maxLength={30_000} disabled={Boolean(action.prompt)} /></label>
        <button type="submit" className="eterx-git-button" disabled={Boolean(action.prompt) || !details.title.trim() ||
          (details.title.trim() === pull.title && details.body.trim() === pull.description)}>Review edits</button>
      </form>
      <div className="eterx-dev-actions">
        {pull.state === 'open' && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} onClick={() => requestState('draft', 'Move to draft')}>Move to draft</button>}
        {isOpen && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} onClick={() => requestState('close', 'Close')}>Close request</button>}
        {pull.state === 'closed' && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} onClick={() => requestState('reopen', 'Reopen')}>Reopen request</button>}
      </div>
    </section>}
    {mode === 'review' && <form className="eterx-dev-form eterx-dev-assessment" onSubmit={event => {
      event.preventDefault();
      action.ask({ title: `Submit review on ${pull.label}?`, text: `${reviewLabel} · ${pull.headSha.slice(0, 8)}${text.trim() ? `\n\n${text.trim()}` : ''}`, input: { ...revision, action: 'review-pull', verdict, body: text.trim() } });
    }}>
      <div className="eterx-dev-picker-field">
        <span>Verdict</span>
        <DevSelect
          ariaLabel="Review verdict"
          value={verdict}
          active={active}
          disabled={Boolean(action.prompt)}
          options={[
            { value: 'comment', label: 'Comment' },
            { value: 'approve', label: 'Approve' },
            ...(target.provider === 'github' ? [{ value: 'request-changes', label: 'Request changes' }] : []),
          ]}
          onValueChange={value => setVerdict(value as typeof verdict)}
        />
      </div>
      <label>Review notes<textarea rows={4} value={text} onChange={event => setText(event.target.value)} disabled={Boolean(action.prompt)} maxLength={30_000} required={verdict !== 'approve'} /></label>
      <button type="submit" className="eterx-git-button" disabled={Boolean(action.prompt) || (verdict !== 'approve' && !text.trim())}>Review submission</button>
    </form>}
    {mode === 'merge' && method && <form className="eterx-dev-form eterx-dev-assessment" onSubmit={event => {
      event.preventDefault();
      action.ask({
        title: `Merge ${pull.label} into ${pull.base}?`, text: `${pull.head} → ${pull.base} · ${pull.headSha.slice(0, 8)}\n${target.provider === 'gitlab' && method === 'merge' ? 'Project merge method' : mergeLabels[method]}`,
        input: { ...revision, action: 'merge-pull', method },
      });
    }}>
      <div className="eterx-dev-picker-field">
        <span>Merge method</span>
        <DevSelect
          ariaLabel="Merge method"
          value={method}
          active={active}
          disabled={Boolean(action.prompt)}
          options={methods.map(option => ({
            value: option,
            label: target.provider === 'gitlab' && option === 'merge' ? 'Project merge method' : mergeLabels[option],
          }))}
          onValueChange={value => setMethod(value as MergeMethod)}
        />
      </div>
      <button type="submit" className="eterx-git-button" disabled={Boolean(action.prompt)}>Review merge</button>
    </form>}
    {action.action !== 'comment-pull' && action.prompt}
    {action.action !== 'comment-pull' && action.error && <ReadError>{action.error}</ReadError>}
    {resource.error && <ReadError retry={resource.refresh}>{resource.error}</ReadError>}
    <div className="eterx-dev-detail-tabs" aria-label="Request sections" role="group">
      <button type="button" aria-pressed={tab === 'overview'} disabled={Boolean(action.prompt)} onClick={() => selectTab('overview')}>Overview</button>
      <button type="button" aria-pressed={tab === 'files'} disabled={Boolean(action.prompt)} onClick={() => selectTab('files')}><FileDiff size={14} />Files{pull.fileCount !== undefined && <small>{pull.fileCount}</small>}</button>
      <button type="button" aria-pressed={tab === 'checks'} disabled={Boolean(action.prompt)} onClick={() => selectTab('checks')}><ShieldCheck size={14} />Checks</button>
      <button type="button" aria-pressed={tab === 'discussion'} disabled={Boolean(action.prompt)} onClick={() => selectTab('discussion')}><MessageSquare size={14} />Discussion{pull.commentCount > 0 && <small>{pull.commentCount}</small>}</button>
      {chatId && <button type="button" aria-pressed={tab === 'agent-review'} disabled={Boolean(action.prompt)} onClick={() => selectTab('agent-review')}><ScanLine size={14} />Agent review</button>}
    </div>
    <div hidden={tab !== 'overview'}>
      {isOpen && <div className="eterx-dev-overview-meta">
        <span><GitMerge size={14} />{pull.mergeability === 'conflict' ? 'Merge conflicts' : pull.mergeability === 'blocked' ? 'Merge blocked' : pull.mergeability === 'ready' ? 'No merge conflicts reported' : 'Merge status pending'}</span>
        {discussion.data?.currentApproval && <span><ShieldCheck size={14} />{discussion.data.currentApproval}</span>}
        {pull.additions !== undefined && <span><small className="is-added">+{pull.additions}</small><small className="is-removed">−{pull.deletions ?? 0}</small></span>}
      </div>}
      {pull.description ? <ItemMarkdown>{pull.description}</ItemMarkdown> : <p className="eterx-dev-meta">No description.</p>}
      {chatId && relatedIssue && <div className="eterx-dev-related">
        <h3>Related issue</h3>
        <button type="button" className="eterx-dev-item" onClick={() => onOpenItem ? onOpenItem(relatedIssue) : openWorkspaceDevelopment(chatId, relatedIssue)}>
          <span><strong>{relatedIssue.item.title}</strong><small>{relatedIssue.item.label} · {relatedIssue.item.status}</small></span>
        </button>
      </div>}
      <PullWatchActivity chatId={chatId} link={link} />
    </div>
    {visitedTabs.has('files') && <div hidden={tab !== 'files'}>
      <PullDiff key={pull.headSha} scope={scope} context={context} pull={pull} active={active && tab === 'files'} version={version} comments={discussion.data?.comments || []} onPosted={onUpdated} />
    </div>}
    {visitedTabs.has('checks') && <div hidden={tab !== 'checks'}>
      <PullChecksSection key={pull.headSha} scope={scope} context={context} pull={pull} active={active && tab === 'checks'} version={version} onUpdated={onUpdated} />
    </div>}
    {chatId && visitedTabs.has('agent-review') && <div hidden={tab !== 'agent-review'}>
      <PullReviewPanel request={{ scope, targetKey: target.key, id, head: pull.headSha, base: pull.base, chatId, modelSelection: review.reviewModel }}
        localHead={review.localHead} onDraft={review.onDraftFix} />
    </div>}
    {visitedTabs.has('discussion') && <div hidden={tab !== 'discussion'}>
      {discussion.loading && !discussion.data && <PullDiscussionSkeleton label="Loading discussion…" />}
      {discussion.error && <ReadError retry={discussion.refresh}>{discussion.error}</ReadError>}
      {discussion.data?.more && <p className="eterx-dev-meta">Open this request on {providerNames[target.provider]} for the full discussion.</p>}
      {discussion.data?.comments.length === 0 && <p className="eterx-dev-meta">No comments or reviews yet.</p>}
      <div className="eterx-dev-comments">{discussion.data?.comments.map(comment => <article key={comment.id}>
        <header><strong>{comment.author || 'Unknown author'}</strong>{comment.status && <small>{comment.status}</small>}
          <time dateTime={comment.createdAt}>{dateText(comment.createdAt)}</time><ProviderLink url={comment.url} label="Open comment" /></header>
        {comment.location && <p className="eterx-dev-meta"><code>{comment.location.path}:{comment.location.line}</code></p>}
        {comment.body && <ItemMarkdown>{comment.body}</ItemMarkdown>}
      </article>)}</div>
      <form className="eterx-dev-form" onSubmit={event => {
        event.preventDefault();
        if (note.trim() && !action.prompt) action.ask({ title: `Post comment on ${pull.label}?`, text: note.trim(), input: { action: 'comment-pull', id, body: note.trim() } });
      }}>
        <label>Comment<textarea rows={3} value={note} onChange={event => setNote(event.target.value)} disabled={Boolean(action.prompt)} maxLength={30_000} placeholder="Write a comment…" /></label>
        <button type="submit" className="eterx-git-button" disabled={Boolean(action.prompt) || !note.trim()}>Review comment</button>
      </form>
      {action.action === 'comment-pull' && action.prompt}
      {action.action === 'comment-pull' && action.error && <ReadError>{action.error}</ReadError>}
    </div>}
  </>;
}
