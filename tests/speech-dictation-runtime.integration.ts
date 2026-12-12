import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { TranscribeProcess } = require('../electron/transcribe-process') as {
  TranscribeProcess: new (options: Record<string, unknown>) => any;
};
const { SpeechDictation } = require('../electron/speech-dictation') as {
  SpeechDictation: new (options: Record<string, unknown>) => any;
};
const { transcribeProvider, transcribeLibraryName } = require('../electron/transcribe-config') as {
  transcribeProvider: (platform: string, arch: string) => string | null;
  transcribeLibraryName: (platform: string) => string;
};
import { createDictationCapture } from '../src/lib/microphone';

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function touchFile(filePath: string, content = 'stub') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeFakeApp(isPackaged: boolean, appPath = process.cwd()) {
  return {
    isPackaged,
    getAppPath: () => appPath,
    getPath: (name: string) => path.join(appPath, name),
  };
}

function makeFakeWorker() {
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    stdout: EventEmitter & { resume: () => void };
    postMessage: (message: unknown) => void;
    kill: () => void;
    messages: any[];
    killed: boolean;
  };
  child.stderr = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { resume() {} });
  child.messages = [];
  child.killed = false;
  child.postMessage = (message: unknown) => {
    child.messages.push(message);
  };
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

async function testElectronBuilderCopiesUnpackedRuntime() {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const extraResources = pkg.build?.extraResources || [];
  const asarUnpack = pkg.build?.asarUnpack || [];

  const unpackedResourceRule = extraResources.find(
    (entry: any) =>
      typeof entry === 'object' &&
      entry.from === 'desktop-runtime/dependencies.asar.unpacked/node_modules' &&
      entry.to === 'runtime/dependencies.asar.unpacked/node_modules',
  );
  assert.ok(
    unpackedResourceRule,
    'package.json must map desktop-runtime/dependencies.asar.unpacked/node_modules explicitly so app-builder-lib does not filter root node_modules',
  );
  assert.ok(
    asarUnpack.includes('desktop-runtime/assets/native/**/*'),
    'package.json must unpack desktop-runtime/assets/native/**/* from app.asar',
  );

  const { getFileMatchers, copyFiles } = require('app-builder-lib/out/fileMatcher');

  await withTempDir('eterx-pack-matcher-', async (tempRoot) => {
    const appDir = path.join(tempRoot, 'app');
    const outDir = path.join(tempRoot, 'resources');
    const distDir = path.join(tempRoot, 'dist');
    const sourceTargets = [
      'desktop-runtime/dependencies.asar',
      'desktop-runtime/dependencies.asar.unpacked/node_modules/@transcribe-cpp/win32-x64-cpu-vulkan/transcribe.dll',
      'desktop-runtime/dependencies.asar.unpacked/node_modules/@transcribe-cpp/darwin-arm64-metal/libtranscribe.dylib',
      'desktop-runtime/dependencies.asar.unpacked/node_modules/@transcribe-cpp/linux-x64-cpu-vulkan/libtranscribe.so',
      'desktop-runtime/dependencies.asar.unpacked/node_modules/@koromix/koffi-win32-x64/koffi.node',
      'desktop-runtime/assets/native/transcribe/win32-arm64/transcribe.dll',
      'desktop-runtime/assets/native/win/EterXManagedComputer.exe',
      'desktop-runtime/assets/native/whisper/models/ggml-large-v3-q5_0.bin',
      'desktop-runtime/terminal/placeholder.txt',
      'public/icon.ico',
      'public/logo.png',
    ];
    for (const rel of sourceTargets) {
      touchFile(path.join(appDir, rel));
    }

    const matchers = getFileMatchers(pkg.build, 'extraResources', outDir, {
      defaultSrc: appDir,
      globalOutDir: distDir,
      macroExpander: (value: string) => value,
      customBuildOptions: {},
    });

    assert.ok(matchers && matchers.length > 0, 'Expected extraResources FileMatchers');
    await copyFiles(matchers);
    const { SpeechModelStore } = require('../electron/speech-model-store');
    const store = new SpeechModelStore({ app: makeFakeApp(true, appDir) });
    const previousResources = (process as any).resourcesPath;
    try {
      (process as any).resourcesPath = outDir;
      const [bundled] = store.bundledPaths(store.model('large-v3-q5_0'));
      assert.equal(path.extname(bundled), '.ggml');
      assert.ok(fs.existsSync(bundled), 'The packaged model must be discoverable without a download');
    } finally {
      (process as any).resourcesPath = previousResources;
    }
    assert.ok(pkg.build.nsis.preCompressedFileExtensions.includes('.ggml'));
    assert.ok(!pkg.build.nsis.preCompressedFileExtensions.includes('.bin'));

    const asarUnpackMatchers = getFileMatchers(pkg.build, 'asarUnpack', appDir, {
      defaultSrc: appDir,
      globalOutDir: distDir,
      macroExpander: (value: string) => value,
      customBuildOptions: {},
    });
    assert.ok(asarUnpackMatchers && asarUnpackMatchers.length > 0, 'Expected asarUnpack FileMatcher');
    const unpackFilter = asarUnpackMatchers[0].createFilter();
    assert.equal(
      unpackFilter(
        path.join(appDir, 'desktop-runtime/assets/native/transcribe/win32-arm64/transcribe.dll'),
        fs.statSync(path.join(appDir, 'desktop-runtime/assets/native/transcribe/win32-arm64/transcribe.dll')),
      ),
      true,
      'asarUnpack must match win32-arm64 native speech DLL',
    );
    assert.equal(
      unpackFilter(
        path.join(appDir, 'desktop-runtime/assets/native/win/EterXManagedComputer.exe'),
        fs.statSync(path.join(appDir, 'desktop-runtime/assets/native/win/EterXManagedComputer.exe')),
      ),
      true,
      'asarUnpack must match desktop-runtime native Windows helpers',
    );

    assert.equal(
      fs.existsSync(
        path.join(outDir, 'runtime/dependencies.asar.unpacked/node_modules/@transcribe-cpp/win32-x64-cpu-vulkan/transcribe.dll'),
      ),
      true,
      'win32 native transcribe DLL must be copied into packaged resources',
    );
    assert.equal(
      fs.existsSync(
        path.join(outDir, 'runtime/dependencies.asar.unpacked/node_modules/@transcribe-cpp/darwin-arm64-metal/libtranscribe.dylib'),
      ),
      true,
      'darwin native transcribe dylib must be copied into packaged resources',
    );
    assert.equal(
      fs.existsSync(
        path.join(outDir, 'runtime/dependencies.asar.unpacked/node_modules/@transcribe-cpp/linux-x64-cpu-vulkan/libtranscribe.so'),
      ),
      true,
      'linux native transcribe shared object must be copied into packaged resources',
    );
    assert.equal(
      fs.existsSync(
        path.join(outDir, 'runtime/dependencies.asar.unpacked/node_modules/@koromix/koffi-win32-x64/koffi.node'),
      ),
      true,
      'koffi native binding must be copied into packaged resources',
    );
  });
}

async function testTranscribeRuntimeResolutionAcrossPlatforms() {
  const targets: Array<{ platform: string; arch: string }> = [
    { platform: 'win32', arch: 'x64' },
    { platform: 'win32', arch: 'arm64' },
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'darwin', arch: 'x64' },
    { platform: 'linux', arch: 'x64' },
    { platform: 'linux', arch: 'arm64' },
  ];

  for (const target of targets) {
    await withTempDir(`eterx-speech-${target.platform}-${target.arch}-`, (tempRoot) => {
      const resourcesPath = path.join(tempRoot, 'resources');
      const bindingPath = path.join(resourcesPath, 'runtime', 'dependencies.asar', 'node_modules', 'transcribe-cpp', 'dist', 'index.js');
      touchFile(bindingPath, 'module.exports = {};');

      const provider = transcribeProvider(target.platform, target.arch);
      const libName = transcribeLibraryName(target.platform);
      const expectedLibrary = provider
        ? path.join(resourcesPath, 'runtime', 'dependencies.asar.unpacked', 'node_modules', ...provider.split('/'), libName)
        : path.join(resourcesPath, 'app.asar.unpacked', 'runtime', 'assets', 'native', 'transcribe', 'win32-arm64', libName);

      const processMissingLib = new TranscribeProcess({
        app: makeFakeApp(true, tempRoot),
        fork: () => {
          throw new Error('fork must not run when runtime library is missing');
        },
        log: () => {},
        platform: target.platform,
        arch: target.arch,
        resourcesPath,
      });

      assert.throws(
        () => processMissingLib.assertRuntimeAvailable(),
        /The local speech runtime is missing\. Reinstall EterX to restore it\./,
      );

      touchFile(expectedLibrary, 'binary');
      const resolved = processMissingLib.assertRuntimeAvailable();
      assert.equal(resolved.bindingExists, true);
      assert.equal(resolved.libraryExists, true);
      assert.equal(resolved.libraryPath, expectedLibrary);
    });
  }

  // Dev mode should surface a developer remediation message when native dependencies are missing.
  await withTempDir('eterx-speech-dev-', (tempRoot) => {
    const devProc = new TranscribeProcess({
      app: makeFakeApp(false, tempRoot),
      fork: () => {},
      log: () => {},
      platform: 'linux',
      arch: 'x64',
      resourcesPath: tempRoot,
      resolveModule: () => {
        throw new Error('Cannot find module');
      },
    });
    assert.throws(
      () => devProc.assertRuntimeAvailable(),
      /Run npm install/,
    );
  });
}

async function testLaunchEnvAndCpuFallbackBehavior() {
  await withTempDir('eterx-speech-launch-', async (tempRoot) => {
    const resourcesPath = path.join(tempRoot, 'resources');
    const bindingPath = path.join(resourcesPath, 'runtime', 'dependencies.asar', 'node_modules', 'transcribe-cpp', 'dist', 'index.js');
    const provider = transcribeProvider('linux', 'x64')!;
    const libName = transcribeLibraryName('linux');
    const libraryPath = path.join(resourcesPath, 'runtime', 'dependencies.asar.unpacked', 'node_modules', ...provider.split('/'), libName);
    touchFile(bindingPath);
    touchFile(libraryPath);

    // 1. Missing-module runtime failure inside worker must NOT retry on CPU.
    const forkCalls: Array<{ env: Record<string, string | undefined>; options: any }> = [];
    const procMissing = new TranscribeProcess({
      app: makeFakeApp(true, tempRoot),
      platform: 'linux',
      arch: 'x64',
      resourcesPath,
      log: () => {},
      fork: (_script: string, _args: string[], options: any) => {
        forkCalls.push({ env: options.env, options });
        const child = makeFakeWorker();
        const origPost = child.postMessage.bind(child);
        child.postMessage = (msg: any) => {
          origPost(msg);
          queueMicrotask(() => child.emit('message', { id: msg.id, error: "Cannot find module 'koffi'" }));
        };
        return child;
      },
    });

    await assert.rejects(
      () => procMissing.load('parakeet', 'model.gguf', new AbortController().signal),
      /The local speech runtime is missing\. Reinstall EterX to restore it\./,
    );
    assert.equal(forkCalls.length, 1, 'Missing runtime must fail immediately without a second CPU retry');
    assert.equal(forkCalls[0].env.TRANSCRIBE_LIBRARY, libraryPath);
    assert.ok(forkCalls[0].env.LD_LIBRARY_PATH?.startsWith(path.dirname(libraryPath)));
    assert.equal(forkCalls[0].env.TRANSCRIBE_BACKENDS, undefined);

    // 2. Non-runtime GPU backend failure must invoke onRetry and retry once with TRANSCRIBE_BACKENDS=cpu.
    const darwinProvider = transcribeProvider('darwin', 'arm64')!;
    const darwinLib = path.join(
      resourcesPath,
      'runtime',
      'dependencies.asar.unpacked',
      'node_modules',
      ...darwinProvider.split('/'),
      transcribeLibraryName('darwin'),
    );
    touchFile(darwinLib);

    const retryForks: Array<{ env: Record<string, string | undefined>; cpuOnly: boolean }> = [];
    let retryNotifications = 0;
    const procRetry = new TranscribeProcess({
      app: makeFakeApp(true, tempRoot),
      platform: 'darwin',
      arch: 'arm64',
      resourcesPath,
      log: () => {},
      fork: (_script: string, _args: string[], options: any) => {
        const libDir = path.dirname(darwinLib);
        assert.ok(options.env.DYLD_LIBRARY_PATH?.startsWith(libDir));
        const cpuOnly = options.env.TRANSCRIBE_BACKENDS === 'cpu';
        retryForks.push({ env: options.env, cpuOnly });
        const child = makeFakeWorker();
        const origPost = child.postMessage.bind(child);
        child.postMessage = (msg: any) => {
          origPost(msg);
          queueMicrotask(() => {
            if (!cpuOnly) {
              child.emit('message', { id: msg.id, error: 'Metal device creation failed' });
            } else {
              child.emit('message', { id: msg.id, text: 'ok' });
            }
          });
        };
        return child;
      },
    });

    await procRetry.load('parakeet', 'model.gguf', new AbortController().signal, () => {
      retryNotifications += 1;
    });
    assert.equal(retryForks.length, 2, 'GPU driver failure should retry once with CPU backends');
    assert.deepEqual(
      retryForks.map((call) => call.cpuOnly),
      [false, true],
    );
    assert.equal(retryNotifications, 1);
    assert.equal(procRetry.hasModel('parakeet'), true);
    procRetry.stop();
  });
}

async function testSpeechDictationFailsFastBeforeModelDownload() {
  await withTempDir('eterx-dictation-fastfail-', async (tempRoot) => {
    const dictation = new SpeechDictation({
      app: makeFakeApp(true, tempRoot),
      spawn: () => {
        throw new Error('spawn should not run');
      },
      fork: () => {
        throw new Error('fork should not run');
      },
      log: () => {},
      send: () => {},
    });
    dictation.transcribe = new TranscribeProcess({
      app: makeFakeApp(true, tempRoot),
      fork: () => {},
      log: () => {},
      platform: 'win32',
      arch: 'x64',
      resourcesPath: path.join(tempRoot, 'resources'),
    });

    let ensureModelCalled = false;
    dictation.models.ensure = async () => {
      ensureModelCalled = true;
      return 'should-not-download.gguf';
    };

    const owner = {
      id: 1,
      isDestroyed: () => false,
    };
    const prevResourcesPath = (process as any).resourcesPath;
    (process as any).resourcesPath = path.join(tempRoot, 'resources');
    try {
      await assert.rejects(
        () => dictation.start(owner, 'en', 'session-1', 'parakeet-unified-en-0.6b'),
        /The local speech runtime is missing\. Reinstall EterX to restore it\./,
      );
      assert.equal(ensureModelCalled, false, 'Must check local runtime before downloading multi-hundred-MB speech models');
      assert.equal(dictation.pendingStart, null, 'Failed start must clear pendingStart lock');

      // Also test whisper.cpp missing runtime fails before model download.
      await assert.rejects(
        () => dictation.start(owner, 'en', 'session-2', 'base.en'),
        /The local speech runtime for .* is missing\. Reinstall EterX to restore it\./,
      );
      assert.equal(ensureModelCalled, false);

      // Ensure shutdown cleanly prevents further starts.
      await dictation.shutdown();
      await assert.rejects(
        () => dictation.start(owner, 'en', 'session-3', 'parakeet-unified-en-0.6b'),
        /Local speech recognition is shutting down\./,
      );
    } finally {
      (process as any).resourcesPath = prevResourcesPath;
    }
  });
}

function testUiUsesNonBlockingDictationError() {
  const pageSource = fs.readFileSync(path.join(process.cwd(), 'src/app/page.tsx'), 'utf8');
  const mainDictationBlock = pageSource.match(/const mainDictation = useLocalDictation\(\{[\s\S]*?\}\);/);
  assert.ok(mainDictationBlock, 'Expected mainDictation definition in src/app/page.tsx');
  assert.equal(
    /alert\s*\(/.test(mainDictationBlock[0]),
    false,
    'mainDictation must not invoke blocking window.alert() on errors',
  );
  assert.match(mainDictationBlock[0], /setDictationError/);

  const chatInputSource = fs.readFileSync(path.join(process.cwd(), 'src/components/layout/chat-input.tsx'), 'utf8');
  assert.match(chatInputSource, /dictationError\?: string \| null;/);
  assert.match(chatInputSource, /\{dictationError && \(/);
}

async function testSuspendedAudioContextResumesAndWorkletDownsamples() {
  const prevWindow = (globalThis as any).window;
  const prevNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevAudioContext = (globalThis as any).AudioContext;
  let resumed = false;
  let createdSourceAfterResume = false;
  let stoppedTracks = false;

  try {
    const fakeTrack = {
      readyState: 'live',
      addEventListener() {},
      stop() {
        stoppedTracks = true;
      },
    };
    const fakeStream = {
      getTracks: () => [fakeTrack],
      getAudioTracks: () => [fakeTrack],
    };

    let resumeCalls = 0;
    let currentContext: FakeAudioContext | null = null;
    class FakeAudioContext {
      state: 'suspended' | 'running' = 'suspended';
      sampleRate = 48_000;
      audioWorklet = {
        addModule: async () => {},
      };
      destination = {};
      constructor() {
        currentContext = this;
      }
      async resume() {
        resumeCalls += 1;
        resumed = true;
        this.state = 'running';
      }
      createMediaStreamSource() {
        createdSourceAfterResume = resumed && this.state === 'running';
        return { connect() {}, disconnect() {} };
      }
      createGain() {
        return {
          gain: { value: 0 },
          connect() {},
          disconnect() {},
        };
      }
      async close() {}
    }

    (globalThis as any).window = { AudioContext: FakeAudioContext };
    (globalThis as any).AudioContext = FakeAudioContext;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            // Simulate Electron/OS suspending the AudioContext while waiting for mic capture.
            if (currentContext) currentContext.state = 'suspended';
            return fakeStream;
          },
        },
      },
    });

    // AudioWorkletNode is referenced after createMediaStreamSource. Provide a minimal stub.
    const prevWorkletNode = (globalThis as any).AudioWorkletNode;
    (globalThis as any).AudioWorkletNode = class {
      port = { onmessage: null as ((event: any) => void) | null, close() {} };
      connect() {}
      disconnect() {}
    };

    try {
      const capture = createDictationCapture(
        () => {},
        () => {},
        () => {},
      );
      const started = await capture.start();
      assert.equal(started, true);
      assert.equal(resumed, true, 'Suspended AudioContext must be resumed before connecting microphone source');
      assert.ok(resumeCalls >= 2, 'start() must resume AudioContext again if still suspended after getUserMedia');
      assert.equal(createdSourceAfterResume, true, 'MediaStreamSource must be created after AudioContext resumes');
      capture.stop();
      assert.equal(stoppedTracks, true);
    } finally {
      (globalThis as any).AudioWorkletNode = prevWorkletNode;
    }
  } finally {
    (globalThis as any).window = prevWindow;
    if (prevNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDescriptor);
    } else {
      delete (globalThis as any).navigator;
    }
    (globalThis as any).AudioContext = prevAudioContext;
  }

  // Verify the AudioWorklet resampler downsamples 48 kHz and 44.1 kHz -> 16 kHz cleanly without dropping frames.
  let registeredName = '';
  let ProcessorClass: any = null;
  const prevWorkletProcessor = (globalThis as any).AudioWorkletProcessor;
  const prevRegisterProcessor = (globalThis as any).registerProcessor;
  const prevSampleRate = (globalThis as any).sampleRate;
  try {
    (globalThis as any).sampleRate = 48_000;
    (globalThis as any).AudioWorkletProcessor = class {
      port = {
        posted: [] as Array<{ type: string; revision: number; pcm: ArrayBuffer }>,
        postMessage(message: { type: string; revision: number; pcm: ArrayBuffer }) {
          this.posted.push(message);
        },
      };
    };
    (globalThis as any).registerProcessor = (name: string, cls: any) => {
      registeredName = name;
      ProcessorClass = cls;
    };

    const processorPath = require.resolve('../public/audio/dictation-processor.js');
    delete require.cache[processorPath];
    require(processorPath);

    assert.equal(registeredName, 'eterx-dictation');
    assert.ok(ProcessorClass, 'dictation-processor must register eterx-dictation');

    // 48 kHz -> 16 kHz: 3072 input samples -> 1 full 1024-sample Int16 packet.
    const processor48 = new ProcessorClass({ processorOptions: { revision: 1 } });
    processor48.process([[new Float32Array(3072).fill(0.5)]]);
    assert.equal(processor48.port.posted.length, 1);
    assert.equal(processor48.port.posted[0].type, 'audio');
    assert.equal(processor48.port.posted[0].revision, 1);
    const samples48 = new Int16Array(processor48.port.posted[0].pcm);
    assert.equal(samples48.length, 1024);
    assert.ok(Math.abs(samples48[0] - Math.round(0.5 * 32767)) <= 1);

    // 44.1 kHz -> 16 kHz in 128-sample Web Audio quanta: 4410 samples (~0.1s) -> 1600 16kHz samples (1 packet + remainder).
    (globalThis as any).sampleRate = 44_100;
    const processor441 = new ProcessorClass({ processorOptions: { revision: 2 } });
    const quantum = new Float32Array(128).fill(0.25);
    for (let i = 0; i < 35; i += 1) {
      processor441.process([[quantum]]);
    }
    assert.equal(processor441.port.posted.length, 1);
    assert.equal(new Int16Array(processor441.port.posted[0].pcm).length, 1024);
  } finally {
    (globalThis as any).AudioWorkletProcessor = prevWorkletProcessor;
    (globalThis as any).registerProcessor = prevRegisterProcessor;
    (globalThis as any).sampleRate = prevSampleRate;
  }
}

async function main() {
  await testElectronBuilderCopiesUnpackedRuntime();
  await testTranscribeRuntimeResolutionAcrossPlatforms();
  await testLaunchEnvAndCpuFallbackBehavior();
  await testSpeechDictationFailsFastBeforeModelDownload();
  await testSuspendedAudioContextResumesAndWorkletDownsamples();
  testUiUsesNonBlockingDictationError();
  console.log('PASS speech dictation runtime integration tests');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
