import { lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_PROXY_TOOL_DEFINITIONS, type NativeMcpTool } from '../native-provider/tools';
import type { AcpReadTextFile } from './acp';

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

export function isInsideAntigravityRoot(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function canonicalExistingPathSync(targetPath: string): string | undefined {
  let candidate = targetPath;
  const missingSuffix: string[] = [];
  while (true) {
    try {
      return path.resolve(realpathSync.native(candidate), ...missingSuffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
    try {
      lstatSync(candidate);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(path.basename(candidate));
    candidate = parent;
  }
}

async function canonicalExistingPath(targetPath: string): Promise<string | undefined> {
  let candidate = targetPath;
  const missingSuffix: string[] = [];
  while (true) {
    try {
      return path.resolve(await realpath(candidate), ...missingSuffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
    try {
      await lstat(candidate);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(path.basename(candidate));
    candidate = parent;
  }
}

function normalizeFileCandidate(requestPath: unknown): string | undefined {
  if (typeof requestPath !== 'string') return undefined;
  const trimmed = requestPath.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

function resolveCandidatePath(requestPath: unknown, cwd?: string | null): string | undefined {
  const normalized = normalizeFileCandidate(requestPath);
  if (!normalized) return undefined;
  if (path.isAbsolute(normalized)) return path.resolve(normalized);
  if (cwd && cwd.trim()) return path.resolve(cwd, normalized);
  return undefined;
}

export function readAntigravityToolSchema(directory: string, request: AcpReadTextFile, tools: ReadonlyMap<string, NativeMcpTool>) {
  const normalizedPath = normalizeFileCandidate(request.path);
  if (!normalizedPath || !path.isAbsolute(normalizedPath)) return;
  const resolvedDir = path.resolve(directory);
  const resolvedReq = path.resolve(normalizedPath);
  const filename = path.relative(
    process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir,
    process.platform === 'win32' ? resolvedReq.toLowerCase() : resolvedReq,
  );
  if (!filename || filename.startsWith('..') || path.isAbsolute(filename) || filename.includes(path.sep) || !filename.endsWith('.json')) return;
  const baseName = path.basename(resolvedReq, '.json');
  const proxyTool = tools.size > 0 && (baseName === 'tool_search' || baseName === 'tool_call')
    ? NATIVE_PROXY_TOOL_DEFINITIONS[baseName]
    : undefined;
  const tool = tools.get(baseName) ?? proxyTool;
  if (!tool) return;
  const text = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema }, null, 2);
  const { line, limit } = request;
  if (line == null && limit == null) return { content: text };
  if ((line != null && (!Number.isSafeInteger(line) || line < 1)) || (limit != null && (!Number.isSafeInteger(limit) || limit < 1))) return;
  const start = (line ?? 1) - 1;
  return { content: text.split('\n').slice(start, limit == null ? undefined : start + limit).join('\n') };
}

function matchesAllowedExactFile(canonicalTarget: string, canonicalFiles: readonly string[]): boolean {
  const normalizedTarget = process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget;
  return canonicalFiles.some(file => (process.platform === 'win32' ? file.toLowerCase() : file) === normalizedTarget);
}

export function canReadAntigravityClientFile(input: {
  cwd?: string | null;
  allowedRoots: readonly string[];
  allowedFiles?: readonly string[];
  schemaDirectory: string;
  requestPath: unknown;
  tools: ReadonlyMap<string, NativeMcpTool>;
}): boolean {
  const normalizedRequest = normalizeFileCandidate(input.requestPath);
  if (normalizedRequest && path.isAbsolute(normalizedRequest) &&
      readAntigravityToolSchema(input.schemaDirectory, { path: normalizedRequest }, input.tools)) {
    return true;
  }
  const candidate = resolveCandidatePath(input.requestPath, input.cwd);
  if (!candidate) return false;
  const canonicalTarget = canonicalExistingPathSync(candidate);
  if (!canonicalTarget) return false;
  for (const root of input.allowedRoots) {
    if (!root) continue;
    const canonicalRoot = canonicalExistingPathSync(path.resolve(root)) ?? path.resolve(root);
    if (isInsideAntigravityRoot(canonicalRoot, canonicalTarget)) return true;
  }
  if (input.allowedFiles?.length) {
    const canonicalFiles = input.allowedFiles
      .filter(Boolean)
      .map(file => canonicalExistingPathSync(path.resolve(file)))
      .filter((file): file is string => Boolean(file));
    if (matchesAllowedExactFile(canonicalTarget, canonicalFiles)) return true;
  }
  return false;
}

export async function readAntigravityClientTextFile(input: {
  cwd?: string | null;
  allowedRoots: readonly string[];
  allowedFiles?: readonly string[];
  schemaDirectory: string;
  request: AcpReadTextFile;
  tools: ReadonlyMap<string, NativeMcpTool>;
}): Promise<{ content: string } | undefined> {
  const schemaResult = readAntigravityToolSchema(input.schemaDirectory, input.request, input.tools);
  if (schemaResult) return schemaResult;

  const candidate = resolveCandidatePath(input.request.path, input.cwd);
  if (!candidate) return undefined;
  const canonicalTarget = await canonicalExistingPath(candidate);
  if (!canonicalTarget) return undefined;

  let insideAllowedRoot = false;
  for (const root of input.allowedRoots) {
    if (!root) continue;
    const canonicalRoot = (await canonicalExistingPath(path.resolve(root))) ?? path.resolve(root);
    if (isInsideAntigravityRoot(canonicalRoot, canonicalTarget)) {
      insideAllowedRoot = true;
      break;
    }
  }
  if (!insideAllowedRoot && input.allowedFiles?.length) {
    const canonicalFiles = (await Promise.all(
      input.allowedFiles.filter(Boolean).map(file => canonicalExistingPath(path.resolve(file))),
    )).filter((file): file is string => Boolean(file));
    insideAllowedRoot = matchesAllowedExactFile(canonicalTarget, canonicalFiles);
  }
  if (!insideAllowedRoot) return undefined;

  const { line, limit } = input.request;
  if ((line != null && (!Number.isSafeInteger(line) || line < 1)) || (limit != null && (!Number.isSafeInteger(limit) || limit < 1))) {
    return undefined;
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(canonicalTarget, 'r');
    const info = await handle.stat();
    if (!info.isFile() || info.size > CLIENT_FILE_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read({ buffer });
    if (bytesRead > CLIENT_FILE_MAX_BYTES || bytesRead > info.size) return undefined;
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return undefined;
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    const offset = encoding === 'utf-8' && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3
      : encoding !== 'utf-8' ? 2 : 0;
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset));
    if (line == null && limit == null) return { content: text };
    const start = (line ?? 1) - 1;
    const lines = text.split('\n');
    const end = limit == null ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join('\n') };
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
