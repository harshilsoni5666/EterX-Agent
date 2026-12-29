'use client';

import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  Battery,
  Bluetooth,
  BluetoothOff,
  Check,
  ExternalLink,
  Gamepad2,
  Headphones,
  Headset,
  Keyboard,
  Laptop,
  LoaderCircle,
  Mic,
  Mouse,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Speaker,
  Square,
  Trash2,
  Volume2,
  Watch,
  X,
} from 'lucide-react';
import { createPlaybackContext } from '../../lib/audio-output';
import {
  formatBatteryLabel,
  formatDeviceSubtitle,
  formatPairingPin,
  matchingAudioEndpoint,
  partitionBluetoothDevices,
  type AudioOption,
  type BluetoothActionResult,
  type BluetoothCategory,
  type BluetoothDevice,
  type BluetoothSnapshot,
} from '../../lib/bluetooth-settings';
import { captureMicrophone, microphoneIssue, requireMicrophonePermission, type MicrophoneIssue } from '../../lib/microphone';
import { MicrophoneHelpDialog } from '../ui/microphone-help-dialog';
import settingsPanelStyles from './settings-panel.module.css';
import styles from './voice-audio-settings.module.css';

type VoiceBridge = {
  platform?: string;
  requestLiveMediaPermissions?: () => Promise<{ microphone?: string }>;
  getVoiceBluetoothState?: () => Promise<BluetoothSnapshot>;
  subscribeVoiceBluetooth?: () => Promise<BluetoothSnapshot>;
  unsubscribeVoiceBluetooth?: () => Promise<boolean>;
  onVoiceBluetoothState?: (callback: (snapshot: BluetoothSnapshot) => void) => () => void;
  setVoiceBluetoothPower?: (enabled: boolean) => Promise<BluetoothActionResult>;
  startVoiceBluetoothScan?: () => Promise<BluetoothActionResult>;
  stopVoiceBluetoothScan?: () => Promise<BluetoothActionResult>;
  pairVoiceBluetoothDevice?: (id: string) => Promise<BluetoothActionResult>;
  respondVoiceBluetoothPairing?: (payload: { sessionId: string; accept: boolean; pin?: string }) => Promise<BluetoothActionResult>;
  getVoiceBluetoothDevices?: (scan: boolean) => Promise<{ devices: BluetoothDevice[]; error?: string }>;
  connectVoiceBluetoothDevice?: (id: string) => Promise<BluetoothActionResult | boolean>;
  disconnectVoiceBluetoothDevice?: (id: string) => Promise<BluetoothActionResult>;
  unpairVoiceBluetoothDevice?: (id: string) => Promise<BluetoothActionResult>;
  openVoiceBluetoothSettings?: () => Promise<boolean>;
};

type PreviewKind = 'microphone' | 'speakers';
type AudioPreview = { kind: PreviewKind; context: AudioContext; stream?: MediaStream; timer?: number; frame?: number };
type ActionState = { id: string; kind: 'connecting' | 'disconnecting' | 'pairing' | 'removing' } | null;

const bridge = () => (window as Window & { electronAPI?: VoiceBridge }).electronAPI;

function isNamedDevice(device: MediaDeviceInfo) {
  return device.deviceId && !['default', 'communications'].includes(device.deviceId);
}

function deviceOptions(devices: MediaDeviceInfo[], kind: 'audioinput' | 'audiooutput', selectedId: string) {
  const fallbackName = kind === 'audioinput' ? 'Microphone' : 'Speakers';
  const options: AudioOption[] = devices
    .filter(device => device.kind === kind && isNamedDevice(device))
    .map((device, index) => ({ value: device.deviceId, label: device.label || `${fallbackName} ${index + 1}` }));
  const defaultLabel = devices.find(device => device.kind === kind && device.deviceId === 'default')?.label;
  return {
    available: options,
    options: [
      { value: 'default', label: defaultLabel || 'System default' },
      ...options,
      ...(selectedId !== 'default' && !options.some(device => device.value === selectedId)
        ? [{ value: selectedId, label: `Saved ${fallbackName.toLowerCase()} (unavailable)` }]
        : []),
    ],
  };
}

function CategoryIcon({ category }: { category?: BluetoothCategory }) {
  switch (category) {
    case 'headset':
    case 'earbuds':
      return <Headset size={16} aria-hidden="true" />;
    case 'headphones':
      return <Headphones size={16} aria-hidden="true" />;
    case 'speaker':
      return <Speaker size={16} aria-hidden="true" />;
    case 'microphone':
      return <Mic size={16} aria-hidden="true" />;
    case 'keyboard':
      return <Keyboard size={16} aria-hidden="true" />;
    case 'mouse':
      return <Mouse size={16} aria-hidden="true" />;
    case 'gamepad':
      return <Gamepad2 size={16} aria-hidden="true" />;
    case 'phone':
      return <Smartphone size={16} aria-hidden="true" />;
    case 'computer':
      return <Laptop size={16} aria-hidden="true" />;
    case 'wearable':
      return <Watch size={16} aria-hidden="true" />;
    default:
      return <Bluetooth size={16} aria-hidden="true" />;
  }
}

export function VoiceAudioSettings({ microphoneId, outputId, onMicrophoneChange, onOutputChange, Select, children }: {
  microphoneId: string;
  outputId: string;
  onMicrophoneChange: (value: string) => void;
  onOutputChange: (value: string) => void;
  Select: ComponentType<{ value: string; options: AudioOption[]; onChange: (value: string) => void; className?: string; ariaLabel?: string }>;
  children?: ReactNode;
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceError, setDeviceError] = useState('');
  const [micHelp, setMicHelp] = useState<{ issue: MicrophoneIssue; retry: 'access' | 'preview' } | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [activePreview, setActivePreview] = useState<PreviewKind | null>(null);
  const [snapshot, setSnapshot] = useState<BluetoothSnapshot | null>(null);
  const [bluetoothLoading, setBluetoothLoading] = useState(true);
  const [bluetoothError, setBluetoothError] = useState('');
  const [permissionHelp, setPermissionHelp] = useState(false);
  const [powerBusy, setPowerBusy] = useState(false);
  const [actionState, setActionState] = useState<ActionState>(null);
  const [confirmForgetId, setConfirmForgetId] = useState('');
  const [pinDraft, setPinDraft] = useState('');
  const [showAllDevices, setShowAllDevices] = useState(false);
  const mounted = useRef(false);
  const requests = useRef({ media: 0, bluetooth: 0 });
  const prevConnectedKeys = useRef<string | null>(null);
  const lastBluetoothUpdate = useRef(0);
  const audioRefreshTimer = useRef<number | undefined>(undefined);
  const mediaRead = useRef<Promise<void> | null>(null);
  const preview = useRef<AudioPreview | null>(null);
  const level = useRef<HTMLMeterElement>(null);

  const refreshDevices = useCallback(() => {
    requests.current.media++;
    if (mediaRead.current) return mediaRead.current;
    // Focus, Bluetooth and devicechange can describe the same transition.
    // Coalesce a burst and repeat once if the device list changed mid-read.
    mediaRead.current = Promise.resolve().then(async () => {
      try {
        while (mounted.current) {
          const request = requests.current.media;
          try {
            const media = navigator.mediaDevices;
            if (!media?.enumerateDevices) throw new Error('Audio device selection is available in the EterX desktop app.');
            const next = await media.enumerateDevices();
            if (!mounted.current || requests.current.media !== request) continue;
            setDevices(previous => previous.length === next.length && previous.every((device, index) => {
              const current = next[index];
              return device.deviceId === current.deviceId && device.kind === current.kind &&
                device.groupId === current.groupId && device.label === current.label;
            }) ? previous : next);
          } catch (error) {
            if (!mounted.current || requests.current.media !== request) continue;
            setDeviceError(error instanceof Error ? error.message : 'Audio devices could not be listed.');
          }
          break;
        }
      } finally {
        mediaRead.current = null;
      }
    });
    return mediaRead.current;
  }, []);

  const scheduleAudioRefresh = useCallback((delay: number) => {
    window.clearTimeout(audioRefreshTimer.current);
    audioRefreshTimer.current = window.setTimeout(() => {
      audioRefreshTimer.current = undefined;
      if (mounted.current) void refreshDevices();
    }, delay);
  }, [refreshDevices]);

  const applyBluetoothSnapshot = useCallback((next: BluetoothSnapshot | null) => {
    if (!mounted.current || !next) return;
    if (next.updatedAt && next.updatedAt < lastBluetoothUpdate.current) return;
    if (next.updatedAt) lastBluetoothUpdate.current = next.updatedAt;
    setSnapshot(next);
    setBluetoothLoading(false);
    setBluetoothError(next.error || '');
    setPermissionHelp(Boolean(next.permissionHelp));

    const connectedKey = next.devices
      .filter(device => device.connected)
      .map(device => device.id)
      .sort()
      .join('|');
    if (prevConnectedKeys.current !== null && connectedKey !== prevConnectedKeys.current) {
      void refreshDevices();
      scheduleAudioRefresh(750);
    }
    prevConnectedKeys.current = connectedKey;
  }, [refreshDevices, scheduleAudioRefresh]);

  const refreshBluetooth = useCallback(async (scan = false) => {
    const api = bridge();
    const request = ++requests.current.bluetooth;
    if (!api?.subscribeVoiceBluetooth && !api?.getVoiceBluetoothState && !api?.getVoiceBluetoothDevices) {
      if (mounted.current) setBluetoothLoading(false);
      return;
    }
    try {
      if (scan && api.startVoiceBluetoothScan) {
        setBluetoothError('');
        const res = await api.startVoiceBluetoothScan();
        if (!mounted.current || requests.current.bluetooth !== request) return;
        if (res.state) applyBluetoothSnapshot(res.state);
        if (!res.ok && res.error) setBluetoothError(res.error);
        setPermissionHelp(Boolean(res.permissionHelp));
        return;
      }
      if (api.getVoiceBluetoothState) {
        const next = await api.getVoiceBluetoothState();
        if (mounted.current && requests.current.bluetooth === request) applyBluetoothSnapshot(next);
        return;
      }
      if (api.getVoiceBluetoothDevices) {
        const result = await api.getVoiceBluetoothDevices(scan);
        if (!mounted.current || requests.current.bluetooth !== request) return;
        applyBluetoothSnapshot({
          platform: 'unknown',
          adapter: { available: true, powered: true, canTogglePower: false, scanning: false },
          devices: result?.devices || [],
          pairingRequest: null,
          error: result?.error,
        });
      }
    } catch {
      if (mounted.current && requests.current.bluetooth === request) {
        setBluetoothLoading(false);
        setBluetoothError('Bluetooth status could not be updated.');
      }
    }
  }, [applyBluetoothSnapshot]);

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
    const api = bridge();
    mounted.current = true;
    let disposed = false;
    let receivedPush = false;
    void refreshDevices();

    const unsubscribePush = api?.onVoiceBluetoothState?.(next => {
      if (disposed) return;
      receivedPush = true;
      // Native events are ordered even when the system clock moves back.
      lastBluetoothUpdate.current = next.updatedAt || 0;
      applyBluetoothSnapshot(next);
    });

    if (api?.subscribeVoiceBluetooth) {
      const request = ++generations.bluetooth;
      setBluetoothLoading(true);
      void api.subscribeVoiceBluetooth()
        .then(initial => {
          if (disposed || request !== generations.bluetooth) return;
          if (!receivedPush || (initial?.updatedAt || 0) > lastBluetoothUpdate.current) {
            applyBluetoothSnapshot(initial);
          }
        })
        .catch(() => {
          if (!disposed && !receivedPush && request === generations.bluetooth) {
            setBluetoothLoading(false);
            setBluetoothError('Could not connect to system Bluetooth.');
          }
        });
    } else {
      void refreshBluetooth(false);
    }

    const onDeviceChange = () => { void refreshDevices(); };
    const onFocus = () => {
      void refreshDevices();
      void refreshBluetooth(false);
    };
    navigator.mediaDevices?.addEventListener('devicechange', onDeviceChange);
    window.addEventListener('focus', onFocus);

    return () => {
      disposed = true;
      mounted.current = false;
      generations.media++;
      generations.bluetooth++;
      window.clearTimeout(audioRefreshTimer.current);
      navigator.mediaDevices?.removeEventListener('devicechange', onDeviceChange);
      window.removeEventListener('focus', onFocus);
      unsubscribePush?.();
      void api?.unsubscribeVoiceBluetooth?.();
      stopPreview();
    };
  }, [applyBluetoothSnapshot, refreshBluetooth, refreshDevices, stopPreview]);

  useEffect(() => { stopPreview(); }, [microphoneId, outputId, stopPreview]);

  useEffect(() => {
    if (!snapshot?.pairingRequest) setPinDraft('');
  }, [snapshot?.pairingRequest]);

  async function requestMicrophone(deviceId?: string) {
    const permission = await bridge()?.requestLiveMediaPermissions?.();
    if (!mounted.current) return;
    requireMicrophonePermission(permission?.microphone);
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
      if (!mounted.current) return;
      const issue = microphoneIssue(error);
      if (issue) setMicHelp({ issue, retry: 'access' });
      else setDeviceError(error instanceof Error ? error.message : 'Audio device access was unavailable.');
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
      const issue = kind === 'microphone' && microphoneIssue(error);
      if (issue) setMicHelp({ issue, retry: 'preview' });
      else setDeviceError(error instanceof Error ? error.message : 'The audio check could not start.');
    }
  }

  async function toggleBluetoothPower() {
    const api = bridge();
    if (!api?.setVoiceBluetoothPower || !snapshot) return;
    const nextPowered = !snapshot.adapter.powered;
    setPowerBusy(true);
    setBluetoothError('');
    setPermissionHelp(false);
    try {
      const res = await api.setVoiceBluetoothPower(nextPowered);
      if (!mounted.current) return;
      if (res.state) applyBluetoothSnapshot(res.state);
      if (!res.ok && res.error) setBluetoothError(res.error);
      setPermissionHelp(Boolean(res.permissionHelp));
      if (res.ok && nextPowered) {
        void refreshDevices();
      }
    } catch {
      if (mounted.current) setBluetoothError('Could not change Bluetooth power state.');
    } finally {
      if (mounted.current) setPowerBusy(false);
    }
  }

  async function toggleScan() {
    const api = bridge();
    if (!api) return;
    if (snapshot?.adapter.scanning && api.stopVoiceBluetoothScan) {
      const res = await api.stopVoiceBluetoothScan().catch(() => null);
      if (mounted.current && res?.state) applyBluetoothSnapshot(res.state);
      return;
    }
    await refreshBluetooth(true);
  }

  async function runDeviceAction(
    id: string,
    kind: NonNullable<ActionState>['kind'],
    invoke: (api: VoiceBridge) => Promise<BluetoothActionResult | boolean> | undefined,
  ) {
    const api = bridge();
    if (!api) return;
    setConfirmForgetId('');
    setActionState({ id, kind });
    setBluetoothError('');
    setPermissionHelp(false);
    try {
      const raw = await invoke(api);
      if (!mounted.current) return;
      const result: BluetoothActionResult = typeof raw === 'boolean'
        ? { ok: raw }
        : (raw || { ok: false });
      if (result.state) applyBluetoothSnapshot(result.state);
      if (!result.ok) {
        setBluetoothError(result.error || `Could not ${kind === 'removing' ? 'remove' : kind.replace(/ing$/, '')} the device.`);
        setPermissionHelp(Boolean(result.permissionHelp));
      } else {
        await refreshDevices();
        if (mounted.current) scheduleAudioRefresh(650);
      }
    } catch {
      if (mounted.current) setBluetoothError('Bluetooth action failed. Check that the device is powered on and nearby.');
    } finally {
      if (mounted.current) setActionState(null);
    }
  }

  async function respondPairing(accept: boolean) {
    const req = snapshot?.pairingRequest;
    const api = bridge();
    if (!req || !api?.respondVoiceBluetoothPairing) return;
    try {
      const res = await api.respondVoiceBluetoothPairing({
        sessionId: req.sessionId,
        accept,
        pin: pinDraft.trim(),
      });
      if (mounted.current && res?.state) applyBluetoothSnapshot(res.state);
    } catch {
      if (mounted.current) setBluetoothError('Could not respond to pairing prompt.');
    }
  }

  async function openBluetooth() {
    try {
      if (await bridge()?.openVoiceBluetoothSettings?.()) return;
    } catch { /* Window may close before IPC reply. */ }
    if (mounted.current) setBluetoothError('Open Bluetooth settings on your device to adjust OS permissions.');
  }

  const inputs = deviceOptions(devices, 'audioinput', microphoneId);
  const outputs = deviceOptions(devices, 'audiooutput', outputId);
  const needsPermission = devices.some(device => device.kind === 'audioinput' && !device.label);

  const api = typeof window !== 'undefined' ? bridge() : undefined;
  const hasDesktopBluetooth = Boolean(api?.subscribeVoiceBluetooth || api?.getVoiceBluetoothDevices);
  const adapter = snapshot?.adapter || {
    available: hasDesktopBluetooth,
    powered: false,
    canTogglePower: false,
    scanning: false,
  };
  const bluetoothDevices = [...(snapshot?.devices || [])];

  // Include any Bluetooth audio endpoints exposed by the browser that aren't already listed by the OS backend.
  for (const option of [...inputs.available, ...outputs.available]) {
    if (!/\bbluetooth\b/i.test(option.label)) continue;
    const alreadyMapped = bluetoothDevices.some(
      device =>
        matchingAudioEndpoint(device.name, [option], 'audioinput')
        || matchingAudioEndpoint(device.name, [option], 'audiooutput'),
    );
    if (alreadyMapped) continue;
    bluetoothDevices.push({
      id: `media:${option.value}`,
      name: option.label,
      category: 'headset',
      audio: true,
      connected: true,
      paired: true,
    });
  }

  const { myDevices, nearbyDevices, hiddenNonAudioCount } = partitionBluetoothDevices(bluetoothDevices, showAllDevices);
  const connectedCount = myDevices.filter(device => device.connected).length;
  const busyId = actionState?.id || snapshot?.busyDeviceId || '';
  const pairingRequest = snapshot?.pairingRequest || null;

  const statusText = !hasDesktopBluetooth
    ? 'Desktop only'
    : bluetoothLoading && !snapshot
      ? 'Checking…'
      : !adapter.available
        ? 'Unavailable'
        : !adapter.powered
          ? 'Off'
          : adapter.scanning
            ? 'Scanning…'
            : connectedCount > 0
              ? `${connectedCount} connected`
              : 'On';

  const renderDeviceRow = (device: BluetoothDevice) => {
    const input = device.connected ? matchingAudioEndpoint(device.name, inputs.available, 'audioinput') : undefined;
    const output = device.connected ? matchingAudioEndpoint(device.name, outputs.available, 'audiooutput') : undefined;
    const isBusy = busyId === device.id;
    const currentAction = actionState?.id === device.id ? actionState.kind : null;
    const batteryLabel = formatBatteryLabel(device);
    const subtitle = formatDeviceSubtitle(device, {
      hasAudioEndpoint: Boolean(input || output),
      busyAction: currentAction,
      adapterPowered: adapter.powered,
    });
    const confirmingForget = confirmForgetId === device.id;

    return (
      <div
        key={device.id}
        className={`eterx-settings-stack-row ${device.paired && !adapter.powered ? styles.deviceDimmed : ''}`}
      >
        <div className={styles.row}>
          <div className={styles.label}>
            <span className={styles.deviceIcon} data-connected={device.connected && adapter.powered ? 'true' : undefined}>
              <CategoryIcon category={device.category} />
            </span>
            <div className="min-w-0">
              <div className={styles.deviceTitleRow}>
                <h4>{device.name}</h4>
                {batteryLabel && (
                  <span className={styles.batteryBadge} title="Reported battery level">
                    <Battery size={12} aria-hidden="true" />
                    {batteryLabel}
                  </span>
                )}
              </div>
              <p>{subtitle}</p>
            </div>
          </div>
          <div className={styles.actions}>
            {confirmingForget ? (
              <>
                <button
                  type="button"
                  className={styles.dangerButton}
                  disabled={Boolean(busyId)}
                  onClick={() => void runDeviceAction(device.id, 'removing', b => b.unpairVoiceBluetoothDevice?.(device.id))}
                >
                  {isBusy && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                  Remove
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={`Cancel removing ${device.name}`}
                  onClick={() => setConfirmForgetId('')}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </>
            ) : device.paired ? (
              <>
                {adapter.powered && device.connected && input && (
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={`Use ${device.name} as microphone`}
                    aria-pressed={microphoneId === input.value}
                    onClick={() => onMicrophoneChange(input.value)}
                  >
                    {microphoneId === input.value ? <Check size={14} aria-hidden="true" /> : <Mic size={14} aria-hidden="true" />}
                    {microphoneId === input.value ? 'Mic active' : 'Microphone'}
                  </button>
                )}
                {adapter.powered && device.connected && output && (
                  <button
                    type="button"
                    className={styles.button}
                    aria-label={`Use ${device.name} as speakers`}
                    aria-pressed={outputId === output.value}
                    onClick={() => onOutputChange(output.value)}
                  >
                    {outputId === output.value ? <Check size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />}
                    {outputId === output.value ? 'Speakers active' : 'Speakers'}
                  </button>
                )}
                {adapter.powered && !device.connected && !device.id.startsWith('media:') && (
                  <button
                    type="button"
                    className={device.audio ? styles.primaryButton : styles.button}
                    disabled={Boolean(busyId) || powerBusy}
                    onClick={() => void runDeviceAction(device.id, 'connecting', b => b.connectVoiceBluetoothDevice?.(device.id))}
                  >
                    {isBusy && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                    {isBusy ? 'Connecting…' : 'Connect'}
                  </button>
                )}
                {adapter.powered && device.connected && !device.id.startsWith('media:') && api?.disconnectVoiceBluetoothDevice && (
                  <button
                    type="button"
                    className={styles.button}
                    disabled={Boolean(busyId) || powerBusy}
                    onClick={() => void runDeviceAction(device.id, 'disconnecting', b => b.disconnectVoiceBluetoothDevice?.(device.id))}
                  >
                    {isBusy && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                    {isBusy ? 'Disconnecting…' : 'Disconnect'}
                  </button>
                )}
                {!device.id.startsWith('media:') && api?.unpairVoiceBluetoothDevice && (
                  <button
                    type="button"
                    className={styles.iconButton}
                    aria-label={`Forget ${device.name}`}
                    title="Forget device"
                    disabled={Boolean(busyId) || powerBusy}
                    onClick={() => setConfirmForgetId(device.id)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={Boolean(busyId) || powerBusy || !adapter.powered}
                onClick={() => void runDeviceAction(device.id, 'pairing', b => b.pairVoiceBluetoothDevice?.(device.id))}
              >
                {isBusy ? <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
                {isBusy ? 'Pairing…' : 'Pair'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className={styles.sections}>
      {micHelp && <MicrophoneHelpDialog issue={micHelp.issue} onDismiss={() => setMicHelp(null)}
        onRetry={() => { void (micHelp.retry === 'preview' ? playPreview('microphone') : allowAudioAccess()); }} />}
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

      <section aria-label="Bluetooth" data-settings-search-target="bluetooth-audio" tabIndex={-1}>
        <div className={styles.heading}>
          <div className={styles.headingTitle}>
            <h3>
              {adapter.powered ? <Bluetooth size={16} aria-hidden="true" /> : <BluetoothOff size={16} aria-hidden="true" />}
              Bluetooth
            </h3>
            <span className={styles.statusPill} data-active={adapter.powered ? 'true' : undefined}>
              <span aria-hidden="true" className={styles.statusDot} />
              {statusText}
            </span>
            {hasDesktopBluetooth && (hiddenNonAudioCount > 0 || showAllDevices) && bluetoothDevices.length > 0 && (
              <button
                type="button"
                className={styles.filterChip}
                aria-pressed={showAllDevices}
                onClick={() => setShowAllDevices(value => !value)}
              >
                {showAllDevices ? 'Showing all devices' : `All devices (${bluetoothDevices.length})`}
              </button>
            )}
          </div>
          {hasDesktopBluetooth && adapter.available && (
            <div className={styles.headingControls}>
              {adapter.powered && (
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => void toggleScan()}
                  disabled={powerBusy || Boolean(busyId)}
                  aria-pressed={adapter.scanning}
                >
                  {adapter.scanning
                    ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />
                    : <RefreshCw size={14} aria-hidden="true" />}
                  {adapter.scanning ? 'Stop scan' : 'Scan'}
                </button>
              )}
              {adapter.canTogglePower && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={adapter.powered}
                  aria-label="Bluetooth power"
                  disabled={powerBusy || Boolean(busyId)}
                  onClick={() => void toggleBluetoothPower()}
                  className={settingsPanelStyles.toggle}
                >
                  <span aria-hidden="true" className={settingsPanelStyles.toggleThumb} />
                </button>
              )}
            </div>
          )}
        </div>

        <div className="eterx-settings-stack">
          {pairingRequest && (
            <div className={`eterx-settings-stack-row ${styles.pairingCard}`} role="region" aria-label="Bluetooth pairing request">
              <div className={styles.pairingHeader}>
                <div className={styles.label}>
                  <span className={styles.deviceIcon} data-connected="true">
                    <ShieldCheck size={16} aria-hidden="true" />
                  </span>
                  <div>
                    <h4>
                      {pairingRequest.kind === 'display-pin'
                        ? `Enter this PIN on ${pairingRequest.deviceName}`
                        : pairingRequest.kind === 'provide-pin'
                          ? `Enter pairing PIN for ${pairingRequest.deviceName}`
                          : `Pair with ${pairingRequest.deviceName}?`}
                    </h4>
                    <p>
                      {pairingRequest.kind === 'confirm-pin'
                        ? 'Make sure the code below matches what is shown on your device.'
                        : pairingRequest.kind === 'display-pin'
                          ? 'Type this code on your device and press Enter.'
                          : pairingRequest.kind === 'provide-pin'
                            ? 'Enter the PIN shown on your device or in its manual.'
                            : 'Approve pairing to connect this device.'}
                    </p>
                  </div>
                </div>
                <div className={styles.actions}>
                  {pairingRequest.pin && (
                    <span className={styles.pinBadge} aria-label={`Pairing code ${pairingRequest.pin}`}>
                      {formatPairingPin(pairingRequest.pin)}
                    </span>
                  )}
                  {pairingRequest.kind === 'provide-pin' && (
                    <input
                      type="text"
                      value={pinDraft}
                      onChange={event => setPinDraft(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' && pinDraft.trim()) void respondPairing(true);
                      }}
                      placeholder="PIN code"
                      aria-label="Bluetooth pairing PIN"
                      className={styles.pinInput}
                    />
                  )}
                  {pairingRequest.kind !== 'display-pin' && (
                    <button
                      type="button"
                      className={styles.primaryButton}
                      disabled={pairingRequest.kind === 'provide-pin' && !pinDraft.trim()}
                      onClick={() => void respondPairing(true)}
                    >
                      Pair
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => void respondPairing(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          )}

          {!hasDesktopBluetooth ? (
            <>
              {myDevices.map(renderDeviceRow)}
              <div className="eterx-settings-stack-row">
                <p className={styles.hint} role="status">
                  Real-time Bluetooth power, pairing, and device controls are available in the EterX desktop app.
                </p>
              </div>
            </>
          ) : bluetoothLoading && !snapshot ? (
            <div className="eterx-settings-stack-row">
              <div className={styles.row}>
                <div className={styles.label}>
                  <LoaderCircle size={16} className="motion-safe:animate-spin" aria-hidden="true" />
                  <div>
                    <h4>Checking Bluetooth…</h4>
                    <p>Reading adapter status and paired audio hardware.</p>
                  </div>
                </div>
              </div>
            </div>
          ) : !adapter.available ? (
            <div className="eterx-settings-stack-row">
              <div className={styles.row}>
                <div className={styles.label}>
                  <span className={styles.deviceIcon}><BluetoothOff size={16} aria-hidden="true" /></span>
                  <div>
                    <h4>Bluetooth is unavailable</h4>
                    <p>No active Bluetooth adapter was found on this device.</p>
                  </div>
                </div>
                <div className={styles.actions}>
                  <button type="button" className={styles.button} onClick={() => void refreshBluetooth(false)}>
                    <RefreshCw size={14} aria-hidden="true" /> Retry
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {!adapter.powered && (
                <div className="eterx-settings-stack-row">
                  <div className={styles.row}>
                    <div className={styles.label}>
                      <span className={styles.deviceIcon}><BluetoothOff size={16} aria-hidden="true" /></span>
                      <div>
                        <h4>Bluetooth is turned off</h4>
                        <p>Turn on Bluetooth to connect headphones or speakers, or pair nearby devices.</p>
                      </div>
                    </div>
                    {adapter.canTogglePower && (
                      <div className={styles.actions}>
                        <button
                          type="button"
                          className={styles.primaryButton}
                          disabled={powerBusy}
                          onClick={() => void toggleBluetoothPower()}
                        >
                          {powerBusy && <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />}
                          {powerBusy ? 'Turning on…' : 'Turn on Bluetooth'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {myDevices.length > 0 && (
                <>
                  {(adapter.scanning || nearbyDevices.length > 0) && (
                    <div className={styles.groupLabel}><span>My devices</span></div>
                  )}
                  {myDevices.map(renderDeviceRow)}
                </>
              )}

              {adapter.powered && (adapter.scanning || nearbyDevices.length > 0) && (
                <>
                  <div className={styles.groupLabel}>
                    <span>Available to pair</span>
                    {adapter.scanning && <span>Searching…</span>}
                  </div>
                  {nearbyDevices.length > 0
                    ? nearbyDevices.map(renderDeviceRow)
                    : (
                      <div className="eterx-settings-stack-row">
                        <p className={styles.hint} role="status">
                          Listening for nearby Bluetooth devices… Make sure your headphones or speaker are in pairing mode.
                        </p>
                      </div>
                    )}
                </>
              )}

              {adapter.powered && !adapter.scanning && myDevices.length === 0 && nearbyDevices.length === 0 && (
                <div className="eterx-settings-stack-row">
                  <div className={styles.row}>
                    <div className={styles.label}>
                      <span className={styles.deviceIcon}><Bluetooth size={16} aria-hidden="true" /></span>
                      <div>
                        <h4>No Bluetooth devices</h4>
                        <p>Put your headphones, headset, or speaker in pairing mode and scan for devices.</p>
                      </div>
                    </div>
                    <div className={styles.actions}>
                      <button type="button" className={styles.primaryButton} onClick={() => void toggleScan()}>
                        <RefreshCw size={14} aria-hidden="true" /> Scan for devices
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {(bluetoothError || permissionHelp) && (
          <div className={styles.errorRow}>
            {bluetoothError && <p role="alert" className={styles.error}>{bluetoothError}</p>}
            {permissionHelp && (
              <button type="button" className={styles.button} onClick={() => void openBluetooth()}>
                <ExternalLink size={14} aria-hidden="true" /> System Bluetooth settings
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
