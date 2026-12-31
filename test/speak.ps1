# Speaks one sentence into a 16 kHz mono recording. Needs Windows PowerShell and a zh-TW voice.
param([Parameter(Mandatory)][string]$Text, [Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$name = ($voice.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'zh-TW' } | Select-Object -First 1).VoiceInfo.Name
$voice.SelectVoice($name)
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, ([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen), ([System.Speech.AudioFormat.AudioChannel]::Mono)
$file = [IO.Path]::GetFullPath((Join-Path $PWD $Path))
New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
$voice.SetOutputToWaveFile($file, $format)
$voice.Speak($Text)
$voice.Dispose()
