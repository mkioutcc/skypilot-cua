import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { z } from 'zod';
import type { Frame } from './view.js';

// Use the inbox WinRT OCR language packs. The script is constant: image bytes go only
// to stdin, never to the command line, logs, clipboard or temporary files.
const winrt = `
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
`;
const decode = `
$out.Flush()
$stream.Seek(0)
$decoder = WaitResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = WaitResult ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$result = WaitResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
`;

const visibleLine = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$id=[long]$request.window
$root=[Windows.Automation.AutomationElement]::FromHandle([intptr]$id)
$filter=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::IsTextPatternAvailableProperty,$true)
# Windows Terminal exposes its buffer as Text/TermControl, not Document like
# conhost. Other Text elements include tab titles and are not shell input.
$docs=@($root.FindAll([Windows.Automation.TreeScope]::Descendants,$filter) | Where-Object {
  ($_.Current.ClassName -eq 'TermControl' -or $_.Current.ControlType -eq [Windows.Automation.ControlType]::Document) -and
    !$_.Current.IsOffscreen -and !$_.Current.IsPassword
})
if ($docs.Count -ne 1) { throw 'unavailable' }
if ($request.focused -and $docs[0].Current.ClassName -eq 'TermControl' -and !$docs[0].Current.HasKeyboardFocus) { throw 'not focused' }
$pattern=$docs[0].GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
$visible=$pattern.GetVisibleRanges()
if ($visible.Count -ne 1) { throw 'unavailable' }
$text=$visible[0].GetText(-1).TrimEnd()
$line=($text -split '[\r\n]+')[-1].TrimEnd()
if (!$line -or $line.Length -gt 4300) { throw 'unavailable' }
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
return $line
`;

// Only the worker is shared. Every request rebinds the target and reads fresh bytes.
const reader = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Address-Bar {
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
  $e = [Windows.Automation.AutomationElement]::FocusedElement
  $info = $e.Current
  if ($info.ProcessId -ne $request.pid -or $info.ControlType -ne [Windows.Automation.ControlType]::Edit -or
      !$info.HasKeyboardFocus -or $info.IsPassword -or $info.IsOffscreen -or !$info.IsEnabled) { throw 'not focused' }
  if (!$request.at -and $info.ClassName -ne 'OmniboxViewViews') { throw 'no verified location' }
  if ($request.at -and !$info.BoundingRectangle.Contains([double]$request.at[0], [double]$request.at[1])) { throw 'wrong target' }
  $parent = $e
  while (!$parent.Current.NativeWindowHandle) { $parent = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($parent) }
  if ($parent.Current.NativeWindowHandle -ne $request.window) { throw 'wrong window' }
  return $e.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
}
function Visible-Line {
${visibleLine}
}
function Image-Lines {
${winrt}
$stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
$out = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForWrite($stream)
try {
  if ($request.full) {
    $bytes=[Convert]::FromBase64String($request.image)
    $out.Write($bytes,0,$bytes.Length)
  } else {
Add-Type -AssemblyName System.Drawing
$inputBuffer = [IO.MemoryStream]::new([Convert]::FromBase64String($request.image))
$source = [Drawing.Bitmap]::new($inputBuffer)
if ($request.area) {
  $r=$request.area
  $rect=[Drawing.Rectangle]::new($r[0],$r[1],($r[2]-$r[0]),($r[3]-$r[1]))
  $part=$source.Clone($rect,$source.PixelFormat)
  $source.Dispose()
  $source=$part
}
$size = [Math]::Min(2, [Math]::Floor([Windows.Media.Ocr.OcrEngine]::MaxImageDimension / [Math]::Max($source.Width, $source.Height)))
if ($size -lt 1) { throw 'oversize' }
$img = [Drawing.Bitmap]::new($source, $source.Width * $size, $source.Height * $size)
$img.Save($out, [Drawing.Imaging.ImageFormat]::Png)
  }
${decode}
if ($request.full) { return $result.Lines | ForEach-Object { $_.Text } }
$count = if ($request.area) { 1 } else { 400 }
$last = @($result.Lines | ForEach-Object { $_.Text } | Select-Object -Last $count)
[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
# Preserve both output passes, but recognize this bitmap only once for en-US.
$alt = $null
if ($engine.RecognizerLanguage.LanguageTag -eq 'en-US') {
  $alt = $result
} else {
  $english = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
  if ($english) { $alt = WaitResult ($english.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult]) }
}
if ($alt) {
  $last += if ($count -gt 1) { [string][char]12 }
  $last += @($alt.Lines | ForEach-Object { $_.Text } | Select-Object -Last $count)
}

return $last
} finally {
  foreach ($item in @($bitmap,$img,$source,$inputBuffer,$out,$stream)) { if ($item -is [IDisposable]) { $item.Dispose() } }
}
}
while ($null -ne ($data=[Console]::ReadLine())) {
  try {
    $request=ConvertFrom-Json -InputObject $data
    $lines=if ($request.pid) { Address-Bar } elseif ($request.window) { Visible-Line } else { Image-Lines }
    [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @($lines)))
  } catch { [Console]::WriteLine('[]') }
}
`;

type Read = { window: number; pid: number; at?: [number, number] } | { window: number; focused?: boolean } | { image: string; full?: boolean; area?: number[] };

export function lineReader(signal: AbortSignal) {
  signal.throwIfAborted();
  if (!process.env.SystemRoot || process.platform !== 'win32') return;
  const exe = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', reader], {
    windowsHide: true, stdio: ['pipe','pipe','ignore'], signal,
  });
  const lines = createInterface({ input: child.stdout });
  const close = () => { lines.close(); if (child.exitCode === null && !child.killed) child.kill(); };
  child.on('error', close);
  child.stdin.on('error', close);
  return { close, get active() { return !child.killed && child.exitCode === null; }, async read(data: Read, turn = signal): Promise<string[]> {
    signal.throwIfAborted();
    turn.throwIfAborted();
    if (child.killed || child.exitCode !== null || ('image' in data && data.image.length > 16e6)) return [];
    try {
      const deadline = AbortSignal.any([signal, turn, AbortSignal.timeout(2500)]);
      const response = once(lines, 'line', { signal: deadline });
      child.stdin.write(JSON.stringify(data) + '\n');
      const [raw] = await response;
      if (typeof raw === 'string' && raw.length < 65536) return z.array(z.string()).parse(JSON.parse(raw));
    } catch {
      // Never consume a late reply as evidence for another frame.
      close();
      signal.throwIfAborted();
      turn.throwIfAborted();
    }
    return [];
  } };
}

/** One click owns this worker until its turn ends, even if no image qualifies. */
export function prepareReadback(signal: AbortSignal) {
  try {
    const worker = lineReader(signal);
    if (worker) return {
      [Symbol.dispose]: worker.close,
      read: (frame: Pick<Frame, 'data'>) => worker.read({ image: frame.data, full: true }),
    };
  } catch {
    signal.throwIfAborted(); // Optional OCR startup must not turn a sent click into a failed task.
  }
}
