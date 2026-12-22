import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import type { Frame } from './view.js';

// Use the inbox WinRT OCR language packs. The script is constant: image bytes go only
// to stdin, never to the command line, logs, clipboard or temporary files.
const recognize = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1' } | Select-Object -First 1
function WaitResult($op, $kind) {
  $task = $asTask.MakeGenericMethod($kind).Invoke($null, @($op))
  $task.GetAwaiter().GetResult()
}
$stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
$out = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForWrite($stream)
[Console]::OpenStandardInput().CopyTo($out)
$out.Flush()
$stream.Seek(0)
$decoder = WaitResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = WaitResult ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$result = WaitResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
ConvertTo-Json -Compress -InputObject @($result.Lines | ForEach-Object { $_.Text })
`;

/** Optional independent readback, not a background screenshot loop. */
export async function readLines(frame: Pick<Frame, 'data'>, signal: AbortSignal): Promise<string[]> {
  if (!process.env.SystemRoot || process.platform !== 'win32' || frame.data.length > 16e6) return [];
  signal.throwIfAborted();
  const exe = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const data = await new Promise<string>(resolve => {
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', recognize], {
      windowsHide: true, stdio: ['pipe','pipe','ignore'], signal, timeout: 2500,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.length > 65536) child.kill();
    });
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(''));
    child.on('close', code => resolve(code === 0 ? output : ''));
    child.stdin.end(Buffer.from(frame.data, 'base64'));
  });
  signal.throwIfAborted();
  try { return z.array(z.string()).parse(JSON.parse(data)); }
  catch { return []; }
}
