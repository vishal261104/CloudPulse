targetScope = 'resourceGroup'

@description('Azure region for all CloudPulse resources')
param location string = resourceGroup().location

@description('Resource naming prefix')
param prefix string = 'cloudpulse'

@description('CORS allowed frontend origin')
param corsOrigin string = 'https://cloudpulse-web.azurecontainerapps.io'

@description('Container image for CloudPulse API')
param apiImage string = 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'

@description('Container image for CloudPulse Web')
param webImage string = 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'

@secure()
@description('Optional JWT access secret (>=32 chars) to seed into Key Vault')
param jwtAccessSecret string = ''

@secure()
@description('Optional JWT refresh secret (>=32 chars) to seed into Key Vault')
param jwtRefreshSecret string = ''

var uniqueSuffix = substring(uniqueString(resourceGroup().id), 0, 6)
var tags = {
  project: 'CloudPulse'
  managedBy: 'Bicep'
}

module monitoring './modules/monitoring.bicep' = {
  name: 'monitoring'
  params: {
    location: location
    prefix: prefix
    tags: tags
  }
}

module data './modules/data.bicep' = {
  name: 'data'
  params: {
    location: location
    prefix: prefix
    uniqueSuffix: uniqueSuffix
    corsOrigin: corsOrigin
    tags: tags
  }
}

module messaging './modules/messaging.bicep' = {
  name: 'messaging'
  params: {
    location: location
    prefix: prefix
    uniqueSuffix: uniqueSuffix
    tags: tags
  }
}

module realtimeKv './modules/realtime-kv.bicep' = {
  name: 'realtime-kv'
  params: {
    location: location
    prefix: prefix
    uniqueSuffix: uniqueSuffix
    tags: tags
    jwtAccessSecret: jwtAccessSecret
    jwtRefreshSecret: jwtRefreshSecret
  }
}

module compute './modules/compute.bicep' = {
  name: 'compute'
  params: {
    location: location
    prefix: prefix
    uniqueSuffix: uniqueSuffix
    tags: tags
    logAnalyticsCustomerId: monitoring.outputs.logAnalyticsCustomerId
    logAnalyticsSharedKey: monitoring.outputs.logAnalyticsSharedKey
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    cosmosAccountName: data.outputs.cosmosAccountName
    cosmosEndpoint: data.outputs.cosmosEndpoint
    cosmosDatabaseName: data.outputs.cosmosDatabaseName
    storageAccountName: data.outputs.storageAccountName
    storageConnectionString: data.outputs.storageConnectionString
    serviceBusName: messaging.outputs.serviceBusName
    serviceBusNamespaceFqdn: messaging.outputs.serviceBusNamespaceFqdn
    topicName: messaging.outputs.topicName
    signalrConnectionString: realtimeKv.outputs.signalrConnectionString
    keyVaultName: realtimeKv.outputs.keyVaultName
    keyVaultUri: realtimeKv.outputs.keyVaultUri
    apiImage: apiImage
    webImage: webImage
    corsOrigin: corsOrigin
  }
}

output apiUrl string = compute.outputs.apiUrl
output webUrl string = compute.outputs.webUrl
output acrName string = compute.outputs.acrName
output acrLoginServer string = compute.outputs.acrLoginServer
output cosmosEndpoint string = data.outputs.cosmosEndpoint
output keyVaultName string = realtimeKv.outputs.keyVaultName
output keyVaultUri string = realtimeKv.outputs.keyVaultUri
output storageAccountName string = data.outputs.storageAccountName
output functionAppNames array = compute.outputs.functionAppNames
