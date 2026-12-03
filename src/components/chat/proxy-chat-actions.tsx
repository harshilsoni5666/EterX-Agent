'use client';

import { ArrowUp, Loader2 } from 'lucide-react';
import type { ModelSelectorEntry } from '../../lib/agent/model-selector-store';
import type { DictationControls } from '../../lib/use-local-dictation';
import { ProxyChatModelPicker } from '../layout/proxy-runtime-model-picker';
import { DictationButton } from '../ui/dictation-button';

export function ProxyChatActions({ selection, entries, onSelect, dictation, onDictation, busy, sendDisabled }: {
  selection: string;
  entries: ModelSelectorEntry[];
  onSelect: (selection: string) => void;
  dictation: DictationControls;
  onDictation: () => void;
  busy: boolean;
  sendDisabled: boolean;
}) {
  const finishing = dictation.phase === 'finishing';
  return <div className="eterx-proxy-composer-actions">
    <ProxyChatModelPicker selection={selection} entries={entries} onSelect={onSelect} />
    <DictationButton compact dictation={dictation} onClick={onDictation} disabled={busy && dictation.phase === 'idle'} />
    <button
      type="submit"
      aria-label={busy ? 'Proxy agent is responding' : finishing ? 'Finishing transcription' : 'Send proxy message'}
      aria-busy={busy || finishing}
      disabled={busy || finishing || sendDisabled}
      className="eterx-proxy-send-button"
    >
      {busy ? <Loader2 size={16} className="animate-spin" /> : <ArrowUp size={16} />}
    </button>
  </div>;
}
