'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { subscribeVisibleInterval } from '../../../lib/app-visibility';
import { useWorkspacePaneVisible } from '../../ui/workspace-pane-visibility';
import {
  AlertCircle, ArrowLeft, ArrowUpRight, Cable, Check, CheckCircle2, ChevronDown,
  CircleDashed, Download, Eye, EyeOff, Loader2, Play, RefreshCw, Search, ShieldCheck,
  Smartphone, Unplug, Wifi, X,
} from 'lucide-react';
import type { DeviceCommand } from '../../../lib/devices/commands';
import { deviceRequest } from '../../../lib/devices/client';
import type { DeviceNotice, DeviceSession, DeviceStatus, MobileDevice } from '../../../lib/devices/contracts';
import { AndroidMark, AppleMark, CopyChip } from './device-icons';
import DeviceScreen from './device-screen';
import styles from './device.module.css';

const message = (error: unknown) => error instanceof Error ? error.message : 'Device request failed.';
const isWifiSerial = (id: string) => id.includes(':') || id.includes('._adb-tls-connect._tcp');

function DeviceLoading({
  name,
  description,
  label,
  step = 1,
}: {
  name: string;
  description?: string;
  label: string;
  step?: 1 | 2;
}) {
  return (
    <div className={styles.loadingView} role="status">
      <div className={styles.loadingGlyph}>
        <Smartphone />
      </div>
      <div className={styles.loadingMeta}>
        <strong>{name}</strong>
        {description && <small>{description}</small>}
      </div>
      <div className={styles.loadingStatus}>
        <Loader2 className={styles.spin} />
        <span>{label}</span>
      </div>
      <div className={styles.stepTrack} aria-label={`Step ${step} of 2`}>
        <span data-active="true" />
        <span data-active={step === 2 ? 'true' : undefined} />
      </div>
    </div>
  );
}

function CapabilityItem({ ready, label, detail }: { ready: boolean; label: string; detail: string }) {
  return (
    <div className={styles.capRow} data-ready={ready ? 'true' : 'false'}>
      {ready ? <CheckCircle2 /> : <CircleDashed />}
      <strong>{label}</strong>
      <small>{detail}</small>
    </div>
  );
}

function Wireless({ chat, back }: { chat: string; back: () => void }) {
  const [paired, setPaired] = useState(false);
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [revealCode, setRevealCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const addressInput = useRef<HTMLInputElement>(null);

  const change = (next: boolean) => {
    setPaired(next);
    setCode('');
    setAddress('');
    setError('');
    setSuccess(false);
    setRevealCode(false);
    requestAnimationFrame(() => addressInput.current?.focus());
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!paired) {
        await deviceRequest(chat, { action: 'pair', address, code });
        change(true);
        setSuccess(true);
      } else {
        await deviceRequest(chat, { action: 'connect', address });
        back();
      }
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
      setCode('');
    }
  }

  return (
    <div className={styles.view}>
      <div className={styles.scroll}>
        <div className={styles.sheetNarrow}>
          <header className={styles.inlineHeader}>
            <button type="button" className={styles.icon} title="Back to devices" aria-label="Devices" onClick={back}>
              <ArrowLeft />
            </button>
            <div className={styles.inlineHeaderTitle}>
              <h2>Wireless debugging</h2>
              <small>{paired ? 'Step 2 of 2 · Connect' : 'Step 1 of 2 · Pair phone'}</small>
            </div>
            <span className={styles.stepPill} aria-hidden="true">{paired ? '2/2' : '1/2'}</span>
          </header>

          <form onSubmit={submit} className={styles.formFlow}>
            <div className={styles.segment} role="tablist" aria-label="Wireless setup mode">
              <button
                type="button"
                role="tab"
                aria-selected={!paired}
                disabled={busy}
                onClick={() => change(false)}
              >
                Pair a phone
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={paired}
                disabled={busy}
                onClick={() => change(true)}
              >
                Already paired
              </button>
            </div>

            {success && (
              <div className={styles.bannerSuccess} role="status">
                <Check />
                <span>Paired. Close the pairing popup and enter the main connection port below.</span>
              </div>
            )}

            <p className={styles.quietHint}>
              {paired
                ? 'Enter the IP address and port shown on the main Wireless debugging screen.'
                : 'On Android 11+, open Developer options → Wireless debugging → “Pair device with pairing code”.'}
            </p>

            <div className={styles.formStack}>
              <label className={styles.field}>
                <span>{paired ? 'Connection address' : 'Pairing address'}</span>
                <input
                  ref={addressInput}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  className={styles.monoInput}
                  placeholder={paired ? '192.168.1.24:41055' : '192.168.1.24:37151'}
                  value={address}
                  onChange={event => setAddress(event.target.value)}
                />
              </label>

              {!paired && (
                <label className={styles.field}>
                  <span>Six-digit pairing code</span>
                  <div className={styles.codeWrap}>
                    <input
                      required
                      type={revealCode ? 'text' : 'password'}
                      autoComplete="one-time-code"
                      inputMode="numeric"
                      maxLength={6}
                      pattern="[0-9]{6}"
                      className={styles.codeInput}
                      placeholder="••••••"
                      value={code}
                      onChange={event => setCode(event.target.value.replace(/\D/g, ''))}
                    />
                    <button
                      type="button"
                      className={styles.codeToggle}
                      aria-label={revealCode ? 'Hide pairing code' : 'Show pairing code'}
                      title={revealCode ? 'Hide pairing code' : 'Show pairing code'}
                      onClick={() => setRevealCode(value => !value)}
                    >
                      {revealCode ? <EyeOff /> : <Eye />}
                    </button>
                  </div>
                </label>
              )}
            </div>

            {error && (
              <p role="alert" className={styles.errorBox}>
                <AlertCircle />
                <span>{error}</span>
              </p>
            )}

            <button className={styles.primary} disabled={busy} type="submit">
              {busy ? <Loader2 className={styles.spin} /> : paired ? <Wifi /> : <ShieldCheck />}
              <span>{paired ? 'Connect phone' : 'Pair phone'}</span>
            </button>

            <div className={styles.privacyNote}>
              <ShieldCheck />
              <span>Sent directly to local Platform-Tools. Never saved in chat.</span>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

function DeviceRow({
  device,
  busy,
  installed,
  run,
}: {
  device: MobileDevice;
  busy: boolean;
  installed: boolean;
  run: (command: DeviceCommand, label: string) => void;
}) {
  const wireless = device.physical && isWifiSerial(device.id);
  const Icon = wireless ? Wifi : device.physical ? Cable : Smartphone;
  const kind = wireless ? 'Wi-Fi' : device.physical ? 'USB' : device.platform === 'ios' ? 'Simulator' : 'Emulator';
  const actionDisabled = busy || !installed || !!device.unavailable;
  const stateLabel = device.unavailable ? 'Needs access' : device.booted ? 'Running' : 'Stopped';

  return (
    <div
      className={styles.deviceRow}
      data-online={device.booted && !device.unavailable ? 'true' : 'false'}
      data-unavailable={device.unavailable ? 'true' : undefined}
    >
      <div className={styles.deviceIconWell}>
        <Icon />
        <span
          className={styles.rowDot}
          data-state={device.unavailable ? 'warn' : device.booted ? 'online' : 'off'}
          aria-hidden="true"
        />
      </div>

      <div className={styles.deviceMeta}>
        <strong title={device.name}>{device.name}</strong>
        <small className={device.unavailable ? styles.warnText : undefined}>
          {device.unavailable
            ? device.unavailable
            : `${device.version} · ${kind} · ${stateLabel}`}
        </small>
        {device.physical && (
          <div className={styles.serialRow}>
            <code title={device.id}>{device.id}</code>
            <CopyChip value={device.id} label={`Copy ${device.name} address`} />
          </div>
        )}
      </div>

      <div className={styles.rowActions}>
        {wireless && (
          <button
            type="button"
            className={styles.outlineIcon}
            disabled={busy}
            title="Disconnect Wi-Fi"
            aria-label={'Disconnect ' + device.name}
            onClick={() => run({ action: 'disconnect', deviceId: device.id }, 'Disconnecting')}
          >
            <Unplug />
          </button>
        )}
        <button
          type="button"
          className={styles.outlineAction}
          disabled={actionDisabled}
          onClick={() => run({ action: 'open', deviceId: device.id }, (device.booted ? 'Opening ' : 'Starting ') + device.name)}
        >
          {device.booted ? <ArrowUpRight /> : <Play />}
          <span>{device.booted ? 'Open' : 'Start'}</span>
        </button>
      </div>
    </div>
  );
}

export default function DevicePanel({ chat, notice }: { chat: string; notice?: DeviceNotice }) {
  const paneVisible = useWorkspacePaneVisible();
  const [status, setStatus] = useState<DeviceStatus>();
  const [session, setSession] = useState<DeviceSession>();
  const [pairing, setPairing] = useState(notice?.view === 'wireless');
  const [busy, setBusy] = useState('Checking devices');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [platformFilter, setPlatformFilter] = useState<'all' | 'android' | 'ios'>('all');
  const request = useRef<AbortController | null>(null);
  const wifiDescId = useId();

  const run = useCallback(async (command: DeviceCommand, label: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(label);
    setError('');
    try {
      let result = await (await deviceRequest(chat, command, signal)).json();
      if ((command.action === 'status' && !result.session) || command.action === 'disconnect' || command.action === 'close' || command.action === 'shutdown') {
        if (!signal.aborted) setSession(undefined);
        result = await (await deviceRequest(chat, { action: 'list' }, signal)).json();
      }
      if (signal.aborted) return;
      if (result.devices) setStatus(result);
      setSession(result.session ?? undefined);
      if (result.session) setPairing(false);
    } catch (cause) {
      if (!signal.aborted) setError(message(cause));
    } finally {
      if (!signal.aborted) setBusy('');
    }
  }, [chat]);

  const refresh = useCallback(() => {
    setPairing(false);
    void run({ action: 'list' }, 'Checking devices');
  }, [run]);

  useEffect(() => {
    if (notice?.view === 'wireless') {
      setPairing(true);
      setBusy('');
    } else {
      setPairing(false);
      void run({ action: 'status' }, 'Checking devices');
    }
    return () => request.current?.abort();
  }, [notice, refresh, run]);

  useEffect(() => {
    if (!paneVisible || !session || busy) return;
    const controller = new AbortController();
    let reading = false;
    const stopPolling = subscribeVisibleInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await (await deviceRequest(chat, { action: 'status' }, controller.signal)).json();
        if (!controller.signal.aborted && result.session?.id !== session.id) refresh();
        else if (!controller.signal.aborted && result.session.agentAccess !== session.agentAccess) setSession(result.session);
      } catch { /* Broken feed already reports connection failures. */ }
      finally { reading = false; }
    }, 4000);
    return () => {
      stopPolling();
      controller.abort();
    };
  }, [busy, chat, refresh, session, paneVisible]);

  const allDevices = useMemo(() => status?.devices ?? [], [status?.devices]);
  const showFilters = allDevices.length >= 3;

  const filteredDevices = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allDevices.filter(device => {
      if (platformFilter !== 'all' && device.platform !== platformFilter) return false;
      if (!q) return true;
      return `${device.name} ${device.id} ${device.version} ${device.platform}`.toLowerCase().includes(q);
    });
  }, [allDevices, platformFilter, query]);

  if (pairing) return <Wireless chat={chat} back={refresh} />;
  if (session) return <DeviceScreen key={session.id} chat={chat} session={session} run={run} busy={busy} error={error} onError={setError} />;

  if (!status && busy && !error) {
    return (
      <div className={styles.view}>
        <DeviceLoading name="Devices" label={busy} step={1} />
      </div>
    );
  }

  return (
    <div className={styles.view}>
      <div className={styles.scroll}>
        <div
          className={styles.sheet}
          data-centered={!allDevices.length && status?.installed ? 'true' : undefined}
          data-setup={status && !status.installed ? 'true' : undefined}
        >
          {error && (
            <div className={styles.errorBox} role="alert">
              <AlertCircle />
              <span>{error}</span>
              <button type="button" className={styles.inlineLink} onClick={refresh}>Retry</button>
            </div>
          )}

          {busy && status && (
            <div className={styles.statusInline} role="status">
              <Loader2 className={styles.spin} />
              <span>{busy}…</span>
            </div>
          )}

          {status && !status.installed && (
            <section className={styles.setupView}>
              <div className={styles.loadingGlyph}><Smartphone /></div>
              <h2>Set up devices</h2>
              <p>
                Stream and control Android phones, emulators, and iOS Simulators in 3D or flat view right beside your chat. Installs <code>expo-device-hub@{status.version}</code> locally.
              </p>

              <div className={styles.capList}>
                <CapabilityItem
                  ready={status.android}
                  label="Android Platform-Tools"
                  detail={status.android ? 'Detected' : 'Set ANDROID_HOME'}
                />
                <CapabilityItem
                  ready={status.emulator && status.ffmpeg}
                  label="Emulator Video"
                  detail={status.emulator && status.ffmpeg ? 'Ready' : status.emulator ? 'Needs FFmpeg' : 'Optional'}
                />
                <CapabilityItem
                  ready={status.ios}
                  label="Xcode / iOS"
                  detail={status.ios ? 'Available' : 'macOS only'}
                />
              </div>

              <button
                type="button"
                disabled={!!busy}
                className={styles.primary}
                onClick={() => run({ action: 'setup' }, 'Installing Expo Device Hub')}
              >
                {busy ? <Loader2 className={styles.spin} /> : <Download />}
                <span>Set up Device</span>
              </button>
            </section>
          )}

          {status && status.warnings.length > 0 && (
            <div className={styles.warningStack} role="status">
              {status.warnings.map((warning, index) => (
                <p key={index} className={styles.warningLine}>
                  <AlertCircle />
                  <span>{warning}</span>
                </p>
              ))}
            </div>
          )}

          {status && showFilters && (
            <div className={styles.toolbarRow}>
              <div className={styles.searchWrap}>
                <Search />
                <input
                  type="text"
                  value={query}
                  placeholder="Filter devices…"
                  aria-label="Filter devices"
                  onChange={event => setQuery(event.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className={styles.searchClear}
                    aria-label="Clear filter"
                    onClick={() => setQuery('')}
                  >
                    <X />
                  </button>
                )}
              </div>
              <div className={styles.filterChips} role="tablist" aria-label="Filter by platform">
                {(['all', 'android', 'ios'] as const).map(value => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={platformFilter === value}
                    onClick={() => setPlatformFilter(value)}
                  >
                    {value === 'all' ? 'All' : value === 'android' ? 'Android' : 'iOS'}
                  </button>
                ))}
              </div>
            </div>
          )}

          {status && (['ios', 'android'] as const).map(platform => {
            const devices = filteredDevices
              .filter(device => device.platform === platform)
              .sort((a, b) =>
                Number(Boolean(a.unavailable)) - Number(Boolean(b.unavailable))
                || Number(b.booted) - Number(a.booted)
                || Number(b.physical) - Number(a.physical)
                || a.name.localeCompare(b.name),
              );
            if (!devices.length) return null;
            const hasPhysical = devices.some(device => device.physical);
            const heading = platform === 'ios'
              ? hasPhysical ? 'iOS Devices' : 'iOS Simulators'
              : hasPhysical ? 'Android Devices' : 'Android Emulators';
            const PlatformIcon = platform === 'android' ? AndroidMark : AppleMark;
            return (
              <section className={styles.group} key={platform}>
                <div className={styles.groupHeading}>
                  <PlatformIcon className={styles.platformGlyph} />
                  <h3>{heading}</h3>
                </div>
                <div className={styles.discoveryList}>
                  {devices.map(device => (
                    <DeviceRow
                      key={device.id}
                      device={device}
                      busy={!!busy}
                      installed={status.installed}
                      run={run}
                    />
                  ))}
                </div>
              </section>
            );
          })}

          {status && allDevices.length > 0 && filteredDevices.length === 0 && (
            <section className={styles.emptyState}>
              <Search />
              <p>No devices match your filter.</p>
              <button type="button" className={styles.outlineAction} onClick={() => { setQuery(''); setPlatformFilter('all'); }}>
                Clear filters
              </button>
            </section>
          )}

          {status && status.installed && !allDevices.length && (
            <section className={styles.emptyState}>
              <Smartphone />
              <p>
                {status.android
                  ? 'No devices found. Connect a phone with USB debugging, start an emulator, or pair over Wi-Fi.'
                  : 'No simulators or emulators were found. Install Android Platform-Tools to detect USB and Wi-Fi devices.'}
              </p>
            </section>
          )}

          {status && (
            <>
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.outlineAction}
                  disabled={!!busy}
                  onClick={refresh}
                >
                  <RefreshCw className={busy === 'Checking devices' ? styles.spin : undefined} />
                  <span>Refresh devices</span>
                </button>
                <button
                  type="button"
                  className={styles.outlineAction}
                  aria-label="Connect over Wi-Fi"
                  aria-describedby={wifiDescId}
                  disabled={!!busy || !status.android}
                  onClick={() => setPairing(true)}
                >
                  <Wifi />
                  <span>Connect over Wi-Fi</span>
                </button>
                <span id={wifiDescId} className={styles.srOnly}>
                  {status.android ? 'Pair Android 11+ or reconnect a saved address' : 'Requires Android Platform-Tools'}
                </span>
              </div>

              <details className={styles.helpPanel}>
                <summary>
                  <span>Requirements &amp; privacy</span>
                  <ChevronDown className={styles.helpChevron} />
                </summary>
                <div className={styles.capList}>
                  <CapabilityItem
                    ready={status.android}
                    label="Platform-Tools"
                    detail={status.android ? 'adb detected' : 'Set ANDROID_HOME'}
                  />
                  <CapabilityItem
                    ready={status.emulator}
                    label="Android Emulator"
                    detail={status.emulator ? 'Installed' : 'Optional for AVDs'}
                  />
                  <CapabilityItem
                    ready={status.ffmpeg}
                    label="FFmpeg (libx264)"
                    detail={status.ffmpeg ? 'Ready for video' : 'Needed for AVDs'}
                  />
                  <CapabilityItem
                    ready={status.ios}
                    label="Xcode / iOS"
                    detail={status.ios ? 'Available' : 'macOS only'}
                  />
                </div>
                <p className={styles.helpFoot}>
                  Right-click an agent in the composer to toggle Device access. Physical phones stay private until you enable Agent sharing.
                </p>
              </details>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
