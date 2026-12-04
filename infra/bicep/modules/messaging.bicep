param location string
param prefix string
param uniqueSuffix string
param tags object

var sbNamespaceName = '${prefix}-sb-${uniqueSuffix}'

resource sbNamespace 'Microsoft.ServiceBus/namespaces@2022-10-01-preview' = {
  name: sbNamespaceName
  location: location
  tags: tags
  sku: {
    name: 'Standard'
    tier: 'Standard'
  }
  properties: {
    minimumTlsVersion: '1.2'
  }
}

resource topic 'Microsoft.ServiceBus/namespaces/topics@2022-10-01-preview' = {
  parent: sbNamespace
  name: 'jobs-dispatch'
  properties: {
    requiresDuplicateDetection: true
    duplicateDetectionHistoryTimeWindow: 'PT10M'
    enableBatchedOperations: true
    defaultMessageTimeToLive: 'P14D'
  }
}

var subscriptions = [
  { name: 'sub-high', filter: 'priority = \'HIGH\'' }
  { name: 'sub-normal', filter: 'priority = \'NORMAL\'' }
  { name: 'sub-low', filter: 'priority = \'LOW\'' }
]

resource subs 'Microsoft.ServiceBus/namespaces/topics/subscriptions@2022-10-01-preview' = [
  for s in subscriptions: {
    parent: topic
    name: s.name
    properties: {
      lockDuration: 'PT1M'
      maxDeliveryCount: 5
      deadLetteringOnMessageExpiration: true
      deadLetteringOnFilterEvaluationExceptions: true
      enableBatchedOperations: true
    }
  }
]

resource rules 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules@2022-10-01-preview' = [
  for (s, i) in subscriptions: {
    parent: subs[i]
    name: 'priority-filter'
    properties: {
      filterType: 'SqlFilter'
      sqlFilter: {
        sqlExpression: s.filter
      }
    }
  }
]

output serviceBusId string = sbNamespace.id
output serviceBusName string = sbNamespace.name
output serviceBusNamespaceFqdn string = '${sbNamespace.name}.servicebus.windows.net'
output topicName string = topic.name
