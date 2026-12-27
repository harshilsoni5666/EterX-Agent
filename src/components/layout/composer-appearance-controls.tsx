'use client';

import { useEffect, useId, useState, type CSSProperties } from 'react';
import { Check, RotateCcw } from 'lucide-react';
import {
  COMPOSER_ACTION_SWATCHES,
  DEFAULT_SEND_BUTTON_COLOR,
  DEFAULT_STOP_BUTTON_COLOR,
  getContrastingInk,
  normalizeHexColor,
} from '../../lib/appearance-preferences';
import { PremiumSend } from '../ui/premium-icons';
import styles from './appearance-controls.module.css';

type ComposerButtonKind = 'send' | 'stop';

function readDocumentThemeDefaultStop(): string {
  if (typeof document === 'undefined') return '#E5E5E5';
  return document.documentElement.dataset.theme === 'light' ? '#000000' : '#E5E5E5';
}

export function ComposerButtonColorPicker({
  kind,
  value,
  onChange,
}: {
  kind: ComposerButtonKind;
  value: string;
  onChange: (value: string) => void;
}) {
  const controlId = useId();
  const isStop = kind === 'stop';
  const label = isStop ? 'Stop button' : 'Send button';
  const isDefault = isStop
    ? value === DEFAULT_STOP_BUTTON_COLOR
    : normalizeHexColor(value) === DEFAULT_SEND_BUTTON_COLOR;
  const activeHex = isStop && value === DEFAULT_STOP_BUTTON_COLOR
    ? undefined
    : normalizeHexColor(value) ?? (isStop ? undefined : DEFAULT_SEND_BUTTON_COLOR);

  const [hexDraft, setHexDraft] = useState(activeHex ?? '');
  const [themeDefaultStop, setThemeDefaultStop] = useState('#E5E5E5');

  useEffect(() => {
    setHexDraft(activeHex ?? '');
  }, [activeHex]);

  useEffect(() => {
    if (!isStop || !isDefault) return;
    const syncThemeDefault = () => setThemeDefaultStop(readDocumentThemeDefaultStop());
    syncThemeDefault();
    const observer = new MutationObserver(syncThemeDefault);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [isStop, isDefault]);

  const trimmedDraft = hexDraft.trim();
  const parsedDraft = normalizeHexColor(trimmedDraft);
  const invalidHex = trimmedDraft.length > 0 && !parsedDraft;

  const previewStyle: CSSProperties = isStop && isDefault
    ? {
        background: 'var(--composer-stop-default-surface)',
        color: 'var(--composer-stop-default-ink)',
      }
    : {
        background: activeHex ?? DEFAULT_SEND_BUTTON_COLOR,
        color: getContrastingInk(activeHex ?? DEFAULT_SEND_BUTTON_COLOR),
      };

  const pickerValue = activeHex ?? (isStop ? themeDefaultStop : DEFAULT_SEND_BUTTON_COLOR);

  const handleHexChange = (raw: string) => {
    setHexDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      if (isStop) onChange(DEFAULT_STOP_BUTTON_COLOR);
      return;
    }
    if (/^#?[0-9a-fA-F]{6}$/.test(trimmed)) {
      const normalized = normalizeHexColor(trimmed);
      if (normalized) onChange(normalized);
    }
  };

  const handleHexBlur = () => {
    const trimmed = hexDraft.trim();
    if (!trimmed) {
      setHexDraft(isStop ? '' : activeHex ?? DEFAULT_SEND_BUTTON_COLOR);
      return;
    }
    const normalized = normalizeHexColor(trimmed);
    if (normalized) {
      setHexDraft(normalized);
      if (normalized !== activeHex) onChange(normalized);
      return;
    }
    setHexDraft(activeHex ?? (isStop ? '' : DEFAULT_SEND_BUTTON_COLOR));
  };

  const handleSelectColor = (hex: string) => {
    const normalized = normalizeHexColor(hex) ?? hex.toUpperCase();
    setHexDraft(normalized);
    onChange(normalized);
  };

  const handleReset = () => {
    if (isStop) {
      setHexDraft('');
      onChange(DEFAULT_STOP_BUTTON_COLOR);
      return;
    }
    setHexDraft(DEFAULT_SEND_BUTTON_COLOR);
    onChange(DEFAULT_SEND_BUTTON_COLOR);
  };

  return (
    <div className={styles.composerColorPicker}>
      <div className={styles.composerColorRow}>
        <div
          className={styles.composerPreviewStage}
          title={`${label} preview`}
        >
          <span
            className={styles.composerPreviewButton}
            style={previewStyle}
            aria-hidden="true"
          >
            {isStop ? (
              <span className={styles.composerPreviewStopIcon} />
            ) : (
              <PremiumSend className={styles.composerPreviewSendIcon} />
            )}
          </span>
        </div>

        <span className={styles.composerPreviewDivider} aria-hidden="true" />

        <div className={styles.composerColorControls} role="group" aria-label={`${label} color`}>
          {isStop && (
            <button
              type="button"
              className={`${styles.autoColor} ${styles.composerDefaultButton}`}
              aria-pressed={isDefault}
              aria-label="Default (matches current theme)"
              title="Match current theme default"
              onClick={handleReset}
            >
              {isDefault && <Check size={12} aria-hidden="true" />}
              Default
            </button>
          )}

          {COMPOSER_ACTION_SWATCHES.map(({ name, value: swatch }) => {
            const selected = activeHex === swatch;
            const isDefaultBlue = !isStop && swatch === DEFAULT_SEND_BUTTON_COLOR;
            const swatchLabel = isDefaultBlue ? `${name} (default)` : name;
            return (
              <button
                key={swatch}
                type="button"
                className={styles.composerSwatch}
                aria-label={`${swatchLabel} ${swatch}`}
                title={swatchLabel}
                aria-pressed={selected}
                style={{
                  '--composer-swatch': swatch,
                  '--composer-swatch-ink': getContrastingInk(swatch),
                } as CSSProperties}
                onClick={() => handleSelectColor(swatch)}
              >
                {selected && <Check size={13} strokeWidth={2.75} aria-hidden="true" />}
              </button>
            );
          })}

          <div className={`${styles.customColor} ${styles.composerCustomColor}`}>
            <input
              type="color"
              value={pickerValue}
              aria-label={`Pick a custom ${label.toLowerCase()} color`}
              onChange={event => handleSelectColor(event.currentTarget.value)}
            />
            <input
              type="text"
              value={hexDraft}
              placeholder={isStop ? 'Default' : DEFAULT_SEND_BUTTON_COLOR}
              maxLength={7}
              aria-label={`${label} hex color`}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalidHex || undefined}
              aria-describedby={invalidHex ? `${controlId}-hex-error` : undefined}
              onChange={event => handleHexChange(event.currentTarget.value)}
              onBlur={handleHexBlur}
            />
          </div>

          {!isStop && !isDefault && (
            <button
              type="button"
              className={styles.composerResetButton}
              aria-label="Reset send button color to default blue"
              title="Reset to default blue"
              onClick={handleReset}
            >
              <RotateCcw size={12} aria-hidden="true" />
              Reset
            </button>
          )}
        </div>
      </div>

      {invalidHex && (
        <p id={`${controlId}-hex-error`} className={styles.error}>
          Enter a hex color such as {isStop ? '#E11D48' : DEFAULT_SEND_BUTTON_COLOR}.
        </p>
      )}
    </div>
  );
}
