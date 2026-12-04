targetScope = 'resourceGroup'

@description('Azure region for compute resources')
param location string = resourceGroup().location

@description('Naming prefix for compute resources')
param prefix string = 'cloudpulse'

@description('Existing Cosmos DB account name')
param cosmosAccountName string = 'cosmos-cloudpulse'

@description('Existing Cosmos DB database name')
param cosmosDatabaseName string = 'cloudpulse'

@description('Existing Storage Account name')
param storageAccountName string = 'stcldpulse'

@description('Existing Service Bus namespace name')
param serviceBusName string = 'sbns-cloudpulse'

@description('Existing Service Bus topic name')
param topicName string = 'jobs-dispatch'

@description('Existing SignalR service name')
param signalrName string = 'cldpulse-signalr'

@description('Existing Key Vault name')
param keyVaultName string = 'kv-cldpulse'

@secure()
@description('Application Insights connection string')
param appInsightsConnectionString string

@description('CORS allowed frontend origin')
param corsOrigin string = 'http://localhost:5173'

@description('Container image for CloudPulse API')
param apiImage string = 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'

@description('Container image for CloudPulse Web')
param webImage string = 'mcr.microsoft.com/azuredocs/containerapps-helloworld:latest'

var uniqueSuffix = substring(uniqueString(resourceGroup().id), 0, 6)
var tags = {
  project: 'CloudPulse'
  managedBy: 'Bicep'
}

resource signalr 'Microsoft.SignalRService/signalR@2024-03-01' existing = {
  name: signalrName
}

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

resource cosmosAccount 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' existing = {
  name: cosmosAccountName
}

resource cosmosDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' existing = {
  parent: cosmosAccount
  name: cosmosDatabaseName
}

resource usersContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'users'
  properties: {
    resource: {
      id: 'users'
      partitionKey: {
        paths: ['/id']
        kind: 'Hash'
      }
      defaultTtl: -1
    }
  }
}

resource jobsContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'jobs'
  properties: {
    resource: {
      id: 'jobs'
      partitionKey: {
        paths: ['/userId']
        kind: 'Hash'
      }
      defaultTtl: -1
      indexingPolicy: {
        indexingMode: 'consistent'
        includedPaths: [
          { path: '/*' }
        ]
        excludedPaths: [
          { path: '/payload/*' }
          { path: '/error/stack/?' }
          { path: '/"_etag"/?' }
        ]
        compositeIndexes: [
          [
            { path: '/docType', order: 'ascending' }
            { path: '/userId', order: 'ascending' }
            { path: '/createdAt', order: 'descending' }
          ]
          [
            { path: '/docType', order: 'ascending' }
            { path: '/userId', order: 'ascending' }
            { path: '/status', order: 'ascending' }
            { path: '/createdAt', order: 'descending' }
          ]
          [
            { path: '/docType', order: 'ascending' }
            { path: '/status', order: 'ascending' }
            { path: '/createdAt', order: 'descending' }
          ]
        ]
      }
    }
  }
}

resource eventsContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'job_execution_events'
  properties: {
    resource: {
      id: 'job_execution_events'
      partitionKey: {
        paths: ['/jobId']
        kind: 'Hash'
      }
      defaultTtl: 7776000
    }
  }
}

resource workersContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'workers'
  properties: {
    resource: {
      id: 'workers'
      partitionKey: {
        paths: ['/id']
        kind: 'Hash'
      }
      defaultTtl: 86400
    }
  }
}

resource idempotencyContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'idempotency_records'
  properties: {
    resource: {
      id: 'idempotency_records'
      partitionKey: {
        paths: ['/partitionKey']
        kind: 'Hash'
      }
      defaultTtl: -1
    }
  }
}

resource leasesContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'leases'
  properties: {
    resource: {
      id: 'leases'
      partitionKey: {
        paths: ['/id']
        kind: 'Hash'
      }
      defaultTtl: -1
    }
  }
}

resource sbNamespace 'Microsoft.ServiceBus/namespaces@2022-10-01-preview' existing = {
  name: serviceBusName
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

module monitoring './modules/monitoring.bicep' = {
  name: 'compute-logs'
  params: {
    location: location
    prefix: '${prefix}-aca'
    tags: tags
  }
}

var storageConn = 'DefaultEndpointsProtocol=https;AccountName=${storageAccount.name};AccountKey=${storageAccount.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}'

module compute './modules/compute.bicep' = {
  name: 'compute'
  params: {
    location: location
    prefix: prefix
    uniqueSuffix: uniqueSuffix
    tags: tags
    logAnalyticsCustomerId: monitoring.outputs.logAnalyticsCustomerId
    logAnalyticsSharedKey: monitoring.outputs.logAnalyticsSharedKey
    appInsightsConnectionString: appInsightsConnectionString
    cosmosAccountName: cosmosAccount.name
    cosmosEndpoint: cosmosAccount.properties.documentEndpoint
    cosmosDatabaseName: cosmosDatabaseName
    storageAccountName: storageAccount.name
    storageConnectionString: storageConn
    serviceBusName: sbNamespace.name
    serviceBusNamespaceFqdn: '${sbNamespace.name}.servicebus.windows.net'
    topicName: topicName
    signalrConnectionString: signalr.listKeys().primaryConnectionString
    keyVaultName: keyVault.name
    keyVaultUri: keyVault.properties.vaultUri
    apiImage: apiImage
    webImage: webImage
    corsOrigin: corsOrigin
  }
}

output apiUrl string = compute.outputs.apiUrl
output webUrl string = compute.outputs.webUrl
output acrName string = compute.outputs.acrName
output acrLoginServer string = compute.outputs.acrLoginServer
output functionAppNames array = compute.outputs.functionAppNames
