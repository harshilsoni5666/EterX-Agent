'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { ClipboardPen, FileCode2, ShieldCheck } from 'lucide-react';
import { parseModelEntryKey } from '../../../lib/agent/model-selector-store';
import { appStorage, subscribeAppStorageKeys } from '../../../lib/client-storage';
import type { PullReviewReport, ReviewTarget } from '../../../lib/development/review-types';
import { ReadError } from './shared';
import { PullReviewSkeleton } from './skeletons';

type Running = { controller?: AbortController; error?: string };
const runs = new Map<string, Running>();
const listeners = new Set<() => void>();
const idle: Running = {};
const keyFor = (input: Pick<ReviewTarget, 'targetKey' | 'id'>) => JSON.stringify([input.targetKey, input.id]);
const storeKey = (chatId: string) => 'eterx_development_reviews_' + chatId;
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const publish = () => listeners.forEach(listener => listener());

function readReports(raw: string): Record<string, PullReviewReport> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, PullReviewReport> : {};
  } catch { return {}; }
}

async function startReview(input: ReviewTarget) {
  const key = input.chatId + ':' + keyFor(input);
  if (runs.get(key)?.controller) return;
  const controller = new AbortController();
  runs.set(key, { controller });
  publish();
  try {
    const response = await fetch('/api/development/review', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: controller.signal,
    });
    const report = await response.json().catch(() => null);
    if (!response.ok || !report?.head) throw new Error(report?.error || 'The reviewer did not return a report.');
    if (controller.signal.aborted) return;
    const storage = storeKey(input.chatId);
    const reports = { ...readReports(appStorage.getItem(storage) || '{}'), [keyFor(input)]: report as PullReviewReport };
    const entries = Object.entries(reports).sort((left, right) => right[1].at - left[1].at).slice(0, 8);
    appStorage.setItem(storage, JSON.stringify(Object.fromEntries(entries)));
  } catch (error) {
    if (!controller.signal.aborted) runs.set(key, { error: error instanceof Error ? error.message : 'Could not review this pull request.' });
  } finally {
    if (runs.get(key)?.controller === controller) runs.delete(key);
    if (runs.size > 50) {
      const oldError = [...runs].find(([, run]) => !run.controller)?.[0];
      if (oldError) runs.delete(oldError);
    }
    publish();
  }
}

export function PullReviewPanel({ request, localHead, onDraft }: {
  request: ReviewTarget; localHead: string; onDraft: (prompt: string) => void;
}) {
  const storage = storeKey(request.chatId);
  const itemKey = keyFor(request);
  const key = request.chatId + ':' + itemKey;
  const run = useSyncExternalStore(subscribe, () => runs.get(key) || idle, () => idle);
  const raw = useSyncExternalStore(listener => subscribeAppStorageKeys([storage], listener), () => appStorage.getItem(storage) || '{}', () => '{}');
  const report = useMemo(() => readReports(raw)[itemKey], [raw, itemKey]);
  const current = report && report.head === request.head && report.base === request.base;
  const model = parseModelEntryKey(request.modelSelection);
  return <section className="eterx-dev-review" aria-label="Independent review">
    <div className="eterx-dev-review-heading"><ShieldCheck size={18} /><span><strong>Independent review</strong>
      <small>{model ? `${model.modelId} · ${request.head.slice(0, 8)}` : 'Select a chat model to run a review'}</small></span>
      {run.controller ? <button type="button" className="eterx-git-button" onClick={() => run.controller?.abort()}>Stop</button>
        : <button type="button" className="eterx-git-button" disabled={!model || !request.head || !request.base} onClick={() => void startReview(request)}>{report ? 'Re-review' : 'Run review'}</button>}
    </div>
    {run.controller && <PullReviewSkeleton label="Reviewing the published changes…" />}
    {run.error && <ReadError>{run.error}</ReadError>}
    {!report && !run.controller && <p className="eterx-dev-meta">Reviews the published diff independently of the implementation chat.</p>}
    {report && <>
      <div className="eterx-dev-tags"><span>{report.head.slice(0, 8)}</span><span>{report.reviewedFiles} {report.reviewedFiles === 1 ? 'file' : 'files'}</span>
        {report.partial && <span>Partial diff</span>}{!current && <span>Previous revision</span>}
      </div>
      <p className="eterx-dev-review-summary">{report.summary}</p>
      {report.omittedFindings > 0 && <p className="eterx-dev-meta">{report.omittedFindings} {report.omittedFindings === 1 ? 'finding had' : 'findings had'} no unique matching line in the supplied diff.</p>}
      <div className="eterx-dev-findings">{report.findings.map(finding => <article key={finding.path + ':' + finding.line + ':' + finding.reason}>
        <header><FileCode2 size={14} /><code title={finding.path}>{finding.path}:{finding.line}</code><span data-severity={finding.severity}>{finding.severity}</span></header>
        <p>{finding.reason}</p><pre><code>{finding.evidence}</code></pre>
        <p><strong>Suggested fix</strong> {finding.suggestion}</p>
      </article>)}</div>
      {report.findings.length > 0 && <div className="eterx-dev-actions">
        <button type="button" className="eterx-git-button" disabled={!current || localHead !== report.head}
          title={localHead !== report.head ? 'Check out this revision to draft fixes in this chat' : undefined}
          onClick={() => onDraft([
            `Address these review findings for the published revision ${report.head.slice(0, 8)}. Verify each finding against the local code before changing it.`,
            ...report.findings.map(finding => `- ${finding.path}:${finding.line}: ${finding.reason}\n  Suggested change: ${finding.suggestion}`),
          ].join('\n\n'))}><ClipboardPen size={14} />Draft fixes in chat</button>
      </div>}
    </>}
  </section>;
}
