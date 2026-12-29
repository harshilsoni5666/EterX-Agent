'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Circle, CircleDot, Clock3, RefreshCw, Terminal, XCircle } from 'lucide-react';
import { useDevelopmentRead } from '../../../lib/development/client';
import { subscribeVisibleInterval } from '../../../lib/app-visibility';
import type { CheckMutation, CheckState, DevelopmentContext, DevelopmentScope, ItemPage, PullCheck, PullChecks, PullLog, PullRequest } from '../../../lib/development/types';
import { ProviderLink, ReadError, useConfirmedAction } from './shared';
import { CheckJobsSkeleton, JobLogSkeleton, PullChecksSkeleton } from './skeletons';

const icons = { passed: CheckCircle2, failed: XCircle, pending: Clock3, skipped: Circle };
const statusNames: Record<CheckState, string> = { passed: 'passed', failed: 'failed', pending: 'pending', skipped: 'skipped' };

function CheckIcon({ state }: { state: CheckState }) {
  const Icon = icons[state];
  return <Icon size={15} aria-hidden="true" className={`eterx-dev-check-state is-${state}`} />;
}

function CheckRow({ check, children }: { check: PullCheck; children?: React.ReactNode }) {
  return <div className="eterx-dev-check-row">
    <CheckIcon state={check.state} />
    <span><strong title={check.name}>{check.name}</strong><small>{check.status}</small></span>
    {children}
    <ProviderLink url={check.url} label={`Open ${check.name} on the provider`} />
  </div>;
}

export function PullChecksSection({ scope, context, pull, active, version, onUpdated }: {
  scope: DevelopmentScope; context: DevelopmentContext; pull: PullRequest; active: boolean; version: number; onUpdated: (message: string) => void;
}) {
  const [run, setRun] = useState('');
  const params = { id: pull.id, head: pull.headSha, targetKey: context.target.key };
  const result = useDevelopmentRead<PullChecks>(scope, pull.headSha ? { action: 'pull-checks', ...params, revision: String(version) } : null, active);
  const autoRefresh = active && (pull.state === 'open' || pull.state === 'draft');
  useEffect(() => {
    if (!autoRefresh) return;
    return subscribeVisibleInterval(result.refresh, 45_000);
  }, [autoRefresh, result.refresh]);
  const data = result.data;
  if (!pull.headSha) return <ReadError>The provider hasn’t reported a commit for this request.</ReadError>;
  if (!data) return result.error ? <ReadError retry={result.refresh}>{result.error}</ReadError> : <PullChecksSkeleton label="Loading checks…" />;
  const hasResults = data.runs.length > 0 || data.checks.length > 0;
  return <div className="eterx-dev-checks" aria-label="Continuous integration">
    <div className="eterx-dev-check-heading">
      <div className="eterx-dev-overview-meta" aria-label="Check counts">
        {Object.entries(data.counts).filter(([, count]) => count).map(([state, count]) => <span key={state}><CheckIcon state={state as CheckState} />{count} {statusNames[state as CheckState]}</span>)}
      </div>
      <button type="button" className={`eterx-git-icon-button${result.loading ? ' is-spinning' : ''}`} aria-label="Refresh checks" disabled={result.loading} onClick={result.refresh}><RefreshCw size={14} /></button>
    </div>
    {result.error && <ReadError retry={result.refresh}>{result.error}</ReadError>}
    {data.warnings.map(warning => <p className="eterx-dev-meta" key={warning}>{warning}</p>)}
    {!hasResults && <div className="eterx-dev-empty"><CircleDot size={24} /><strong>{data.warnings.length ? 'No check results available' : 'No checks reported'}</strong><span>Commit {pull.headSha.slice(0, 8)}</span></div>}
    {data.checks.length > 0 && <section aria-label="Commit checks">
      <h3>Commit checks</h3><div className="eterx-dev-check-list">{data.checks.map(check => <CheckRow check={check} key={check.id} />)}</div>
    </section>}
    {data.runs.length > 0 && <section aria-label={context.target.provider === 'github' ? 'Actions workflows' : 'Pipelines'}>
      <h3>{context.target.provider === 'github' ? 'Actions workflows' : 'Pipelines'}</h3>
      <div className="eterx-dev-check-list">{data.runs.map(item => <div key={item.id}>
        <CheckRow check={item}><button type="button" className={`eterx-git-button eterx-dev-check-jobs-btn${run === item.id ? ' is-open' : ''}`} aria-expanded={run === item.id} onClick={() => setRun(value => value === item.id ? '' : item.id)}><ChevronDown size={13} />Jobs</button></CheckRow>
        {run === item.id && <CheckJobs key={run + ':' + pull.headSha} scope={scope} context={context} pull={pull} run={item}
          active={active} version={version} onUpdated={message => { result.refresh(); onUpdated(message); }} />}
      </div>)}</div>
    </section>}
  </div>;
}

function CheckJobs({ scope, context, pull, run, active, version, onUpdated }: {
  scope: DevelopmentScope; context: DevelopmentContext; pull: PullRequest; run: PullCheck; active: boolean; version: number; onUpdated: (message: string) => void;
}) {
  const [pages, setPages] = useState(['']);
  const [job, setJob] = useState('');
  const common = { id: pull.id, head: pull.headSha, run: run.id, targetKey: context.target.key };
  const jobs = useDevelopmentRead<ItemPage<PullCheck>>(scope, { action: 'pull-jobs', ...common, cursor: pages.at(-1) || '', revision: String(version) }, active);
  const logs = useDevelopmentRead<PullLog>(scope, job ? { action: 'pull-log', ...common, job } : null, active);
  const action = useConfirmedAction<CheckMutation>(scope, context, result => { jobs.refresh(); onUpdated(result.message); });
  const github = context.target.provider === 'github';
  const selectedJob = jobs.data?.items.find(item => item.id === job);
  const ask = (failedOnly: boolean) => action.ask({
    title: failedOnly ? 'Retry failed jobs?' : 'Rerun all jobs?',
    text: `${run.name} · ${pull.label} · ${pull.headSha.slice(0, 8)}`,
    input: { action: 'rerun-pull-checks', id: pull.id, expectedHead: pull.headSha, expectedBase: pull.base, run: run.id, failedOnly },
  });
  return <div className="eterx-dev-check-jobs">
    <div className="eterx-dev-actions">
      <button type="button" className={`eterx-git-button${jobs.loading ? ' is-spinning' : ''}`} disabled={jobs.loading} onClick={jobs.refresh}><RefreshCw size={13} />Refresh jobs</button>
      {run.state === 'failed' && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} onClick={() => ask(true)}>Retry failed</button>}
      {github && run.state !== 'pending' && <button type="button" className="eterx-git-button" disabled={Boolean(action.prompt)} onClick={() => ask(false)}>Rerun all</button>}
    </div>
    {action.prompt}
    {action.error && <ReadError>{action.error}</ReadError>}
    {jobs.error && <ReadError retry={jobs.refresh}>{jobs.error}</ReadError>}
    {jobs.loading && !jobs.data && <CheckJobsSkeleton label="Loading jobs…" />}
    {jobs.data?.items.length === 0 && <p className="eterx-dev-meta">No jobs reported for this run.</p>}
    {jobs.data?.items.map(item => <CheckRow key={item.id} check={item}>
      <button type="button" className="eterx-git-button" aria-expanded={job === item.id} onClick={() => setJob(value => value === item.id ? '' : item.id)}><Terminal size={13} />Log</button>
    </CheckRow>)}
    {(pages.length > 1 || jobs.data?.next) && <div className="eterx-dev-pager">
      <button type="button" disabled={pages.length === 1 || jobs.loading} aria-label="Previous page of jobs" onClick={() => { setPages(value => value.slice(0, -1)); setJob(''); }}><ChevronLeft size={15} /></button>
      <span>Page {pages.length}</span>
      <button type="button" disabled={!jobs.data?.next || jobs.loading} aria-label="Next page of jobs" onClick={() => {
        const next = jobs.data?.next;
        if (next) { setPages(value => [...value, next]); setJob(''); }
      }}><ChevronRight size={15} /></button>
    </div>}
    {job && <section className="eterx-dev-job-log" aria-label="Job log">
      <header><Terminal size={14} /><strong>{selectedJob?.name || 'Job log'}</strong><button type="button" className={logs.loading ? 'is-spinning' : undefined} disabled={logs.loading} onClick={logs.refresh} title="Reload log" aria-label="Reload log"><RefreshCw size={13} /></button></header>
      {logs.loading && !logs.data && <JobLogSkeleton label="Loading job log…" />}
      {logs.error && <ReadError retry={logs.refresh}>{logs.error}</ReadError>}
      {logs.data && <pre tabIndex={0}>{logs.data.text || 'The provider returned an empty log.'}</pre>}
      {logs.data?.truncated && <p className="eterx-dev-meta">This is the start of the log. Open the job on the provider for the complete output.</p>}
    </section>}
  </div>;
}
