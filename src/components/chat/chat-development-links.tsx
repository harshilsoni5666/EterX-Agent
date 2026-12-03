'use client';

import { isTrackerIssue, useDevelopmentLinks, type DevelopmentLink } from '../../lib/development/links';
import { checkSummary } from '../../lib/development/activity';
import { openWorkspaceDevelopment } from '../../lib/side-workspace-store';
import { ItemIcon } from './workspace-development/shared';

export function ChatDevelopmentLinks({ chatId, owner, enabled, onOpenTrackerIssue }: {
  chatId: string | null; owner: string; enabled: boolean; onOpenTrackerIssue: (link: DevelopmentLink) => void;
}) {
  const links = useDevelopmentLinks(chatId).filter(link => enabled || isTrackerIssue(link));
  if (!links.length) return null;
  return <div className="eterx-chat-development-links" aria-label="Linked work" role="group">
    {links.map(link => {
      const counts = link.watch?.last?.checks;
      const indicator = counts?.failed ? 'failed' : counts?.pending ? 'pending' : counts?.passed ? 'passed' : '';
      const status = [link.item.status, counts && checkSummary(counts), link.watch?.error && 'Refresh failed'].filter(Boolean).join(' · ');
      return <button key={link.target.key + ':' + link.item.kind + ':' + link.item.id} type="button"
        title={`${link.target.project} · ${link.item.title} · ${status}`}
        aria-label={`Open ${link.item.label}, ${link.item.title}, ${status}`}
        onClick={() => isTrackerIssue(link) ? onOpenTrackerIssue(link) : openWorkspaceDevelopment(owner, link)}>
        <ItemIcon item={link.item} size={14} /><span>{link.item.label}</span>
        {indicator && <i data-state={indicator} aria-hidden="true" />}
        {link.item.kind === 'issue' && <small>{link.item.status}</small>}
      </button>;
    })}
  </div>;
}
