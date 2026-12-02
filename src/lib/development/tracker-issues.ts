import { DevelopmentError, identifier, linearQuery, object, PAGE_SIZE, rows, string, webUrl, type DevelopmentClient } from './server';
import type { Issue, IssueDetail, IssueMutation, ItemFilter, ItemPage } from './types';

const jiraFields = ['summary', 'status', 'reporter', 'assignee', 'labels', 'updated', 'project'];
const linearFields = `id identifier title url updatedAt creator { name } assignee { name }
  team { key } state { id name type } labels(first: 30) { nodes { name } }`;
const closedLinearStates = ['completed', 'canceled'];

function projectKey(client: DevelopmentClient) {
  if (!client.target.project) throw new DevelopmentError('Choose a Jira project or Linear team first.');
  return client.target.project;
}

function jiraDoc(value: string) {
  return { type: 'doc', version: 1, content: value.split(/\r?\n/).map(line => ({
    type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [],
  })) };
}

function docText(value: unknown): string {
  if (typeof value === 'string') return value;
  const node = object(value);
  if (node.type === 'text') return string(node.text);
  if (node.type === 'hardBreak') return '\n';
  const children = Array.isArray(node.content) ? node.content.map(docText) : [];
  return children.join(['doc', 'bulletList', 'orderedList', 'listItem', 'blockquote'].includes(string(node.type)) ? '\n' : '');
}

function jiraIssue(row: Record<string, unknown>, client: DevelopmentClient): Issue {
  const fields = object(row.fields);
  const status = object(fields.status);
  const id = string(row.key);
  return {
    kind: 'issue', id, label: id, title: string(fields.summary, '(Untitled issue)'),
    description: docText(fields.description), author: string(object(fields.reporter).displayName),
    state: object(status.statusCategory).key === 'done' ? 'closed' : 'open', status: string(status.name, 'Open'),
    url: id && client.webOrigin ? webUrl(client.webOrigin + '/browse/' + encodeURIComponent(id)) : '',
    updatedAt: string(fields.updated), labels: Array.isArray(fields.labels) ? fields.labels.filter((value): value is string => typeof value === 'string') : [],
    assignees: [string(object(fields.assignee).displayName)].filter(Boolean),
  };
}

function linearIssue(row: Record<string, unknown>): Issue {
  const id = string(row.id);
  const state = object(row.state);
  return {
    kind: 'issue', id, label: string(row.identifier), title: string(row.title, '(Untitled issue)'),
    description: string(row.description), author: string(object(row.creator).name),
    state: closedLinearStates.includes(string(state.type)) ? 'closed' : 'open', status: string(state.name, 'Open'),
    url: webUrl(row.url), updatedAt: string(row.updatedAt),
    labels: rows(object(row.labels).nodes).map(label => string(label.name)).filter(Boolean),
    assignees: [string(object(row.assignee).name)].filter(Boolean),
  };
}

function jqlString(value: string) {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ') + '"';
}

export async function listTrackerProjects(client: DevelopmentClient) {
  if (client.target.provider === 'linear') {
    const data = await linearQuery(client, '{ teams(first: 100) { nodes { key name } } }');
    return rows(object(data.teams).nodes).map(team => ({ key: string(team.key), name: string(team.name) })).filter(item => item.key);
  }
  if (client.target.provider !== 'jira') throw new DevelopmentError('Select Jira or Linear.');
  const { data } = await client.request('/rest/api/3/project/search', { query: { maxResults: 50, orderBy: 'name' } });
  return rows(object(data).values).map(project => ({ key: string(project.key), name: string(project.name) })).filter(item => item.key);
}

export async function listTrackerIssues(client: DevelopmentClient, filter: ItemFilter): Promise<ItemPage<Issue>> {
  const project = projectKey(client);
  if (client.target.provider === 'jira') {
    const clauses = ['project = ' + jqlString(project)];
    if (filter.state !== 'all') clauses.push('statusCategory ' + (filter.state === 'closed' ? '=' : '!=') + ' Done');
    if (filter.search) {
      const key = filter.search.toUpperCase();
      clauses.push(key.startsWith(project + '-') && /^\d+$/.test(key.slice(project.length + 1))
        ? 'key = ' + jqlString(key) : 'text ~ ' + jqlString(filter.search));
    }
    const { data } = await client.request('/rest/api/3/search/jql', {
      method: 'POST', body: { jql: clauses.join(' AND ') + ' ORDER BY updated DESC', maxResults: PAGE_SIZE, fields: jiraFields, nextPageToken: filter.cursor },
    });
    return { items: rows(object(data).issues).map(row => jiraIssue(row, client)), next: string(object(data).nextPageToken) || undefined };
  }
  const match = new RegExp('^' + project + '-(\\d+)$', 'i').exec(filter.search);
  const search = filter.search ? {
    or: [{ title: { containsIgnoreCase: filter.search } }, { description: { containsIgnoreCase: filter.search } },
      ...(match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) <= 2_147_483_647 ? [{ number: { eq: Number(match[1]) } }] : [])],
  } : {};
  const data = await linearQuery(client, `query($first: Int!, $after: String, $filter: IssueFilter!) {
    issues(first: $first, after: $after, filter: $filter, orderBy: updatedAt) {
      nodes { ${linearFields} } pageInfo { hasNextPage endCursor }
    }
  }`, {
    first: PAGE_SIZE, after: filter.cursor, filter: { team: { key: { eq: project } }, ...search,
      ...(filter.state === 'all' ? {} : { state: { type: { [filter.state === 'closed' ? 'in' : 'nin']: closedLinearStates } } }),
    },
  });
  const issues = object(data.issues);
  const page = object(issues.pageInfo);
  return { items: rows(issues.nodes).map(linearIssue), next: page.hasNextPage ? string(page.endCursor) || undefined : undefined };
}

async function jiraResource(client: DevelopmentClient, id: string) {
  const project = projectKey(client);
  if (!id.toUpperCase().startsWith(project + '-') || !/^\d+$/.test(id.slice(project.length + 1))) {
    throw new DevelopmentError('This issue does not belong to the selected Jira project.', 404);
  }
  const path = '/rest/api/3/issue/' + encodeURIComponent(id);
  const result = await client.request(path, { query: { fields: [...jiraFields, 'description'].join(',') } });
  const row = object(result.data);
  if (object(object(row.fields).project).key !== project) throw new DevelopmentError('This issue moved to another Jira project.', 409);
  return { path, row };
}

async function linearResource(client: DevelopmentClient, id: string) {
  const project = projectKey(client);
  const data = await linearQuery(client, `query($id: String!, $count: Int!) {
    issue(id: $id) { ${linearFields} description
      team { key states(first: 100) { nodes { id name position } } }
      comments(first: $count, orderBy: createdAt) { nodes { id body createdAt url user { name } botActor { name } } pageInfo { hasNextPage } }
    }
  }`, { id, count: PAGE_SIZE });
  const row = object(data.issue);
  if (object(row.team).key !== project) throw new DevelopmentError('This issue does not belong to the selected Linear team.', 404);
  return row;
}

export async function readTrackerIssueStatus(client: DevelopmentClient, id: string) {
  if (client.target.provider === 'jira') return jiraIssue((await jiraResource(client, id)).row, client);
  const data = await linearQuery(client, `query($id: String!) { issue(id: $id) { ${linearFields} } }`, { id });
  const row = object(data.issue);
  if (object(row.team).key !== projectKey(client)) throw new DevelopmentError('This issue does not belong to the selected Linear team.', 404);
  return linearIssue(row);
}

export async function readTrackerIssue(client: DevelopmentClient, id: string): Promise<IssueDetail> {
  if (client.target.provider === 'jira') {
    const { path, row } = await jiraResource(client, id);
    const [messages, workflow] = await Promise.all([
      client.request(path + '/comment', { query: { maxResults: PAGE_SIZE, orderBy: '-created' } }),
      client.request(path + '/transitions').then(result => ({ items: rows(object(result.data).transitions) })).catch(() => ({ items: [], error: 'Jira could not load available status changes.' })),
    ]);
    const comments = object(messages.data);
    return {
      ...jiraIssue(row, client),
      comments: rows(comments.comments).reverse().map(comment => ({
        id: identifier(comment.id), author: string(object(comment.author).displayName),
        body: docText(comment.body), createdAt: string(comment.created),
      })),
      moreComments: Number(comments.total) > PAGE_SIZE,
      transitions: workflow.items.map(transition => ({ id: identifier(transition.id), name: string(transition.name) })).filter(transition => transition.id),
      transitionError: 'error' in workflow ? workflow.error : undefined,
    };
  }
  const row = await linearResource(client, id);
  const comments = object(row.comments);
  return {
    ...linearIssue(row),
    comments: rows(comments.nodes).map(comment => ({
      id: identifier(comment.id), author: string(object(comment.user || comment.botActor).name),
      body: string(comment.body), createdAt: string(comment.createdAt), url: webUrl(comment.url),
    })).sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    moreComments: object(comments.pageInfo).hasNextPage === true,
    transitions: rows(object(object(row.team).states).nodes).filter(state => state.id !== object(row.state).id)
      .sort((left, right) => Number(left.position) - Number(right.position))
      .map(state => ({ id: string(state.id), name: string(state.name) })).filter(state => state.id),
  };
}

export async function writeTrackerIssue(client: DevelopmentClient, input: IssueMutation) {
  const project = projectKey(client);
  if (client.target.provider === 'jira') {
    if (input.action === 'create-issue') {
      const { data } = await client.request('/rest/api/3/issue/createmeta/' + encodeURIComponent(project) + '/issuetypes');
      const types = rows(object(data).issueTypes).filter(type => type.subtask !== true);
      const selected = types.find(type => ['task', 'story', 'bug'].includes(string(type.name).toLowerCase())) || types[0];
      if (!selected) throw new DevelopmentError('Jira did not return an issue type you can create in this project.', 422);
      const response = await client.request('/rest/api/3/issue', { method: 'POST', body: {
        fields: { project: { key: project }, summary: input.title, issuetype: { id: identifier(selected.id) }, ...(input.body ? { description: jiraDoc(input.body) } : {}) },
      } });
      const id = string(object(response.data).key);
      const item = jiraIssue({ key: id, fields: { summary: input.title, description: input.body } }, client);
      return { message: id ? `Created ${id}.` : 'Issue created.', item: id ? item : undefined };
    }
    const { path, row } = await jiraResource(client, input.id);
    if (input.action === 'comment-issue') {
      const isServiceDesk = object(object(row.fields).project).projectTypeKey === 'service_desk';
      await client.request(path + '/comment', { method: 'POST', body: {
        body: jiraDoc(input.body), ...(isServiceDesk ? { properties: [{ key: 'sd.public.comment', value: { internal: true } }] } : {}),
      } });
      return { message: isServiceDesk ? 'Internal note posted.' : 'Comment posted.' };
    }
    await client.request(path + '/transitions', { method: 'POST', body: { transition: { id: input.transition } } });
    return { message: 'Issue status updated.' };
  }
  if (input.action === 'create-issue') {
    const lookup = await linearQuery(client, 'query($key: String!) { teams(first: 1, filter: { key: { eq: $key } }) { nodes { id } } }', { key: project });
    const teamId = string(rows(object(lookup.teams).nodes)[0]?.id);
    if (!teamId) throw new DevelopmentError('This Linear team could not be found.', 404);
    const result = await linearQuery(client, `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${linearFields} } } }`,
      { input: { teamId, title: input.title, description: input.body } });
    const created = object(result.issueCreate);
    if (created.success !== true) throw new DevelopmentError('Linear could not create this issue.', 422);
    return { message: 'Issue created.', item: linearIssue(object(created.issue)) };
  }
  const row = await linearResource(client, input.id);
  if (input.action === 'comment-issue') {
    const result = await linearQuery(client, 'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: row.id, body: input.body } });
    if (object(result.commentCreate).success !== true) throw new DevelopmentError('Linear could not post this comment.', 422);
    return { message: 'Comment posted.' };
  }
  if (!rows(object(object(row.team).states).nodes).some(state => state.id === input.transition)) {
    throw new DevelopmentError('Choose an available status for this Linear team.');
  }
  const result = await linearQuery(client, 'mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
    { id: row.id, input: { stateId: input.transition } });
  if (object(result.issueUpdate).success !== true) throw new DevelopmentError('Linear could not update the issue.', 422);
  return { message: 'Issue status updated.' };
}
