import { CosmosClient } from '@azure/cosmos';
import { DefaultAzureCredential } from '@azure/identity';
import type {
  IBlobStorageService,
  IIdempotencyRepository,
  IJobEventRepository,
  IJobRepository,
  IQueuePublisher,
  IRealtimePublisher,
  ISecretsProvider,
  IUserRepository,
  IWorkerRepository,
} from '@cloudpulse/domain';
import {
  CosmosIdempotencyRepository,
  CosmosJobEventRepository,
  CosmosJobRepository,
  CosmosUserRepository,
  CosmosWorkerRepository,
} from './cosmos/cosmosRepositories.js';
import { ensureCosmosDatabaseAndContainers } from './cosmos/cosmosSchema.js';
import { LocalBlobStorageService } from './local/localBlobStorage.js';
import { LocalQueueBus } from './local/localQueue.js';
import {
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
} from './local/localStore.js';
import { AzureServiceBusPublisher } from './servicebus/azureServiceBusPublisher.js';
import { AzureBlobStorageService } from './storage/azureBlobStorage.js';
import { AzureSignalRPublisher } from './realtime/azureSignalRPublisher.js';
import { LocalRealtimePublisher } from './realtime/localRealtimePublisher.js';
import {
  AzureKeyVaultSecretsProvider,
  EnvSecretsProvider,
} from './secrets/keyVaultSecretsProvider.js';

export interface RepositorySet {
  provider: 'cosmos' | 'local';
  users: IUserRepository;
  jobs: IJobRepository;
  jobEvents: IJobEventRepository;
  workers: IWorkerRepository;
  idempotency: IIdempotencyRepository;
  localDb?: LocalStoreDatabase;
}

export interface CreateRepositoriesOptions {
  dbProvider: 'cosmos' | 'local';
  cosmosEndpoint?: string;
  cosmosKey?: string;
  cosmosDatabaseName?: string;
  localPersistPath?: string;
}

/** Instantiate Cosmos DB or local JSON repositories based on `dbProvider`. */
export async function createRepositories(
  options: CreateRepositoriesOptions,
): Promise<RepositorySet> {
  if (options.dbProvider === 'local') {
    const db = new LocalStoreDatabase(options.localPersistPath);
    return {
      provider: 'local',
      users: new LocalUserRepository(db),
      jobs: new LocalJobRepository(db),
      jobEvents: new LocalJobEventRepository(db),
      workers: new LocalWorkerRepository(db),
      idempotency: new LocalIdempotencyRepository(db),
      localDb: db,
    };
  }

  if (!options.cosmosEndpoint) {
    throw new Error('COSMOS_ENDPOINT is required when DB_PROVIDER=cosmos');
  }

  const client = options.cosmosKey
    ? new CosmosClient({ endpoint: options.cosmosEndpoint, key: options.cosmosKey })
    : new CosmosClient({
        endpoint: options.cosmosEndpoint,
        aadCredentials: new DefaultAzureCredential(),
      });

  const databaseName = options.cosmosDatabaseName ?? 'cloudpulse';
  const database = options.cosmosKey
    ? await ensureCosmosDatabaseAndContainers(client, databaseName)
    : client.database(databaseName);

  return {
    provider: 'cosmos',
    users: new CosmosUserRepository(database),
    jobs: new CosmosJobRepository(database),
    jobEvents: new CosmosJobEventRepository(database),
    workers: new CosmosWorkerRepository(database),
    idempotency: new CosmosIdempotencyRepository(database),
  };
}

export interface CreateBlobStorageOptions {
  storageProvider: 'azure' | 'local';
  connectionString?: string;
  accountName?: string;
  localBlobsDir?: string;
}

/** Instantiate Azure Blob Storage or local filesystem storage based on `storageProvider`. */
export function createBlobStorage(options: CreateBlobStorageOptions): IBlobStorageService {
  if (options.storageProvider === 'local') {
    return new LocalBlobStorageService(options.localBlobsDir);
  }
  return new AzureBlobStorageService({
    connectionString: options.connectionString,
    accountName: options.accountName,
  });
}

export interface CreateQueuePublisherOptions {
  queueProvider: 'servicebus' | 'local';
  connectionString?: string;
  fullyQualifiedNamespace?: string;
  topicName?: string;
  localQueuePersistPath?: string;
}

/** Instantiate Azure Service Bus or local priority queue publisher based on `queueProvider`. */
export function createQueuePublisher(options: CreateQueuePublisherOptions): IQueuePublisher {
  if (options.queueProvider === 'local') {
    return new LocalQueueBus({ persistFilePath: options.localQueuePersistPath });
  }
  return new AzureServiceBusPublisher({
    connectionString: options.connectionString,
    fullyQualifiedNamespace: options.fullyQualifiedNamespace,
    topicName: options.topicName,
  });
}

export interface CreateRealtimePublisherOptions {
  realtimeProvider: 'signalr' | 'local';
  signalrConnectionString?: string;
  signalrHubName?: string;
  localBridgeEndpointUrl?: string;
}

/** Instantiate Azure SignalR Serverless or local EventEmitter/HTTP bridge publisher. */
export function createRealtimePublisher(
  options: CreateRealtimePublisherOptions,
): IRealtimePublisher {
  if (options.realtimeProvider === 'local') {
    return new LocalRealtimePublisher({ bridgeEndpointUrl: options.localBridgeEndpointUrl });
  }
  return new AzureSignalRPublisher({
    connectionString: options.signalrConnectionString,
    hubName: options.signalrHubName,
  });
}

export interface CreateSecretsProviderOptions {
  secretsProvider: 'keyvault' | 'env';
  keyVaultUri?: string;
}

/** Instantiate Azure Key Vault or environment-variable secrets provider. */
export function createSecretsProvider(options: CreateSecretsProviderOptions): ISecretsProvider {
  if (options.secretsProvider === 'keyvault') {
    return new AzureKeyVaultSecretsProvider({ vaultUri: options.keyVaultUri ?? '' });
  }
  return new EnvSecretsProvider();
}
