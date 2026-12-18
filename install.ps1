# Installs everything Soldeck needs on Windows, then prepares it to start.
#
#   powershell -ExecutionPolicy Bypass -File install.ps1          asks before installing each missing tool
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Yes     installs missing tools without asking
#
# What it does:
#   1. Checks for Node.js (24, 26, or 22.13 and later), pnpm 11, Docker, the Google Cloud CLI and OpenTofu.
#      Missing tools are installed with winget, after you agree.
#   2. Runs `pnpm install --frozen-lockfile` (the project's own dependencies, exactly the versions in
#      pnpm-lock.yaml; they are not part of the repository).
#   3. Runs `pnpm setup:local` (creates .env and starts the local database).
# It is safe to run again at any time. It never changes anything in Google Cloud.
param([switch]$Yes)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Test-Tool([string]$name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ';'
}

function Confirm-Install([string]$label) {
  if ($Yes) { return $true }
  $answer = Read-Host "$label is missing. Install it now? [y/N]"
  return $answer -match '^(y|yes)$'
}

$script:skipped = @()
$script:restartNeeded = $false

function Install-WithWinget([string]$label, [string]$command, [string]$wingetId, [string]$manualUrl) {
  if (Test-Tool $command) { Write-Host "  ok       $label"; return }
  if (-not (Test-Tool 'winget')) {
    Write-Host "  missing  $label. winget is not available, so install it by hand: $manualUrl"
    $script:skipped += $label
    return
  }
  if (-not (Confirm-Install $label)) {
    Write-Host "  skipped  $label. Install it later: $manualUrl"
    $script:skipped += $label
    return
  }
  Write-Host "  installing $label (winget install $wingetId) ..."
  winget install --id $wingetId --exact --source winget --accept-package-agreements --accept-source-agreements
  if ($LASTEXITCODE -ne 0) {
    Write-Host "  failed   $label. Install it by hand: $manualUrl"
    $script:skipped += $label
    return
  }
  Update-SessionPath
  if (Test-Tool $command) {
    Write-Host "  ok       $label"
  } else {
    Write-Host "  installed $label, but this terminal cannot see it yet."
    $script:restartNeeded = $true
  }
}

function Get-NodeVersion {
  if (-not (Test-Tool 'node')) { return $null }
  $text = (node --version) -replace '^v', ''
  try { return [version]$text } catch { return $null }
}

Write-Host ''
Write-Host 'Step 1 of 3: tools'

$node = Get-NodeVersion
# package.json "engines": ^22.13.0 || ^24.0.0 || ^26.0.0
if ($node -and (($node.Major -eq 22 -and $node -ge [version]'22.13.0') -or $node.Major -eq 24 -or $node.Major -eq 26)) {
  Write-Host "  ok       Node.js $node"
} elseif ($node) {
  Write-Host "  wrong    Node.js $node found. Soldeck needs Node.js 24 (recommended), Node.js 26, or 22.13 or later in the Node 22 line."
  Write-Host '           Install Node.js 24 (https://nodejs.org/en/download, or `nvm install 24`) and run this script again.'
  exit 1
} else {
  Install-WithWinget 'Node.js 24' 'node' 'OpenJS.NodeJS.24' 'https://nodejs.org/en/download'
  if (-not (Test-Tool 'node')) {
    Write-Host ''
    Write-Host 'Node.js is required for the next steps. Install it, open a new terminal and run this script again.'
    exit 1
  }
}

$pnpmVersion = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'package.json') | ConvertFrom-Json).packageManager -replace '^pnpm@', ''
if (Test-Tool 'pnpm') {
  Write-Host "  ok       pnpm $(pnpm --version)"
} else {
  Write-Host "  installing pnpm $pnpmVersion ..."
  $installed = $false
  if (Test-Tool 'corepack') {
    try {
      corepack enable
      if ($LASTEXITCODE -eq 0) { corepack prepare "pnpm@$pnpmVersion" --activate }
      $installed = ($LASTEXITCODE -eq 0) -and (Test-Tool 'pnpm')
    } catch { $installed = $false }
  }
  if (-not $installed) {
    npm install --global "pnpm@$pnpmVersion"
    Update-SessionPath
    $installed = ($LASTEXITCODE -eq 0) -and (Test-Tool 'pnpm')
  }
  if (-not $installed) {
    Write-Host "  failed   pnpm. Run this in a terminal opened as administrator: corepack enable"
    Write-Host '           Then run this script again.'
    exit 1
  }
  Write-Host "  ok       pnpm $(pnpm --version)"
}

Install-WithWinget 'Docker Desktop' 'docker' 'Docker.DockerDesktop' 'https://docs.docker.com/get-docker/'
Install-WithWinget 'Google Cloud CLI' 'gcloud' 'Google.CloudSDK' 'https://cloud.google.com/sdk/docs/install'
Install-WithWinget 'OpenTofu' 'tofu' 'OpenTofu.Tofu' 'https://opentofu.org/docs/intro/install/'

Write-Host ''
Write-Host 'Step 2 of 3: project dependencies (pnpm install --frozen-lockfile)'
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { Write-Host 'pnpm install failed. Fix the error above and run this script again.'; exit 1 }

if ($script:restartNeeded) {
  Write-Host ''
  Write-Host 'Some tools were installed but are not visible in this terminal yet.'
  Write-Host 'Open a new terminal (start Docker Desktop first if it was just installed) and run this script again.'
  exit 0
}

Write-Host ''
Write-Host 'Step 3 of 3: local setup (pnpm setup:local)'
pnpm setup:local
$setupExit = $LASTEXITCODE

Write-Host ''
if ($script:skipped.Count -gt 0) {
  Write-Host "Not installed: $($script:skipped -join ', '). The checks above say when each one is needed."
}
if ($setupExit -ne 0) {
  Write-Host 'Setup reported problems. Fix what the checks above list, then run this script again.'
  exit $setupExit
}
Write-Host 'Done. Start Soldeck with:  pnpm start'
Write-Host 'The first start builds Soldeck, which takes one to three minutes. Then it opens Soldeck in your'
Write-Host 'browser, where you sign in with Google.'
