import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { readInitialThemePreference, readInitialThemeSettings } from '../src/lib/initial-theme';
import {
  appearanceVariables,
  DEFAULT_APPEARANCE,
  DEFAULT_SEND_BUTTON_COLOR,
  DEFAULT_STOP_BUTTON_COLOR,
  getButtonHoverColor,
  getContrastingInk,
  normalizeAppearancePreferences,
} from '../src/lib/appearance-preferences';

// Execute the actual inline bootstrap in a minimal DOM, before React/storage
// hydration, with deliberately conflicting server and desktop preferences.
const layout = fs.readFileSync(path.join(process.cwd(), 'src/app/layout.tsx'), 'utf8');
const bootstrap = layout.slice(layout.indexOf('const createThemeInitScript'), layout.indexOf('export default function'));
const compiled = ts.transpile(bootstrap, { target: ts.ScriptTarget.ES2020 });
for (const [server, desktop, systemDark, expected] of [
  ['light', 'dark', false, 'dark'],
  ['dark', 'light', true, 'light'],
  ['system', undefined, true, 'dark'],
  ['system', undefined, false, 'light'],
  ['light', undefined, true, 'light'],
  ['dark', 'invalid', false, 'dark'],
] as const) {
  const classes = new Set<string>();
  const attributes: Record<string, string> = {};
  const root = {
    setAttribute: (key: string, value: string) => { attributes[key] = value; },
    classList: {
      toggle: (key: string, enabled: boolean) => enabled ? classes.add(key) : classes.delete(key),
    },
    style: { colorScheme: '' },
  };
  const script = vm.runInNewContext(`${compiled}\ncreateThemeInitScript(${JSON.stringify(server)})`, { DEFAULT_THEME: 'dark' });
  vm.runInNewContext(script, {
    document: { documentElement: root },
    window: { electronAPI: { initialTheme: desktop }, matchMedia: () => ({ matches: systemDark }) },
  });
  assert.equal(attributes['data-theme'], expected);
  assert.equal(root.style.colorScheme, expected);
  assert.deepEqual([...classes], [expected]);
}
assert.ok(layout.indexOf('id="eterx-theme-init"') < layout.indexOf('<body'));

// Simulate a fresh read after restart and recovery from a damaged primary file.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-theme-test-'));
const previousDataDir = process.env.ETERX_DATA_DIR;
try {
  process.env.ETERX_DATA_DIR = dataDir;
  const settingsDir = path.join(dataDir, 'settings');
  fs.mkdirSync(settingsDir);
  const primary = path.join(settingsDir, 'preferences.json');
  const backup = path.join(settingsDir, 'preferences.backup.json');
  assert.equal(readInitialThemePreference(), 'dark');
  for (const theme of ['dark', 'light', 'system'] as const) {
    const saved = JSON.stringify({ eterx_settings: JSON.stringify({ theme }) });
    fs.writeFileSync(primary, saved);
    assert.equal(readInitialThemePreference(), theme);
    fs.writeFileSync(backup, saved);
    fs.writeFileSync(primary, '{broken');
    assert.equal(readInitialThemePreference(), theme);
  }
  fs.writeFileSync(primary, JSON.stringify({
    eterx_settings: JSON.stringify({
      theme: 'dark',
      sendButtonColor: '#e11d48',
      stopButtonColor: '#0f0',
    }),
  }));
  const loaded = readInitialThemeSettings();
  assert.equal(loaded.sendButtonColor, '#E11D48');
  assert.equal(loaded.stopButtonColor, '#00FF00');
} finally {
  if (previousDataDir === undefined) delete process.env.ETERX_DATA_DIR;
  else process.env.ETERX_DATA_DIR = previousDataDir;
  // dataDir is the absolute temporary directory created above for this test.
  assert.ok(path.basename(dataDir).startsWith('eterx-theme-test-'));
  assert.equal(path.dirname(dataDir), path.resolve(os.tmpdir()));
  fs.rmSync(dataDir, { recursive: true, force: true });
}

assert.equal(DEFAULT_APPEARANCE.sendButtonColor, '#346BF1');
assert.equal(DEFAULT_APPEARANCE.stopButtonColor, DEFAULT_STOP_BUTTON_COLOR);
assert.equal(getContrastingInk(DEFAULT_SEND_BUTTON_COLOR), '#FFFFFF');
assert.equal(getContrastingInk('#E5E5E5'), '#111111');
assert.equal(getButtonHoverColor('#346BF1'), '#2E5ED4');
assert.equal(getButtonHoverColor('#000000'), '#242424');
assert.equal(getButtonHoverColor('#FFFFFF'), '#EBEBEB');

const fallbackAppearance = normalizeAppearancePreferences({ sendButtonColor: 'invalid', stopButtonColor: 'nope' });
assert.equal(fallbackAppearance.sendButtonColor, '#346BF1');
assert.equal(fallbackAppearance.stopButtonColor, 'default');

const defaultVars = appearanceVariables(DEFAULT_APPEARANCE);
assert.equal(defaultVars['--composer-send-surface'], '#346BF1');
assert.equal(defaultVars['--composer-send-ink'], '#FFFFFF');
assert.equal(defaultVars['--composer-send-hover'], '#2E5ED4');
assert.equal(defaultVars['--composer-stop-surface'], 'var(--composer-stop-default-surface)');
assert.equal(defaultVars['--composer-stop-hover'], 'var(--composer-stop-default-hover)');
assert.equal(defaultVars['--composer-stop-ink'], 'var(--composer-stop-default-ink)');

const customVars = appearanceVariables(normalizeAppearancePreferences({ sendButtonColor: '#e5e5e5', stopButtonColor: '#e11d48' }));
assert.equal(customVars['--composer-send-surface'], '#E5E5E5');
assert.equal(customVars['--composer-send-ink'], '#111111');
assert.equal(customVars['--composer-stop-surface'], '#E11D48');
assert.equal(customVars['--composer-stop-ink'], '#FFFFFF');

console.log('theme-startup integration tests passed');
