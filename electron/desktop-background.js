'use strict';

function backgroundPolicy(config) {
  // Legacy installs stored this choice under the Channels gateway. New
  // installs can host a phone or a scheduler with Channels switched off.
  const keepRuntime = Boolean(config.keepRunningOnClose && (config.backgroundConfigured || config.enabled));
  return {
    keepRuntime,
    keepActive: keepRuntime && config.keepActiveChatsOnClose !== false,
    keepScheduled: keepRuntime && config.runScheduledTasksInBackground !== false,
    launchAtLogin: keepRuntime && Boolean(config.launchAtLogin),
  };
}

// Each switch edits the latest saved policy. Defaults on a disabled gateway
// are not user consent to start the other background services.
function changeBackgroundMode(config, mode, value, remoteConfigured = false) {
  if (typeof value !== 'boolean' || !['runtime', 'chats', 'schedules', 'login'].includes(mode)) {
    throw new TypeError('Invalid background setting.');
  }
  const policy = backgroundPolicy(config);
  if (mode === 'runtime') {
    if (!value) return { keepRunningOnClose: false, backgroundConfigured: true, backgroundExplicit: false, launchAtLogin: false };
    const restore = config.enabled || config.backgroundConfigured;
    return {
      keepRunningOnClose: true, backgroundConfigured: true, backgroundExplicit: true,
      // Restore the saved sub-options when switching the master back on.
      keepActiveChatsOnClose: Boolean(restore && config.keepActiveChatsOnClose !== false),
      runScheduledTasksInBackground: Boolean(restore && config.runScheduledTasksInBackground !== false),
    };
  }
  const keepActive = mode === 'chats' ? value : policy.keepActive;
  const keepScheduled = mode === 'schedules' ? value : policy.keepScheduled;
  const channels = Object.values(config.platforms || {}).some(item => item?.enabled) ||
    config.telegramBots?.some(bot => bot.enabled !== false);
  const launchAtLogin = mode === 'login' ? value : policy.launchAtLogin;
  const keepRuntime = Boolean(keepActive || keepScheduled || (channels && config.enabled) ||
    launchAtLogin || config.backgroundExplicit || (policy.keepRuntime && remoteConfigured));
  return {
    backgroundConfigured: true,
    keepRunningOnClose: keepRuntime,
    keepActiveChatsOnClose: keepActive,
    runScheduledTasksInBackground: keepScheduled,
    launchAtLogin,
  };
}

// A close can be followed by a show and another close while the first
// server request is still in flight. Coalesce adjacent identical requests
// only. A failed request must never prevent the next transition.
function createTransitionQueue() {
  let tail;
  return (kind, run) => {
    if (tail?.kind === kind) return tail.promise;
    const promise = (tail?.promise ?? Promise.resolve()).then(run, run).finally(() => {
      if (tail?.promise === promise) tail = undefined;
    });
    tail = { kind, promise };
    return promise;
  };
}

module.exports = { backgroundPolicy, changeBackgroundMode, createTransitionQueue };
