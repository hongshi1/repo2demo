param([Parameter(Mandatory)][string]$InputFile,[Parameter(Mandatory)][string]$OutputFile)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
    $voice.SetOutputToWaveFile($OutputFile)
    $voice.Speak([IO.File]::ReadAllText($InputFile, [Text.Encoding]::UTF8))
} finally { $voice.Dispose() }
