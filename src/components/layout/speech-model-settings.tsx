'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, Check, ChevronDown, Download, Languages, LoaderCircle, Search, X, type LucideIcon } from 'lucide-react';

type Option = { value: string; label: string; description?: string };
type ModelState = {
  id: string;
  status: 'available' | 'preparing' | 'downloading' | 'verifying' | 'installed' | 'cancelled' | 'error';
  progress: number;
  bundled?: boolean;
  error?: string;
};
type SpeechModel = ModelState & {
  name: string;
  bytes: number;
  precision: string;
  engine?: 'whisper.cpp' | 'transcribe.cpp';
  languages?: string[];
  englishWithAutoDetect?: boolean;
};
type SpeechModelCatalog = {
  defaultModel: string;
  defaultModels: Record<string, string>;
  multilingualDefaultModel: string;
  languages: Option[];
  models: SpeechModel[];
  error?: string;
};
type Props = {
  language: string;
  modelId: string;
  onLanguageChange: (id: string) => void;
  onModelChange: (id: string) => void;
  Select: React.ComponentType<{ value: string; options: Option[]; onChange: (id: string) => void; ariaLabel?: string; className?: string }>;
};

const formatSize = (bytes: number) => bytes >= 1_000_000_000
  ? `${(bytes / 1_000_000_000).toFixed(2)} GB` : `${Math.round(bytes / 1_000_000)} MB`;
const isBusy = (state: ModelState) => ['preparing', 'downloading', 'verifying'].includes(state.status);
const supportsLanguage = (model: SpeechModel, language: string) => language === 'auto'
  || !model.languages || model.languages.includes(language);
const Row = ({ title, icon: Icon, searchTarget, description, children }: { title: string; icon: LucideIcon; searchTarget: string; description?: string; children: React.ReactNode }) => (
  <div data-settings-search-target={searchTarget} tabIndex={-1} className="eterx-settings-stack-row flex flex-wrap items-center justify-between gap-4">
    <div className="flex min-w-0 flex-1 items-center gap-2.5">
      <Icon size={17} aria-hidden="true" className="shrink-0 text-[var(--settings-muted)]" />
      <div className="min-w-0">
        <div className="eterx-setting-label text-[13px] font-medium text-[var(--settings-text)]">{title}</div>
        {description && <div className="eterx-setting-description mt-1 text-[12px] leading-relaxed text-[var(--settings-muted)]">{description}</div>}
      </div>
    </div>
    {children}
  </div>
);

export function SpeechModelSettings({ language, modelId, onLanguageChange, onModelChange, Select }: Props) {
  const [models, setModels] = useState<SpeechModel[]>([]);
  const [languages, setLanguages] = useState<Option[]>([]);
  const [defaultModels, setDefaultModels] = useState<Record<string, string>>({});
  const [multilingualDefault, setMultilingualDefault] = useState('');
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [actionError, setActionError] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [usingModel, setUsingModel] = useState('');
  const mounted = useRef(false);
  const updates = useRef(new Map<string, ModelState>());
  const requests = useRef({ catalog: 0, selection: 0 });

  const loadCatalog = useCallback(async () => {
    const request = ++requests.current.catalog;
    setCatalogLoading(true);
    setCatalogError('');
    try {
      const api = (window as any).electronAPI;
      if (!api?.getSpeechModelCatalog) throw new Error('Local speech model downloads are available in the EterX desktop app.');
      const catalog: SpeechModelCatalog = await api.getSpeechModelCatalog();
      if (catalog?.error || !Array.isArray(catalog?.models)) throw new Error(catalog?.error || 'Could not load speech models.');
      if (!mounted.current || request !== requests.current.catalog) return;
      setModels(catalog.models.map((model: SpeechModel) => ({ ...model, ...updates.current.get(model.id) })));
      setLanguages(catalog.languages || []);
      setDefaultModels(catalog.defaultModels || { auto: catalog.defaultModel, en: catalog.defaultModel });
      setMultilingualDefault(catalog.multilingualDefaultModel);
    } catch (error) {
      if (mounted.current && request === requests.current.catalog) setCatalogError(error instanceof Error ? error.message : 'Could not load speech models.');
    } finally {
      if (mounted.current && request === requests.current.catalog) setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    const generations = requests.current;
    mounted.current = true;
    const unsubscribe = (window as any).electronAPI?.onSpeechModelState?.((state: ModelState) => {
      if (!mounted.current || !state?.id) return;
      updates.current.set(state.id, state);
      setModels(previous => previous.map(model => model.id === state.id ? { ...model, error: undefined, ...state } : model));
    });
    void loadCatalog();
    return () => {
      mounted.current = false;
      generations.catalog++;
      generations.selection++;
      unsubscribe?.();
    };
  }, [loadCatalog]);

  const download = async (model: SpeechModel, useAfter = false) => {
    const request = useAfter ? ++requests.current.selection : 0;
    if (useAfter) setUsingModel(model.id);
    setActionError('');
    try {
      const result = await (window as any).electronAPI.downloadSpeechModel(model.id);
      if (!mounted.current) return;
      if (!result?.success) {
        if (!/cancelled/i.test(result?.error || '')) setActionError(result?.error || 'Download failed. Please retry.');
        return;
      }
      if (useAfter && request === requests.current.selection) onModelChange(model.id);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : 'Could not prepare this model.');
    } finally {
      if (useAfter && mounted.current && request === requests.current.selection) setUsingModel('');
    }
  };

  const cancel = async (id: string) => {
    try {
      const result = await (window as any).electronAPI.cancelSpeechModelDownload(id);
      if (mounted.current && result?.error) setActionError(result.error);
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : 'Could not cancel the download.');
    }
  };

  const appDefault = defaultModels[language] || multilingualDefault;
  const selected = models.find(model => model.id === modelId) || models.find(model => model.id === appDefault);
  const languageConflict = selected && !supportsLanguage(selected, language);
  const languageLabel = (model: SpeechModel) => !model.languages || (model.engine === 'whisper.cpp' && model.languages.length > 1) ? 'Multilingual'
    : model.languages.length === 1 ? `${languages.find(option => option.value === model.languages?.[0])?.label || 'English'} only`
    : `${model.languages.length} languages`;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleModels = models.filter(model => (!downloadedOnly || model.status === 'installed' || isBusy(model))
    && [model.name, model.id, model.precision, languageLabel(model), ...(model.languages || []).map(code => languages.find(option => option.value === code)?.label)]
      .join(' ').toLowerCase().includes(normalizedQuery));

  return (
    <div>
      <div className="eterx-settings-stack">
        <Row title="Dictation language" icon={Languages} searchTarget="dictation-language" description="Language spoken during local dictation">
          <Select value={language} onChange={onLanguageChange} ariaLabel="Dictation language" options={[{ value: 'auto', label: 'Auto-detect' }, ...languages]} className="w-[220px] max-w-full" />
        </Row>
        <Row title="Speech model" icon={AudioLines} searchTarget="speech-model" description={selected ? `${selected.name} · ${selected.precision} · ${formatSize(selected.bytes)}` : undefined}>
          <button type="button" onClick={() => setExpanded(value => !value)} aria-expanded={expanded} aria-controls="speech-model-manager" className="flex h-[32px] items-center gap-2 rounded-lg border border-[var(--settings-border-strong)] bg-[var(--settings-control)] px-3 text-[12.5px] font-medium text-[var(--settings-text)] transition-colors hover:bg-[var(--settings-surface-hover)] aria-expanded:bg-[var(--settings-surface-hover)]">
            Manage models <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 text-[var(--settings-muted)] transition-transform ${expanded ? 'rotate-180' : ''}`} />
          </button>
        </Row>
      </div>
      {languageConflict && <p role="alert" className="mt-2 text-[12px] text-[var(--settings-warning)]">The selected speech model does not support this language. Choose a different language or model.</p>}
      <p className="mt-2 px-0.5 text-[12px] text-[var(--settings-muted)]">Changes apply the next time you start the microphone. Speech models run locally.</p>

      {expanded && <div id="speech-model-manager" className="eterx-settings-stack mt-4 overflow-hidden">
        <div className="p-4">
          <div className="eterx-setting-label text-[13.5px] font-medium text-[var(--settings-text)]">Local speech models</div>
          <p className="eterx-setting-description mt-1 text-[12px] leading-relaxed text-[var(--settings-muted)]">Download a model, then select Use to make it the default. Larger models may need more memory and processing time. Q5 and Q8 are smaller downloads.</p>
          {modelId && <button type="button" onClick={() => onModelChange('')} disabled={Boolean(usingModel)} className="mt-2 text-[12px] text-[var(--settings-accent)] hover:underline disabled:opacity-50">Use app default</button>}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <label className="relative min-w-[160px] flex-1">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--settings-subtle)]" />
              <input aria-label="Search speech models" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search all speech models…" className={`h-[34px] w-full rounded-lg border border-[var(--settings-border-strong)] bg-[var(--settings-control)] pl-9 text-[12.5px] text-[var(--settings-text)] placeholder:text-[var(--settings-subtle)] focus:border-[color-mix(in_srgb,var(--settings-text)_24%,transparent)] focus-visible:outline-none ${query ? 'pr-8' : 'pr-3'}`} />
              {query && (
                <button type="button" onClick={() => setQuery('')} aria-label="Clear speech model search" className="absolute right-2 top-1/2 grid h-5 w-5 -translate-y-1/2 place-items-center rounded text-[var(--settings-muted)] hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)]">
                  <X aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              )}
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--settings-muted)]"><input type="checkbox" checked={downloadedOnly} onChange={event => setDownloadedOnly(event.target.checked)} className="accent-[var(--settings-toggle-on)]" /> Downloaded</label>
          </div>
        </div>
        {catalogLoading && <p role="status" className="flex items-center gap-2 p-4 text-[12px] text-[var(--settings-muted)]"><LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" /> Loading speech models…</p>}
        {catalogError && <div role="alert" className="p-4 text-[12px] text-[var(--settings-danger)]">{catalogError} <button type="button" onClick={() => void loadCatalog()} className="ml-2 text-[var(--settings-accent)] underline">Retry</button></div>}
        {actionError && <p role="alert" className="px-4 pt-3 text-[12px] text-[var(--settings-danger)]">{actionError}</p>}
        <div className="max-h-[390px] overflow-y-auto eterx-scrollbar">
          {visibleModels.map(model => {
            const active = model.id === selected?.id;
            const busy = isBusy(model);
            const incompatible = !supportsLanguage(model, language);
            return <div key={model.id} className="eterx-settings-stack-row flex items-center gap-4">
              <div className="min-w-0 flex-1">
                <div className="eterx-setting-label text-[13px] font-medium text-[var(--settings-text)]">{model.name} <span className="ml-1 text-[11px] font-normal text-[var(--settings-muted)]">{model.precision}</span></div>
                <div className="eterx-setting-description mt-1 text-[11.5px] text-[var(--settings-muted)]">{formatSize(model.bytes)} · {languageLabel(model)}{model.bundled ? ' · Included with EterX' : ''}</div>
                {active && model.status === 'available' && <p className="mt-1 text-[11px] text-[var(--settings-accent)]">Default · Downloads on first use</p>}
                {model.status === 'error' && <p className="mt-1 text-[11px] text-[var(--settings-danger)]">{model.error}</p>}
                {incompatible && <p className="mt-1 text-[11px] text-[var(--settings-warning)]">Choose a language this model supports to use it.</p>}
                {language === 'auto' && model.englishWithAutoDetect && <p className="mt-1 text-[11px] text-[var(--settings-muted)]">Uses English with Auto-detect.</p>}
              </div>
              {busy ? <div className="flex shrink-0 items-center gap-2">
                <div className="w-[96px]" role="progressbar" aria-label={`Downloading ${model.name} ${model.precision}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={model.progress}>
                  <div className="mb-1 flex items-center justify-end gap-1.5 text-[11.5px] text-[var(--settings-accent)]"><LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />{model.status === 'downloading' ? `${model.progress}%` : model.status === 'verifying' ? 'Finishing…' : 'Preparing…'}</div>
                  <div className="h-1 overflow-hidden rounded-full bg-[var(--settings-control)]"><div className="h-full bg-[var(--settings-toggle-on)] transition-[width]" style={{ width: `${model.progress}%` }} /></div>
                </div>
                <button type="button" onClick={() => void cancel(model.id)} aria-label={`Cancel ${model.name} download`} title="Cancel download" className="rounded-md p-1.5 text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)]"><X aria-hidden="true" className="h-4 w-4" /></button>
              </div> : model.status === 'installed' ? active
                ? <span className="flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-[var(--settings-success)]"><Check aria-hidden="true" className="h-3.5 w-3.5" />Default</span>
                : <button type="button" onClick={() => void download(model, true)} disabled={Boolean(usingModel) || incompatible} className="min-h-[32px] shrink-0 rounded-lg bg-[var(--settings-primary)] px-3.5 text-[12.5px] font-medium text-[var(--settings-on-primary)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">Use</button>
                : <button type="button" onClick={() => void download(model)} aria-label={`Download ${model.name} ${model.precision}, ${formatSize(model.bytes)}`} title={model.status === 'error' ? 'Retry download' : `Download ${formatSize(model.bytes)}`} className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-transparent px-2 text-[var(--settings-muted)] transition-colors hover:border-[var(--settings-border)] hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)]"><Download aria-hidden="true" className="h-4 w-4" />{model.status === 'error' && <span className="text-[11.5px]">Retry</span>}</button>}
            </div>;
          })}
          {!catalogLoading && !catalogError && visibleModels.length === 0 && <p className="p-5 text-center text-[12px] text-[var(--settings-muted)]">No matching models.</p>}
        </div>
        {!catalogLoading && !catalogError && <p className="px-4 py-2.5 text-[11px] text-[var(--settings-muted)]">{models.length} supported models and variants · Available offline after download</p>}
      </div>}
    </div>
  );
}
