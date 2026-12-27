'use client';

import { ArrowUp, Loader2 } from 'lucide-react';
import type { ModelSelectorEntry } from '../../lib/agent/model-selector-store';
import type { DictationControls } from '../../lib/use-local-dictation';
import { ProxyChatModelPicker } from '../layout/proxy-runtime-model-picker';
import { DictationButton } from '../ui/dictation-button';

export function ProxyChatActions({ selection, entries, onSelect, dictation, onDictation, onVoiceSettings, busy, sendDisabled }: {
  selection: string;
  entries: ModelSelectorEntry[];
  onSelect: (selection: string) => void;
  dictation: DictationControls;
  onDictation: () => void;
  onVoiceSettings?: () => void;
  busy: boolean;
  sendDisabled: boolean;
}) {
  const finishing = dictation.phase === 'finishing';
  const waiting = finishing || dictation.phase === 'starting';
  return <div className="eterx-proxy-composer-actions">
    <ProxyChatModelPicker selection={selection} entries={entries} onSelect={onSelect} />
    <DictationButton compact dictation={dictation} onClick={onDictation} disabled={busy && dictation.phase === 'idle'} onVoiceSettings={onVoiceSettings} />
    <button
      type="submit"
      aria-label={busy ? 'Proxy agent is responding' : finishing ? 'Finishing transcription' : dictation.phase === 'listening' ? 'Finish dictation and send' : 'Send proxy message'}
      aria-busy={busy || waiting}
      disabled={busy || waiting || sendDisabled}
      className="eterx-proxy-send-button"
    >
      {busy ? <Loader2 size={16} className="animate-spin" /> : <ArrowUp size={16} />}
    </button>
  </div>;
}
