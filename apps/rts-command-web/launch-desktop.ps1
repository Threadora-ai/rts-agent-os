param(
	[int]$Port = 4318
)

$ErrorActionPreference = "Stop"
$appRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $appRoot "..\..")
$url = "http://127.0.0.1:$Port/"

Push-Location $repoRoot
try {
	npm run build --workspace=@rts/kernel
	if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
	node (Join-Path $appRoot "scripts\build.mjs")
	if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
	Pop-Location
}

$listening = $false
try {
	$res = Invoke-WebRequest -Uri "${url}v1/health" -TimeoutSec 2 -UseBasicParsing
	if ($res.StatusCode -eq 200) { $listening = $true }
} catch {
	$listening = $false
}

if (-not $listening) {
	Start-Process -FilePath "node" -ArgumentList @((Join-Path $appRoot "server\launch.mjs"), "--port", "$Port") -WorkingDirectory $repoRoot -WindowStyle Hidden
	Start-Sleep -Seconds 2
}

$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
if (-not (Test-Path $edge)) {
	$edge = "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
}

if (Test-Path $edge) {
	Start-Process -FilePath $edge -ArgumentList @("--app=$url", "--window-size=1480,920")
} else {
	Start-Process $url
}
