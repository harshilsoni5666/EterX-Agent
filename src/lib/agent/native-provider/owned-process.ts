import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

// Windows desktop builds target x64 and arm64. Put a provider in its own
// kernel job immediately after launch, while Node still owns the child
// handle. Termination then addresses the job, never a remembered numeric PID.
function loadJobApi() {
  const koffi = require('koffi') as typeof import('koffi');
  const kernel = koffi.load(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'kernel32.dll'));
  return {
    create: kernel.func('void *CreateJobObjectW(void *attributes, void *name)'),
    set: kernel.func('int SetInformationJobObject(void *job, uint32_t infoClass, void *info, uint32_t size)'),
    assign: kernel.func('int AssignProcessToJobObject(void *job, void *process)'),
    open: kernel.func('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    close: kernel.func('int CloseHandle(void *handle)'),
  };
}

let jobApi: ReturnType<typeof loadJobApi> | null | undefined;
const jobs = new WeakMap<ChildProcess, () => void>();
const owned = new Set<ChildProcess>();

// The desktop IPC channel can disappear before normal provider disposal.
// One synchronous exit hook covers all live children, even on hosts which
// disallow a nested Windows job. Forget every handle as soon as it exits.
function releaseOnExit() {
  for (const child of owned) signalProviderProcess(child, 'SIGKILL');
}

/** Unix callers start a detached process group. Load the native bindings
 * before spawning so registration does not wait on a module load. */
export function spawnProviderProcess<T extends ChildProcess>(launch: () => T): T {
  if (process.platform === 'win32' && jobApi === undefined && (process.arch === 'x64' || process.arch === 'arm64')) {
    try { jobApi = loadJobApi(); } catch { jobApi = null; }
  }
  const child = launch();
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return child;
  if (!owned.size) process.once('exit', releaseOnExit);
  owned.add(child);
  child.once('exit', () => {
    owned.delete(child);
    if (!owned.size) process.removeListener('exit', releaseOnExit);
  });
  if (process.platform !== 'win32') return child;
  const api = jobApi;
  if (!api) return child;
  try {
    // PROCESS_SET_QUOTA | PROCESS_TERMINATE, no handle inheritance.
    const processHandle = api.open(0x0101, 0, child.pid);
    if (!processHandle) return child;
    try {
      const job = api.create(null, null);
      if (!job) return child;
      let assigned = false;
      try {
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows. The flag
        // follows two LARGE_INTEGER fields in BasicLimitInformation.
        const limits = Buffer.alloc(144);
        limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!api.set(job, 9, limits, limits.length) || !api.assign(job, processHandle)) return child;
        const release = () => {
          if (!jobs.delete(child)) return;
          api.close(job);
        };
        jobs.set(child, release);
        child.once('exit', release);
        assigned = true;
      } finally {
        if (!assigned) api.close(job);
      }
    } finally { api.close(processHandle); }
  } catch { /* Some hosts prohibit nested jobs. Retain Node's child handle. */ }
  return child;
}

export function signalProviderProcess(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (signal === 'SIGKILL') {
    const release = jobs.get(child);
    if (release) {
      try { release(); } catch { /* Also signal the retained child below. */ }
    }
  }
  if (process.platform !== 'win32' && owned.has(child) && child.pid && child.pid > 1) {
    try { process.kill(-child.pid, signal); return; } catch { /* Group already gone. */ }
  }
  try { child.kill(signal); } catch { /* Child already exited. */ }
}

export function forceKillCliTree(child: ChildProcess) {
  signalProviderProcess(child, 'SIGKILL');
}

export async function waitForProviderExit(exit: Promise<void>, timeoutMs = 2000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([exit, new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    })]);
  } finally { clearTimeout(timer); }
}
