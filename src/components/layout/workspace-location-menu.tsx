'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Check, GitFork, Info, LaptopMinimal, Loader2, Terminal, Clock3 } from 'lucide-react';
import type { ManagedWorkspace, RunLocation, WorkspaceAction } from '../../lib/managed-workspaces';

const options = [
  { id: 'local' as const, label: 'Work locally', icon: LaptopMinimal },
  { id: 'worktree' as const, label: 'New worktree', icon: GitFork },
  { id: 'sandbox' as const, label: 'Scratch workspace', icon: Terminal },
];

export function WorkspaceLocationMenu({ location, workspace, retentionDays, busy, error, locked, choose, update, heading = 'Start in', onDetailsChange }: {
  location: RunLocation; workspace: ManagedWorkspace | null; retentionDays: number; busy: boolean; error: string; locked: boolean;
  choose: (location: RunLocation) => Promise<boolean>; update: (change: WorkspaceAction) => Promise<boolean>;
  heading?: string;
  onDetailsChange?: (open: boolean) => void;
}) {
  const [details, setDetails] = useState<RunLocation | null>(null);
  useEffect(() => {
    onDetailsChange?.(details !== null);
  }, [details, onDetailsChange]);
  useEffect(() => () => { onDetailsChange?.(false); }, [onDetailsChange]);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [renameDraft, setRenameDraft] = useState<{ id: string; branch: string; value: string } | null>(null);
  const renameInputId = useId();
  const renameButton = useRef<HTMLButtonElement>(null);
  const infoButtons = useRef<Partial<Record<RunLocation, HTMLButtonElement | null>>>({});
  const selectedDetails = workspace?.kind === details ? workspace : null;
  const isWorktree = details === 'worktree';
  const rename = renameDraft?.id === selectedDetails?.id ? renameDraft : null;
  const branchChanged = !!rename && rename.branch !== selectedDetails?.branch;
  const nextName = rename?.value.trim();
  const canSave = !!nextName && nextName !== rename?.branch && !branchChanged && !busy && !locked;
  const back = () => {
    const previous = details;
    setDetails(null);
    setConfirmRemove(false);
    setRenameDraft(null);
    requestAnimationFrame(() => previous && infoButtons.current[previous]?.focus());
  };
  const closeRename = () => {
    setRenameDraft(null);
    requestAnimationFrame(() => renameButton.current?.focus());
  };
  const saveBranch = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rename || !nextName || !canSave) return;
    if (await update({ action: 'rename', name: nextName, expectedBranch: rename.branch })) closeRename();
  };
  return <div className="eterx-workspace-location-menu" aria-busy={busy}>
    {details ? <section className="eterx-workspace-details" aria-label={`${isWorktree ? 'Worktree' : 'Scratch workspace'} details`}>
      <button type="button" autoFocus onClick={back} className="eterx-workspace-back">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{isWorktree ? (selectedDetails ? 'Worktree' : 'New worktree') : 'Scratch workspace'}</span>
      </button>
      {(!selectedDetails || !isWorktree) && <p>{isWorktree
        ? 'Work on a separate branch and folder from the selected repository’s current commit. Your original folder stays available.'
        : `A fresh local folder for temporary work. New scratch workspaces expire ${retentionDays} ${retentionDays === 1 ? 'day' : 'days'} after creation.`}</p>}
      {isWorktree ? !selectedDetails && <>
        <div className="eterx-workspace-detail-block"><strong>Separate changes</strong><p>Uncommitted changes stay in the source folder. Dependencies are installed only when your task needs them.</p></div>
        <div className="eterx-workspace-detail-block"><strong>Keep your work</strong><p>Worktrees do not expire. Review and merge the branch when you are ready.</p></div>
      </> : <>
        <div className="eterx-workspace-detail-block"><strong>Automatic cleanup</strong><p>Files are deleted after expiry while EterX is running, or after its next launch. Active agents and open terminals delay cleanup. Chat history stays available.</p></div>
        <div className="eterx-workspace-detail-block"><strong>Your device, your tools</strong><p>This is a temporary folder on this device. It uses the same permissions as local work.</p></div>
      </>}
      {selectedDetails && <div className="eterx-workspace-receipt">
        <strong>{selectedDetails.status === 'expired' ? 'Workspace expired' : isWorktree ? 'Current worktree' : 'Current scratch workspace'}</strong>
        <p className="eterx-workspace-path" title={selectedDetails.path}>{selectedDetails.path}</p>
        {isWorktree && <p className="eterx-workspace-path">{selectedDetails.branch ? `Branch · ${selectedDetails.branch}` : 'Branch unavailable'}</p>}
        <p>Created · {new Date(selectedDetails.createdAt).toLocaleString()}</p>
        {details === 'sandbox' && <p>{selectedDetails.expiresAt ? `Expires · ${new Date(selectedDetails.expiresAt).toLocaleString()}` : 'Kept until you remove it'}</p>}
        {details === 'sandbox' && selectedDetails.status === 'ready' && <div className="eterx-workspace-actions">
          <button type="button" disabled={busy} onClick={() => void update({ action: 'extend' })}>+{retentionDays} days</button>
          {selectedDetails.expiresAt && <button type="button" disabled={busy} onClick={() => void update({ action: 'keep' })}>Keep workspace</button>}
        </div>}
        {selectedDetails.status === 'ready' && (rename ? <form className="eterx-workspace-rename" onSubmit={saveBranch} onKeyDown={event => {
          if (event.key === 'Escape' && !busy) {
            event.stopPropagation();
            closeRename();
          }
        }}>
          <label htmlFor={renameInputId}>New branch name</label>
          <input
            id={renameInputId}
            value={rename.value}
            maxLength={240}
            disabled={busy || locked}
            autoFocus
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onFocus={event => event.currentTarget.select()}
            onChange={event => setRenameDraft({ ...rename, value: event.target.value })}
          />
          {branchChanged && !error && <p role="status">The checked-out branch changed. Reopen the rename field to use the current branch.</p>}
          <div className="eterx-workspace-actions">
            <button type="submit" disabled={!canSave}>Rename branch</button>
            <button type="button" disabled={busy} onClick={closeRename}>Cancel</button>
          </div>
        </form> : <div className="eterx-workspace-actions">
          {confirmRemove ? <>
            <p>{details === 'sandbox' ? 'Permanently delete the files in this scratch workspace? Chat history will be kept.' : 'Remove this worktree folder? Uncommitted changes block removal. The branch will be kept.'}</p>
            <button type="button" disabled={busy || locked} onClick={() => void update({ action: 'remove' })}>{details === 'sandbox' ? 'Delete scratch files' : 'Remove worktree'}</button>
            <button type="button" disabled={busy} onClick={() => setConfirmRemove(false)}>Cancel</button>
          </> : <>
            {isWorktree && selectedDetails.branch && <button type="button" ref={renameButton} disabled={busy || locked} onClick={() => {
              const { id, branch } = selectedDetails;
              if (branch) setRenameDraft({ id, branch, value: branch });
            }}>Rename branch…</button>}
            <button type="button" disabled={busy || locked} onClick={() => setConfirmRemove(true)}>Remove workspace…</button>
          </>}
        </div>)}
      </div>}
      {details === 'sandbox' && <p className="eterx-workspace-footnote">Change the default in Settings → General → Scratch workspace retention. Changes apply to new workspaces.</p>}
    </section> : <>
      <div className="eterx-status-menu-label">{heading}</div>
      {options.map(option => {
        const currentWorktree = option.id === 'worktree' && workspace?.kind === 'worktree';
        const label = currentWorktree ? workspace.branch || 'Current worktree' : option.label;
        const infoLabel = currentWorktree ? 'Manage worktree' : `About ${option.label.toLowerCase()}`;
        return <div key={option.id} className="eterx-workspace-option" data-selected={location === option.id}>
          <button type="button" disabled={busy || locked} aria-pressed={location === option.id} onClick={() => void choose(option.id)}>
            <option.icon className="eterx-status-menu-icon" strokeWidth={1.95} />
            <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
            {location === option.id && <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.05} />}
          </button>
          {option.id !== 'local' && <button type="button" ref={node => { infoButtons.current[option.id] = node; }} className="eterx-workspace-info" aria-label={infoLabel} title={infoLabel} aria-haspopup="dialog" onClick={() => setDetails(option.id)}>
            <Info className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
          </button>}
        </div>;
      })}
      {workspace?.kind === 'sandbox' && <button type="button" className="eterx-workspace-expiry" onClick={() => setDetails('sandbox')}>
        <Clock3 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{workspace.status === 'expired' ? 'Expired · create a new workspace' : workspace.expiresAt ? `Expires ${new Date(workspace.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}` : 'Kept · no automatic deletion'}</span>
      </button>}
      {locked && <p className="eterx-workspace-footnote">Workspace changes are available when this run finishes.</p>}
    </>}
    {busy && <div className="eterx-workspace-feedback" role="status"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {rename ? 'Renaming branch…' : 'Preparing workspace…'}</div>}
    {error && <p className="eterx-workspace-error" role="alert">{error}</p>}
  </div>;
}
