'use client';

import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react';
import { Check, ChevronLeft, ChevronRight, Image as ImageIcon, ImageUp, Search, Shapes, Type } from 'lucide-react';
import type { IdentityAvatarDescriptor } from '../ui/identity-avatar';
import {
  foregroundForBackground, normalizeWorkspaceIconColor, normalizeWorkspaceIconText, updateWorkspaceIcon, useWorkspaceIcon, WorkspaceAvatar,
  type WorkspaceIconPreference, type WorkspaceIdentity,
} from '../ui/workspace-avatar';
import {
  DEFAULT_WORKSPACE_GLYPH, isWorkspaceGlyph, labelWorkspaceGlyph, useWorkspaceGlyphLibrary, workspaceGlyphs,
} from '../ui/workspace-icon-glyphs';
import styles from './appearance-controls.module.css';

const iconModes = [
  { id: 'text', label: 'Text', icon: Type },
  { id: 'lucide', label: 'Lucide', icon: Shapes },
  { id: 'image', label: 'Image', icon: ImageIcon },
] as const;

const backgroundColors = [
  { name: 'Slate', value: '#3e4959' },
  { name: 'Ocean', value: '#2f5974' },
  { name: 'Pine', value: '#365b4d' },
  { name: 'Plum', value: '#654d73' },
  { name: 'Clay', value: '#805444' },
  { name: 'Sand', value: '#d8c49d' },
] as const;

type IconDraft = {
  mode: (typeof iconModes)[number]['id'];
  text: string;
  glyph: string;
  background: string;
  image?: string;
};

function createDraft(preference: WorkspaceIconPreference): IconDraft {
  const { choice } = preference;
  const legacyIcon = isWorkspaceGlyph(choice) ? workspaceGlyphs[choice].icon : undefined;
  return {
    mode: choice === 'custom' ? 'image' : (choice === 'lucide' || legacyIcon) ? 'lucide' : 'text',
    text: preference.text ?? '',
    glyph: legacyIcon?.displayName ?? preference.glyph ?? DEFAULT_WORKSPACE_GLYPH,
    background: preference.background ?? '',
    image: preference.image,
  };
}

function draftPreview(draft: IconDraft, text: string, background?: string): WorkspaceIconPreference {
  if (draft.mode === 'image' && draft.image) return { choice: 'custom', image: draft.image, background };
  if (draft.mode === 'lucide') return { choice: 'lucide', glyph: draft.glyph, background };
  return { choice: text || background ? 'text' : 'default', text: text || undefined, background };
}

async function resizeWorkspaceImage(file: File) {
  if (file.size > 10 * 1024 * 1024) throw new Error('Choose an image smaller than 10 MB.');
  if (!/^image\/(png|jpeg|webp)$/.test(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name)) {
    throw new Error('Choose a PNG, JPG, or WebP image.');
  }
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('Could not read that image. Choose a different file.'); });
  try {
    const size = 160;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare the workspace icon.');
    const crop = Math.min(bitmap.width, bitmap.height);
    context.drawImage(bitmap, (bitmap.width - crop) / 2, (bitmap.height - crop) / 2, crop, crop, 0, 0, size, size);
    return canvas.toDataURL('image/webp', 0.9);
  } finally {
    bitmap.close();
  }
}

const iconsPerPage = 24;

function WorkspaceGlyphPicker({ value, onSelect }: { value: string; onSelect: (name: string) => void }) {
  const { library, failed, retry } = useWorkspaceGlyphLibrary();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const icons = useMemo(() => (
    Object.entries(library ?? {})
      .map(([name, Icon]) => ({ name, Icon, label: labelWorkspaceGlyph(name) }))
      .sort((first, second) => first.label.localeCompare(second.label))
  ), [library]);
  const matching = useMemo(() => {
    const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (!terms.length) return icons;
    return icons.filter(({ name, label }) => {
      const searchText = `${name} ${label}`.toLowerCase();
      return terms.every(term => searchText.includes(term));
    });
  }, [icons, query]);
  const start = page * iconsPerPage;
  const end = Math.min(start + iconsPerPage, matching.length);

  return (
    <div className={styles.glyphPicker}>
      <div className={styles.glyphSearch}>
        <Search size={15} aria-hidden="true" />
        <input type="search" aria-label="Search Lucide icons" placeholder="Search Lucide icons" maxLength={100}
          value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      </div>
      {failed ? (
        <div className={styles.glyphEmpty} role="status">
          Lucide icons couldn’t load.
          <button type="button" className={styles.action} onClick={retry}>Retry</button>
        </div>
      ) : !library ? <p className={styles.glyphEmpty} role="status">Loading icons…</p>
        : !matching.length ? <p className={styles.glyphEmpty} role="status">No icons match your search.</p>
        : (
          <>
            <div className={styles.glyphGrid} role="group" aria-label="Lucide icons">
              {matching.slice(start, end).map(({ name, Icon, label }) => (
                <button key={name} type="button" className={styles.glyphOption}
                  title={label} aria-label={label} aria-pressed={value === name} onClick={() => onSelect(name)}>
                  <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
                  {value === name && <Check className={styles.glyphCheck} size={9} strokeWidth={2.5} aria-hidden="true" />}
                </button>
              ))}
            </div>
            <div className={styles.glyphNavigation}>
              <span>{labelWorkspaceGlyph(value)}</span>
              <div className={styles.glyphPager}>
                <span aria-live="polite">{start + 1}–{end} of {matching.length}</span>
                <button type="button" className={styles.action} aria-label="Previous icons" disabled={!page} onClick={() => setPage(page - 1)}>
                  <ChevronLeft size={15} aria-hidden="true" />
                </button>
                <button type="button" className={styles.action} aria-label="Next icons" disabled={end === matching.length} onClick={() => setPage(page + 1)}>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </div>
            </div>
          </>
        )}
    </div>
  );
}

export function WorkspaceIconEditor({ workspace, path, descriptor }: {
  workspace: WorkspaceIdentity;
  path: string;
  descriptor?: IdentityAvatarDescriptor;
}) {
  const preference = useWorkspaceIcon(path);
  const [draft, setDraft] = useState<IconDraft | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const editorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const uploadRevision = useRef(0);

  useEffect(() => () => { uploadRevision.current += 1; }, []);

  const updateDraft = (changes: Partial<IconDraft>) => {
    setDraft(current => current ? { ...current, ...changes } : current);
  };

  const closeEditor = () => {
    uploadRevision.current += 1;
    setDraft(null);
    setUploading(false);
    setError('');
    editRef.current?.focus({ preventScroll: true });
  };

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const revision = ++uploadRevision.current;
    setUploading(true);
    setError('');
    try {
      const image = await resizeWorkspaceImage(file);
      if (uploadRevision.current === revision) updateDraft({ image });
    } catch (reason) {
      if (uploadRevision.current === revision) setError(reason instanceof Error ? reason.message : 'Could not load that image.');
    } finally {
      if (uploadRevision.current === revision) setUploading(false);
    }
  }

  const background = normalizeWorkspaceIconColor(draft?.background);
  const invalidColor = Boolean(draft?.background.trim()) && !background;
  const text = normalizeWorkspaceIconText(draft?.text);
  const preview = draft ? draftPreview(draft, text, background) : preference;
  const currentLabel = preference.choice === 'custom' ? 'Uploaded image'
    : preference.choice === 'lucide' ? labelWorkspaceGlyph(preference.glyph ?? DEFAULT_WORKSPACE_GLYPH)
      : isWorkspaceGlyph(preference.choice) ? workspaceGlyphs[preference.choice].label
        : preference.choice === 'text' && preference.text ? `Text · ${preference.text}` : 'Folder initials';
  const canSave = !invalidColor && !uploading && (draft?.mode !== 'image' || Boolean(draft.image));

  function save() {
    if (!draft || !canSave) return;
    updateWorkspaceIcon(path, current => ({
      choice: preview.choice,
      background,
      image: draft.mode === 'image' ? draft.image : current.image,
      text: draft.mode === 'text' ? preview.text : current.text,
      glyph: draft.mode === 'lucide' ? draft.glyph : current.glyph,
    }));
    closeEditor();
  }

  return (
    <div className={styles.workspaceSection} data-settings-search-target="focus-sidebar-icon" tabIndex={-1}>
      <div className={styles.iconHeader}>
        <span className={styles.currentIcon}>
          <WorkspaceAvatar workspace={workspace} descriptor={descriptor} preference={preference} size={26} />
        </span>
        <div className={styles.settingText}>
          <div className={styles.title}>Focus sidebar icon</div>
          <p>{currentLabel}</p>
        </div>
        <button ref={editRef} type="button" className={styles.action} aria-expanded={Boolean(draft)}
          aria-controls={draft ? editorId : undefined} onClick={() => draft ? closeEditor() : setDraft(createDraft(preference))}>
          Edit icon
        </button>
      </div>

      {draft && (
        <div id={editorId} className={styles.iconEditor} onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          closeEditor();
        }}>
          <div className={styles.iconEditorLayout}>
            <div className={styles.iconPreview} role="img" aria-label="Icon preview">
              <WorkspaceAvatar workspace={workspace} descriptor={descriptor} preference={preview} size={54} />
              <span aria-hidden="true">Preview</span>
            </div>

            <div className={styles.iconEditorFields}>
              <div className={styles.iconModes} role="group" aria-label="Icon type">
                {iconModes.map(({ id, label, icon: Icon }) => (
                  <button key={id} type="button" className={styles.iconMode} aria-pressed={draft.mode === id}
                    onClick={() => updateDraft({ mode: id })}>
                    <Icon size={14} aria-hidden="true" />{label}
                  </button>
                ))}
              </div>

              {draft.mode === 'text' && (
                <div className={styles.iconField}>
                  <label htmlFor={editorId + '-text'}>Icon text</label>
                  <input id={editorId + '-text'} type="text" value={draft.text} maxLength={64} placeholder={descriptor?.initials ?? 'Initials'}
                    autoComplete="off" spellCheck={false} aria-describedby={editorId + '-text-hint'}
                    onChange={event => updateDraft({ text: event.target.value })}
                    onBlur={() => updateDraft({ text })} />
                  <small id={editorId + '-text-hint'}>Up to two characters. Leave blank for folder initials.</small>
                </div>
              )}
              {draft.mode === 'lucide' && <WorkspaceGlyphPicker value={draft.glyph} onSelect={glyph => updateDraft({ glyph })} />}
              {draft.mode === 'image' && (
                <div className={styles.iconUpload}>
                  <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden
                    aria-label="Choose a workspace image" onChange={event => void upload(event)} />
                  <button type="button" className={styles.action} disabled={uploading} onClick={() => inputRef.current?.click()}>
                    <ImageUp size={15} aria-hidden="true" />{draft.image ? 'Replace image' : 'Upload image'}
                  </button>
                  <small>PNG, JPG, or WebP up to 10 MB.</small>
                  {uploading && <span role="status">Preparing image…</span>}
                  {error && <span className={styles.error} role="alert">{error}</span>}
                </div>
              )}

              <div className={styles.iconBackground}>
                <span className={styles.iconLabel}>Background</span>
                <div className={styles.backgroundOptions} role="group" aria-label="Background colors">
                  <button type="button" className={styles.autoColor} aria-pressed={!draft.background.trim()}
                    onClick={() => updateDraft({ background: '' })}>
                    {!draft.background.trim() && <Check size={12} aria-hidden="true" />}Auto
                  </button>
                  {backgroundColors.map(({ name, value }) => (
                    <button key={value} type="button" className={styles.colorSwatch} aria-label={name} title={name}
                      aria-pressed={background === value}
                      style={{ '--icon-swatch': value, '--icon-swatch-ink': foregroundForBackground(value) } as CSSProperties}
                      onClick={() => updateDraft({ background: value })}>
                      {background === value && <Check size={14} strokeWidth={2.5} aria-hidden="true" />}
                    </button>
                  ))}
                  <div className={styles.customColor}>
                    <input type="color" value={background ?? '#3e4959'} aria-label="Pick a custom background color"
                      onChange={event => updateDraft({ background: event.target.value })} />
                    <input type="text" value={draft.background} placeholder="Hex color" maxLength={7}
                      aria-label="Background hex color" autoComplete="off" spellCheck={false}
                      aria-invalid={invalidColor || undefined} aria-describedby={invalidColor ? editorId + '-color-error' : undefined}
                      onChange={event => updateDraft({ background: event.target.value })}
                      onBlur={() => { if (background) updateDraft({ background }); }} />
                  </div>
                </div>
                {invalidColor && <p id={editorId + '-color-error'} className={styles.error}>Enter a hex color such as #365B4D.</p>}
              </div>
            </div>
          </div>

          <div className={styles.iconEditorActions}>
            <button type="button" className={styles.iconReset} onClick={() => updateDraft({ mode: 'text', text: '', background: '' })}>Use default</button>
            <div>
              <button type="button" className={styles.action} onClick={closeEditor}>Cancel</button>
              <button type="button" className={styles.iconSave} disabled={!canSave} onClick={save}>
                <Check size={14} aria-hidden="true" />Save icon
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
