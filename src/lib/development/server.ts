import { getConnectorRecord } from '../connectors/store';
import { connectorBaseUrl, requestConnectorApi, ConnectorApiError } from '../connectors/runtime';
import { readGitRemote } from '../git/server';
import { providerEndpoints, providerNames, type DevelopmentContext, type DevelopmentScope, type DevelopmentTarget, type MergeMethod, type Provider } from './types';

export class DevelopmentError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

function parseGitRemote(value: string) {
  const scp = /^(?:[^/@:]+@)?([a-z0-9.-]+):([^/].*)$/i.exec(value);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value);
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) || !url.hostname) return null;
    const parts = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').map(decodeURIComponent);
    if (parts.length < 2 || parts.some(part => !/^[\w.-]+$/.test(part) || part === '.' || part === '..')) return null;
    return { host: url.host.toLowerCase(), hostname: url.hostname.toLowerCase(), project: parts.join('/'), parts };
  } catch { return null; }
}

function apiUrl(value: string) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) return null;
    return url;
  } catch { return null; }
}

export async function resolveDevelopment(scope: DevelopmentScope, signal?: AbortSignal) {
  const profiles = {
    github: getConnectorRecord('github'), gitlab: getConnectorRecord('gitlab'),
    jira: getConnectorRecord('jira'), linear: getConnectorRecord('linear'),
  };
  const api = (provider: Provider) => profiles[provider] ? apiUrl(connectorBaseUrl(profiles[provider])) : apiUrl(providerEndpoints[provider]);
  let provider: Provider;
  let project: string;
  let host: string;
  let matches = true;
  if (scope.tracker === 'linear' || scope.tracker === 'jira') {
    provider = scope.tracker;
    host = api(provider)?.host || '';
    project = (scope.project || '').trim().toUpperCase();
    if (project && !/^[A-Z][A-Z0-9_-]{0,31}$/.test(project)) throw new DevelopmentError('Enter a valid project or team key.');
  } else {
    const remote = parseGitRemote((await readGitRemote(scope.root, scope.remote)).url);
    if (!remote) throw new DevelopmentError('This remote does not point to a supported Git hosting repository.');
    const githubHost = api('github')?.host;
    const gitlabHost = api('gitlab')?.host;
    // Cloud SSH can use alternate ports and GitHub's SSH-only hostname.
    const githubCloud = remote.hostname === 'github.com' || remote.hostname === 'ssh.github.com';
    const gitlabCloud = remote.hostname === 'gitlab.com' || remote.hostname === 'altssh.gitlab.com';
    if (githubCloud || (remote.host === githubHost && remote.host !== gitlabHost)) {
      if (remote.parts.length !== 2) throw new DevelopmentError('A GitHub repository must have an owner and name.');
      provider = 'github';
      host = githubCloud ? 'github.com' : remote.host;
      matches = githubCloud ? githubHost === 'api.github.com' : remote.host === githubHost;
    } else if (gitlabCloud || remote.host === gitlabHost) {
      provider = 'gitlab';
      host = gitlabCloud ? 'gitlab.com' : remote.host;
      matches = host === gitlabHost;
    } else {
      throw new DevelopmentError('This remote is not recognized. For a self-hosted repository, configure the matching GitHub or GitLab API in Connectors.');
    }
    project = provider === 'github' ? remote.project.toLowerCase() : remote.project;
  }
  const profile = profiles[provider];
  const endpoint = api(provider);
  const target: DevelopmentTarget = {
    provider, project, host,
    key: JSON.stringify([provider, host, project, matches && endpoint ? endpoint.href.replace(/\/$/, '') : '']),
    connected: Boolean(matches && endpoint && profile?.connected),
    connectionVersion: profile?.connectedAt || 0,
    apiBase: matches && endpoint ? endpoint.href.replace(/\/$/, '') : providerEndpoints[provider],
  };
  const requireConnection = () => {
    if (!target.connected || !profile) {
      throw new DevelopmentError(`Connect an account for ${host || providerNames[provider]} to continue.`, 428);
    }
    return profile;
  };
  const request = (pathname: string, options: { method?: string; body?: unknown; query?: Record<string, string | number | boolean> } = {}) =>
    requestConnectorApi(requireConnection(), {
      ...options, path: pathname,
      headers: provider === 'github' ? { accept: 'application/vnd.github+json' } : undefined,
    }, signal);
  const repoPath = provider === 'github' ? `/repos/${project}` : `/projects/${encodeURIComponent(project)}`;
  return { target, request, repoPath, requireConnection, signal, webOrigin: endpoint?.origin || '' };
}

export type DevelopmentClient = Awaited<ReturnType<typeof resolveDevelopment>>;

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
export const string = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
export const identifier = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : string(value);
export const positivePage = (value?: string) => value && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 1;
export const PAGE_SIZE = 25;

export function webUrl(value: unknown) {
  const url = apiUrl(string(value));
  if (url) return url.href;
  // Provider links can include query parameters and review or comment anchors.
  try {
    const next = new URL(string(value));
    return ['https:', 'http:'].includes(next.protocol) && !next.username && !next.password ? next.href : '';
  } catch { return ''; }
}

export function numericId(value: string) {
  if (!/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) throw new DevelopmentError('This item needs a valid number.');
  return value;
}

export function nextPage(headers: Record<string, string>, page: number, count: number, limit = PAGE_SIZE) {
  if ('x-next-page' in headers) return /^[1-9]\d*$/.test(headers['x-next-page']) ? headers['x-next-page'] : undefined;
  if ('link' in headers) return /rel="next"/.test(headers.link) ? String(page + 1) : undefined;
  return count === limit ? String(page + 1) : undefined;
}

export async function linearQuery(client: DevelopmentClient, query: string, variables: Record<string, unknown> = {}) {
  const result = await client.request('/graphql', { method: 'POST', body: { query, variables } });
  const response = object(result.data);
  if (rows(response.errors).length || !response.data) {
    throw new DevelopmentError('Linear could not complete the request. Check the team, item, and account permissions.', 422);
  }
  return object(response.data);
}

export async function developmentContext(client: DevelopmentClient): Promise<DevelopmentContext> {
  const { target, repoPath, request } = client;
  if (!target.connected) return { target };
  const isRepository = target.provider === 'github' || target.provider === 'gitlab';
  const [user, repository] = await Promise.allSettled([
    target.provider === 'linear' ? linearQuery(client, '{ viewer { name email } }').then(data => object(data.viewer)) :
      request(target.provider === 'jira' ? '/rest/api/3/myself' : '/user').then(result => object(result.data)),
    isRepository ? request(repoPath).then(result => object(result.data)) : Promise.resolve({}),
  ]);
  const account = user.status === 'fulfilled' ? {
    name: string(user.value.name || user.value.displayName || user.value.login || user.value.username),
    handle: string(user.value.login || user.value.username || user.value.email || user.value.emailAddress),
  } : client.requireConnection().identity;
  const accountError = user.status === 'rejected' ? errorMessage(user.reason) : undefined;
  const project = repository.status === 'fulfilled' ? object(repository.value) : {};
  const defaultBranch = string(project.default_branch) || undefined;
  let mergeMethods: MergeMethod[] | undefined;
  if (target.provider === 'github') {
    const modes = [['squash', project.allow_squash_merge], ['merge', project.allow_merge_commit], ['rebase', project.allow_rebase_merge]] as const;
    mergeMethods = modes.filter(([, allowed]) => allowed !== false).map(([method]) => method);
  } else if (target.provider === 'gitlab') {
    mergeMethods = project.squash_option === 'always' ? ['squash'] : project.squash_option === 'never' ? ['merge'] : ['squash', 'merge'];
  }
  return { target, account, accountError, defaultBranch, mergeMethods };
}

export function errorMessage(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return 'The provider timed out. Refresh before retrying a submitted action.';
  if (error instanceof TypeError) return 'Could not reach the provider. Check your connection and API endpoint.';
  return error instanceof Error ? error.message : 'The provider could not complete this request.';
}

export function providerFailureStatus(error: ConnectorApiError) {
  return [401, 403, 404, 409, 422, 429].includes(error.status) ? error.status : 502;
}
