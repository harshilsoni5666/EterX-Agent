'use client';

import { useDevelopmentLinks } from '../../lib/development/links';
import { useGitPreferences } from '../../lib/git/client';
import { openWorkspaceDevelopment } from '../../lib/side-workspace-store';
import { ItemIcon } from './workspace-development/shared';

export function ChatDevelopmentLinks({ chatId, owner }: { chatId: string | null; owner: string }) {
  const links = useDevelopmentLinks(chatId);
  const preferences = useGitPreferences();
  if (!links.length || !preferences.gitIntegration || !preferences.gitWorkspaceEnabled) return null;
  return <div className="eterx-chat-development-links" aria-label="Linked work" role="group">
    {links.map(link => <button key={link.target.key + ':' + link.item.kind + ':' + link.item.id} type="button"
      title={`${link.target.project} · ${link.item.title} · ${link.item.status}`}
      aria-label={`Open ${link.item.label}, ${link.item.title}, ${link.item.status}`}
      onClick={() => openWorkspaceDevelopment(owner, link)}>
      <ItemIcon item={link.item} size={14} /><span>{link.item.label}</span>
    </button>)}
  </div>;
}
