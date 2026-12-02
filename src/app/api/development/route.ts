import { NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../agent/_shared';
import { ConnectorApiError } from '@/lib/connectors/runtime';
import { GitError } from '@/lib/git/server';
import { readSchema, scopeSchema, submissionSchema } from '@/lib/development/protocol';
import { listRepositoryIssues, readRepositoryIssue, readRepositoryIssueStatus, writeRepositoryIssue } from '@/lib/development/repository-issues';
import { listTrackerIssues, listTrackerProjects, readTrackerIssue, readTrackerIssueStatus, writeTrackerIssue } from '@/lib/development/tracker-issues';
import { listPulls, readPull, readPullDiscussion, readPullFiles, writePull } from '@/lib/development/pull-requests';
import { readPullChecks, readPullJobs, readPullLog, rerunPullChecks } from '@/lib/development/checks';
import { readPullStatus } from '@/lib/development/watch-server';
import { DevelopmentError, developmentContext, errorMessage, providerFailureStatus, resolveDevelopment } from '@/lib/development/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const reply = (value: unknown, status = 200) => NextResponse.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

function failure(error: unknown) {
  const status = error instanceof DevelopmentError || error instanceof GitError ? error.status
    : error instanceof ConnectorApiError ? providerFailureStatus(error) : 502;
  return reply({ error: errorMessage(error) }, status);
}

export async function GET(request: NextRequest) {
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  const values = Object.fromEntries(request.nextUrl.searchParams);
  const scope = scopeSchema.safeParse(values);
  const input = readSchema.safeParse(values);
  if (!scope.success || !input.success) return reply({ error: 'Choose a valid repository and item.' }, 400);
  try {
    const client = await resolveDevelopment(scope.data, request.signal);
    if (values.targetKey && values.targetKey !== client.target.key) {
      return reply({ error: 'The remote or account has changed. Reopen the item in its original project.' }, 409);
    }
    const repository = client.target.provider === 'github' || client.target.provider === 'gitlab';
    switch (input.data.action) {
      case 'context': return reply(await developmentContext(client));
      case 'projects': return reply(await listTrackerProjects(client));
      case 'issues': return reply(await (repository ? listRepositoryIssues : listTrackerIssues)(client, input.data));
      case 'issue': return reply(await (repository ? readRepositoryIssue : readTrackerIssue)(client, input.data.id));
      case 'issue-status': return reply(await (repository ? readRepositoryIssueStatus : readTrackerIssueStatus)(client, input.data.id));
      case 'pulls': return reply(await listPulls(client, input.data));
      case 'pull': return reply(await readPull(client, input.data.id));
      case 'pull-status': return reply(await readPullStatus(client, input.data.id));
      case 'pull-files': return reply(await readPullFiles(client, input.data.id, input.data.head, input.data.cursor));
      case 'pull-discussion': return reply(await readPullDiscussion(client, input.data.id));
      case 'pull-checks': return reply(await readPullChecks(client, input.data.id, input.data.head));
      case 'pull-jobs': return reply(await readPullJobs(client, input.data.id, input.data.head, input.data.run, input.data.cursor));
      case 'pull-log': return reply(await readPullLog(client, input.data.id, input.data.head, input.data.run, input.data.job));
    }
  } catch (error) { return failure(error); }
}

export async function POST(request: NextRequest) {
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    return reply({ error: 'Expected a JSON request.' }, 415);
  }
  const raw = await request.text();
  if (raw.length > 200_000) return reply({ error: 'The request is too large.' }, 413);
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return reply({ error: 'Invalid JSON request.' }, 400); }
  const parsed = submissionSchema.safeParse(json);
  if (!parsed.success) return reply({ error: 'Confirm the action and check the submitted values.' }, 400);
  try {
    const { scope, targetKey, connectionVersion, input } = parsed.data;
    const client = await resolveDevelopment(scope, request.signal);
    if (targetKey !== client.target.key || connectionVersion !== client.target.connectionVersion) {
      return reply({ error: 'The remote or account changed. Refresh and confirm the action again.' }, 409);
    }
    const repository = client.target.provider === 'github' || client.target.provider === 'gitlab';
    switch (input.action) {
      case 'create-issue':
      case 'comment-issue':
      case 'transition-issue':
        return reply(await (repository ? writeRepositoryIssue : writeTrackerIssue)(client, input));
      case 'rerun-pull-checks': return reply(await rerunPullChecks(client, input));
      default: return reply(await writePull(client, input));
    }
  } catch (error) { return failure(error); }
}
