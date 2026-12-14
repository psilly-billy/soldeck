# Turns on webhook delivery for a GitHub App you registered with scripts/register-github-app.mjs
# (see docs/github-app.md, "Turn on the App webhook"). You only need it for the GitHub App webhook;
# polling (the default) needs only SOLDECK_GITHUB_APP_CREDENTIALS_FILE in .env.
#
# It changes the project that hosts your webhook receiver: it adds a version to the receiver's
# Secret Manager secret and points the receiver's Cloud Run service at that version. It runs as your
# `gcloud auth login` account, which needs access to that project. Then it writes the settings into
# the root .env, which both the web app and the worker read. It never prints the webhook secret.
#
# PowerShell 7 (pwsh) runs it on macOS and Linux as well as Windows.
param(
  [Parameter(Mandatory)][string]$Project,
  [Parameter(Mandatory)][string]$CredentialsFile,
  [string]$Region = 'us-central1',
  [string]$Service = 'soldeck-github-app',
  [string]$Secret = 'soldeck-github-app-hook',
  [string]$Subscription = 'soldeck-github-app-local',
  [string]$BaseUrl = 'http://127.0.0.1:3000'
)
$ErrorActionPreference = 'Stop'
$credentialPath = (Resolve-Path -LiteralPath $CredentialsFile).Path
$app = Get-Content -Raw -LiteralPath $credentialPath | ConvertFrom-Json
if (!$app.pem -or !$app.client_id -or !$app.client_secret -or !$app.id) {
  throw 'Expected the private registration file written by scripts/register-github-app.mjs.'
}
if (!$app.webhook_secret) {
  throw 'This registration has no webhook secret. Register the App again with the webhook address as the third argument of register-github-app.mjs.'
}
$repo = Split-Path $PSScriptRoot
$envFile = Join-Path $repo '.env'
if (!(Test-Path -LiteralPath $envFile)) {
  throw 'No .env in the Soldeck folder. Run pnpm setup:local first.'
}
if ($credentialPath.StartsWith($repo + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Keep the GitHub App registration file outside the Soldeck folder.'
}
function Set-EnvSetting($path, $key, $value) {
  $lines = @(Get-Content -LiteralPath $path | Where-Object { $_ -notmatch ('^' + [regex]::Escape($key) + '=') })
  [IO.File]::WriteAllLines($path, [string[]]($lines + ($key + '=' + $value)), (New-Object Text.UTF8Encoding($false)))
}
# The secret goes only into the body of the HTTPS request to Secret Manager.
$access = gcloud auth print-access-token
if ($LASTEXITCODE -ne 0) { throw 'Sign in with gcloud auth login first.' }
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($app.webhook_secret))
$added = Invoke-RestMethod -Uri "https://secretmanager.googleapis.com/v1/projects/$Project/secrets/${Secret}:addVersion" -Method POST -ContentType application/json -Headers @{ Authorization = "Bearer $access" } -Body (@{ payload = @{ data = $payload } } | ConvertTo-Json -Compress)
$version = ($added.name -split '/')[-1]
if ($version -notmatch '^[1-9][0-9]*$') { throw 'Secret Manager did not return a version number.' }
gcloud run services update $Service --project=$Project --region=$Region --update-secrets="GITHUB_WEBHOOK_SECRET=${Secret}:$version" --quiet
if ($LASTEXITCODE -ne 0) { throw 'Cloud Run did not take the new webhook secret version.' }
Set-EnvSetting $envFile 'SOLDECK_GITHUB_APP_CREDENTIALS_FILE' ($credentialPath.Replace('\', '/'))
Set-EnvSetting $envFile 'SOLDECK_GITHUB_APP_BASE_URL' $BaseUrl
Set-EnvSetting $envFile 'SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION' "projects/$Project/subscriptions/$Subscription"
Set-EnvSetting $envFile 'SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION' "projects/$Project/secrets/$Secret/versions/$version"
$webLocal = Join-Path $repo 'apps/web/.env.local'
if (Test-Path -LiteralPath $webLocal) {
  $shadowed = @(Get-Content -LiteralPath $webLocal | Where-Object { $_ -match '^SOLDECK_GITHUB_APP_' })
  if ($shadowed.Count -gt 0) {
    Write-Warning 'apps/web/.env.local also sets SOLDECK_GITHUB_APP_ values, and the web app reads it before .env. Remove them there so the values in .env apply.'
  }
}
Write-Output 'GitHub App webhook settings written to .env. Restart Soldeck, then use Connect a GitHub account on the Deploy page or in a service''s Settings.'
