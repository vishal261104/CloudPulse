import { CosmosClient } from '@azure/cosmos';
import { DefaultAzureCredential } from '@azure/identity';
import type {
  IBlobStorageService,
  IIdempotencyRepository,
  IJobEventRepository,
  IJobRepository,
  IQueuePublisher,
  IUserRepository,
  IWorkerRepository,
} from '@azureflow/domain';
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

  const database = await ensureCosmosDatabaseAndContainers(
    client,
    options.cosmosDatabaseName ?? 'azureflow',
  );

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
}

export function createQueuePublisher(options: CreateQueuePublisherOptions): IQueuePublisher {
  if (options.queueProvider === 'local') {
    return new LocalQueueBus();
  }
  return new AzureServiceBusPublisher({
    connectionString: options.connectionString,
    fullyQualifiedNamespace: options.fullyQualifiedNamespace,
    topicName: options.topicName,
  });
}
