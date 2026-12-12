'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const wait = require('node:timers/promises').setTimeout;

async function api(token, route, method = 'GET', body) {
  const response = await fetch('https://api.cloudflare.com/client/v4' + route, {
    method, redirect: 'error', signal: AbortSignal.timeout(25000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success) {
    const code = data?.errors?.[0]?.code;
    if (method === 'DELETE' && (code === 81044 || code === 1002 && response.status === 404)) return;
    throw new Error('Cloudflare ' + (code || response.status) + ' — ' +
      (data?.errors?.[0]?.message || 'Check your account, token permissions and network.').replaceAll(token, '[redacted]').slice(0, 250));
  }
  return data.result;
}

async function zones(token) {
  const result = [];
  for (let page = 1; ; page++) {
    const batch = await api(token, '/zones?status=active&per_page=50&page=' + page);
    for (const zone of batch) if (zone.account?.id) result.push({ id: zone.id, name: zone.name, account: zone.account.id });
    if (batch.length < 50) break;
  }
  if (!result.length) throw new Error('No active domains found. Give the token Zone Read access to your domain.');
  return result;
}

async function connector(directory, stage) {
  stage('Checking connector');
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const arch = process.arch === 'arm64' && !windows ? 'arm64' : 'amd64';
  const platform = windows ? 'windows' : mac ? 'darwin' : 'linux';
  const name = 'cloudflared-' + platform + '-' + arch + (windows ? '.exe' : mac ? '.tgz' : '');
  const folder = path.join(directory, 'remote-connector');
  const executable = path.join(folder, windows ? 'cloudflared.exe' : 'cloudflared');
  const options = { timeout: 8000, windowsHide: true };
  try {
    await run(executable, ['--version'], options);
    return executable;
  } catch {}
  stage('Downloading connector');
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const release = await fetch('https://api.github.com/repos/cloudflare/cloudflared/releases/latest',
    { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'EterX-Desktop' } });
  if (!release.ok) throw new Error('Could not load the Cloudflare connector release. Try again later.');
  const asset = (await release.json()).assets.find(item => item.name === name);
  if (!asset?.digest?.startsWith('sha256:') ||
      !asset.browser_download_url.startsWith('https://github.com/cloudflare/cloudflared/releases/download/')) {
    throw new Error('No verified Cloudflare download is available for this platform.');
  }
  const download = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(120000) });
  if (!download.ok) throw new Error('Could not download cloudflared.');
  const bytes = Buffer.from(await download.arrayBuffer());
  stage('Verifying connector');
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== asset.digest) {
    throw new Error('Connector checksum did not match. Retry the download.');
  }
  const work = await fs.mkdtemp(path.join(folder, 'install-'));
  try {
    const file = path.join(work, name);
    await fs.writeFile(file, bytes, { mode: 0o700 });
    if (mac) await run('/usr/bin/tar', ['-xzf', file, '-C', work], options);
    const binary = mac ? path.join(work, 'cloudflared') : file;
    await run(binary, ['--version'], options);
    await fs.rename(binary, executable);
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
  return executable;
}

const tunnelPath = c => '/accounts/' + c.account + '/cfd_tunnel';
const dnsPath = c => '/zones/' + c.zone + '/dns_records';
async function provision(c, save, stage) {
  const records = dnsPath(c);
  const tunnels = tunnelPath(c);
  const call = (...args) => api(c.token, ...args);
  if (!c.record) {
    stage('Checking hostname');
    const existing = await call(records + '?name=' + encodeURIComponent(c.hostname));
    if (existing.length) {
      const own = existing.find(r => c.tunnel && r.type === 'CNAME' && r.content === c.tunnel + '.cfargotunnel.com' && r.comment === c.id);
      if (!own) throw new Error('That hostname already has a DNS record. Choose an unused hostname.');
      c.record = own.id;
      await save();
    }
  }
  if (!c.tunnel) {
    stage('Creating tunnel');
    const name = 'eterx-' + c.id;
    const prior = await call(tunnels + '?is_deleted=false&name=' + name);
    c.creatingTunnel = true;
    await save();
    const tunnel = prior.find(t => t.name === name) || await call(tunnels, 'POST', { name, config_src: 'cloudflare' });
    c.tunnel = tunnel.id;
    delete c.creatingTunnel;
    await save();
  }
  const endpoint = tunnels + '/' + c.tunnel;
  stage('Configuring tunnel');
  await call(endpoint + '/configurations', 'PUT', { config: { ingress: [
    { hostname: c.hostname, service: 'http://127.0.0.1:' + c.port },
    { service: 'http_status:404' },
  ] } });
  if (!c.record) {
    stage('Publishing DNS record');
    c.creatingRecord = true;
    await save();
    const record = await call(records, 'POST', {
      type: 'CNAME', name: c.hostname, content: c.tunnel + '.cfargotunnel.com', proxied: true, comment: c.id,
    });
    c.record = record.id;
    delete c.creatingRecord;
    await save();
  }
  c.connectorToken = await call(endpoint + '/token');
  await save();
}

async function remove(c, save, stage) {
  const del = route => api(c.token, route, 'DELETE');
  // Recover operations interrupted after the provider accepted a create request.
  if (!c.tunnel && c.creatingTunnel) {
    const name = 'eterx-' + c.id;
    const matches = await api(c.token, tunnelPath(c) + '?is_deleted=false&name=' + name);
    c.tunnel = matches.find(t => t.name === name)?.id;
  }
  if (!c.record && c.creatingRecord && c.tunnel) {
    const records = await api(c.token, dnsPath(c) + '?name=' + encodeURIComponent(c.hostname));
    c.record = records.find(r => r.type === 'CNAME' && r.comment === c.id &&
      r.content === c.tunnel + '.cfargotunnel.com')?.id;
  }
  if (c.record) {
    stage('Removing DNS record');
    const records = await api(c.token, dnsPath(c) + '?name=' + encodeURIComponent(c.hostname));
    const existing = records.find(r => r.id === c.record);
    if (existing?.type === 'CNAME' && existing.content === c.tunnel + '.cfargotunnel.com') {
      await del(dnsPath(c) + '/' + c.record);
    }
    delete c.record;
    delete c.creatingRecord;
    await save();
  }
  if (c.tunnel) {
    stage('Removing tunnel');
    const endpoint = tunnelPath(c) + '/' + c.tunnel;
    const matches = await api(c.token, tunnelPath(c) + '?is_deleted=false&name=eterx-' + c.id);
    if (matches.some(t => t.id === c.tunnel)) {
      await del(endpoint + '/connections');
      await del(endpoint);
    }
    delete c.tunnel;
    delete c.connectorToken;
    await save();
  }
}

function start(executable, token, onExit) {
  const env = { TUNNEL_TOKEN: token };
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(executable, ['tunnel', '--no-autoupdate', 'run'], { windowsHide: true, stdio: 'ignore', env });
  child.once('error', () => onExit(child));
  child.once('exit', () => onExit(child));
  return child;
}

async function reachable(url, instance) {
  try {
    const response = await fetch(url + '/api/remote/health?' + randomUUID(), {
      redirect: 'error', signal: AbortSignal.timeout(4500), cache: 'no-store',
    });
    return response.ok && (await response.json()).instance === instance;
  } catch { return false; }
}

async function ready(url, instance, signal) {
  for (let i = 0; i < 20; i++) {
    signal.throwIfAborted();
    if (await reachable(url, instance)) return;
    await wait(1500, undefined, { signal });
  }
  throw new Error('The hostname is not reachable yet. Allow time for DNS and HTTPS, then retry.');
}
module.exports = { zones, connector, provision, remove, start, ready, reachable };
