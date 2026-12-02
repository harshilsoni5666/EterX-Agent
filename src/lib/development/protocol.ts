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

export const readSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('context') }),
  z.object({ action: z.literal('projects') }),
  z.object({ action: z.literal('issues'), state: z.enum(['open', 'closed', 'all']).default('open'),
    search: z.string().trim().max(150).default(''), cursor: z.string().max(2048).optional() }),
  z.object({ action: z.literal('issue'), id: identifier }),
]);

export const mutationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create-issue'), title, body }),
  z.object({ action: z.literal('comment-issue'), id: identifier, body: body.min(1) }),
  z.object({ action: z.literal('transition-issue'), id: identifier, transition: identifier }),
]);

export const submissionSchema = z.object({
  scope: scopeSchema,
  targetKey: z.string().min(1).max(2048),
  connectionVersion: z.number().finite().nonnegative(),
  confirmed: z.literal(true),
  input: mutationSchema,
});
