'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { BookText, Check, ChevronDown, CircleSlash, Heading2, List, ListOrdered, Plus, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { appStorage, flushAppStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { normalizeChatInstructions, type ChatInstruction } from '../../lib/chat-instructions';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import styles from './chat-instructions.module.css';

const LIBRARY_PREFIX = 'eterx_chat_instruction_v1:';
const menuClass = 'eterx-composer-popout eterx-status-popout eterx-status-popout-project';

function readInstructionLibrary() {
  const saved = appStorage.entries(LIBRARY_PREFIX).reverse().flatMap(([, value]) => {
    try { return [JSON.parse(value)]; } catch { return []; }
  });
  return normalizeChatInstructions(saved) ?? [];
}

function updateScrollFades(element: HTMLElement) {
  element.toggleAttribute('data-fade-top', element.scrollTop > 1);
  element.toggleAttribute('data-fade-bottom', element.scrollHeight - element.clientHeight - element.scrollTop > 1);
}

function useScrollFades(
  ref: RefObject<HTMLElement | null>,
  contentRef?: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => updateScrollFades(element);
    const observer = new ResizeObserver(update);
    observer.observe(element);
    if (contentRef?.current) observer.observe(contentRef.current);
    element.addEventListener('scroll', update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', update);
    };
  }, [contentRef, ref]);
}

function InstructionScrollRegion({ children, className, menu }: {
  children: ReactNode;
  className?: string;
  menu?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useScrollFades(viewport, content);
  return (
    <div ref={viewport} className={`${styles.scrollRegion} ${className ?? ''}`} data-menu-scroll-region={menu || undefined}>
      <div ref={content}>{children}</div>
    </div>
  );
}

function InstructionEditor({ onClose, onSave, restoreFocus }: {
  onClose: () => void;
  onSave: (instruction: ChatInstruction) => void;
  restoreFocus: () => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const titleId = useId();
  const textId = useId();
  const previewId = useId();
  const titleInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  useScrollFades(textarea);
  useLayoutEffect(() => {
    if (textarea.current) updateScrollFades(textarea.current);
  }, [text]);

  const formatLines = (prefix: (index: number) => string) => {
    const field = textarea.current;
    if (!field) return;
    const { selectionStart, selectionEnd } = field;
    const first = text.slice(0, selectionStart).lastIndexOf('\n') + 1;
    const lastSelected = Math.max(selectionStart, selectionEnd - 1);
    const nextBreak = text.indexOf('\n', lastSelected);
    const last = nextBreak < 0 ? text.length : nextBreak;
    const formatted = text.slice(first, last).split('\n')
      .map((line, index) => prefix(index) + line.replace(/^(?:#{1,6} |[-*+] |\d+\. )/, ''))
      .join('\n');
    setText(text.slice(0, first) + formatted + text.slice(last));
    requestAnimationFrame(() => {
      field.focus();
      const caret = first + formatted.length;
      field.setSelectionRange(selectionStart === selectionEnd ? caret : first, caret);
    });
  };

  const save = async () => {
    const instruction = normalizeChatInstructions([{ id, title, text }])?.[0];
    if (!instruction || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    const key = LIBRARY_PREFIX + id;
    appStorage.setItem(key, JSON.stringify(instruction));
    if (await flushAppStorage().catch(() => false)) {
      onSave(instruction);
    } else {
      appStorage.removeItem(key);
      setError('Could not save this instruction. Try again.');
      setSaving(false);
      savingRef.current = false;
    }
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !savingRef.current) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} onClick={event => event.stopPropagation()} />
        <Dialog.Content
          className={styles.editor}
          aria-describedby={undefined}
          onClick={event => event.stopPropagation()}
          onEscapeKeyDown={event => event.stopPropagation()}
          onOpenAutoFocus={event => { event.preventDefault(); titleInput.current?.focus(); }}
          onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}
        >
          <header className={styles.editorHeader}>
            <Dialog.Title>Create an instruction</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className={styles.iconButton} aria-label="Close editor" disabled={saving}><X size={17} /></button>
            </Dialog.Close>
          </header>
          <form className={styles.form} onSubmit={event => { event.preventDefault(); void save(); }}>
            <InstructionScrollRegion className={styles.editorBody}>
              <label className={styles.label} htmlFor={titleId}>Instruction Title</label>
              <input ref={titleInput} id={titleId} className={styles.titleInput} value={title} onChange={event => setTitle(event.target.value)} required />
              <div className={styles.columns}>
                <section className={styles.column}>
                  <div className={styles.columnHeader}>
                    <label className={styles.label} htmlFor={textId}>Instructions</label>
                    <div className={styles.formatting} role="group" aria-label="Text formatting">
                      <button type="button" className={styles.iconButton} title="Heading" aria-label="Heading" onMouseDown={event => event.preventDefault()} onClick={() => formatLines(() => '## ')}><Heading2 size={17} /></button>
                      <button type="button" className={styles.iconButton} title="Bulleted list" aria-label="Bulleted list" onMouseDown={event => event.preventDefault()} onClick={() => formatLines(() => '- ')}><List size={17} /></button>
                      <button type="button" className={styles.iconButton} title="Numbered list" aria-label="Numbered list" onMouseDown={event => event.preventDefault()} onClick={() => formatLines(index => `${index + 1}. `)}><ListOrdered size={17} /></button>
                    </div>
                  </div>
                  <textarea
                    id={textId}
                    ref={textarea}
                    className={`${styles.textarea} ${styles.scrollRegion}`}
                    placeholder="Write or paste your instructions…"
                    value={text}
                    onChange={event => setText(event.target.value)}
                    required
                  />
                </section>
                <section className={styles.column} aria-labelledby={previewId}>
                  <div className={styles.columnHeader}><h3 id={previewId} className={styles.label}>Preview</h3></div>
                  <InstructionScrollRegion className={styles.preview}>
                    {text.trim() ? <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      skipHtml
                      components={{ img: ({ alt }) => <span>{alt}</span>, a: ({ children }) => <span>{children}</span> }}
                    >{text}</ReactMarkdown> : <p className={styles.previewEmpty}>Your formatted instructions will appear here.</p>}
                  </InstructionScrollRegion>
                </section>
              </div>
              {error && <p className={styles.error} role="alert">{error}</p>}
            </InstructionScrollRegion>
            <footer className={styles.editorFooter}>
              <Dialog.Close asChild><button type="button" className={styles.secondaryButton} disabled={saving}>Cancel</button></Dialog.Close>
              <button className={styles.saveButton} type="submit" disabled={saving || !title.trim() || !text.trim()}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ChatInstructionPicker({ open, selection, onToggle, onSelect }: {
  open: boolean;
  selection: readonly ChatInstruction[];
  onToggle: (event: React.MouseEvent) => void;
  onSelect: (instruction: ChatInstruction, enabled: boolean) => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [library, setLibrary] = useState<ChatInstruction[]>([]);
  const menuId = useId();
  useEffect(() => {
    if (!open) return;
    const refresh = () => setLibrary(readInstructionLibrary());
    const unsubscribe = subscribeAppStorageKeys(key => key.startsWith(LIBRARY_PREFIX), refresh);
    refresh();
    return unsubscribe;
  }, [open]);

  const selectedIds = new Set(selection.map(instruction => instruction.id));
  return (
    <div ref={anchor} className="eterx-new-chat-status-anchor">
      <button
        type="button"
        className={`eterx-new-chat-status-item ${open ? 'is-open' : ''}`}
        aria-label={selection.length ? `Instructions, ${selection.length} selected` : 'Instructions'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={onToggle}
      >
        <BookText className="eterx-new-chat-status-icon" strokeWidth={1.9} />
        <span>Instructions</span>
        {selection.length > 0 && <span className={styles.count} aria-hidden="true">{selection.length}</span>}
        <ChevronDown className="eterx-new-chat-status-chevron" strokeWidth={2.1} />
      </button>
      {open && (
        <AdaptiveMenu
          id={menuId}
          role="dialog"
          aria-label="Instructions"
          className={menuClass}
          portalAnchorRef={anchor}
          heightLimit={290}
          onClick={event => event.stopPropagation()}
        >
          {library.length ? (
            <>
              <InstructionScrollRegion className="eterx-status-menu-section" menu>
                {library.map(instruction => {
                  const enabled = selectedIds.has(instruction.id);
                  return (
                    <button
                      key={instruction.id}
                      type="button"
                      className={`eterx-status-menu-item ${enabled ? 'is-selected' : ''}`}
                      title={instruction.title}
                      aria-pressed={enabled}
                      onClick={() => onSelect(instruction, !enabled)}
                    >
                      <span className={styles.menuTitle}>{instruction.title}</span>
                      <span className={styles.check} data-selected={enabled || undefined} aria-hidden="true">
                        {enabled && <Check size={11} strokeWidth={2.6} />}
                      </span>
                    </button>
                  );
                })}
              </InstructionScrollRegion>
              <div className="eterx-status-menu-rule" />
            </>
          ) : <div className="eterx-status-empty">Nothing to show</div>}
          <button type="button" ref={createButton} className="eterx-status-menu-item eterx-project-action" onClick={() => setEditorOpen(true)}>
            <Plus className="eterx-status-menu-icon" aria-hidden="true" />
            <span className={styles.menuTitle}>Create an instruction</span>
          </button>
          {editorOpen && <InstructionEditor
            onClose={() => setEditorOpen(false)}
            onSave={instruction => { onSelect(instruction, true); setEditorOpen(false); }}
            restoreFocus={() => createButton.current?.focus({ preventScroll: true })}
          />}
        </AdaptiveMenu>
      )}
    </div>
  );
}

export function CancelChatInstructionsMenu({ anchor, instructions, onCancel, onClose }: {
  anchor: RefObject<HTMLElement | null>;
  instructions: readonly ChatInstruction[];
  onCancel: (id?: string) => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) onClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose]);

  return (
    <AdaptiveMenu
      className={menuClass}
      preferredSide="top"
      heightLimit={290}
      portalAnchorRef={anchor}
      menuRef={menu}
      role="dialog"
      aria-label="Cancel your instruction"
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose(true);
        }
      }}
    >
      <button type="button" className="eterx-status-menu-item" onClick={() => onCancel()}>
        <CircleSlash className="eterx-status-menu-icon" aria-hidden="true" />
        <span className={styles.menuTitle}>All</span>
      </button>
      <div className="eterx-status-menu-rule" />
      <InstructionScrollRegion className="eterx-status-menu-section" menu>
        {instructions.map(({ id, title }) => (
          <button key={id} type="button" className="eterx-status-menu-item" title={title} onClick={() => onCancel(id)}>
            <BookText className="eterx-status-menu-icon" aria-hidden="true" />
            <span className={styles.menuTitle}>{title}</span>
          </button>
        ))}
      </InstructionScrollRegion>
    </AdaptiveMenu>
  );
}
