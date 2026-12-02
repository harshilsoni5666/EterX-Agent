import type { DevelopmentLink } from './links';
import type { Issue } from './types';

export type StartIssueWork = { link: DevelopmentLink; issue: Issue; requestId: string };
export type DevelopmentWorkspaceActions = {
  startIssueWork: (input: StartIssueWork) => Promise<void>;
  draftReviewFix: (prompt: string) => void;
  reviewModel: string;
};

export function issueWorkPrompt(issue: Issue, link: DevelopmentLink) {
  const description = issue.description.trim();
  return [
    `Implement ${issue.label}: ${issue.title}`,
    [link.target.project, issue.url].filter(Boolean).join(' · '),
    'Use the issue details below as project context. Inspect the selected worktree, make the requested change, and report how it was verified.',
    description ? `Issue description\n${description.slice(0, 16_000)}` : '',
  ].filter(Boolean).join('\n\n');
}
