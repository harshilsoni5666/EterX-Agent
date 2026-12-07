'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleDot, FolderGit2, GitBranch, Loader2, MessageSquare, RefreshCw } from 'lucide-react';
import { useDevelopmentRead } from '../../../lib/development/client';
import { refreshDevelopmentLink, useDevelopmentLinks, type DevelopmentLink } from '../../../lib/development/links';
import { openWorkspaceDevelopment } from '../../../lib/side-workspace-store';
import { providerNames, type DevelopmentContext, type DevelopmentScope, type Issue, type IssueDetail, type IssueMutation, type Provider, type Tracker } from '../../../lib/development/types';
import { developmentWorkspaceKey } from '../../../lib/development/state';
import type { StartIssueWork } from '../../../lib/development/worktree-context';
import { DevSelect, TrackerProjectPicker } from './dev-controls';
import { AccountForm, dateText, ItemIcon, ItemMarkdown, LinkItemButton, ProviderLink, ReadError, RepositoryAccount, StatePill, useConfirmedAction, WorkItemBrowser, WorkItemReader } from './shared';
import { DevelopmentContextSkeleton, TrackerChoicesSkeleton, WorkItemDetailSkeleton } from './skeletons';

export function WorkspaceIssues({ source, scopeKey, repositoryLoading = false, active, chatId, initial, onStart, onOpenItem }: {
  source: DevelopmentScope; scopeKey?: string; repositoryLoading?: boolean; active: boolean; chatId: string | null; initial?: DevelopmentLink;
  onStart: (input: StartIssueWork) => Promise<void>; onOpenItem?: (link: DevelopmentLink) => void;
}) {
  const [tracker, setTracker] = useState<Tracker>(initial?.scope.tracker || 'repository');
  const [projects, setProjects] = useState<Record<string, string>>({
    jira: initial?.scope.tracker === 'jira' ? initial.scope.project || '' : '',
    linear: initial?.scope.tracker === 'linear' ? initial.scope.project || '' : '',
  });
  const [accountSetup, setAccountSetup] = useState<Provider | null>(null);
  const project = projects[tracker] || '';
  const { root, remote } = source;
  useEffect(() => {
    setAccountSetup(null);
  }, [root, remote, tracker, scopeKey]);
  const scope = useMemo(() => ({ root, remote, tracker, ...(project ? { project } : {}) }), [root, remote, tracker, project]);
  const waitingRepository = tracker === 'repository' && repositoryLoading && !source.remote;
  const hasTarget = tracker !== 'repository' || Boolean(source.remote);
  const context = useDevelopmentRead<DevelopmentContext>(scope, !waitingRepository && hasTarget ? { action: 'context' } : null, active);
  const choices = useDevelopmentRead<{ key: string; name: string }[]>({ ...source, tracker }, context.data?.target.connected && tracker !== 'repository' ? { action: 'projects' } : null, active);
  const connected = context.data?.target.connected === true;

  return <div className="eterx-dev" aria-label="Issues">
    <div className="eterx-dev-scope">
      <div className="eterx-dev-picker-field">
        <span>Issue tracker</span>
        <DevSelect
          ariaLabel="Issue tracker"
          value={tracker}
          active={active}
          options={[
            { value: 'repository', label: 'Git remote' },
            { value: 'jira', label: 'Jira' },
            { value: 'linear', label: 'Linear' },
          ]}
          onValueChange={nextTracker => {
            setTracker(nextTracker as Tracker);
            setAccountSetup(null);
          }}
        />
      </div>
      {tracker !== 'repository' && connected && (
        <div className="eterx-dev-picker-field">
          <span>{tracker === 'jira' ? 'Project' : 'Team'}</span>
          <TrackerProjectPicker
            tracker={tracker}
            value={project}
            choices={choices.data}
            loading={choices.loading && !choices.data}
            active={active}
            onSelect={value => setProjects(current => ({ ...current, [tracker]: value }))}
          />
        </div>
      )}
    </div>
    {waitingRepository && <DevelopmentContextSkeleton kind="issue" label="Reading repository…" />}
    {!waitingRepository && !hasTarget && <div className="eterx-dev-empty"><FolderGit2 size={26} /><strong>No Git remote selected</strong><span>Add a remote or choose an issue tracker.</span></div>}
    {!waitingRepository && context.loading && !context.data && <DevelopmentContextSkeleton kind="issue" label="Opening issue tracker…" />}
    {!waitingRepository && context.error && <ReadError retry={context.refresh}>{context.error}</ReadError>}
    {!waitingRepository && context.error && <div className="eterx-dev-actions">
      {tracker === 'repository' ? <>
        <button className="eterx-git-button" onClick={() => setAccountSetup('github')}>Connect GitHub</button>
        <button className="eterx-git-button" onClick={() => setAccountSetup('gitlab')}>Connect GitLab</button>
      </> : (
        <button className="eterx-git-button" onClick={() => setAccountSetup(tracker)}>Connect {providerNames[tracker]}</button>
      )}
    </div>}
    {accountSetup && <AccountForm key={accountSetup} provider={accountSetup} onSaved={() => { setAccountSetup(null); context.refresh(); }} onCancel={() => setAccountSetup(null)} />}
    {!waitingRepository && context.data && <RepositoryAccount key={context.data.target.key} context={context.data} refresh={context.refresh} />}
    {!waitingRepository && connected && tracker !== 'repository' && !project && <div className="eterx-dev-empty">
      <CircleDot size={26} />
      <strong>{tracker === 'jira' ? 'Choose a Jira project' : 'Choose a Linear team'}</strong>
      <span>Pick a project below or choose one from the dropdown above.</span>
      {choices.loading && !choices.data ? (
        <TrackerChoicesSkeleton label={tracker === 'jira' ? 'Loading Jira projects…' : 'Loading Linear teams…'} />
      ) : choices.data && choices.data.length > 0 ? (
        <div className="eterx-dev-project-quick" role="group" aria-label={tracker === 'jira' ? 'Jira projects' : 'Linear teams'}>
          {choices.data.slice(0, 8).map(option => (
            <button
              key={option.key}
              type="button"
              className="eterx-dev-project-chip"
              onClick={() => setProjects(current => ({ ...current, [tracker]: option.key }))}
            >
              <span className="eterx-dev-key-badge">{option.key}</span>
              <span>{option.name}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>}
    {!waitingRepository && connected && context.data?.target.project && <IssueWorkspace
      key={developmentWorkspaceKey(scope, context.data.target, chatId, scopeKey)} scope={scope} context={context.data} active={active} chatId={chatId}
      initialId={initial?.target.key === context.data.target.key ? initial.item.id : ''} onStart={onStart} onOpenItem={onOpenItem}
    />}
  </div>;
}

function IssueWorkspace({ scope, context, active, chatId, initialId, onStart, onOpenItem }: {
  scope: DevelopmentScope; context: DevelopmentContext; active: boolean; chatId: string | null; initialId: string;
  onStart: (input: StartIssueWork) => Promise<void>; onOpenItem?: (link: DevelopmentLink) => void;
}) {
  const [selected, setSelected] = useState(initialId);
  const [version, setVersion] = useState(0);
  const { target } = context;
  const [feedback, setFeedback] = useState('');
  const update = (message: string, id?: string) => {
    setFeedback(message);
    if (id) setSelected(id);
    setVersion(current => current + 1);
  };
  return <>
    {feedback && <div className="eterx-git-notice" role="status"><span>{feedback}</span><button type="button" onClick={() => setFeedback('')}>Dismiss</button></div>}
    <div className={`eterx-dev-content${selected ? ' has-detail' : ''}`}>
      <WorkItemBrowser<Issue> scope={scope} target={target} active={active} noun="issues" query="issues" selected={selected}
        version={version} onSelect={setSelected} onCreate={() => setSelected('new')} />
      {selected && <WorkItemReader key={selected} active={active} listLabel="Issues"
        label={selected === 'new' ? 'New issue' : 'Issue details'} onBack={() => setSelected('')}>
        {selected === 'new' ? <NewIssue context={context} scope={scope} onUpdated={update} />
          : <SelectedIssue scope={scope} context={context} active={active} id={selected} chatId={chatId} version={version} onUpdated={update} onStart={onStart} onOpenItem={onOpenItem} />}
      </WorkItemReader>}
    </div>
  </>;
}

function NewIssue({ context, scope, onUpdated }: {
  context: DevelopmentContext; scope: DevelopmentScope; onUpdated: (message: string, id?: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const action = useConfirmedAction<IssueMutation>(scope, context, result => onUpdated(result.message, result.item?.id));
  return <>
    <h2>New issue</h2>
    <form className="eterx-dev-form" onSubmit={event => {
      event.preventDefault();
      if (title.trim()) action.ask({ title: 'Create issue?', text: [title.trim(), body.trim()].filter(Boolean).join('\n\n'), input: { action: 'create-issue', title: title.trim(), body: body.trim() } });
    }}>
      <label>Title<input value={title} onChange={event => setTitle(event.target.value)} maxLength={255} required disabled={Boolean(action.prompt)} /></label>
      <label>Description<textarea value={body} onChange={event => setBody(event.target.value)} rows={5} maxLength={30_000} disabled={Boolean(action.prompt)} /></label>
      <button type="submit" className="eterx-git-button" disabled={!title.trim() || Boolean(action.prompt)}>Review issue</button>
    </form>
    {action.prompt}
    {action.error && <ReadError>{action.error}</ReadError>}
  </>;
}

function SelectedIssue({ scope, context, active, id, chatId, version, onUpdated, onStart, onOpenItem }: {
  scope: DevelopmentScope; context: DevelopmentContext; active: boolean; id: string; chatId: string | null; version: number;
  onUpdated: (message: string, id?: string) => void; onStart: (input: StartIssueWork) => Promise<void>; onOpenItem?: (link: DevelopmentLink) => void;
}) {
  const [comment, setComment] = useState('');
  const [transition, setTransition] = useState('');
  const [starting, setStarting] = useState(false);
  const preparing = useRef(false);
  const requestId = useRef('');
  const { target } = context;
  const result = useDevelopmentRead<IssueDetail>(scope, { action: 'issue', id, targetKey: target.key, revision: String(version) }, active);
  const linkedPulls = useDevelopmentLinks(chatId).filter(link => link.item.kind === 'pull-request' && link.relatedIssue?.targetKey === target.key && link.relatedIssue.id === id);
  const issue = result.data;
  const action = useConfirmedAction<IssueMutation>(scope, context, result => {
    setComment('');
    setTransition('');
    onUpdated(result.message, result.item?.id);
  });
  useEffect(() => {
    if (chatId && issue) refreshDevelopmentLink(chatId, { scope, target, item: issue });
  }, [chatId, issue, scope, target]);

  if (!issue) return result.error ? <ReadError retry={result.refresh}>{result.error}</ReadError> : <WorkItemDetailSkeleton kind="issue" label="Loading issue…" />;
  const selectedTransition = issue.transitions.find(option => option.id === transition);
  return <>
    <div className="eterx-dev-detail-heading">
      <span><code>{issue.label}</code><StatePill item={issue} /></span>
      <button type="button" className={`eterx-git-icon-button${result.loading ? ' is-spinning' : ''}`} aria-label="Refresh issue" disabled={result.loading} onClick={result.refresh}><RefreshCw size={14} /></button>
      <ProviderLink url={issue.url} label={`Open issue in ${providerNames[target.provider]}`} />
    </div>
    <h2>{issue.title}</h2>
    <p className="eterx-dev-meta">{[issue.author && `Opened by ${issue.author}`, dateText(issue.updatedAt) && `Updated ${dateText(issue.updatedAt)}`].filter(Boolean).join(' · ')}</p>
    <div className="eterx-dev-actions">
      <button type="button" className="eterx-git-button" disabled={starting || !scope.root} onClick={async () => {
        if (preparing.current) return;
        preparing.current = true;
        setStarting(true);
        action.setError('');
        requestId.current ||= crypto.randomUUID();
        try {
          await onStart({ issue, link: { scope, target, item: issue }, requestId: requestId.current });
          requestId.current = '';
        } catch (error) { action.setError(error instanceof Error ? error.message : 'Could not start work on this issue.'); }
        finally { preparing.current = false; setStarting(false); }
      }}>{starting ? <Loader2 size={14} className="animate-spin" /> : <GitBranch size={14} />}{starting ? 'Preparing worktree…' : 'Start in worktree'}</button>
      <LinkItemButton chatId={chatId} scope={scope} target={target} item={issue} onError={action.setError} />
    </div>
    {action.action !== 'transition-issue' && action.action !== 'comment-issue' && action.error && <ReadError>{action.error}</ReadError>}
    {issue.labels.length > 0 && <div className="eterx-dev-tags" aria-label="Issue labels">{issue.labels.map(label => <span key={label}>{label}</span>)}</div>}
    {issue.assignees.length > 0 && <p className="eterx-dev-meta">Assigned to {issue.assignees.join(', ')}</p>}
    {issue.description ? <ItemMarkdown>{issue.description}</ItemMarkdown> : <p className="eterx-dev-meta">No description.</p>}
    {chatId && linkedPulls.length > 0 && <div className="eterx-dev-related" aria-label="Related pull requests">
      <h3>Related pull requests</h3>
      {linkedPulls.map(link => <button type="button" className="eterx-dev-item" key={link.target.key + link.item.id}
        onClick={() => onOpenItem ? onOpenItem(link) : openWorkspaceDevelopment(chatId, link)}>
        <ItemIcon item={link.item} /><span><strong>{link.item.title}</strong><small>{link.item.label} · {link.target.project} · {link.item.status}</small></span>
      </button>)}
    </div>}
    {issue.transitions.length > 0 && <form className="eterx-dev-transition" onSubmit={event => {
      event.preventDefault();
      if (selectedTransition) action.ask({ title: 'Change issue status?', text: `${issue.label} · ${issue.status} → ${selectedTransition.name}`, input: { action: 'transition-issue', id, transition } });
    }}>
      <DevSelect
        ariaLabel="Issue status"
        placeholder="Change status"
        value={transition}
        active={active}
        disabled={Boolean(action.prompt)}
        options={[
          { value: '', label: 'Change status' },
          ...issue.transitions.map(option => ({ value: option.id, label: option.name })),
        ]}
        onValueChange={setTransition}
      />
      <button type="submit" className="eterx-git-button" disabled={!transition || Boolean(action.prompt)}>Review</button>
    </form>}
    {issue.transitionError && <p className="eterx-dev-meta">{issue.transitionError}</p>}
    {action.action === 'transition-issue' && action.prompt}
    {action.action === 'transition-issue' && action.error && <ReadError>{action.error}</ReadError>}
    {result.error && <ReadError retry={result.refresh}>{result.error}</ReadError>}
    <div className="eterx-dev-section-title"><MessageSquare size={14} /><h3>Discussion</h3></div>
    {issue.moreComments && <p className="eterx-dev-meta">Open this issue on {providerNames[target.provider]} to read the complete discussion.</p>}
    {!issue.comments.length && <p className="eterx-dev-meta">No comments yet.</p>}
    <div className="eterx-dev-comments">{issue.comments.map(item => <article key={item.id}>
      <header><strong>{item.author || 'Unknown author'}</strong><time dateTime={item.createdAt}>{dateText(item.createdAt)}</time><ProviderLink url={item.url} label="Open comment" /></header>
      <ItemMarkdown>{item.body}</ItemMarkdown>
    </article>)}</div>
    <form className="eterx-dev-form" onSubmit={event => {
      event.preventDefault();
      if (comment.trim()) action.ask({ title: `Post comment on ${issue.label}?`, text: comment.trim(), input: { action: 'comment-issue', id, body: comment.trim() } });
    }}>
      <label>Comment<textarea value={comment} onChange={event => setComment(event.target.value)} rows={3} maxLength={30_000} placeholder="Write a comment…" disabled={Boolean(action.prompt)} /></label>
      <button type="submit" className="eterx-git-button" disabled={!comment.trim() || Boolean(action.prompt)}>Review comment</button>
    </form>
    {action.action === 'comment-issue' && action.prompt}
    {action.action === 'comment-issue' && action.error && <ReadError>{action.error}</ReadError>}
  </>;
}
