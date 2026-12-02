import { checksForPull } from './checks';
import { pullPath, readPull } from './pull-requests';
import { object, rows, string, type DevelopmentClient } from './server';
import type { PullStatus } from './activity';

export async function readPullStatus(client: DevelopmentClient, id: string): Promise<PullStatus> {
  const pull = await readPull(client, id);
  const [checks, reviews] = await Promise.allSettled([
    checksForPull(client, pull),
    client.request(pullPath(client, id) + (client.target.provider === 'github' ? '/reviews' : '/approvals'), {
      query: client.target.provider === 'github' ? { per_page: 50 } : undefined,
    }),
  ]);
  let reviewText = '';
  if (reviews.status === 'fulfilled') {
    if (client.target.provider === 'gitlab') {
      const total = rows(object(reviews.value.data).approved_by).length;
      reviewText = total ? `${total} approval${total === 1 ? '' : 's'}` : 'No approvals';
    } else {
      const latest = new Map<string, string>();
      for (const row of rows(reviews.value.data)) {
        const value = string(row.state);
        const login = string(object(row.user).login);
        if (login && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(value)) latest.set(login, value);
      }
      const decisions = [...latest.values()];
      const total = decisions.filter(value => value === 'APPROVED').length;
      reviewText = decisions.includes('CHANGES_REQUESTED') ? 'Changes requested' : total ? `${total} approval${total === 1 ? '' : 's'}` : 'No approvals';
    }
  }
  const checkState = checks.status === 'fulfilled' && (!checks.value.warnings.length || checks.value.checks.length || checks.value.runs.length)
    ? checks.value.counts : null;
  const { kind, label, title, state, status, author, url, updatedAt } = pull;
  return {
    item: { kind, id, label, title, state, status, author, url, updatedAt },
    head: pull.headSha, base: pull.base, mergeability: pull.mergeability, reviews: reviewText, comments: pull.commentCount, checks: checkState,
  };
}
