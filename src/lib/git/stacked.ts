import { execFile } from 'node:child_process';
import { GoogleGenAI } from '@google/genai';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { readCommitSummary } from './chat-commits';
import { developPullRequestFromStacked } from './stacked-pr';
import type { GitFile, GitMutation, GitMutationResult, GitPullRequestReceipt, GitSnapshot } from './types';
import { isConcreteModelId, isModelProvider } from '../agent/model-selector-store';
import { getProviderBaseURL, isLocalModelProvider } from '../agent/provider-runtime';
import { buildScopedRuntimeSettings, getScopedRuntimeApiKeyValues, type RuntimeApiKeyProvider } from '../agent/runtime-api-keys';
import { hydrateServerRuntimeSettings } from '../agent/server-runtime-hydration';
import { isNativeSessionProvider } from '../native-provider-contract';
import { getGeminiThinkingConfig, getModelThinkingOptions, isOpenAIReasoningModel, type MainAgentProvider } from '../agent/model-routing';
import { readStoredModelMetadata } from '../agent/stored-model-metadata';
import { applyCompatibleThinkingParameters, createCompatibleTaggedReasoningSplitter, splitCompatibleDeltaContent } from '../agent/provider-capabilities';
import { createProviderChatStream } from '../agent/provider-stream-adapter';

export type StackedDeps = {
  runGit: (root: string, args: string[], network?: boolean, input?: string) => Promise<string>;
  optionalRef: (root: string, ref: string) => Promise<string>;
  branchName: (root: string, value: unknown) => Promise<string>;
  relativeFile: (value: unknown) => string;
  createGitError: (message: string, status?: number, code?: string) => Error;
  selectRemote: (current: GitSnapshot, preferred?: string) => string;
  readDefaultBranch: (root: string, remote: string, currentBranch?: string) => Promise<string | undefined>;
};

const COMMIT_TIMEOUT_MS = 8_500;
const COMMIT_MAX_DIFF_CHARS = 12_000;

const basename = (filepath: string) => filepath.split(/[\\/]/).filter(Boolean).pop() || filepath;

const commonParent = (files: GitFile[]): string => {
  const dirs = files.map(file => {
    const parts = file.path.split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
  }).filter(Boolean);
  if (!dirs.length) return '';
  const first = dirs[0];
  if (dirs.every(dir => dir === first)) return first;
  const top = first.split('/')[0];
  return dirs.every(dir => dir.split('/')[0] === top) ? top : '';
};

export function buildDeterministicCommitMessage(files: GitFile[]): string {
  if (!files.length) return 'Updated workspace files';
  if (files.length === 1) {
    const file = files[0]!;
    const name = basename(file.path);
    if (file.untracked || file.index === 'A') return `Added ${name}`;
    if (file.index === 'D' || file.working === 'D') return `Removed ${name}`;
    if (file.index === 'R' || file.working === 'R') return `Renamed ${name}`;
    return `Updated ${name}`;
  }
  const allAdded = files.every(file => file.untracked || file.index === 'A');
  const allRemoved = files.every(file => file.index === 'D' || file.working === 'D');
  const verb = allAdded ? 'Added' : allRemoved ? 'Removed' : 'Updated';
  const scope = commonParent(files);
  const subject = scope ? `${verb} ${files.length} files in ${scope}` : `${verb} ${files.length} files`;
  const listed = files.slice(0, 8).map(file => `- ${file.path}`).join('\n');
  const more = files.length > 8 ? `\n- ...and ${files.length - 8} more` : '';
  return `${subject}\n\n${listed}${more}`;
}

function sanitizeCommitText(raw: string): string {
  const cleaned = raw
    .replace(/^```[^\n]*\n?|\n?```$/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!cleaned) return '';
  const lines = cleaned.split('\n');
  const subject = lines[0]!
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\.+$/, '')
    .trim()
    .slice(0, 72);
  if (!subject) return '';
  const body = lines.slice(1).join('\n').trim();
  return body ? `${subject}\n\n${body.slice(0, 2000)}` : subject;
}

const COMMIT_SYSTEM_PROMPT = [
  'You write clean, concise Git commit messages.',
  'Use past tense in the subject line (for example: "Fixed ...", "Updated ...", "Added ...") with no trailing period and <= 72 characters.',
  'If helpful for multi-file changes, add a blank line and short bullet points summarizing the actual changes.',
  'Return only the raw commit message with no markdown code fences or commentary.',
].join(' ');

async function tryGenerateModelCommitMessage(
  selectedModel: { provider?: string; modelId?: string } | null | undefined,
  files: GitFile[],
  diffSummary: string,
): Promise<string | null> {
  if (!selectedModel?.provider || !selectedModel?.modelId) return null;
  const providerRaw = String(selectedModel.provider).trim().toLowerCase();
  const modelName = String(selectedModel.modelId).trim();
  if (!isModelProvider(providerRaw) || !isConcreteModelId(modelName)) return null;
  const provider = providerRaw as MainAgentProvider;
  // Avoid spawning full CLI/subscription turns for quick commit messages.
  if (isNativeSessionProvider(provider) || provider === 'codex') return null;

  hydrateServerRuntimeSettings();
  const runtimeSettings = buildScopedRuntimeSettings();
  const keys = getScopedRuntimeApiKeyValues(runtimeSettings, provider as RuntimeApiKeyProvider);
  const apiKey = keys[0] || (isLocalModelProvider(provider) ? 'local-no-key-required' : '');
  if (!apiKey) return null;

  const fileList = files.slice(0, 25).map(file => {
    const code = file.untracked ? 'A' : (file.index !== ' ' ? file.index : file.working);
    return `${code} ${file.path}`;
  }).join('\n');
  const prompt = `Files:\n${fileList}\n\nDiff preview:\n${diffSummary.slice(0, COMMIT_MAX_DIFF_CHARS)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMMIT_TIMEOUT_MS);

  try {
    if (provider === 'anthropic') {
      const client = new Anthropic({ apiKey, baseURL: getProviderBaseURL('anthropic'), maxRetries: 0 });
      const result = await client.messages.create({
        model: modelName,
        system: COMMIT_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 220,
      }, { signal: controller.signal });
      const text = Array.isArray(result.content)
        ? result.content.map((part: any) => part?.type === 'text' ? String(part.text || '') : '').join('')
        : '';
      return sanitizeCommitText(text) || null;
    }

    if (provider === 'gemini') {
      const genAI = new GoogleGenAI({ apiKey });
      const metadata = readStoredModelMetadata('gemini', modelName);
      const lowest = getModelThinkingOptions('gemini', modelName, metadata.thinking)[0]?.id;
      const thinkingConfig = lowest ? getGeminiThinkingConfig(lowest, modelName, false, metadata.thinking) : null;
      const result = await genAI.models.generateContent({
        model: modelName,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          abortSignal: controller.signal,
          systemInstruction: COMMIT_SYSTEM_PROMPT,
          maxOutputTokens: thinkingConfig ? 1024 : 220,
          ...(thinkingConfig ? { thinkingConfig } : {}),
        },
      });
      const parts = result.candidates?.[0]?.content?.parts;
      const text = Array.isArray(parts)
        ? parts.map((part: any) => part?.thought ? '' : String(part?.text || '')).join('')
        : String((result as any).text || '');
      return sanitizeCommitText(text) || null;
    }

    const client = new OpenAI({
      apiKey,
      baseURL: getProviderBaseURL(provider),
      maxRetries: 0,
      defaultHeaders: provider === 'openrouter'
        ? { 'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'http://localhost:3000', 'X-Title': 'EterX Agent' }
        : undefined,
    });
    const metadata = readStoredModelMetadata(provider, modelName);
    const params: any = {
      model: modelName,
      messages: [{ role: 'system', content: COMMIT_SYSTEM_PROMPT }, { role: 'user', content: prompt }],
      ...(provider === 'openai' && isOpenAIReasoningModel(modelName)
        ? { max_completion_tokens: 1024 }
        : { max_tokens: 1024 }),
    };
    const lowest = getModelThinkingOptions(provider, modelName, metadata.thinking)[0]?.id;
    if (lowest) {
      applyCompatibleThinkingParameters(params, provider, modelName, { level: lowest, capabilities: metadata.thinking });
    }
    let text = '';
    const splitter = createCompatibleTaggedReasoningSplitter();
    for await (const chunk of createProviderChatStream(client, provider, params, controller.signal, metadata.wire)) {
      text += splitCompatibleDeltaContent(chunk?.choices?.[0]?.delta?.content, splitter).text;
    }
    text += splitter.flush().text;
    return sanitizeCommitText(text) || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function sanitizeFeatureBranchSlug(subject: string, prefix = ''): string {
  const cleanPrefix = prefix
    .trim()
    .replace(/[\s~^:?*[\]\\@{}\x00-\x20\x7f]+/g, '-')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.{2,}/g, '.');
  const slug = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '') || 'changes';
  return cleanPrefix ? `${cleanPrefix}/${slug}` : slug;
}

async function resolveUniqueFeatureBranchName(
  root: string,
  subject: string,
  prefix: string,
  deps: StackedDeps,
): Promise<string> {
  const base = sanitizeFeatureBranchSlug(subject, prefix);
  let candidate = base;
  for (let suffix = 2; suffix <= 20; suffix++) {
    const exists = await deps.optionalRef(root, `refs/heads/${candidate}`);
    if (!exists) return deps.branchName(root, candidate);
    candidate = `${base}-${suffix}`;
  }
  return deps.branchName(root, `${base}-${Date.now().toString(36).slice(-4)}`);
}

async function collectDiffSnippet(
  root: string,
  files: GitFile[],
  deps: StackedDeps,
): Promise<string> {
  const tracked = files.filter(file => !file.untracked).map(file => file.path);
  const chunks: string[] = [];
  if (tracked.length) {
    const specInput = tracked.join('\0') + '\0';
    const [staged, unstaged] = await Promise.all([
      deps.runGit(root, ['diff', '--cached', '--no-ext-diff', '--no-color', '--unified=2', '--pathspec-from-file=-', '--pathspec-file-nul'], false, specInput).catch(() => ''),
      deps.runGit(root, ['diff', '--no-ext-diff', '--no-color', '--unified=2', '--pathspec-from-file=-', '--pathspec-file-nul'], false, specInput).catch(() => ''),
    ]);
    if (staged.trim()) chunks.push(staged.trim());
    if (unstaged.trim()) chunks.push(unstaged.trim());
  }
  const untracked = files.filter(file => file.untracked).slice(0, 5);
  if (untracked.length) {
    chunks.push('New files:\n' + untracked.map(file => `+ ${file.path}`).join('\n'));
  }
  return chunks.join('\n\n').slice(0, COMMIT_MAX_DIFF_CHARS);
}

export async function runGhCliPullRequest(
  root: string,
  branch: string,
  baseBranch: string,
  title: string,
  body: string,
): Promise<GitPullRequestReceipt | null> {
  const runGh = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile('gh', args, { cwd: root, windowsHide: true, timeout: 30_000, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return; }
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') { reject(Object.assign(new Error('gh-not-installed'), { code: 'ENOENT' })); return; }
      reject(new Error(String(stderr || stdout || error.message).trim()));
    });
  });

  try {
    const existingRaw = await runGh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,title,baseRefName,headRefName', '--limit', '1']);
    const existing = JSON.parse(existingRaw || '[]');
    if (Array.isArray(existing) && existing[0]?.url) {
      return {
        status: 'opened_existing',
        id: existing[0].number ? String(existing[0].number) : undefined,
        url: String(existing[0].url),
        title: existing[0].title ? String(existing[0].title) : undefined,
        headBranch: String(existing[0].headRefName || branch),
        baseBranch: String(existing[0].baseRefName || baseBranch),
      };
    }
    const createdUrl = (await runGh(['pr', 'create', '--head', branch, '--base', baseBranch, '--title', title, '--body', body])).trim();
    const match = /\/pull\/(\d+)/.exec(createdUrl);
    return {
      status: 'created',
      id: match?.[1],
      url: createdUrl,
      title,
      headBranch: branch,
      baseBranch,
    };
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function runStackedGitAction(
  root: string,
  current: GitSnapshot,
  input: GitMutation,
  deps: StackedDeps,
): Promise<GitMutationResult> {
  const action = input.stackedAction;
  if (!action || !['commit', 'push', 'commit_push', 'create_pr', 'commit_push_pr'].includes(action)) {
    throw deps.createGitError('Choose a valid Git action.', 400);
  }
  if (input.expectedBranch !== undefined && (current.detached || current.branch !== input.expectedBranch)) {
    throw deps.createGitError(`${input.expectedBranch} is no longer checked out. Refresh and try again.`, 409);
  }

  const wantsCommit = action === 'commit' || action === 'commit_push' || action === 'commit_push_pr';
  const wantsPr = action === 'create_pr' || action === 'commit_push_pr';
  const wantsPush = action === 'push' || action === 'commit_push' || action === 'commit_push_pr'
    || (action === 'create_pr' && (!current.upstream || current.ahead > 0));

  if (input.featureBranch && !wantsCommit) {
    throw deps.createGitError('A feature branch can only be created when committing changes.', 400);
  }
  if (!input.featureBranch && wantsCommit && current.detached) {
    throw deps.createGitError('Create a branch before committing from a detached HEAD.', 400);
  }
  if (!input.featureBranch && (wantsPush || wantsPr) && current.detached) {
    throw deps.createGitError('Check out a branch before pushing or opening a pull request.', 400);
  }
  if (wantsCommit && current.files.some(file => file.conflicted)) {
    throw deps.createGitError('Resolve all conflicted files before committing.', 400);
  }
  if (current.operation && (!wantsCommit || current.operation !== 'MERGE_HEAD')) {
    throw deps.createGitError('Finish the current Git operation in Terminal before running another Git action.', 400);
  }

  const remote = (wantsPush || wantsPr) ? deps.selectRemote(current, input.remote) : '';
  if ((wantsPush || wantsPr) && !remote) {
    throw deps.createGitError('Add an "origin" remote before pushing or creating a pull request.', 400);
  }
  if (wantsPush && !input.featureBranch && current.behind > 0) {
    throw deps.createGitError('Branch is behind upstream. Pull or rebase before pushing.', 400);
  }

  let selectedFiles: GitFile[] = [];
  if (wantsCommit) {
    if (Array.isArray(input.paths)) {
      if (!input.paths.length || input.paths.length > 500) {
        throw deps.createGitError('Select between 1 and 500 files to commit.', 400);
      }
      selectedFiles = input.paths.map(deps.relativeFile).map(filePath => {
        const found = current.files.find(entry => entry.path === filePath);
        if (!found) throw deps.createGitError('A selected file changed. Refresh before committing.', 409);
        return found;
      });
    } else {
      selectedFiles = current.files.filter(file => !file.conflicted);
    }
    if (!selectedFiles.length && current.operation !== 'MERGE_HEAD') {
      throw deps.createGitError('There are no changes to commit.', 400);
    }
  }

  let commitMessage = typeof input.message === 'string' ? input.message.trim() : '';
  if (commitMessage.length > 20_000 || commitMessage.includes('\0')) {
    throw deps.createGitError('Enter a commit message of up to 20,000 characters.', 400);
  }
  if (wantsCommit && !commitMessage) {
    const diffSnippet = await collectDiffSnippet(root, selectedFiles, deps);
    commitMessage = (await tryGenerateModelCommitMessage(input.selectedModel, selectedFiles, diffSnippet))
      || buildDeterministicCommitMessage(selectedFiles);
  }

  let activeBranch = current.branch;
  let hasUpstream = Boolean(current.upstream);
  let createdFeatureBranch: string | undefined;

  if (input.featureBranch) {
    const subject = commitMessage.split('\n')[0] || 'changes';
    const nextBranch = await resolveUniqueFeatureBranchName(root, subject, input.branchPrefix || '', deps);
    await deps.runGit(root, ['switch', '-c', nextBranch]);
    activeBranch = nextBranch;
    createdFeatureBranch = nextBranch;
    hasUpstream = false;
  }

  let commitReceipt;
  if (wantsCommit) {
    const targetPaths = [...new Set(selectedFiles.flatMap(file => [file.path, ...(file.originalPath ? [file.originalPath] : [])]))];
    const isSubset = Array.isArray(input.paths) && selectedFiles.length < current.files.length;
    const specs = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    const pathInput = targetPaths.join('\0') + '\0';
    if (targetPaths.length) {
      await deps.runGit(root, ['add', '--all', ...specs], false, pathInput);
    }
    const commitArgs = isSubset && targetPaths.length
      ? ['commit', '--only', ...specs, '-m', commitMessage]
      : ['commit', '-m', commitMessage];
    const output = await deps.runGit(root, commitArgs, true, isSubset && targetPaths.length ? pathInput : undefined);
    commitReceipt = readCommitSummary(output, Date.now());
  }

  let pushed = false;
  if (wantsPush && remote) {
    const trackedRemote = hasUpstream
      ? (await deps.runGit(root, ['config', '--get', `branch.${activeBranch}.remote`]).catch(() => '')).trim()
      : '';
    const trackedRef = hasUpstream
      ? (await deps.runGit(root, ['config', '--get', `branch.${activeBranch}.merge`]).catch(() => '')).trim()
      : '';
    const destination = trackedRemote === remote && trackedRef.startsWith('refs/heads/')
      ? trackedRef
      : `refs/heads/${activeBranch}`;
    await deps.runGit(root, [
      '-c', 'push.followTags=false',
      '-c', `remote.${remote}.mirror=false`,
      'push',
      ...(!hasUpstream || trackedRemote !== remote ? ['--set-upstream'] : []),
      '--',
      remote,
      `refs/heads/${activeBranch}:${destination}`,
    ], true);
    pushed = true;
  }

  let pullRequest: GitPullRequestReceipt | undefined;
  if (wantsPr && remote) {
    const defaultBranch = (await deps.readDefaultBranch(root, remote, activeBranch)) || current.defaultBranch || 'main';
    pullRequest = await developPullRequestFromStacked({
      root,
      remote,
      branch: activeBranch,
      baseBranch: defaultBranch,
      fallbackSubject: commitReceipt?.subject || commitMessage.split('\n')[0] || activeBranch,
      runGit: deps.runGit,
      createGitError: deps.createGitError,
      runGhFallback: runGhCliPullRequest,
    });
  }

  const parts: string[] = [];
  if (createdFeatureBranch) parts.push(`Switched to ${createdFeatureBranch}`);
  if (commitReceipt) parts.push('Committed');
  if (pushed) parts.push('Pushed');
  if (pullRequest) {
    parts.push(pullRequest.status === 'opened_existing'
      ? `Opened PR${pullRequest.id ? ` #${pullRequest.id}` : ''}`
      : `Created PR${pullRequest.id ? ` #${pullRequest.id}` : ''}`);
  }

  return {
    message: parts.length ? parts.join(' · ') : 'Git action completed.',
    ...(commitReceipt ? { commit: commitReceipt } : {}),
    ...(createdFeatureBranch ? { branch: createdFeatureBranch } : {}),
    ...(pushed ? { pushed } : {}),
    ...(pullRequest ? { pullRequest } : {}),
  };
}
