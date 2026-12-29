import type { DeviceService } from './service';

// The stop endpoint can release a loaded service without importing the
// device SDK, shell resolution, or video modules on every app shutdown.
export const deviceRuntime = globalThis as typeof globalThis & { __eterxDeviceService?: DeviceService };

export function releaseDesktopDevices(): Promise<void> | undefined {
  return deviceRuntime.__eterxDeviceService?.releaseAll();
}
