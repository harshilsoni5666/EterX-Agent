'use client';

import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Bluetooth, Check, ExternalLink, Headphones, LoaderCircle, Mic, Play, RefreshCw, Square, Volume2 } from 'lucide-react';
import { createPlaybackContext } from '../../lib/audio-output';
import { captureMicrophone } from '../../lib/microphone';
import styles from './voice-audio-settings.module.css';

type Option = { value: string; label: string };
type BluetoothDevice = { id?: string; name: string; audio: boolean; paired: boolean; connected: boolean };
type VoiceBridge = {
  requestLiveMediaPermissions?: () => Promise<{ microphone?: string }>;
  getVoiceBluetoothDevices?: (scan: boolean) => Promise<{ devices: BluetoothDevice[]; error?: string }>;
  openVoiceBluetoothSettings?: () => Promise<boolean>;
  connectVoiceBluetoothDevice?: (id: string) => Promise<boolean>;
};
type PreviewKind = 'microphone' | 'speakers';
type AudioPreview = { kind: PreviewKind; context: AudioContext; stream?: MediaStream; timer?: number; frame?: number };

const bridge = () => (window as Window & { electronAPI?: VoiceBridge }).electronAPI;
const nameKey = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function isNamedDevice(device: MediaDeviceInfo) {
  return device.deviceId && !['default', 'communications'].includes(device.deviceId);
}

function deviceOptions(devices: MediaDeviceInfo[], kind: 'audioinput' | 'audiooutput', selectedId: string) {
  const fallbackName = kind === 'audioinput' ? 'Microphone' : 'Speakers';
  const options = devices.filter(device => device.kind === kind && isNamedDevice(device))
    .map((device, index) => ({ value: device.deviceId, label: device.label || `${fallbackName} ${index + 1}` }));
  const defaultLabel = devices.find(device => device.kind === kind && device.deviceId === 'default')?.label;
  return {
    available: options,
    options: [
      { value: 'default', label: defaultLabel || 'System default' },
      ...options,
      ...(selectedId !== 'default' && !options.some(device => device.value === selectedId)
        ? [{ value: selectedId, label: `Saved ${fallbackName.toLowerCase()} (unavailable)` }] : []),
    ],
  };
}

function matchingDevice(name: string, choices: Option[]) {
  const key = nameKey(name);
  if (key.length < 3) return choices.find(choice => nameKey(choice.label) === key);
  return choices.find(choice => nameKey(choice.label) === key) || choices.find(choice => ` ${nameKey(choice.label)} `.includes(` ${key} `));
}

export function VoiceAudioSettings({ microphoneId, outputId, onMicrophoneChange, onOutputChange, Select, children }: {
  microphoneId: string;
  outputId: string;
  onMicrophoneChange: (value: string) => void;
  onOutputChange: (value: string) => void;
  Select: ComponentType<{ value: string; options: Option[]; onChange: (value: string) => void; className?: string; ariaLabel?: string }>;
  children?: ReactNode;
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceError, setDeviceError] = useState('');
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [activePreview, setActivePreview] = useState<PreviewKind | null>(null);
  const [bluetooth, setBluetooth] = useState<BluetoothDevice[]>([]);
  const [bluetoothLoading, setBluetoothLoading] = useState(true);
  const [bluetoothError, setBluetoothError] = useState('');
  const [connecting, setConnecting] = useState('');
  const mounted = useRef(false);
  const requests = useRef({ media: 0, bluetooth: 0 });
  const scanInProgress = useRef(false);
  const preview = useRef<AudioPreview | null>(null);
  const level = useRef<HTMLMeterElement>(null);

  const refreshDevices = useCallback(async () => {
    const request = ++requests.current.media;
    try {
      const media = navigator.mediaDevices;
      if (!media?.enumerateDevices) throw new Error('Audio device selection is available in the EterX desktop app.');
      const next = await media.enumerateDevices();
      if (mounted.current && requests.current.media === request) setDevices(next);
    } catch (error) {
      if (mounted.current && requests.current.media === request) {
        setDeviceError(error instanceof Error ? error.message : 'Audio devices could not be listed.');
      }
    }
  }, []);

  const refreshBluetooth = useCallback(async (scan = false) => {
    if (scanInProgress.current) return;
    const request = ++requests.current.bluetooth;
    if (scan) {
      scanInProgress.current = true;
      setBluetoothLoading(true);
    }
    try {
      const result = await bridge()?.getVoiceBluetoothDevices?.(scan);
      if (!mounted.current || requests.current.bluetooth !== request) return;
      setBluetooth(result?.devices || []);
      setBluetoothError(result?.error || '');
    } catch {
      if (mounted.current && requests.current.bluetooth === request) setBluetoothError('Bluetooth devices could not be listed.');
    } finally {
      if (scan) scanInProgress.current = false;
      if (mounted.current && requests.current.bluetooth === request) setBluetoothLoading(false);
    }
  }, []);

  const stopPreview = useCallback(() => {
    const current = preview.current;
    preview.current = null;
    if (!current) return;
    window.clearTimeout(current.timer);
    if (current.frame !== undefined) window.cancelAnimationFrame(current.frame);
    current.stream?.getTracks().forEach(track => track.stop());
    if (current.context.state !== 'closed') void current.context.close().catch(() => {});
    if (level.current) level.current.value = 0;
    if (mounted.current) setActivePreview(null);
  }, []);

  useEffect(() => {
    const generations = requests.current;
    mounted.current = true;
    void refreshDevices();
    void refreshBluetooth();
    const onDeviceChange = () => { void refreshDevices(); };
    const onFocus = () => { void refreshDevices(); void refreshBluetooth(); };
    navigator.mediaDevices?.addEventListener('devicechange', onDeviceChange);
    window.addEventListener('focus', onFocus);
    return () => {
      mounted.current = false;
      generations.media++;
      generations.bluetooth++;
      navigator.mediaDevices?.removeEventListener('devicechange', onDeviceChange);
      window.removeEventListener('focus', onFocus);
      stopPreview();
    };
  }, [refreshDevices, refreshBluetooth, stopPreview]);

  useEffect(() => { stopPreview(); }, [microphoneId, outputId, stopPreview]);

  async function requestMicrophone(deviceId?: string) {
    const permission = await bridge()?.requestLiveMediaPermissions?.();
    if (!mounted.current) return;
    if (permission?.microphone === 'denied' || permission?.microphone === 'restricted') {
      throw new Error('Allow EterX to use the microphone in system privacy settings.');
    }
    return captureMicrophone(deviceId);
  }

  async function allowAudioAccess() {
    let stream: MediaStream | undefined;
    setDeviceError('');
    setPermissionBusy(true);
    try {
      stream = await requestMicrophone();
      if (mounted.current) await refreshDevices();
    } catch (error) {
      if (mounted.current) setDeviceError(error instanceof Error ? error.message : 'Audio device access was unavailable.');
    } finally {
      stream?.getTracks().forEach(track => track.stop());
      if (mounted.current) setPermissionBusy(false);
    }
  }

  async function playPreview(kind: PreviewKind) {
    const wasActive = preview.current?.kind === kind;
    stopPreview();
    if (wasActive) return;
    setDeviceError('');
    let current: AudioPreview | undefined;
    try {
      const context = kind === 'microphone' ? new AudioContext({ latencyHint: 'interactive' }) : createPlaybackContext(outputId);
      current = { kind, context };
      const run = current;
      preview.current = run;
      setActivePreview(kind);
      await context.resume();
      if (preview.current !== run) return;
      if (kind === 'microphone') {
        const stream = await requestMicrophone(microphoneId);
        if (!stream) return;
        if (preview.current !== run) { stream.getTracks().forEach(track => track.stop()); return; }
        run.stream = stream;
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        const tick = () => {
          analyser.getFloatTimeDomainData(samples);
          let energy = 0;
          for (const sample of samples) energy += sample * sample;
          if (level.current) level.current.value = Math.min(1, Math.sqrt(energy / samples.length) * 8);
          run.frame = window.requestAnimationFrame(tick);
        };
        tick();
        const ended = () => {
          if (preview.current !== run) return;
          stopPreview();
          setDeviceError('The microphone disconnected. Reconnect it or choose another input.');
        };
        stream.getAudioTracks().forEach(track => track.addEventListener('ended', ended, { once: true }));
        run.timer = window.setTimeout(stopPreview, 10_000);
        void refreshDevices();
      } else {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.connect(gain).connect(context.destination);
        const start = context.currentTime;
        oscillator.frequency.setValueAtTime(523.25, start);
        oscillator.frequency.setValueAtTime(659.25, start + 0.22);
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(0.09, start + 0.03);
        gain.gain.linearRampToValueAtTime(0, start + 0.5);
        oscillator.onended = () => { if (preview.current === run) stopPreview(); };
        oscillator.start(start);
        oscillator.stop(start + 0.52);
      }
    } catch (error) {
      if (!mounted.current || (current && preview.current !== current)) return;
      stopPreview();
      setDeviceError(error instanceof Error ? error.message : 'The audio check could not start.');
    }
  }

  async function openBluetooth() {
    try {
      if (await bridge()?.openVoiceBluetoothSettings?.()) return;
    } catch { /* The desktop may have closed before the IPC reply. */ }
    if (mounted.current) setBluetoothError('Open Bluetooth settings on your device to pair or reconnect audio hardware.');
  }

  async function connect(id: string) {
    setConnecting(id);
    setBluetoothError('');
    try {
      const connected = await bridge()?.connectVoiceBluetoothDevice?.(id);
      if (!mounted.current) return;
      await Promise.all([refreshDevices(), refreshBluetooth()]);
      if (mounted.current && !connected) setBluetoothError('Could not connect the device. Check that it is on and within range.');
    } catch {
      if (mounted.current) setBluetoothError('Could not connect the device. Try Bluetooth settings.');
    } finally {
      if (mounted.current) setConnecting('');
    }
  }

  const inputs = deviceOptions(devices, 'audioinput', microphoneId);
  const outputs = deviceOptions(devices, 'audiooutput', outputId);
  const needsPermission = devices.some(device => device.kind === 'audioinput' && !device.label);
  const bluetoothRows = bluetooth.flatMap(device => {
    const input = matchingDevice(device.name, inputs.available);
    const output = matchingDevice(device.name, outputs.available);
    return device.audio || input || output ? [{ ...device, input, output }] : [];
  });
  for (const option of [...inputs.available, ...outputs.available]) {
    if (!/\bbluetooth\b/i.test(option.label) || bluetoothRows.some(row => row.input?.value === option.value || row.output?.value === option.value)) continue;
    bluetoothRows.push({
      name: option.label, audio: true, connected: true, paired: true,
      input: inputs.available.find(device => device.label === option.label),
      output: outputs.available.find(device => device.label === option.label),
    });
  }

  return (
    <div className={styles.sections}>
      <section aria-label="Audio devices">
        <div className={styles.heading}>
          <h3>Audio devices</h3>
          <button type="button" className={styles.button} onClick={() => void refreshDevices()}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
        </div>
        <div className="eterx-settings-stack">
          <div data-settings-search-target="microphone-device" tabIndex={-1} className="eterx-settings-stack-row">
            <div className={styles.row}>
              <div className={styles.label}><Mic size={17} aria-hidden="true" /><div><h4>Microphone</h4><p>Input for dictation and Live.</p></div></div>
              <div className={styles.actions}>
                <Select ariaLabel="Microphone device" value={microphoneId} options={inputs.options} onChange={onMicrophoneChange} className={styles.select} />
                <button type="button" className={styles.button} onClick={() => void playPreview('microphone')} disabled={permissionBusy} aria-pressed={activePreview === 'microphone'}>
                  {activePreview === 'microphone' ? <Square size={13} aria-hidden="true" /> : <Mic size={14} aria-hidden="true" />}
                  {activePreview === 'microphone' ? 'Stop check' : 'Check mic'}
                </button>
              </div>
            </div>
            {activePreview === 'microphone' && <div className={styles.level}><span>Input level</span><meter ref={level} min={0} max={1} aria-label="Microphone input level" /></div>}
          </div>
          <div data-settings-search-target="audio-output-device" tabIndex={-1} className="eterx-settings-stack-row">
            <div className={styles.row}>
              <div className={styles.label}><Volume2 size={17} aria-hidden="true" /><div><h4>Speakers</h4><p>Output for Live providers. System voices follow system output.</p></div></div>
              <div className={styles.actions}>
                <Select ariaLabel="Speaker device" value={outputId} options={outputs.options} onChange={onOutputChange} className={styles.select} />
                <button type="button" className={styles.button} onClick={() => void playPreview('speakers')} aria-pressed={activePreview === 'speakers'}>
                  {activePreview === 'speakers' ? <Square size={13} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                  {activePreview === 'speakers' ? 'Stop sound' : 'Play sound'}
                </button>
              </div>
            </div>
          </div>
          {children}
        </div>
        {needsPermission && <div className={styles.notice}><span>Allow microphone access to reveal device names.</span><button className={styles.button} type="button" onClick={() => void allowAudioAccess()} disabled={permissionBusy || activePreview !== null}>{permissionBusy && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />} Allow access</button></div>}
        {deviceError && <p role="alert" className={styles.error}>{deviceError}</p>}
      </section>

      <section aria-label="Bluetooth audio" data-settings-search-target="bluetooth-audio" tabIndex={-1}>
        <div className={styles.heading}>
          <h3><Bluetooth size={16} aria-hidden="true" /> Bluetooth audio</h3>
          <button type="button" className={styles.button} onClick={() => void refreshBluetooth(true).then(refreshDevices)} disabled={bluetoothLoading || Boolean(connecting)}>
            {bluetoothLoading ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
            {bluetoothLoading ? 'Scanning…' : 'Scan devices'}
          </button>
        </div>
        <div className="eterx-settings-stack">
          {bluetoothRows.map(device => (
            <div key={device.id || device.name} className="eterx-settings-stack-row">
              <div className={styles.row}>
                <div className={styles.label}>
                  <Headphones size={17} aria-hidden="true" />
                  <div><h4>{device.name}</h4><p>{device.input || device.output ? 'Ready for audio' : device.connected ? 'Connected' : device.paired ? 'Paired' : 'Available to pair'}</p></div>
                </div>
                <div className={styles.actions}>
                  {device.input && <button type="button" className={styles.button} aria-label={`Use ${device.name} as microphone`} aria-pressed={microphoneId === device.input.value} onClick={() => onMicrophoneChange(device.input!.value)}>{microphoneId === device.input.value ? <Check size={14} aria-hidden="true" /> : <Mic size={14} aria-hidden="true" />} Microphone</button>}
                  {device.output && <button type="button" className={styles.button} aria-label={`Use ${device.name} as speakers`} aria-pressed={outputId === device.output.value} onClick={() => onOutputChange(device.output!.value)}>{outputId === device.output.value ? <Check size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />} Speakers</button>}
                  {device.id && device.paired && !device.connected && !device.input && !device.output && <button type="button" className={styles.button} onClick={() => void connect(device.id!)} disabled={bluetoothLoading || Boolean(connecting)}>{connecting === device.id && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />} {connecting === device.id ? 'Connecting…' : 'Connect'}</button>}
                </div>
              </div>
            </div>
          ))}
          <div className="eterx-settings-stack-row">
            <div className={styles.row}>
              <p className={styles.hint} role="status">{bluetoothLoading && bluetoothRows.length === 0 ? 'Looking for Bluetooth audio devices…' : bluetoothRows.length ? 'Pair new devices in system Bluetooth settings.' : 'Pair or connect headphones, a headset, or a speaker in system Bluetooth settings, then scan here.'}</p>
              <button type="button" className={styles.button} onClick={() => void openBluetooth()}><ExternalLink size={14} aria-hidden="true" /> Bluetooth settings</button>
            </div>
          </div>
        </div>
        {bluetoothError && <p role="status" className={styles.error}>{bluetoothError}</p>}
      </section>
    </div>
  );
}
