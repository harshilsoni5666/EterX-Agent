import { searchPhrase } from './repository-issues';
import { DevelopmentError, identifier, nextPage, numericId, object, PAGE_SIZE, positivePage, rows, string, webUrl, type DevelopmentClient } from './server';
import { itemStateLabel, type DevelopmentResult, type DiffLocation, type ItemComment, type ItemFilter, type ItemPage, type PullDiscussion, type PullFile, type PullMutation, type PullRequest } from './types';

const DIFF_PAGE_SIZE = 20;
const MAX_PATCH_LENGTH = 60_000;
const count = (value: unknown) => typeof value === 'number' && value >= 0 ? value : undefined;
const draftPrefix = /^(?:(?:draft|wip):|\[(?:draft|wip)\]|\((?:draft|wip)\))\s*/i;
type Row = Record<string, unknown>;

export function pullPath(client: DevelopmentClient, id?: string) {
  if (client.target.provider !== 'github' && client.target.provider !== 'gitlab') {
    throw new DevelopmentError('Select a GitHub or GitLab repository.');
  }
  return client.repoPath + (client.target.provider === 'github' ? '/pulls' : '/merge_requests') + (id ? '/' + numericId(id) : '');
}

function pullRequest(row: Row, github: boolean): PullRequest {
  const id = identifier(github ? row.number : row.iid);
  const source = object(row.head);
  const base = object(row.base);
  const refs = object(row.diff_refs);
  const merged = row.state === 'merged' || row.merged === true || Boolean(row.merged_at || object(row.pull_request).merged_at);
  const draft = row.draft === true || row.work_in_progress === true;
  const state = merged ? 'merged' : row.state === 'closed' ? 'closed' : draft ? 'draft' : 'open';
  const mergeStatus = string(github ? row.mergeable_state : row.detailed_merge_status || row.merge_status);
  const mergeability = row.mergeable === false || row.has_conflicts === true || ['dirty', 'conflict', 'cannot_be_merged'].includes(mergeStatus) ? 'conflict'
    : ['blocked', 'behind', 'ci_must_pass', 'ci_still_running', 'not_approved', 'discussions_not_resolved', 'requested_changes', 'need_rebase'].includes(mergeStatus) ? 'blocked'
    : ['clean', 'unstable', 'mergeable', 'can_be_merged', 'has_hooks'].includes(mergeStatus) ? 'ready'
    : 'unknown';
  return {
    kind: 'pull-request', id, label: (github ? '#' : '!') + id, state, status: itemStateLabel(state),
    title: string(row.title, '(Untitled pull request)'), author: string(object(row.user || row.author).login || object(row.author).username),
    url: webUrl(row.html_url || row.web_url), description: string(row.body ?? row.description), updatedAt: string(row.updated_at),
    head: string(github ? source.ref : row.source_branch), base: string(github ? base.ref : row.target_branch),
    headSha: string(github ? source.sha : row.sha || refs.head_sha),
    fork: github && source.repo && object(source.repo).full_name !== object(base.repo).full_name ? string(object(source.repo).full_name) : '',
    mergeability, reviewStatus: mergeStatus.replaceAll('_', ' '),
    fileCount: count(row.changed_files) ?? (typeof row.changes_count === 'string' && /^\d+$/.test(row.changes_count) ? Number(row.changes_count) : undefined),
    additions: count(row.additions), deletions: count(row.deletions),
    commentCount: (count(row.comments) ?? count(row.user_notes_count) ?? 0) + (count(row.review_comments) ?? 0),
    revisionStart: string(refs.start_sha) || undefined, revisionBase: string(refs.base_sha) || undefined,
    pipelineId: identifier(object(row.head_pipeline).id) || undefined,
    providerId: string(row.node_id) || undefined,
  };
}

export async function readPull(client: DevelopmentClient, id: string) {
  const response = await client.request(pullPath(client, id));
  const item = pullRequest(object(response.data), client.target.provider === 'github');
  if (!item.id) throw new DevelopmentError('The provider did not return a pull request.', 502);
  return item;
}

function matchesState(item: PullRequest, state: ItemFilter['state']) {
  if (state === 'all') return true;
  if (state === 'open') return item.state === 'open' || item.state === 'draft';
  return item.state === state;
}

export async function listPulls(client: DevelopmentClient, filter: ItemFilter): Promise<ItemPage<PullRequest>> {
  const path = pullPath(client);
  const github = client.target.provider === 'github';
  const page = positivePage(filter.cursor);
  const exact = /^[#!]?(\d+)$/.exec(filter.search);
  if (exact && !filter.cursor) {
    const item = await readPull(client, exact[1]).catch(error => {
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null;
      throw error;
    });
    return { items: item && matchesState(item, filter.state) ? [item] : [] };
  }
  // The qualified GitHub search can distinguish merged and closed PRs.
  const useSearch = github && (filter.search || filter.state === 'merged' || filter.state === 'closed');
  const qualifier = filter.state === 'closed' ? ' is:closed is:unmerged' : filter.state === 'all' ? '' : ` is:${filter.state}`;
  const response = useSearch
    ? await client.request('/search/issues', { query: { q: `repo:${client.target.project} is:pr${qualifier}${filter.search ? ' ' + searchPhrase(filter.search) : ''}`, sort: 'updated', order: 'desc', per_page: PAGE_SIZE, page } })
    : await client.request(path, { query: github
      ? { state: filter.state, sort: 'updated', direction: 'desc', per_page: PAGE_SIZE, page }
      : { state: filter.state === 'open' ? 'opened' : filter.state, scope: 'all', search: filter.search, order_by: 'updated_at', sort: 'desc', per_page: PAGE_SIZE, page } });
  const items = rows(useSearch ? object(response.data).items : response.data).map(row => pullRequest(row, github)).filter(item => item.id);
  return { items, next: nextPage(response.headers, page, items.length) };
}

export async function readPullAtRevision(client: DevelopmentClient, id: string, expectedHead: string, expectedBase?: string) {
  const item = await readPull(client, id);
  if (item.headSha !== expectedHead || (expectedBase && item.base !== expectedBase)) {
    throw new DevelopmentError('The pull request changed. Refresh it and review the new revision.', 409);
  }
  return item;
}

function countChanges(patch: string, prefix: '+' | '-') {
  return patch.split('\n').filter(line => line.startsWith(prefix) && !line.startsWith(prefix.repeat(3) + ' ')).length;
}

export async function readPullFiles(client: DevelopmentClient, id: string, head: string, cursor?: string): Promise<ItemPage<PullFile>> {
  await readPullAtRevision(client, id, head);
  const github = client.target.provider === 'github';
  const page = positivePage(cursor);
  const response = await client.request(pullPath(client, id) + (github ? '/files' : '/diffs'), {
    query: { per_page: DIFF_PAGE_SIZE, page },
  });
  const items = rows(response.data).map(row => {
    const path = string(github ? row.filename : row.new_path || row.old_path);
    const patch = string(github ? row.patch : row.diff);
    return {
      path, previousPath: string(github ? row.previous_filename : row.old_path, path),
      status: github ? string(row.status, 'modified') : row.deleted_file ? 'removed' : row.new_file ? 'added' : row.renamed_file ? 'renamed' : 'modified',
      additions: count(row.additions) ?? countChanges(patch, '+'), deletions: count(row.deletions) ?? countChanges(patch, '-'),
      patch: patch.slice(0, MAX_PATCH_LENGTH), truncated: patch.length > MAX_PATCH_LENGTH || row.too_large === true || row.collapsed === true,
    };
  }).filter(file => file.path);
  return { items, next: nextPage(response.headers, page, items.length, DIFF_PAGE_SIZE) };
}

function reviewLabel(value: unknown) {
  const status = string(value).toLowerCase();
  return ({ approved: 'Approved', changes_requested: 'Changes requested', commented: 'Commented', dismissed: 'Dismissed' })[status];
}

function makeComment(row: Row, prefix: string, location?: DiffLocation): ItemComment {
  const author = object(row.user || row.author);
  return {
    id: prefix + identifier(row.id), author: string(author.login || author.username), body: string(row.body),
    createdAt: string(row.created_at || row.submitted_at), url: webUrl(row.html_url) || undefined,
    status: reviewLabel(row.state), location,
  };
}

function githubLocation(row: Row): DiffLocation | undefined {
  const path = string(row.path);
  const line = count(row.line ?? row.original_line);
  return path && line ? { path, previousPath: path, line, side: row.side === 'LEFT' ? 'left' : 'right' } : undefined;
}

function gitlabLocation(row: Row): DiffLocation | undefined {
  const pos = object(row.position);
  const path = string(pos.new_path || pos.old_path);
  const left = count(pos.old_line), right = count(pos.new_line);
  return path && (right || left) ? { path, previousPath: string(pos.old_path, path), line: (right || left)!, side: right ? 'right' : 'left' } : undefined;
}

export async function readPullDiscussion(client: DevelopmentClient, id: string): Promise<PullDiscussion> {
  const path = pullPath(client, id);
  const github = client.target.provider === 'github';
  const query = { per_page: PAGE_SIZE };
  if (!github) {
    const response = await client.request(path + '/discussions', { query });
    const groups = rows(response.data);
    const comments = groups.flatMap(group => rows(group.notes).filter(note => !note.system).map(note => makeComment(note, 'note:', gitlabLocation(note))));
    // Approval information is optional for GitLab instances without approval APIs.
    const approvals = await client.request(path + '/approvals').then(result => rows(object(result.data).approved_by).length).catch(() => undefined);
    return { comments: sortComments(comments), more: Boolean(nextPage(response.headers, 1, groups.length)), currentApproval: approvals ? `${approvals} approval${approvals === 1 ? '' : 's'}` : '' };
  }
  const [comments, reviews, inline] = await Promise.all([
    client.request(`${client.repoPath}/issues/${numericId(id)}/comments`, { query }),
    client.request(path + '/reviews', { query }),
    client.request(path + '/comments', { query }),
  ]);
  const reviewRows = rows(reviews.data).filter(row => row.state !== 'PENDING');
  const reviewerStates = new Map<string, string>();
  for (const review of reviewRows) {
    const user = string(object(review.user).login);
    const status = string(review.state);
    if (user && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(status)) reviewerStates.set(user, status);
  }
  const states = [...reviewerStates.values()];
  const approvals = states.filter(state => state === 'APPROVED').length;
  return {
    comments: sortComments([
      ...rows(comments.data).map(row => makeComment(row, 'comment:')),
      ...reviewRows.map(row => makeComment(row, 'review:')),
      ...rows(inline.data).map(row => makeComment(row, 'inline:', githubLocation(row))),
    ]),
    more: [comments, reviews, inline].some(response => nextPage(response.headers, 1, rows(response.data).length)),
    currentApproval: states.includes('CHANGES_REQUESTED') ? 'Changes requested' : approvals ? `${approvals} approval${approvals === 1 ? '' : 's'}` : '',
  };
}

const sortComments = (comments: ItemComment[]) => comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

async function updatePullState(client: DevelopmentClient, item: PullRequest, path: string, state: 'ready' | 'draft' | 'close' | 'reopen'): Promise<DevelopmentResult> {
  const github = client.target.provider === 'github';
  const valid = { ready: ['draft'], draft: ['open'], close: ['open', 'draft'], reopen: ['closed'] };
  if (!valid[state].includes(item.state)) throw new DevelopmentError('The request is no longer in a state that allows this action.', 409);
  if (state === 'close' || state === 'reopen') {
    const { data } = await client.request(path, { method: github ? 'PATCH' : 'PUT', body: github ? { state: state === 'close' ? 'closed' : 'open' } : { state_event: state } });
    return { message: state === 'close' ? 'Request closed.' : 'Request reopened.', item: pullRequest(object(data), github) };
  }
  if (!github) {
    const title = state === 'draft' ? 'Draft: ' + item.title : item.title.replace(draftPrefix, '').trim();
    if (!title || title.length > 255) throw new DevelopmentError('Edit the title before changing the draft status.', 422);
    const { data } = await client.request(path, { method: 'PUT', body: { title } });
    return { message: state === 'draft' ? 'Moved to draft.' : 'Ready for review.', item: pullRequest(object(data), false) };
  }
  if (!item.providerId) throw new DevelopmentError('GitHub did not return the identifier needed to change draft status.', 422);
  const operation = state === 'draft' ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
  const graphqlPath = client.target.host === 'github.com' ? '/graphql' : client.webOrigin + '/api/graphql';
  const { data } = await client.request(graphqlPath, {
    method: 'POST', body: {
      query: `mutation($id: ID!) { ${operation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`,
      variables: { id: item.providerId },
    },
  });
  const response = object(data);
  const draft = object(object(object(response.data)[operation]).pullRequest).isDraft;
  if (rows(response.errors).length || typeof draft !== 'boolean' || draft !== (state === 'draft')) {
    throw new DevelopmentError('GitHub could not change draft status. Check the account’s pull request permissions.', 422);
  }
  const next = draft ? 'draft' : 'open';
  return { message: draft ? 'Moved to draft.' : 'Ready for review.', item: { ...item, state: next, status: itemStateLabel(next) } };
}

export async function writePull(client: DevelopmentClient, input: PullMutation): Promise<DevelopmentResult> {
  const github = client.target.provider === 'github';
  if (input.action === 'create-pull') {
    if (input.head === input.base) throw new DevelopmentError('Choose different source and target branches.');
    const response = await client.request(pullPath(client), { method: 'POST', body: github
      ? { head: input.head, base: input.base, title: input.title, body: input.body, draft: input.draft }
      : { source_branch: input.head, target_branch: input.base, title: input.draft && !draftPrefix.test(input.title) ? 'Draft: ' + input.title : input.title, description: input.body } });
    return { message: github ? 'Pull request created.' : 'Merge request created.', item: pullRequest(object(response.data), github) };
  }
  const path = pullPath(client, input.id);
  if (input.action === 'comment-pull') {
    const discussion = github ? `${client.repoPath}/issues/${numericId(input.id)}/comments` : path + '/notes';
    if (github) await readPull(client, input.id);
    await client.request(discussion, { method: 'POST', body: { body: input.body } });
    return { message: 'Comment posted.' };
  }
  const item = await readPullAtRevision(client, input.id, input.expectedHead, input.expectedBase);
  if (input.action === 'set-pull-state') return updatePullState(client, item, path, input.state);
  if (input.action === 'update-pull') {
    const title = !github && item.state === 'draft' && !draftPrefix.test(input.title) ? 'Draft: ' + input.title : input.title;
    if (title.length > 255) throw new DevelopmentError('Shorten the title to fit the provider’s draft prefix.', 422);
    const { data } = await client.request(path, { method: github ? 'PATCH' : 'PUT', body: { title, [github ? 'body' : 'description']: input.body } });
    return { message: 'Request details updated.', item: pullRequest(object(data), github) };
  }
  if (input.action === 'comment-pull-line') {
    const { location } = input;
    if (github) {
      await client.request(path + '/comments', {
        method: 'POST', body: { body: input.body, commit_id: item.headSha, path: location.path, line: location.line, side: location.side === 'left' ? 'LEFT' : 'RIGHT' },
      });
    } else {
      if (!item.revisionStart || !item.revisionBase) throw new DevelopmentError('GitLab is still preparing this diff. Try refreshing the merge request.', 409);
      await client.request(path + '/discussions', {
        method: 'POST', body: { body: input.body, position: {
          position_type: 'text', base_sha: item.revisionBase, start_sha: item.revisionStart, head_sha: item.headSha,
          new_path: location.path, old_path: location.previousPath,
          new_line: location.side === 'right' ? location.line : location.contextLine,
          old_line: location.side === 'left' ? location.line : location.contextLine,
        } },
      });
    }
    return { message: 'Line comment posted.' };
  }
  if (input.action === 'review-pull') {
    if (input.verdict !== 'approve' && !input.body) throw new DevelopmentError('Add a note for this review.');
    if (item.state !== 'open' && item.state !== 'draft') throw new DevelopmentError('This request has already closed.', 409);
    if (github) {
      const event = { approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES', comment: 'COMMENT' }[input.verdict];
      await client.request(path + '/reviews', { method: 'POST', body: { event, body: input.body || undefined, commit_id: item.headSha } });
    } else {
      if (input.verdict === 'request-changes') throw new DevelopmentError('Submit a review note on this GitLab instance.');
      if (input.verdict === 'approve') {
        await client.request(path + '/approve', { method: 'POST', body: { sha: item.headSha } });
      }
      if (input.body) {
        try { await client.request(path + '/notes', { method: 'POST', body: { body: input.body } }); }
        catch (error) {
          if (input.verdict === 'comment') throw error;
          return { message: 'Review submitted. GitLab could not post its note. Refresh before adding it separately.' };
        }
      }
    }
    return { message: 'Review submitted.' };
  }
  if (item.state !== 'open' || item.mergeability === 'conflict') throw new DevelopmentError('This request cannot be merged in its current state.', 409);
  if (!github && input.method === 'rebase') throw new DevelopmentError('Choose a merge method supported by this GitLab project.');
  const response = await client.request(path + '/merge', { method: 'PUT',
    body: github ? { sha: item.headSha, merge_method: input.method } : { sha: item.headSha, squash: input.method === 'squash' },
  });
  const result = object(response.data);
  if (github && result.merged !== true) throw new DevelopmentError(string(result.message, 'GitHub did not merge the pull request.'), 409);
  const merged = github || result.state === 'merged';
  return {
    message: merged ? 'Changes merged.' : 'Merge submitted. Refresh to see the result.',
    item: merged ? { ...item, state: 'merged' as const, status: 'Merged' } : item,
  };
}
