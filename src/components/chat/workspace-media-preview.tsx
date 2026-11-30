'use client';

import { useEffect, useRef, useState } from 'react';
import { Download, FileWarning, Loader2 } from 'lucide-react';
import { buildFilePreviewUrl } from '../../lib/path-utils';
import './workspace-file-preview.css';

export function WorkspaceMediaPreview({ path, kind, revision, isActive, onOpen }: {
  path: string; kind: 'audio' | 'video'; revision: number; isActive: boolean; onOpen: () => void;
}) {
  const player = useRef<HTMLMediaElement | null>(null);
  const [opened, setOpened] = useState(isActive);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const filename = path.split(/[\\/]/).pop() || path;
  const source = buildFilePreviewUrl(path, { revision: `${revision}:${attempt}` });
  const Player = kind;

  useEffect(() => {
    if (isActive) setOpened(true);
    else player.current?.pause();
  }, [isActive]);

  useEffect(() => {
    const element = player.current;
    return () => element?.pause();
  }, [opened, source]);

  return <div className="eterx-file-reader">
    <div className="eterx-file-reader-toolbar"><div className="eterx-file-reader-actions">
      <a title="Download original" aria-label="Download original" href={buildFilePreviewUrl(path, { download: true })} download={filename}><Download size={16} /></a>
    </div></div>
    <div className="eterx-file-reader-body eterx-media-reader-body">
      {status === 'failed' ? <div className="eterx-file-reader-state" role="alert">
        <FileWarning size={27} /><p>This {kind} file could not be played.</p>
        <button type="button" onClick={() => { setStatus('loading'); setAttempt(value => value + 1); }}>Try again</button>
        <button type="button" onClick={onOpen}>Open in app</button>
      </div> : (opened || isActive) && <>
        <Player key={source} ref={(element: HTMLMediaElement | null) => { player.current = element; }} src={source} controls playsInline preload="metadata" aria-label={filename}
          onLoadedMetadata={() => setStatus('ready')} onError={() => setStatus('failed')} />
        {status === 'loading' && <div className="eterx-media-loading" role="status"><Loader2 size={18} className="animate-spin" /> Opening {kind}…</div>}
      </>}
    </div>
  </div>;
}
