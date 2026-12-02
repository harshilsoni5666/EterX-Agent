export const providers = ['github', 'gitlab', 'jira', 'linear'] as const;
export type Provider = typeof providers[number];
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
export type DevelopmentContext = { target: DevelopmentTarget; account?: DevelopmentAccount; accountError?: string; defaultBranch?: string };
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

export type ItemComment = { id: string; author: string; body: string; createdAt: string; url?: string; status?: string };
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
export type ItemFilter = { state: 'open' | 'closed' | 'all'; search: string; cursor?: string };

export type IssueMutation =
  | { action: 'create-issue'; title: string; body: string }
  | { action: 'comment-issue'; id: string; body: string }
  | { action: 'transition-issue'; id: string; transition: string };

export type DevelopmentResult = { message: string; item?: WorkItem };

export function itemStateLabel(state: ItemState) {
  return { open: 'Open', closed: 'Closed', draft: 'Draft', merged: 'Merged' }[state];
}
