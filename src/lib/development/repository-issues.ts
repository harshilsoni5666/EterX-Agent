import { DevelopmentError, identifier, nextPage, numericId, object, PAGE_SIZE, positivePage, rows, string, webUrl, type DevelopmentClient } from './server';
import type { Issue, IssueDetail, IssueMutation, ItemComment, ItemFilter, ItemPage } from './types';

type RecordRow = Record<string, unknown>;

function issueFromRow(row: RecordRow, github: boolean): Issue {
  const id = identifier(github ? row.number : row.iid);
  const closed = row.state === 'closed';
  const author = object(row[github ? 'user' : 'author']);
  return {
    kind: 'issue', id, label: '#' + id, title: string(row.title, '(Untitled issue)'),
    description: string(row[github ? 'body' : 'description']), author: string(author.login || author.username),
    state: closed ? 'closed' : 'open', status: closed ? 'Closed' : 'Open',
    url: webUrl(github ? row.html_url : row.web_url), updatedAt: string(row.updated_at),
    labels: Array.isArray(row.labels) ? row.labels.map(label => string(typeof label === 'string' ? label : object(label).name)).filter(Boolean) : [],
    assignees: rows(row.assignees).map(user => string(user.login || user.username)).filter(Boolean),
  };
}

export const searchPhrase = (value: string) => '"' + value.replace(/["\\]/g, ' ').trim() + '"';

export async function listRepositoryIssues(client: DevelopmentClient, filter: ItemFilter): Promise<ItemPage<Issue>> {
  const github = client.target.provider === 'github';
  const page = positivePage(filter.cursor);
  const needle = /^#?(\d+)$/.exec(filter.search);
  if (needle?.[1] && !filter.cursor) {
    const resource = await issueResource(client, needle[1]).catch(error => {
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null;
      throw error;
    });
    const item = resource ? issueFromRow(resource.row, github) : undefined;
    return { items: item && (filter.state === 'all' || item.state === filter.state) ? [item] : [] };
  }
  const state = filter.state === 'all' ? '' : ' is:' + filter.state;
  const search = filter.search ? ' ' + searchPhrase(filter.search) : '';
  const response = github
    ? await client.request('/search/issues', { query: { q: `repo:${client.target.project} is:issue${state}${search}`, sort: 'updated', order: 'desc', per_page: PAGE_SIZE, page } })
    : await client.request(client.repoPath + '/issues', {
      query: { scope: 'all', state: filter.state === 'open' ? 'opened' : filter.state, order_by: 'updated_at', sort: 'desc', search: filter.search, per_page: PAGE_SIZE, page },
    });
  const items = rows(github ? object(response.data).items : response.data).map(row => issueFromRow(row, github)).filter(item => item.id);
  return { items, next: nextPage(response.headers, page, items.length) };
}

async function issueResource(client: DevelopmentClient, id: string) {
  const path = client.repoPath + '/issues/' + numericId(id);
  const { data } = await client.request(path);
  const row = object(data);
  if (row.pull_request || !row.title) throw new DevelopmentError('This issue could not be found in the selected repository.', 404);
  return { path, row };
}

export async function readRepositoryIssueStatus(client: DevelopmentClient, id: string) {
  const { row } = await issueResource(client, id);
  return issueFromRow(row, client.target.provider === 'github');
}

export async function readRepositoryIssue(client: DevelopmentClient, id: string): Promise<IssueDetail> {
  const github = client.target.provider === 'github';
  const { path, row } = await issueResource(client, id);
  const item = issueFromRow(row, github);
  const total = Number(github ? row.comments : row.user_notes_count) || 0;
  const page = github ? Math.max(1, Math.ceil(total / PAGE_SIZE)) : 1;
  const response = await client.request(path + (github ? '/comments' : '/notes'), {
    query: { per_page: PAGE_SIZE, page, ...(github ? {} : { sort: 'desc', order_by: 'created_at' }) },
  });
  const comments: ItemComment[] = rows(response.data).filter(note => !note.system).map(note => ({
    id: identifier(note.id), author: string(object(note.user || note.author).login || object(note.author).username),
    body: string(note.body), createdAt: string(note.created_at), url: webUrl(note.html_url),
  }));
  return {
    ...item, comments: github ? comments : comments.reverse(), moreComments: total > PAGE_SIZE || Boolean(nextPage(response.headers, page, comments.length)),
    transitions: item.state === 'closed' ? [{ id: 'reopen', name: 'Reopen issue' }] : [{ id: 'close', name: 'Close issue' }],
  };
}

export async function writeRepositoryIssue(client: DevelopmentClient, input: IssueMutation) {
  const github = client.target.provider === 'github';
  if (input.action === 'create-issue') {
    const response = await client.request(client.repoPath + '/issues', {
      method: 'POST', body: { title: input.title, [github ? 'body' : 'description']: input.body },
    });
    return { message: 'Issue created.', item: issueFromRow(object(response.data), github) };
  }
  const { path } = await issueResource(client, input.id);
  if (input.action === 'comment-issue') {
    await client.request(path + (github ? '/comments' : '/notes'), { method: 'POST', body: { body: input.body } });
    return { message: 'Comment posted.' };
  }
  if (!['close', 'reopen'].includes(input.transition)) throw new DevelopmentError('Select a valid issue transition.');
  const response = await client.request(path, {
    method: github ? 'PATCH' : 'PUT',
    body: github ? { state: input.transition === 'close' ? 'closed' : 'open' } : { state_event: input.transition },
  });
  return { message: 'Issue status updated.', item: issueFromRow(object(response.data), github) };
}
