$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

$VenvPython = Join-Path $ScriptDir ".venv\Scripts\python.exe"
if (Test-Path $VenvPython) {
  $Python = $VenvPython
} else {
  $Python = "python"
}

Write-Host "Starting karaoke analysis worker..." -ForegroundColor Cyan
& $Python (Join-Path $ScriptDir "worker.py") @args
$ExitCode = $LASTEXITCODE

if ($ExitCode -ne 0) {
  Write-Host "Worker exited with code $ExitCode" -ForegroundColor Red
} else {
  Write-Host "Worker finished." -ForegroundColor Green
}
exit $ExitCode
