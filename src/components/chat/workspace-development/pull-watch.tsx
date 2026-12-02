'use client';

import { Bell, BellOff, Clock3 } from 'lucide-react';
import { checkSummary } from '../../../lib/development/activity';
import { sameDevelopmentItem, setPullWatch, useDevelopmentLinks, type DevelopmentLink } from '../../../lib/development/links';
import { ReadError } from './shared';

export function PullWatchButton({ chatId, link, disabled, onError }: {
  chatId: string | null; link: DevelopmentLink; disabled?: boolean; onError: (error: string) => void;
}) {
  const watch = useDevelopmentLinks(chatId).find(item => sameDevelopmentItem(item, link))?.watch;
  const Icon = watch?.enabled ? BellOff : Bell;
  return <button type="button" className="eterx-git-button" aria-pressed={watch?.enabled === true} disabled={disabled || !chatId}
    onClick={() => {
      if (!chatId) return;
      try { setPullWatch(chatId, link, !watch?.enabled); }
      catch (error) { onError(error instanceof Error ? error.message : 'Could not update this watch.'); }
    }}>
    <Icon size={14} />{watch?.enabled ? 'Stop watching' : 'Watch'}
  </button>;
}

export function PullWatchActivity({ chatId, link }: { chatId: string | null; link: DevelopmentLink }) {
  const watch = useDevelopmentLinks(chatId).find(item => sameDevelopmentItem(item, link))?.watch;
  if (!watch?.enabled && !watch?.events.length) return null;
  return <section className="eterx-dev-watch" aria-label="Request updates">
    <div className="eterx-dev-section-title"><Clock3 size={14} /><h3>Request updates</h3></div>
    {watch.enabled && <p className="eterx-dev-meta">
      {watch.checkedAt ? `Updated at ${new Date(watch.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Waiting for the first update'}
      {watch.last?.checks && ' · ' + checkSummary(watch.last.checks)}
    </p>}
    {watch.error && <ReadError>{watch.error}</ReadError>}
    {watch.events.length > 0 && <ul>{watch.events.map((event, index) => <li key={event.at + ':' + index}>
      <span>{event.text}</span><time dateTime={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>
    </li>)}</ul>}
  </section>;
}
