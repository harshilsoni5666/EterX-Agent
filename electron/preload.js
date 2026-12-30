const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  remoteAccess: (input) => ipcRenderer.invoke('remote-access', input),
  machines: input => ipcRenderer.invoke('machines', input),
  onMachinesChanged: callback => {
    const listener = () => callback();
    ipcRenderer.on('machines-changed', listener);
    return () => ipcRenderer.removeListener('machines-changed', listener);
  },
  openChatWindow: (chatId) => ipcRenderer.invoke('chat-window-open', chatId),
  terminalTransfer: (from, to) => ipcRenderer.invoke('chat-terminal-transfer', from, to),
  workspaceFolderRoot: (options) => ipcRenderer.invoke('workspace-folder-root', options),
  workspaceFolderRoots: (options) => ipcRenderer.invoke('workspace-folder-roots', options),
  workspaceFolderList: (path, offset, showHidden, limit) => ipcRenderer.invoke('workspace-folder-list', path, offset, showHidden, limit),
  workspaceFolderOnlyChild: (path, showHidden) => ipcRenderer.invoke('workspace-folder-only-child', path, showHidden),
  workspaceBrowserCreate: (id, theme) => ipcRenderer.invoke('workspace-browser-create', id, theme),
  workspaceBrowserCapture: (id) => ipcRenderer.invoke('workspace-browser-capture', id),
  workspaceBrowserPreview: (id) => ipcRenderer.invoke('workspace-browser-preview', id),
  workspaceBrowserSuggest: (id, query) => ipcRenderer.invoke('workspace-browser-suggest', id, query),
  workspaceFilesWatch: (id, path) => ipcRenderer.invoke('workspace-files-watch', id, path),
  workspaceFilesUnwatch: (id) => ipcRenderer.send('workspace-files-unwatch', id),
  workspaceOpenApps: (refresh = false) => ipcRenderer.invoke('workspace-open-apps', refresh === true),
  workspaceOpenFile: (path, application) => ipcRenderer.invoke('workspace-open-file', path, application),
  workspaceReviewCommits: (root) => ipcRenderer.invoke('workspace-review-commits', root),
  workspaceReviewList: (root, scope, baseRef, commitSha) => ipcRenderer.invoke('workspace-review-list', root, scope, baseRef, commitSha),
  workspaceReviewDiff: (root, path, scope, expanded, baseRef, commitSha) => ipcRenderer.invoke('workspace-review-diff', root, path, scope, expanded, baseRef, commitSha),
  onWorkspaceFilesEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('workspace-files-event', listener);
    return () => ipcRenderer.removeListener('workspace-files-event', listener);
  },
  workspaceBrowserCommand: (id, command, value) => ipcRenderer.invoke('workspace-browser-command', id, command, value),
  workspaceBrowserBounds: (id, bounds, source) => ipcRenderer.send('workspace-browser-bounds', id, bounds, source),
  workspaceBrowserClose: (id) => ipcRenderer.invoke('workspace-browser-close', id),
  workspaceBrowserPickElement: (id) => ipcRenderer.invoke('workspace-browser-pick-element', id),
  workspaceBrowserPipOpen: (id, chatId) => ipcRenderer.invoke('workspace-browser-pip-open', id, chatId),
  workspaceBrowserPipClose: (id) => ipcRenderer.invoke('workspace-browser-pip-close', id),
  onWorkspaceBrowserEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('workspace-browser-event', listener);
    return () => ipcRenderer.removeListener('workspace-browser-event', listener);
  },
  terminalCreate: (options) => ipcRenderer.invoke('chat-terminal-create', options),
  terminalAttach: (id) => ipcRenderer.invoke('chat-terminal-attach', id),
  terminalClose: (id) => ipcRenderer.invoke('chat-terminal-close', id),
  terminalInput: (id, data) => ipcRenderer.send('chat-terminal-input', id, data),
  terminalResize: (id, cols, rows) => ipcRenderer.send('chat-terminal-resize', id, cols, rows),
  terminalAck: (id, count) => ipcRenderer.send('chat-terminal-ack', id, count),
  terminalVisible: (id, visible) => ipcRenderer.send('chat-terminal-visible', id, visible),
  onTerminalEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('chat-terminal-event', listener);
    return () => ipcRenderer.removeListener('chat-terminal-event', listener);
  },
  // One small synchronous read keeps the first HTML paint on the same
  // profile/theme as the native window, including isolated development runs.
  initialTheme: ipcRenderer.sendSync('native-theme-bootstrap'),
  platform: process.platform === 'darwin'
    ? 'macos'
    : process.platform === 'win32'
      ? 'windows'
      : process.platform === 'linux'
        ? 'linux'
        : 'unknown',
  getDeviceName: () => ipcRenderer.invoke('device-name-get'),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  selectFiles: () => ipcRenderer.invoke('select-files'),
  getFileIcon: (path) => ipcRenderer.invoke('get-file-icon', path),
  workspaceDocumentLayout: (path) => ipcRenderer.invoke('workspace-document-layout', path),
  listFolder: (path) => ipcRenderer.invoke('list-folder', path),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openPath: (path) => ipcRenderer.invoke('open-path', path),
  reloadApp: () => ipcRenderer.invoke('app-reload'),
  restartApp: () => ipcRenderer.invoke('app-restart'),
  closeApp: () => ipcRenderer.invoke('app-close'),
  showNotification: (title, body) => ipcRenderer.invoke('show-notification', title, body),
  writeClipboardText: (value) => ipcRenderer.invoke('clipboard-write-text', String(value ?? '')),
  writeClipboardPng: (dataUrl) => ipcRenderer.invoke('clipboard-write-png', String(dataUrl ?? '')),
  readClipboardText: () => ipcRenderer.invoke('clipboard-read-text'),
  readClipboardImage: () => ipcRenderer.invoke('clipboard-read-image'),
  computerTaskStatus: panel => ipcRenderer.invoke('computer-task-status', panel),
  armComputerBarTask: id => ipcRenderer.invoke('computer-bar-arm', id),
  forgetComputerAccess: kind => ipcRenderer.invoke('computer-access-forget', kind),
  openComputerBar: () => ipcRenderer.invoke('computer-bar-open'),
  closeComputerBar: () => ipcRenderer.invoke('computer-bar-close'),
  getComputerBarState: () => ipcRenderer.invoke('computer-bar-state'),
  focusMainFromComputerBar: (tab) => ipcRenderer.invoke('computer-bar-focus-main', tab),
  resizeComputerBar: (options) => ipcRenderer.send('computer-bar-resize', options),
  moveComputerBar: (pos) => ipcRenderer.send('computer-bar-move', pos),
  setComputerBarRunning: (running, focus) => ipcRenderer.send('computer-bar-set-running', Boolean(running), Boolean(focus)),
  stopComputerBarTask: (id) => ipcRenderer.send('computer-bar-stop', id),
  stopComputerBarAgent: id => ipcRenderer.send('computer-bar-agent-stop', id),
  onComputerBarAgent: callback => {
    const listener = (_event, task) => callback(task);
    ipcRenderer.on('computer-bar-agent', listener);
    ipcRenderer.send('computer-bar-agent-ready');
    return () => ipcRenderer.removeListener('computer-bar-agent', listener);
  },
  clearComputerMarks: () => ipcRenderer.send('computer-bar-clear-marks'),
  computerBarInteraction: () => ipcRenderer.send('computer-bar-interaction'),
  sendComputerBarControl: (id, sequence, input) => ipcRenderer.send('computer-bar-control', id, sequence, input),
  onComputerBarShortcut: (callback) => {
    const listener = (_event, key) => callback(key);
    ipcRenderer.on('computer-bar-shortcut', listener);
    return () => ipcRenderer.removeListener('computer-bar-shortcut', listener);
  },
  onComputerBarPause: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('computer-bar-pause', listener);
    return () => ipcRenderer.removeListener('computer-bar-pause', listener);
  },
  onComputerBarVisibility: (callback) => {
    const listener = (_event, visible) => callback(Boolean(visible));
    ipcRenderer.on('computer-bar-visibility', listener);
    return () => ipcRenderer.removeListener('computer-bar-visibility', listener);
  },
  onComputerBarOpenSettings: (callback) => {
    const listener = (_event, tab) => callback(String(tab || 'computer'));
    ipcRenderer.on('computer-bar-open-settings', listener);
    return () => ipcRenderer.removeListener('computer-bar-open-settings', listener);
  },
  requestLiveMediaPermissions: () => ipcRenderer.invoke('live-media-permissions'),
  openMicrophoneSettings: (panel) => ipcRenderer.invoke('microphone-settings-open', panel),
  getVoiceBluetoothState: () => ipcRenderer.invoke('voice-bluetooth-state'),
  subscribeVoiceBluetooth: () => ipcRenderer.invoke('voice-bluetooth-subscribe'),
  unsubscribeVoiceBluetooth: () => ipcRenderer.invoke('voice-bluetooth-unsubscribe'),
  onVoiceBluetoothState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('voice-bluetooth-state', listener);
    return () => ipcRenderer.removeListener('voice-bluetooth-state', listener);
  },
  setVoiceBluetoothPower: enabled => ipcRenderer.invoke('voice-bluetooth-power', enabled === true),
  startVoiceBluetoothScan: () => ipcRenderer.invoke('voice-bluetooth-scan-start'),
  stopVoiceBluetoothScan: () => ipcRenderer.invoke('voice-bluetooth-scan-stop'),
  pairVoiceBluetoothDevice: id => ipcRenderer.invoke('voice-bluetooth-pair', id),
  respondVoiceBluetoothPairing: payload => ipcRenderer.invoke('voice-bluetooth-pairing-respond', payload),
  getVoiceBluetoothDevices: (scan = false) => ipcRenderer.invoke('voice-bluetooth-devices', scan === true),
  connectVoiceBluetoothDevice: id => ipcRenderer.invoke('voice-bluetooth-connect', id),
  disconnectVoiceBluetoothDevice: id => ipcRenderer.invoke('voice-bluetooth-disconnect', id),
  unpairVoiceBluetoothDevice: id => ipcRenderer.invoke('voice-bluetooth-unpair', id),
  restartVoiceAudioService: () => ipcRenderer.invoke('voice-audio-service-restart'),
  openVoiceBluetoothSettings: () => ipcRenderer.invoke('voice-bluetooth-settings'),
  startSpeechDictation: (language, sessionId, modelId) => ipcRenderer.invoke('speech-dictation-start', String(language || 'auto'), sessionId, modelId),
  getSpeechModelCatalog: () => ipcRenderer.invoke('speech-model-catalog'),
  downloadSpeechModel: modelId => ipcRenderer.invoke('speech-model-download', modelId),
  cancelSpeechModelDownload: modelId => ipcRenderer.invoke('speech-model-cancel', modelId),
  onSpeechModelState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('speech-model-state', listener);
    return () => ipcRenderer.removeListener('speech-model-state', listener);
  },
  stopSpeechDictation: (sessionId, discard = false) => ipcRenderer.invoke('speech-dictation-stop', sessionId, discard),
  pushSpeechDictationAudio: (samples, sessionId, revision) => ipcRenderer.send('speech-dictation-audio', samples, sessionId, revision),
  resetSpeechDictation: (sessionId, revision) => ipcRenderer.send('speech-dictation-reset', sessionId, revision),
  onSpeechDictationEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('speech-dictation-event', listener);
    return () => ipcRenderer.removeListener('speech-dictation-event', listener);
  },
  setNativeTheme: (theme) => ipcRenderer.send('native-theme-set', theme),
  getNativeTheme: () => ipcRenderer.invoke('native-theme-get'),
  getRendererPreferences: () => ipcRenderer.invoke('renderer-preferences-get'),
  updateRendererPreferences: (update) => ipcRenderer.invoke('renderer-preferences-update', update),
  getSecureRuntimeSettings: () => ipcRenderer.invoke('secure-runtime-settings-get'),
  saveSecureRuntimeSettings: (settings) => ipcRenderer.invoke('secure-runtime-settings-save', settings),
  clearSecureRuntimeSettings: () => ipcRenderer.invoke('secure-runtime-settings-clear'),
  antigravityProvider: request => ipcRenderer.invoke('antigravity-provider', request),
  nativeProvider: request => ipcRenderer.invoke('native-provider', request),
  selectSubscriptionCli: () => ipcRenderer.invoke('subscription-choose-cli'),
  chatGptSubscription: {
    getState: () => ipcRenderer.invoke('chatgpt-subscription-state'),
    signIn: profileId => ipcRenderer.invoke('chatgpt-subscription-sign-in', profileId ?? null),
    cancel: () => ipcRenderer.invoke('chatgpt-subscription-cancel'),
    refreshModels: () => ipcRenderer.invoke('chatgpt-subscription-refresh'),
    switchAccount: (profileId, mode = 'idle') => ipcRenderer.invoke('chatgpt-subscription-switch-account', { id: profileId, mode }),
    removeAccount: profileId => ipcRenderer.invoke('chatgpt-subscription-remove-account', profileId),
    disconnect: profileId => ipcRenderer.invoke('chatgpt-subscription-disconnect', profileId),
    disconnectAll: () => ipcRenderer.invoke('chatgpt-subscription-disconnect-all'),
    dismissPlanWelcome: () => ipcRenderer.invoke('chatgpt-subscription-dismiss-plan-welcome'),
    retry: () => ipcRenderer.invoke('chatgpt-subscription-retry'),
    resetStore: () => ipcRenderer.invoke('chatgpt-subscription-reset-store'),
    onChange: callback => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('chatgpt-subscription-changed', listener);
      return () => ipcRenderer.removeListener('chatgpt-subscription-changed', listener);
    },
  },
  getGatewayState: () => ipcRenderer.invoke('gateway-get-state'),
  getGatewayActivity: () => ipcRenderer.invoke('gateway-activity-get'),
  getGatewayDispatch: () => ipcRenderer.invoke('gateway-dispatch-get'),
  onGatewayDispatchChange: callback => {
    const listener = () => callback();
    ipcRenderer.on('gateway-dispatch-changed', listener);
    return () => ipcRenderer.removeListener('gateway-dispatch-changed', listener);
  },
  getDesktopDispatch: () => ipcRenderer.invoke('desktop-dispatch-get'),
  onDesktopWorkChanged: callback => {
    const listener = (_event, kind, revision) => callback(kind, revision);
    ipcRenderer.on('desktop-work-changed', listener);
    return () => ipcRenderer.removeListener('desktop-work-changed', listener);
  },
  onDesktopDispatchChange: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('desktop-dispatch-changed', listener);
    return () => ipcRenderer.removeListener('desktop-dispatch-changed', listener);
  },
  getBackgroundSettings: () => ipcRenderer.invoke('desktop-background-get'),
  setBackgroundMode: (mode, value) => ipcRenderer.invoke('desktop-background-set', mode, value),
  onBackgroundSettingsChange: callback => {
    const listener = (_event, policy) => callback(policy);
    ipcRenderer.on('desktop-background-changed', listener);
    return () => ipcRenderer.removeListener('desktop-background-changed', listener);
  },
  saveTelegramBot: (bot) => ipcRenderer.invoke('telegram-bot-save', bot),
  removeTelegramBot: (id) => ipcRenderer.invoke('telegram-bot-remove', id),
  pairTelegramBot: (id) => ipcRenderer.invoke('telegram-bot-pair', id),
  saveGatewayConfig: (config) => ipcRenderer.invoke('gateway-save-config', config),
  startGateway: () => ipcRenderer.invoke('gateway-start'),
  stopGateway: () => ipcRenderer.invoke('gateway-stop'),
  listGatewayEvents: (limit) => ipcRenderer.invoke('gateway-list-events', limit),
  claimGatewayInputs: (limit) => ipcRenderer.invoke('gateway-claim-inputs', limit),
  acknowledgeGatewayInput: (eventId) => ipcRenderer.invoke('gateway-ack-input', eventId),
  listGatewayConversations: () => ipcRenderer.invoke('gateway-list-conversations'),
  markGatewayConversationRead: (conversationId) => ipcRenderer.invoke('gateway-mark-read', conversationId),
  listGatewayApprovals: () => ipcRenderer.invoke('gateway-list-approvals'),
  resolveGatewayApproval: (identityId, approved) => ipcRenderer.invoke('gateway-resolve-approval', identityId, approved),
  callGatewayBridgeTool: (name, args) => ipcRenderer.invoke('gateway-call-bridge-tool', name, args),
  getGatewayMcpConnection: () => ipcRenderer.invoke('gateway-get-mcp-connection'),
  sendGatewayMessage: (platform, target, text) => ipcRenderer.invoke('gateway-send-message', platform, target, text),
  deliverGatewayAgentReply: (request) => ipcRenderer.invoke('gateway-deliver-agent-reply', request),
  onGatewayInput: (callback) => {
    const listener = (_event, input) => callback(input);
    ipcRenderer.on('gateway-input', listener);
    return () => ipcRenderer.removeListener('gateway-input', listener);
  },
  onGatewayStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('gateway-status', listener);
    return () => ipcRenderer.removeListener('gateway-status', listener);
  },
  getUpdateState: () => ipcRenderer.invoke('desktop-update-get-state'),
  markUpdateViewed: (successfulInstallCompletedAt) => ipcRenderer.invoke('desktop-update-mark-viewed', successfulInstallCompletedAt),
  checkForUpdates: () => ipcRenderer.invoke('desktop-update-check'),
  notifyUpdateNetworkOnline: () => ipcRenderer.send('desktop-update-network-online'),
  downloadUpdate: () => ipcRenderer.invoke('desktop-update-download'),
  installUpdate: () => ipcRenderer.invoke('desktop-update-install'),
  onUpdateState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('desktop-update-state', listener);
    return () => ipcRenderer.removeListener('desktop-update-state', listener);
  },
  onPrepareForQuit: (callback) => {
    const listener = (_event, requestId, options = {}) => {
      Promise.resolve()
        .then(() => callback(options))
        .then((ok) => ipcRenderer.send('desktop-durable-flush-complete', requestId, ok !== false))
        .catch(() => ipcRenderer.send('desktop-durable-flush-complete', requestId, false));
    };
    ipcRenderer.on('desktop-prepare-for-quit', listener);
    return () => ipcRenderer.removeListener('desktop-prepare-for-quit', listener);
  },
  onDesktopResume: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('desktop-resume', listener);
    return () => ipcRenderer.removeListener('desktop-resume', listener);
  },
  getWindowVisibility: () => ipcRenderer.invoke('desktop-window-visibility-get'),
  onWindowVisibilityChanged: (callback) => {
    const listener = (_event, visible) => callback(Boolean(visible));
    ipcRenderer.on('desktop-window-visibility-changed', listener);
    return () => ipcRenderer.removeListener('desktop-window-visibility-changed', listener);
  },
  ...(process.platform === 'darwin' ? {
    setMacTitlebarMode: (mode) => ipcRenderer.send('mac-titlebar-mode', mode),
    revealMacTitlebarControls: () => ipcRenderer.send('mac-titlebar-reveal'),
    onMacTitlebarSpaceChanged: (callback) => {
      const listener = (_event, reserved) => callback(Boolean(reserved));
      ipcRenderer.on('mac-titlebar-space-changed', listener);
      return () => ipcRenderer.removeListener('mac-titlebar-space-changed', listener);
    },
  } : {}),
  openPetWindow: (status) => ipcRenderer.invoke('pet-window-open', status),
  updatePetWindow: (status) => ipcRenderer.send('pet-window-status', status),
  updatePetLevel: (state, level) => ipcRenderer.send('pet-window-level', state, level),
  closePetWindow: (mode) => ipcRenderer.send('pet-window-close', mode),
  resizePetWindow: (options) => ipcRenderer.send('pet-window-resize', options),
  movePetWindow: (pos) => ipcRenderer.send('pet-window-move', pos),
  setIgnoreMouseEvents: (ignore, options) => ipcRenderer.send('pet-window-ignore-mouse', ignore, options),
  petReply: (message) => ipcRenderer.send('pet-reply', message),
  onPetReply: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('pet-reply', listener);
    return () => ipcRenderer.removeListener('pet-reply', listener);
  },
  onPetStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('pet-status', listener);
    ipcRenderer.send('pet-window-ready');
    return () => ipcRenderer.removeListener('pet-status', listener);
  },
  onPetLevel: (callback) => {
    const listener = (_event, state, level) => callback(state, level);
    ipcRenderer.on('pet-level', listener);
    return () => ipcRenderer.removeListener('pet-level', listener);
  },
  onPetWindowClosed: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('pet-window-closed', listener);
    return () => ipcRenderer.removeListener('pet-window-closed', listener);
  },
  isElectron: true,
});
