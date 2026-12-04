<#
.SYNOPSIS
  Deploys the full CloudPulse platform to Azure (Bicep + Container Apps + Azure Functions).
.DESCRIPTION
  Requires Azure CLI (`az`) logged in (`az login`) and Docker Desktop running (or ACR remote build fallback).
#>
param(
  [string]$ResourceGroup = "rg-cloudpulse-prod",
  [string]$Location = "eastus",
  [string]$Prefix = "cloudpulse",
  [string]$ImageTag = $(Get-Date -Format "yyyyMMddHHmmss")
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw "Azure CLI ('az') is not installed. Install it from https://aka.ms/installazurecliwindows and run 'az login'."
}

Write-Host "==> Checking Azure login..." -ForegroundColor Cyan
$account = az account show --output json | ConvertFrom-Json
if (-not $account) {
  throw "Not logged in to Azure. Run 'az login' first."
}
Write-Host "Using subscription: $($account.name) ($($account.id))" -ForegroundColor Green

function New-RandomSecret {
  $bytes = New-Object byte[] 48
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return [Convert]::ToBase64String($bytes)
}

$jwtAccess = if ($env:JWT_ACCESS_SECRET) { $env:JWT_ACCESS_SECRET } else { New-RandomSecret }
$jwtRefresh = if ($env:JWT_REFRESH_SECRET) { $env:JWT_REFRESH_SECRET } else { New-RandomSecret }

Write-Host "==> Ensuring Resource Group '$ResourceGroup' in '$Location'..." -ForegroundColor Cyan
az group create --name $ResourceGroup --location $Location --output none

Write-Host "==> Deploying Azure Infrastructure via Bicep..." -ForegroundColor Cyan
$deployJson = az deployment group create `
  --resource-group $ResourceGroup `
  --template-file infra/bicep/main.bicep `
  --parameters infra/bicep/main.bicepparam `
  --parameters prefix=$Prefix location=$Location jwtAccessSecret=$jwtAccess jwtRefreshSecret=$jwtRefresh `
  --output json | ConvertFrom-Json

$outputs = $deployJson.properties.outputs
$acrName = $outputs.acrName.value
$acrLogin = $outputs.acrLoginServer.value
$apiUrl = $outputs.apiUrl.value
$webUrl = $outputs.webUrl.value
$storageName = $outputs.storageAccountName.value
$functionNames = $outputs.functionAppNames.value

Write-Host "==> Updating Storage CORS for $webUrl..." -ForegroundColor Cyan
az storage cors add `
  --account-name $storageName `
  --services b `
  --methods GET HEAD OPTIONS `
  --origins $webUrl `
  --allowed-headers "*" `
  --exposed-headers "Content-Disposition,Content-Length" `
  --max-age 3600 `
  --auth-mode login | Out-Null

Write-Host "==> Building & Pushing API and Web Images to ACR ($acrLogin)..." -ForegroundColor Cyan
az acr build --registry $acrName --image "cloudpulse-api:$ImageTag" --file apps/api/Dockerfile .
az acr build --registry $acrName --image "cloudpulse-web:$ImageTag" --file apps/web/Dockerfile `
  --build-arg "VITE_API_BASE_URL=$apiUrl/api/v1" `
  --build-arg "VITE_REALTIME_PROVIDER=signalr" .

Write-Host "==> Updating Azure Container Apps..." -ForegroundColor Cyan
az containerapp update -g $ResourceGroup -n "$Prefix-api" `
  --image "$acrLogin/cloudpulse-api:$ImageTag" `
  --set-env-vars "CORS_ORIGIN=$webUrl" --output none

az containerapp update -g $ResourceGroup -n "$Prefix-web" `
  --image "$acrLogin/cloudpulse-web:$ImageTag" --output none

Write-Host "==> Building & Deploying 4 Azure Functions Worker Profiles..." -ForegroundColor Cyan
npm run build

$profiles = @("ops", "high", "normal", "low")
for ($i = 0; $i -lt $profiles.Count; $i++) {
  $profile = $profiles[$i]
  $funcName = $functionNames[$i]
  $stageDir = Join-Path $env:TEMP "cloudpulse-func-$profile"
  $zipPath = Join-Path $env:TEMP "cloudpulse-func-$profile.zip"

  if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
  if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
  New-Item -ItemType Directory -Path (Join-Path $stageDir "apps/worker") -Force | Out-Null

  Copy-Item -Recurse -Path "packages" -Destination $stageDir
  Copy-Item -Recurse -Path "apps/worker/dist" -Destination (Join-Path $stageDir "apps/worker/dist")
  Copy-Item -Path "apps/worker/package.json" -Destination (Join-Path $stageDir "apps/worker/package.json")
  Copy-Item -Path "apps/worker/src/profiles/host.$profile.json" -Destination (Join-Path $stageDir "host.json")
  Copy-Item -Path "package-lock.json" -Destination $stageDir

  $rootPkg = Get-Content "package.json" -Raw | ConvertFrom-Json
  $rootPkg | Add-Member -NotePropertyName "type" -NotePropertyValue "module" -Force
  $rootPkg | Add-Member -NotePropertyName "main" -NotePropertyValue "apps/worker/dist/functions/index.js" -Force
  $rootPkg.workspaces = @("packages/*", "apps/worker")
  $rootPkg | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $stageDir "package.json") -Encoding UTF8

  Compress-Archive -Path "$stageDir\*" -DestinationPath $zipPath -Force
  Write-Host "Deploying $funcName ($profile)..." -ForegroundColor Yellow
  az functionapp deployment source config-zip `
    --resource-group $ResourceGroup `
    --name $funcName `
    --src $zipPath `
    --build-remote true `
    --output none
}

Write-Host ""
Write-Host "CloudPulse Azure deployment complete!" -ForegroundColor Green
Write-Host "  Web Dashboard : $webUrl"
Write-Host "  API Endpoint  : $apiUrl"
Write-Host "  ACR Registry  : $acrLogin"
