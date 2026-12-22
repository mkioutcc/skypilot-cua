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
$docs=@($root.FindAll([Windows.Automation.TreeScope]::Descendants,$filter) | Where-Object { $_.Current.ControlType -eq [Windows.Automation.ControlType]::Document -and !$_.Current.IsOffscreen -and !$_.Current.IsPassword })
if ($docs.Count -ne 1) { throw 'unavailable' }
$pattern=$docs[0].GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
$visible=$pattern.GetVisibleRanges()
if ($visible.Count -ne 1) { throw 'unavailable' }
$text=$visible[0].GetText(-1).TrimEnd()
$line=($text -split '[\r\n]+')[-1].TrimEnd()
if (!$line -or $line.Length -gt 1200) { throw 'unavailable' }
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
return $line
`;

// One short-lived worker per terminal transaction. No network, files, clipboard,
// shell interpolation or evaluation. PowerShell syntax is parsed as data, never run.
const reader = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# Parse text, never invoke it. Match executable nodes even inside a pipeline or
# script block; 'Remove-Item' in a search pattern is just a string, not a command.
function Inspect-Syntax {
  $errors = $null
  $tokens = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($request.syntax,[ref]$tokens,[ref]$errors)
  $deletes = $ast.Find({ param($n)
    if ($n -is [System.Management.Automation.Language.CommandAst]) {
      $name = ($n.GetCommandName() -split '[\\/]')[-1] -replace '\.exe$',''
      return $name -match '^(Remove-.*|Clear-Content|del|erase|rm|ri|rd|rmdir|unlink|clc)$' -or
        ($name -eq 'find' -and $n.CommandElements.Extent.Text -contains '-delete')
    }
    return $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Member.Value -eq 'Delete'
  }, $true)
  if ($deletes) { return 'delete' }
  return 'ok'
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
$last = @($result.Lines | ForEach-Object { $_.Text } | Select-Object -Last 1)
[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$english = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
if ($english) {
  $alt = WaitResult ($english.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $last += @($alt.Lines | ForEach-Object { $_.Text } | Select-Object -Last 1)
}

return $last
} finally {
  foreach ($item in @($bitmap,$img,$source,$inputBuffer,$out,$stream)) { if ($item -is [IDisposable]) { $item.Dispose() } }
}
}
while ($null -ne ($data=[Console]::ReadLine())) {
  try {
    $request=ConvertFrom-Json -InputObject $data
    $lines=if ($request.syntax) { Inspect-Syntax } elseif ($request.window) { Visible-Line } else { Image-Lines }
    [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @($lines)))
  } catch { [Console]::WriteLine('[]') }
}
`;

type Read = { syntax: string } | { window: number } | { image: string; full?: boolean; area?: number[] };

export function lineReader(signal: AbortSignal) {
  signal.throwIfAborted();
  if (!process.env.SystemRoot || process.platform !== 'win32') return;
  const exe = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', reader], {
    windowsHide: true, stdio: ['pipe','pipe','ignore'], signal, timeout: 24000,
  });
  const lines = createInterface({ input: child.stdout });
  const close = () => { lines.close(); if (child.exitCode === null && !child.killed) child.kill(); };
  child.on('error', close);
  child.stdin.on('error', close);
  return { close, async read(data: Read): Promise<string[]> {
    signal.throwIfAborted();
    if (child.killed || child.exitCode !== null || ('image' in data && data.image.length > 16e6)) return [];
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
      const response = once(lines, 'line', { signal: deadline });
      child.stdin.write(JSON.stringify(data) + '\n');
      const [raw] = await response;
      if (typeof raw === 'string' && raw.length < 65536) return z.array(z.string()).parse(JSON.parse(raw));
    } catch {
      // Never consume a late reply as evidence for another frame.
      close();
      signal.throwIfAborted();
    }
    return [];
  } };
}

export async function readLines(frame: Pick<Frame, 'data'>, signal: AbortSignal): Promise<string[]> {
  const worker = lineReader(signal);
  if (!worker) return [];
  try { return await worker.read({ image: frame.data, full: true }); }
  finally { worker.close(); }
}
