'use strict';

const TRANSCRIBE_VERSION = '0.5.2';
const providers = {
  'darwin-arm64': 'darwin-arm64-metal',
  'darwin-x64': 'darwin-x64-cpu',
  'linux-arm64': 'linux-arm64-cpu-vulkan',
  'linux-x64': 'linux-x64-cpu-vulkan',
  'win32-x64': 'win32-x64-cpu-vulkan',
};

function transcribeProvider(platform, arch) {
  const provider = providers[`${platform}-${arch}`];
  return provider ? `@transcribe-cpp/${provider}` : null;
}

function transcribeLibraryName(platform) {
  if (platform === 'win32') return 'transcribe.dll';
  if (platform === 'darwin') return 'libtranscribe.dylib';
  return 'libtranscribe.so';
}

module.exports = { TRANSCRIBE_VERSION, transcribeProvider, transcribeLibraryName };
