import { developmentContext, resolveDevelopment } from '../development/server';
import { pullPath, writePull } from '../development/pull-requests';
import type { GitPullRequestReceipt } from './types';

function readCommitSubjects(output: string): Array<{ subject: string; body: string }> {
  const entries = output.split('\0');
  const commits: Array<{ subject: string; body: string }> = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const subject = (entries[i] || '').trim();
    const body = (entries[i + 1] || '').trim();
    if (subject) commits.push({ subject, body });
  }
  return commits;
}

export async function developPullRequestFromStacked({
  root,
  remote,
  branch,
  baseBranch: localBaseBranch,
  fallbackSubject,
  runGit,
  createGitError,
  runGhFallback,
}: {
  root: string;
  remote: string;
  branch: string;
  baseBranch: string;
  fallbackSubject: string;
  runGit: (root: string, args: string[], network?: boolean, input?: string) => Promise<string>;
  createGitError: (message: string, status?: number, code?: string) => Error;
  runGhFallback: (root: string, branch: string, baseBranch: string, title: string, body: string) => Promise<GitPullRequestReceipt | null>;
}): Promise<GitPullRequestReceipt> {
  const client = await resolveDevelopment({ root, remote }).catch(() => null);

  if (client?.target.connected) {
    const context = await developmentContext(client).catch(() => ({ target: client.target, defaultBranch: undefined }));
    const baseBranch = context.defaultBranch || localBaseBranch || 'main';
    if (branch === baseBranch) {
      throw createGitError(`${baseBranch} is the base branch. Check out a feature branch to create a pull request.`, 400);
    }

    const github = client.target.provider === 'github';
    const owner = client.target.project.split('/')[0] || '';
    const existingResponse = await client.request(pullPath(client), {
      query: github
        ? { state: 'open', head: owner ? `${owner}:${branch}` : branch, per_page: 5 }
        : { state: 'opened', source_branch: branch, per_page: 5 },
    }).catch(() => null);
    const existingRows = Array.isArray(existingResponse?.data) ? existingResponse.data : [];
    const existing = existingRows.find((row: any) => {
      const headRef = github ? row?.head?.ref : row?.source_branch;
      return headRef === branch;
    });
    if (existing?.html_url || existing?.web_url) {
      return {
        status: 'opened_existing',
        id: String(github ? existing.number : existing.iid || ''),
        url: String(existing.html_url || existing.web_url),
        title: typeof existing.title === 'string' ? existing.title : undefined,
        headBranch: branch,
        baseBranch: String((github ? existing.base?.ref : existing.target_branch) || baseBranch),
      };
    }

    const { title, body } = await buildPrContent(root, branch, baseBranch, fallbackSubject, runGit);
    const created = await writePull(client, {
      action: 'create-pull',
      title,
      body,
      head: branch,
      base: baseBranch,
      draft: false,
    });
    if (!created.item?.url) {
      throw createGitError('Pull request was created, but no URL was returned.', 502);
    }
    return {
      status: 'created',
      id: created.item.id,
      url: created.item.url,
      title: created.item.title,
      headBranch: branch,
      baseBranch,
    };
  }

  const baseBranch = localBaseBranch || 'main';
  if (branch === baseBranch) {
    throw createGitError(`${baseBranch} is the base branch. Check out a feature branch to create a pull request.`, 400);
  }
  const { title, body } = await buildPrContent(root, branch, baseBranch, fallbackSubject, runGit);
  const ghReceipt = await runGhFallback(root, branch, baseBranch, title, body);
  if (ghReceipt) return ghReceipt;

  throw createGitError(
    'Connect GitHub or GitLab in Connectors (or sign in with GitHub CLI) to create a pull request.',
    428,
    'connector-required',
  );
}

async function buildPrContent(
  root: string,
  branch: string,
  baseBranch: string,
  fallbackSubject: string,
  runGit: (root: string, args: string[], network?: boolean, input?: string) => Promise<string>,
): Promise<{ title: string; body: string }> {
  const baseCandidates = [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`, baseBranch];
  let range = '';
  for (const candidate of baseCandidates) {
    const resolved = await runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', candidate]).then(v => v.trim(), () => '');
    if (resolved) {
      range = `${resolved}..HEAD`;
      break;
    }
  }
  const logOutput = range
    ? await runGit(root, ['log', '-z', '--max-count=12', '--format=%s%x00%b', range, '--']).catch(() => '')
    : '';
  const commits = readCommitSubjects(logOutput);
  if (commits.length === 1) {
    return {
      title: commits[0]!.subject.slice(0, 240),
      body: commits[0]!.body,
    };
  }
  if (commits.length > 1) {
    const summaryTitle = commits[0]!.subject.slice(0, 240);
    const body = ['Changes:', ...commits.map(c => `- ${c.subject}`)].join('\n');
    return { title: summaryTitle, body };
  }
  const readableBranch = branch.replace(/^[^/]+\//, '').replace(/[-_]+/g, ' ').trim();
  return {
    title: (fallbackSubject || readableBranch || branch).slice(0, 240),
    body: '',
  };
}
