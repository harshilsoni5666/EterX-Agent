'use client';

import { useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, FolderClosed } from 'lucide-react';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { chatMatchesScope, type ChatScope } from '../../lib/chat-scope';
import { isAbsolutePathLike } from '../../lib/path-utils';
import { DEFAULT_WORKSPACE_PATH_KEY, projectFolderName, readRecentProjects, RECENT_PROJECTS_KEY } from '../../lib/project-folders';
import { SCHEDULED_TASKS_STORAGE_KEY } from '../../lib/scheduled-tasks';
import { assignWorkspaceAvatars, workspaceIdentity, type WorkspaceSource } from '../ui/workspace-avatar';
import { ProjectFolderPicker, useProjectFolderBrowse } from './project-folder-picker';
import { WorkspaceIconEditor } from './workspace-icon-editor';
import styles from './appearance-controls.module.css';

const noSnapshot = () => null;
const subscribeDefaultFolder = (onChange: () => void) => subscribeAppStorageKeys([DEFAULT_WORKSPACE_PATH_KEY], onChange);
const subscribeRecentFolders = (onChange: () => void) => subscribeAppStorageKeys([RECENT_PROJECTS_KEY], onChange);
const subscribeTaskFolders = (onChange: () => void) => subscribeAppStorageKeys([SCHEDULED_TASKS_STORAGE_KEY], onChange);
const readDefaultFolder = () => appStorage.getItem(DEFAULT_WORKSPACE_PATH_KEY);
const readRecentFolders = () => appStorage.getItem(RECENT_PROJECTS_KEY);
const readTaskFolders = () => appStorage.getItem(SCHEDULED_TASKS_STORAGE_KEY);

function resolveTaskFolders(raw: string | null): WorkspaceSource[] {
  try {
    const records: unknown = JSON.parse(raw || '[]');
    return Array.isArray(records)
      ? records.filter(record => typeof record?.id === 'string')
      : [];
  } catch { return []; }
}

export function WorkspaceFolderSettings({ sources, scope }: { sources?: readonly WorkspaceSource[]; scope?: ChatScope }) {
  const defaultFolder = useSyncExternalStore(subscribeDefaultFolder, readDefaultFolder, noSnapshot);
  const recentSnapshot = useSyncExternalStore(subscribeRecentFolders, readRecentFolders, noSnapshot);
  const taskSnapshot = useSyncExternalStore(subscribeTaskFolders, readTaskFolders, noSnapshot);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState('');
  const pickerId = useId();
  const trigger = useRef<HTMLButtonElement>(null);

  const recents = useMemo(() => readRecentProjects(recentSnapshot), [recentSnapshot]);
  const path = defaultFolder?.trim() || recents.find(project => isAbsolutePathLike(project.path))?.path.trim() || null;
  const name = path ? projectFolderName(path) : 'Choose a folder';
  const workspace = useMemo(() => workspaceIdentity({ workspacePath: path }), [path]);
  const descriptor = useMemo(() => {
    const known = sources ?? recents.map(project => ({ workspacePath: project.path }));
    const visible = scope ? known.filter(source => chatMatchesScope(source, scope)) : known;
    return assignWorkspaceAvatars(
      [...visible, { workspacePath: path }],
      resolveTaskFolders(taskSnapshot),
    ).get(workspace.identity);
  }, [path, recents, scope, sources, taskSnapshot, workspace.identity]);

  const selectFolder = (folder: string | null) => {
    if (!isAbsolutePathLike(folder)) {
      setError('Choose a folder or enter its full path.');
      return;
    }
    setError('');
    appStorage.setItem(DEFAULT_WORKSPACE_PATH_KEY, folder.trim());
  };

  const browse = useProjectFolderBrowse('appearance', path, false, selectFolder, () => {
    setError('Could not open the folder picker. Try entering the full path.');
  }, isAbsolutePathLike);

  const closePicker = () => {
    setPickerOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <div className={styles.workspaceSection} data-settings-search-target="workspace-folder" tabIndex={-1}>
        <div className={styles.folderRow}>
          <div className={styles.settingText}>
            <div className={styles.title}>Workspace folder</div>
            <p>{!defaultFolder?.trim() && path ? 'Last used folder. Select it to use it for new chats.' : 'Choose the folder for new chats.'}</p>
          </div>
          <button
            ref={trigger}
            type="button"
            className={styles.folderButton}
            aria-expanded={pickerOpen}
            aria-controls={pickerOpen ? pickerId : undefined}
            aria-label={`Workspace folder, ${name}`}
            title={path ?? undefined}
            onClick={() => setPickerOpen(value => !value)}
          >
            <FolderClosed className={styles.folderSymbol} size={18} strokeWidth={1.8} aria-hidden="true" />
            <span className={styles.folderLabel}>
              <strong>{name}</strong>
              {path && <small>{path}</small>}
            </span>
            <ChevronDown className={styles.folderChevron} size={14} aria-hidden="true" />
          </button>
        </div>
        {pickerOpen && (
          <div id={pickerId}>
            <ProjectFolderPicker
              workspacePath={path}
              workspaceName={name}
              locked={false}
              onSelect={selectFolder}
              onBrowse={() => void browse()}
              onClose={closePicker}
              className={styles.folderMenu}
              appearance
            />
          </div>
        )}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
      {path ? (
        <WorkspaceIconEditor key={workspace.identity} workspace={workspace} path={path} descriptor={descriptor} />
      ) : (
        <p className={`${styles.workspaceSection} ${styles.emptyIcon}`} data-settings-search-target="focus-sidebar-icon" tabIndex={-1}>
          Select a folder to customize its Focus sidebar icon.
        </p>
      )}
    </>
  );
}
