'use strict';

const { spawn } = require('node:child_process');

// A desktop can have several settings tools installed. Try the native one
// first, then fall back if it is missing or rejects the requested panel.
async function launchLinuxSettings(launchers) {
  for (const [command, ...args] of launchers) {
    const opened = await new Promise(resolve => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        child.unref();
        resolve(true);
      }, 400);
      child.once('error', () => { clearTimeout(timer); resolve(false); });
      child.once('exit', code => { clearTimeout(timer); resolve(code === 0); });
    });
    if (opened) return true;
  }
  return false;
}

async function openMicrophoneSettings(shell, panel, platform = process.platform) {
  if (panel !== 'privacy' && panel !== 'input') return false;
  const privacy = panel === 'privacy';
  if (platform === 'win32') {
    await shell.openExternal(privacy ? 'ms-settings:privacy-microphone' : 'ms-settings:sound');
    return true;
  }
  if (platform === 'darwin') {
    await shell.openExternal(privacy
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
      : 'x-apple.systempreferences:com.apple.preference.sound?input');
    return true;
  }
  if (platform !== 'linux') return false;
  const desktop = process.env.XDG_CURRENT_DESKTOP || '';
  const gnome = [['gnome-control-center', 'sound']];
  const kde = [['kcmshell6', 'kcm_pulseaudio'], ['kcmshell5', 'kcm_pulseaudio']];
  const launchers = /kde|plasma/i.test(desktop) ? [...kde, ...gnome] : [...gnome, ...kde];
  if (privacy && /gnome|unity/i.test(desktop)) launchers.unshift(['gnome-control-center', 'privacy']);
  if (/cinnamon/i.test(desktop)) launchers.unshift(['cinnamon-settings', 'sound']);
  if (/mate/i.test(desktop)) launchers.unshift(['mate-volume-control']);
  return launchLinuxSettings([...launchers, ['pavucontrol']]);
}

module.exports = { launchLinuxSettings, openMicrophoneSettings };
