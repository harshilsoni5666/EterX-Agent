import { z } from 'zod';

export const scopeSchema = z.object({
  root: z.string().max(8192),
  remote: z.string().max(240),
  tracker: z.enum(['repository', 'jira', 'linear']).optional(),
  project: z.string().trim().max(32).optional(),
});

const identifier = z.string().trim().min(1).max(160).regex(/^[\w.-]+$/);
const body = z.string().trim().max(30_000);
const title = z.string().trim().min(1).max(255);
const branch = z.string().trim().min(1).max(240).refine(value => !value.startsWith('-') && !/[\x00-\x20\x7f]/.test(value));
const sha = z.string().regex(/^[a-f0-9]{40,64}$/i);
const file = z.string().min(1).max(1024).refine(value => !value.includes('\0'));
const line = z.number().int().min(1).max(2_000_000_000);
const pullRevision = { id: identifier, expectedHead: sha, expectedBase: branch };

export const readSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('context') }),
  z.object({ action: z.literal('projects') }),
  z.object({ action: z.literal('issues'), state: z.enum(['open', 'closed', 'all']).default('open'),
    search: z.string().trim().max(150).default(''), cursor: z.string().max(2048).optional() }),
  z.object({ action: z.literal('issue'), id: identifier }),
  z.object({ action: z.literal('issue-status'), id: identifier }),
  z.object({ action: z.literal('pulls'), state: z.enum(['open', 'closed', 'merged', 'all']).default('open'),
    search: z.string().trim().max(150).default(''), cursor: z.string().max(2048).optional() }),
  z.object({ action: z.literal('pull'), id: identifier }),
  z.object({ action: z.literal('pull-status'), id: identifier }),
  z.object({ action: z.literal('pull-files'), id: identifier, head: sha, cursor: z.string().max(2048).optional() }),
  z.object({ action: z.literal('pull-discussion'), id: identifier }),
  z.object({ action: z.literal('pull-checks'), id: identifier, head: sha }),
  z.object({ action: z.literal('pull-jobs'), id: identifier, head: sha, run: identifier, cursor: z.string().max(2048).optional() }),
  z.object({ action: z.literal('pull-log'), id: identifier, head: sha, run: identifier, job: identifier }),
]);

export const mutationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create-issue'), title, body }),
  z.object({ action: z.literal('comment-issue'), id: identifier, body: body.min(1) }),
  z.object({ action: z.literal('transition-issue'), id: identifier, transition: identifier }),
  z.object({ action: z.literal('create-pull'), title, body, head: branch, base: branch, draft: z.boolean() }),
  z.object({ action: z.literal('update-pull'), ...pullRevision, title, body }),
  z.object({ action: z.literal('set-pull-state'), ...pullRevision, state: z.enum(['ready', 'draft', 'close', 'reopen']) }),
  z.object({ action: z.literal('comment-pull'), id: identifier, body: body.min(1) }),
  z.object({ action: z.literal('comment-pull-line'), ...pullRevision, body: body.min(1), location: z.object({
    path: file, previousPath: file, line, side: z.enum(['left', 'right']), contextLine: line.optional(),
  }) }),
  z.object({ action: z.literal('review-pull'), ...pullRevision, body, verdict: z.enum(['approve', 'request-changes', 'comment']) }),
  z.object({ action: z.literal('merge-pull'), ...pullRevision, method: z.enum(['merge', 'squash', 'rebase']) }),
  z.object({ action: z.literal('rerun-pull-checks'), ...pullRevision, run: identifier, failedOnly: z.boolean() }),
]);

export const submissionSchema = z.object({
  scope: scopeSchema,
  targetKey: z.string().min(1).max(2048),
  connectionVersion: z.number().finite().nonnegative(),
  confirmed: z.literal(true),
  input: mutationSchema,
});
