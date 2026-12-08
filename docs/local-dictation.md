# Local microphone dictation

EterX uses **Parakeet Unified English 0.6B (Q8)** for English and Auto-detect
when you have no saved model choice. The first session downloads the 731 MB model.
For a selected non-English language, EterX uses the bundled **Whisper Large v3
(Q5)** by default. Irish uses Fun-ASR Nano Multilingual. Saved model choices
take precedence, and **Use app default** restores automatic selection.

Settings → Voice contains audio devices, real-time Bluetooth controls, and the local speech
model manager. System default and Auto-detect are the initial device and
dictation language choices. The microphone selection applies to dictation and
Live. The speaker selection applies to native Live providers. System voices
use the system output. Device changes apply when a new session starts.

Use **Check mic** to see the input level and **Play sound** to check the selected
speakers. The microphone check ends after ten seconds. **Allow access** reveals
device names when the operating system requires microphone permission.

The Bluetooth section provides live device control across Windows, macOS, and
Linux. Toggle Bluetooth power on or off, scan for nearby devices, pair with
inline PIN or passkey confirmation, connect or disconnect paired hardware, forget
devices, and monitor live battery status. When a connected device exposes audio
endpoints, select its microphone or speakers directly from its row.

The searchable catalog includes 33 Whisper variants and 43 GGUF models, including
Parakeet, Qwen3-ASR, Nemotron, Canary, Cohere, Fun-ASR, Granite Speech, MedASR,
Moonshine, MOSS, SenseVoice, Voxtral, and Breeze-ASR. Model rows show their download
size and language coverage. Some multilingual models require an explicit language
hint and use English when the language is set to Auto-detect.

Click a model's download icon to start downloading it. The row shows a spinner,
live percentage, progress bar, and Cancel action. A complete download enables
the blue **Use** button, which makes that model the default for future
dictation sessions. The selected installed model shows **Default**. Failed
downloads show an error and Retry action; cancelled downloads can be restarted.
The Downloaded filter finds installed models and downloads in progress.

Whisper Large v3 Q5 ships with the desktop installer. Other models download
on demand into the application user-data directory. Downloads stream to a
temporary file, resume after transient connection failures when the host supports
it, and pass a pinned SHA-256 check before installation. Settings and dictation
share a per-model task. Explicit Settings downloads can continue after closing
Settings or cancelling dictation. Installed models work offline across restarts.

Local dictation audio and transcripts stay local; no speech API key is needed.
Live voice conversations continue to use their configured realtime provider.
Main chat, proxy chat, and workspace side-chat dictation use the same local
engine, model choice, and language preference.
The composer shows model preparation and download progress. While listening,
it shows an elapsed timer and a meter driven by the microphone signal. The blue
check finishes buffered transcription and turns into a spinner while it finishes.
**Cancel dictation** stops the session and restores the draft before dictation
or the most recent manual edit. Leaving the chat or sending also stops capture.
If processing falls more than two minutes behind, capture pauses and buffered
audio finishes transcribing instead of silently dropping words.

## Packaging

`scripts/prepare-whisper-runtime.mjs` prepares the pinned whisper.cpp b4938
runtime without invoking Git. On Windows x64 it downloads the official CPU
runtime ZIP and verifies its pinned size and SHA-256 checksum. Normal
`npm run desktop` startup on Windows x64 does not require CMake, NMake, or a
C++ compiler. The executable and accompanying DLLs are installed together.

Windows ARM64, macOS, and Linux use native source builds. Source builds require
CMake, tar, and a C++ toolchain on the corresponding operating system:

- Windows: Visual Studio C++ build tools with the x64 and ARM64 components.
  The script explicitly selects an installed Visual Studio generator before
  passing `-A x64` or `-A ARM64`; it does not pass those flags to NMake or Ninja.
- macOS: Xcode command-line tools and CMake; separate Intel and Apple Silicon
  binaries, targeting macOS 11 or newer, with embedded Metal resources.
- Linux: GCC/G++ and CMake. Cross-compiling ARM64 on x64 also requires
  `gcc-aarch64-linux-gnu` and `g++-aarch64-linux-gnu`. Release builds use Ubuntu
  22.04, so the resulting runtime requires glibc 2.35 or newer.

The existing `desktop:build:win`, `desktop:build:mac`, and `desktop:build:linux`
commands prepare both architectures on their respective host. These are build
instructions, not a record of executed validation.

To opt into a Windows x64 source build, set
`ETERX_WHISPER_BUILD_FROM_SOURCE=1`. An explicit Visual Studio generator can
be supplied with `ETERX_WHISPER_CMAKE_GENERATOR`, for example
`Visual Studio 17 2022`. Cache manifests distinguish source builds from
prebuilt runtimes so changing this choice prepares the appropriate runtime.

Whisper executables, native libraries, and the bundled model ship as real files
under `resources/runtime/assets/native/whisper`, outside `app.asar`. Source
builds include all x64 CPU backends, selected according to available instructions;
prebuilt Windows packages retain the backends supplied by upstream.
Windows ARM64 uses a native executable. Linux libraries use a relative loader
path, and macOS can retry on CPU if Metal initialization fails.

For older layouts, the launcher also recognizes `app.asar.unpacked`. A runtime
found only inside `app.asar` is copied with its libraries into a versioned
user-data directory before launch. An archived model is also materialized to
disk. The process is bound only to loopback and uses a random request prefix;
readiness requires the server's model-loaded health response.

Runtime manifests invalidate stale build caches when packaging changes.
Optional models and obsolete model files are excluded from installers. End
users do not need Python, FFmpeg, CMake, or a compiler to dictate.

GGUF inference runs in an Electron utility process using the pinned
`transcribe-cpp` binding and its platform library. Windows ARM64 builds the
library from pinned source using the same ClangCL toolchain as Whisper. The
packager checks for each target's native library and keeps its files outside
the archive. Drivers are probed in the utility process, and failed model
startup can retry with CPU backends.
The Windows x64 prebuilt library uses the Microsoft Visual C++ Redistributable
version 14.40 or newer.

`electron/whisper-models.json` and `electron/transcribe-models.json` pin
model sizes and SHA-256 digests. The GGUF manifest also pins each model
repository revision. The renderer receives public catalog metadata and
progress through trusted IPC. Model paths and download origins are resolved
in the desktop process.

Upstream references:

- [whisper.cpp models](https://github.com/ggml-org/whisper.cpp/blob/master/models/README.md)
- [Model files and LFS digests](https://huggingface.co/ggerganov/whisper.cpp/tree/main)
- [Pinned whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases/tag/b4938)
- [Pinned transcribe.cpp release and catalog](https://github.com/handy-computer/transcribe.cpp/releases/tag/v0.5.2)
