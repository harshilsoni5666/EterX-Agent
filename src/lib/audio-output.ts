type AudioContextWithSink = AudioContext & { setSinkId?: (id: string) => Promise<void> };

const selectedSink = (deviceId?: string) => deviceId && deviceId !== 'default' ? deviceId : undefined;

function outputDeviceError(error: unknown) {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return new Error('Allow access to the selected speakers and try again.');
  }
  return new Error('The selected speakers are unavailable. Reconnect the device or choose System default in Settings → Voice.');
}

export function createPlaybackContext(deviceId?: string, options?: AudioContextOptions): AudioContext {
  const Context = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) throw new Error('Audio playback is unavailable in this app session.');
  const sinkId = selectedSink(deviceId);
  if (!sinkId) return new Context(options);
  if (typeof (Context.prototype as AudioContextWithSink).setSinkId !== 'function') {
    throw new Error('This app session uses the system audio output. Choose System default in Settings → Voice.');
  }
  const routed: AudioContextOptions & { sinkId: string } = { ...options, sinkId };
  try { return new Context(routed); }
  catch (error) { throw outputDeviceError(error); }
}

export async function routeAudioElement(element: HTMLMediaElement, deviceId?: string) {
  const sinkId = selectedSink(deviceId);
  if (!sinkId) return;
  if (typeof element.setSinkId !== 'function') {
    throw new Error('This app session uses the system audio output. Choose System default in Settings → Voice.');
  }
  try { await element.setSinkId(sinkId); }
  catch (error) { throw outputDeviceError(error); }
}
