import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import type { ComputerFrame } from './desktop-activity';

// Only a fixed OS recognition program is executed. Image bytes travel on stdin
// (or over a private pipe to a warm local worker), never through argv or temp files.
const windowsOcrScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Globalization.Language,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
} | Select-Object -First 1
function Read-EterXOperation($operation, [Type]$resultType) {
  $task = $asTask.MakeGenericMethod([Type[]]@($resultType)).Invoke($null,@($operation))
  $task.GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
}
if (-not $engine) {
  $available = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  if ($available -and $available.Count -gt 0) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($available[0]) }
}
if (-not $engine) { throw 'No Windows OCR language pack is installed.' }

function Convert-EterXImage([byte[]]$bytes) {
  $memory = [IO.MemoryStream]::new($bytes)
  try {
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
    $decoder = Read-EterXOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Read-EterXOperation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    if ($bitmap.PixelWidth -le 0 -or $bitmap.PixelHeight -le 0) { return '[]' }
    $result = Read-EterXOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $items = New-Object System.Collections.ArrayList
    foreach ($line in $result.Lines) {
      $words = @($line.Words)
      if ($words.Count -eq 0) { continue }
      $groupText = $words[0].Text
      $gx1 = $words[0].BoundingRect.X
      $gy1 = $words[0].BoundingRect.Y
      $gx2 = $gx1 + $words[0].BoundingRect.Width
      $gy2 = $gy1 + $words[0].BoundingRect.Height
      for ($i = 1; $i -lt $words.Count; $i++) {
        $w = $words[$i]
        $r = $w.BoundingRect
        $lh = [Math]::Max($gy2 - $gy1, $r.Height)
        if (($r.X - $gx2) -le ($lh * 1.5)) {
          $groupText = $groupText + ' ' + $w.Text
          if (($r.X + $r.Width) -gt $gx2) { $gx2 = $r.X + $r.Width }
          if ($r.Y -lt $gy1) { $gy1 = $r.Y }
          if (($r.Y + $r.Height) -gt $gy2) { $gy2 = $r.Y + $r.Height }
        } else {
          $null = $items.Add(@($groupText, (($gx1 + $gx2) / 2.0 / $bitmap.PixelWidth), (($gy1 + $gy2) / 2.0 / $bitmap.PixelHeight)))
          $groupText = $w.Text
          $gx1 = $r.X; $gy1 = $r.Y; $gx2 = $r.X + $r.Width; $gy2 = $r.Y + $r.Height
        }
      }
      $null = $items.Add(@($groupText, (($gx1 + $gx2) / 2.0 / $bitmap.PixelWidth), (($gy1 + $gy2) / 2.0 / $bitmap.PixelHeight)))
    }
    return ConvertTo-Json -InputObject $items -Compress -Depth 4
  } finally {
    $memory.Dispose()
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'QUIT') { break }
  if (-not $line) { continue }
  try {
    $bytes = [Convert]::FromBase64String($line)
    $json = Convert-EterXImage $bytes
    [Console]::Out.WriteLine('OK:' + $json)
  } catch {
    [Console]::Out.WriteLine('ERR:' + ($_.Exception.Message -replace '[\\r\\n]+', ' '))
  }
  [Console]::Out.Flush()
}
`;

const macOcr = `
ObjC.import('Foundation');
ObjC.import('Vision');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
if (!data.length) {
  JSON.stringify([]);
} else {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.usesLanguageCorrection = false;
  const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(data, $({}));
  if (!handler.performRequestsError($([request]), Ref())) throw Error('Recognition failed');
  const rows = [];
  const results = request.results;
  for (let i = 0; i < results.count; i++) {
    const item = results.objectAtIndex(i);
    const candidates = item.topCandidates(1);
    if (!candidates.count) continue;
    const rect = item.boundingBox;
    rows.push([ObjC.unwrap(candidates.firstObject.string),
      rect.origin.x + rect.size.width / 2, 1 - rect.origin.y - rect.size.height / 2]);
  }
  JSON.stringify(rows);
}
`;

type WinWorker = {
  child: ChildProcessWithoutNullStreams;
  buffer: string;
  idle?: NodeJS.Timeout;
  pending?: { resolve: (value: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
};

const globalOcr = globalThis as typeof globalThis & { __eterxWinOcrWorker?: WinWorker; __eterxWinOcrExitHook?: boolean };

function stopWinWorker() {
  const worker = globalOcr.__eterxWinOcrWorker;
  if (!worker) return;
  delete globalOcr.__eterxWinOcrWorker;
  if (worker.idle) clearTimeout(worker.idle);
  if (worker.pending) {
    clearTimeout(worker.pending.timer);
    worker.pending.reject(Error('OCR worker stopped.'));
    worker.pending = undefined;
  }
  try { worker.child.stdin.write('QUIT\n'); } catch { /* ignore */ }
  try { worker.child.kill(); } catch { /* ignore */ }
}

function getWinWorker(): WinWorker {
  if (!globalOcr.__eterxWinOcrExitHook) {
    globalOcr.__eterxWinOcrExitHook = true;
    process.once('exit', stopWinWorker);
  }
  if (globalOcr.__eterxWinOcrWorker && !globalOcr.__eterxWinOcrWorker.child.killed && globalOcr.__eterxWinOcrWorker.child.exitCode === null) {
    return globalOcr.__eterxWinOcrWorker;
  }
  stopWinWorker();
  const program = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(program, ['-NoProfile', '-NonInteractive', '-Command', windowsOcrScript], {
    stdio: 'pipe', windowsHide: true,
  });
  const worker: WinWorker = { child, buffer: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    worker.buffer += chunk;
    const nl = worker.buffer.indexOf('\n');
    if (nl === -1) return;
    const line = worker.buffer.slice(0, nl).trim();
    worker.buffer = worker.buffer.slice(nl + 1);
    const pending = worker.pending;
    if (!pending) return;
    worker.pending = undefined;
    clearTimeout(pending.timer);
    if (line.startsWith('OK:')) pending.resolve(line.slice(3));
    else pending.reject(Error(line.replace(/^ERR:/, '') || 'Windows OCR failed.'));
  });
  child.stdin.on('error', () => { if (globalOcr.__eterxWinOcrWorker === worker) stopWinWorker(); });
  child.on('error', () => { if (globalOcr.__eterxWinOcrWorker === worker) stopWinWorker(); });
  child.on('exit', () => { if (globalOcr.__eterxWinOcrWorker === worker) stopWinWorker(); });
  globalOcr.__eterxWinOcrWorker = worker;
  return worker;
}

function recognizeWindows(base64: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const worker = getWinWorker();
  if (worker.pending) return Promise.reject(Error('Local OCR is busy with another frame.'));
  if (worker.idle) { clearTimeout(worker.idle); worker.idle = undefined; }
  return new Promise((resolve, reject) => {
    const onAbort = () => { stopWinWorker(); reject(signal.reason || Error('OCR cancelled.')); };
    const timer = setTimeout(() => { stopWinWorker(); reject(Error('Windows OCR timed out.')); }, 15_000);
    timer.unref?.();
    const finish = () => {
      signal.removeEventListener('abort', onAbort);
      if (globalOcr.__eterxWinOcrWorker === worker) {
        worker.idle = setTimeout(stopWinWorker, 30_000);
        worker.idle.unref?.();
      }
    };
    worker.pending = {
      timer,
      resolve: value => { finish(); resolve(value); },
      reject: error => { finish(); reject(error); },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      worker.child.stdin.write(base64 + '\n');
    } catch (error) {
      finish();
      clearTimeout(timer);
      stopWinWorker();
      reject(error);
    }
  });
}

function parseTesseractTsv(tsv: string, width: number, height: number): Array<[string, number, number]> {
  if (!(width > 0 && height > 0)) return [];
  type Word = { text: string; x1: number; y1: number; x2: number; y2: number; lineKey: string };
  const byLine = new Map<string, Word[]>();
  for (const rawLine of tsv.split(/\r?\n/).slice(1)) {
    const cols = rawLine.split('\t');
    if (cols.length < 12 || cols[0] !== '5') continue;
    const conf = Number(cols[10]);
    const text = cols[11]?.trim();
    if (!text || !Number.isFinite(conf) || conf < 0) continue;
    const x1 = Number(cols[6]) || 0;
    const y1 = Number(cols[7]) || 0;
    const w = Number(cols[8]) || 0;
    const h = Number(cols[9]) || 0;
    if (w <= 0 || h <= 0) continue;
    const lineKey = `${cols[1]}:${cols[2]}:${cols[3]}:${cols[4]}`;
    const list = byLine.get(lineKey) || [];
    list.push({ text, x1, y1, x2: x1 + w, y2: y1 + h, lineKey });
    byLine.set(lineKey, list);
  }
  const rows: Array<[string, number, number]> = [];
  for (const words of byLine.values()) {
    let groupText = words[0].text;
    let { x1, y1, x2, y2 } = words[0];
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      const lh = Math.max(y2 - y1, w.y2 - w.y1);
      if (w.x1 - x2 <= lh * 1.5) {
        groupText += ' ' + w.text;
        x2 = Math.max(x2, w.x2);
        y1 = Math.min(y1, w.y1);
        y2 = Math.max(y2, w.y2);
      } else {
        rows.push([groupText, (x1 + x2) / 2 / width, (y1 + y2) / 2 / height]);
        groupText = w.text;
        ({ x1, y1, x2, y2 } = w);
      }
    }
    rows.push([groupText, (x1 + x2) / 2 / width, (y1 + y2) / 2 / height]);
  }
  return rows;
}

function recognize(frame: ComputerFrame, signal: AbortSignal): Promise<unknown> {
  if (process.platform === 'win32') {
    return recognizeWindows(frame.data, signal).then(output => JSON.parse(output));
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve, reject) => {
      const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macOcr],
        { signal, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 12_000 },
        (error, output) => {
          if (error) reject(error);
          else {
            try { resolve(JSON.parse(output)); }
            catch (parseError) { reject(parseError); }
          }
        });
      child.stdin?.on('error', reject);
      child.stdin?.end(Buffer.from(frame.data, 'base64'));
    });
  }
  if (process.platform === 'linux') {
    return new Promise((resolve, reject) => {
      const child = execFile('tesseract', ['stdin', 'stdout', '--psm', '6', 'tsv'],
        { signal, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 12_000 },
        (error, output) => error ? reject(error) : resolve(parseTesseractTsv(output, frame.width, frame.height)));
      child.stdin?.on('error', reject);
      child.stdin?.end(Buffer.from(frame.data, 'base64'));
    });
  }
  return Promise.reject(Error('Screen text requires Windows, macOS or Linux.'));
}

export async function readScreenText(frame: ComputerFrame, signal: AbortSignal) {
  signal.throwIfAborted();
  let rows: unknown;
  try { rows = await recognize(frame, signal); }
  catch {
    signal.throwIfAborted();
    throw Error(process.platform === 'linux'
      ? 'Install tesseract-ocr on Linux to use Screen text mode, or choose a screenshot model.'
      : 'Local text recognition is unavailable. Check the system OCR language or choose a screenshot model.');
  }
  const labels: Array<[string, number, number]> = [];
  if (Array.isArray(rows)) for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [label, x, y] = row;
    if (typeof label !== 'string' || !label.trim() || ![x, y].every(v => Number.isFinite(v) && v >= -0.02 && v <= 1.02)) continue;
    const nx = Math.min(1, Math.max(0, x));
    const ny = Math.min(1, Math.max(0, y));
    labels.push([label.trim().slice(0, 160), Math.round(nx * 1000), Math.round(ny * 1000)]);
    if (labels.length >= 500) break;
  }
  if (!labels.length) throw Error('No screen text was readable. No further input was sent. Choose a model with image input for visual controls.');
  return labels;
}
