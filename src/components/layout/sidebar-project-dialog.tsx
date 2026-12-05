import * as React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronDown, FolderClosed, FolderOpen, FolderPlus, X } from 'lucide-react';
import { projectFolderName } from '../../lib/project-folders';
import { NavigationMenu } from './sidebar-navigation';
import styles from './sidebar-navigation.module.css';

type ProjectSource = 'workspace' | 'existing';

export function SidebarProjectDialog({ trigger, onClose, onCreate }: {
  trigger: HTMLButtonElement | null;
  onClose: () => void;
  onCreate: (path: string, name: string) => void;
}) {
  const [name, setName] = React.useState('');
  const [source, setSource] = React.useState<ProjectSource>('workspace');
  const [folder, setFolder] = React.useState('');
  const [pending, setPending] = React.useState<'choose' | 'create' | null>(null);
  const [error, setError] = React.useState('');
  const [menuContainer, setMenuContainer] = React.useState<HTMLDivElement | null>(null);
  const nameInput = React.useRef<HTMLInputElement>(null);
  const pendingRef = React.useRef(false);
  const created = React.useRef(false);
  const selectFolder = (window as Window & { electronAPI?: {
    selectFolder?: () => Promise<string | null>;
  } }).electronAPI?.selectFolder;
  const submitEnabled = name.trim() !== '' && (source === 'workspace' || folder.trim() !== '');

  const chooseFolder = async () => {
    if (!selectFolder || pendingRef.current) return;
    pendingRef.current = true;
    setPending('choose');
    setError('');
    try {
      const selected = await selectFolder();
      if (selected) {
        const previousName = folder && projectFolderName(folder).slice(0, 80);
        setFolder(selected);
        setName(current => current.trim() && current !== previousName ? current : projectFolderName(selected).slice(0, 80));
      }
    } catch {
      setError('Could not open the folder picker.');
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRef.current || !submitEnabled) return;
    const projectName = name.trim();
    pendingRef.current = true;
    setPending('create');
    setError('');
    try {
      const response = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: projectName, folder: source === 'existing' ? folder.trim() : undefined }),
      });
      const result = await response.json();
      if (!response.ok || typeof result.path !== 'string') {
        setError(typeof result.error === 'string' ? result.error : 'Could not create the project.');
        return;
      }
      created.current = true;
      onCreate(result.path, projectName);
    } catch {
      setError('Could not create the project. Try again.');
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !pendingRef.current) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content ref={setMenuContainer} className={styles.dialog + ' ' + styles.projectDialog} aria-describedby={undefined}
          onOpenAutoFocus={event => {
            event.preventDefault();
            nameInput.current?.focus();
          }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (!created.current) trigger?.focus({ preventScroll: true });
          }}>
          <div className={styles.dialogHeader}>
            <Dialog.Title className={styles.dialogTitle}>Create project</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className={styles.iconButton} disabled={!!pending} aria-label="Close">
                <X size={16} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <form onSubmit={submit} aria-busy={!!pending}>
            <label className={styles.projectNameField}>
              <FolderClosed size={17} aria-hidden="true" />
              <input ref={nameInput} aria-label="Project name" placeholder="Project name" value={name} required autoComplete="off"
                maxLength={80} disabled={!!pending} onChange={event => { setName(event.target.value); setError(''); }} />
            </label>
            <fieldset className={styles.sourceFields} disabled={!!pending}>
              <legend>Source folder</legend>
              <div className={styles.sourceCard}>
                <Menu.Root modal={false}>
                  <Menu.Trigger asChild>
                    <button type="button" className={styles.sourceTrigger}>
                      {source === 'workspace' ? <FolderPlus size={16} aria-hidden="true" /> : <FolderOpen size={16} aria-hidden="true" />}
                      <span>{source === 'workspace' ? 'New folder in EterX workspace' : 'Use an existing folder'}</span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </button>
                  </Menu.Trigger>
                  <NavigationMenu container={menuContainer} align="start" aria-label="Project source">
                    <Menu.RadioGroup value={source} onValueChange={value => { setSource(value as ProjectSource); setError(''); }}>
                      <Menu.RadioItem value="workspace" className={styles.item}>
                        <FolderPlus aria-hidden="true" /> New folder
                        <Menu.ItemIndicator className={styles.trailing}><Check aria-hidden="true" /></Menu.ItemIndicator>
                      </Menu.RadioItem>
                      <Menu.RadioItem value="existing" className={styles.item}>
                        <FolderOpen aria-hidden="true" /> Existing folder
                        <Menu.ItemIndicator className={styles.trailing}><Check aria-hidden="true" /></Menu.ItemIndicator>
                      </Menu.RadioItem>
                    </Menu.RadioGroup>
                  </NavigationMenu>
                </Menu.Root>
                {source === 'existing' && (selectFolder ? (
                  <div className={styles.folderChoice}>
                    {folder && <span title={folder} dir="auto">{folder}</span>}
                    <button type="button" onClick={() => void chooseFolder()}>
                      {pending === 'choose' ? 'Choosing…' : folder ? 'Change folder' : 'Choose folder'}
                    </button>
                  </div>
                ) : (
                  <input className={styles.sourcePath} value={folder} aria-label="Folder path" placeholder="Absolute folder path"
                    spellCheck={false} autoComplete="off" required onChange={event => { setFolder(event.target.value); setError(''); }} />
                ))}
              </div>
            </fieldset>
            {error && <p role="alert" className={styles.projectError}>{error}</p>}
            <div className={styles.dialogActions}>
              <Dialog.Close asChild><button type="button" disabled={!!pending}>Cancel</button></Dialog.Close>
              <button type="submit" disabled={!submitEnabled || !!pending}>{pending === 'create' ? 'Creating…' : 'Create project'}</button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
