const fs = require('fs');
const path = require('path');
const { Writable, Transform, promises: streamPromises } = require('stream');

const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 25_000;
const DEFAULT_METADATA_TIMEOUT_MS = 20_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 200;
const DEFAULT_MAX_DOWNLOAD_RETRIES = 4;
const DIFFERENTIAL_MAX_RATIO = 0.35;
const DIFFERENTIAL_MAX_SERIAL_RANGES = 120;
const ENHANCED_EXECUTOR_FLAG = Symbol('eterxEnhancedHttpExecutor');
const ENHANCED_UPDATER_FLAG = Symbol('eterxEnhancedUpdaterPipeline');

function formatByteCount(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let size = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && size >= 1024; index += 1) {
    size /= 1024;
    unit = units[index];
  }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${unit}`;
}

function isRangeNotSatisfiableError(error) {
  const message = String(error?.message || '');
  return error?.statusCode === 416 || /,\s*status 416(?::|\b)/.test(message);
}

function isRetryableDownloadError(error) {
  if (!error || error.name === 'CancellationError' || error.code === 'ERR_CHECKSUM_MISMATCH') {
    return false;
  }
  const code = String(error.code || '');
  const message = String(error.message || '');
  if (code === 'ERR_INCOMPLETE_DOWNLOAD' || code === 'ETIMEDOUT' ||
      code === 'ECONNRESET' || code === 'ECONNABORTED' || code === 'EPIPE' ||
      code === 'EAI_AGAIN' || code === 'ENETRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
    return true;
  }
  if (/Request timed out|net::ERR_(?:TIMED_OUT|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONTENT_LENGTH_MISMATCH|INCOMPLETE_CHUNKED_ENCODING|HTTP2_PROTOCOL_ERROR)|aborted by the server/i.test(message)) {
    return true;
  }
  return /,\s*status (?:408|429|500|502|503|504)(?::|\b)/.test(message);
}

function createDigestTransform(DigestTransform, options) {
  const sha512 = options?.sha512;
  if (typeof sha512 === 'string' && sha512.length > 0) {
    const isHex = sha512.length === 128 && !sha512.includes('+') && !sha512.includes('Z') && !sha512.includes('=');
    return new DigestTransform(sha512, 'sha512', isHex ? 'hex' : 'base64');
  }
  if (typeof options?.sha2 === 'string' && options.sha2.length > 0) {
    return new DigestTransform(options.sha2, 'sha256', 'hex');
  }
  return null;
}

function verifyDownloadedFileDigest(destination, digest, cancellationToken, fsImpl = fs) {
  return cancellationToken.createPromise((resolve, reject, onCancel) => {
    const controller = new AbortController();
    onCancel(() => controller.abort());
    streamPromises
      .pipeline(
        fsImpl.createReadStream(destination, { signal: controller.signal }),
        digest,
        new Writable({
          write(_chunk, _encoding, next) {
            next();
          },
        }),
      )
      .then(() => resolve(), reject);
  });
}

/**
 * Transform stream emitting smoothed download progress at a responsive cadence
 * (200ms by default) and starting from `initialTransferred` on resumed attempts.
 */
class FastProgressTransform extends Transform {
  constructor(total, cancellationToken, onProgress, options = {}) {
    super();
    this.total = Math.max(0, Number(total) || 0);
    this.cancellationToken = cancellationToken;
    this.onProgress = onProgress;
    this.intervalMs = Math.max(50, Number(options.intervalMs) || DEFAULT_PROGRESS_INTERVAL_MS);
    this.transferred = Math.max(0, Number(options.initialTransferred) || 0);
    this.initialTransferred = this.transferred;
    this.start = Date.now();
    this.lastEmitAt = this.start;
    this.delta = 0;
  }

  computePercent(transferred) {
    if (this.total <= 0) return 0;
    return Math.max(0, Math.min(100, (transferred / this.total) * 100));
  }

  computeRate(now) {
    const elapsedSeconds = Math.max(0.05, (now - this.start) / 1000);
    return Math.round((this.transferred - this.initialTransferred) / elapsedSeconds);
  }

  _transform(chunk, _encoding, callback) {
    if (this.cancellationToken?.cancelled) {
      callback(new Error('cancelled'));
      return;
    }
    this.transferred += chunk.length;
    this.delta += chunk.length;
    const now = Date.now();
    if (now - this.lastEmitAt >= this.intervalMs && (this.total <= 0 || this.transferred < this.total)) {
      this.lastEmitAt = now;
      this.onProgress({
        total: this.total,
        delta: this.delta,
        transferred: this.transferred,
        percent: this.computePercent(this.transferred),
        bytesPerSecond: this.computeRate(now),
      });
      this.delta = 0;
    }
    callback(null, chunk);
  }

  _flush(callback) {
    if (this.cancellationToken?.cancelled) {
      callback(new Error('cancelled'));
      return;
    }
    const finalTotal = this.total > 0 ? this.total : this.transferred;
    this.onProgress({
      total: finalTotal,
      delta: this.delta,
      transferred: this.transferred,
      percent: this.total ? this.computePercent(this.transferred) : 100,
      bytesPerSecond: this.computeRate(Date.now()),
    });
    this.delta = 0;
    callback(null);
  }
}

/**
 * Equips electron-updater's HttpExecutor with:
 * - True idle-chunk request timeouts compatible with Chromium net.ClientRequest
 * - Automatic HTTP Range resume & retries on stalled/dropped transfers
 * - Immediate total-byte progress notifications at 200ms cadence
 */
function enhanceUpdateHttpExecutor(httpExecutor, {
  updaterRequire,
  runtimeModule,
  fsImpl = fs,
  downloadIdleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  metadataTimeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
  maxRetries = DEFAULT_MAX_DOWNLOAD_RETRIES,
  logger = console,
} = {}) {
  if (!httpExecutor || httpExecutor[ENHANCED_EXECUTOR_FLAG]) {
    return httpExecutor;
  }

  const runtime = runtimeModule || updaterRequire('builder-util-runtime');
  const {
    HttpExecutor,
    CancellationError,
    DigestTransform,
    configureRequestUrl,
    configureRequestOptions,
    safeGetHeader,
  } = runtime;

  const originalAddTimeoutHandler = typeof httpExecutor.addTimeOutHandler === 'function'
    ? httpExecutor.addTimeOutHandler.bind(httpExecutor)
    : null;

  httpExecutor.addTimeOutHandler = function addIdleTimeoutHandler(request, callback, timeout = metadataTimeoutMs) {
    if (!request || typeof request.on !== 'function') {
      return originalAddTimeoutHandler ? originalAddTimeoutHandler(request, callback, timeout) : undefined;
    }
    const effectiveTimeout = Number.isFinite(timeout) && timeout > 0 ? timeout : metadataTimeoutMs;
    let timer = null;
    let finished = false;
    const clear = () => {
      if (timer != null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const arm = () => {
      if (finished) return;
      clear();
      timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        timer = null;
        callback(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
        try { request.abort?.(); } catch { }
      }, effectiveTimeout);
      timer.unref?.();
    };
    const stop = () => {
      finished = true;
      clear();
    };
    request.on('response', (response) => {
      arm();
      response?.on?.('data', arm);
      response?.once?.('end', stop);
      response?.once?.('aborted', () => {
        if (finished) return;
        stop();
        callback(Object.assign(new Error('The update connection closed early.'), { code: 'ECONNRESET' }));
      });
      response?.once?.('error', stop);
    });
    request.once?.('abort', stop);
    request.once?.('error', stop);
    arm();
  };

  function runDownloadRequest(requestOptions, downloadParams, redirectCount = 0) {
    // A redirect retires the old request. Its abort, timeout or error must
    // never finish the new request or close the file it is writing.
    const current = () => downloadParams.isActive(request);
    const fail = error => { if (current()) downloadParams.callback(error); };
    const follow = location => {
      if (!current()) return;
      if (redirectCount >= httpExecutor.maxRedirects) return fail(httpExecutor.createMaxRedirectError());
      try {
        const next = HttpExecutor.prepareRedirectUrlOptions(location, requestOptions);
        downloadParams.track(null);
        try { request.abort?.(); } catch { }
        runDownloadRequest(next, downloadParams, redirectCount + 1);
      } catch (error) {
        downloadParams.callback(error);
      }
    };
    const request = httpExecutor.createRequest(requestOptions, (response) => {
      response.on('error', fail);
      if (!current()) return response.resume?.();
      let ended = false;
      response.once('end', () => { ended = true; });
      response.once('close', () => {
        if (!ended) fail(Object.assign(new Error('The update response ended early.'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
      });
      const statusCode = Number(response.statusCode || 0);
      const location = safeGetHeader(response, 'location');
      if (statusCode >= 300 && statusCode < 400 && location) {
        follow(location);
        return;
      }
      if (statusCode !== 200 && statusCode !== 206) {
        const host = requestOptions.hostname || '';
        const reqPath = (requestOptions.path || '').split('?')[0];
        const err = new Error(`Cannot download "${requestOptions.protocol || 'https:'}//${host}${reqPath}", status ${statusCode}: ${response.statusMessage || ''}`);
        err.statusCode = statusCode;
        response.resume?.();
        downloadParams.callback(err);
        return;
      }
      downloadParams.responseHandler(response);
    });
    downloadParams.track(request);
    httpExecutor.addErrorAndTimeoutHandlers(request, fail, requestOptions.timeout || downloadIdleTimeoutMs);
    request.once('abort', () => fail(Object.assign(new Error('The update request was interrupted.'), { code: 'ECONNRESET' })));
    request.on('redirect', (_status, _method, location) => follow(location));
    request.end();
  }

  function downloadFromOffset(url, destination, options, held) {
    const offset = held.bytes;
    const cancellationToken = options.cancellationToken;
    return new Promise((resolve, reject) => {
      const headers = offset > 0
        ? { ...options.headers, Range: `bytes=${offset}-` }
        : (options.headers || undefined);
      const requestOptions = {
        headers,
        redirect: 'manual',
        timeout: downloadIdleTimeoutMs,
      };
      configureRequestUrl(url, requestOptions);
      configureRequestOptions(requestOptions);

      let fileOut = null;
      let activeRequest = null;
      let upstream = null;
      let settled = false;

      const callback = (error, result = destination) => {
        if (settled) return;
        settled = true;
        cancellationToken.removeListener('cancel', onCancel);
        if (error) {
          try { activeRequest?.abort?.(); } catch { }
        }
        const settle = () => (error == null ? resolve(result) : reject(error));
        if (fileOut == null || fileOut.closed) {
          settle();
          return;
        }
        fileOut.once('close', settle);
        try {
          if (upstream && typeof upstream.unpipe === 'function') {
            upstream.unpipe(fileOut);
          }
        } catch { }
        if (!fileOut.destroyed && !fileOut.writableEnded) {
          fileOut.end();
        }
      };

      const onCancel = () => callback(new CancellationError());
      cancellationToken.onCancel(onCancel);
      if (settled) return;

      try {
        runDownloadRequest(requestOptions, {
          track: request => { activeRequest = request; },
          isActive: request => !settled && activeRequest === request,
          callback,
          responseHandler: (response) => {
            if (settled) return;
            const resumed = Number(response.statusCode) === 206;
            const contentRange = safeGetHeader(response, 'content-range');
            const range = resumed && /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange || '');
            if (resumed && (!range || Number(range[1]) !== offset ||
              Number(range[2]) < offset || Number(range[2]) >= Number(range[3]) ||
              (held.total && Number(range[3]) !== held.total))) {
              held.bytes = 0;
              held.total = 0;
              response.resume?.();
              callback(Object.assign(
                new Error(`Cannot resume download at byte ${offset}, got Content-Range ${contentRange}`),
                { code: 'ECONNRESET' },
              ));
              return;
            }
            const sha2Header = safeGetHeader(response, 'x-checksum-sha2');
            if (sha2Header != null && options.sha2 != null && sha2Header !== options.sha2) {
              response.resume?.();
              callback(new Error(`checksum mismatch: expected ${options.sha2} but got ${sha2Header} (X-Checksum-Sha2 header)`));
              return;
            }

            const start = resumed ? offset : 0;
            const contentEncoding = safeGetHeader(response, 'content-encoding');
            const contentLengthHeader = contentEncoding ? null : safeGetHeader(response, 'content-length');
            const parsedLength = contentLengthHeader != null ? parseInt(String(contentLengthHeader), 10) : NaN;
            const expectedResponseBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
            const expectedTotal = resumed ? Number(range[3]) : expectedResponseBytes != null
              ? start + expectedResponseBytes
              : (Number(options.expectedTotal) || 0);
            held.total = expectedTotal;

            if (options.onProgress != null && expectedTotal > 0) {
              options.onProgress({
                total: expectedTotal,
                delta: 0,
                transferred: start,
                percent: Math.max(0, Math.min(100, (start / expectedTotal) * 100)),
                bytesPerSecond: 0,
              });
            }

            const streams = [];
            if (options.onProgress != null) {
              streams.push(new FastProgressTransform(expectedTotal, cancellationToken, progress => {
                if (!settled) options.onProgress(progress);
              }, {
                intervalMs: progressIntervalMs,
                initialTransferred: start,
              }));
            }

            const digest = resumed ? null : createDigestTransform(DigestTransform, options);
            if (digest != null) {
              digest.isValidateOnEnd = false;
              streams.push(digest);
            }

            let responseBytesWritten = 0;
            response.on('data', (chunk) => {
              responseBytesWritten += chunk.length;
            });

            fileOut = fsImpl.createWriteStream(destination, { flags: start > 0 ? 'a' : 'w' });
            fileOut.once('close', () => {
              held.bytes = start + fileOut.bytesWritten;
            });

            upstream = response;
            for (const stream of streams) {
              stream.on('error', callback);
              upstream = upstream.pipe(stream);
            }
            fileOut.on('error', callback);
            upstream.pipe(fileOut);

            fileOut.on('finish', () => {
              if (settled) return;
              if ((expectedResponseBytes != null && responseBytesWritten !== expectedResponseBytes) ||
                (resumed && start + responseBytesWritten !== Number(range[2]) + 1)) {
                callback(Object.assign(
                  new Error(`Download ended early after ${responseBytesWritten} of ${expectedResponseBytes} bytes`),
                  { code: 'ERR_INCOMPLETE_DOWNLOAD' },
                ));
                return;
              }
              // A complete range can still be only part of the package.
              // Continue immediately, keeping network retries for failures.
              if (resumed && start + responseBytesWritten < expectedTotal) {
                callback(null, null);
                return;
              }
              const finalizeDigest = () => {
                if (digest != null) {
                  try {
                    digest.validate();
                  } catch (error) {
                    callback(error);
                    return;
                  }
                  callback(null);
                  return;
                }
                const fullFileDigest = resumed ? createDigestTransform(DigestTransform, options) : null;
                if (fullFileDigest == null) {
                  callback(null);
                  return;
                }
                verifyDownloadedFileDigest(destination, fullFileDigest, cancellationToken, fsImpl)
                  .then(() => callback(null), callback);
              };
              if (fileOut.closed) {
                finalizeDigest();
              } else {
                fileOut.once('close', finalizeDigest);
              }
            });
          },
        }, 0);
      } catch (error) {
        callback(error);
      }
    });
  }

  httpExecutor.download = async function downloadWithResume(url, destination, options) {
    const held = { bytes: 0, total: 0 };
    let resetFrom416 = false;
    let attempt = 0;
    for (;;) {
      const offset = held.bytes;
      try {
        const completed = await downloadFromOffset(url, destination, options, held);
        if (completed !== null) return completed;
        if (held.bytes <= offset) throw new Error('The update download made no progress.');
      } catch (error) {
        if (options.cancellationToken?.cancelled || error instanceof CancellationError || error?.name === 'CancellationError') {
          throw error;
        }
        if (offset > 0 && isRangeNotSatisfiableError(error)) {
          const digest = createDigestTransform(DigestTransform, options);
          if (digest != null) {
            try {
              await verifyDownloadedFileDigest(destination, digest, options.cancellationToken, fsImpl);
              return destination;
            } catch {
              if (!resetFrom416 && attempt < maxRetries) {
                resetFrom416 = true;
                held.bytes = 0;
                held.total = 0;
                try { await fsImpl.promises.rm(destination, { force: true }); } catch { }
                continue;
              }
            }
          }
        }
        if (attempt >= maxRetries || !isRetryableDownloadError(error)) {
          throw error;
        }
        const backoffMs = Math.min(8_000, 1_000 * (2 ** attempt));
        attempt += 1;
        logger?.warn?.(`[update:client:warn] Download interrupted at ${formatByteCount(held.bytes)}; retrying in ${backoffMs}ms (${error.message || error})`);
        await options.cancellationToken.createPromise((resolve, _reject, onCancel) => {
          const timer = setTimeout(resolve, backoffMs);
          timer.unref?.();
          onCancel(() => clearTimeout(timer));
        });
      }
    }
  };

  httpExecutor[ENHANCED_EXECUTOR_FLAG] = true;
  return httpExecutor;
}

function resolveGithubPreviousBlockMapBaseUrl(fileUrl, oldVersion) {
  const urlString = String(fileUrl?.href || fileUrl || '');
  const match = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/releases\/download)\/([^/]+)\/[^/]+$/i.exec(urlString);
  if (!match) return null;
  const [, prefix, currentTag] = match;
  const tagPrefix = currentTag.startsWith('v') ? 'v' : '';
  return `${prefix}/${encodeURIComponent(`${tagPrefix}${oldVersion}`)}/`;
}

function evaluateDifferentialPlan(operations, totalFileSize, logger) {
  let downloadBytes = 0;
  let downloadRanges = 0;
  for (const op of operations || []) {
    if (op.kind === 1 /* DOWNLOAD */) {
      downloadBytes += Math.max(0, op.end - op.start);
      downloadRanges += 1;
    }
  }
  const safeTotal = Math.max(1, Number(totalFileSize) || 0);
  const ratio = downloadBytes / safeTotal;
  const tooManyRanges = downloadRanges > DIFFERENTIAL_MAX_SERIAL_RANGES;
  const ratioTooHigh = ratio >= DIFFERENTIAL_MAX_RATIO;
  if (tooManyRanges || ratioTooHigh) {
    logger?.info?.(
      `[update:client] Skipping differential download (${formatByteCount(downloadBytes)} across ${downloadRanges} ranges = ${Math.round(ratio * 100)}% of ${formatByteCount(totalFileSize)}); full stream will be faster.`,
    );
    return false;
  }
  return true;
}

/**
 * Optimizes electron-updater's check/download pipeline at runtime:
 * - Skips differential blockmap downloads immediately when no prior local package exists
 * - Fetches old/new blockmaps concurrently and corrects GitHub previous release tag URLs
 * - Bypasses slow serial range requests whenever diff ratio or range count exceeds threshold
 * - Equips httpExecutor with idle timeouts and HTTP Range resume
 */
function enhanceUpdaterDownloadPipeline(updater, {
  updaterRequire,
  runtimeModule,
  planModule,
  fsImpl = fs,
  pathImpl = path,
  logger,
} = {}) {
  if (!updater || updater[ENHANCED_UPDATER_FLAG]) return updater;
  const log = logger || updater._logger || console;

  if (updater.httpExecutor) {
    enhanceUpdateHttpExecutor(updater.httpExecutor, {
      updaterRequire,
      runtimeModule,
      fsImpl,
      logger: log,
    });
  }

  const runtime = runtimeModule || updaterRequire('builder-util-runtime');
  const zlib = require('zlib');
  const { computeOperations } = planModule || updaterRequire('./differentialDownloader/downloadPlanBuilder');
  const { GenericDifferentialDownloader } = updaterRequire('./differentialDownloader/GenericDifferentialDownloader');
  const { FileWithEmbeddedBlockMapDifferentialDownloader } = updaterRequire('./differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader');

  if (typeof updater.differentialDownloadInstaller === 'function') {
    updater.differentialDownloadInstaller = async function fastDifferentialDownloadInstaller(
      fileInfo,
      downloadUpdateOptions,
      installerPath,
      provider,
      oldInstallerFileName,
    ) {
      if (updater.listenerCount('download-progress') > 0 && Number(fileInfo?.info?.size) > 0) {
        updater.emit('download-progress', {
          total: Number(fileInfo.info.size),
          delta: 0,
          transferred: 0,
          percent: 0,
          bytesPerSecond: 0,
        });
      }
      let isOldBlockMapFromCache = false;
      try {
        if (this._testOnlyOptions != null && !this._testOnlyOptions.isUseDifferentialDownload) {
          return true;
        }
        const cacheDir = this.downloadedUpdateHelper?.cacheDir;
        const oldFile = cacheDir ? pathImpl.join(cacheDir, oldInstallerFileName) : null;
        if (!oldFile) return true;
        let oldStat;
        try {
          oldStat = await fsImpl.promises.stat(oldFile);
        } catch {
          log?.info?.(`[update:client] No cached previous package at "${oldFile}"; starting direct full download.`);
          return true;
        }
        if (!oldStat.isFile() || oldStat.size <= 0) {
          return true;
        }

        const resolvedProvider = downloadUpdateOptions.updateInfoAndProvider.provider;
        const oldBlockMapBaseOverride = this.previousBlockmapBaseUrlOverride
          || resolveGithubPreviousBlockMapBaseUrl(fileInfo.url, this.app.version);
        const blockmapUrls = await resolvedProvider.getBlockMapFiles(
          fileInfo.url,
          this.app.version,
          downloadUpdateOptions.updateInfoAndProvider.info.version,
          oldBlockMapBaseOverride,
        );

        const downloadBlockMap = async (url) => {
          const data = await this.httpExecutor.downloadToBuffer(url, {
            headers: downloadUpdateOptions.requestHeaders,
            cancellationToken: downloadUpdateOptions.cancellationToken,
          });
          if (data == null || data.length === 0) {
            throw new Error(`Blockmap "${url.href}" is empty`);
          }
          return JSON.parse(zlib.gunzipSync(data).toString());
        };

        const oldBlockMapCachePath = pathImpl.join(cacheDir, 'current.blockmap');
        const newBlockMapCachePath = this.downloadedUpdateHelper?.cacheDirForPendingUpdate
          ? pathImpl.join(this.downloadedUpdateHelper.cacheDirForPendingUpdate, 'current.blockmap')
          : null;

        let cachedOldBlockMap = null;
        try {
          if (fsImpl.existsSync(oldBlockMapCachePath)) {
            cachedOldBlockMap = JSON.parse(zlib.gunzipSync(await fsImpl.promises.readFile(oldBlockMapCachePath)).toString());
          }
        } catch {
          cachedOldBlockMap = null;
        }
        isOldBlockMapFromCache = cachedOldBlockMap != null;

        const [newBlockMapData, oldBlockMapData] = await Promise.all([
          downloadBlockMap(blockmapUrls[1]),
          cachedOldBlockMap != null ? Promise.resolve(cachedOldBlockMap) : downloadBlockMap(blockmapUrls[0]),
        ]);

        if (newBlockMapCachePath) {
          await fsImpl.promises.mkdir(pathImpl.dirname(newBlockMapCachePath), { recursive: true });
          await fsImpl.promises.writeFile(newBlockMapCachePath, zlib.gzipSync(JSON.stringify(newBlockMapData)));
        }

        if (oldBlockMapData.version !== newBlockMapData.version) {
          return true;
        }

        const operations = computeOperations(oldBlockMapData, newBlockMapData, log);
        if (!resolvedProvider.isUseMultipleRangeRequest && !evaluateDifferentialPlan(operations, fileInfo.info.size, log)) {
          return true;
        }

        const downloadOptions = {
          newUrl: fileInfo.url,
          oldFile,
          logger: log,
          newFile: installerPath,
          isUseMultipleRangeRequest: resolvedProvider.isUseMultipleRangeRequest,
          requestHeaders: downloadUpdateOptions.requestHeaders,
          cancellationToken: downloadUpdateOptions.cancellationToken,
        };
        if (this.listenerCount('download-progress') > 0) {
          downloadOptions.onProgress = (it) => this.emit('download-progress', it);
        }

        await new GenericDifferentialDownloader(fileInfo.info, this.httpExecutor, downloadOptions).download(
          oldBlockMapData,
          newBlockMapData,
        );
        return false;
      } catch (error) {
        if (error instanceof runtime.CancellationError || error?.name === 'CancellationError' || downloadUpdateOptions.cancellationToken?.cancelled) {
          throw error;
        }
        if (error?.code === 'ERR_CHECKSUM_MISMATCH') {
          log?.warn?.(`[update:client:warn] Differential checksum mismatch (${isOldBlockMapFromCache ? 'cached' : 'remote'} blockmap); falling back to full download.`);
        } else {
          log?.info?.(`[update:client] Differential unavailable, using direct full download: ${error?.message || error}`);
        }
        if (this._testOnlyOptions != null) throw error;
        return true;
      }
    };
  }

  if (typeof updater.downloadDifferential === 'function') {
    updater.downloadDifferential = async function fastAppImageDownloadDifferential(
      fileInfo,
      oldFile,
      updateFile,
      provider,
      downloadUpdateOptions,
    ) {
      if (updater.listenerCount('download-progress') > 0 && Number(fileInfo?.info?.size) > 0) {
        updater.emit('download-progress', {
          total: Number(fileInfo.info.size),
          delta: 0,
          transferred: 0,
          percent: 0,
          bytesPerSecond: 0,
        });
      }
      try {
        if (!oldFile || !fsImpl.existsSync(oldFile)) {
          return true;
        }
        const downloadOptions = {
          newUrl: fileInfo.url,
          oldFile,
          logger: log,
          newFile: updateFile,
          isUseMultipleRangeRequest: provider.isUseMultipleRangeRequest,
          requestHeaders: downloadUpdateOptions.requestHeaders,
          cancellationToken: downloadUpdateOptions.cancellationToken,
        };
        if (this.listenerCount('download-progress') > 0) {
          downloadOptions.onProgress = (it) => this.emit('download-progress', it);
        }
        const downloader = new FileWithEmbeddedBlockMapDifferentialDownloader(fileInfo.info, this.httpExecutor, downloadOptions);
        const originalDoDownload = downloader.doDownload.bind(downloader);
        downloader.doDownload = (oldBlockMap, newBlockMap) => {
          if (oldBlockMap.version === newBlockMap.version && !provider.isUseMultipleRangeRequest) {
            const operations = computeOperations(oldBlockMap, newBlockMap, log);
            if (!evaluateDifferentialPlan(operations, fileInfo.info.size, log)) {
              const abortSignal = new Error('Differential threshold exceeded; using full stream');
              abortSignal.code = 'ERR_ETERX_USE_FULL_DOWNLOAD';
              throw abortSignal;
            }
          }
          return originalDoDownload(oldBlockMap, newBlockMap);
        };
        await downloader.download();
        return false;
      } catch (error) {
        if (error instanceof runtime.CancellationError || error?.name === 'CancellationError' || downloadUpdateOptions.cancellationToken?.cancelled) {
          throw error;
        }
        if (error?.code === 'ERR_ETERX_USE_FULL_DOWNLOAD') {
          return true;
        }
        log?.info?.(`[update:client] AppImage differential fallback to full download: ${error?.message || error}`);
        if (this._testOnlyOptions != null && process.platform !== 'linux') {
          throw error;
        }
        return true;
      }
    };
  }

  updater[ENHANCED_UPDATER_FLAG] = true;
  return updater;
}

module.exports = {
  DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_METADATA_TIMEOUT_MS,
  DEFAULT_PROGRESS_INTERVAL_MS,
  DIFFERENTIAL_MAX_RATIO,
  DIFFERENTIAL_MAX_SERIAL_RANGES,
  FastProgressTransform,
  enhanceUpdateHttpExecutor,
  enhanceUpdaterDownloadPipeline,
  evaluateDifferentialPlan,
  isRetryableDownloadError,
  resolveGithubPreviousBlockMapBaseUrl,
};
