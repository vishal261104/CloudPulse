import { join } from 'node:path';
import {
  createBlobStorage,
  createQueuePublisher,
  createRepositories,
} from '@azureflow/azure-adapters';
import { createLogger, StructuredTelemetryService } from '@azureflow/telemetry';
import { createApp } from './app.js';
import { loadApiEnv } from './config/env.js';

async function start(): Promise<void> {
  const env = loadApiEnv();
  const logger = createLogger({ serviceName: 'azureflow-api', level: env.LOG_LEVEL });
  const telemetry = new StructuredTelemetryService(logger);

  const repositories = await createRepositories({
    dbProvider: env.DB_PROVIDER,
    cosmosEndpoint: process.env.COSMOS_ENDPOINT,
    cosmosKey: process.env.COSMOS_KEY,
    cosmosDatabaseName: process.env.COSMOS_DATABASE_NAME,
    localPersistPath: join(env.LOCAL_DATA_DIR, 'db.json'),
  });

  const storage = createBlobStorage({
    storageProvider: env.STORAGE_PROVIDER,
    connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING,
    accountName: process.env.AZURE_STORAGE_ACCOUNT_NAME,
    localBlobsDir: join(env.LOCAL_DATA_DIR, 'blobs'),
  });

  const queuePublisher = createQueuePublisher({
    queueProvider: env.QUEUE_PROVIDER,
    connectionString: process.env.SERVICEBUS_CONNECTION_STRING,
    fullyQualifiedNamespace: process.env.SERVICEBUS_NAMESPACE,
    topicName: process.env.SERVICEBUS_TOPIC_NAME,
  });

  const app = createApp(env, { logger, telemetry, repositories, storage, queuePublisher });

  const server = app.listen(env.API_PORT, () => {
    logger.info(
      {
        port: env.API_PORT,
        dbProvider: repositories.provider,
        queueProvider: env.QUEUE_PROVIDER,
        storageProvider: env.STORAGE_PROVIDER,
        realtimeProvider: env.REALTIME_PROVIDER,
      },
      'AzureFlow API server listening',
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
      logger.info('AzureFlow API server closed cleanly');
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
