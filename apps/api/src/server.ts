import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  createBlobStorage,
  createQueuePublisher,
  createRealtimePublisher,
  createRepositories,
  createSecretsProvider,
} from '@cloudpulse/azure-adapters';
import { createLogger, createTelemetryService } from '@cloudpulse/telemetry';
import { createApp } from './app.js';
import { loadApiEnv } from './config/env.js';

/** Resolve relative local storage paths against the monorepo root. */
function resolveLocalDataDir(configuredDir: string): string {
  if (isAbsolute(configuredDir)) return configuredDir;
  const repoRoot = resolve(import.meta.dirname, '../../..');
  return resolve(repoRoot, configuredDir);
}

/** Load root `.env` natively in Node 22+ without overwriting explicit environment variables. */
function loadRootEnvFile(): void {
  if (process.env.NODE_ENV === 'test') return;
  const envPath = resolve(import.meta.dirname, '../../../.env');
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
}

/** Hydrate missing production secrets from Azure Key Vault when SECRETS_PROVIDER=keyvault. */
async function hydrateSecretsFromProvider(): Promise<void> {
  const providerMode = process.env.SECRETS_PROVIDER === 'keyvault' ? 'keyvault' : 'env';
  if (providerMode !== 'keyvault') return;

  const secrets = createSecretsProvider({
    secretsProvider: 'keyvault',
    keyVaultUri: process.env.AZURE_KEYVAULT_URI,
  });

  const secretMappings: Array<[string, string]> = [
    ['jwt-access-secret', 'JWT_ACCESS_SECRET'],
    ['jwt-refresh-secret', 'JWT_REFRESH_SECRET'],
    ['cosmos-key', 'COSMOS_KEY'],
    ['servicebus-connection-string', 'SERVICEBUS_CONNECTION_STRING'],
    ['storage-connection-string', 'AZURE_STORAGE_CONNECTION_STRING'],
    ['signalr-connection-string', 'AZURE_SIGNALR_CONNECTION_STRING'],
    ['appinsights-connection-string', 'APPLICATIONINSIGHTS_CONNECTION_STRING'],
  ];

  for (const [kvName, envName] of secretMappings) {
    if (!process.env[envName]) {
      const val = await secrets.getSecret(kvName);
      if (val) {
        process.env[envName] = val;
      }
    }
  }
}

/** Bootstrap CloudPulse API server, providers, and graceful shutdown handlers. */
async function start(): Promise<void> {
  loadRootEnvFile();
  await hydrateSecretsFromProvider();
  const env = loadApiEnv();
  const logger = createLogger({ serviceName: 'cloudpulse-api', level: env.LOG_LEVEL });
  const telemetry = createTelemetryService(
    logger,
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING,
  );
  const localDataDir = resolveLocalDataDir(env.LOCAL_DATA_DIR);

  const repositories = await createRepositories({
    dbProvider: env.DB_PROVIDER,
    cosmosEndpoint: process.env.COSMOS_ENDPOINT,
    cosmosKey: process.env.COSMOS_KEY,
    cosmosDatabaseName: process.env.COSMOS_DATABASE_NAME,
    localPersistPath: join(localDataDir, 'db.json'),
  });

  const storage = createBlobStorage({
    storageProvider: env.STORAGE_PROVIDER,
    connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING,
    accountName: process.env.AZURE_STORAGE_ACCOUNT_NAME,
    localBlobsDir: join(localDataDir, 'blobs'),
  });

  const queuePublisher = createQueuePublisher({
    queueProvider: env.QUEUE_PROVIDER,
    connectionString: process.env.SERVICEBUS_CONNECTION_STRING,
    fullyQualifiedNamespace: process.env.SERVICEBUS_NAMESPACE,
    topicName: process.env.SERVICEBUS_TOPIC_NAME,
    localQueuePersistPath: join(localDataDir, 'queue.json'),
  });

  const realtimePublisher = createRealtimePublisher({
    realtimeProvider: env.REALTIME_PROVIDER,
    signalrConnectionString: process.env.AZURE_SIGNALR_CONNECTION_STRING,
    signalrHubName: process.env.AZURE_SIGNALR_HUB_NAME,
  });

  const app = createApp(env, {
    logger,
    telemetry,
    repositories,
    storage,
    queuePublisher,
    realtimePublisher,
  });

  const server = app.listen(env.API_PORT, () => {
    logger.info(
      {
        port: env.API_PORT,
        dbProvider: repositories.provider,
        queueProvider: env.QUEUE_PROVIDER,
        storageProvider: env.STORAGE_PROVIDER,
        realtimeProvider: env.REALTIME_PROVIDER,
        secretsProvider: env.SECRETS_PROVIDER,
      },
      'CloudPulse API server listening',
    );
  });

  let isShuttingDown = false;

  const shutdown = (signal: string): void => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    const forceTimer = setTimeout(() => {
      logger.error('Forced shutdown after drain timeout');
      process.exit(1);
    }, 15_000);
    forceTimer.unref();

    server.close(async (err) => {
      clearTimeout(forceTimer);
      await telemetry.flush();
      if (err) {
        logger.error({ err }, 'Error closing HTTP server');
        process.exit(1);
      }
      logger.info('CloudPulse API server closed cleanly');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('Fatal API startup error:', err);
  process.exit(1);
});
