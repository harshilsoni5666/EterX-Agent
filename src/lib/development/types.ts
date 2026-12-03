export const providers = ['github', 'gitlab', 'jira', 'linear'] as const;
export type Provider = typeof providers[number];
export type DevelopmentView = 'pull-requests' | 'issues';
export const developmentViewNames: Record<DevelopmentView, string> = { 'pull-requests': 'Pull requests', issues: 'Issues' };
export const isDevelopmentView = (view: string): view is DevelopmentView => view === 'pull-requests' || view === 'issues';
export const providerNames: Record<Provider, string> = { github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', linear: 'Linear' };
export const providerEndpoints: Record<Provider, string> = {
  github: 'https://api.github.com', gitlab: 'https://gitlab.com/api/v4', jira: '', linear: 'https://api.linear.app',
};
export type Tracker = 'repository' | 'jira' | 'linear';

export type DevelopmentScope = {
  root: string;
  remote: string;
  tracker?: Tracker;
  project?: string;
};

export type DevelopmentTarget = {
  key: string;
  provider: Provider;
  project: string;
  host: string;
  connected: boolean;
  connectionVersion: number;
  apiBase?: string;
};

export type DevelopmentAccount = { name: string; handle: string };
export type DevelopmentContext = {
  target: DevelopmentTarget;
  account?: DevelopmentAccount;
  accountError?: string;
  defaultBranch?: string;
  mergeMethods?: MergeMethod[];
};
export type ItemKind = 'issue' | 'pull-request';
export type ItemState = 'open' | 'closed' | 'draft' | 'merged';
export type WorkItem = {
  kind: ItemKind;
  id: string;
  label: string;
  title: string;
  state: ItemState;
  status: string;
  author: string;
  url: string;
  updatedAt: string;
};

export type DiffLocation = { path: string; previousPath: string; line: number; side: 'left' | 'right'; contextLine?: number };
export type ItemComment = { id: string; author: string; body: string; createdAt: string; url?: string; status?: string; location?: DiffLocation };
export type Issue = WorkItem & {
  kind: 'issue';
  description: string;
  labels: string[];
  assignees: string[];
};
export type IssueDetail = Issue & {
  comments: ItemComment[];
  moreComments: boolean;
  transitions: { id: string; name: string }[];
  transitionError?: string;
};
export type ItemPage<T> = { items: T[]; next?: string };
export type ItemFilter = { state: 'open' | 'closed' | 'merged' | 'all'; search: string; cursor?: string };

export type IssueMutation =
  | { action: 'create-issue'; title: string; body: string }
  | { action: 'comment-issue'; id: string; body: string }
  | { action: 'transition-issue'; id: string; transition: string };

export type MergeMethod = 'merge' | 'squash' | 'rebase';
export type PullRequest = WorkItem & {
  kind: 'pull-request';
  description: string;
  head: string;
  base: string;
  headSha: string;
  fork: string;
  mergeability: 'ready' | 'conflict' | 'blocked' | 'unknown';
  reviewStatus?: string;
  fileCount?: number;
  additions?: number;
  deletions?: number;
  commentCount: number;
  revisionStart?: string;
  revisionBase?: string;
  pipelineId?: string;
  providerId?: string;
};
export type PullFile = {
  path: string;
  previousPath: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string;
  truncated: boolean;
};
export type PullDiscussion = { comments: ItemComment[]; more: boolean; currentApproval: string };

export type CheckState = 'passed' | 'failed' | 'pending' | 'skipped';
export type PullCheck = {
  id: string;
  name: string;
  status: string;
  state: CheckState;
  url: string;
  startedAt?: string;
};
export type PullChecks = {
  checks: PullCheck[];
  runs: PullCheck[];
  warnings: string[];
  counts: Record<CheckState, number>;
};
export type PullLog = { text: string; truncated: boolean };

type PullRevision = { id: string; expectedHead: string; expectedBase: string };
export type PullMutation =
  | { action: 'create-pull'; title: string; body: string; head: string; base: string; draft: boolean }
  | ({ action: 'update-pull'; title: string; body: string } & PullRevision)
  | ({ action: 'set-pull-state'; state: 'ready' | 'draft' | 'close' | 'reopen' } & PullRevision)
  | { action: 'comment-pull'; id: string; body: string }
  | ({ action: 'comment-pull-line'; body: string; location: DiffLocation } & PullRevision)
  | ({ action: 'review-pull'; body: string; verdict: 'approve' | 'request-changes' | 'comment' } & PullRevision)
  | ({ action: 'merge-pull'; method: MergeMethod } & PullRevision);

export type CheckMutation = { action: 'rerun-pull-checks'; run: string; failedOnly: boolean } & PullRevision;
export type DevelopmentMutation = IssueMutation | PullMutation | CheckMutation;
export type DevelopmentResult = { message: string; item?: WorkItem };

export function itemStateLabel(state: ItemState) {
  return { open: 'Open', closed: 'Closed', draft: 'Draft', merged: 'Merged' }[state];
}
