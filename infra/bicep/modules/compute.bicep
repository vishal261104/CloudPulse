param location string
param prefix string
param uniqueSuffix string
param tags object

param logAnalyticsCustomerId string
@secure()
param logAnalyticsSharedKey string
@secure()
param appInsightsConnectionString string

param cosmosAccountName string
param cosmosEndpoint string
param cosmosDatabaseName string
param storageAccountName string
param storageConnectionString string
param serviceBusName string
param serviceBusNamespaceFqdn string
param topicName string
param signalrConnectionString string
param keyVaultName string
param keyVaultUri string

param apiImage string
param webImage string
param corsOrigin string

// Existing data/infra resources for Managed Identity RBAC scoping
resource cosmosAccount 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' existing = {
  name: cosmosAccountName
}

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

resource sbNamespace 'Microsoft.ServiceBus/namespaces@2022-10-01-preview' existing = {
  name: serviceBusName
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

var acrPullRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '7f951dda-4ed3-4680-a7ca-43fe172d538d'
)
var kvSecretsUserRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '4633458b-17de-408a-b874-0445c86b69e6'
)
var sbDataOwnerRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '090c5cfd-751d-490a-894a-3ce6f1109419'
)
var blobContributorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
)
var cosmosDataContributorRoleDefId = resourceId(
  'Microsoft.DocumentDB/databaseAccounts/sqlRoleDefinitions',
  cosmosAccountName,
  '00000000-0000-0000-0000-000000000002'
)

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: toLower(take('${replace(prefix, '-', '')}acr${uniqueSuffix}', 50))
  location: location
  tags: tags
  sku: {
    name: 'Basic'
  }
  properties: {
    adminUserEnabled: true
  }
}

resource acaEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${prefix}-aca-env'
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalyticsCustomerId
        sharedKey: logAnalyticsSharedKey
      }
    }
  }
}

resource apiApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${prefix}-api'
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 4000
        transport: 'http'
      }
      secrets: [
        {
          name: 'acr-password'
          value: acr.listCredentials().passwords[0].value
        }
      ]
      registries: [
        {
          server: acr.properties.loginServer
          username: acr.listCredentials().username
          passwordSecretRef: 'acr-password'
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'api'
          image: apiImage
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            { name: 'NODE_ENV', value: 'production' }
            { name: 'API_PORT', value: '4000' }
            { name: 'CORS_ORIGIN', value: corsOrigin }
            { name: 'COOKIE_SECURE', value: 'true' }
            { name: 'DB_PROVIDER', value: 'cosmos' }
            { name: 'QUEUE_PROVIDER', value: 'servicebus' }
            { name: 'STORAGE_PROVIDER', value: 'azure' }
            { name: 'REALTIME_PROVIDER', value: 'signalr' }
            { name: 'SECRETS_PROVIDER', value: 'keyvault' }
            { name: 'COSMOS_ENDPOINT', value: cosmosEndpoint }
            { name: 'COSMOS_DATABASE_NAME', value: cosmosDatabaseName }
            { name: 'SERVICEBUS_NAMESPACE', value: serviceBusNamespaceFqdn }
            { name: 'SERVICEBUS_TOPIC_NAME', value: topicName }
            { name: 'AZURE_STORAGE_ACCOUNT_NAME', value: storageAccountName }
            { name: 'AZURE_KEYVAULT_URI', value: keyVaultUri }
            { name: 'AZURE_SIGNALR_CONNECTION_STRING', value: signalrConnectionString }
            { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsightsConnectionString }
          ]
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 5
      }
    }
  }
}

resource webApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${prefix}-web'
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 8080
        transport: 'http'
      }
      secrets: [
        {
          name: 'acr-password'
          value: acr.listCredentials().passwords[0].value
        }
      ]
      registries: [
        {
          server: acr.properties.loginServer
          username: acr.listCredentials().username
          passwordSecretRef: 'acr-password'
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'web'
          image: webImage
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 3
      }
    }
  }
}

// Consumption plan (Y1) for Azure Functions workers & platform ops
resource functionsPlan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: '${prefix}-func-plan'
  location: location
  tags: tags
  sku: {
    name: 'Y1'
    tier: 'Dynamic'
  }
  kind: 'linux'
  properties: {
    reserved: true
  }
}

var functionProfiles = [
  'ops'
  'high'
  'normal'
  'low'
]

resource functionApps 'Microsoft.Web/sites@2023-12-01' = [
  for profile in functionProfiles: {
    name: '${prefix}-func-${profile}-${uniqueSuffix}'
    location: location
    tags: tags
    kind: 'functionapp,linux'
    identity: {
      type: 'SystemAssigned'
    }
    properties: {
      serverFarmId: functionsPlan.id
      httpsOnly: true
      siteConfig: {
        linuxFxVersion: 'NODE|22'
        appSettings: [
          { name: 'AzureWebJobsStorage', value: storageConnectionString }
          { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
          { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
          { name: 'WEBSITE_NODE_DEFAULT_VERSION', value: '~22' }
          { name: 'AzureWebJobsFeatureFlags', value: 'EnableWorkerIndexing' }
          { name: 'WORKER_PROFILE', value: profile }
          { name: 'DB_PROVIDER', value: 'cosmos' }
          { name: 'QUEUE_PROVIDER', value: 'servicebus' }
          { name: 'STORAGE_PROVIDER', value: 'azure' }
          { name: 'REALTIME_PROVIDER', value: 'signalr' }
          { name: 'COSMOS_ENDPOINT', value: cosmosEndpoint }
          { name: 'COSMOS_DATABASE_NAME', value: cosmosDatabaseName }
          { name: 'COSMOS_CONNECTION__accountEndpoint', value: cosmosEndpoint }
          { name: 'SERVICEBUS_NAMESPACE', value: serviceBusNamespaceFqdn }
          { name: 'SERVICEBUS_TOPIC_NAME', value: topicName }
          { name: 'ServiceBusConnection__fullyQualifiedNamespace', value: serviceBusNamespaceFqdn }
          { name: 'AZURE_STORAGE_ACCOUNT_NAME', value: storageAccountName }
          { name: 'AZURE_KEYVAULT_URI', value: keyVaultUri }
          { name: 'AZURE_SIGNALR_CONNECTION_STRING', value: signalrConnectionString }
          { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsightsConnectionString }
        ]
      }
    }
  }
]

// --- Managed Identity RBAC Assignments ---

resource apiAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, apiApp.id, acrPullRoleId)
  scope: acr
  properties: {
    principalId: apiApp.identity.principalId
    roleDefinitionId: acrPullRoleId
    principalType: 'ServicePrincipal'
  }
}

resource webAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, webApp.id, acrPullRoleId)
  scope: acr
  properties: {
    principalId: webApp.identity.principalId
    roleDefinitionId: acrPullRoleId
    principalType: 'ServicePrincipal'
  }
}

resource apiKvRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, apiApp.id, kvSecretsUserRoleId)
  scope: keyVault
  properties: {
    principalId: apiApp.identity.principalId
    roleDefinitionId: kvSecretsUserRoleId
    principalType: 'ServicePrincipal'
  }
}

resource apiSbRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(sbNamespace.id, apiApp.id, sbDataOwnerRoleId)
  scope: sbNamespace
  properties: {
    principalId: apiApp.identity.principalId
    roleDefinitionId: sbDataOwnerRoleId
    principalType: 'ServicePrincipal'
  }
}

resource apiBlobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, apiApp.id, blobContributorRoleId)
  scope: storageAccount
  properties: {
    principalId: apiApp.identity.principalId
    roleDefinitionId: blobContributorRoleId
    principalType: 'ServicePrincipal'
  }
}

resource apiCosmosRole 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = {
  parent: cosmosAccount
  name: guid(cosmosAccount.id, apiApp.id, cosmosDataContributorRoleDefId)
  properties: {
    principalId: apiApp.identity.principalId
    roleDefinitionId: cosmosDataContributorRoleDefId
    scope: cosmosAccount.id
  }
}

resource funcKvRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (profile, i) in functionProfiles: {
    name: guid(keyVault.id, functionApps[i].id, kvSecretsUserRoleId)
    scope: keyVault
    properties: {
      principalId: functionApps[i].identity.principalId
      roleDefinitionId: kvSecretsUserRoleId
      principalType: 'ServicePrincipal'
    }
  }
]

resource funcSbRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (profile, i) in functionProfiles: {
    name: guid(sbNamespace.id, functionApps[i].id, sbDataOwnerRoleId)
    scope: sbNamespace
    properties: {
      principalId: functionApps[i].identity.principalId
      roleDefinitionId: sbDataOwnerRoleId
      principalType: 'ServicePrincipal'
    }
  }
]

resource funcBlobRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (profile, i) in functionProfiles: {
    name: guid(storageAccount.id, functionApps[i].id, blobContributorRoleId)
    scope: storageAccount
    properties: {
      principalId: functionApps[i].identity.principalId
      roleDefinitionId: blobContributorRoleId
      principalType: 'ServicePrincipal'
    }
  }
]

resource funcCosmosRoles 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = [
  for (profile, i) in functionProfiles: {
    parent: cosmosAccount
    name: guid(cosmosAccount.id, functionApps[i].id, cosmosDataContributorRoleDefId)
    properties: {
      principalId: functionApps[i].identity.principalId
      roleDefinitionId: cosmosDataContributorRoleDefId
      scope: cosmosAccount.id
    }
  }
]

output acrName string = acr.name
output acrLoginServer string = acr.properties.loginServer
output apiAppName string = apiApp.name
output webAppName string = webApp.name
output apiUrl string = 'https://${apiApp.properties.configuration.ingress.fqdn}'
output webUrl string = 'https://${webApp.properties.configuration.ingress.fqdn}'
output apiPrincipalId string = apiApp.identity.principalId
output functionAppNames array = [for (p, i) in functionProfiles: functionApps[i].name]
