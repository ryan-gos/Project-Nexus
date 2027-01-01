# P04 OpenCode Bridge v0.1 Windows launcher
# Secrets must be supplied by the operator environment; never hard-code them here.
$ErrorActionPreference = 'Stop'

$required = @('BRIDGE_TOKEN', 'OPENCODE_PASSWORD', 'BRIDGE_PROJECT_ROOT')
foreach ($key in $required) {
  if (-not (Test-Path "env:$key") -or [string]::IsNullOrWhiteSpace((Get-Item "env:$key").Value)) {
    throw "Missing required environment variable: $key"
  }
}

if (-not (Test-Path 'node_modules')) {
  npm ci
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
}

npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }

npm run bridge:check
if ($LASTEXITCODE -ne 0) { throw 'bridge configuration check failed' }

npm run bridge