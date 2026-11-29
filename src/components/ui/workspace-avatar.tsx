'use client';

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { FolderClosed, type LucideIcon } from 'lucide-react';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { chatWorkspaceKey, chatWorkspaceName } from '../../lib/chat-scope';
import { assignFolderAvatars, generateIdentityAvatar, IdentityAvatar, type IdentityAvatarDescriptor } from './identity-avatar';
import { isWorkspaceGlyph, lookupWorkspaceGlyph, useWorkspaceGlyphLibrary, workspaceGlyphs, type WorkspaceGlyph } from './workspace-icon-glyphs';
import styles from './workspace-avatar.module.css';

export type WorkspaceSource = {
  workspacePath?: string | null;
  importFolder?: string;
};

export type WorkspaceIdentity = {
  identity: string;
  name: string;
  path?: string;
};

const noWorkspace: WorkspaceIdentity = { identity: 'default', name: 'No workspace' };

export function workspaceIdentity(source: WorkspaceSource): WorkspaceIdentity {
  const path = typeof source.workspacePath === 'string' ? source.workspacePath.trim() : '';
  if (path) return { identity: 'workspace:' + chatWorkspaceKey(path), name: chatWorkspaceName(path), path };
  const folder = typeof source.importFolder === 'string' ? source.importFolder.trim() : '';
  return folder ? { identity: 'folder:' + folder, name: folder } : noWorkspace;
}

export function assignWorkspaceAvatars(sources: readonly WorkspaceSource[], tasks: readonly WorkspaceSource[]) {
  const folders = new Map([[noWorkspace.identity, noWorkspace.name]]);
  const register = (source: WorkspaceSource) => {
    const { identity, name } = workspaceIdentity(source);
    if (!folders.has(identity)) folders.set(identity, name);
  };
  sources.forEach(register);
  tasks.forEach(register);
  return assignFolderAvatars(folders);
}

export type WorkspaceIconChoice = 'default' | 'text' | 'lucide' | 'custom' | WorkspaceGlyph;
export type WorkspaceIconPreference = {
  choice: WorkspaceIconChoice;
  image?: string;
  text?: string;
  glyph?: string;
  background?: string;
};

const defaultIcon: WorkspaceIconPreference = { choice: 'default' };
const legacyGlyphs = new Map<string, WorkspaceIconChoice>([
  ['monogram', 'default'],
  ['orbit', 'compass'],
  ['stack', 'layers'],
  ['mosaic', 'dashboard'],
  ['facet', 'package'],
]);
const imagePattern = /^data:image\/(?:webp|png);base64,[a-z0-9+/]+=*$/i;
const initialsSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function normalizeWorkspaceIconText(value: unknown) {
  if (typeof value !== 'string') return '';
  const text = value.slice(0, 96).replace(/\p{Cc}/gu, '').trim().normalize('NFC');
  return Array.from(initialsSegmenter.segment(text), part => part.segment).slice(0, 2).join('');
}

export function normalizeWorkspaceIconColor(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const hex = value.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
  if (/^[0-9a-f]{3}$/.test(hex)) return `#${Array.from(hex, digit => digit + digit).join('')}`;
  return undefined;
}

export function foregroundForBackground(background: string) {
  const linear = (offset: number) => {
    const channel = Number.parseInt(background.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  return luminance > 0.179 ? '#000' : '#fff';
}

const iconStorageKey = (path?: string | null) => {
  const identity = chatWorkspaceKey(path);
  return identity ? 'eterx_workspace_icon:' + identity : '';
};

function parseIconPreference(raw: string | null): WorkspaceIconPreference {
  if (!raw) return defaultIcon;
  try {
    const stored = JSON.parse(raw);
    const image = typeof stored?.image === 'string' && stored.image.length <= 250_000 && imagePattern.test(stored.image)
      ? stored.image as string : undefined;
    const text = normalizeWorkspaceIconText(stored?.text) || undefined;
    const background = normalizeWorkspaceIconColor(stored?.background);
    const glyph = typeof stored?.glyph === 'string' && /^[A-Z][A-Za-z0-9]{0,79}$/.test(stored.glyph) ? stored.glyph as string : undefined;
    const savedChoice = stored?.choice;
    const choice = typeof savedChoice?.style === 'string' ? legacyGlyphs.get(savedChoice.style) : savedChoice;
    const fields = { image, text, glyph, background };
    if (choice === 'text' || (choice === 'custom' && image) || (choice === 'lucide' && glyph) || isWorkspaceGlyph(choice)) {
      return { choice, ...fields };
    }
    return image || text || glyph || background ? { choice: 'default', ...fields } : defaultIcon;
  } catch {
    return defaultIcon;
  }
}

const noIconSnapshot = () => null;

export function useWorkspaceIcon(path?: string | null) {
  const key = iconStorageKey(path);
  const subscribe = useCallback((onChange: () => void) => (
    key ? subscribeAppStorageKeys([key], onChange) : () => {}
  ), [key]);
  const read = useCallback(() => key ? appStorage.getItem(key) : null, [key]);
  const raw = useSyncExternalStore(subscribe, read, noIconSnapshot);
  return useMemo(() => parseIconPreference(raw), [raw]);
}

export function updateWorkspaceIcon(path: string, update: (current: WorkspaceIconPreference) => WorkspaceIconPreference) {
  const key = iconStorageKey(path);
  if (!key) return;
  const raw = appStorage.getItem(key);
  const next = update(parseIconPreference(raw));
  if (next.choice === 'default' && !next.image && !next.text && !next.glyph && !next.background) {
    if (raw) appStorage.removeItem(key);
  } else {
    appStorage.setItem(key, JSON.stringify(next));
  }
}

function WorkspaceGlyphMark({ icon: Icon, size, background, filled = false }: {
  icon: LucideIcon;
  size: number;
  background?: string;
  filled?: boolean;
}) {
  const hasFill = filled || Boolean(background);
  return (
    <span
      className={hasFill ? styles.avatar : styles.glyph}
      style={{ width: size, height: size, backgroundColor: background, color: background ? foregroundForBackground(background) : undefined }}
      aria-hidden="true"
    >
      <Icon size={Math.round(size * (hasFill ? 0.62 : 0.75))} strokeWidth={1.8} />
    </span>
  );
}

function LucideWorkspaceMark({ name, size, background }: { name?: string; size: number; background?: string }) {
  const { library } = useWorkspaceGlyphLibrary();
  const icon = lookupWorkspaceGlyph(library, name) ?? FolderClosed;
  return <WorkspaceGlyphMark icon={icon} size={size} background={background} filled />;
}

export function WorkspaceAvatar({ workspace, descriptor, preference, size }: {
  workspace: WorkspaceIdentity;
  descriptor?: IdentityAvatarDescriptor;
  preference: WorkspaceIconPreference;
  size: number;
}) {
  const { choice, image, background, text, glyph } = preference;
  if (choice === 'custom' && image) {
    return (
      <span className={styles.avatar} style={{ width: size, height: size, backgroundColor: background }} aria-hidden="true">
        {/* The resized local image is already a small, self-contained avatar. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image} alt="" />
      </span>
    );
  }
  if (choice === 'lucide') return <LucideWorkspaceMark name={glyph} size={size} background={background} />;
  if (isWorkspaceGlyph(choice)) {
    return <WorkspaceGlyphMark icon={workspaceGlyphs[choice].icon} size={size} background={background} />;
  }
  if (background || (choice === 'text' && text)) {
    const base = descriptor ?? generateIdentityAvatar(workspace.identity, workspace.name);
    const initials = choice === 'text' && text ? text : base.initials;
    if (!background) {
      return <IdentityAvatar identity={workspace.identity} name={workspace.name} descriptor={{ ...base, initials }} size={size} shape="rounded" />;
    }
    return (
      <span className={`${styles.avatar} ${styles.initials}`} style={{ width: size, height: size, fontSize: Math.round(size * 0.4), backgroundColor: background, color: foregroundForBackground(background) }} aria-hidden="true">
        {initials}
      </span>
    );
  }
  return (
    <IdentityAvatar identity={workspace.identity} name={workspace.name} descriptor={descriptor} size={size} shape="rounded" />
  );
}
