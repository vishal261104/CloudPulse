param location string
param prefix string
param uniqueSuffix string
param tags object

@secure()
param jwtAccessSecret string = ''

@secure()
param jwtRefreshSecret string = ''

var signalrName = '${prefix}-sig-${uniqueSuffix}'
var keyVaultName = toLower(take('${prefix}-kv-${uniqueSuffix}', 24))

resource signalr 'Microsoft.SignalRService/signalR@2024-03-01' = {
  name: signalrName
  location: location
  tags: tags
  sku: {
    name: 'Free_F1'
    tier: 'Free'
    capacity: 1
  }
  kind: 'SignalR'
  properties: {
    features: [
      {
        flag: 'ServiceMode'
        value: 'Serverless'
      }
    ]
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
  }
}

resource kvJwtAccessSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = if (!empty(jwtAccessSecret)) {
  parent: keyVault
  name: 'jwt-access-secret'
  properties: {
    value: jwtAccessSecret
  }
}

resource kvJwtRefreshSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = if (!empty(jwtRefreshSecret)) {
  parent: keyVault
  name: 'jwt-refresh-secret'
  properties: {
    value: jwtRefreshSecret
  }
}

output signalrId string = signalr.id
output signalrName string = signalr.name
output signalrConnectionString string = signalr.listKeys().primaryConnectionString
output keyVaultId string = keyVault.id
output keyVaultName string = keyVault.name
output keyVaultUri string = keyVault.properties.vaultUri
