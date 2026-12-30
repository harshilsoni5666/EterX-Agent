const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { spawn } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');

const http = require('http');
const https = require('https');
const { app, BrowserWindow, ipcMain, dialog, shell, screen, desktopCapturer, Menu, nativeImage, nativeTheme, safeStorage, systemPreferences, Tray, clipboard, utilityProcess, powerMonitor, Notification, net: electronNet } = require('electron');
const { installedProfileRoot, workspaceRoot } = require('./storage-layout');
const { backgroundPolicy, changeBackgroundMode, createTransitionQueue } = require('./desktop-background');
const { windowsUpdateInProgress } = require('./update-installers');
const desktopLog = require('./desktop-log').createDesktopLog(() => app.getPath('userData'));
const logToFile = desktopLog.write;

// A shortcut can reopen the old executable while NSIS is replacing files.
// Leave the single relaunch to the installer before loading packaged modules.
if (app.isPackaged && process.platform === 'win32' &&
    windowsUpdateInProgress(process.execPath, path.join(installedProfileRoot(), 'update-install.log'))) {
  app.exit(0);
  return;
}

// Node partitions its cache by runtime and validates each source file.
// Keep packaged bytecode outside user data and respect host overrides.
let desktopCompileCache;
if (app.isPackaged && !process.env.NODE_DISABLE_COMPILE_CACHE && !process.env.NODE_COMPILE_CACHE) {
  try {
    const modules = require('node:module');
    if (typeof modules.enableCompileCache === 'function') {
      desktopCompileCache = path.join(installedProfileRoot(), 'cache', 'bytecode', process.arch);
      modules.enableCompileCache(path.join(desktopCompileCache, 'main'));
    }
  } catch { /* Cold compilation remains available on read-only systems. */ }
}

// The gateway daemon is loaded by Electron's main process before the packaged
// Next runtime is started. Its production dependencies live in the companion
// dependencies.asar, so expose that module tree before requiring the daemon.
// Without this early setup, a fresh packaged install fails immediately with
// "Cannot find module 'ws'" even though ws is present in the runtime archive.
function getPackagedDependencyModuleRoot() {
  const dependencyArchive = path.join(process.resourcesPath, 'runtime', 'dependencies.asar');
  if (!fs.existsSync(dependencyArchive)) return null;
  const nestedNodeModules = path.join(dependencyArchive, 'node_modules');
  return fs.existsSync(nestedNodeModules) ? nestedNodeModules : dependencyArchive;
}

const packagedDependencyModuleRoot = getPackagedDependencyModuleRoot();
if (packagedDependencyModuleRoot) {
  process.env.NODE_PATH = [packagedDependencyModuleRoot, process.env.NODE_PATH]
    .filter(Boolean)
    .join(path.delimiter);
  require('module').Module._initPaths();
}

const { GatewayDaemon, DEFAULT_CONFIG: DEFAULT_GATEWAY_CONFIG, PLATFORMS: GATEWAY_PLATFORMS, mergeConfig: normalizeGatewayConfig, validateGatewayConfig } = require(app.isPackaged
  ? '../runtime/assets/gateways/daemon.cjs'
  : '../src/lib/agent/gateways/daemon.cjs');
const { normalizeTelegramToken, verifyTelegramToken, setTelegramTransport, safeTelegramError, TELEGRAM_CLIENT_VERSION } = require(app.isPackaged
  ? '../runtime/assets/gateways/telegram-api.cjs'
  : '../src/lib/agent/gateways/telegram-api.cjs');
setTelegramTransport((url, options) => electronNet.fetch(url, options));
const { createHostEnvironment } = require('./host-environment');
// Voice settings and local dictation are optional. A coding-only session
// should not load platform audio backends or the transcription runtime.
let bluetoothManager;
function getBluetoothManager() {
  return bluetoothManager ??= require('./bluetooth-audio').defaultManager;
}
const {
  verifyPendingUpdate, launchWindowsUpdateInstaller,
  macBundleHasDeveloperSignature, prepareSignedMacUpdate,
  prepareUnsignedMacUpdate, launchUnsignedMacUpdate, discardMacBundleUpdate,
  prepareAppImageUpdate, launchAppImageUpdate, discardAppImageUpdate, markAppImageStarting,
  stopAppImageZygotesBeforeExit,
} = require('./update-installers');
const { readUpdateInstallAttempt, writeUpdateInstallAttempt, describeIncompleteInstall } = require('./update-install-state');
const { normalizeReleaseNotes } = require('./release-notes');
const { attachMacTitlebarControls } = require('./macos-titlebar');
const { createChatGptSubscription, createCodexBridgeEnvironment, disposeCodexBridgeEnvironment } = require('./chatgpt-subscription');
let codexBridgeEnvironment;
let chatGptSubscription;
const devCodexBridgeEnvironment = {
  ETERX_CODEX_BRIDGE_ADDRESS: process.env.ETERX_CODEX_BRIDGE_ADDRESS,
  ETERX_CODEX_BRIDGE_KEY: process.env.ETERX_CODEX_BRIDGE_KEY,
};
delete process.env.ETERX_CODEX_BRIDGE_ADDRESS;
delete process.env.ETERX_CODEX_BRIDGE_KEY;
const IS_DESKTOP_DEVELOPMENT = !app.isPackaged;
let computerUseOverlay = null;
let computerBar = null;

// Development should never display a stale local bundle. Packaged builds keep
// Chromium's HTTP cache so repeat launches do not reload every compiled asset.
if (IS_DESKTOP_DEVELOPMENT) app.commandLine.appendSwitch('disable-http-cache');
// Keep Chromium's shader cache enabled. Recompiling GPU programs on every
// launch makes the installed app slower on Windows, macOS, and Linux. EterX
// already owns a writable per-user cache directory, so the old development
// workaround is no longer needed.
// Keep the product name consistent in the dock, task switcher, and window
// chrome during local development and in packaged releases.
app.setName('EterX');
// Keep Windows taskbar grouping, notifications, and jump-list entries tied to
// the installed EterX identity.  This must be set before any BrowserWindow is
// created so Windows does not register the Electron default app id first.
if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId(IS_DESKTOP_DEVELOPMENT ? 'com.eterx.agent.dev' : 'com.eterx.agent');
}

// Keep installed-app state out of the source folder, Desktop, and roaming
// profile. The renderer, packaged server, and Electron IPC all use the same
// per-user root on every supported OS.
const LEGACY_USER_DATA_PATH = app.getPath('userData');
const INSTALLED_USER_DATA_PATH = installedProfileRoot();

function pathsOverlap(firstPath, secondPath) {
  const first = path.resolve(firstPath);
  const second = path.resolve(secondPath);
  const relative = path.relative(first, second);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const DEVELOPMENT_USER_DATA_PATH = (() => {
  const fallback = path.join(app.getPath('temp'), 'EterX-Desktop-Dev');
  const requested = String(process.env.ETERX_DESKTOP_DEV_USER_DATA || '').trim();
  const candidate = requested ? path.resolve(requested) : fallback;
  // Even a bad local environment override must never place development state
  // in or above the installed application's durable profile.
  if (pathsOverlap(INSTALLED_USER_DATA_PATH, candidate) || pathsOverlap(candidate, INSTALLED_USER_DATA_PATH)) {
    return fallback;
  }
  return candidate;
})();
const ACTIVE_USER_DATA_PATH = IS_DESKTOP_DEVELOPMENT
  ? DEVELOPMENT_USER_DATA_PATH
  : INSTALLED_USER_DATA_PATH;

// Electron requires custom path directories to exist before setPath.
for (const directory of [ACTIVE_USER_DATA_PATH, path.join(ACTIVE_USER_DATA_PATH, 'session'), path.join(ACTIVE_USER_DATA_PATH, 'cache')]) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}
if (path.resolve(LEGACY_USER_DATA_PATH) !== path.resolve(ACTIVE_USER_DATA_PATH)) {
  app.setPath('userData', ACTIVE_USER_DATA_PATH);
}
app.setPath('sessionData', path.join(ACTIVE_USER_DATA_PATH, 'session'));
try {
  app.setPath('cache', path.join(ACTIVE_USER_DATA_PATH, 'cache'));
} catch { }
if (IS_DESKTOP_DEVELOPMENT) {
  console.log(`[EterX] Using isolated local desktop profile: ${ACTIVE_USER_DATA_PATH}`);
}

// The local launcher already owns a development-session lock and also
// serializes Electron shell restarts. Skipping Chromium's Windows singleton
// mutex in development prevents a fast hot-restart from racing the previous
// process while that OS handle is being released. Packaged builds retain the
// normal single-instance behavior for the installed application.
const hasSingleInstanceLock = IS_DESKTOP_DEVELOPMENT
  ? true
  : app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
  return;
}

function getEterxDataRoot() {
  return path.join(app.getPath('userData'), 'data');
}

// Native known folders include redirected/OneDrive locations on Windows.
// Pass the same durable root and folders to IPC and the packaged server.
process.env.ETERX_DATA_DIR = getEterxDataRoot();
process.env.ETERX_WORKSPACE_ROOT = workspaceRoot();
for (const folder of ['desktop', 'documents', 'downloads']) {
  try { process.env[`ETERX_${folder.toUpperCase()}_DIR`] = app.getPath(folder); } catch {}
}

function getEterxSettingsRoot() {
  return path.join(getEterxDataRoot(), 'settings');
}

const RENDERER_PREFERENCES_FILE = 'preferences.json';
const RENDERER_PREFERENCES_BACKUP_FILE = 'preferences.backup.json';
const RENDERER_PREFERENCE_MAX_VALUE_BYTES = 10 * 1024 * 1024;
const RESERVED_RENDERER_PREFERENCE_KEYS = new Set([
  'eterx_api_keys',
  'eterx_model_api_keys',
]);
let rendererPreferencesWriteChain = Promise.resolve();
let rendererPreferenceCache;

function rendererPreferencesPath(fileName = RENDERER_PREFERENCES_FILE) {
  return path.join(getEterxSettingsRoot(), fileName);
}

function normalizeRendererPreferences(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([key, value]) => (
        !RESERVED_RENDERER_PREFERENCE_KEYS.has(key)
        && key.length <= 180
        && typeof value === 'string'
      )),
  );
}

function preferenceFingerprint(source, stat) {
  return `${source}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function parsePreferences(source, fingerprint, text) {
  const values = normalizeRendererPreferences(JSON.parse(text));
  if (!values) throw new Error(`${path.basename(source)} does not contain a valid preference object.`);
  rendererPreferenceCache = { fingerprint, values };
  return values;
}

// Native first paint and the telemetry preference gate must be synchronous.
// Share parsed values with the asynchronous IPC path, keyed by file identity.
function readPreferenceFileSync(source) {
  const stat = fs.statSync(source, { throwIfNoEntry: false });
  if (!stat) return null;
  const fingerprint = preferenceFingerprint(source, stat);
  if (rendererPreferenceCache?.fingerprint === fingerprint) return rendererPreferenceCache.values;
  return parsePreferences(source, fingerprint, fs.readFileSync(source, 'utf8'));
}

function readRendererPreferences() {
  let lastError = null;
  for (const source of [
    rendererPreferencesPath(),
    rendererPreferencesPath(RENDERER_PREFERENCES_BACKUP_FILE),
  ]) {
    try {
      const preferences = readPreferenceFileSync(source);
      if (preferences) return preferences;
    } catch (error) {
      lastError = error;
      logToFile(`[preferences] Could not read ${path.basename(source)}: ${error?.message || error}`);
    }
  }
  if (lastError) throw lastError;
  return {};
}

async function readPreferenceSnapshot() {
  const primary = rendererPreferencesPath();
  let lastError;
  for (const source of [primary, rendererPreferencesPath(RENDERER_PREFERENCES_BACKUP_FILE)]) {
    try {
      const fingerprint = preferenceFingerprint(source, await fs.promises.stat(source));
      const values = rendererPreferenceCache?.fingerprint === fingerprint
        ? rendererPreferenceCache.values
        : parsePreferences(source, fingerprint, await fs.promises.readFile(source, 'utf8'));
      return { values, primary: source === primary };
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      lastError = error;
      logToFile(`[preferences] Could not read ${path.basename(source)}: ${error?.message || error}`);
    }
  }
  if (lastError) throw lastError;
  return { values: {}, primary: false };
}

async function replaceRendererPreferencesFile(temporary, target) {
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      // Replace in one rename on every platform. Deleting first can expose
      // stale backup data to another window and lose the latest save on error.
      await fs.promises.rename(temporary, target);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 5) {
        await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error('Could not replace desktop preferences.');
}

async function writeRendererPreferences(preferences, backupPrimary) {
  const settingsRoot = getEterxSettingsRoot();
  const target = rendererPreferencesPath();
  const backup = rendererPreferencesPath(RENDERER_PREFERENCES_BACKUP_FILE);
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  await fs.promises.mkdir(settingsRoot, { recursive: true });
  try {
    await fs.promises.writeFile(temporary, `${JSON.stringify(preferences, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // If the primary was corrupt, the backup is the last good copy.
    if (backupPrimary) await fs.promises.copyFile(target, backup).catch(() => {});
    const staged = await fs.promises.stat(temporary);
    await replaceRendererPreferencesFile(temporary, target);
    // Renaming can change ctime. Only associate our values with the file we
    // wrote if another process hasn't already replaced it.
    const saved = await fs.promises.stat(target).catch(() => null);
    if (saved && staged.dev === saved.dev && staged.ino === saved.ino &&
        staged.mtimeMs === saved.mtimeMs && staged.size === saved.size) {
      rendererPreferenceCache = { fingerprint: preferenceFingerprint(target, saved), values: preferences };
    }
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function updateRendererPreferences(rawUpdate) {
  const submittedValues = rawUpdate?.values && typeof rawUpdate.values === 'object' && !Array.isArray(rawUpdate.values)
    ? rawUpdate.values
    : {};
  for (const [key, value] of Object.entries(submittedValues)) {
    if (
      RESERVED_RENDERER_PREFERENCE_KEYS.has(key)
      || key.length > 180
      || typeof value !== 'string'
    ) continue;
    if (Buffer.byteLength(value, 'utf8') > RENDERER_PREFERENCE_MAX_VALUE_BYTES) {
      throw new Error(`Preference ${key} is too large to save safely.`);
    }
  }

  const snapshot = await readPreferenceSnapshot();
  const current = Object.assign(Object.create(null), snapshot.values);
  let changed = false;
  const previousSettings = current.eterx_settings;
  for (const [key, value] of Object.entries(submittedValues)) {
    if (
      RESERVED_RENDERER_PREFERENCE_KEYS.has(key)
      || key.length > 180
      || typeof value !== 'string'
    ) continue;
    if (current[key] === value) continue;
    current[key] = value;
    changed = true;
  }
  if (Array.isArray(rawUpdate?.remove)) {
    rawUpdate.remove.forEach((key) => {
      if (typeof key !== 'string' || RESERVED_RENDERER_PREFERENCE_KEYS.has(key) || !Object.hasOwn(current, key)) return;
      delete current[key];
      changed = true;
    });
  }
  if (!changed && snapshot.primary) return;
  await writeRendererPreferences(current, snapshot.primary);
  if (previousSettings !== current.eterx_settings) {
    desktopTelemetryPermission = undefined;
    const previous = productTelemetrySettings(previousSettings);
    const saved = productTelemetrySettings(current.eterx_settings);
    if (previous?.theme !== saved?.theme || previous?.enabled !== saved?.enabled) {
      if (saved) desktopTelemetry.record({ kind: 'theme', preference: saved.theme });
      desktopTelemetry.wake();
    }
  }
}

function queueRendererPreferencesUpdate(update) {
  const write = async () => {
    await updateRendererPreferences(update);
    return true;
  };
  const pending = rendererPreferencesWriteChain.then(write, write);
  rendererPreferencesWriteChain = pending;
  // Propagate failure to the writer and any restart already waiting on it.
  // A settled failure must not block every subsequent restart.
  pending.catch(() => {
    if (rendererPreferencesWriteChain === pending) rendererPreferencesWriteChain = Promise.resolve();
  });
  return pending;
}
Menu.setApplicationMenu(null);

let mainWindow;
const chatWindows = new Set();
let desktopTelemetryPermission;
function productTelemetrySettings(raw) {
  try {
    const settings = raw === undefined ? {} : JSON.parse(raw);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
    return {
      enabled: settings.telemetry === undefined || settings.telemetry === true,
      theme: ['dark', 'light', 'system'].includes(settings.theme) ? settings.theme : 'dark',
    };
  } catch { /* Ignore unreadable settings. */ }
}
function desktopTelemetryAllowed() {
  const now = Date.now();
  if (desktopTelemetryPermission && now < desktopTelemetryPermission.until) return desktopTelemetryPermission.enabled;
  let enabled = false;
  try {
    const local = readEnvFile(path.join(getEterxDataRoot(), '.env.local'));
    const policy = (local.ETERX_TELEMETRY_ENABLED ?? process.env.ETERX_TELEMETRY_ENABLED)?.trim().toLowerCase();
    enabled = policy === 'true' || (policy !== 'false' && productTelemetrySettings(readRendererPreferences().eterx_settings)?.enabled === true);
  } catch { /* Ignore unreadable settings. */ }
  desktopTelemetryPermission = { until: now + 1_000, enabled };
  return enabled;
}
const { createDesktopTelemetry, rememberDesktopProfile } = require('./telemetry-events');
const desktopTelemetry = createDesktopTelemetry({
  dataDirectory: getEterxDataRoot,
  enabled: desktopTelemetryAllowed,
  deliver: events => requestDesktopSubscription('/api/telemetry/desktop', events, 5_000, 'Telemetry storage is unavailable.'),
});
function getWorkspaceWindow(event) {
  if (event.senderFrame !== event.sender.mainFrame || !isTrustedRenderer(event.sender)) return null;
  const window = BrowserWindow.fromWebContents(event.sender);
  return window && (window === mainWindow || chatWindows.has(window)) ? window : null;
}
require('./chat-terminal').registerChatTerminals({ ipcMain, app, getWindow: getWorkspaceWindow, onTelemetry: desktopTelemetry.record });
require('./managed-workspaces').startWorkspaceCleanup();
let remoteCatalogDemandUntil = 0;
const remoteAccess = require('./remote-access')({
  getWindow: getWorkspaceWindow,
  onHostChanged: finishHiddenClose,
  async channels(platform, enabled) {
    if (!gatewayDaemon) throw new Error('Channels are still starting.');
    if (platform) {
      if (!GATEWAY_PLATFORMS.includes(platform) || typeof enabled !== 'boolean') throw new Error('Unknown channel.');
      const result = await saveGatewayConfig({ platforms: { [platform]: { enabled } } });
      if (!result.ok) throw new Error('Configure this channel on the computer first.');
    }
    const config = gatewayDaemon.publicConfig();
    const { running, host, port, eventCount, conversationCount, lastEventAt, mcpEndpoint, platforms } = gatewayDaemon.status();
    return {
      running, host, port, eventCount, conversationCount, lastEventAt, mcpEndpoint,
      mcpBridgeEnabled: Boolean(mcpEndpoint),
      platforms: GATEWAY_PLATFORMS.map(id => ({
        id, label: id[0].toUpperCase() + id.slice(1), mode: config.platforms[id].mode,
        configured: config.platforms[id].configured, enabled: platforms[id].enabled, state: platforms[id].state,
      })),
      bots: config.telegramBots.map(({ id, name, username, enabled, paired, model, agentName }) =>
        ({ id, name, username, enabled, paired, model, agentName })),
    };
  },
  async getSession() {
    const url = new URL(getAppTarget());
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !['http:', 'https:'].includes(url.protocol) || !mainWindow || mainWindow.isDestroyed() ||
        !isTrustedRenderer(mainWindow.webContents)) throw new Error('Open the local desktop workspace first.');
    const name = 'eterx_agent_session';
    const [cookie] = await mainWindow.webContents.session.cookies.get({ url: url.origin + '/', name });
    if (!cookie?.value || !/^[a-zA-Z0-9_.:%-]{1,200}$/.test(cookie.value)) {
      throw new Error('Reload the desktop workspace to establish a session.');
    }
    const sender = mainWindow.webContents;
    let catalogRead;
    return {
      origin: url.origin, cookie: name + '=' + cookie.value,
      sidebar: change => {
        if (sender.isDestroyed() || !isTrustedRenderer(sender)) throw new Error('Desktop closed');
        return sender.executeJavaScript(`window.eterxRemoteSidebar?.(${JSON.stringify(change)})`);
      },
      readCatalog: async () => {
        if (sender.isDestroyed() || !isTrustedRenderer(sender)) throw new Error('Desktop closed');
        // Only a request from the authenticated gateway reaches this point.
        // Let provider watches refresh a due catalog while the picker is in
        // use. This deadline has no effect on sessions or run admission.
        remoteCatalogDemandUntil = performance.now() + 30_000;
        chatGptSubscription?.refreshModelsIfDue();
        const catalog = await (catalogRead ??= sender.executeJavaScript('window.eterxRemoteCatalog?.()')
          .finally(() => { catalogRead = undefined; }));
        if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.models)) return catalog;
        const sub = chatGptSubscription?.state?.();
        if (!sub || typeof sub !== 'object') return catalog;
        const connected = sub.status === 'connected';
        const subModels = connected && Array.isArray(sub.models) ? sub.models : [];
        const existingCodexById = new Map(
          catalog.models
            .filter((entry) => entry?.provider === 'codex' && typeof entry.modelId === 'string')
            .map((entry) => [entry.modelId, entry]),
        );
        const nonCodex = catalog.models.filter((entry) => entry?.provider !== 'codex');
        const codexEntries = subModels.map((model) => {
          const existing = existingCodexById.get(model.id);
          const levels = Array.isArray(model.efforts)
            ? model.efforts.filter((effort) => effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh')
            : [];
          const defaultLevel = levels.includes(model.defaultEffort) ? model.defaultEffort : levels[0];
          const key = existing?.key || `codex:${model.id}`;
          return {
            ...(existing || {}),
            key,
            provider: 'codex',
            modelId: model.id,
            label: model.label || existing?.label || model.id,
            isSubscription: true,
            isDefault: Boolean(existing?.isDefault) || catalog.selected === key,
            isFavorite: Boolean(existing?.isFavorite),
            thinking: levels.length > 0
              ? { supported: true, levels, ...(defaultLevel ? { defaultLevel } : {}) }
              : { supported: false, levels: [] },
            wireCapabilities: model.imageInput ? ['image'] : [],
          };
        });
        const pending = Array.isArray(catalog.pending)
          ? catalog.pending.filter((provider) => provider !== 'codex')
          : [];
        if (connected && !sub.catalogReady && subModels.length === 0) pending.push('codex');
        return {
          ...catalog,
          models: [...codexEntries, ...nonCodex],
          pending,
        };
      },
      providers: body => {
        if (sender.isDestroyed() || !isTrustedRenderer(sender)) throw new Error('Desktop closed');
        return sender.executeJavaScript(`window.eterxRemoteProviders?.(${JSON.stringify(body ?? null)})`);
      },
    };
  },
});
const { createMachineClient, encryptedStore } = require('./machine-client');
let machineNotification;
const machines = createMachineClient({
  store: encryptedStore(path.join(app.getPath('userData'), 'machines.bin'), safeStorage),
  localId: remoteAccess.machineId,
  notify() {
    if (machineNotification || isQuitting) return;
    machineNotification = setTimeout(() => {
      machineNotification = undefined;
      if (isQuitting) return;
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.isDestroyed() || !isTrustedRenderer(win.webContents)) continue;
        try { win.webContents.send('machines-changed'); } catch { /* Closing window. */ }
      }
    }, 25);
    machineNotification.unref?.();
  },
  async confirmDelegate({ name, origin, verificationCode, dpop, prompt, workspacePath, model, signal }) {
    if (!mainWindow || mainWindow.isDestroyed() || !isTrustedRenderer(mainWindow.webContents)) return false;
    const identityLine = verificationCode
      ? `${origin} · ${dpop ? 'DPoP ' : ''}${verificationCode}`
      : origin;
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'question', title: 'Machine delegation', message: 'Send this task to ' + name + '?',
      detail: [identityLine, model, workspacePath || 'Default workspace', '', prompt].join('\n'),
      buttons: ['Cancel', 'Delegate task'], cancelId: 0, defaultId: 0, signal,
    });
    return result.response === 1;
  },
  onTaskEvent({ type, task, machine }) {
    try {
      if (!Notification || !Notification.isSupported()) return;
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && type === 'completed') return;
      const label = machine?.name || 'Remote machine';
      const title = type === 'needs-input'
        ? `${label} needs your input`
        : type === 'failed'
          ? `Task failed on ${label}`
          : `Task completed on ${label}`;
      const note = new Notification({ title, body: String(task?.title || '').slice(0, 140) });
      note.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
      note.show();
    } catch {}
  },
});
ipcMain.handle('machines', (event, input) => {
  if (!getWorkspaceWindow(event)) throw new Error('Open the desktop app to manage machines.');
  return machines.dispatch(input);
});
require('./workspace-panel').registerWorkspacePanel({ ipcMain, app, getWindow: getWorkspaceWindow });
let petWindow;
let petWindowReadyPromise = null;
let petWindowOwner = null;
let petWindowMode = null;
let backgroundTray;
let gatewayDaemon;
let savedGatewaySettings = normalizeGatewayConfig(DEFAULT_GATEWAY_CONFIG);
let latestPetStatus = null;
// Development should surface a missing local server promptly. A packaged app
// has a child-process lifecycle signal instead, so it must not be replaced by
// a synthetic failure screen merely because a cold device crossed a timer.
const DEFAULT_PET_WINDOW_SIZE = 'normal';
const PET_WINDOW_SIZES = {
  small: { width: 292, height: 90, replyHeight: 162 },
  normal: { width: 326, height: 100, replyHeight: 178 },
  large: { width: 384, height: 116, replyHeight: 198 },
};
let activeBootId = 0;
let bootRetryTimer = null;
let bootFailureCount = 0;
let bootInProgress = false;
let mainWindowWantsVisible = false;
const rendererCrashTimes = [];

// A production install runs its immutable Next.js server directly from the
// packaged application archive. AppData contains durable user state only.
let packagedRuntimeRoot = null;
let packagedServer = null;
let packagedServerUrl = null;
let packagedServerLaunchMode = null;
let resolvedDevAppTarget = null;
let packagedServerStartPromise = null;
let packagedServerStopPromise = null;
let isQuitting = false;
let quitSaving = false;
let desktopRestartPending = false;
let desktopAutoUpdater = null;
let desktopUpdateCheckPromise = null;
let desktopUpdateCheckSilent = false;
let desktopUpdateDownloadPromise = null;
let desktopUpdateInstallPromise = null;
let desktopUpdateInstallWatchdog = null;
let desktopUpdatePendingAttempt = null;
let desktopUpdateRecoveryPromise = null;
let desktopUpdateRevision = 0;
let desktopUpdateCheckTimer = null;
let desktopUpdateViewedVersion = null;
let desktopUpdateLastAttemptAt = 0;
let desktopUpdateNextCheckAt = 0;
let desktopUpdateCheckFailures = 0;
let desktopUpdateSystemSuspended = false;
let desktopUpdateDownloadCancellation = null;
let desktopUpdateDownloadActivityAt = 0;
let desktopUpdateDownloadWatchdog = null;
let DesktopUpdateCancellationToken = null;
let desktopUpdateSemver = null;
let desktopUpdateStartupOutcomeHandled = false;
let desktopUpdateViewedInstall = null;
const desktopUpdateNotifications = new Map();
const DESKTOP_UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const DESKTOP_UPDATE_RESUME_INTERVAL_MS = 5 * 60 * 1000;
const DESKTOP_UPDATE_SUCCESS_NOTICE_MS = 6_000;
const DESKTOP_UPDATE_VIEW_STATE_FILE = 'eterx-update-view-state.json';
const pendingRendererFlushes = new Map();
let rendererFlushSequence = 0;
// Linux distribution and in-app updates use AppImage exclusively. A process
// without APPIMAGE is not the installed Linux desktop package.
const DESKTOP_UPDATES_SUPPORTED = process.platform !== 'linux' || Boolean(process.env.APPIMAGE);
const DESKTOP_UPDATE_RELEASE_PAGE = 'https://github.com/harshilsoni5666/EterX-Agent/releases/latest';
const DESKTOP_UPDATE_PACKAGE_TYPE = !app.isPackaged
  ? 'development'
  : process.platform === 'win32'
    ? 'NSIS'
    : process.platform === 'darwin'
      ? 'ZIP/DMG'
      : process.env.APPIMAGE
        ? 'AppImage'
        : 'unsupported Linux package';
let bundledReleaseNotes = null;
try {
  bundledReleaseNotes = normalizeReleaseNotes(require('../release-notes.json'), app.getVersion());
} catch {
  // Older/development bundles may not carry customer release highlights.
}
let desktopUpdateState = {
  revision: desktopUpdateRevision,
  status: app.isPackaged
    ? (DESKTOP_UPDATES_SUPPORTED ? 'idle' : 'unsupported')
    : 'development',
  currentVersion: app.getVersion(),
  availableVersion: null,
  percent: 0,
  transferred: 0,
  total: 0,
  bytesPerSecond: 0,
  downloadReady: false,
  message: app.isPackaged
    ? (DESKTOP_UPDATES_SUPPORTED
      ? 'Ready to check for updates'
      : 'In-app updates require the Linux AppImage package')
    : 'Updates are available in packaged builds',
  supported: DESKTOP_UPDATES_SUPPORTED,
  automaticChecks: false,
  manualInstall: true,
  lastCheckedAt: null,
  lastCheckAttemptAt: null,
  nextCheckAt: null,
  checkError: null,
  checkErrorVisible: false,
  checking: false,
  openSettingsRequest: null,
  platform: process.platform,
  architecture: process.arch,
  packageType: DESKTOP_UPDATE_PACKAGE_TYPE,
  updateHost: 'GitHub Releases',
  releasePage: DESKTOP_UPDATE_RELEASE_PAGE,
  releaseName: null,
  releaseDate: null,
  releaseNotes: bundledReleaseNotes,
  updateAvailableUnread: false,
  lastInstall: null,
};
let launchInBackground = process.argv.includes('--background');
let desktopWindowReady = false;
let foregroundRequested = false;
let mainClosedToBackground = false;
let pendingBackgroundSave = null;

app.on('second-instance', (_event, argv) => {
  if (!isQuitting && !argv?.includes('--background')) showMainWindow();
});

const APP_ICON_PNG = app.isPackaged
  ? path.join(process.resourcesPath, 'logo.png')
  : path.join(__dirname, '../public/logo.png');

const APP_ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, process.platform === 'win32' ? 'icon.ico' : 'logo.png')
  : (process.platform === 'win32' && fs.existsSync(path.join(__dirname, '../public/icon.ico'))
    ? path.join(__dirname, '../public/icon.ico')
    : APP_ICON_PNG);

function getSystemIconPath() {
  return APP_ICON_PATH;
}

const NATIVE_THEME_FILE = 'eterx-native-theme.json';
const SECURE_RUNTIME_SETTINGS_FILE = 'eterx-runtime-settings.bin';
const SECURE_GATEWAY_SETTINGS_FILE = 'eterx-gateway-settings.bin';
const FALLBACK_GATEWAY_KEY_FILE = 'eterx-gateway-fallback.key';
const FALLBACK_GATEWAY_SETTINGS_FILE = 'eterx-gateway-fallback.bin';
const SECURE_RUNTIME_SETTINGS_PROVIDERS = new Set([
  'gemini', 'mistral', 'openrouter', 'anthropic', 'openai', 'groq', 'deepseek', 'grok',
  'cerebras', 'together', 'fireworks', 'sambanova', 'perplexity', 'deepinfra',
  'huggingface', 'nvidia', 'cloudflare', 'ollama', 'lmstudio', 'vllm', 'llamacpp',
  'novita', 'qwen', 'mimo', 'tokenhub', 'zai', 'kimi', 'stepfun', 'minimax',
  'ollamacloud', 'arcee', 'gmi', 'kilo', 'opencode', 'upstage', 'custom',
  'tavily', 'github',
  // Dedicated Live/voice credentials use the same encrypted AppData file.
  // Keep these even though they are not main chat-model providers.
  'elevenlabs', 'deepgram', 'hume', 'cartesia', 'playht',
]);
const SECURE_RUNTIME_MODEL_PROVIDERS = new Set([
  ...SECURE_RUNTIME_SETTINGS_PROVIDERS,
]);
const SECURE_RUNTIME_SEARCH_PROVIDERS = new Set([
  'tavily', 'brave', 'exa', 'firecrawl', 'firecrawl_selfhosted', 'parallel', 'searxng', 'duckduckgo', 'xai',
]);
const SECURE_RUNTIME_SEARCH_SERVICES = new Set(['search', 'read', 'crawl', 'map', 'research']);
const SECURE_RUNTIME_IMAGE_PROVIDERS = new Set(['deepinfra', 'fal', 'krea', 'openai', 'openrouter', 'xai', 'freepik']);
const SECURE_RUNTIME_VIDEO_PROVIDERS = new Set(['google', 'openai', 'runway', 'luma', 'minimax', 'volcengine', 'fal', 'replicate', 'xai']);
const DESKTOP_RUNTIME_SETTING_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'MISTRAL_API_KEY',
  'MISTRAL_AI_API_KEY',
  'MISTRALAI_API_KEY',
  'OPENROUTER_API_KEY',
  'VITE_OPENROUTER_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GROQ_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'CEREBRAS_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'SAMBANOVA_API_KEY',
  'PERPLEXITY_API_KEY',
  'DEEPINFRA_API_KEY',
  'HUGGINGFACE_API_KEY',
  'NVIDIA_API_KEY',
  'CLOUDFLARE_API_KEY',
  'OLLAMA_API_KEY',
  'LMSTUDIO_API_KEY',
  'VLLM_API_KEY',
  'LLAMACPP_API_KEY',
  'NOVITA_API_KEY',
  'DASHSCOPE_API_KEY',
  'MIMO_API_KEY',
  'TOKENHUB_API_KEY',
  'ZAI_API_KEY',
  'MOONSHOT_API_KEY',
  'STEPFUN_API_KEY',
  'MINIMAX_API_KEY',
  'OLLAMA_CLOUD_API_KEY',
  'ARCEE_API_KEY',
  'GMI_API_KEY',
  'KILO_API_KEY',
  'OPENCODE_API_KEY',
  'UPSTAGE_API_KEY',
  'CUSTOM_API_KEY',
  'TAVILY_API_KEY',
  'VITE_TAVILY_API_KEY',
  'BRAVE_API_KEY',
  'BRAVE_SEARCH_API_KEY',
  'EXA_API_KEY',
  'FIRECRAWL_API_KEY',
  'FIRECRAWL_API_URL',
  'FIRECRAWL_SELF_HOSTED_URL',
  'PARALLEL_API_KEY',
  'XAI_API_KEY',
  'SEARXNG_URL',
  'TAVILY_BASE_URL',
  'BRAVE_SEARCH_BASE_URL',
  'EXA_BASE_URL',
  'FIRECRAWL_BASE_URL',
  'PARALLEL_BASE_URL',
  'DUCKDUCKGO_BASE_URL',
  'XAI_BASE_URL',
  'ETERX_SEARCH_PROVIDER',
  'ETERX_SEARCH_FALLBACK_PROVIDERS',
  'ETERX_SEARCH_XAI_MODEL',
  'ETERX_PREFER_MODEL_SEARCH',
  'GITHUB_TOKEN',
  'ETERX_IMAGE_PROVIDER',
  'ETERX_IMAGE_FALLBACK_PROVIDERS',
  'ETERX_IMAGE_ENABLED',
  'ETERX_IMAGE_DEEPINFRA_API_KEY',
  'ETERX_IMAGE_FAL_API_KEY',
  'ETERX_IMAGE_KREA_API_KEY',
  'ETERX_IMAGE_OPENAI_API_KEY',
  'ETERX_IMAGE_OPENROUTER_API_KEY',
  'ETERX_IMAGE_XAI_API_KEY',
  'ETERX_IMAGE_FREEPIK_API_KEY',
  'ETERX_IMAGE_MODEL_DEEPINFRA',
  'ETERX_IMAGE_MODEL_FAL',
  'ETERX_IMAGE_MODEL_KREA',
  'ETERX_IMAGE_MODEL_OPENAI',
  'ETERX_IMAGE_MODEL_OPENROUTER',
  'ETERX_IMAGE_MODEL_XAI',
  'ETERX_IMAGE_MODEL_FREEPIK',
  'DEEPINFRA_IMAGE_BASE_URL',
  'FAL_IMAGE_BASE_URL',
  'KREA_IMAGE_BASE_URL',
  'OPENAI_IMAGE_BASE_URL',
  'OPENROUTER_IMAGE_BASE_URL',
  'XAI_IMAGE_BASE_URL',
  'FREEPIK_IMAGE_BASE_URL',
  'ETERX_VIDEO_ENABLED',
  'ETERX_VIDEO_PROVIDER',
  'ETERX_VIDEO_FALLBACK_PROVIDERS',
  'ETERX_VIDEO_GOOGLE_API_KEY',
  'ETERX_VIDEO_OPENAI_API_KEY',
  'ETERX_VIDEO_RUNWAY_API_KEY',
  'ETERX_VIDEO_LUMA_API_KEY',
  'ETERX_VIDEO_MINIMAX_API_KEY',
  'ETERX_VIDEO_VOLCENGINE_API_KEY',
  'ETERX_VIDEO_FAL_API_KEY',
  'ETERX_VIDEO_REPLICATE_API_KEY',
  'ETERX_VIDEO_XAI_API_KEY',
  'ETERX_VIDEO_MODEL_GOOGLE',
  'ETERX_VIDEO_MODEL_OPENAI',
  'ETERX_VIDEO_MODEL_RUNWAY',
  'ETERX_VIDEO_MODEL_LUMA',
  'ETERX_VIDEO_MODEL_MINIMAX',
  'ETERX_VIDEO_MODEL_VOLCENGINE',
  'ETERX_VIDEO_MODEL_FAL',
  'ETERX_VIDEO_MODEL_REPLICATE',
  'ETERX_VIDEO_MODEL_XAI',
  'ETERX_VIDEO_GOOGLE_BASE_URL',
  'ETERX_VIDEO_OPENAI_BASE_URL',
  'ETERX_VIDEO_RUNWAY_BASE_URL',
  'ETERX_VIDEO_LUMA_BASE_URL',
  'ETERX_VIDEO_MINIMAX_BASE_URL',
  'ETERX_VIDEO_VOLCENGINE_BASE_URL',
  'ETERX_VIDEO_FAL_BASE_URL',
  'ETERX_VIDEO_REPLICATE_BASE_URL',
  'ETERX_VIDEO_XAI_BASE_URL',
  'ETERX_THINK_MODEL',
  'GEMINI_THINK_MODEL',
  'MISTRAL_MODEL',
  'MISTRAL_MODEL_NAME',
  'OPENAI_MODEL',
  'OPENAI_MODEL_NAME',
  'OPENROUTER_MODEL',
  'OPENROUTER_MODEL_NAME',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_MODEL_NAME',
  'CLAUDE_MODEL',
  'GROQ_MODEL',
  'GROQ_MODEL_NAME',
  'DEEPSEEK_MODEL',
  'XAI_MODEL',
  'CEREBRAS_MODEL',
  'TOGETHER_MODEL',
  'FIREWORKS_MODEL',
  'SAMBANOVA_MODEL',
  'PERPLEXITY_MODEL',
  'DEEPINFRA_MODEL',
  'HUGGINGFACE_MODEL',
  'NVIDIA_MODEL',
  'CLOUDFLARE_MODEL',
  'OLLAMA_MODEL',
  'LMSTUDIO_MODEL',
  'VLLM_MODEL',
  'LLAMACPP_MODEL',
  'NOVITA_MODEL',
  'QWEN_MODEL',
  'MIMO_MODEL',
  'TOKENHUB_MODEL',
  'ZAI_MODEL',
  'KIMI_MODEL',
  'STEPFUN_MODEL',
  'MINIMAX_MODEL',
  'OLLAMA_CLOUD_MODEL',
  'ARCEE_MODEL',
  'GMI_MODEL',
  'KILO_MODEL',
  'OPENCODE_MODEL',
  'UPSTAGE_MODEL',
  'CUSTOM_MODEL',
]);
// Keep Windows/Linux native caption controls exactly aligned with the web
// title bar. macOS uses hiddenInset/trafficLightPosition and ignores this.
const NATIVE_FRAME_HEIGHT = 36;
const nativeThemedWindows = new Set();

function publishDesktopUpdateState(patch = {}) {
  const prior = desktopUpdateState;
  if (Object.keys(patch).every(key => isDeepStrictEqual(patch[key], prior[key]))) {
    return prior;
  }
  desktopUpdateRevision += 1;
  desktopUpdateState = {
    ...desktopUpdateState,
    ...patch,
    revision: desktopUpdateRevision,
    currentVersion: app.getVersion(),
  };
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    try {
      window.webContents.send('desktop-update-state', desktopUpdateState);
    } catch (error) {
      logToFile(`[update] Could not publish state to window ${window.id}: ${error?.message || error}`);
    }
  }
  if (prior.status !== desktopUpdateState.status || prior.checkError !== desktopUpdateState.checkError ||
      (prior.message !== desktopUpdateState.message && desktopUpdateState.status !== 'downloading')) {
    logToFile(`[update] ${desktopUpdateState.status}: ${desktopUpdateState.message || ''}`);
  }
  return desktopUpdateState;
}

function desktopUpdateInfoPatch(info) {
  return {
    availableVersion: info?.version || null,
    releaseName: typeof info?.releaseName === 'string' ? info.releaseName : null,
    releaseDate: typeof info?.releaseDate === 'string' ? info.releaseDate : null,
    releaseNotes: normalizeReleaseNotes(info?.releaseHighlights, info?.version)
      || (desktopUpdateState.releaseNotes?.version === info?.version ? desktopUpdateState.releaseNotes : null),
    releasePage: typeof info?.tag === 'string'
      ? `https://github.com/harshilsoni5666/EterX-Agent/releases/tag/${encodeURIComponent(info.tag)}`
      : DESKTOP_UPDATE_RELEASE_PAGE,
  };
}

function desktopUpdateViewStatePath() {
  return path.join(getEterxSettingsRoot(), DESKTOP_UPDATE_VIEW_STATE_FILE);
}

function desktopUpdateInstallStatePath() {
  return path.join(getEterxSettingsRoot(), 'eterx-update-install-state.json');
}

function desktopUpdateInstallLocation() {
  const location = process.platform === 'darwin'
    ? getRunningMacApplicationBundle()
    : process.platform === 'linux' ? process.env.APPIMAGE : app.getPath('exe');
  if (!location || !path.isAbsolute(location)) throw new Error('The installed application path is unavailable.');
  const resolved = fs.realpathSync(location);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function finishDesktopUpdateInstallAttempt() {
  if (!app.isPackaged || desktopUpdateStartupOutcomeHandled) return;
  desktopUpdateStartupOutcomeHandled = true;
  try {
    const receiptPath = desktopUpdateInstallStatePath();
    const attempt = readUpdateInstallAttempt(receiptPath);
    // Multiple installations can share a profile. Only the installation that
    // requested this restart may acknowledge it or remove its backup.
    if (!attempt || attempt.installLocation !== desktopUpdateInstallLocation()) return;
    const currentVersion = app.getVersion();
    const succeeded = currentVersion === attempt.targetVersion || Boolean(
      desktopUpdateSemver?.valid(attempt.targetVersion) && desktopUpdateSemver.gte(currentVersion, attempt.targetVersion),
    );
    if (!succeeded && currentVersion !== attempt.fromVersion) return;
    const status = succeeded ? 'succeeded' : 'incomplete';
    const alreadyRecorded = attempt.status === status && attempt.observedVersion === currentVersion && attempt.completedAt;
    const completedAt = alreadyRecorded || new Date().toISOString();
    const completed = { ...attempt, status, observedVersion: currentVersion, completedAt };
    if (!alreadyRecorded) writeUpdateInstallAttempt(receiptPath, completed);
    if (!succeeded || attempt.status !== 'succeeded') {
      publishDesktopUpdateState({
        ...(!succeeded && attempt.status === 'pending' ? { openSettingsRequest: desktopUpdateRevision + 1 } : {}),
        lastInstall: {
          status,
          version: attempt.targetVersion,
          completedAt,
          message: succeeded
            ? `Updated successfully. You are running EterX ${currentVersion}.`
            : describeIncompleteInstall(attempt, currentVersion, path.join(app.getPath('userData'), 'update-install.log')),
        },
      });
      logToFile(`[update] Restart outcome: ${status}; requested ${attempt.targetVersion}, running ${currentVersion}.`);
    }
    const stagingKey = process.platform === 'darwin' ? 'macBundle' : 'appImage';
    const staging = attempt[stagingKey];
    const discardStaging = process.platform === 'darwin' ? discardMacBundleUpdate
      : process.platform === 'linux' ? discardAppImageUpdate : null;
    if (succeeded && discardStaging && staging?.targetPath === attempt.installLocation) {
      // The server and window have loaded from the replacement.
      await discardStaging(staging);
      if (readUpdateInstallAttempt(receiptPath)?.id === attempt.id) {
        writeUpdateInstallAttempt(receiptPath, { ...completed, [stagingKey]: null });
      }
    }
  } catch (error) {
    // Receipt/backup housekeeping must never prevent the installed app opening.
    logToFile(`[update] Could not finish update recovery bookkeeping: ${error?.message || error}`);
  }
}

function readDesktopUpdateViewedVersion() {
  try {
    const payload = JSON.parse(fs.readFileSync(desktopUpdateViewStatePath(), 'utf8'));
    return typeof payload?.viewedVersion === 'string' && payload.viewedVersion.trim()
      ? payload.viewedVersion.trim()
      : null;
  } catch {
    return null;
  }
}

function writeDesktopUpdateViewedVersion(version) {
  const target = desktopUpdateViewStatePath();
  const temporary = `${target}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify({ viewedVersion: version }), { encoding: 'utf8', mode: 0o600 });
    fs.rmSync(target, { force: true });
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { }
    logToFile(`[update] Could not save viewed release: ${error?.message || error}`);
  }
}

function markDesktopUpdateViewed(successfulInstallCompletedAt) {
  const lastInstall = desktopUpdateState.lastInstall;
  if (lastInstall?.status === 'succeeded' &&
      lastInstall.completedAt === successfulInstallCompletedAt &&
      desktopUpdateViewedInstall !== lastInstall) {
    desktopUpdateViewedInstall = lastInstall;
    setTimeout(() => {
      if (desktopUpdateState.lastInstall === lastInstall) {
        publishDesktopUpdateState({ lastInstall: null });
      }
    }, DESKTOP_UPDATE_SUCCESS_NOTICE_MS).unref();
  }

  const version = typeof desktopUpdateState.availableVersion === 'string'
    ? desktopUpdateState.availableVersion.trim()
    : '';
  if (version && version !== desktopUpdateViewedVersion) {
    desktopUpdateViewedVersion = version;
    writeDesktopUpdateViewedVersion(version);
  }
  if (desktopUpdateState.updateAvailableUnread || desktopUpdateState.openSettingsRequest) {
    return publishDesktopUpdateState({ updateAvailableUnread: false, openSettingsRequest: null });
  }
  return desktopUpdateState;
}

function desktopUpdateChecksAreActive() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && !isQuitting && !desktopUpdateSystemSuspended);
}

function stopAutomaticDesktopUpdateChecks() {
  if (desktopUpdateCheckTimer) clearTimeout(desktopUpdateCheckTimer);
  desktopUpdateCheckTimer = null;
  if (desktopUpdateState.nextCheckAt) publishDesktopUpdateState({ nextCheckAt: null });
}

function scheduleAutomaticDesktopUpdateCheck() {
  if (!desktopAutoUpdater || !desktopUpdateChecksAreActive() || desktopUpdateCheckPromise ||
    desktopUpdateDownloadPromise || desktopUpdateInstallPromise || desktopUpdateState.downloadReady ||
    ['downloading', 'ready', 'installing'].includes(desktopUpdateState.status)) {
    stopAutomaticDesktopUpdateChecks();
    return;
  }
  if (!desktopUpdateNextCheckAt) desktopUpdateNextCheckAt = Date.now() + 1_000;
  const nextCheckAt = new Date(desktopUpdateNextCheckAt).toISOString();
  if (desktopUpdateCheckTimer && desktopUpdateState.nextCheckAt === nextCheckAt) return;
  if (desktopUpdateCheckTimer) clearTimeout(desktopUpdateCheckTimer);
  publishDesktopUpdateState({ nextCheckAt });
  desktopUpdateCheckTimer = setTimeout(() => {
    desktopUpdateCheckTimer = null;
    if (!desktopUpdateChecksAreActive()) return;
    void performDesktopUpdateCheck({ silent: true });
  }, Math.max(500, desktopUpdateNextCheckAt - Date.now()));
  desktopUpdateCheckTimer.unref?.();
}

function startAutomaticDesktopUpdateChecks({ immediate = false } = {}) {
  if (!desktopAutoUpdater || !desktopUpdateChecksAreActive()) {
    stopAutomaticDesktopUpdateChecks();
    return;
  }
  // Coalesce show/restore/load events and avoid a request on every focus change.
  // Preserve failure backoff even if the user repeatedly hides the window.
  if (immediate && desktopUpdateLastAttemptAt && !desktopUpdateCheckFailures &&
    Date.now() - desktopUpdateLastAttemptAt >= DESKTOP_UPDATE_RESUME_INTERVAL_MS) {
    desktopUpdateNextCheckAt = Math.min(desktopUpdateNextCheckAt || Infinity, Date.now() + 2_000);
  }
  scheduleAutomaticDesktopUpdateCheck();
}

function describeDesktopUpdateError(error, operation = 'Update') {
  const detail = String(error?.message || error || 'unknown error').trim();
  const code = String(error?.code || '');
  if (code === 'ERR_ETERX_RELEASE_PENDING') return detail;
  if (/\b(?:429|503)\b|rate.?limit/i.test(detail)) return `${operation} is temporarily unavailable. The release host is busy; EterX will retry later.`;
  if (/ENOSPC|not enough space|disk.*full/i.test(`${code} ${detail}`)) return `${operation} failed: free some disk space and try again.`;
  if (/checksum|sha512|sha256|ERR_CHECKSUM_MISMATCH/i.test(`${code} ${detail}`)) return `${operation} failed: the downloaded package could not be verified. Retry the download.`;
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|network|internet|timed? ?out/i.test(`${code} ${detail}`)) {
    return `${operation} failed: the release host could not be reached. Check the internet connection and try again.`;
  }
  if (/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|ERR_UPDATER_LATEST_VERSION_NOT_FOUND|\b404\b/i.test(`${code} ${detail}`)) {
    return `${operation} could not find a published update on the official release host. EterX will retry automatically.`;
  }
  return `${operation} failed: ${detail}`;
}

function notifyDesktopUpdate(version, ready) {
  const key = `${version}:${ready ? 'ready' : 'available'}`;
  if (desktopUpdateNotifications.has(key)) return;
  desktopUpdateNotifications.set(key, null);
  // The visible app has its own notice. Native notifications help when the
  // window is covered or a requested download finishes in the background.
  if (mainWindow?.isFocused()) return;
  try {
    const { Notification } = require('electron');
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: `EterX ${version} ${ready ? 'is ready' : 'is available'}`,
      body: ready ? 'Open Updates to restart and install.' : 'Open Updates to download the new version.',
    });
    notification.on('click', () => {
      showMainWindow();
      // Keep this request in the snapshot until Settings acknowledges it so a
      // cold or reloading renderer does not lose a notification click.
      publishDesktopUpdateState({ openSettingsRequest: desktopUpdateRevision + 1 });
    });
    desktopUpdateNotifications.set(key, notification);
    notification.show();
  } catch (error) {
    logToFile(`[update] Could not show notification: ${error?.message || error}`);
  }
}

function clearDesktopUpdateDownloadWatchdog() {
  if (desktopUpdateDownloadWatchdog) clearInterval(desktopUpdateDownloadWatchdog);
  desktopUpdateDownloadWatchdog = null;
}

function destroyDesktopWindowsForUpdate() {
  stopAutomaticDesktopUpdateChecks();
  clearBootRetry();
  activeBootId += 1;
  bootInProgress = false;
  mainWindowWantsVisible = false;
  try { computerBar?.dispose(); } catch { }
  computerBar = null;
  try { computerUseOverlay?.dispose(); } catch { }
  computerUseOverlay = null;
  if (backgroundTray && !backgroundTray.isDestroyed()) {
    try { backgroundTray.destroy(); } catch { }
  }
  backgroundTray = null;
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch { }
  }
}

function quitForDesktopRestart(nativeQuit) {
  // Once an external helper accepts the handoff, it owns the relaunch. Keep
  // ordinary close/quit events from racing its final cleanup.
  quitSaving = !nativeQuit;
  if (desktopUpdateInstallWatchdog) clearTimeout(desktopUpdateInstallWatchdog);
  desktopUpdateInstallWatchdog = setTimeout(() => {
    if (!nativeQuit) {
      // The external helper has a 30-second deadline. Saving and runtime
      // shutdown have finished, so a stuck window must not outlive it.
      logToFile('[shutdown] Finishing restart after saving work.');
      app.exit(0);
      return;
    }
    void restoreDesktopRuntimeAfterInstallerFailure(new Error('EterX did not close in time. Close any pending dialogs and try again.'));
  }, nativeQuit ? 45_000 : 8_000);
  setImmediate(async () => {
    try {
      if (nativeQuit) {
        // Squirrel may still decline. Keep the window and its local feed
        // available until before-quit-for-update confirms the handoff.
        if (isQuitting) nativeQuit();
        return;
      }
      destroyDesktopWindowsForUpdate();
      await Promise.race([stopDesktopServices(), delay(4_000)]);
      await Promise.race([desktopLog.flush(), delay(500)]);
      quitFinalized = true;
      quitSaving = false;
      app.quit();
    } catch (error) {
      if (nativeQuit) void restoreDesktopRuntimeAfterInstallerFailure(error);
      else app.exit(0);
    }
  });
}

function restoreDesktopRuntimeAfterInstallerFailure(error) {
  if (desktopUpdateInstallWatchdog) clearTimeout(desktopUpdateInstallWatchdog);
  desktopUpdateInstallWatchdog = null;
  if (desktopUpdateRecoveryPromise) return desktopUpdateRecoveryPromise;
  const restartRuntime = isQuitting && !packagedServer;
  const attempt = desktopUpdatePendingAttempt;
  desktopUpdatePendingAttempt = null;
  isQuitting = false;
  quitSaving = false;
  if (attempt) {
    // A refused handoff never reached the installer. Do not report it as
    // another failed restart or retain paths to discarded staging files.
    try {
      const receipt = desktopUpdateInstallStatePath();
      if (readUpdateInstallAttempt(receipt)?.id === attempt.id) fs.rmSync(receipt, { force: true });
    } catch (receiptError) {
      logToFile(`[update] Could not clear the cancelled handoff: ${receiptError.message}`);
    }
  }
  if (restartRuntime && process.platform === 'darwin' && desktopAutoUpdater.nativeUpdater) {
    desktopAutoUpdater.squirrelDownloadedUpdate = false;
  }
  const downloadedPath = desktopAutoUpdater.downloadedUpdateHelper?.file || desktopAutoUpdater.installerPath;
  const downloadReady = Boolean(downloadedPath && fs.existsSync(downloadedPath));
  logToFile(`[update] Installation failed: ${error?.message || error}`);
  publishDesktopUpdateState({
    status: 'error',
    percent: downloadReady ? 100 : 0,
    bytesPerSecond: 0,
    downloadReady,
    message: downloadReady
      ? describeDesktopUpdateError(error, 'Update installation')
      : 'The downloaded update is no longer on this device. Download it again to continue.',
  });
  desktopUpdateRecoveryPromise = Promise.resolve().then(async () => {
    if (restartRuntime) {
      await startPackagedServer();
      if (savedGatewaySettings?.enabled) {
        void gatewayDaemon?.start?.().catch(err => logToFile(`[update] Could not restart gateway daemon: ${err?.message || err}`));
      }
      if (mainWindow && !mainWindow.isDestroyed()) await bootApp({ retryOnFailure: true });
      else showMainWindow();
    }
    await notifyDesktopResume();
  })
    .catch(recoveryError => logToFile(`[update] Could not restore the app runtime after installer failure: ${recoveryError?.message || recoveryError}`))
    .finally(() => { desktopUpdateRecoveryPromise = null; });
  return desktopUpdateRecoveryPromise;
}

async function requestRendererDurableFlush(timeoutMs = 8000, attempts = 1, options = {}) {
  // Full chat renderers own chats, preferences, and scheduled-task persistence.
  // Auxiliary Settings and Live windows do not register that durability
  // contract and must never block a native update waiting for an ACK they
  // cannot send.
  const { targetWindow, ...flushOptions } = options;
  const windows = (targetWindow ? [targetWindow] : [mainWindow, ...chatWindows])
    .filter(window => window && !window.isDestroyed() && !window.webContents.isDestroyed() &&
      !window.webContents.isCrashed?.() && /^https?:/i.test(window.webContents.getURL()));
  if (windows.length === 0) return Promise.resolve(true);

  const requestWindowFlush = (targetWindow) => {
    const requestId = `flush_${Date.now()}_${++rendererFlushSequence}`;
    return new Promise((resolve) => {
      const sender = targetWindow.webContents;
      const finish = (ok) => {
        clearTimeout(timer);
        pendingRendererFlushes.delete(requestId);
        sender.removeListener('destroyed', interrupted);
        sender.removeListener('render-process-gone', interrupted);
        resolve(ok);
      };
      const interrupted = () => finish(false);
      const timer = setTimeout(() => {
        logToFile(`[shutdown] Renderer durable flush timed out for window ${targetWindow.id}; the caller will decide whether it is safe to continue.`);
        finish(false);
      }, timeoutMs);
      sender.once('destroyed', interrupted);
      sender.once('render-process-gone', interrupted);
      pendingRendererFlushes.set(requestId, { finish, sender });
      try {
        sender.send('desktop-prepare-for-quit', requestId, flushOptions);
      } catch (error) {
        logToFile(`[shutdown] Could not request renderer durable flush: ${error?.message || error}`);
        finish(false);
      }
    });
  };

  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    let saved = true;
    // Each renderer reserves its snapshot timestamp when asked to flush.
    // Serial requests avoid racing two windows' final durable revisions.
    for (const window of windows.filter(window => !window.isDestroyed())) {
      if (!await requestWindowFlush(window)) saved = false;
    }
    if (saved) return true;
    if (attempt < attempts - 1) {
      logToFile(`[shutdown] Renderer durable flush attempt ${attempt + 1}/${attempts} did not confirm every AppData write; retrying while the app remains connected.`);
      await delay(350 * (attempt + 1));
    }
  }
  return false;
}

function desktopBackgroundPolicy() {
  // Settings are saved before daemon reconfiguration finishes. A close during
  // that restart must use the saved choice, not the daemon's previous config.
  // Keep the last successfully saved value in memory so this synchronous
  // close decision does not depend on Electron's async secure-storage API.
  return backgroundPolicy(savedGatewaySettings);
}

async function stopDesktopRunsForClose({ keepScheduled = false, keepChannels = false, stopTerminals = false, resume = false } = {}) {
  // An unexpected server exit clears its URL before Electron receives
  // before-quit. Never send shutdown commands to the default dev port.
  if (app.isPackaged && (!packagedServer || !packagedServerUrl)) return null;
  try {
    const target = new URL('/api/agent/stop', getAppTarget());
    const payload = JSON.stringify({ all: true, confirm: 'STOP_ALL_AGENTS', desktopClose: !resume, desktopResume: resume, keepScheduled, keepChannels, stopTerminals });
    return await new Promise((resolve, reject) => {
      const client = target.protocol === 'https:' ? https : http;
      const request = client.request(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Origin: target.origin },
        signal: AbortSignal.timeout(stopTerminals ? 15_000 : 8_000),
      }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const result = JSON.parse(body);
            if (response.statusCode !== 200 || result.success !== true) throw new Error(result.error || 'Agent shutdown was not acknowledged.');
            resolve(Array.isArray(result.chatIds) ? result.chatIds : []);
          } catch (error) { reject(error); }
        });
      });
      request.on('error', reject);
      request.end(payload);
    });
  } catch (error) {
    logToFile(`[shutdown] Could not confirm the final agent snapshot: ${error?.message || error}`);
    return null;
  }
}

function requestSubscriptionHandoff(action, id, mode) {
  return requestDesktopSubscription('/api/agent/subscription-handoff', { action, id, mode },
    action === 'stop' ? 20_000 : 8_000, 'EterX could not prepare the account change.');
}

function requestDesktopSubscription(route, body, timeout, fallbackMessage) {
  const target = new URL(route, getAppTarget());
  const key = codexBridgeEnvironment?.ETERX_CODEX_BRIDGE_KEY;
  if (!key || !['http:', 'https:'].includes(target.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
    throw new Error('The local subscription runtime is unavailable.');
  }
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    const request = client.request(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
        'x-eterx-subscription-control': key,
      },
      signal: AbortSignal.timeout(timeout),
    }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (response.statusCode !== 200) {
            reject(Object.assign(new Error(result?.error || fallbackMessage), { status: response.statusCode }));
          } else {
            resolve(result);
          }
        } catch {
          reject(Object.assign(new Error(fallbackMessage), { status: response.statusCode }));
        }
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}

const runDesktopTransition = createTransitionQueue();
let desktopAdmissionNeedsResume = IS_DESKTOP_DEVELOPMENT;
let desktopResumeRetry;
let desktopResumeFailures = 0;

function shouldResumeDesktopRuns() {
  const policy = desktopBackgroundPolicy();
  return !isQuitting && (isMainWindowVisible() || chatWindows.size > 0 ||
    (mainClosedToBackground && policy.keepRuntime && (policy.keepActive || remoteAccess.isConfigured())));
}

async function restoreDesktopAdmission() {
  if (!desktopAdmissionNeedsResume || !shouldResumeDesktopRuns()) return;
  clearTimeout(desktopResumeRetry);
  const resumed = await stopDesktopRunsForClose({ resume: true });
  desktopAdmissionNeedsResume = resumed === null;
  if (desktopAdmissionNeedsResume && shouldResumeDesktopRuns()) {
    const backoff = Math.min(30_000, 1000 * 2 ** Math.min(desktopResumeFailures++, 5));
    desktopResumeRetry = setTimeout(() => {
      if (desktopAdmissionNeedsResume && shouldResumeDesktopRuns()) void notifyDesktopResume();
    }, backoff);
    desktopResumeRetry.unref?.();
  } else desktopResumeFailures = 0;
  publishDispatchState();
}

function prepareDesktopClose(background = false, { requireSave = false } = {}) {
  return runDesktopTransition(background ? 'hide' : requireSave ? 'restart' : 'quit', async () => {
    if (background && (!mainClosedToBackground || isQuitting || chatWindows.size)) return true;
    // A paired device can attach to any run after the last window closes,
    // including one with no current viewer. Never interrupt admission or
    // queued work for a configured host when the desktop UI goes away.
    const remoteHost = background && desktopBackgroundPolicy().keepRuntime && await remoteAccess.backgroundEnabled();
    if (background && (!mainClosedToBackground || isQuitting || chatWindows.size)) return true;
    const policy = desktopBackgroundPolicy();
    const closeOptions = {
      keepScheduled: background && policy.keepScheduled,
      keepChannels: background && policy.keepRuntime && savedGatewaySettings.enabled,
      stopTerminals: !background,
    };
    let stoppedChatIds = [];
    if (!background || !(policy.keepActive || (policy.keepRuntime && remoteHost))) {
      // A lost reply can still mean the server has blocked new requests.
      clearTimeout(desktopResumeRetry);
      desktopAdmissionNeedsResume = true;
      stoppedChatIds = await stopDesktopRunsForClose(closeOptions);
      if (requireSave && stoppedChatIds === null) {
        await delay(350);
        stoppedChatIds = await stopDesktopRunsForClose(closeOptions);
        if (stoppedChatIds === null) return false;
      }
      if (background && stoppedChatIds === null && mainClosedToBackground && !isQuitting) {
        // The window can close before the bundled server finishes booting.
        // Re-evaluate the saved policy on retry, including any intervening show.
        const backoff = Math.min(30_000, 1000 * 2 ** Math.min(desktopResumeFailures++, 5));
        desktopResumeRetry = setTimeout(finishHiddenClose, backoff);
        desktopResumeRetry.unref?.();
      } else desktopResumeFailures = 0;
    } else {
      await restoreDesktopAdmission();
    }
    const saved = await requestRendererDurableFlush(requireSave ? 60_000 : 8000, 1, {
      stoppedChatIds: stoppedChatIds ?? [], keepRunning: background,
    });
    if (!saved || !requireSave) return saved;
    // A settings window may still be committing a background preference even
    // after the chat windows have confirmed their snapshots.
    return Promise.race([
      Promise.all([rendererPreferencesWriteChain, pendingBackgroundSave, secureRuntimeSettingsWrites, telegramBotMutation])
        .then(([, backgroundSave]) => backgroundSave?.ok !== false, () => false),
      delay(5_000).then(() => false),
    ]);
  });
}

function notifyDesktopResume() {
  if (isQuitting || desktopRestartPending || desktopUpdateState.status === 'installing') return Promise.resolve();
  startAutomaticDesktopUpdateChecks({ immediate: true });
  return runDesktopTransition('resume', async () => {
    if (isQuitting || desktopRestartPending || desktopUpdateState.status === 'installing') return;
    await restoreDesktopAdmission();
    if (!isQuitting && desktopUpdateState.status !== 'installing' && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('desktop-resume');
    }
  }).catch(error => logToFile(`[shutdown] Could not notify the renderer to resume: ${error?.message || error}`));
}

function finishHiddenClose() {
  if (isQuitting || !mainClosedToBackground || chatWindows.size || pendingBackgroundSave) return;
  if (!desktopBackgroundPolicy().keepRuntime) {
    app.quit();
    return;
  }
  ensureBackgroundTray();
  void prepareDesktopClose(true).catch(error => logToFile(`[shutdown] Background save failed: ${error?.message || error}`));
}

function closeMainWindow(event) {
  if (quitSaving) return event.preventDefault();
  if (isQuitting) return;
  event.preventDefault();
  if (mainClosedToBackground) return;
  mainClosedToBackground = true;
  mainWindowWantsVisible = false;
  // The primary renderer owns the scheduler and channel dispatch. Keep it
  // mounted until the last detached chat closes, then apply the saved choice.
  if (chatWindows.size || pendingBackgroundSave || desktopBackgroundPolicy().keepRuntime) mainWindow.hide();
  if (chatWindows.size) {
    const targetWindow = mainWindow;
    void runDesktopTransition('hide-main', () => requestRendererDurableFlush(15000, 2, { targetWindow }))
      .catch(error => logToFile(`[shutdown] Main window save failed: ${error?.message || error}`));
    return;
  }
  finishHiddenClose();
}

function getRunningMacApplicationBundle() {
  if (process.platform !== 'darwin') return null;
  const executable = app.getPath('exe');
  const bundle = path.resolve(path.dirname(executable), '..', '..');
  return bundle.endsWith('.app') ? bundle : null;
}

// Electron does not provide Chromium's browser context menu automatically.
// Keep editing and selection actions native so right-click behaves like the
// host operating system in every renderer (including the Settings window).
function attachNativeContextMenu(targetWindow) {
  if (!targetWindow?.webContents) return;

  targetWindow.webContents.on('context-menu', (event, params) => {
    const menuTemplate = [];
    const hasSelection = Boolean(params?.selectionText && params.selectionText.trim());

    if (params?.isEditable) {
      menuTemplate.push(
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { role: 'selectAll' },
      );
    } else if (hasSelection) {
      menuTemplate.push(
        { role: 'copy' },
        { type: 'separator' },
        { role: 'selectAll' },
      );
    }

    if (params?.hasImageContents && params?.mediaType === 'image') {
      if (menuTemplate.length > 0) menuTemplate.push({ type: 'separator' });
      menuTemplate.push({
        label: 'Copy Image',
        click: () => { targetWindow.webContents.copyImageAt(params.x, params.y); },
      });
    } else if (params?.mediaType === 'video' && typeof targetWindow.webContents.copyVideoFrameAt === 'function') {
      if (menuTemplate.length > 0) menuTemplate.push({ type: 'separator' });
      menuTemplate.push({
        label: 'Copy Video Frame',
        click: () => { targetWindow.webContents.copyVideoFrameAt(params.x, params.y); },
      });
    }

    if (params?.linkURL && /^https?:\/\//i.test(params.linkURL)) {
      if (menuTemplate.length > 0) menuTemplate.push({ type: 'separator' });
      menuTemplate.push({
        label: 'Copy Link Address',
        click: () => { clipboard.writeText(params.linkURL); },
      });
      menuTemplate.push({
        label: 'Open Link in Browser',
        click: () => { void shell.openExternal(params.linkURL); },
      });
    }

    if (menuTemplate.length === 0) return;
    event.preventDefault();
    Menu.buildFromTemplate(menuTemplate).popup({ window: targetWindow });
  });
}

function configureApplicationMenu() {
  // Keep the custom frameless chrome on Windows/Linux. macOS still needs the
  // native application/Edit/Window menus for standard services and editing
  // behavior such as Cmd+C/Cmd+V in every WebContents.
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu', submenu: [{ role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ]));
}

ipcMain.on('desktop-durable-flush-complete', (event, requestId, ok) => {
  const pending = pendingRendererFlushes.get(String(requestId || ''));
  if (!pending || event.sender !== pending.sender) return;
  pending.finish(ok === true);
});

function isMainWindowVisible() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
}

function canRefreshModelCatalogs() {
  return !isQuitting && electronNet.isOnline() && (performance.now() < remoteCatalogDemandUntil || isMainWindowVisible() ||
    [...chatWindows].some(window => !window.isDestroyed() && window.isVisible() && !window.isMinimized()));
}

let lastPublishedMainWindowVisibility;
let lastDispatchState;
function desktopDispatchState(sender) {
  const owner = sender === mainWindow?.webContents;
  const foreground = isMainWindowVisible() || [...chatWindows].some(window =>
    !window.isDestroyed() && window.isVisible() && !window.isMinimized());
  return {
    owner, canSchedule: owner && ((foreground && !desktopAdmissionNeedsResume) || desktopBackgroundPolicy().keepScheduled),
    runtimeEvents: Boolean(app.isPackaged && packagedServer),
  };
}

function publishDispatchState() {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  const state = desktopDispatchState(mainWindow.webContents);
  if (state.canSchedule === lastDispatchState) return;
  lastDispatchState = state.canSchedule;
  mainWindow.webContents.send('desktop-dispatch-changed', state);
}

ipcMain.handle('desktop-dispatch-get', event => desktopDispatchState(event.sender));

function publishMainWindowVisibility() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  publishDispatchState();
  const visible = isMainWindowVisible();
  if (visible === lastPublishedMainWindowVisibility) return;
  lastPublishedMainWindowVisibility = visible;
  mainWindow.webContents.send('desktop-window-visibility-changed', visible);
  if (visible) chatGptSubscription?.refreshModelsIfDue();
}

ipcMain.handle('desktop-window-visibility-get', (event) => {
  const target = BrowserWindow.fromWebContents(event.sender);
  if (!target || (target !== mainWindow && target !== petWindow && !chatWindows.has(target)) || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Window visibility access denied');
  }
  return !target.isDestroyed() && target.isVisible() && !target.isMinimized();
});

async function performDesktopUpdateCheck({ silent = false } = {}) {
  if (isQuitting || !app.isPackaged || !desktopAutoUpdater || !DESKTOP_UPDATES_SUPPORTED) return desktopUpdateState;
  if (desktopUpdateCheckPromise) {
    if (!silent) {
      desktopUpdateCheckSilent = false;
      if (!desktopUpdateState.availableVersion) publishDesktopUpdateState({ status: 'checking', message: 'Checking for updates...' });
    }
    return desktopUpdateCheckPromise;
  }
  if (desktopUpdateState.status === 'downloading' ||
    desktopUpdateState.status === 'ready' ||
    desktopUpdateState.status === 'installing' ||
    desktopUpdateState.downloadReady || desktopUpdateDownloadPromise || desktopUpdateInstallPromise) {
    return desktopUpdateState;
  }

  stopAutomaticDesktopUpdateChecks();
  desktopUpdateCheckSilent = silent;
  desktopUpdateLastAttemptAt = Date.now();
  publishDesktopUpdateState({
    checking: true,
    checkError: null,
    checkErrorVisible: false,
    lastCheckAttemptAt: new Date(desktopUpdateLastAttemptAt).toISOString(),
    ...(!silent && !desktopUpdateState.availableVersion ? { status: 'checking', message: 'Checking for updates...' } : {}),
  });
  desktopUpdateCheckPromise = Promise.resolve().then(async () => {
    try {
      const result = await desktopAutoUpdater.checkForUpdates();
      if (!result?.updateInfo?.version || typeof result.isUpdateAvailable !== 'boolean') {
        throw new Error('The release host did not return an update result. Try again shortly.');
      }
      desktopUpdateCheckFailures = 0;
      desktopUpdateNextCheckAt = Date.now() + DESKTOP_UPDATE_CHECK_INTERVAL_MS;
      publishDesktopUpdateState({ lastCheckedAt: new Date().toISOString(), checkError: null, checkErrorVisible: false });
    } catch (error) {
      desktopUpdateCheckFailures += 1;
      const retryMinutes = [1, 2, 5, 10, 30][Math.min(desktopUpdateCheckFailures - 1, 4)];
      desktopUpdateNextCheckAt = Date.now() + retryMinutes * 60_000;
      const message = describeDesktopUpdateError(error, 'Update check');
      logToFile(`[update] ${message}`);
      // Background failures stay quiet. A manual request must explain why it
      // failed, while retaining any previously discovered, usable release.
      publishDesktopUpdateState({
        checkError: message,
        checkErrorVisible: !desktopUpdateCheckSilent,
        ...(!desktopUpdateState.availableVersion ? {
          status: desktopUpdateCheckSilent ? 'idle' : error?.code === 'ERR_ETERX_RELEASE_PENDING' ? 'pending' : 'error',
          message: desktopUpdateCheckSilent ? '' : message,
        } : {}),
      });
    } finally {
      desktopUpdateCheckSilent = false;
      publishDesktopUpdateState({ checking: false });
      desktopUpdateCheckPromise = null;
      scheduleAutomaticDesktopUpdateCheck();
    }
    return desktopUpdateState;
  });
  return desktopUpdateCheckPromise;
}

function initializeDesktopUpdates() {
  if (!app.isPackaged) return publishDesktopUpdateState();
  if (!DESKTOP_UPDATES_SUPPORTED) {
    return publishDesktopUpdateState({
      status: 'unsupported',
      supported: false,
      message: 'In-app updates require the official Linux AppImage package.',
    });
  }
  try {
    desktopUpdateViewedVersion = readDesktopUpdateViewedVersion();
    let updaterEntry;
    try {
      updaterEntry = require.resolve('electron-updater');
    } catch {
      // The desktop server runtime already contains the production dependency
      // graph. Keeping the updater there avoids duplicating a second large
      // node_modules tree inside app.asar.
      const dependencyModuleRoot = getPackagedDependencyModuleRoot();
      if (dependencyModuleRoot) {
        process.env.NODE_PATH = [dependencyModuleRoot, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
        require('module').Module._initPaths();
      }
      const bundledUpdater = dependencyModuleRoot
        ? path.join(dependencyModuleRoot, 'electron-updater')
        : path.join(app.getAppPath(), 'runtime', 'modules', 'electron-updater');
      updaterEntry = require.resolve(bundledUpdater);
    }
    ({ autoUpdater: desktopAutoUpdater } = require(updaterEntry));
    const updaterRequire = require('module').createRequire(updaterEntry);
    ({ CancellationToken: DesktopUpdateCancellationToken } = updaterRequire('builder-util-runtime'));
    desktopUpdateSemver = updaterRequire('semver');
    const { createDesktopUpdateProvider } = require('./update-provider');
    desktopAutoUpdater.setFeedURL({
      provider: 'custom',
      updateProvider: createDesktopUpdateProvider(updaterEntry),
      owner: 'harshilsoni5666',
      repo: 'EterX-Agent',
    });
    desktopAutoUpdater.autoDownload = false;
    desktopAutoUpdater.autoInstallOnAppQuit = false;
    desktopAutoUpdater.autoRunAppAfterInstall = true;
    desktopAutoUpdater.disableWebInstaller = true;
    // electron-updater >=7 exposes the more explicit install-event setting;
    // keep it manual when present while retaining the v6 compatibility flag.
    if ('autoInstallEvent' in desktopAutoUpdater) {
      desktopAutoUpdater.autoInstallEvent = 'manual';
    }
    desktopAutoUpdater.allowDowngrade = false;
    desktopAutoUpdater.allowPrerelease = false;
    desktopAutoUpdater.fullChangelog = true;
    desktopAutoUpdater.logger = {
      info: (message) => logToFile(`[update:client] ${String(message ?? '')}`),
      warn: (message) => logToFile(`[update:client:warn] ${String(message ?? '')}`),
      error: (message) => logToFile(`[update:client:error] ${String(message ?? '')}`),
      // The differential planner can emit thousands of duplicate-block
      // messages. Avoid a synchronous disk write for each block in production.
      debug: process.env.ETERX_UPDATE_DEBUG === '1'
        ? (message) => logToFile(`[update:client:debug] ${String(message ?? '')}`)
        : undefined,
    };
    const { enhanceUpdaterDownloadPipeline } = require('./update-http-executor');
    enhanceUpdaterDownloadPipeline(desktopAutoUpdater, {
      updaterRequire,
      logger: desktopAutoUpdater.logger,
    });

    desktopAutoUpdater.on('checking-for-update', () => {
      if (desktopUpdateCheckSilent || desktopUpdateState.availableVersion) return;
      publishDesktopUpdateState({
        status: 'checking',
        availableVersion: null,
        percent: 0,
        transferred: 0,
        total: 0,
        bytesPerSecond: 0,
        downloadReady: false,
        releaseName: null,
        releaseDate: null,
        releaseNotes: bundledReleaseNotes,
        message: 'Checking GitHub Releases for a newer EterX version...',
      });
    });
    desktopAutoUpdater.on('update-available', (info) => {
      if (desktopUpdateCheckSilent && desktopUpdateState.status === 'error' && desktopUpdateState.availableVersion === info.version) {
        // Keep the download retry message while still looking for newer releases.
        publishDesktopUpdateState({ ...desktopUpdateInfoPatch(info), lastCheckedAt: new Date().toISOString() });
        return;
      }
      publishDesktopUpdateState({
      status: 'available',
      ...desktopUpdateInfoPatch(info),
      updateAvailableUnread: info.version !== desktopUpdateViewedVersion,
      percent: 0,
      transferred: 0,
      total: Number(info?.files?.[0]?.size) || 0,
      bytesPerSecond: 0,
      downloadReady: false,
      message: `EterX ${info.version} is available`,
      lastCheckedAt: new Date().toISOString(),
      });
      if (info.version !== desktopUpdateViewedVersion) notifyDesktopUpdate(info.version, false);
    });
    desktopAutoUpdater.on('update-not-available', () => publishDesktopUpdateState({
      status: 'current',
      availableVersion: null,
      updateAvailableUnread: false,
      percent: 100,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
      downloadReady: false,
      releaseName: null,
      releaseDate: null,
      releaseNotes: bundledReleaseNotes,
      releasePage: DESKTOP_UPDATE_RELEASE_PAGE,
      message: 'EterX is up to date',
      lastCheckedAt: new Date().toISOString(),
    }));
    desktopAutoUpdater.on('download-progress', (progress) => {
      if (!desktopUpdateDownloadCancellation || desktopUpdateDownloadCancellation.cancelled ||
          desktopUpdateState.status !== 'downloading') return;
      desktopUpdateDownloadActivityAt = Date.now();
      const rawPercent = Number(progress?.percent);
      const percent = Math.max(0, Math.min(100, Number.isFinite(rawPercent) ? rawPercent : 0));
      const transferred = Math.max(0, Number(progress?.transferred) || 0);
      const total = Math.max(0, Number(progress?.total) || 0) || desktopUpdateState.total || 0;
      const bytesPerSecond = Math.max(0, Number(progress?.bytesPerSecond) || 0);
      publishDesktopUpdateState({
        status: 'downloading',
        percent,
        transferred,
        total,
        bytesPerSecond,
        downloadReady: false,
        message: percent >= 100
          ? 'Download complete. Verifying the update package...'
          : transferred > 0
            ? `Downloading update - ${Math.round(percent)}%`
            : `Connecting to release server${desktopUpdateState.availableVersion ? ` for EterX ${desktopUpdateState.availableVersion}` : ''}...`,
      });
    });
    desktopAutoUpdater.on('update-downloaded', (info) => {
      if (!desktopUpdateDownloadPromise || desktopUpdateState.availableVersion !== info.version) return;
      clearDesktopUpdateDownloadWatchdog();
      publishDesktopUpdateState({
        status: 'ready',
        ...desktopUpdateInfoPatch(info),
        percent: 100,
        transferred: desktopUpdateState.total || desktopUpdateState.transferred,
        bytesPerSecond: 0,
        downloadReady: true,
        message: `EterX ${info.version} is ready - restart when convenient`,
      });
      notifyDesktopUpdate(info.version, true);
    });
    desktopAutoUpdater.on('error', (error) => {
      const nativeHandoff = process.platform === 'darwin' && desktopUpdatePendingAttempt && !desktopUpdatePendingAttempt.macBundle;
      if (desktopUpdateCheckPromise || desktopUpdateDownloadPromise || (desktopUpdateInstallPromise && !isQuitting) ||
          (isQuitting && !nativeHandoff)) {
        // The owning operation publishes errors. A late updater event cannot
        // cancel shutdown after an external helper accepted the handoff.
        logToFile(`[update] ${error?.message || error}`);
        return;
      }
      // A late native-installer error must remain visible without discarding
      // the already verified package, so the user can retry installation.
      const installerFailed = desktopUpdateState.status === 'installing';
      if (desktopUpdateState.downloadReady) {
        if (installerFailed) {
          restoreDesktopRuntimeAfterInstallerFailure(error);
          return;
        }
        publishDesktopUpdateState({
          status: 'error',
          percent: 100,
          bytesPerSecond: 0,
          downloadReady: true,
          message: describeDesktopUpdateError(error, desktopUpdateState.status === 'installing' ? 'Update installation' : 'Update'),
        });
        return;
      }
      const operation = desktopUpdateState.status === 'checking'
        ? 'Update check'
        : desktopUpdateState.status === 'downloading'
          ? 'Update download'
          : 'Update';
      publishDesktopUpdateState({
        status: 'error',
        bytesPerSecond: 0,
        message: describeDesktopUpdateError(error, operation),
      });
    });

    desktopAutoUpdater.nativeUpdater?.on?.('before-quit-for-update', () => {
      if (!isQuitting || !desktopUpdatePendingAttempt || desktopUpdatePendingAttempt.macBundle) return;
      destroyDesktopWindowsForUpdate();
    });

    publishDesktopUpdateState({
      status: 'idle',
      supported: true,
      automaticChecks: true,
      manualInstall: true,
      message: 'EterX will check for updates shortly.',
    });
    startAutomaticDesktopUpdateChecks();

  } catch (error) {
    desktopAutoUpdater = null;
    publishDesktopUpdateState({ status: 'error', supported: false, automaticChecks: false, message: describeDesktopUpdateError(error, 'Updater initialization') });
  }
  return desktopUpdateState;
}

function normalizeNativeTheme(theme) {
  return theme === 'light' ? 'light' : 'dark';
}

function nativeThemePath() {
  return path.join(getEterxSettingsRoot(), NATIVE_THEME_FILE);
}

function getSplashIconUrl() {
  try {
    return fs.existsSync(APP_ICON_PNG) ? pathToFileURL(APP_ICON_PNG).href : '';
  } catch {
    return '';
  }
}

function secureRuntimeSettingsPath() {
  return path.join(getEterxSettingsRoot(), SECURE_RUNTIME_SETTINGS_FILE);
}

function getLinuxStorageBackend() {
  if (process.platform !== 'linux') return null;
  try {
    return typeof safeStorage.getSelectedStorageBackend === 'function'
      ? safeStorage.getSelectedStorageBackend()
      : null;
  } catch {
    return 'unknown';
  }
}

let secureStorageProbe;
function secureStorageAvailable() {
  // Coalesce overlapping keychain requests. A later call still observes an
  // unlock or backend change, including after sleep on Linux.
  return secureStorageProbe ??= Promise.resolve()
    .then(() => safeStorage.isAsyncEncryptionAvailable())
    .catch(() => false)
    .finally(() => { secureStorageProbe = undefined; });
}

function replaceFileWithRetrySync(temporary, target) {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw Object.assign(new Error('Refusing to overwrite a symlinked encrypted file.'), { code: 'ELOOP' });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(temporary, target);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(target, 0o600); } catch { }
      }
      return;
    } catch (error) {
      lastError = error;
      if (!['EACCES', 'EBUSY', 'EPERM', 'EAGAIN'].includes(error?.code) || attempt >= 3) throw error;
      const delayMs = 80 * (attempt + 1);
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      } catch {
        const waitUntil = Date.now() + delayMs;
        while (Date.now() < waitUntil) { /* fallback backoff for transient Windows AV locks */ }
      }
    }
  }
  throw lastError || new Error('Could not atomically replace encrypted file.');
}

function writeBufferAtomicallySync(target, buffer) {
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    replaceFileWithRetrySync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { }
    throw error;
  }
}

function normalizeSecureRuntimeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const apiKeys = {};
  const liveApiKeys = {};
  const modelApiKeys = {};
  const modelOverrides = {};
  const baseURLs = {};
  const hasSearchSettings = source.search && typeof source.search === 'object' && !Array.isArray(source.search);
  const hasImageSettings = source.image && typeof source.image === 'object' && !Array.isArray(source.image);
  const hasVideoSettings = source.video && typeof source.video === 'object' && !Array.isArray(source.video);
  const search = hasSearchSettings ? {
    enabled: source.search.enabled !== false,
    preferModelSearch: source.search.preferModelSearch !== false,
    xaiModel: typeof source.search.xaiModel === 'string' ? source.search.xaiModel.trim().slice(0, 160) : 'grok-4.6',
    provider: SECURE_RUNTIME_SEARCH_PROVIDERS.has(String(source.search.provider || '').trim()) ? String(source.search.provider).trim() : 'tavily',
    fallbackProviders: Array.from(new Set((Array.isArray(source.search.fallbackProviders) ? source.search.fallbackProviders : [])
      .map((provider) => String(provider || '').trim())
      .filter((provider) => SECURE_RUNTIME_SEARCH_PROVIDERS.has(provider)))),
    enabledServices: {},
    apiKeys: {},
    baseURLs: {},
  } : undefined;
  const image = hasImageSettings ? {
    enabled: source.image.enabled !== false,
    provider: SECURE_RUNTIME_IMAGE_PROVIDERS.has(String(source.image.provider || '').trim()) ? String(source.image.provider).trim() : 'freepik',
    fallbackProviders: Array.from(new Set((Array.isArray(source.image.fallbackProviders) ? source.image.fallbackProviders : [])
      .map((provider) => String(provider || '').trim())
      .filter((provider) => SECURE_RUNTIME_IMAGE_PROVIDERS.has(provider)))),
    modelByProvider: {},
    apiKeys: {},
    baseURLs: {},
  } : undefined;
  const video = hasVideoSettings ? {
    enabled: source.video.enabled !== false,
    provider: SECURE_RUNTIME_VIDEO_PROVIDERS.has(String(source.video.provider || '').trim()) ? String(source.video.provider).trim() : 'google',
    fallbackProviders: Array.from(new Set((Array.isArray(source.video.fallbackProviders) ? source.video.fallbackProviders : [])
      .map((provider) => String(provider || '').trim())
      .filter((provider) => SECURE_RUNTIME_VIDEO_PROVIDERS.has(provider)))),
    modelByProvider: {},
    apiKeys: {},
    baseURLs: {},
  } : undefined;

  for (const [provider, value] of Object.entries(source.apiKeys || {})) {
    if (!SECURE_RUNTIME_SETTINGS_PROVIDERS.has(provider) || typeof value !== 'string') continue;
    const key = value.trim();
    if (key && key.length <= 40_000) apiKeys[provider] = key;
  }

  for (const [modelKey, value] of Object.entries(source.modelApiKeys || {})) {
    // Renderer model keys use the canonical `provider:encodedModelId` form.
    // The model id is URI-encoded, so the first colon is an unambiguous
    // provider separator and must remain consistent with modelEntryKey().
    const provider = String(modelKey || '').split(':', 1)[0];
    if (!SECURE_RUNTIME_SETTINGS_PROVIDERS.has(provider) || typeof value !== 'string') continue;
    const key = value.trim();
    if (key && key.length <= 40_000) modelApiKeys[modelKey] = key;
  }

  for (const [provider, value] of Object.entries(source.modelOverrides || {})) {
    if (!SECURE_RUNTIME_MODEL_PROVIDERS.has(provider) || typeof value !== 'string') continue;
    const model = value.trim();
    if (model && model.length <= 220 && !/[\r\n\t]/.test(model)) modelOverrides[provider] = model;
  }

  for (const [provider, value] of Object.entries(source.liveApiKeys || {})) {
    if (!SECURE_RUNTIME_SETTINGS_PROVIDERS.has(provider) || typeof value !== 'string') continue;
    const key = value.trim();
    if (key && key.length <= 40_000) liveApiKeys[provider] = key;
  }

  for (const [provider, value] of Object.entries(source.baseURLs || {})) {
    if (!SECURE_RUNTIME_SETTINGS_PROVIDERS.has(provider) || typeof value !== 'string') continue;
    const baseURL = value.trim().replace(/\/+$/, '');
    if (baseURL && baseURL.length <= 2048 && !/[\r\n\t]/.test(baseURL)) baseURLs[provider] = baseURL;
  }

  if (search) {
    for (const [provider, value] of Object.entries(source.search.enabledServices || {})) {
      if (!SECURE_RUNTIME_SEARCH_PROVIDERS.has(provider) || !Array.isArray(value)) continue;
      search.enabledServices[provider] = Array.from(new Set(value
        .map((service) => String(service || '').trim())
        .filter((service) => SECURE_RUNTIME_SEARCH_SERVICES.has(service))));
    }
    for (const [provider, value] of Object.entries(source.search.apiKeys || {})) {
      if (!SECURE_RUNTIME_SEARCH_PROVIDERS.has(provider)) continue;
      const values = (Array.isArray(value) ? value : [value])
        .flatMap((item) => typeof item === 'string' ? item.split(/[\n,]/) : [])
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 3);
      if (values.length > 0) search.apiKeys[provider] = Array.from(new Set(values));
    }
    for (const [provider, value] of Object.entries(source.search.baseURLs || {})) {
      if (!SECURE_RUNTIME_SEARCH_PROVIDERS.has(provider) || typeof value !== 'string') continue;
      const baseURL = value.trim().replace(/\/+$/, '');
      if (baseURL && baseURL.length <= 2048 && !/[\r\n\t]/.test(baseURL)) search.baseURLs[provider] = baseURL;
    }
  }

  if (image) {
    for (const [provider, value] of Object.entries(source.image.modelByProvider || {})) {
      if (!SECURE_RUNTIME_IMAGE_PROVIDERS.has(provider) || typeof value !== 'string') continue;
      const model = value.trim();
      if (model && model.length <= 220 && !/[\r\n\t]/.test(model)) image.modelByProvider[provider] = model;
    }
    for (const [provider, value] of Object.entries(source.image.apiKeys || {})) {
      if (!SECURE_RUNTIME_IMAGE_PROVIDERS.has(provider)) continue;
      const values = (Array.isArray(value) ? value : [value])
        .flatMap((item) => typeof item === 'string' ? item.split(/[\n,]/) : [])
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 3);
      if (values.length > 0) image.apiKeys[provider] = Array.from(new Set(values));
    }
    for (const [provider, value] of Object.entries(source.image.baseURLs || {})) {
      if (!SECURE_RUNTIME_IMAGE_PROVIDERS.has(provider) || typeof value !== 'string') continue;
      const baseURL = value.trim().replace(/\/+$/, '');
      if (baseURL && baseURL.length <= 2048 && !/[\r\n\t]/.test(baseURL)) image.baseURLs[provider] = baseURL;
    }
  }

  if (video) {
    for (const [provider, value] of Object.entries(source.video.modelByProvider || {})) {
      if (!SECURE_RUNTIME_VIDEO_PROVIDERS.has(provider) || typeof value !== 'string') continue;
      const model = value.trim();
      if (model && model.length <= 240 && !/[\r\n\t]/.test(model)) video.modelByProvider[provider] = model;
    }
    for (const [provider, value] of Object.entries(source.video.apiKeys || {})) {
      if (!SECURE_RUNTIME_VIDEO_PROVIDERS.has(provider)) continue;
      const values = (Array.isArray(value) ? value : [value])
        .flatMap((item) => typeof item === 'string' ? item.split(/[\n,]/) : [])
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 3);
      if (values.length > 0) video.apiKeys[provider] = Array.from(new Set(values));
    }
    for (const [provider, value] of Object.entries(source.video.baseURLs || {})) {
      if (!SECURE_RUNTIME_VIDEO_PROVIDERS.has(provider) || typeof value !== 'string') continue;
      const baseURL = value.trim().replace(/\/+$/, '');
      if (baseURL && baseURL.length <= 2048 && !/[\r\n\t]/.test(baseURL)) video.baseURLs[provider] = baseURL;
    }
  }

  return { apiKeys, liveApiKeys, modelApiKeys, modelOverrides, baseURLs, ...(search ? { search } : {}), ...(image ? { image } : {}), ...(video ? { video } : {}) };
}

let secureRuntimeSettingsWrites = Promise.resolve();

function queueSecureRuntimeSettingsMutation(operation) {
  const write = secureRuntimeSettingsWrites.then(operation, operation);
  secureRuntimeSettingsWrites = write.then(() => undefined, () => undefined);
  return write;
}

async function readSecureRuntimeSettings() {
  if (!await secureStorageAvailable()) return { available: false, apiKeys: {}, liveApiKeys: {}, modelApiKeys: {}, modelOverrides: {}, baseURLs: {}, image: undefined, video: undefined };

  for (const source of [secureRuntimeSettingsPath(), `${secureRuntimeSettingsPath()}.backup`]) {
    try {
      if (!fs.existsSync(source)) continue;
      const encrypted = fs.readFileSync(source);
      const { result: decoded, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted);
      const normalized = normalizeSecureRuntimeSettings(JSON.parse(decoded));
      if (shouldReEncrypt && source === secureRuntimeSettingsPath()) {
        try {
          writeBufferAtomicallySync(source, await safeStorage.encryptStringAsync(JSON.stringify(normalized)));
        } catch (error) {
          console.warn('[EterX] Could not re-encrypt runtime settings:', error?.message || error);
        }
      }
      return { available: true, ...normalized };
    } catch { }
  }
  return { available: true, apiKeys: {}, liveApiKeys: {}, modelApiKeys: {}, modelOverrides: {}, baseURLs: {}, image: undefined, video: undefined };
}

async function writeSecureRuntimeSettings(raw) {
  if (!await secureStorageAvailable()) {
    return { ok: false, available: false, error: 'OS secure storage is unavailable.' };
  }

  const settings = normalizeSecureRuntimeSettings(raw);
  const serialized = JSON.stringify(settings);
  const target = secureRuntimeSettingsPath();
  const temporary = `${target}.tmp-${process.pid}`;

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temporary, await safeStorage.encryptStringAsync(serialized), { mode: 0o600 });
    if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.backup`);
    let replaced = false;
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        // NSIS installs and Windows security scanners can briefly hold the
        // previous encrypted file. Retry the replace before reporting a save
        // failure to the renderer's update flush.
        fs.renameSync(temporary, target);
        replaced = true;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
    if (!replaced) throw lastError || new Error('Could not atomically replace secure settings.');
    return { ok: true, available: true, ...settings };
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { }
    return { ok: false, available: true, error: error?.message || 'Failed to save secure settings.' };
  }
}

function clearSecureRuntimeSettings() {
  try {
    fs.rmSync(secureRuntimeSettingsPath(), { force: true });
    fs.rmSync(`${secureRuntimeSettingsPath()}.backup`, { force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || 'Failed to clear secure settings.' };
  }
}

async function connectorStoreSecret() {
  const target = path.join(getEterxSettingsRoot(), 'eterx-connector-secret.bin');
  if (!await secureStorageAvailable()) return '';
  try {
    if (fs.existsSync(target)) {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(fs.readFileSync(target));
      if (shouldReEncrypt && result) {
        try {
          writeBufferAtomicallySync(target, await safeStorage.encryptStringAsync(result));
        } catch (error) {
          console.warn('[EterX] Could not re-encrypt connector secret:', error?.message || error);
        }
      }
      return result;
    }
    const secret = crypto.randomBytes(32).toString('hex');
    writeBufferAtomicallySync(target, await safeStorage.encryptStringAsync(secret));
    return secret;
  } catch (error) {
    console.warn('[EterX] Connector secret unavailable:', error?.message || error);
    return '';
  }
}

function secureGatewaySettingsPath() {
  return path.join(getEterxSettingsRoot(), SECURE_GATEWAY_SETTINGS_FILE);
}

function fallbackGatewayKey() {
  const target = path.join(getEterxSettingsRoot(), FALLBACK_GATEWAY_KEY_FILE);
  try {
    if (fs.existsSync(target)) {
      const key = fs.readFileSync(target);
      if (key.length === 32) return key;
    }
    const key = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, key, { mode: 0o600 });
    return key;
  } catch {
    return crypto.createHash('sha256').update(`${getEterxDataRoot()}:eterx-gateway-fallback`).digest();
  }
}

function fallbackGatewaySettingsPath() {
  return path.join(getEterxSettingsRoot(), FALLBACK_GATEWAY_SETTINGS_FILE);
}

function encryptFallbackGatewaySettings(settings) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', fallbackGatewayKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(settings), 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}

function decryptFallbackGatewaySettings(raw) {
  const envelope = JSON.parse(raw);
  const decipher = crypto.createDecipheriv('aes-256-gcm', fallbackGatewayKey(), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8'));
}

async function readGatewaySettings() {
  if (await secureStorageAvailable()) {
    for (const source of [secureGatewaySettingsPath(), `${secureGatewaySettingsPath()}.backup`]) {
      try {
        if (!fs.existsSync(source)) continue;
        const encrypted = fs.readFileSync(source);
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted);
        savedGatewaySettings = normalizeGatewayConfig(JSON.parse(result));
        if (shouldReEncrypt && source === secureGatewaySettingsPath()) {
          try {
            writeBufferAtomicallySync(source, await safeStorage.encryptStringAsync(JSON.stringify(savedGatewaySettings)));
          } catch (error) {
            console.warn('[EterX] Could not re-encrypt gateway settings:', error?.message || error);
          }
        }
        return savedGatewaySettings;
      } catch { }
    }
  }
  for (const source of [fallbackGatewaySettingsPath(), `${fallbackGatewaySettingsPath()}.backup`]) {
    try {
      if (fs.existsSync(source)) {
        savedGatewaySettings = normalizeGatewayConfig(decryptFallbackGatewaySettings(fs.readFileSync(source, 'utf8')));
        return savedGatewaySettings;
      }
    } catch { }
  }
  savedGatewaySettings = normalizeGatewayConfig(DEFAULT_GATEWAY_CONFIG);
  return savedGatewaySettings;
}

async function writeGatewaySettings(raw) {
  const settings = normalizeGatewayConfig(raw);
  const useSecureStorage = await secureStorageAvailable();
  const target = useSecureStorage ? secureGatewaySettingsPath() : fallbackGatewaySettingsPath();
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const serialized = JSON.stringify(settings);
    const encrypted = useSecureStorage ? await safeStorage.encryptStringAsync(serialized) : encryptFallbackGatewaySettings(settings);
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, encrypted);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.backup`);
    replaceFileWithRetrySync(temporary, target);
    const previous = desktopBackgroundPolicy();
    savedGatewaySettings = settings;
    const current = desktopBackgroundPolicy();
    if (Object.keys(current).some(key => current[key] !== previous[key])) {
      if (current.keepRuntime) ensureBackgroundTray();
      else if (backgroundTray) {
        try { backgroundTray.destroy(); } catch { }
        backgroundTray = null;
      }
      publishGatewayEvent('desktop-background-changed', current);
      publishDispatchState();
    }
    return { ok: true, settings };
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { }
    return { ok: false, error: error?.message || 'Failed to save gateway settings.' };
  }
}

function publishGatewayEvent(channel, payload) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    try { window.webContents.send(channel, payload); } catch { /* A closing renderer no longer needs this event. */ }
  }
}

function showMainWindow() {
  if (isQuitting) return;
  foregroundRequested = true;
  if (!desktopWindowReady) return;
  mainClosedToBackground = false;
  if (process.platform === 'darwin' && app.dock && typeof app.dock.show === 'function') {
    app.dock.show();
  }
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  mainWindowWantsVisible = true;
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show();
  mainWindow?.focus();
}

function ensureBackgroundTray() {
  if (backgroundTray || !desktopBackgroundPolicy().keepRuntime) return;
  try {
    backgroundTray = new Tray(getSystemIconPath());
    backgroundTray.setToolTip('EterX background companion');
    backgroundTray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open EterX', click: showMainWindow },
      { label: 'Gateway status', enabled: false },
      { type: 'separator' },
      { label: 'Quit EterX', click: () => app.quit() },
    ]));
    backgroundTray.on('double-click', showMainWindow);
  } catch (error) {
    console.warn('[EterX] Could not create background tray:', error?.message || error);
  }
}

function setGatewayLaunchAtLogin(enabled) {
  // Local testing must never add, remove, or replace the installed app's
  // operating-system startup registration.
  if (IS_DESKTOP_DEVELOPMENT) return { ok: true, development: true };
  if (process.platform === 'linux') {
    // Respect XDG_CONFIG_HOME (used by many Linux desktop environments and
    // portable installations) instead of always writing to ~/.config.
    const configured = String(process.env.XDG_CONFIG_HOME || '').trim();
    const configHome = path.isAbsolute(configured) ? configured : path.join(app.getPath('home'), '.config');
    const directory = path.join(configHome, 'autostart');
    const target = path.join(directory, 'eterx-background.desktop');
    try {
      if (!enabled) {
        fs.rmSync(target, { force: true });
        return { ok: true };
      }
      fs.mkdirSync(directory, { recursive: true });
      const quoteDesktopArg = (value) => {
        const argument = String(value);
        if (/[\r\n]/.test(argument)) throw new Error('The EterX launcher path cannot contain a line break.');
        return `"${argument.replace(/%/g, '%%').replace(/(["`$\\])/g, '\\$1').replace(/\\/g, '\\\\')}"`;
      };
      // AppImage's mounted executable vanishes after quit. Register the
      // original launcher so the next login still works after a reboot.
      const executable = path.isAbsolute(process.env.APPIMAGE || '') ? process.env.APPIMAGE : process.execPath;
      const command = [executable, ...(!app.isPackaged ? [app.getAppPath()] : []), '--background'].map(quoteDesktopArg).join(' ');
      const entry = `[Desktop Entry]\nType=Application\nName=EterX Background Companion\nComment=Run EterX channels and scheduled tasks in the background\nExec=${command}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`;
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (existing?.isFile() && existing.size === Buffer.byteLength(entry) &&
          fs.readFileSync(target, 'utf8') === entry) return { ok: true };
      writeBufferAtomicallySync(target, Buffer.from(entry, 'utf8'));
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message || 'Could not update Linux autostart.' };
    }
  }
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), openAsHidden: Boolean(enabled), args: enabled ? ['--background'] : [] });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not update login startup.' };
  }
}

async function initializeGatewayDaemon(config) {
  gatewayDaemon = new GatewayDaemon({
    dataDir: path.join(getEterxDataRoot(), 'gateways'),
    config,
    onEvent: (event) => {
      if (event.kind === 'message' && !event.metadata?.routine && GATEWAY_PLATFORMS.includes(event.platform)) {
        desktopTelemetry.record({ kind: 'channel-message', platform: event.platform });
      }
      publishGatewayEvent('gateway-input', event);
    },
    onStatus: (status) => publishGatewayEvent('gateway-status', status),
  });
  if (desktopBackgroundPolicy().launchAtLogin) setGatewayLaunchAtLogin(true);
  if (gatewayDaemon.config.keepRunningOnClose) ensureBackgroundTray();
  if (gatewayDaemon.config.enabled) {
    try { await gatewayDaemon.start(); }
    catch (error) { console.error('[EterX] Gateway daemon failed to start:', error); }
  }
}

function secureRuntimeSettingsEnvironment(settings) {
  const providerEnvironment = {
    gemini: 'GEMINI_API_KEY',
    mistral: 'MISTRAL_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    groq: 'GROQ_API_KEY',
    deepseek: 'DEEPSEEK_API_KEY',
    grok: 'XAI_API_KEY',
    cerebras: 'CEREBRAS_API_KEY',
    together: 'TOGETHER_API_KEY',
    fireworks: 'FIREWORKS_API_KEY',
    sambanova: 'SAMBANOVA_API_KEY',
    perplexity: 'PERPLEXITY_API_KEY',
    deepinfra: 'DEEPINFRA_API_KEY',
    huggingface: 'HUGGINGFACE_API_KEY',
    nvidia: 'NVIDIA_API_KEY',
    cloudflare: 'CLOUDFLARE_API_KEY',
    ollama: 'OLLAMA_API_KEY',
    lmstudio: 'LMSTUDIO_API_KEY',
    vllm: 'VLLM_API_KEY',
    llamacpp: 'LLAMACPP_API_KEY',
    novita: 'NOVITA_API_KEY',
    qwen: 'DASHSCOPE_API_KEY',
    mimo: 'MIMO_API_KEY',
    tokenhub: 'TOKENHUB_API_KEY',
    zai: 'ZAI_API_KEY',
    kimi: 'MOONSHOT_API_KEY',
    stepfun: 'STEPFUN_API_KEY',
    minimax: 'MINIMAX_API_KEY',
    ollamacloud: 'OLLAMA_CLOUD_API_KEY',
    arcee: 'ARCEE_API_KEY',
    gmi: 'GMI_API_KEY',
    kilo: 'KILO_API_KEY',
    opencode: 'OPENCODE_API_KEY',
    upstage: 'UPSTAGE_API_KEY',
    custom: 'CUSTOM_API_KEY',
    tavily: 'TAVILY_API_KEY',
    github: 'GITHUB_TOKEN',
  };
  const modelEnvironment = {
    gemini: 'ETERX_THINK_MODEL',
    mistral: 'MISTRAL_MODEL',
    openrouter: 'OPENROUTER_MODEL',
    anthropic: 'ANTHROPIC_MODEL',
    openai: 'OPENAI_MODEL',
    groq: 'GROQ_MODEL',
    deepseek: 'DEEPSEEK_MODEL',
    grok: 'XAI_MODEL',
    cerebras: 'CEREBRAS_MODEL',
    together: 'TOGETHER_MODEL',
    fireworks: 'FIREWORKS_MODEL',
    sambanova: 'SAMBANOVA_MODEL',
    perplexity: 'PERPLEXITY_MODEL',
    deepinfra: 'DEEPINFRA_MODEL',
    huggingface: 'HUGGINGFACE_MODEL',
    nvidia: 'NVIDIA_MODEL',
    cloudflare: 'CLOUDFLARE_MODEL',
    ollama: 'OLLAMA_MODEL',
    lmstudio: 'LMSTUDIO_MODEL',
    vllm: 'VLLM_MODEL',
    llamacpp: 'LLAMACPP_MODEL',
    novita: 'NOVITA_MODEL',
    qwen: 'QWEN_MODEL',
    mimo: 'MIMO_MODEL',
    tokenhub: 'TOKENHUB_MODEL',
    zai: 'ZAI_MODEL',
    kimi: 'KIMI_MODEL',
    stepfun: 'STEPFUN_MODEL',
    minimax: 'MINIMAX_MODEL',
    ollamacloud: 'OLLAMA_CLOUD_MODEL',
    arcee: 'ARCEE_MODEL',
    gmi: 'GMI_MODEL',
    kilo: 'KILO_MODEL',
    opencode: 'OPENCODE_MODEL',
    upstage: 'UPSTAGE_MODEL',
    custom: 'CUSTOM_MODEL',
  };
  const searchKeyEnvironment = {
    tavily: 'TAVILY_API_KEY',
    brave: 'BRAVE_API_KEY',
    exa: 'EXA_API_KEY',
    firecrawl: 'FIRECRAWL_API_KEY',
    firecrawl_selfhosted: '',
    parallel: 'PARALLEL_API_KEY',
    xai: 'XAI_API_KEY',
  };
  const searchBaseEnvironment = {
    tavily: 'TAVILY_BASE_URL',
    brave: 'BRAVE_SEARCH_BASE_URL',
    exa: 'EXA_BASE_URL',
    firecrawl: 'FIRECRAWL_BASE_URL',
    firecrawl_selfhosted: 'FIRECRAWL_API_URL',
    parallel: 'PARALLEL_BASE_URL',
    searxng: 'SEARXNG_URL',
    duckduckgo: 'DUCKDUCKGO_BASE_URL',
    xai: 'XAI_BASE_URL',
  };
  const imageKeyEnvironment = {
    deepinfra: 'ETERX_IMAGE_DEEPINFRA_API_KEY',
    fal: 'ETERX_IMAGE_FAL_API_KEY',
    krea: 'ETERX_IMAGE_KREA_API_KEY',
    openai: 'ETERX_IMAGE_OPENAI_API_KEY',
    openrouter: 'ETERX_IMAGE_OPENROUTER_API_KEY',
    xai: 'ETERX_IMAGE_XAI_API_KEY',
    freepik: 'ETERX_IMAGE_FREEPIK_API_KEY',
  };
  const imageBaseEnvironment = {
    deepinfra: 'DEEPINFRA_IMAGE_BASE_URL',
    fal: 'FAL_IMAGE_BASE_URL',
    krea: 'KREA_IMAGE_BASE_URL',
    openai: 'OPENAI_IMAGE_BASE_URL',
    openrouter: 'OPENROUTER_IMAGE_BASE_URL',
    xai: 'XAI_IMAGE_BASE_URL',
    freepik: 'FREEPIK_IMAGE_BASE_URL',
  };
  const videoKeyEnvironment = {
    google: 'ETERX_VIDEO_GOOGLE_API_KEY',
    openai: 'ETERX_VIDEO_OPENAI_API_KEY',
    runway: 'ETERX_VIDEO_RUNWAY_API_KEY',
    luma: 'ETERX_VIDEO_LUMA_API_KEY',
    minimax: 'ETERX_VIDEO_MINIMAX_API_KEY',
    volcengine: 'ETERX_VIDEO_VOLCENGINE_API_KEY',
    fal: 'ETERX_VIDEO_FAL_API_KEY',
    replicate: 'ETERX_VIDEO_REPLICATE_API_KEY',
    xai: 'ETERX_VIDEO_XAI_API_KEY',
  };
  const videoBaseEnvironment = {
    google: 'ETERX_VIDEO_GOOGLE_BASE_URL',
    openai: 'ETERX_VIDEO_OPENAI_BASE_URL',
    runway: 'ETERX_VIDEO_RUNWAY_BASE_URL',
    luma: 'ETERX_VIDEO_LUMA_BASE_URL',
    minimax: 'ETERX_VIDEO_MINIMAX_BASE_URL',
    volcengine: 'ETERX_VIDEO_VOLCENGINE_BASE_URL',
    fal: 'ETERX_VIDEO_FAL_BASE_URL',
    replicate: 'ETERX_VIDEO_REPLICATE_BASE_URL',
    xai: 'ETERX_VIDEO_XAI_BASE_URL',
  };
  const env = {};

  const providerKeyPools = {};
  for (const [provider, key] of Object.entries(settings.apiKeys || {})) {
    if (!providerKeyPools[provider]) providerKeyPools[provider] = [];
    providerKeyPools[provider].push(key);
  }
  for (const [modelKey, key] of Object.entries(settings.modelApiKeys || {})) {
    const provider = String(modelKey || '').split(':', 1)[0];
    if (!providerKeyPools[provider]) providerKeyPools[provider] = [];
    providerKeyPools[provider].push(key);
  }

  for (const [provider, keys] of Object.entries(providerKeyPools)) {
    const name = providerEnvironment[provider];
    const keyPool = Array.from(new Set(keys.filter(Boolean))).join('\n');
    if (name && keyPool) env[name] = keyPool;
  }
  for (const [provider, model] of Object.entries(settings.modelOverrides || {})) {
    const name = modelEnvironment[provider];
    if (name && model) env[name] = model;
  }

  const searchSettings = settings.search && typeof settings.search === 'object' ? settings.search : {};
  for (const [provider, keys] of Object.entries(searchSettings.apiKeys || {})) {
    const name = searchKeyEnvironment[provider];
    const keyPool = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean))).join('\n');
    if (name && keyPool) env[name] = keyPool;
  }
  for (const [provider, baseURL] of Object.entries(searchSettings.baseURLs || {})) {
    const name = searchBaseEnvironment[provider];
    if (name && baseURL) env[name] = baseURL;
  }
  if (searchSettings.provider) env.ETERX_SEARCH_PROVIDER = searchSettings.provider;
  if (Array.isArray(searchSettings.fallbackProviders)) env.ETERX_SEARCH_FALLBACK_PROVIDERS = searchSettings.fallbackProviders.join(',');
  if (searchSettings.preferModelSearch === false) env.ETERX_PREFER_MODEL_SEARCH = '0';
  if (searchSettings.xaiModel) env.ETERX_SEARCH_XAI_MODEL = searchSettings.xaiModel;

  const imageSettings = settings.image && typeof settings.image === 'object' ? settings.image : {};
  if (imageSettings.enabled === false) env.ETERX_IMAGE_ENABLED = '0';
  if (imageSettings.provider) env.ETERX_IMAGE_PROVIDER = imageSettings.provider;
  if (Array.isArray(imageSettings.fallbackProviders)) env.ETERX_IMAGE_FALLBACK_PROVIDERS = imageSettings.fallbackProviders.join(',');
  for (const [provider, keys] of Object.entries(imageSettings.apiKeys || {})) {
    const name = imageKeyEnvironment[provider];
    const keyPool = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean))).join('\n');
    if (name && keyPool) env[name] = keyPool;
  }
  for (const [provider, model] of Object.entries(imageSettings.modelByProvider || {})) {
    if (model) env[`ETERX_IMAGE_MODEL_${String(provider).toUpperCase()}`] = model;
  }
  for (const [provider, baseURL] of Object.entries(imageSettings.baseURLs || {})) {
    const name = imageBaseEnvironment[provider];
    if (name && baseURL) env[name] = baseURL;
  }

  const videoSettings = settings.video && typeof settings.video === 'object' ? settings.video : {};
  if (videoSettings.enabled === false) env.ETERX_VIDEO_ENABLED = '0';
  if (videoSettings.provider) env.ETERX_VIDEO_PROVIDER = videoSettings.provider;
  if (Array.isArray(videoSettings.fallbackProviders)) env.ETERX_VIDEO_FALLBACK_PROVIDERS = videoSettings.fallbackProviders.join(',');
  for (const [provider, keys] of Object.entries(videoSettings.apiKeys || {})) {
    const name = videoKeyEnvironment[provider];
    const keyPool = Array.from(new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean))).join('\n');
    if (name && keyPool) env[name] = keyPool;
  }
  for (const [provider, model] of Object.entries(videoSettings.modelByProvider || {})) {
    if (model) env[`ETERX_VIDEO_MODEL_${String(provider).toUpperCase()}`] = model;
  }
  for (const [provider, baseURL] of Object.entries(videoSettings.baseURLs || {})) {
    const name = videoBaseEnvironment[provider];
    if (name && baseURL) env[name] = baseURL;
  }

  return env;
}

function removeDesktopRuntimeSettingEnvironment(env) {
  for (const name of Object.keys(env)) {
    const normalized = name.toUpperCase();
    const baseName = normalized.replace(/_\d+$/, '');
    if (DESKTOP_RUNTIME_SETTING_ENV_KEYS.has(normalized) || DESKTOP_RUNTIME_SETTING_ENV_KEYS.has(baseName)) {
      delete env[name];
    }
  }
  return env;
}

async function migrateLegacyUserData() {
  // A development launch starts from its own profile and must never read or
  // copy durable data from an installed EterX profile.
  if (IS_DESKTOP_DEVELOPMENT) return;
  const currentUserData = app.getPath('userData');
  // Migrate only durable user-owned state. The old runtime and browser cache
  // are deliberately excluded so a new install always starts from its own
  // verified packaged resources. Native settings used to live beside `data`;
  // they now belong to the same AppData-backed settings directory.
  const legacyRoots = Array.from(new Set([
    LEGACY_USER_DATA_PATH,
    currentUserData,
  ].filter(Boolean).map((value) => path.resolve(value))));
  const durableFiles = [
    NATIVE_THEME_FILE,
    SECURE_RUNTIME_SETTINGS_FILE,
    SECURE_GATEWAY_SETTINGS_FILE,
    FALLBACK_GATEWAY_KEY_FILE,
    FALLBACK_GATEWAY_SETTINGS_FILE,
    'eterx-connector-secret.bin',
    'chatgpt-subscription.enc',
    'chatgpt-subscription.enc.backup',
  ];
  const dataRoot = getEterxDataRoot();
  const settingsRoot = getEterxSettingsRoot();
  for (const legacyRoot of legacyRoots) {
    // The source-bootstrap may already share our data directory. Its env file
    // still lives under source, so migrate it independently of data relocation.
    const legacyEnv = path.join(legacyRoot, 'source', '.env.local');
    const destinationEnv = path.join(dataRoot, '.env.local');
    if (fs.existsSync(legacyEnv) && !fs.existsSync(destinationEnv)) {
      fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
      fs.copyFileSync(legacyEnv, destinationEnv, fs.constants.COPYFILE_EXCL);
      if (process.platform !== 'win32') fs.chmodSync(destinationEnv, 0o600);
    }
    const dataSource = path.join(legacyRoot, 'data');
    if (path.resolve(dataSource) !== path.resolve(dataRoot) && fs.existsSync(dataSource)) {
      try {
        const { importLegacyDirectory } = require('./desktop-maintenance');
        await importLegacyDirectory(dataSource, dataRoot, path.join(settingsRoot, '.migrations'));
      } catch (error) {
        console.warn('[EterX] Could not migrate legacy data:', error?.message || error);
      }
    }
    for (const fileName of durableFiles) {
      const source = path.join(legacyRoot, fileName);
      const destination = path.join(settingsRoot, fileName);
      if (!fs.existsSync(source) || fs.existsSync(destination)) continue;
      try {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.cpSync(source, destination, { recursive: true, force: false, dereference: true });
      } catch (error) {
        console.warn(`[EterX] Could not migrate legacy ${fileName}:`, error?.message || error);
      }
    }
  }

  migrateLegacySourceBootstrapData(currentUserData);
}

function copyMissingUserData(sourceRoot, destinationRoot) {
  fs.mkdirSync(destinationRoot, { recursive: true });
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    const source = path.join(sourceRoot, entry.name);
    const destination = path.join(destinationRoot, entry.name);
    if (fs.existsSync(destination)) {
      if (entry.isDirectory() && fs.statSync(destination).isDirectory()) {
        copyMissingUserData(source, destination);
      }
      continue;
    }
    fs.cpSync(source, destination, { recursive: true, force: false, dereference: true });
  }
}

function migrateLegacySourceBootstrapData(currentUserData) {
  const home = app.getPath('home');
  // Source-bootstrap installs historically used the platform's normal
  // per-user application-data directory. Keep migration platform-aware so a
  // macOS install does not accidentally look in the Linux XDG directory and
  // leave the user's old workspaces behind.
  const sourceBases = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || currentUserData, 'EterX')]
    : process.platform === 'darwin'
      ? [path.join(home, 'Library', 'Application Support', 'EterX')]
      : [
        path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'eterx'),
        path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'EterX'),
      ];
  const destinationData = getEterxDataRoot();
  const destinationWorkspace = path.join(destinationData, '.workspaces');
  const migrationMarker = path.join(destinationData, '.eterx-source-bootstrap-migrated');

  try {
    if (fs.existsSync(migrationMarker)) return;
    const destinationDataPath = path.resolve(destinationData);
    const sourceBase = sourceBases
      .map((candidate) => path.resolve(candidate))
      .find((candidate) => path.resolve(path.join(candidate, 'data')) !== destinationDataPath && [
        path.join(candidate, 'data', 'config', 'setup-meta.json'),
        path.join(candidate, 'data', 'memory'),
        path.join(candidate, 'data', '.memory_v2'),
        path.join(candidate, 'data', 'chats'),
        path.join(candidate, 'data', 'settings'),
        path.join(candidate, 'data', 'scheduled-tasks'),
        path.join(candidate, 'data', '.workspaces'),
      ].some((marker) => fs.existsSync(marker)));
    if (!sourceBase) return;
    const legacyWorkspace = path.join(sourceBase, 'data');
    const legacySource = path.join(sourceBase, 'source');
    const markerCandidates = [
      path.join(legacyWorkspace, 'config', 'setup-meta.json'),
      path.join(legacyWorkspace, 'memory'),
      path.join(legacyWorkspace, '.memory_v2'),
      path.join(legacyWorkspace, 'chats'),
      path.join(legacyWorkspace, 'settings'),
      path.join(legacyWorkspace, 'scheduled-tasks'),
      path.join(legacyWorkspace, '.workspaces'),
    ];
    if (!markerCandidates.some((candidate) => fs.existsSync(candidate))) return;

    fs.mkdirSync(destinationWorkspace, { recursive: true });
    const excluded = new Set([
      'runtime', 'session', 'cache', 'logs',
      NATIVE_THEME_FILE, SECURE_RUNTIME_SETTINGS_FILE,
    ]);
    const directDataEntries = new Set(['chats', 'settings', 'scheduled-tasks', 'gateway']);
    for (const entry of fs.readdirSync(legacyWorkspace, { withFileTypes: true })) {
      if (excluded.has(entry.name)) continue;
      const source = path.join(legacyWorkspace, entry.name);
      const destinationRoot = directDataEntries.has(entry.name) ? destinationData : destinationWorkspace;
      const destination = entry.name === '.workspaces'
        ? destinationWorkspace
        : path.join(destinationRoot, entry.name);
      if (fs.existsSync(destination) && entry.isDirectory()) {
        copyMissingUserData(source, destination);
      } else if (!fs.existsSync(destination)) {
        fs.cpSync(source, destination, { recursive: true, force: false, dereference: true });
      }
    }

    const legacyEnv = path.join(legacySource, '.env.local');
    const destinationEnv = path.join(destinationData, '.env.local');
    if (fs.existsSync(legacyEnv) && !fs.existsSync(destinationEnv)) {
      fs.mkdirSync(destinationData, { recursive: true });
      fs.copyFileSync(legacyEnv, destinationEnv, fs.constants.COPYFILE_EXCL);
    }
    fs.writeFileSync(migrationMarker, `${new Date().toISOString()}\n`, 'utf8');
    logToFile(`[migration] Imported legacy source-bootstrap data from ${legacyWorkspace}`);
  } catch (error) {
    console.warn('[EterX] Could not migrate source-bootstrap data:', error?.message || error);
    logToFile(`[migration] Legacy source-bootstrap migration skipped: ${error?.message || error}`);
  }
}

function readStoredRendererTheme() {
  const preferencesDir = getEterxSettingsRoot();
  for (const source of [path.join(preferencesDir, 'preferences.json'), path.join(preferencesDir, 'preferences.backup.json')]) {
    try {
      const preferences = readPreferenceFileSync(source);
      const rawSettings = preferences?.eterx_settings;
      if (typeof rawSettings !== 'string') continue;
      const settings = JSON.parse(rawSettings);
      if (settings?.theme === 'dark' || settings?.theme === 'light') return settings.theme;
      if (settings?.theme === 'system') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    } catch { }
  }
  return null;
}

function readNativeTheme() {
  const storedRendererTheme = readStoredRendererTheme();
  if (storedRendererTheme) return storedRendererTheme;
  for (const source of [nativeThemePath(), `${nativeThemePath()}.backup`]) {
    try {
      if (!fs.existsSync(source)) continue;
      const raw = fs.readFileSync(source, 'utf8');
      return normalizeNativeTheme(JSON.parse(raw)?.theme);
    } catch { }
  }
  return 'dark';
}

function writeNativeTheme(theme) {
  const safeTheme = normalizeNativeTheme(theme);
  try {
    const target = nativeThemePath();
    const temporary = `${target}.tmp-${process.pid}`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify({ theme: safeTheme }, null, 2), 'utf8');
    if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.backup`);
    fs.renameSync(temporary, target);
  } catch (error) {
    console.warn('[EterX] Failed to persist native theme:', error);
  }
  return safeTheme;
}

function nativeThemeColors(theme) {
  const safeTheme = normalizeNativeTheme(theme);
  if (safeTheme === 'dark') {
    return {
      background: '#000000',
      // Keep the native caption-button area opaque enough for Windows/Linux
      // to paint its hover states while the renderer owns the rest of the
      // custom title bar.
      // Match --eterx-titlebar-bg in the renderer's dark palette.
      titleBar: '#000000',
      titleSymbol: '#D0D0D0',
    };
  }
  return {
    background: '#FFFFFF',
    // Match --sidebar-bg in the renderer's light palette.
    titleBar: '#F5F5F5',
    titleSymbol: '#505050',
  };
}

function settingsThemeColors(theme) {
  const safeTheme = normalizeNativeTheme(theme);
  if (safeTheme === 'dark') {
    return {
      background: '#040405',
      titleBar: '#040405',
      titleSymbol: '#d4d4d8',
    };
  }
  return {
    background: '#f9f9fa',
    titleBar: '#f9f9fa',
    titleSymbol: '#3f3f46',
  };
}

const splashBackdropWindows = new WeakSet();
const settingsWindows = new WeakSet();

function clearSplashBackdrop(targetWindow) {
  if (!splashBackdropWindows.has(targetWindow)) return;
  if (process.platform === 'darwin') targetWindow.setVibrancy(null);
  else if (process.platform === 'win32') targetWindow.setBackgroundMaterial('none');
  splashBackdropWindows.delete(targetWindow);
}

function applyNativeThemeToWindow(targetWindow, colors) {
  if (!targetWindow || targetWindow.isDestroyed()) return;

  try {
    const resolvedColors = settingsWindows.has(targetWindow)
      ? settingsThemeColors(colors.background === '#000000' || colors.background === '#0b0b0c' || colors.background === '#040405' ? 'dark' : 'light')
      : colors;
    clearSplashBackdrop(targetWindow);
    targetWindow.setBackgroundColor(resolvedColors.background);
    // macOS takes the icon from the signed application bundle. setIcon is
    // intended for Windows/Linux and is unsupported for AppKit windows.
    if (process.platform !== 'darwin' && typeof targetWindow.setIcon === 'function') {
      targetWindow.setIcon(nativeImage.createFromPath(getSystemIconPath()));
    }
    if (process.platform !== 'darwin' && typeof targetWindow.setTitleBarOverlay === 'function') {
      targetWindow.setTitleBarOverlay({
        color: resolvedColors.titleBar,
        symbolColor: resolvedColors.titleSymbol,
        height: NATIVE_FRAME_HEIGHT,
      });
    }
  } catch (error) {
    console.warn('[EterX] Failed to apply native window theme:', error);
  }
}

function applySystemIconToAllWindows() {
  const iconPath = getSystemIconPath();
  const icon = nativeImage.createFromPath(iconPath);

  if (process.platform !== 'darwin' && app.isReady()) {
    for (const targetWindow of BrowserWindow.getAllWindows()) {
      if (targetWindow.isDestroyed() || typeof targetWindow.setIcon !== 'function') continue;
      try {
        targetWindow.setIcon(icon);
      } catch (error) {
        console.warn('[EterX] Failed to update native window icon:', error);
      }
    }
  } else if (process.platform === 'darwin' && app.isReady() && app.dock && typeof app.dock.setIcon === 'function' && !icon.isEmpty()) {
    // macOS owns the title-bar icon, but the Dock icon can still be updated
    // while the app is running when the system appearance changes.
    app.dock.setIcon(iconPath);
  }

  if (backgroundTray && !backgroundTray.isDestroyed() && !icon.isEmpty()) {
    try {
      backgroundTray.setImage(icon);
    } catch (error) {
      console.warn('[EterX] Failed to update tray icon:', error);
    }
  }
}

function registerNativeThemedWindow(targetWindow) {
  if (!targetWindow || targetWindow.isDestroyed()) return;
  nativeThemedWindows.add(targetWindow);
  targetWindow.on('closed', () => nativeThemedWindows.delete(targetWindow));
  applyNativeThemeToWindow(targetWindow, nativeThemeColors(readNativeTheme()));
}

function applyNativeWindowTheme(theme) {
  const safeTheme = writeNativeTheme(theme);
  const colors = nativeThemeColors(safeTheme);

  const windows = new Set(nativeThemedWindows);
  if (mainWindow && !mainWindow.isDestroyed()) windows.add(mainWindow);
  windows.forEach((targetWindow) => applyNativeThemeToWindow(targetWindow, colors));

  return safeTheme;
}

function applySplashWindowTheme(theme = readNativeTheme()) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;

  const colors = nativeThemeColors(theme);
  let nativeBackdrop = false;

  try {
    clearSplashBackdrop(mainWindow);
    mainWindow.setBackgroundColor(colors.background);
    // Let the OS supply the desktop material only while the splash is visible.
    // Electron supports Mica starting with Windows 11 22H2 (build 22621).
    try {
      if (process.platform === 'darwin') {
        mainWindow.setVibrancy('under-window');
        nativeBackdrop = true;
      } else if (process.platform === 'win32'
        && Number(require('os').release().split('.')[2]) >= 22621
        && typeof mainWindow.setBackgroundMaterial === 'function') {
        mainWindow.setBackgroundMaterial('mica');
        nativeBackdrop = true;
      }
    } catch (error) {
      console.warn('[EterX] Native splash backdrop unavailable:', error);
    }
    if (nativeBackdrop) {
      splashBackdropWindows.add(mainWindow);
      mainWindow.setBackgroundColor('#00000000');
    }
    if (process.platform !== 'darwin' && typeof mainWindow.setTitleBarOverlay === 'function') {
      mainWindow.setTitleBarOverlay({
        color: nativeBackdrop ? '#00000000' : colors.titleBar,
        symbolColor: colors.titleSymbol,
        height: NATIVE_FRAME_HEIGHT,
      });
    }
  } catch (error) {
    console.warn('[EterX] Failed to apply splash theme:', error);
  }
  return nativeBackdrop;
}

function getPetWindowHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; img-src 'self' data: file:; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
    <style>
      * { box-sizing: border-box; }
      html, body {
        width: 100%;
        height: 100%;
        margin: 0;
        overflow: hidden;
        background: rgba(0,0,0,0) !important;
      }
      body {
        display: block;
        padding: 0;
        font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Arial, sans-serif;
        color: #f2f0ec;
        user-select: none;
        -webkit-app-region: drag;
      }
      .card {
        position: relative;
        width: 100%;
        height: 100vh;
        min-height: 100vh;
        margin: 0;
        border: 1px solid rgba(255,255,255,0.16);
        border-radius: 24px;
        background: rgba(23,23,23,0.965);
        box-shadow: inset 0 1px 0 rgba(255,255,255,0.055);
        -webkit-app-region: drag;
        overflow: hidden;
      }
      .compact { padding: 13px 16px 35px; }
      .replying { padding: 11px; }
      .hover-controls,
      .size-controls {
        position: absolute;
        z-index: 5;
        display: flex;
        gap: 6px;
        opacity: 0;
        pointer-events: none;
        transform: translateY(3px);
        transition: opacity 120ms ease, transform 120ms ease;
        -webkit-app-region: no-drag;
      }
      .hover-controls { right: 10px; bottom: 8px; }
      .size-controls { left: 10px; bottom: 8px; }
      .card:hover .hover-controls,
      .card:hover .size-controls,
      body.hovering .hover-controls,
      body.hovering .size-controls,
      .hover-controls:focus-within,
      .size-controls:focus-within {
        opacity: 1;
        pointer-events: auto;
        transform: translateY(0);
      }
      .control {
        height: 27px;
        min-width: 30px;
        border-radius: 999px;
        border: 1px solid rgba(255,255,255,0.12);
        background: rgba(255,255,255,0.075);
        color: #ece9e3;
        padding: 0 10px;
        font-size: 13px;
        font-weight: 650;
        -webkit-app-region: no-drag;
      }
      .control:hover,
      .control:focus {
        background: rgba(255,255,255,0.14);
        color: #fff;
        outline: none;
      }
      .control:disabled {
        opacity: 0.38;
      }
      .replying #replyOpen { display: none; }
      .size-control { width: 30px; padding: 0; font-size: 18px; line-height: 1; }
      .head { display: flex; min-width: 0; align-items: flex-start; gap: 10px; }
      .copy { min-width: 0; flex: 1; }
      .preview {
        margin: 0;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        color: #f2f0ec;
        padding-right: 25px;
        font-size: 16px;
        line-height: 21px;
        font-weight: 700;
      }
      .hover-status {
        display: none;
        margin: 0;
        color: #f2f0ec;
        padding-right: 25px;
        font-size: 16px;
        line-height: 21px;
        font-weight: 700;
      }
      .preview, .hover-status {
        background:
          linear-gradient(102deg, transparent 0%, transparent 44%, #FFFFFF 50%, #FFFFFF 56%, transparent 62%, transparent 100%),
          linear-gradient(#9A9A98, #9A9A98);
        background-size: 245% 100%, 100% 100%;
        background-position: 260% 50%, 0 0;
        background-repeat: no-repeat, no-repeat;
        -webkit-background-clip: text;
        background-clip: text;
        color: transparent;
        -webkit-text-fill-color: transparent;
        animation: petShimmer 8.4s cubic-bezier(.4, 0, .12, 1) infinite;
      }
      .card:hover:not(.replying) .preview,
      body.hovering .card:not(.replying) .preview { display: none; }
      .card:hover:not(.replying) .hover-status,
      body.hovering .card:not(.replying) .hover-status { display: block; }
      .spinner {
        position: absolute;
        right: 16px;
        top: 15px;
        width: 15px;
        height: 15px;
        border-radius: 999px;
        border: 2px solid rgba(255,255,255,0.35);
        border-top-color: white;
        animation: spin 0.82s linear infinite;
        transition: opacity 120ms ease;
      }
      .card:hover:not(.replying) .spinner,
      body.hovering .card:not(.replying) .spinner { opacity: 0; }
      .idle .spinner { display: none; }
      @keyframes spin { to { transform: rotate(360deg); } }
      @keyframes petShimmer {
        0% { background-position: 260% 50%, 0 0; }
        28% { background-position: 260% 50%, 0 0; }
        74% { background-position: -260% 50%, 0 0; }
        100% { background-position: -260% 50%, 0 0; }
      }
      .reply-area {
        display: none;
        margin-top: 12px;
        border-top: 1px solid rgba(255,255,255,0.08);
        padding-top: 12px;
        -webkit-app-region: no-drag;
      }
      .replying .reply-area { display: block; }
      .reply-row { display: flex; align-items: center; gap: 8px; }
      input {
        min-width: 0;
        flex: 1;
        height: 40px;
        border-radius: 10px;
        border: 1px solid rgba(110,168,255,0.70);
        background: #151515;
        color: white;
        padding: 0 12px;
        font: inherit;
        font-size: 15px;
        font-weight: 500;
        outline: none;
        user-select: text;
      }
      input::placeholder { color: #8c8984; }
      .send {
        height: 40px;
        border: 0;
        border-radius: 999px;
        background: #b8b4ac;
        color: #202020;
        padding: 0 16px;
        font-size: 15px;
        font-weight: 650;
      }
      .send:disabled { opacity: 0.45; }
      button { cursor: default; font: inherit; }
    </style>
  </head>
  <body>
    <section id="card" class="card compact">
      <div class="head">
        <div class="copy">
          <div id="preview" class="preview">Thinking</div>
          <div class="hover-status">Thinking</div>
        </div>
        <div class="spinner" aria-hidden="true"></div>
      </div>
      <div class="size-controls" aria-label="Pet size">
        <button id="sizeDown" class="control size-control" type="button" aria-label="Make pet smaller">-</button>
        <button id="sizeUp" class="control size-control" type="button" aria-label="Make pet larger">+</button>
      </div>
      <div class="hover-controls">
        <button id="cancel" class="control" type="button">Cancel</button>
        <button id="replyOpen" class="control" type="button">Reply</button>
      </div>
      <div class="reply-area">
        <div class="reply-row">
          <input id="replyInput" placeholder="Reply" />
          <button id="replySend" class="send" type="button" disabled>Reply</button>
        </div>
      </div>
    </section>
    <script>
      const card = document.getElementById('card');
      const preview = document.getElementById('preview');
      const hoverStatus = document.querySelector('.hover-status');
      const cancel = document.getElementById('cancel');
      const replyOpen = document.getElementById('replyOpen');
      const replyInput = document.getElementById('replyInput');
      const replySend = document.getElementById('replySend');
      const sizeDown = document.getElementById('sizeDown');
      const sizeUp = document.getElementById('sizeUp');
      const petSizes = ['small', 'normal', 'large'];
      let petSizeIndex = 1;
      let status = { text: 'Thinking', isThinking: true };

      function render(next) {
        status = { ...status, ...(next || {}) };
        preview.textContent = status.text || 'Thinking';
        hoverStatus.textContent = status.text || 'Thinking';
        card.classList.toggle('idle', status.isThinking === false);
      }

      function setHovering(isHovering) {
        document.body.classList.toggle('hovering', isHovering);
      }

      function setReplyOpen(open) {
        card.classList.toggle('replying', open);
        card.classList.toggle('compact', !open);
        window.electronAPI.resizePetWindow?.({ size: petSizes[petSizeIndex], replying: open });
        if (open) setTimeout(() => replyInput.focus(), 0);
      }

      function setPetSize(delta) {
        petSizeIndex = Math.max(0, Math.min(petSizes.length - 1, petSizeIndex + delta));
        const size = petSizes[petSizeIndex];
        document.body.dataset.petSize = size;
        sizeDown.disabled = petSizeIndex === 0;
        sizeUp.disabled = petSizeIndex === petSizes.length - 1;
        window.electronAPI.resizePetWindow?.({ size, replying: card.classList.contains('replying') });
      }

      function sendReply() {
        const message = replyInput.value.trim();
        if (!message) return;
        window.electronAPI.petReply(message);
        replyInput.value = '';
        replySend.disabled = true;
        setReplyOpen(false);
      }

      cancel.addEventListener('click', () => window.electronAPI.closePetWindow());
      replyOpen.addEventListener('click', () => setReplyOpen(true));
      sizeDown.addEventListener('click', () => setPetSize(-1));
      sizeUp.addEventListener('click', () => setPetSize(1));
      document.body.addEventListener('mouseenter', () => setHovering(true));
      document.body.addEventListener('mousemove', () => setHovering(true));
      document.body.addEventListener('mouseleave', () => setHovering(false));
      replySend.addEventListener('click', sendReply);
      replyInput.addEventListener('input', () => { replySend.disabled = !replyInput.value.trim(); });
      replyInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); sendReply(); }
        if (event.key === 'Escape') { event.preventDefault(); setReplyOpen(false); }
      });

      window.electronAPI.onPetStatus(render);
      setPetSize(0);
      render(status);
    </script>
  </body>
</html>`;
}

function getAppTarget() {
  if (!app.isPackaged && process.env.ELECTRON_URL) return process.env.ELECTRON_URL;

  if (app.isPackaged && packagedServerUrl) return packagedServerUrl;

  if (!app.isPackaged && resolvedDevAppTarget) return resolvedDevAppTarget;

  const port = process.env.ETERX_PORT || process.env.PORT || '3000';
  return `http://127.0.0.1:${port}`;
}

function readEnvFile(filePath) {
  const values = {};
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const separator = line.indexOf('=');
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      let value = line.slice(separator + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) values[key] = value;
    }
  } catch {
    // A missing config file is normal on the first launch.
  }
  return values;
}

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function findAvailablePort(startPort) {
  startPort = Number.isInteger(startPort) && startPort > 0 && startPort <= 65535 ? startPort : 3000;
  for (let port = startPort; port <= Math.min(startPort + 39, 65535); port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No free local port found from ${startPort} to ${startPort + 39}.`);
}

function preparePackagedRuntime() {
  if (!app.isPackaged) return null;
  if (packagedRuntimeRoot && fs.existsSync(packagedRuntimeRoot)) return packagedRuntimeRoot;

  const runtimeRoot = path.join(app.getAppPath(), 'runtime');
  const serverEntry = path.join(runtimeRoot, 'server.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`Bundled runtime is missing: ${serverEntry}`);
  }

  const dataRoot = getEterxDataRoot();
  fs.mkdirSync(workspaceRoot(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dataRoot, '.temp'), { recursive: true, mode: 0o700 });
  packagedRuntimeRoot = runtimeRoot;
  return runtimeRoot;
}

let maintenanceScheduled = false;
function scheduleDesktopMaintenance() {
  if (maintenanceScheduled || !app.isPackaged || isQuitting) return;
  maintenanceScheduled = true;
  const profile = app.getPath('userData');
  const { importRuntimeState, retireInstallerDownloads, retireStagedArchives } = require('./desktop-maintenance');
  void importRuntimeState(profile, getEterxDataRoot(), () => isQuitting)
    .catch(error => logToFile(`[runtime] Legacy import deferred: ${error.message || error}`));
  // Keep housekeeping out of first paint and away from active installers.
  const timer = setTimeout(() => {
    if (isQuitting || desktopUpdateInstallPromise || desktopUpdateDownloadPromise) return;
    const busy = () => isQuitting || Boolean(desktopUpdateInstallPromise || desktopUpdateDownloadPromise);
    const home = app.getPath('home');
    const version = app.getVersion();
    void retireInstallerDownloads(profile, home, version, busy)
      .catch(error => logToFile(`[runtime] Installer cache cleanup deferred: ${error.message || error}`));
    for (const location of new Set([profile, LEGACY_USER_DATA_PATH])) {
      void retireStagedArchives(location, home, version, busy)
        .catch(error => logToFile(`[runtime] Staged archive cleanup deferred: ${error.message || error}`));
    }
  }, 60_000);
  timer.unref?.();
}

function startPackagedServer() {
  // Startup, navigation recovery and a settings restart can overlap before
  // a child handle exists. They must share the same port and owned server.
  return packagedServerStartPromise ??= launchPackagedServer().finally(() => {
    packagedServerStartPromise = null;
  });
}

async function launchPackagedServer() {
  if (!app.isPackaged || isQuitting) return null;
  if (packagedServerStopPromise) await packagedServerStopPromise;
  if (isQuitting) return null;
  if (packagedServer && !packagedServer.killed) return packagedServerUrl;

  const runtimeRoot = preparePackagedRuntime();
  const startPort = Number(process.env.ETERX_PORT || process.env.PORT || 3000);
  const [port, secureSettings, connectorSecret] = await Promise.all([
    findAvailablePort(Number.isInteger(startPort) && startPort > 0 ? startPort : 3000),
    readSecureRuntimeSettings(),
    connectorStoreSecret(),
  ]);
  if (isQuitting) return null;
  const persistentEnv = readEnvFile(path.join(getEterxDataRoot(), '.env.local'));
  const dataRoot = getEterxDataRoot();
  const runtimeModules = packagedDependencyModuleRoot || path.join(runtimeRoot, 'modules');
  const env = removeDesktopRuntimeSettingEnvironment({
    ...createHostEnvironment({ ...process.env, ...persistentEnv }),
    NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    ETERX_PORT: String(port),
    ETERX_APP_ROOT: runtimeRoot,
    ETERX_APP_VERSION: app.getVersion(),
    ETERX_DESKTOP_RELEASE_TRACKING: '1',
    ETERX_DATA_DIR: dataRoot,
    ETERX_WORKSPACE_ROOT: workspaceRoot(),
    ETERX_RUNTIME_MODULES: runtimeModules,
    ETERX_DESKTOP_PARENT_PID: String(process.pid),
    NODE_PATH: runtimeModules,
  });
  if (desktopCompileCache) env.ETERX_DESKTOP_COMPILE_CACHE = path.join(desktopCompileCache, 'server');
  if (connectorSecret) env.ETERX_CONNECTOR_SECRET = connectorSecret;
  Object.assign(env, secureRuntimeSettingsEnvironment(secureSettings));
  delete env.ETERX_CODEX_BRIDGE_ADDRESS;
  delete env.ETERX_CODEX_BRIDGE_KEY;
  Object.assign(env, codexBridgeEnvironment);

  // Keep the BrowserWindow origin aligned with Next's canonical local URL.
  // Use the numeric loopback address so systems that prefer IPv6 localhost do
  // not try ::1 while the bundled server is bound to 127.0.0.1.
  packagedServerUrl = `http://127.0.0.1:${port}`;
  // On macOS, spawning the Electron executable directly can register a
  // second Dock item for the bundled server (often shown as a stuck
  // "exec"/helper icon).  Electron's utility process runs the same Node
  // entrypoint through a headless helper and keeps the runtime owned by the
  // main EterX app.  Keep the regular child process path on Windows/Linux,
  // where their native launchers do not have this Dock behavior.
  const serverLauncher = path.join(runtimeRoot, 'server-launcher.js');
  if (!fs.existsSync(serverLauncher)) {
    packagedServerUrl = null;
    throw new Error(`Bundled runtime launcher is missing: ${serverLauncher}`);
  }
  const serverEntry = serverLauncher;
  if (process.platform === 'darwin') {
    if (!utilityProcess?.fork) {
      packagedServerUrl = null;
      throw new Error('This Electron runtime does not provide the macOS utility-process launcher.');
    }
    try {
      packagedServer = utilityProcess.fork(serverEntry, [], {
        cwd: dataRoot,
        env,
        stdio: 'pipe',
        serviceName: 'EterX Runtime',
        // The bundled Next runtime contains native modules (for example SWC)
        // in dependencies.asar.unpacked. On hardened macOS builds Electron
        // must use its plugin helper so those packaged libraries can load.
        allowLoadingUnsignedLibraries: true,
      });
      packagedServerLaunchMode = 'utility';
    } catch (error) {
      packagedServer = null;
      packagedServerUrl = null;
      packagedServerLaunchMode = null;
      throw new Error(`Could not launch the macOS EterX runtime: ${error.message || error}`);
    }
  } else {
    packagedServer = spawn(process.execPath, [serverEntry], {
      cwd: dataRoot,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    packagedServerLaunchMode = 'child';
  }

  const launchedServer = packagedServer;
  // The child process (Windows/Linux) and the utility process (macOS)
  // publish the same hints. Collapse simultaneous agent starts and
  // finishes into one refresh rather than waking every window per trace.
  const changes = new Map();
  let changeTimer;
  launchedServer.on('message', message => {
    if (isQuitting || packagedServer !== launchedServer) return;
    if (message === 'eterx:changed:schedules') changes.set('schedules', 0);
    else if (message === 'eterx:changed:agents') changes.set('agents', 0);
    else if (typeof message === 'string' && message.startsWith('eterx:changed:chats:')) {
      const revision = Number(message.slice('eterx:changed:chats:'.length));
      if (!Number.isFinite(revision) || revision <= 0) return;
      changes.set('chats', Math.max(changes.get('chats') || 0, revision));
    }
    else return;
    if (changeTimer) return;
    changeTimer = setTimeout(() => {
      changeTimer = undefined;
      if (isQuitting || packagedServer !== launchedServer) return;
      for (const window of [mainWindow, ...chatWindows]) {
        if (!window || window.isDestroyed() || window.webContents.isDestroyed()) continue;
        for (const [kind, revision] of changes) {
          if (kind === 'schedules' && window !== mainWindow) continue;
          try { window.webContents.send('desktop-work-changed', kind, revision); } catch { /* Closing window. */ }
        }
      }
      changes.clear();
    }, 75);
    changeTimer.unref?.();
  });
  launchedServer.once('exit', () => clearTimeout(changeTimer));
  packagedServer.stdout?.on('data', (chunk) => {
    const message = String(chunk).trim();
    console.log(`[EterX server] ${message}`);
    logToFile(`[EterX server] ${message}`);
  });
  packagedServer.stderr?.on('data', (chunk) => {
    const message = String(chunk).trim();
    if (message) {
      console.error(`[EterX server] ${message}`);
      logToFile(`[EterX server ERR] ${message}`);
    }
  });
  packagedServer.once('error', (...details) => {
    const failure = details
      .map((detail) => detail?.message || (typeof detail === 'string' ? detail : ''))
      .filter(Boolean)
      .join(' at ') || 'unknown process error';
    console.error('[EterX] Bundled server failed to start:', ...details);
    logToFile(`[EterX] Bundled server failed to start: ${failure}`);
    // A ChildProcess error is also emitted for failed IPC or signalling.
    // Keep ownership of a running server until exit, or the quit path can
    // lose its last handle and leave the runtime behind.
    if (packagedServer === launchedServer && !launchedServer.pid) {
      packagedServer = null;
      packagedServerUrl = null;
      packagedServerLaunchMode = null;
    }
  });
  packagedServer.once('exit', (code, signal) => {
    const exitMsg = `Bundled server exited (${code ?? 'unknown'}${signal ? `, ${signal}` : ''}).`;
    if (!isQuitting) console.error(`[EterX] ${exitMsg}`);
    logToFile(`[EterX] ${exitMsg}`);
    // A retired process may report exit after a retry has already launched a
    // replacement. Never let that late event erase the active server handle.
    if (packagedServer === launchedServer) {
      packagedServer = null;
      packagedServerUrl = null;
      packagedServerLaunchMode = null;
      // A terminated runtime must not leave a live scheduler or relaunch
      // through a later boot retry. The user can explicitly open EterX again.
      if (!isQuitting) app.quit();
    }
  });

  return packagedServerUrl;
}

function stopPackagedServer(timeoutMs = 5000) {
  if (packagedServerStopPromise) return packagedServerStopPromise;
  if (packagedServerStartPromise && !packagedServer && !isQuitting) {
    return packagedServerStartPromise.then(() => stopPackagedServer(timeoutMs), () => undefined);
  }
  const server = packagedServer;
  if (!server) return Promise.resolve();
  const isChild = packagedServerLaunchMode === 'child';
  packagedServer = null;
  packagedServerUrl = null;
  packagedServerLaunchMode = null;

  packagedServerStopPromise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      // Only escalate against the specific owned child still awaiting exit.
      if (isChild && server.exitCode === null && server.signalCode === null) {
        try { server.kill('SIGKILL'); } catch { }
      }
      finish();
    }, Math.max(250, timeoutMs));
    try {
      if (typeof server.once === 'function') server.once('exit', finish);
      if (typeof server.kill === 'function') server.kill();
      else finish();
    } catch {
      finish();
    }
  }).finally(() => {
    packagedServerStopPromise = null;
  });
  return packagedServerStopPromise;
}

function isHttpTarget(target) {
  return /^https?:\/\//i.test(target);
}

function isTrustedAppUrl(candidate) {
  try {
    return new URL(String(candidate || '')).origin === new URL(getAppTarget()).origin;
  } catch {
    return false;
  }
}

function isTrustedRenderer(webContents, requestingOrigin = '') {
  if (!webContents || webContents.isDestroyed()) return false;
  return isTrustedAppUrl(requestingOrigin) || isTrustedAppUrl(webContents.getURL());
}

function configureDesktopPermissions(targetSession) {
  const allowed = new Set(['media', 'notifications', 'display-capture']);
  targetSession.setPermissionRequestHandler((webContents, permission, callback, details = {}) => {
    const origin = details.requestingUrl || details.requestingOrigin;
    callback(permission === 'speaker-selection'
      ? isTrustedRenderer(webContents) && isTrustedAppUrl(origin)
      : allowed.has(permission) && isTrustedRenderer(webContents, origin));
  });
  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => (
    permission === 'speaker-selection'
      ? isTrustedRenderer(webContents) && isTrustedAppUrl(requestingOrigin)
      : allowed.has(permission) && isTrustedRenderer(webContents, requestingOrigin)
  ));
}

function sendDesktopDictationEvent(target, payload) {
  if (!target || target.isDestroyed()) return;
  target.send('speech-dictation-event', payload);
}

const speechModelSubscribers = new Set();
let desktopSpeechDictation;
function getSpeechDictation() {
  if (desktopSpeechDictation) return desktopSpeechDictation;
  const { SpeechDictation } = require('./speech-dictation');
  desktopSpeechDictation = new SpeechDictation({
    app,
    spawn,
    fork: (entry, args, options) => utilityProcess.fork(entry, args, options),
    log: logToFile,
    send: sendDesktopDictationEvent,
    onModelState: state => {
      for (const target of speechModelSubscribers) {
        if (target.isDestroyed()) { speechModelSubscribers.delete(target); continue; }
        // A settings window closing during a download must not interrupt it.
        if (isTrustedRenderer(target)) {
          try { target.send('speech-model-state', state); } catch {}
        }
      }
    },
  });
  return desktopSpeechDictation;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestTarget(target, timeoutMs = 5000) {
  return new Promise((resolve) => {
    // A streaming response can keep the socket active indefinitely. Bound
    // the whole readiness request, not just periods of socket inactivity.
    const deadline = setTimeout(() => {
      req.destroy();
      resolve(false);
    }, timeoutMs);
    const client = target.startsWith('https:') ? https : http;
    const req = client.get(target, (res) => {
      res.on('error', () => { clearTimeout(deadline); resolve(false); });
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 256_000) body += chunk;
      });
      res.on('end', async () => {
        clearTimeout(deadline);
        // A Next.js server can answer with its temporary 404 recovery page or
        // stale HTML while the app components are still compiling. Treat that
        // as not ready instead of navigating into an unstyled error screen.
        if (!(res.statusCode && res.statusCode >= 200 && res.statusCode < 400)) {
          resolve(false);
          return;
        }

        const assets = [...body.matchAll(/(?:src|href)=["'](\/_next\/(?:static|webpack)[^"']+)["']/g)]
          .map((match) => match[1])
          .filter((asset, index, values) => values.indexOf(asset) === index)
          .slice(0, 6);
        if (assets.length === 0) {
          resolve(true);
          return;
        }

        const assetResults = await Promise.all(assets.map((asset) => requestAsset(new URL(asset, target).toString(), Math.min(timeoutMs, 1500))));
        resolve(assetResults.every(Boolean));
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });

    req.on('error', () => { clearTimeout(deadline); resolve(false); });
  });
}

function requestAsset(target, timeoutMs = 1500, headersOnly = app.isPackaged) {
  return new Promise((resolve) => {
    const client = target.startsWith('https:') ? https : http;
    // The readiness probe runs in Node, outside Chromium's asset cache.
    // Avoid downloading the packaged JS and CSS a second time before paint.
    const req = client.request(target, { method: headersOnly ? 'HEAD' : 'GET' }, (res) => {
      res.resume();
      if (headersOnly && (res.statusCode === 405 || res.statusCode === 501)) {
        resolve(requestAsset(target, timeoutMs, false));
        return;
      }
      resolve(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 400));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function resolveDevAppTarget() {
  if (app.isPackaged || process.env.ELECTRON_URL) return getAppTarget();

  const configuredPort = Number(process.env.ETERX_PORT || process.env.PORT || 3000);
  const startPort = Number.isInteger(configuredPort) && configuredPort > 0 ? configuredPort : 3000;
  for (let port = startPort; port < startPort + 40; port += 1) {
    const candidate = `http://127.0.0.1:${port}`;
    if (await requestTarget(candidate, 1200)) {
      resolvedDevAppTarget = candidate;
      return candidate;
    }
  }
  throw new Error(`No healthy local EterX server found from port ${startPort} to ${startPort + 39}.`);
}

async function waitForHttpTarget(target, isCurrent = () => !isQuitting) {
  const configuredTimeout = Number(process.env.ETERX_BOOT_TIMEOUT_MS || 0);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : 120000;
  const start = Date.now();
  let retryDelay = app.isPackaged ? 80 : 450;

  while (timeoutMs === 0 || Date.now() - start < timeoutMs) {
    if (!isCurrent()) return;
    if (await requestTarget(target)) return;
    if (app.isPackaged && !packagedServer) {
      throw new Error('The bundled EterX runtime stopped before it became ready.');
    }
    await delay(retryDelay);
    retryDelay = Math.min(450, retryDelay * 2);
  }

  throw new Error(`App did not become ready within ${Math.round(timeoutMs / 1000)}s`);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function showStartupFailure(error, target) {
  logToFile(`[startup] Could not load ${target}: ${error?.message || error}`);
  await showSplashScreen({ recovery: true });
}

function clearBootRetry() {
  if (!bootRetryTimer) return;
  clearTimeout(bootRetryTimer);
  bootRetryTimer = null;
}

async function showSplashScreen({ recovery = false } = {}) {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  const splashWindow = mainWindow;
  const theme = readNativeTheme();

  // Clear any OS backdrop and align the window chrome with the solid black splash.
  applyNativeWindowTheme(theme);
  try {
    splashWindow.setBackgroundColor('#000000');
    if (process.platform !== 'darwin' && typeof splashWindow.setTitleBarOverlay === 'function') {
      splashWindow.setTitleBarOverlay({
        color: '#000000',
        symbolColor: '#D0D0D0',
        height: NATIVE_FRAME_HEIGHT,
      });
    }
  } catch (error) {
    console.warn('[EterX] Failed to apply splash chrome:', error);
  }
  const nativeBackdrop = false;
  await splashWindow.loadFile(path.join(__dirname, 'splash.html'), {
    // Keep the query small. Embedding the full PNG as a data URL can create a
    // 60KB+ file:// URL, which Chromium may reject on Windows with ERR_FAILED.
    query: {
      theme,
      recovery: recovery ? 'true' : 'false',
      backdrop: nativeBackdrop ? 'native' : 'solid',
      icon: getSplashIconUrl(),
      platform: process.platform === 'darwin'
        ? 'macos'
        : process.platform === 'win32'
          ? 'windows'
          : process.platform === 'linux'
            ? 'linux'
            : 'unknown',
    },
  });
  if (!isQuitting && mainWindowWantsVisible && mainWindow === splashWindow && !splashWindow.isDestroyed() && !splashWindow.isVisible()) {
    splashWindow.show();
  }
}

function scheduleBootRetry(delayMs = 900) {
  if (isQuitting || bootRetryTimer || !mainWindow || mainWindow.isDestroyed()) return;

  bootRetryTimer = setTimeout(() => {
    bootRetryTimer = null;
    bootApp({ showSplash: true, retryOnFailure: true });
  }, delayMs);
}

function isSettingsUrl(url = '') {
  return /\/settings(?:[?#/]|$)/.test(url);
}

function sendPetStatus(status) {
  const normalizeVolume = (value, fallback = 0) => {
    if (Array.isArray(value)) {
      return value
        .slice(0, 8)
        .map((entry) => Math.min(100, Math.max(0, Number(entry) || 0)));
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.min(100, Math.max(0, value));
    }
    return fallback;
  };
  latestPetStatus = {
    mode: petWindowMode,
    title: String(status?.title || 'EterX agent').slice(0, 160),
    text: String(status?.text ?? latestPetStatus?.text ?? '').slice(0, 500),
    isThinking: typeof status?.isThinking === 'boolean'
      ? status.isThinking
      : latestPetStatus?.isThinking === true,
    isMicMuted: typeof status?.isMicMuted === 'boolean'
      ? status.isMicMuted
      : latestPetStatus?.isMicMuted === true,
    isSpeakerMuted: typeof status?.isSpeakerMuted === 'boolean'
      ? status.isSpeakerMuted
      : latestPetStatus?.isSpeakerMuted === true,
    isCameraEnabled: typeof status?.isCameraEnabled === 'boolean'
      ? status.isCameraEnabled
      : latestPetStatus?.isCameraEnabled === true,
    isScreenSharing: typeof status?.isScreenSharing === 'boolean'
      ? status.isScreenSharing
      : latestPetStatus?.isScreenSharing === true,
    liveState: typeof status?.liveState === 'string'
      ? status.liveState
      : latestPetStatus?.liveState || 'listening',
    micVolume: normalizeVolume(status?.micVolume, latestPetStatus?.micVolume || 0),
    modelVolume: normalizeVolume(status?.modelVolume, latestPetStatus?.modelVolume || 0),
  };

  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet-status', latestPetStatus);
  }
}

function resizePetWindow(options = {}) {
  if (!petWindow || petWindow.isDestroyed()) return;

  const requestedSize = typeof options?.size === 'string' ? options.size : DEFAULT_PET_WINDOW_SIZE;
  const size = PET_WINDOW_SIZES[requestedSize] ? requestedSize : DEFAULT_PET_WINDOW_SIZE;
  const preset = PET_WINDOW_SIZES[size];
  const nextHeight = options?.replying ? preset.replyHeight : preset.height;
  const currentBounds = petWindow.getBounds();
  const workArea = screen.getDisplayMatching(currentBounds).workArea;
  const rightEdge = currentBounds.x + currentBounds.width;
  const nextX = Math.min(
    Math.max(rightEdge - preset.width, workArea.x),
    workArea.x + workArea.width - preset.width
  );
  const nextY = Math.min(
    Math.max(currentBounds.y, workArea.y),
    workArea.y + workArea.height - nextHeight
  );

  petWindow.setBounds({
    x: nextX,
    y: nextY,
    width: preset.width,
    height: nextHeight,
  });
}

const petMode = status => typeof status?.liveState === 'string' ? 'live' : 'monitor';

async function openPetWindow(owner, status) {
  const mode = petMode(status);
  if (petWindow && !petWindow.isDestroyed()) {
    // A second chat can use its inline controls without taking another
    // window's microphone controls or its session status.
    if (petWindowOwner !== owner || (petWindowMode === 'live' && mode !== 'live')) {
      throw new Error('The desktop overlay is already in use.');
    }
    const existing = petWindow;
    petWindowMode = mode;
    sendPetStatus(status);
    if (petWindowReadyPromise) await petWindowReadyPromise;
    if (petWindow !== existing || existing.isDestroyed()) {
      throw new Error('Live overlay became unavailable while opening.');
    }
    if (!existing.isVisible()) existing.showInactive();
    return;
  }

  const host = BrowserWindow.fromWebContents(owner);
  const anchorBounds = host && !host.isDestroyed()
    ? host.getBounds()
    : screen.getPrimaryDisplay().workArea;
  const workArea = screen.getDisplayMatching(anchorBounds).workArea;
  const windowWidth = 176;
  const windowHeight = 176;
  const preferredX = Math.round(anchorBounds.x + (anchorBounds.width - windowWidth) / 2);
  const preferredY = Math.round(anchorBounds.y + anchorBounds.height - windowHeight - 124);
  const initialX = Math.min(
    Math.max(preferredX, workArea.x),
    workArea.x + workArea.width - windowWidth
  );
  const initialY = Math.min(
    Math.max(preferredY, workArea.y),
    workArea.y + workArea.height - windowHeight
  );
  petWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: initialX,
    y: initialY,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    title: 'EterX Live Agent',
    webPreferences: {
      devTools: IS_DESKTOP_DEVELOPMENT,
      nodeIntegration: false,
      contextIsolation: true,
      // This overlay is purely visual. Let Chromium suspend its WebGL frame
      // loop whenever the window is hidden while keeping full speed onscreen.
      backgroundThrottling: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  const openingWindow = petWindow;
  let overlayShown = false;
  petWindowOwner = owner;
  petWindowMode = mode;
  latestPetStatus = null;
  sendPetStatus(status);
  const closeWithOwner = () => {
    if (petWindow === openingWindow) closePetWindow();
  };
  owner.once('destroyed', closeWithOwner);
  owner.once('render-process-gone', closeWithOwner);
  owner.once('did-navigate', closeWithOwner);
  openingWindow.webContents.once('render-process-gone', () => {
    if (!openingWindow.isDestroyed()) openingWindow.destroy();
  });
  const publishVisibility = () => {
    if (openingWindow.isDestroyed() || openingWindow.webContents.isDestroyed()) return;
    openingWindow.webContents.send('desktop-window-visibility-changed', openingWindow.isVisible() && !openingWindow.isMinimized());
  };
  for (const name of ['show', 'hide', 'restore', 'minimize']) openingWindow.on(name, publishVisibility);
  petWindow.setAlwaysOnTop(true, 'screen-saver');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  petWindow.setBackgroundColor('#00000000');
  // `forward: true` only forwards mouse movement on macOS. Click-through mode
  // here made the Live controls unreachable on Windows and Linux.
  petWindow.setIgnoreMouseEvents(false);
  if (process.platform !== 'linux') {
    petWindow.setContentProtection(true);
  } else {
    try { petWindow.setContentProtection(true); } catch { /* Optional on Linux WMs. */ }
  }
  const computerTaskModule = require('./computer-task');
  computerTaskModule.registerProtectedWindow(petWindow);
  openingWindow.on('closed', () => {
    owner.removeListener('destroyed', closeWithOwner);
    owner.removeListener('render-process-gone', closeWithOwner);
    owner.removeListener('did-navigate', closeWithOwner);
    computerTaskModule.unregisterProtectedWindow(openingWindow);
    if (petWindow !== openingWindow) return;
    petWindow = null;
    petWindowOwner = null;
    petWindowMode = null;
    latestPetStatus = null;
    // A failed initial load already rejects the open request. Sending a
    // close here would dismiss the in-page fallback at the same time.
    if (overlayShown && !owner.isDestroyed()) owner.send('pet-window-closed');
  });

  const readyPromise = openingWindow.loadURL(`${getAppTarget()}/live-overlay`);
  petWindowReadyPromise = readyPromise;
  try {
    await readyPromise;
    if (petWindow !== openingWindow || openingWindow.isDestroyed()) {
      throw new Error('Live overlay closed before it finished loading.');
    }
    sendPetStatus(latestPetStatus);
    openingWindow.showInactive();
    overlayShown = true;
  } catch (error) {
    if (!openingWindow.isDestroyed()) openingWindow.destroy();
    if (petWindow === openingWindow) petWindow = null;
    throw error;
  } finally {
    if (petWindowReadyPromise === readyPromise) petWindowReadyPromise = null;
  }
}

function closePetWindow() {
  const closing = petWindow;
  petWindow = null;
  petWindowReadyPromise = null;
  petWindowOwner = null;
  petWindowMode = null;
  latestPetStatus = null;
  if (closing && !closing.isDestroyed()) closing.close();
}

async function bootApp(options = {}) {
  if (isQuitting || bootInProgress || !mainWindow || mainWindow.isDestroyed()) return;
  const { showSplash = false, retryOnFailure = false } = options;
  const bootId = ++activeBootId;
  const bootWindow = mainWindow;
  const isCurrent = () => !isQuitting && bootId === activeBootId && mainWindow === bootWindow && !bootWindow.isDestroyed();
  bootInProgress = true;

  clearBootRetry();

  try {
    if (showSplash) {
      await showSplashScreen();
    }
    if (!isCurrent()) return;

    if (app.isPackaged && !process.env.ELECTRON_URL && (!packagedServer || packagedServer.killed)) {
      await startPackagedServer();
    }

    const target = await resolveDevAppTarget();
    if (!isCurrent()) return;

    if (isHttpTarget(target) && process.env.ETERX_DEV_PREWARMED !== '1') {
      await waitForHttpTarget(target, isCurrent);
    }

    if (isCurrent()) {
      // Keep the splash visible until navigation paints the matching app loader.
      applyNativeWindowTheme(readNativeTheme());
      await bootWindow.loadURL(target);
      if (!isCurrent()) return;
      clearBootRetry();
      bootFailureCount = 0;
      scheduleDesktopMaintenance();
      void finishDesktopUpdateInstallAttempt();
    }
  } catch (error) {
    if (!isCurrent()) return;
    // A replacement navigation is not a startup failure.
    if (error?.code === 'ERR_ABORTED' || error?.errno === -3) return;
    console.error('[EterX] Startup failed:', error);
    bootFailureCount += 1;
    const target = getAppTarget();
    if (retryOnFailure && isHttpTarget(target) && bootFailureCount < 3) {
      await showSplashScreen().catch(() => { });
      scheduleBootRetry(1200);
      return;
    }
    await showStartupFailure(error, target);
  } finally {
    if (bootId === activeBootId) bootInProgress = false;
  }
}

// Chat windows share the app runtime and durable store, but own their view/navigation.
ipcMain.handle('chat-window-open', async (event, chatId) => {
  if (!isTrustedRenderer(event.sender) || event.senderFrame !== event.sender.mainFrame
      || typeof chatId !== 'string' || !chatId.trim() || chatId.length > 200) {
    return { ok: false, error: 'Invalid chat window request.' };
  }
  const colors = nativeThemeColors(readNativeTheme());
  const chrome = process.platform === 'darwin'
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 }, titleBarOverlay: true }
    : { titleBarStyle: 'hidden', titleBarOverlay: { color: colors.titleBar, symbolColor: colors.titleSymbol, height: NATIVE_FRAME_HEIGHT } };
  const chatWindow = new BrowserWindow({
    width: 1400, height: 900, minWidth: 400, minHeight: 400,
    title: 'EterX', icon: getSystemIconPath(), backgroundColor: colors.background,
    ...chrome, show: false, autoHideMenuBar: true,
    webPreferences: {
      devTools: IS_DESKTOP_DEVELOPMENT, nodeIntegration: false,
      contextIsolation: true, backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  chatWindows.add(chatWindow);
  attachMacTitlebarControls(chatWindow, isTrustedAppUrl);
  registerNativeThemedWindow(chatWindow);
  attachNativeContextMenu(chatWindow);
  chatWindow.setMenuBarVisibility(false);
  const publishVisibility = () => {
    if (!chatWindow.isDestroyed() && !chatWindow.webContents.isDestroyed()) {
      const visible = chatWindow.isVisible() && !chatWindow.isMinimized();
      chatWindow.webContents.send('desktop-window-visibility-changed', visible);
      publishDispatchState();
      if (visible) chatGptSubscription?.refreshModelsIfDue();
    }
  };
  for (const name of ['show', 'hide', 'minimize', 'restore']) chatWindow.on(name, publishVisibility);
  chatWindow.webContents.on('dom-ready', publishVisibility);
  chatWindow.on('page-title-updated', event => { event.preventDefault(); });
  chatWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  chatWindow.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedAppUrl(url)) { event.preventDefault(); }
  });
  let closing = false;
  let flushed = false;
  chatWindow.on('close', event => {
    if (quitSaving) return event.preventDefault();
    if (isQuitting || flushed) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void requestRendererDurableFlush(15000, 2, { targetWindow: chatWindow }).then(ok => {
      closing = false;
      if (chatWindow.isDestroyed()) return;
      if (ok) { flushed = true; chatWindow.close(); }
      else void dialog.showMessageBox(chatWindow, { type: 'error', message: 'Your chat could not be saved yet. Please try closing this window again.' });
    });
  });
  chatWindow.on('closed', () => {
    chatWindows.delete(chatWindow);
    publishDispatchState();
    if (!chatWindows.size) finishHiddenClose();
  });
  try {
    const target = new URL(getAppTarget());
    target.searchParams.set('chat', chatId);
    await chatWindow.loadURL(target.toString());
    chatWindow.show();
    return { ok: true };
  } catch (error) {
    if (!chatWindow.isDestroyed()) chatWindow.destroy();
    return { ok: false, error: String(error?.message || 'Could not load chat window.') };
  }
});

function createWindow() {
  if (isQuitting || (mainWindow && !mainWindow.isDestroyed())) return;
  mainWindowWantsVisible = !mainClosedToBackground;
  bootFailureCount = 0;
  lastPublishedMainWindowVisibility = undefined;
  lastDispatchState = undefined;
  const initialNativeTheme = readNativeTheme();
  const initialNativeColors = nativeThemeColors(initialNativeTheme);
  const windowChrome = process.platform === 'darwin'
    ? {
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 14, y: 12 },
        titleBarOverlay: true,
      }
    : {
        titleBarStyle: 'hidden',
        titleBarOverlay: {
          color: initialNativeColors.titleBar,
          symbolColor: initialNativeColors.titleSymbol,
          height: NATIVE_FRAME_HEIGHT,
        },
      };

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 400,
    minHeight: 400,
    backgroundColor: initialNativeColors.background,
    // Keep the app identifiable in native task switchers and window previews.
    title: 'EterX',
    icon: getSystemIconPath(),
    ...windowChrome,
    show: false,
    webPreferences: {
      devTools: IS_DESKTOP_DEVELOPMENT,
      nodeIntegration: false,
      contextIsolation: true,
      // Scheduled-task admission and gateway delivery reconciliation must
      // continue while the window is hidden. Individual visual components
      // suspend their own paint loops without throttling these timers.
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  attachMacTitlebarControls(mainWindow, isTrustedAppUrl);
  if (process.platform !== 'darwin' && fs.existsSync(getSystemIconPath())) {
    mainWindow.setIcon(nativeImage.createFromPath(getSystemIconPath()));
  }
  registerNativeThemedWindow(mainWindow);
  applySystemIconToAllWindows();
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if ((input.control && input.shift && input.key.toLowerCase() === 'i') || input.key === 'F12') {
      if (IS_DESKTOP_DEVELOPMENT) mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    mainWindow.setTitle('EterX');
  });
  attachNativeContextMenu(mainWindow);
  mainWindow.setMenuBarVisibility(false);
  mainWindow.setAutoHideMenuBar(true);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    const settingsWindow = isSettingsUrl(url);
    if (!settingsWindow) {
      return { action: 'deny' };
    }

    const colors = settingsThemeColors(readNativeTheme());
    const childWindowChrome = process.platform === 'darwin'
      ? {
          // Keep native macOS traffic lights inset cleanly in the sidebar top
          // strip and expose Window Controls Overlay metrics to the renderer.
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 14, y: 12 },
          titleBarOverlay: true,
        }
      : {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: colors.titleBar,
            symbolColor: colors.titleSymbol,
            height: NATIVE_FRAME_HEIGHT,
          },
        };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 900,
        height: 650,
        minWidth: 900,
        minHeight: 620,
        backgroundColor: colors.background,
        title: 'Settings',
        icon: getSystemIconPath(),
        ...childWindowChrome,
        autoHideMenuBar: true,
        webPreferences: {
          devTools: IS_DESKTOP_DEVELOPMENT,
          nodeIntegration: false,
          contextIsolation: true,
          preload: path.join(__dirname, 'preload.js'),
        },
      },
    };
  });

  mainWindow.webContents.on('did-create-window', (childWindow, details) => {
    if (isSettingsUrl(details?.url || '')) {
      settingsWindows.add(childWindow);
      childWindow.setTitle('Settings');
    }
    registerNativeThemedWindow(childWindow);
    attachNativeContextMenu(childWindow);
    childWindow.setMenuBarVisibility(false);
    childWindow.setAutoHideMenuBar(true);
  });

  // Clear development assets only. Release updates receive a new Next build
  // identity, so clearing the production cache here only slows every launch.
  if (!app.isPackaged && mainWindow && mainWindow.webContents) {
    mainWindow.webContents.session.clearCache().catch((err) => {
      console.warn('[EterX] Failed to clear web contents session cache:', err);
    });
  }

  // Serialize the first navigation. Starting bootApp while loadFile(splash)
  // is still in flight can let the splash finish after the app URL and leave
  // a visible but non-interactive startup window on slower Macs.
  const startingWindow = mainWindow;
  const startingBootId = activeBootId;
  void showSplashScreen()
    .catch((error) => {
      console.error('[EterX] Could not load startup screen:', error);
      if (!isQuitting && mainWindowWantsVisible && mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
    })
    .then(() => {
      if (!isQuitting && activeBootId === startingBootId && mainWindow === startingWindow && !startingWindow.isDestroyed()) {
        return bootApp({ retryOnFailure: true });
      }
    });

  mainWindow.webContents.on('did-fail-load', (_event, _errorCode, _errorDescription, validatedURL, isMainFrame) => {
    // loadURL's rejection owns boot failures. Handling the event too starts
    // competing splash navigations, including for intentional ERR_ABORTED.
    if (isQuitting || bootInProgress || _errorCode === -3 || !isMainFrame || !isTrustedAppUrl(validatedURL)) return;
    scheduleBootRetry(900);
  });

  if (typeof mainWindow.webContents.session.setDisplayMediaRequestHandler === 'function') {
    mainWindow.webContents.session.setDisplayMediaRequestHandler(async (request, callback) => {
      try {
        if (!isTrustedRenderer(mainWindow.webContents, request.securityOrigin)) {
          callback({});
          return;
        }
        const confirmation = await dialog.showMessageBox(mainWindow, {
          type: 'question',
          title: 'Share your screen with EterX Live?',
          message: 'EterX Live requested visual access to your screen.',
          detail: 'Your screen is sampled only while the visible Live sharing control is active. You can stop sharing at any time.',
          buttons: ['Share screen', 'Cancel'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        });
        if (confirmation.response !== 0) {
          callback({});
          return;
        }
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false,
        });
        const primaryDisplay = screen.getPrimaryDisplay();
        const source = sources.find(candidate => candidate.display_id === String(primaryDisplay.id)) || sources[0];
        callback(source ? { video: source } : {});
      } catch {
        callback({});
      }
    }, { useSystemPicker: true });
  }

  mainWindow.on('close', closeMainWindow);

  mainWindow.on('hide', () => {
    clearTimeout(desktopResumeRetry);
    stopAutomaticDesktopUpdateChecks();
    publishMainWindowVisibility();
  });
  mainWindow.on('minimize', () => {
    stopAutomaticDesktopUpdateChecks();
    publishMainWindowVisibility();
  });
  mainWindow.on('show', () => {
    mainClosedToBackground = false;
    mainWindowWantsVisible = true;
    publishMainWindowVisibility();
    void notifyDesktopResume();
  });
  mainWindow.on('restore', () => {
    publishMainWindowVisibility();
    void notifyDesktopResume();
  });
  mainWindow.webContents.on('dom-ready', publishMainWindowVisibility);
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && isTrustedAppUrl(mainWindow.webContents.getURL())) {
      void remoteAccess.resume({ reloaded: true });
      if (mainClosedToBackground && desktopAdmissionNeedsResume) finishHiddenClose();
      void machines.load().catch(() => {}); // Settings reports keychain failures.
      clearBootRetry();
      bootFailureCount = 0;
    }
    publishMainWindowVisibility();
    if (mainWindow?.isVisible()) void notifyDesktopResume();
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || details.reason === 'clean-exit') return;
    if (details.reason === 'killed') {
      logToFile('[renderer] Renderer was terminated; quitting the desktop session.');
      app.quit();
      return;
    }
    const now = Date.now();
    while (rendererCrashTimes.length && now - rendererCrashTimes[0] > 60000) rendererCrashTimes.shift();
    if (rendererCrashTimes.length >= 3) {
      logToFile('[renderer] Repeated crashes; ending the desktop session.');
      app.quit();
      return;
    }
    rendererCrashTimes.push(now);
    // The server still owns running agents. Restore only their view and
    // scheduler; never restart an execution because its renderer crashed.
    logToFile(`[renderer] Recovering the chat view after ${details.reason}.`);
    scheduleBootRetry(500);
  });

  mainWindow.on('closed', function () {
    clearBootRetry();
    activeBootId += 1;
    bootInProgress = false;
    mainWindowWantsVisible = false;
    stopAutomaticDesktopUpdateChecks();
    mainWindow = null;
  });
}

// IPC: Native folder dialog for Code view
ipcMain.handle('select-folder', async event => {
  const target = BrowserWindow.fromWebContents(event.sender);
  if (!target || event.senderFrame !== event.sender.mainFrame || !isTrustedRenderer(event.sender)) {
    throw new Error('Folder selection is unavailable in this window.');
  }
  const result = await dialog.showOpenDialog(target, {
    properties: ['openDirectory'],
    title: 'Select Project Folder'
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// IPC: Native files dialog
ipcMain.handle('select-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    title: 'Select Files to Pin'
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths;
});

// IPC: List folder contents for browsing
ipcMain.handle('list-folder', async (event, folderPath) => {
  try {
    const entries = fs.readdirSync(folderPath, { withFileTypes: true });
    return entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map(e => {
        const full = path.join(folderPath, e.name);
        let isProject = false;
        try {
          const files = fs.readdirSync(full);
          isProject = files.some(f => ['package.json', 'Cargo.toml', 'go.mod', '.git', 'tsconfig.json', 'pyproject.toml'].includes(f));
        } catch { }
        return { name: e.name, path: full, isProject };
      })
      .sort((a, b) => (a.isProject === b.isProject ? a.name.localeCompare(b.name) : a.isProject ? -1 : 1));
  } catch { return []; }
});

// IPC: Get native OS file icon
ipcMain.handle('get-file-icon', async (event, filePath) => {
  try {
    if (!filePath) return null;
    const icon = await app.getFileIcon(filePath, { size: 'large' });
    return icon.toDataURL();
  } catch (err) {
    console.error('Failed to get file icon:', err);
    return null;
  }
});

// IPC: Prepare a page layout with the host's installed document converter.
ipcMain.handle('workspace-document-layout', async (event, filePath) => {
  if (!isTrustedRenderer(event.sender) || event.senderFrame !== event.sender.mainFrame) return { error: 'unsupported' };
  try { return await require('./document-preview').convertDocumentToPdf(app, filePath); }
  catch (error) { logToFile(`[document-preview] ${error?.message || error}`); return { error: 'failed' }; }
});


// IPC: Native System Notifications
ipcMain.handle('show-notification', (event, title, body) => {
  const { Notification } = require('electron');
  if (Notification.isSupported()) {
    new Notification({
      title,
      body,
    }).show();
  }
});

// Clipboard IPC is the reliable desktop path for packaged WebContents. In
// particular, macOS can reject navigator.clipboard when the renderer is
// loaded from a local app URL rather than a secure web origin. Keep text and
// image access native so renderer copy/paste never depends on Chromium's
// permission state.
ipcMain.handle('clipboard-write-text', (_event, value) => {
  try {
    clipboard.writeText(String(value ?? ''));
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('clipboard-write-png', (_event, dataUrl) => {
  try {
    const value = String(dataUrl ?? '');
    if (!value.startsWith('data:image/png;base64,')) return false;
    const image = nativeImage.createFromDataURL(value);
    if (image.isEmpty()) return false;
    clipboard.writeImage(image);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('clipboard-read-text', () => {
  try {
    return clipboard.readText();
  } catch {
    return '';
  }
});

// Chromium may expose an empty ClipboardEvent for images copied from native
// macOS/Windows/Linux apps. Read the native image here so the composer can
// turn screenshots and copied images into normal uploadable attachments.
ipcMain.handle('clipboard-read-image', () => {
  try {
    const image = clipboard.readImage();
    if (!image || image.isEmpty()) return null;
    return image.toDataURL();
  } catch {
    return null;
  }
});

function decodeNativeOpenPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null;

  let target = rawPath.trim().replace(/^<([\s\S]*)>$/, '$1');
  if ((target.startsWith('"') && target.endsWith('"')) ||
      (target.startsWith("'") && target.endsWith("'"))) {
    target = target.slice(1, -1).trim();
  }

  const localLink = target.match(/^#?eterx-local-file:([\s\S]*)$/i);
  if (localLink) {
    try {
      target = decodeURIComponent(localLink[1]);
    } catch {
      target = localLink[1];
    }
  }

  if (/^file:/i.test(target)) {
    try {
      target = fileURLToPath(target);
    } catch {
      // Chromium can serialize a Windows drive URL as file://C:/path. Repair
      // that form before rejecting the target as an invalid native path.
      const windowsFileUrl = target.match(/^file:(?:\/){2,3}([A-Za-z]:[\\/][\s\S]*)$/i);
      if (!windowsFileUrl) return null;
      try {
        target = decodeURIComponent(windowsFileUrl[1]).replace(/\//g, '\\');
      } catch {
        target = windowsFileUrl[1].replace(/\//g, '\\');
      }
    }
  }

  if (target === '~') target = app.getPath('home');
  else if (/^~[\\/]/.test(target)) target = path.join(app.getPath('home'), target.slice(2));

  if (target.includes('\0') || !path.isAbsolute(target)) return null;
  if (process.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(target)) return null;
  if (process.platform !== 'win32' && /^(?:[A-Za-z]:|\\\\)/.test(target)) return null;
  return path.normalize(target);
}

function getExistingNativeOpenTarget(rawPath) {
  const targetPath = decodeNativeOpenPath(rawPath);
  if (!targetPath) return null;
  if (fs.existsSync(targetPath)) return targetPath;

  return null;
}

// Open local file and folder links through the operating system. Packaged
// builds use this IPC path while browser development uses /api/files/open.
ipcMain.handle('open-path', async (_event, rawPath) => {
  try {
    const target = getExistingNativeOpenTarget(rawPath);
    if (!target) return false;

    // Electron dispatches files and directories through the native association
    // on Windows, macOS, and Linux and reports an actual open failure.
    const error = await shell.openPath(target);
    if (!error) return true;
    logToFile(`[open-path] Could not open ${target}: ${error}`);
    return false;
  } catch (error) {
    logToFile(`[open-path] Failed: ${error?.message || error}`);
    return false;
  }
});

ipcMain.handle('open-external', async (event, url) => {
  await shell.openExternal(url);
});

let rendererReloadPending = false;
ipcMain.handle('app-reload', async (event) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  if (chatWindows.has(senderWindow) && isTrustedRenderer(event.sender)) {
    if (!await requestRendererDurableFlush(15000, 1, { targetWindow: senderWindow })) return false;
    senderWindow.webContents.reload();
    return true;
  }
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
  if (rendererReloadPending || bootInProgress || isQuitting || desktopRestartPending || desktopUpdateInstallPromise) return false;
  rendererReloadPending = true;
  try {
    if (isTrustedRenderer(event.sender) && !await requestRendererDurableFlush()) return false;
    bootFailureCount = 0;
    await bootApp({ showSplash: true, retryOnFailure: true });
    return true;
  } finally {
    rendererReloadPending = false;
  }
});

ipcMain.handle('app-restart', async () => {
  if (desktopRestartPending || rendererReloadPending || isQuitting || desktopUpdateInstallPromise || desktopUpdateRecoveryPromise) return false;
  desktopRestartPending = true;
  try {
    if (IS_DESKTOP_DEVELOPMENT) {
      if (!await requestRendererDurableFlush()) return false;
      mainWindow?.webContents.reloadIgnoringCache();
      return true;
    }
    const saved = await prepareDesktopClose(false, { requireSave: true });
    if (isQuitting || !saved) return false;
    // A mounted AppImage executable disappears on exit. Reopen the
    // original launcher and bring explicit restarts to the foreground.
    const args = process.argv.slice(1).filter(arg => arg !== '--background' && arg !== '--updated');
    const execPath = process.platform === 'linux' && process.env.APPIMAGE;
    app.relaunch(execPath ? { execPath, args } : { args });
    isQuitting = true;
    // Start shutdown now. stopDesktopServices joins this same operation
    // alongside the other services under the restart deadline.
    void stopPackagedServer(3500);
    quitForDesktopRestart();
    return true;
  } catch (error) {
    logToFile(`[shutdown] Could not restart EterX: ${error?.message || error}`);
    return false;
  } finally {
    desktopRestartPending = false;
    if (!isQuitting && !IS_DESKTOP_DEVELOPMENT) void notifyDesktopResume();
  }
});

ipcMain.handle('app-close', async (event) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  if (chatWindows.has(senderWindow)) {
    senderWindow.close();
    return { hiddenToTray: false };
  }
  const hiddenToTray = desktopBackgroundPolicy().keepRuntime;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  else app.quit();
  return { hiddenToTray };
});

ipcMain.handle('native-theme-get', () => readNativeTheme());
ipcMain.handle('device-name-get', (event) => {
  if (event.senderFrame !== event.sender.mainFrame || !isTrustedRenderer(event.sender)) return null;
  return require('node:os').hostname();
});

ipcMain.on('native-theme-bootstrap', (event) => {
  event.returnValue = readNativeTheme();
});

ipcMain.on('native-theme-set', (_event, theme) => {
  applyNativeWindowTheme(theme);
});

// Preferences use direct main-process AppData access in desktop builds. This
// stays available while the packaged web server is starting or stopping and
// uses the same OS-native data root on Windows, macOS, and Linux.
ipcMain.handle('renderer-preferences-get', async () => {
  try {
    await rendererPreferencesWriteChain.catch(() => undefined);
    return { ok: true, values: (await readPreferenceSnapshot()).values };
  } catch (error) {
    logToFile(`[preferences] Could not load renderer preferences: ${error?.message || error}`);
    return { ok: false, error: error?.message || 'Could not load desktop preferences.' };
  }
});

ipcMain.handle('renderer-preferences-update', async (_event, update) => {
  try {
    await queueRendererPreferencesUpdate(update);
    return { ok: true };
  } catch (error) {
    logToFile(`[preferences] Could not save renderer preferences: ${error?.message || error}`);
    return { ok: false, error: error?.message || 'Could not save desktop preferences.' };
  }
});

// Desktop credentials stay out of renderer storage. Electron encrypts this
// AppData payload with the operating system credential store.
ipcMain.handle('secure-runtime-settings-get', async () => {
  await secureRuntimeSettingsWrites;
  return readSecureRuntimeSettings();
});

ipcMain.handle('secure-runtime-settings-save', (_event, settings) =>
  queueSecureRuntimeSettingsMutation(() => writeSecureRuntimeSettings(settings)));

ipcMain.handle('secure-runtime-settings-clear', () =>
  queueSecureRuntimeSettingsMutation(() => clearSecureRuntimeSettings()));

function registerChatGptSubscriptionHandler(channel, operation) {
  ipcMain.handle(`chatgpt-subscription-${channel}`, (event, argument) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || !isTrustedAppUrl(event.senderFrame.url)) return null;
    return chatGptSubscription ? operation(chatGptSubscription, argument) : null;
  });
}

registerChatGptSubscriptionHandler('state', subscription => subscription.state());
registerChatGptSubscriptionHandler('sign-in', (subscription, id) =>
  id == null || typeof id === 'string' ? subscription.signIn(id ?? null) : null);
registerChatGptSubscriptionHandler('cancel', subscription => subscription.cancelSignIn());
registerChatGptSubscriptionHandler('refresh', subscription => subscription.refreshModels());
registerChatGptSubscriptionHandler('switch-account', (subscription, request) =>
  typeof request?.id === 'string' && ['idle', 'stop', 'resume'].includes(request.mode)
    ? subscription.switchAccount(request.id, request.mode) : null);
registerChatGptSubscriptionHandler('remove-account', (subscription, id) =>
  typeof id === 'string' ? subscription.removeAccount(id) : null);
registerChatGptSubscriptionHandler('disconnect', (subscription, id) =>
  typeof id === 'string' ? subscription.disconnect(id) : null);
registerChatGptSubscriptionHandler('disconnect-all', subscription => subscription.disconnectAll());
registerChatGptSubscriptionHandler('dismiss-plan-welcome', subscription => subscription.dismissPlanWelcome());
registerChatGptSubscriptionHandler('retry', subscription => subscription.retryLoad());
registerChatGptSubscriptionHandler('reset-store', subscription => subscription.resetStore());

const ANTIGRAVITY_ACTIONS = new Set(['state', 'watch', 'detect', 'binary', 'install', 'sign-in', 'submit-code', 'cancel', 'refresh', 'refresh-usage', 'sign-out', 'disconnect-all', 'switch', 'remove']);
ipcMain.handle('antigravity-provider', (event, input) => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isTrustedAppUrl(event.senderFrame.url)) return null;
  const { action, accountId, label, code, binaryPath, revision } = input || {};
  if (!ANTIGRAVITY_ACTIONS.has(action) || (action === 'submit-code' && (typeof code !== 'string' || code.length > 8192))) return null;
  return requestDesktopSubscription('/api/settings/antigravity', {
    action, code: action === 'submit-code' ? code : undefined,
    refreshCatalog: action === 'watch' && canRefreshModelCatalogs(),
    accountId: typeof accountId === 'string' ? accountId.slice(0, 80) : undefined,
    label: typeof label === 'string' ? label.slice(0, 80) : undefined,
    binaryPath: action === 'binary' && typeof binaryPath === 'string' ? binaryPath.slice(0, 1024) : undefined,
    revision: typeof revision === 'string' ? revision.slice(0, 96) : undefined,
  }, action === 'watch' ? 27_000 : action === 'refresh-usage' ? 25_000 : 12_000, 'EterX could not reach the Antigravity connection.');
});

ipcMain.handle('subscription-choose-cli', async event => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isTrustedAppUrl(event.senderFrame.url)) return null;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window) return null;
  const result = await dialog.showOpenDialog(window, {
    title: 'Choose the provider CLI executable',
    properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'],
    ...(process.platform === 'win32' && {
      filters: [{ name: 'CLI executables', extensions: ['exe', 'cmd', 'bat', 'ps1'] }],
    }),
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

const NATIVE_PROVIDER_ACTIONS = new Set(['watch', 'detect', 'install', 'refresh', 'refresh-usage', 'binary', 'sign-in', 'link-cli', 'switch', 'cancel', 'sign-out', 'remove', 'clear']);
const NATIVE_PROVIDERS = new Set(['cursor', 'grok-build', 'claude-code', 'codex']);
ipcMain.handle('native-provider', (event, input) => {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isTrustedAppUrl(event.senderFrame.url)) return null;
  const { action, provider } = input || {};
  if (!NATIVE_PROVIDER_ACTIONS.has(action) || (action !== 'watch' && !NATIVE_PROVIDERS.has(provider))) return null;
  const value = (field, max) => typeof input[field] === 'string' ? input[field].slice(0, max) : undefined;
  return requestDesktopSubscription('/api/settings/native-providers', {
    action, provider, accountId: value('accountId', 80), label: value('label', 80),
    codexMode: provider === 'codex' && ['auto', 'http'].includes(input.codexMode) ? input.codexMode : undefined,
    refreshCatalog: action === 'watch' && canRefreshModelCatalogs(),
    apiKey: action === 'sign-in' && provider === 'cursor' ? value('apiKey', 4096) : undefined,
    binaryPath: value('binaryPath', 1024), revision: value('revision', 96),
  }, action === 'watch' ? 27_000 : 12_000, 'EterX could not reach the provider connection.');
});

ipcMain.handle('gateway-dispatch-get', event => {
  if (event.sender !== mainWindow?.webContents) return null;
  return { config: gatewayDaemon?.publicConfig(), status: gatewayDaemon?.status() };
});
ipcMain.handle('gateway-activity-get', () => ({
  status: gatewayDaemon?.status() || null,
  conversations: gatewayDaemon?.store.listConversations() || [],
  approvals: gatewayDaemon?.store.listApprovals() || [],
}));
ipcMain.handle('gateway-get-state', async () => ({
  available: await secureStorageAvailable(),
  telegramClientVersion: TELEGRAM_CLIENT_VERSION,
  config: gatewayDaemon?.publicConfig() || normalizeGatewayConfig(DEFAULT_GATEWAY_CONFIG),
  status: gatewayDaemon?.status() || null,
  conversations: gatewayDaemon?.store.listConversations() || [],
  events: gatewayDaemon?.store.listEvents(100) || [],
}));

let telegramBotMutation = Promise.resolve();
const serializeTelegramBotMutation = (work) => {
  const result = telegramBotMutation.then(work, work);
  telegramBotMutation = result.catch(() => undefined);
  return result;
};
ipcMain.handle('telegram-bot-save', (_event, raw) => serializeTelegramBotMutation(async () => {
  const requestId = crypto.randomUUID();
  let stage = 'Open desktop gateway';
  let token = '';
  try {
    if (!gatewayDaemon) throw new Error('The desktop gateway is still starting.');
    if (gatewayDaemon.externalRunning) throw new Error('Another EterX instance is running the gateway. Close that instance, then reconnect from this window.');
    const previous = gatewayDaemon.config.telegramBots.find(bot => bot.id === raw?.id);
    stage = 'Read bot token';
    token = normalizeTelegramToken(raw?.token) || previous?.token || '';
    if (!token) throw new Error('Paste the API token from @BotFather.');
    stage = 'Read bot settings';
    if (!raw?.name?.trim() || !raw?.model?.provider || !raw?.model?.modelId) throw new Error('Choose a name and a configured model.');
    if (gatewayDaemon.config.platforms.telegram.token === token || gatewayDaemon.config.telegramBots.some(bot => bot.id !== raw?.id && bot.token === token)) throw new Error('This token already belongs to another connection in EterX.');
    // Editing a role/model or pausing must work while the device is offline.
    // New or replaced credentials are always verified against Telegram first.
    let identity = { id: previous?.telegramId, username: previous?.username };
    if (token !== previous?.token || !identity.id || !identity.username) {
      stage = 'Verify token with Telegram';
      const verified = await verifyTelegramToken(token);
      token = verified.token;
      identity = verified.identity;
    }
    stage = 'Save bot settings';
    if (previous?.telegramId && previous.telegramId !== String(identity.id)) throw new Error('This token is for a different bot. Add it as a new bot.');
    if (gatewayDaemon.config.telegramBots.some(bot => bot.id !== previous?.id && bot.telegramId === String(identity.id))) throw new Error('This Telegram bot is already connected. Edit that bot to replace its token or change its role.');
    const bot = { ...raw, id: previous?.id || crypto.randomUUID(), token, username: identity.username, telegramId: String(identity.id) };
    const bots = [...gatewayDaemon.config.telegramBots.filter(item => item.id !== bot.id), bot];
    if (bots.length > 30) throw new Error('You can connect up to 30 bots on this device.');
    const current = savedGatewaySettings;
    const firstSetup = !current.enabled && !current.backgroundConfigured;
    const saved = await writeGatewaySettings({
      ...current, controlToken: gatewayDaemon.config.controlToken, enabled: true, telegramBots: bots,
      // Preserve the master switch and its saved options even while it is off.
      // Connecting Channels alone does not opt in to chats or schedules.
      keepActiveChatsOnClose: !firstSetup && current.keepActiveChatsOnClose,
      runScheduledTasksInBackground: !firstSetup && current.runScheduledTasksInBackground,
    });
    if (!saved.ok) throw new Error(saved.error || 'Could not save bot settings.');
    stage = 'Start bot connection';
    const state = await gatewayDaemon.configure(saved.settings);
    ensureBackgroundTray();
    return { ok: true, id: bot.id, ...state };
  } catch (error) {
    // Keep only explicit, bounded metadata. Never log the request URL, token,
    // response body, raw network error or error stack for credential setup.
    const diagnostic = {
      client: TELEGRAM_CLIENT_VERSION,
      requestId,
      time: new Date().toISOString(),
      stage,
      code: typeof error?.code === 'number' || /^[A-Z_0-9]{1,80}$/.test(String(error?.code || '')) ? error.code : undefined,
      method: /^[a-zA-Z]{1,40}$/.test(String(error?.method || '')) ? error.method : undefined,
      httpStatus: Number.isInteger(error?.httpStatus) ? error.httpStatus : undefined,
      telegramCode: Number.isInteger(error?.telegramCode) ? error.telegramCode : undefined,
      networkCode: /^ERR_[A-Z_]{3,80}$/.test(String(error?.networkCode || '')) ? error.networkCode : undefined,
    };
    logToFile(`[telegram-bot-save] ${JSON.stringify(diagnostic)}`);
    return { ok: false, error: safeTelegramError(error?.message || 'Could not save bot.', token), code: diagnostic.code, retryAfter: error?.retryAfter, diagnostic };
  }
}));
ipcMain.handle('telegram-bot-pair', (_event, id) => {
  try { return { ok: true, ...gatewayDaemon.telegramBots.pairing(String(id)) }; }
  catch (error) { return { ok: false, error: error?.message || 'Could not create pairing link.' }; }
});
ipcMain.handle('telegram-bot-remove', (_event, id) => serializeTelegramBotMutation(async () => {
  try {
    const saved = await writeGatewaySettings({
      ...savedGatewaySettings, controlToken: gatewayDaemon.config.controlToken,
      telegramBots: gatewayDaemon.config.telegramBots.filter(bot => bot.id !== id),
    });
    if (!saved.ok) return saved;
    const state = await gatewayDaemon.configure(saved.settings);
    delete gatewayDaemon.telegramBots.data.owners[id];
    gatewayDaemon.telegramBots.pairings.delete(id);
    gatewayDaemon.telegramBots.persist();
    return { ok: true, ...state };
  } catch (error) { return { ok: false, error: error?.message || 'Could not disconnect bot.' }; }
}));

ipcMain.handle('gateway-save-config', (_event, raw) => saveGatewayConfig(raw));
ipcMain.handle('desktop-background-get', () => ({
  ...desktopBackgroundPolicy(), running: Boolean(gatewayDaemon?.status().running),
}));
ipcMain.handle('desktop-background-set', async (event, mode, value) => {
  if (event.senderFrame !== event.sender.mainFrame || !isTrustedRenderer(event.sender)) {
    return { ok: false, error: 'Background settings access denied.' };
  }
  const result = await saveGatewayConfig(current => changeBackgroundMode(current, mode, value, remoteAccess.isConfigured()));
  return { ok: result.ok, error: result.error, policy: desktopBackgroundPolicy(), running: Boolean(result.status?.running) };
});
function saveGatewayConfig(raw) {
  const operation = serializeTelegramBotMutation(async () => {
    if (!gatewayDaemon) return { ok: false, error: 'Gateway daemon is not ready.' };
    try {
      // All writers use the same serialized, decrypted snapshot. A second
      // settings window must not restore credentials or stale switches.
      const current = savedGatewaySettings;
      const backgroundEdit = typeof raw === 'function';
      const incoming = backgroundEdit ? raw(current) : raw && typeof raw === 'object' ? raw : {};
      const merged = {
        ...current, ...incoming, controlToken: gatewayDaemon.config.controlToken,
        telegramBots: gatewayDaemon.config.telegramBots, platforms: { ...current.platforms },
      };
      if (!backgroundEdit) {
        merged.backgroundConfigured = current.backgroundConfigured || typeof incoming.keepRunningOnClose === 'boolean' || incoming.launchAtLogin === true;
        merged.backgroundExplicit = incoming.keepRunningOnClose ?? current.backgroundExplicit;
        if (!current.enabled && !current.backgroundConfigured && (merged.enabled || merged.backgroundConfigured)) {
          merged.keepActiveChatsOnClose = incoming.keepActiveChatsOnClose === true;
          merged.runScheduledTasksInBackground = incoming.runScheduledTasksInBackground === true;
        }
        if (incoming.launchAtLogin === true) {
          merged.keepRunningOnClose = true;
        }
      }
      if (!backgroundPolicy(merged).keepRuntime) merged.launchAtLogin = false;
      const secretFields = ['token', 'webhookSecret', 'appSecret', 'publicKey', 'password', 'appPassword', 'emailPassword'];
      for (const platform of GATEWAY_PLATFORMS) {
        if (!incoming.platforms?.[platform]) continue;
        const previous = current.platforms?.[platform] || {};
        const next = incoming.platforms?.[platform] || {};
        merged.platforms[platform] = { ...previous, ...next };
        for (const field of secretFields) {
          if (typeof next[field] !== 'string' || !next[field].trim()) {
            if (Object.hasOwn(previous, field)) merged.platforms[platform][field] = previous[field];
            else delete merged.platforms[platform][field];
          }
        }
      }
      // A local-only preference change must remain available even if a
      // previously configured channel now needs its credentials repaired.
      const settings = normalizeGatewayConfig(merged);
      if (!backgroundEdit || (!current.enabled && merged.enabled)) validateGatewayConfig(settings);
      const loginChanged = merged.launchAtLogin !== current.launchAtLogin;
      if (loginChanged) {
        const startup = setGatewayLaunchAtLogin(merged.launchAtLogin);
        if (!startup.ok) return startup;
      }
      const saved = await writeGatewaySettings(settings);
      if (!saved.ok) {
        if (loginChanged) setGatewayLaunchAtLogin(current.launchAtLogin);
        return saved;
      }
      const state = await gatewayDaemon.configure(saved.settings);
      publishGatewayEvent('gateway-dispatch-changed');
      return { ok: true, ...state };
    } catch (error) {
      return { ok: false, error: error?.message || 'Could not save gateway configuration.' };
    }
  });
  pendingBackgroundSave = operation;
  return operation.finally(() => {
    if (pendingBackgroundSave !== operation) return;
    pendingBackgroundSave = null;
    finishHiddenClose();
  });
}

ipcMain.handle('gateway-start', async () => gatewayDaemon?.start());
ipcMain.handle('gateway-stop', async () => gatewayDaemon?.stop());
ipcMain.handle('gateway-list-events', (_event, limit) => gatewayDaemon?.store.listEvents(Number(limit) || 100) || []);
ipcMain.handle('gateway-claim-inputs', (_event, limit) => {
  if (!gatewayDaemon) return [];
  const enabledBots = new Set(gatewayDaemon.config.telegramBots.filter(bot => bot.enabled).map(bot => bot.id));
  return gatewayDaemon.store.listPending(Number(limit) || 25, event => event.botId ? enabledBots.has(event.botId) : gatewayDaemon.canDispatch(event));
});
ipcMain.handle('gateway-ack-input', (_event, eventId) => gatewayDaemon?.store.acknowledge(String(eventId || '')) || false);
ipcMain.handle('gateway-list-conversations', () => gatewayDaemon?.store.listConversations() || []);
ipcMain.handle('gateway-mark-read', (_event, conversationId) => gatewayDaemon?.store.markRead(String(conversationId || '')) || false);
ipcMain.handle('gateway-list-approvals', () => gatewayDaemon?.store.listApprovals() || []);
ipcMain.handle('gateway-resolve-approval', (_event, identityId, approved) => gatewayDaemon?.store.resolveApproval(String(identityId || ''), Boolean(approved)) || false);
ipcMain.handle('gateway-call-bridge-tool', async (_event, name, args) => gatewayDaemon?.callBridgeTool(String(name || ''), args || {}));
ipcMain.handle('gateway-get-mcp-connection', () => {
  if (!gatewayDaemon) return null;
  const url = `http://${gatewayDaemon.config.host}:${gatewayDaemon.config.port}/mcp`;
  return {
    name: 'eterx-gateway',
    transport: 'streamable-http',
    url,
    token: gatewayDaemon.config.controlToken,
    headers: { Authorization: `Bearer ${gatewayDaemon.config.controlToken}` },
  };
});
ipcMain.handle('gateway-send-message', async (_event, platform, target, text) => {
  if (!gatewayDaemon) throw new Error('Gateway daemon is not ready.');
  return gatewayDaemon.deliverMessage(String(platform || ''), target || {}, String(text || ''));
});
ipcMain.handle('gateway-deliver-agent-reply', async (_event, request) => {
  if (!gatewayDaemon) throw new Error('Gateway daemon is not ready.');
  return gatewayDaemon.deliverAgentReply(request || {});
});

ipcMain.handle('desktop-update-get-state', () => desktopUpdateState);

ipcMain.handle('desktop-update-mark-viewed', (_event, successfulInstallCompletedAt) => markDesktopUpdateViewed(successfulInstallCompletedAt));

ipcMain.on('desktop-update-network-online', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) return;
  if (!isQuitting) void remoteAccess.resume();
  chatGptSubscription?.refreshModelsIfDue(true);
  if (!desktopUpdateState.checkError || !desktopUpdateChecksAreActive()) return;
  desktopUpdateNextCheckAt = Math.max(Date.now() + 2_000, desktopUpdateLastAttemptAt + 60_000);
  scheduleAutomaticDesktopUpdateCheck();
});

ipcMain.handle('desktop-update-check', async () => {
  if (!app.isPackaged || !desktopAutoUpdater || !DESKTOP_UPDATES_SUPPORTED) return desktopUpdateState;
  return performDesktopUpdateCheck();
});

ipcMain.handle('desktop-update-download', async () => {
  if (isQuitting) return desktopUpdateState;
  if (desktopUpdateDownloadPromise) return desktopUpdateDownloadPromise;
  // A header click can arrive during a periodic scan of an already-known
  // release. Wait for that scan before choosing the download provider/version.
  if (desktopUpdateCheckPromise) await desktopUpdateCheckPromise;
  if (desktopUpdateDownloadPromise) return desktopUpdateDownloadPromise;
  const retryableDownload = desktopUpdateState.status === 'error'
    && Boolean(desktopUpdateState.availableVersion)
    && !desktopUpdateState.downloadReady;
  if (isQuitting || !app.isPackaged || !desktopAutoUpdater || !DESKTOP_UPDATES_SUPPORTED ||
    (desktopUpdateState.status !== 'available' && !retryableDownload)) {
    return desktopUpdateState;
  }
  stopAutomaticDesktopUpdateChecks();
  markDesktopUpdateViewed();
  publishDesktopUpdateState({
    status: 'downloading',
    checkError: null,
    checkErrorVisible: false,
    percent: 0,
    transferred: 0,
    bytesPerSecond: 0,
    downloadReady: false,
    message: `Downloading EterX ${desktopUpdateState.availableVersion || 'update'}...`,
  });
  desktopUpdateDownloadCancellation = new DesktopUpdateCancellationToken();
  desktopUpdateDownloadActivityAt = Date.now();
  let stalled = false;
  desktopUpdateDownloadWatchdog = setInterval(() => {
    if (desktopUpdateSystemSuspended) {
      desktopUpdateDownloadActivityAt = Date.now();
      return;
    }
    if (Date.now() - desktopUpdateDownloadActivityAt > 3 * 60_000) {
      stalled = true;
      clearDesktopUpdateDownloadWatchdog();
      desktopUpdateDownloadCancellation?.cancel();
    }
  }, 15_000);
  desktopUpdateDownloadWatchdog.unref?.();
  desktopUpdateDownloadPromise = Promise.resolve().then(async () => {
    try {
      await desktopAutoUpdater.downloadUpdate(desktopUpdateDownloadCancellation);
      // Only update-downloaded proves the native client verified the package.
      if (!desktopUpdateState.downloadReady && desktopUpdateState.status === 'downloading') {
        throw new Error('The download ended before package verification completed. Retry the download.');
      }
    } catch (error) {
      // Cache housekeeping can fail after update-downloaded. Keep the verified
      // package installable instead of turning that into a failed transfer.
      const downloadedPath = desktopAutoUpdater.downloadedUpdateHelper?.file;
      const stillReady = desktopUpdateState.downloadReady && downloadedPath && fs.existsSync(downloadedPath);
      publishDesktopUpdateState({
        status: stillReady ? 'ready' : 'error',
        downloadReady: Boolean(stillReady),
        bytesPerSecond: 0,
        message: stillReady
          ? `EterX ${desktopUpdateState.availableVersion} is ready - restart when convenient`
          : stalled
          ? 'The download stopped making progress. Check your connection and retry the download.'
          : describeDesktopUpdateError(error, 'Update download'),
      });
      if (stillReady) logToFile(`[update] Post-download cache maintenance failed: ${error?.message || error}`);
    } finally {
      clearDesktopUpdateDownloadWatchdog();
      desktopUpdateDownloadCancellation = null;
      desktopUpdateDownloadPromise = null;
      scheduleAutomaticDesktopUpdateCheck();
    }
    return desktopUpdateState;
  });
  return desktopUpdateDownloadPromise;
});

ipcMain.handle('desktop-update-install', async () => {
  if (desktopUpdateInstallPromise) return desktopUpdateInstallPromise;
  // update-downloaded can arrive before the client finishes writing its cache.
  if (desktopUpdateDownloadPromise) await desktopUpdateDownloadPromise;
  if (desktopUpdateInstallPromise) return desktopUpdateInstallPromise;
  const packageReady = Boolean(desktopUpdateState.downloadReady) && (
    desktopUpdateState.status === 'ready' || desktopUpdateState.status === 'error'
  );
  if (isQuitting || desktopRestartPending || rendererReloadPending || desktopUpdateRecoveryPromise || !app.isPackaged || !desktopAutoUpdater || !DESKTOP_UPDATES_SUPPORTED || !packageReady) return desktopUpdateState;

  let preparedAppImage = null;
  let preparedMacBundle = null;
  desktopUpdateInstallPromise = Promise.resolve().then(async () => {
    const targetVersion = desktopAutoUpdater.downloadedUpdateHelper?.versionInfo?.version;
    // A stale cache or a repeated action must never reinstall the running
    // release, downgrade it, or install a different package from the one shown.
    if (!desktopUpdateSemver?.valid(targetVersion) ||
      !desktopUpdateSemver.gt(targetVersion, app.getVersion()) ||
      targetVersion !== desktopUpdateState.availableVersion) {
      publishDesktopUpdateState({
        status: 'error', downloadReady: false, availableVersion: null,
        percent: 0, transferred: 0, total: 0, bytesPerSecond: 0,
        releaseName: null, releaseDate: null, releaseNotes: bundledReleaseNotes,
        updateAvailableUnread: false,
        message: 'This download no longer matches a newer EterX release. Check for updates again.',
      });
      return desktopUpdateState;
    }
    publishDesktopUpdateState({
      status: 'installing',
      percent: 100,
      bytesPerSecond: 0,
      message: 'Checking the downloaded update before restarting…',
    });
    let downloadedPath;
    try {
      downloadedPath = await verifyPendingUpdate(desktopAutoUpdater.downloadedUpdateHelper);
    } catch (error) {
      logToFile(`[update] Could not verify the pending package: ${error.message}`);
      if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
      await desktopAutoUpdater.downloadedUpdateHelper.clear();
      publishDesktopUpdateState({
        status: 'error', downloadReady: false, percent: 0, transferred: 0, bytesPerSecond: 0,
        message: 'The downloaded package is missing or could not be verified. Download the update again.',
      });
      return desktopUpdateState;
    }
    if (isQuitting) return desktopUpdateState;
    publishDesktopUpdateState({
      message: process.platform === 'darwin'
        ? 'Preparing the updated app for macOS. This can take a few minutes.'
        : process.platform === 'linux'
          ? 'Preparing the new AppImage and a backup of your current version.'
          : 'Preparing the Windows update. EterX will reopen automatically.',
    });
    if (process.platform === 'darwin') {
      const runningBundle = getRunningMacApplicationBundle();
      if (await macBundleHasDeveloperSignature(runningBundle)) {
        await prepareSignedMacUpdate(desktopAutoUpdater);
      } else {
        try {
          preparedMacBundle = await prepareUnsignedMacUpdate(downloadedPath, runningBundle, targetVersion);
        } catch (error) {
          if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
          throw new Error('EterX cannot replace this application bundle. Move it to a writable Applications folder, reopen it, and retry the update.');
        }
      }
    }
    if (process.platform === 'linux') {
      try {
        preparedAppImage = await prepareAppImageUpdate(downloadedPath, process.env.APPIMAGE);
      } catch (error) {
        publishDesktopUpdateState({
          status: 'error', downloadReady: true,
          message: /EACCES|EPERM|EROFS/.test(String(error?.code))
            ? 'EterX cannot replace this AppImage. Move it to a folder you can write to, reopen it, and retry the update.'
            : describeDesktopUpdateError(error, 'Update installation'),
        });
        return desktopUpdateState;
      }
    }
    if (isQuitting) return desktopUpdateState;
    publishDesktopUpdateState({ message: 'Saving your chats and settings before restarting…' });
    const flushed = await prepareDesktopClose(false, { requireSave: true });
    if (isQuitting) return desktopUpdateState;
    if (!flushed) {
      publishDesktopUpdateState({
        status: 'error',
        downloadReady: true,
        message: 'EterX could not finish saving your work. The update is still downloaded; retry Restart to update when saving finishes.',
      });
      void notifyDesktopResume();
      return desktopUpdateState;
    }
    const attempt = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      status: 'pending',
      fromVersion: app.getVersion(),
      targetVersion,
      installLocation: desktopUpdateInstallLocation(),
      attemptedAt: new Date().toISOString(),
      appImage: preparedAppImage,
      macBundle: preparedMacBundle,
    };
    writeUpdateInstallAttempt(desktopUpdateInstallStatePath(), attempt);
    desktopUpdatePendingAttempt = attempt;
    isQuitting = true;
    quitSaving = true;
    publishDesktopUpdateState({
      status: 'installing',
      percent: 100,
      lastInstall: null,
      message: 'Your work is saved. EterX will close and reopen automatically after installation.',
    });
    // External helpers wait for this process. Keep the server connected until
    // they are ready so a failed launch can resume without reloading a chat.
    const installLog = path.join(app.getPath('userData'), 'update-install.log');
    if (preparedAppImage) {
      await launchAppImageUpdate(preparedAppImage, {
        appImagePath: process.env.APPIMAGE,
        args: process.argv.slice(1).filter(arg => arg !== '--background' && arg !== '--updated'),
        installLog,
      });
      preparedAppImage = null;
    } else if (process.platform === 'win32') {
      await launchWindowsUpdateInstaller(desktopAutoUpdater, { appPath: app.getPath('exe'), installLog, attempt });
    } else if (preparedMacBundle) {
      await launchUnsignedMacUpdate(preparedMacBundle, installLog);
      preparedMacBundle = null;
    } else {
      await Promise.allSettled([
        stopPackagedServer(5000),
        gatewayDaemon?.stop ? Promise.race([gatewayDaemon.stop(), delay(2500)]) : Promise.resolve(),
      ]);
      if (isQuitting) quitForDesktopRestart(() => desktopAutoUpdater.nativeUpdater.quitAndInstall());
      return desktopUpdateState;
    }
    quitForDesktopRestart();
    return desktopUpdateState;
  }).catch(async error => {
    if (isQuitting && !desktopUpdatePendingAttempt) return desktopUpdateState;
    await restoreDesktopRuntimeAfterInstallerFailure(error);
    return desktopUpdateState;
  }).finally(async () => {
    if (preparedAppImage) {
      await discardAppImageUpdate(preparedAppImage).catch(error => logToFile(`[update] Could not remove AppImage staging files: ${error?.message || error}`));
    }
    if (preparedMacBundle) {
      await discardMacBundleUpdate(preparedMacBundle).catch(error => logToFile(`[update] Could not remove macOS staging files: ${error?.message || error}`));
    }
    desktopUpdateInstallPromise = null;
    scheduleAutomaticDesktopUpdateCheck();
  });
  return desktopUpdateInstallPromise;
});

ipcMain.handle('pet-window-open', async (event, status) => {
  const host = BrowserWindow.fromWebContents(event.sender);
  if (!host || (host !== mainWindow && !chatWindows.has(host)) ||
      event.senderFrame !== event.sender.mainFrame || !isTrustedRenderer(event.sender) || isQuitting) {
    throw new Error('Cannot open the desktop overlay from this window.');
  }
  await openPetWindow(event.sender, status);
});

ipcMain.on('pet-window-status', (event, status) => {
  if (event.sender === petWindowOwner && petWindowMode === petMode(status)) sendPetStatus(status);
});

ipcMain.on('pet-window-level', (event, state, level) => {
  if (event.sender !== petWindowOwner || petWindowMode !== 'live' || !latestPetStatus ||
      latestPetStatus.liveState !== state || (state !== 'listening' && state !== 'speaking') ||
      !Number.isFinite(level) || !petWindow || petWindow.isDestroyed()) return;
  // Keep the last value for a reloaded overlay without serializing the full
  // status and all of its control fields on every audio sample.
  const key = state === 'listening' ? 'micVolume' : 'modelVolume';
  const normalized = Math.min(100, Math.max(0, level));
  if (latestPetStatus[key] === normalized) return;
  latestPetStatus[key] = normalized;
  petWindow.webContents.send('pet-level', state, normalized);
});

ipcMain.on('pet-window-ready', event => {
  // The page can finish loading before React subscribes to its first status.
  if (petWindow && !petWindow.isDestroyed() && event.sender === petWindow.webContents && latestPetStatus) {
    event.sender.send('pet-status', latestPetStatus);
  }
});

ipcMain.on('pet-window-close', (event, mode) => {
  if (mode && mode !== petWindowMode) return;
  if (event.sender === petWindowOwner) closePetWindow();
  else if (petWindow && !petWindow.isDestroyed() && event.sender === petWindow.webContents) petWindow.close();
});

ipcMain.on('pet-window-resize', (_event, options) => {
  resizePetWindow(options);
});

ipcMain.on('pet-window-move', (_event, pos) => {
  if (petWindow && !petWindow.isDestroyed() && pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
    try {
      const bounds = petWindow.getBounds();
      const requestedX = Math.round(pos.x);
      const requestedY = Math.round(pos.y);
      const targetDisplay = screen.getDisplayNearestPoint({
        x: requestedX + Math.round(bounds.width / 2),
        y: requestedY + Math.round(bounds.height / 2),
      });
      const workArea = targetDisplay.workArea;
      const safeX = Math.min(
        Math.max(requestedX, workArea.x),
        workArea.x + workArea.width - bounds.width
      );
      const safeY = Math.min(
        Math.max(requestedY, workArea.y),
        workArea.y + workArea.height - bounds.height
      );
      petWindow.setPosition(safeX, safeY, false);
    } catch { }
  }
});

ipcMain.on('pet-window-ignore-mouse', (_event, ignore, options) => {
  if (petWindow && !petWindow.isDestroyed()) {
    try {
      petWindow.setIgnoreMouseEvents(Boolean(ignore), options || { forward: true });
    } catch { }
  }
});

ipcMain.on('pet-reply', (event, message) => {
  if (petWindow && !petWindow.isDestroyed() && event.sender === petWindow.webContents &&
      petWindowOwner && !petWindowOwner.isDestroyed()) {
    petWindowOwner.send('pet-reply', String(message || ''));
  }
});

const speechOwners = new WeakSet();
ipcMain.handle('speech-model-catalog', event => {
  if (!isTrustedRenderer(event.sender)) return { error: 'Untrusted renderer origin.' };
  if (!speechModelSubscribers.has(event.sender)) {
    speechModelSubscribers.add(event.sender);
    event.sender.once('destroyed', () => speechModelSubscribers.delete(event.sender));
  }
  return getSpeechDictation().models.catalog();
});

ipcMain.handle('speech-model-download', async (event, modelId) => {
  if (!isTrustedRenderer(event.sender)) return { success: false, error: 'Untrusted renderer origin.' };
  try {
    await getSpeechDictation().models.ensure(modelId, { background: true });
    return { success: true };
  } catch (error) {
    return { success: false, error: String(error?.message || error) };
  }
});

ipcMain.handle('speech-model-cancel', (event, modelId) => {
  if (!isTrustedRenderer(event.sender)) return { success: false, error: 'Untrusted renderer origin.' };
  if (desktopSpeechDictation?.pendingStart?.modelId === modelId) {
    return { success: false, error: 'This model is preparing for dictation. Stop the microphone before cancelling.' };
  }
  try { return { success: desktopSpeechDictation?.models.cancel(modelId) ?? false }; }
  catch (error) { return { success: false, error: String(error?.message || error) }; }
});

function microphoneAccessStatus() {
  if (process.platform === 'linux') return 'unknown';
  try { return systemPreferences.getMediaAccessStatus?.('microphone') || 'unknown'; }
  catch { return 'unknown'; }
}

ipcMain.handle('speech-dictation-start', async (event, requestedLanguage, sessionId, modelId) => {
  if (!isTrustedRenderer(event.sender)) {
    return { started: false, supported: false, error: 'Untrusted renderer origin.' };
  }
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) {
    return { started: false, supported: true, error: 'Invalid speech session. Try the microphone again.' };
  }
  const microphone = microphoneAccessStatus();
  if (microphone === 'denied' || microphone === 'restricted') {
    return {
      started: false,
      supported: true,
      permission: microphone,
      error: 'Microphone access is blocked for EterX.',
    };
  }
  try {
    const dictation = getSpeechDictation();
    if (!speechOwners.has(event.sender)) {
      speechOwners.add(event.sender);
      const owner = event.sender;
      owner.once('destroyed', () => void dictation.stop(owner, false, null, true));
    }
    const result = await dictation.start(event.sender, requestedLanguage, sessionId, modelId);
    return { ...result, microphone };
  } catch (error) {
    logToFile(`[speech] ${String(error?.stack || error?.message || error)}`);
    return { started: false, supported: true, error: String(error?.message || error) };
  }
});

ipcMain.handle('speech-dictation-stop', async (event, sessionId, discard) => {
  if (!isTrustedRenderer(event.sender)) return false;
  return desktopSpeechDictation?.stop(event.sender, true, sessionId, discard === true) ?? false;
});

ipcMain.on('speech-dictation-audio', (event, samples, sessionId, revision) => {
  if (!isTrustedRenderer(event.sender)) return;
  desktopSpeechDictation?.push(event.sender, samples, sessionId, revision);
});

ipcMain.on('speech-dictation-reset', (event, sessionId, revision) => {
  if (!isTrustedRenderer(event.sender)) return;
  desktopSpeechDictation?.reset(event.sender, sessionId, revision);
});

function isTrustedBluetoothEvent(event) {
  return isTrustedRenderer(event.sender) && isTrustedAppUrl(event.senderFrame?.url);
}

ipcMain.handle('voice-bluetooth-state', async event => {
  if (!isTrustedBluetoothEvent(event)) return getBluetoothManager().getSnapshot();
  return getBluetoothManager().refresh(false);
});

ipcMain.handle('voice-bluetooth-subscribe', async event => {
  if (!isTrustedBluetoothEvent(event)) return getBluetoothManager().getSnapshot();
  return getBluetoothManager().subscribe(event.sender);
});

ipcMain.handle('voice-bluetooth-unsubscribe', event => {
  if (!isTrustedBluetoothEvent(event)) return false;
  return bluetoothManager?.unsubscribe(event.sender) ?? false;
});

ipcMain.handle('voice-bluetooth-power', async (event, enabled) => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  return getBluetoothManager().setPower(enabled === true);
});

ipcMain.handle('voice-bluetooth-scan-start', async event => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  return getBluetoothManager().startScan();
});

ipcMain.handle('voice-bluetooth-scan-stop', async event => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  return getBluetoothManager().stopScan();
});

ipcMain.handle('voice-bluetooth-pair', async (event, id) => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  return getBluetoothManager().pair(id);
});

ipcMain.handle('voice-bluetooth-pairing-respond', async (event, payload) => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  return getBluetoothManager().respondPairing(payload);
});

ipcMain.handle('voice-bluetooth-devices', async (event, scan) => {
  if (!isTrustedBluetoothEvent(event)) return { devices: [] };
  try {
    const snapshot = await getBluetoothManager().refresh(scan === true);
    return { devices: snapshot.devices };
  } catch {
    return { devices: [], error: 'Bluetooth devices could not be listed.' };
  }
});

ipcMain.handle('voice-bluetooth-connect', async (event, id) => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  try { return await getBluetoothManager().connect(id); }
  catch { return { ok: false, error: 'Could not connect the device.' }; }
});

ipcMain.handle('voice-bluetooth-disconnect', async (event, id) => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  try { return await getBluetoothManager().disconnect(id); }
  catch { return { ok: false, error: 'Could not disconnect the device.' }; }
});

ipcMain.handle('voice-bluetooth-unpair', async (event, id) => {
  if (!isTrustedBluetoothEvent(event)) return { ok: false };
  try { return await getBluetoothManager().unpair(id); }
  catch { return { ok: false, error: 'Could not remove the device.' }; }
});

ipcMain.handle('voice-audio-service-restart', async event => {
  if (!isTrustedBluetoothEvent(event)) return false;
  return require('./audio-service').restartAudioService({ app });
});

ipcMain.handle('voice-bluetooth-settings', async event => {
  if (!isTrustedBluetoothEvent(event)) return false;
  try { return await require('./bluetooth-common').openBluetoothSettings(shell); }
  catch { return false; }
});

ipcMain.handle('computer-task-status', async (event, panel) => {
  if (!isTrustedRenderer(event.sender) || event.senderFrame !== event.sender.mainFrame) return { ready: false, message: 'Untrusted renderer.' };
  if (!computerUseOverlay) return { ready: false, message: 'Desktop stop controls are unavailable. Reopen EterX to reconnect.' };
  const native = require('./computer-task');
  if (panel === 'accessibility' || panel === 'screen') await native.permissions(panel);
  return { ...native.status(), ...computerUseOverlay.accessStatus() };
});

function isTrustedComputerBarEvent(event) {
  return isTrustedRenderer(event.sender) && event.senderFrame === event.sender.mainFrame;
}

ipcMain.handle('computer-bar-arm', (event, id) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) return false;
  if (new URL(event.senderFrame.url).pathname.replace(/\/$/, '') !== '/computer-bar') return false;
  return computerUseOverlay?.armBarTask(id) ?? false;
});

ipcMain.handle('computer-access-forget', (event, kind) => {
  if (!isTrustedComputerBarEvent(event) || !computerUseOverlay) return false;
  computerUseOverlay.forgetAccess(kind);
  return true;
});

ipcMain.handle('computer-bar-open', async (event) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar) return { open: false, error: 'Floating Computer Use bar is unavailable.' };
  try { return await computerBar.open(); }
  catch (error) { return { open: false, error: String(error?.message || error) }; }
});

ipcMain.handle('computer-bar-close', async (event) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar) return { open: false };
  return computerBar.close();
});

ipcMain.handle('computer-bar-state', (event) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar) return { open: false };
  return { open: computerBar.isOpen() };
});

ipcMain.handle('computer-bar-focus-main', (event, tab) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar) return false;
  return computerBar.focusMain(tab);
});

ipcMain.on('computer-bar-resize', (event, options) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar) return;
  computerBar.resize(options);
});

ipcMain.on('computer-bar-move', (event, pos) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar) return;
  computerBar.move(pos);
});

ipcMain.on('computer-bar-set-running', (event, running, focus) => {
  if (!isTrustedComputerBarEvent(event) || !computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) return;
  computerBar.setRunning(Boolean(running), Boolean(focus));
});

ipcMain.on('computer-bar-stop', (event, id) => {
  if (typeof id === 'string' && isTrustedComputerBarEvent(event) && computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) {
    computerUseOverlay?.stopBarTask(id);
  }
});

ipcMain.on('computer-bar-agent-ready', event => {
  if (isTrustedComputerBarEvent(event) && computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) {
    computerBar.syncAgent();
  }
});

ipcMain.on('computer-bar-agent-stop', (event, id) => {
  if (isTrustedComputerBarEvent(event) && computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) {
    computerUseOverlay?.stopAgentTask(id);
  }
});

ipcMain.on('computer-bar-control', (event, id, sequence, input) => {
  if (isTrustedComputerBarEvent(event) && computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) {
    computerUseOverlay?.sendControl(id, sequence, input);
  }
});

ipcMain.on('computer-bar-interaction', event => {
  if (isTrustedComputerBarEvent(event) && computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) {
    computerUseOverlay?.barInteraction();
  }
});

ipcMain.on('computer-bar-clear-marks', event => {
  if (isTrustedComputerBarEvent(event) && computerBar?.isBarWindow(BrowserWindow.fromWebContents(event.sender))) {
    computerUseOverlay?.clearMarks();
  }
});

ipcMain.handle('live-media-permissions', async (event) => {
  if (!isTrustedRenderer(event.sender)) return { microphone: 'denied', error: 'Untrusted renderer origin.' };
  try {
    let microphone = microphoneAccessStatus();
    if (process.platform === 'darwin' && microphone === 'not-determined') {
      microphone = await systemPreferences.askForMediaAccess('microphone') ? 'granted' : 'denied';
    }
    return { microphone };
  } catch (error) {
    return { microphone: 'unknown', error: String(error?.message || error) };
  }
});

ipcMain.handle('microphone-settings-open', async (event, panel) => {
  if (!isTrustedRenderer(event.sender) || !isTrustedAppUrl(event.senderFrame?.url)) return false;
  try { return await require('./audio-settings').openMicrophoneSettings(shell, panel); }
  catch { return false; }
});

async function startDesktopSubscription() {
  try {
    codexBridgeEnvironment = app.isPackaged ? await createCodexBridgeEnvironment() : devCodexBridgeEnvironment;
    if (isQuitting) return;
    chatGptSubscription = createChatGptSubscription({
      machineRequest: machines.agentRequest,
      canRefreshCatalog: canRefreshModelCatalogs,
      directory: getEterxSettingsRoot(),
      safeStorage,
      getStorageBackend: getLinuxStorageBackend,
      canEncrypt: async () => {
        if (!await secureStorageAvailable()) return false;
        if (process.platform !== 'linux') return true;
        const backend = getLinuxStorageBackend();
        return backend !== 'basic_text' && backend !== 'unknown';
      },
      openBrowser: url => shell.openExternal(url),
      requestHandoff: requestSubscriptionHandoff,
      callbackAssets: {
        chatGptLogoPath: path.join(app.getAppPath(), app.isPackaged ? 'runtime/public' : 'public', 'icons/providers/openai.svg'),
        eterxLogoPath: APP_ICON_PNG,
      },
      // Use the desktop network stack for system proxy settings.
      fetchRemote: (url, options) => electronNet.fetch(url, {
        ...options, credentials: 'omit', cache: 'no-store', bypassCustomProtocolHandlers: true,
      }),
      log: logToFile,
      onChange: state => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (isTrustedRenderer(window.webContents)) window.webContents.send('chatgpt-subscription-changed', state);
        }
      },
    });
    await chatGptSubscription.start(codexBridgeEnvironment);
  } catch {
    logToFile('[subscription] Could not start the local ChatGPT connection.');
  }
}

async function startDesktopComputerControls() {
  const computerTaskModule = require('./computer-task');
  computerBar = require('./computer-bar').createComputerBar({
    getAppTarget,
    getMainWindow: () => mainWindow,
    isDev: IS_DESKTOP_DEVELOPMENT,
    registerProtectedWindow: computerTaskModule.registerProtectedWindow,
    unregisterProtectedWindow: computerTaskModule.unregisterProtectedWindow,
    onAgentClose: id => computerUseOverlay?.stopAgentTask(id),
    onVisibilityChange: visible => {
      if (!visible) computerUseOverlay?.stopBarTask();
      computerUseOverlay?.syncBarVisibility?.();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('computer-bar-visibility', Boolean(visible));
      }
    },
  });

  try {
    computerUseOverlay = await require('./computer-use-overlay').startComputerUseOverlay(getEterxDataRoot(), logToFile, {
      isBarOpen: () => Boolean(computerBar?.isOpen()),
      onBarStart: () => computerBar?.setRunning(true),
      onRestack: () => computerBar?.raiseIfVisible?.(),
      onAgentActivity: activity => computerBar?.setAgentActivity(activity),
    });
    if (isQuitting) computerUseOverlay?.dispose();
  } catch (error) {
    logToFile(`[computer-use] Desktop overlay could not start: ${error.message || error}`);
  }
}

app.on('ready', async () => {
  if (!hasSingleInstanceLock) return;
  if (process.platform === 'darwin' && app.isPackaged) {
    try { launchInBackground ||= app.getLoginItemSettings().wasOpenedAtLogin === true; } catch { }
  }

  const { session } = require('electron');
  configureApplicationMenu();

  await migrateLegacyUserData();
  if (isQuitting) return;
  if (app.isPackaged) {
    try {
      const dataRoot = getEterxDataRoot();
      const hasProfile = [
        dataRoot, path.join(LEGACY_USER_DATA_PATH, 'data'),
        path.join(ACTIVE_USER_DATA_PATH, 'runtime'), path.join(LEGACY_USER_DATA_PATH, 'source'),
      ].some(location => fs.existsSync(location));
      let previousVersion;
      try {
        const attempt = readUpdateInstallAttempt(desktopUpdateInstallStatePath());
        if (attempt?.targetVersion === app.getVersion() && attempt.installLocation === desktopUpdateInstallLocation()) {
          previousVersion = attempt.fromVersion;
          if (process.platform === 'linux' && attempt.status === 'pending' && attempt.appImage?.targetPath === attempt.installLocation) {
            await markAppImageStarting(attempt.appImage);
          }
        }
      } catch { /* Some manual updates have no native installer receipt. */ }
      rememberDesktopProfile(dataRoot, app.getVersion(), hasProfile, previousVersion);
    } catch { /* Local release tracking must not delay startup. */ }
  }

  // The bridge and control endpoint must exist before the runtime can
  // accept work. Neither depends on the other's startup or gateway settings.
  const [gatewaySettings] = await Promise.all([
    readGatewaySettings(),
    startDesktopSubscription(),
    startDesktopComputerControls(),
  ]);
  if (isQuitting) return;

  try {
    await startPackagedServer();
  } catch (error) {
    console.error('[EterX] Could not prepare bundled server:', error);
  }
  if (isQuitting) return;
  try {
    const settings = productTelemetrySettings(readRendererPreferences().eterx_settings);
    if (settings) desktopTelemetry.record({ kind: 'theme', preference: settings.theme });
  } catch { /* Starting the app doesn't depend on telemetry. */ }
  desktopTelemetry.wake();

  configureDesktopPermissions(session.defaultSession);

  // Connector discovery must not block the first native paint. The daemon
  // still starts immediately and remains independent of the renderer.
  if (isQuitting) return;
  const gatewayInitialization = initializeGatewayDaemon(gatewaySettings).catch((error) => {
    console.error('[EterX] Could not initialize gateway daemon:', error);
  });
  // Login/background launches should stay out of the Dock until the user
  // explicitly opens EterX from the tray or a second launch request.
  desktopWindowReady = true;
  mainClosedToBackground = launchInBackground && !foregroundRequested && desktopBackgroundPolicy().keepRuntime;
  if (mainClosedToBackground && backgroundTray && process.platform === 'darwin' && app.dock && typeof app.dock.hide === 'function') {
    app.dock.hide();
  }
  createWindow();
  initializeDesktopUpdates();
  powerMonitor.on('suspend', () => {
    desktopUpdateSystemSuspended = true;
    stopAutomaticDesktopUpdateChecks();
  });
  powerMonitor.on('resume', () => {
    desktopUpdateSystemSuspended = false;
    desktopUpdateDownloadActivityAt = Date.now();
    void remoteAccess.resume();
    chatGptSubscription?.retryIfUnavailable?.();
    chatGptSubscription?.refreshModelsIfDue(true);
    machines.wake();
    void notifyDesktopResume();
  });
  powerMonitor.on('unlock-screen', () => {
    void remoteAccess.resume();
    chatGptSubscription?.retryIfUnavailable?.();
    machines.wake();
    startAutomaticDesktopUpdateChecks({ immediate: true });
  });
  await gatewayInitialization;
});

app.on('window-all-closed', function () {
  if (!isQuitting && process.platform !== 'darwin') {
    app.quit();
  }
});

function stopDesktopServices() {
  const shutdown = [
    () => remoteAccess.shutdown(),
    () => machines.close(),
    () => computerBar?.dispose(),
    () => computerUseOverlay?.dispose(),
    () => desktopSpeechDictation?.shutdown(),
    () => bluetoothManager?.shutdown(),
    () => gatewayDaemon?.stop(),
    () => stopPackagedServer(3500),
    () => chatGptSubscription?.stop(),
    () => backgroundTray?.destroy(),
  ];
  // A broken optional service must not skip the remaining shutdown hooks.
  return Promise.allSettled(shutdown.map(stop => {
    try { return stop(); } catch (error) { return Promise.reject(error); }
  })).then(results => {
    for (const result of results) {
      if (result.status === 'rejected') logToFile(`[shutdown] Service cleanup failed: ${result.reason?.message || result.reason}`);
    }
  });
}

let quitFinalized = false;
async function finishDesktopQuit() {
  try {
    const saved = await prepareDesktopClose(false);
    if (!saved) logToFile('[shutdown] A renderer did not acknowledge its final save.');
    await Promise.race([
      Promise.allSettled([rendererPreferencesWriteChain, pendingBackgroundSave]),
      delay(5000).then(() => false),
    ]).then(result => {
      if (result === false) logToFile('[shutdown] Desktop settings did not finish saving within the quit deadline.');
    });
  } catch (error) {
    logToFile(`[shutdown] Could not finish saving: ${error?.message || error}`);
  }

  // Only a real quit reaches this point. The deadline starts after the
  // renderer and server have had their normal durable-save windows.
  const deadline = setTimeout(() => app.exit(0), 5000);
  deadline.unref?.();
  try {
    await Promise.race([stopDesktopServices(), delay(4000)]);
    await Promise.race([desktopLog.flush(), delay(500)]);
  } finally {
    quitSaving = false;
    quitFinalized = true;
    app.quit();
  }
}

app.on('before-quit', (event) => {
  if (quitSaving || (desktopRestartPending && isQuitting)) {
    event.preventDefault();
    return;
  }
  if (isQuitting) {
    // Restart and native install own their save, recovery and exit deadlines.
    if (!quitFinalized) void stopDesktopServices();
    return;
  }
  event.preventDefault();
  isQuitting = true;
  quitSaving = true;
  clearBootRetry();
  activeBootId += 1;
  bootInProgress = false;
  mainWindowWantsVisible = false;
  stopAutomaticDesktopUpdateChecks();
  clearDesktopUpdateDownloadWatchdog();
  void finishDesktopQuit();
});

app.on('will-quit', () => {
  if (app.isPackaged) void disposeCodexBridgeEnvironment(codexBridgeEnvironment);
  try { desktopAutoUpdater?.closeServerIfExists?.(); } catch { }
  if (desktopUpdateInstallWatchdog) clearTimeout(desktopUpdateInstallWatchdog);
  desktopUpdateInstallWatchdog = null;
});

process.on('exit', () => {
  if (process.platform === 'linux' && process.env.APPIMAGE) {
    stopAppImageZygotesBeforeExit(process.pid);
  }
});

app.on('activate', function () {
  if (!isQuitting) showMainWindow();
});
