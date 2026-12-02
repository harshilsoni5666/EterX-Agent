import { requestConnectorLog } from '../connectors/runtime';
import { pullPath, readPullAtRevision } from './pull-requests';
import { DevelopmentError, identifier, nextPage, numericId, object, positivePage, rows, string, webUrl, type DevelopmentClient } from './server';
import type { CheckMutation, CheckState, ItemPage, PullCheck, PullChecks, PullRequest } from './types';

type Row = Record<string, unknown>;

function summarizeStatus(value: string) {
  const status = value.toLowerCase();
  const state: CheckState = ['success', 'passed'].includes(status) ? 'passed'
    : ['failure', 'failed', 'timed_out', 'action_required', 'error', 'startup_failure', 'stale', 'cancelled', 'canceled'].includes(status) ? 'failed'
    : ['skipped', 'neutral', 'manual'].includes(status) ? 'skipped' : 'pending';
  return { state, status: status ? status[0].toUpperCase() + status.slice(1).replaceAll('_', ' ') : 'Pending' };
}

function mapCheck(row: Row, fallback: string, index: number): PullCheck {
  return {
    id: identifier(row.id) || fallback + index, name: string(row.name || row.context, fallback),
    ...summarizeStatus(string(row.conclusion || row.state || row.status)),
    url: webUrl(row.html_url || row.details_url || row.web_url || row.target_url),
    startedAt: string(row.started_at || row.created_at) || undefined,
  };
}

function checkCounts(checks: PullCheck[]): Record<CheckState, number> {
  const counts = { passed: 0, failed: 0, pending: 0, skipped: 0 };
  checks.forEach(check => counts[check.state]++);
  return counts;
}

export async function checksForPull(client: DevelopmentClient, pull: PullRequest): Promise<PullChecks> {
  if (!/^[a-f0-9]{40,64}$/i.test(pull.headSha)) return { checks: [], runs: [], warnings: [], counts: checkCounts([]) };
  const warnings: string[] = [];
  if (client.target.provider === 'gitlab') {
    const response = await client.request(pullPath(client, pull.id) + '/pipelines', { query: { per_page: 30 } });
    const runs = rows(response.data).filter(row => row.sha === pull.headSha || identifier(row.id) === pull.pipelineId)
      .map((row, index) => mapCheck(row, 'Pipeline #' + identifier(row.id), index));
    // Multiple runs can include historical retries. The first entry is the newest pipeline GitLab reports.
    return { checks: [], runs, warnings, counts: checkCounts(runs.slice(0, 1)) };
  }
  const commit = `${client.repoPath}/commits/${pull.headSha}`;
  const query = { per_page: 50 };
  const [checkRuns, statuses, workflows] = await Promise.allSettled([
    client.request(commit + '/check-runs', { query: { ...query, filter: 'latest' } }),
    client.request(commit + '/status', { query }),
    client.request(client.repoPath + '/actions/runs', { query: { ...query, head_sha: pull.headSha } }),
  ]);
  if (checkRuns.status === 'rejected') warnings.push('GitHub check runs are unavailable for this account.');
  if (statuses.status === 'rejected') warnings.push('Commit statuses are unavailable.');
  if (workflows.status === 'rejected') warnings.push('GitHub Actions runs are unavailable. Check the account’s Actions access.');
  const data = (result: typeof checkRuns, field: string) => result.status === 'fulfilled' ? rows(object(result.value.data)[field]) : [];
  const checks = [
    ...data(checkRuns, 'check_runs').map((row, index) => ({ ...mapCheck(row, 'Check', index), id: 'check:' + identifier(row.id) })),
    ...data(statuses, 'statuses').map((row, index) => ({ ...mapCheck(row, 'Commit status', index), id: 'status:' + identifier(row.id) })),
  ];
  const runs = data(workflows, 'workflow_runs').map((row, index) => mapCheck(row, 'Workflow', index));
  return { checks, runs, warnings, counts: checkCounts(checks.length ? checks : runs) };
}

export async function readPullChecks(client: DevelopmentClient, id: string, head: string) {
  return checksForPull(client, await readPullAtRevision(client, id, head));
}

async function runForPull(client: DevelopmentClient, pull: PullRequest, input: string) {
  const run = numericId(input);
  const github = client.target.provider === 'github';
  const path = client.repoPath + (github ? '/actions/runs/' : '/pipelines/') + run;
  const { data } = await client.request(path);
  const row = object(data);
  if (identifier(row.id) !== run || (github ? row.head_sha !== pull.headSha : row.sha !== pull.headSha && run !== pull.pipelineId)) {
    throw new DevelopmentError('This run does not belong to the current pull request revision.', 409);
  }
  if (!github) {
    const available = await checksForPull(client, pull);
    if (!available.runs.some(item => item.id === run)) throw new DevelopmentError('This pipeline is not attached to the selected merge request.', 404);
  }
  return { path, summary: mapCheck(row, 'Run', 0) };
}

export async function readPullJobs(client: DevelopmentClient, id: string, head: string, runId: string, cursor?: string): Promise<ItemPage<PullCheck>> {
  const pull = await readPullAtRevision(client, id, head);
  const run = await runForPull(client, pull, runId);
  const page = positivePage(cursor);
  const response = await client.request(run.path + '/jobs', { query: { per_page: 35, page } });
  const jobs = rows(client.target.provider === 'github' ? object(response.data).jobs : response.data);
  return { items: jobs.map((row, index) => mapCheck(row, 'Job', index)), next: nextPage(response.headers, page, jobs.length, 35) };
}

export async function readPullLog(client: DevelopmentClient, id: string, head: string, runId: string, jobId: string) {
  const pull = await readPullAtRevision(client, id, head);
  await runForPull(client, pull, runId);
  const github = client.target.provider === 'github';
  const job = client.repoPath + (github ? '/actions/jobs/' : '/jobs/') + numericId(jobId);
  const response = await client.request(job);
  if (identifier(github ? object(response.data).run_id : object(object(response.data).pipeline).id) !== runId) {
    throw new DevelopmentError('This job does not belong to the selected run.', 404);
  }
  return requestConnectorLog(client.requireConnection(), job + (github ? '/logs' : '/trace'), client.signal);
}

export async function rerunPullChecks(client: DevelopmentClient, input: CheckMutation) {
  const pull = await readPullAtRevision(client, input.id, input.expectedHead, input.expectedBase);
  const run = await runForPull(client, pull, input.run);
  if (run.summary.state === 'pending' || (input.failedOnly && run.summary.state !== 'failed')) {
    throw new DevelopmentError('This run has no finished jobs to retry with that action.', 409);
  }
  const suffix = client.target.provider === 'gitlab' ? '/retry' : input.failedOnly ? '/rerun-failed-jobs' : '/rerun';
  await client.request(run.path + suffix, { method: 'POST' });
  return { message: 'Rerun requested. The provider will queue the jobs.' };
}
