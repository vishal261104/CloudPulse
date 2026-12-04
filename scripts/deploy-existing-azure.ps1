<#
.SYNOPSIS
  Deploys CloudPulse API (ACA), Web (ACA), and 4 Azure Functions worker apps onto your EXISTING Azure data/messaging resources.
.DESCRIPTION
  Reads resource names and APPLICATIONINSIGHTS_CONNECTION_STRING from .env (when present) and deploys ACR + Container Apps + Azure Functions
  wired to your existing Cosmos DB, Service Bus, Storage, SignalR, and Key Vault.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ResourceGroup,
  [string]$Location = "",
  [string]$Prefix = "cloudpulse",
  [string]$ImageTag = $(Get-Date -Format "yyyyMMddHHmmss"),
  [switch]$SkipImageBuild
)

$ErrorActionPreference = "Stop"

function Assert-LastExitCode([string]$Step) {
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed at step: $Step (exit code $LASTEXITCODE)"
  }
}

$azPaths = @('C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin', 'C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2\wbin')
foreach ($p in $azPaths) { if ((Test-Path $p) -and ($env:Path -notlike "*$p*")) { $env:Path = "$p;$env:Path" } }

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw "Azure CLI ('az') is not installed. Run: winget install -e --id Microsoft.AzureCLI"
}

$account = az account show --output json | ConvertFrom-Json
if (-not $account) {
  throw "Not logged in to Azure. Run 'az login' first."
}
Write-Host "Using subscription: $($account.name) ($($account.id))" -ForegroundColor Green

# Load .env values if present
if (Test-Path ".env") {
  Get-Content ".env" | ForEach-Object {
    if ($_ -match '^\s*([^#=]+?)\s*=\s*(.*)$') {
      $k = $matches[1].Trim()
      $v = $matches[2].Trim() -replace '\s+#.*$', ''
      if (-not [Environment]::GetEnvironmentVariable($k)) {
        [Environment]::SetEnvironmentVariable($k, $v)
      }
    }
  }
}

$rgObj = az group show --name $ResourceGroup --output json | ConvertFrom-Json
if (-not $Location) { $Location = $rgObj.location }

$cosmosAccountName = ($env:COSMOS_ENDPOINT -replace '^https://([^.]+)\..*$', '$1')
$cosmosDbName = if ($env:COSMOS_DATABASE_NAME) { $env:COSMOS_DATABASE_NAME } else { "cloudpulse" }
$storageName = $env:AZURE_STORAGE_ACCOUNT_NAME
$sbName = ($env:SERVICEBUS_NAMESPACE -replace '^([^.]+)\..*$', '$1')
$topicName = if ($env:SERVICEBUS_TOPIC_NAME) { $env:SERVICEBUS_TOPIC_NAME } else { "jobs-dispatch" }
$signalrName = ($env:AZURE_SIGNALR_CONNECTION_STRING -replace '^.*Endpoint=https://([^.]+)\..*$', '$1')
$kvName = ($env:AZURE_KEYVAULT_URI -replace '^https://([^.]+)\..*$', '$1')
$aiConn = $env:APPLICATIONINSIGHTS_CONNECTION_STRING

Write-Host "==> Deploying ACR + Container Apps + Azure Functions into '$ResourceGroup' ($Location)..." -ForegroundColor Cyan
$deployRaw = az deployment group create `
  --resource-group $ResourceGroup `
  --template-file infra/bicep/existing-infra-apps.bicep `
  --parameters location=$Location prefix=$Prefix cosmosAccountName=$cosmosAccountName cosmosDatabaseName=$cosmosDbName storageAccountName=$storageName serviceBusName=$sbName topicName=$topicName signalrName=$signalrName keyVaultName=$kvName appInsightsConnectionString=$aiConn `
  --output json
Assert-LastExitCode "Bicep deployment"
$deployJson = $deployRaw | ConvertFrom-Json

$outputs = $deployJson.properties.outputs
$acrName = $outputs.acrName.value
$acrLogin = $outputs.acrLoginServer.value
$apiUrl = $outputs.apiUrl.value
$webUrl = $outputs.webUrl.value
$functionNames = $outputs.functionAppNames.value

Write-Host "==> Ensuring Storage CORS includes $webUrl..." -ForegroundColor Cyan
az storage cors clear --services b --connection-string $env:AZURE_STORAGE_CONNECTION_STRING | Out-Null
az storage cors add `
  --connection-string $env:AZURE_STORAGE_CONNECTION_STRING `
  --services b `
  --methods GET HEAD OPTIONS `
  --origins "http://localhost:5173" $webUrl `
  --allowed-headers "*" `
  --exposed-headers "Content-Disposition,Content-Length" `
  --max-age 3600 | Out-Null

Write-Host "==> Building & Pushing API and Web Images to ACR ($acrLogin)..." -ForegroundColor Cyan
if ($SkipImageBuild) {
  Write-Host "Skipping image build/push (-SkipImageBuild), using tag $ImageTag" -ForegroundColor Yellow
} elseif (Get-Command docker -ErrorAction SilentlyContinue) {
  $acrCreds = az acr credential show --name $acrName --output json | ConvertFrom-Json
  Assert-LastExitCode "Get ACR credentials"
  $acrCreds.passwords[0].value | docker login $acrLogin -u $acrCreds.username --password-stdin | Out-Null
  Assert-LastExitCode "Docker login ACR"

  docker build -t "$acrLogin/cloudpulse-api:$ImageTag" -f apps/api/Dockerfile .
  Assert-LastExitCode "Docker build API"
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    docker push "$acrLogin/cloudpulse-api:$ImageTag"
    if ($LASTEXITCODE -eq 0) { break }
    if ($attempt -eq 3) { Assert-LastExitCode "Docker push API" }
    Write-Host "Docker push API retry $attempt..." -ForegroundColor Yellow
    Start-Sleep -Seconds 3
  }

  docker build -t "$acrLogin/cloudpulse-web:$ImageTag" `
    --build-arg "VITE_API_BASE_URL=$apiUrl/api/v1" `
    --build-arg "VITE_REALTIME_PROVIDER=signalr" `
    -f apps/web/Dockerfile .
  Assert-LastExitCode "Docker build Web"
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    docker push "$acrLogin/cloudpulse-web:$ImageTag"
    if ($LASTEXITCODE -eq 0) { break }
    if ($attempt -eq 3) { Assert-LastExitCode "Docker push Web" }
    Write-Host "Docker push Web retry $attempt..." -ForegroundColor Yellow
    Start-Sleep -Seconds 3
  }
} else {
  az acr build --registry $acrName --image "cloudpulse-api:$ImageTag" --file apps/api/Dockerfile .
  Assert-LastExitCode "ACR build API"
  az acr build --registry $acrName --image "cloudpulse-web:$ImageTag" --file apps/web/Dockerfile `
    --build-arg "VITE_API_BASE_URL=$apiUrl/api/v1" `
    --build-arg "VITE_REALTIME_PROVIDER=signalr" .
  Assert-LastExitCode "ACR build Web"
}

Write-Host "==> Updating Azure Container Apps via Bicep..." -ForegroundColor Cyan
$corsList = "$webUrl,http://localhost:5173"
az deployment group create `
  --resource-group $ResourceGroup `
  --template-file infra/bicep/existing-infra-apps.bicep `
  --parameters location=$Location prefix=$Prefix cosmosAccountName=$cosmosAccountName cosmosDatabaseName=$cosmosDbName storageAccountName=$storageName serviceBusName=$sbName topicName=$topicName signalrName=$signalrName keyVaultName=$kvName appInsightsConnectionString=$aiConn apiImage="$acrLogin/cloudpulse-api:$ImageTag" webImage="$acrLogin/cloudpulse-web:$ImageTag" corsOrigin=$corsList `
  --output none
Assert-LastExitCode "Update ACA via Bicep"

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

  $rootPkg = Get-Content "package.json" -Raw | ConvertFrom-Json
  $rootPkg | Add-Member -NotePropertyName "type" -NotePropertyValue "module" -Force
  $rootPkg | Add-Member -NotePropertyName "main" -NotePropertyValue "apps/worker/dist/functions/index.js" -Force
  $rootPkg.workspaces = @("packages/*", "apps/worker")
  $rootPkg.PSObject.Properties.Remove("devDependencies")
  $rootPkg.PSObject.Properties.Remove("scripts")
  $rootPkg | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $stageDir "package.json") -Encoding UTF8

  Compress-Archive -Path "$stageDir\*" -DestinationPath $zipPath -Force
  Write-Host "Deploying $funcName ($profile)..." -ForegroundColor Yellow
  az functionapp deployment source config-zip `
    --resource-group $ResourceGroup `
    --name $funcName `
    --src $zipPath `
    --build-remote true `
    --output none
  Assert-LastExitCode "Deploy Function $funcName"
}

Write-Host ""
Write-Host "CloudPulse Azure deployment complete!" -ForegroundColor Green
Write-Host "  Web Dashboard : $webUrl"
Write-Host "  API Endpoint  : $apiUrl"
Write-Host "  ACR Registry  : $acrLogin"
