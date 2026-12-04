import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  createBlobStorage,
  createQueuePublisher,
  createRealtimePublisher,
  createRepositories,
} from '@cloudpulse/azure-adapters';
import { createDefaultProcessorRegistry } from '@cloudpulse/processors';
import { createLogger, createTelemetryService } from '@cloudpulse/telemetry';
import { DlqMonitorService } from './ops/dlqMonitor.js';
import { OutboxDispatcher } from './ops/outboxDispatcher.js';
import { HeartbeatService } from './runtime/heartbeatService.js';
import { WorkerRunner } from './runtime/workerRunner.js';

export * from './ops/outboxDispatcher.js';
export * from './ops/dlqMonitor.js';
export * from './runtime/leaseFenceManager.js';
export * from './runtime/workerRunner.js';
export * from './runtime/heartbeatService.js';

const workerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_PROFILE: z.enum(['ops', 'high', 'normal', 'low', 'all']).default('all'),
  DB_PROVIDER: z.enum(['cosmos', 'local']).default('local'),
  QUEUE_PROVIDER: z.enum(['servicebus', 'local']).default('local'),
  STORAGE_PROVIDER: z.enum(['azure', 'local']).default('local'),
  REALTIME_PROVIDER: z.enum(['signalr', 'local']).default('local'),
  LOCAL_DATA_DIR: z.string().default('.local-data'),
  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  WORKER_LEASE_DURATION_MS: z.coerce.number().int().positive().default(90_000),
  WORKER_RETRY_BASE_DELAY_MS: z.coerce.number().int().positive().default(2_000),
  WORKER_RETRY_MAX_DELAY_MS: z.coerce.number().int().positive().default(60_000),
});

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function loadWorkerEnv(raw: Record<string, string | undefined> = process.env): WorkerEnv {
  const parsed = workerEnvSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid worker environment configuration: ${parsed.error.message}`);
  }
  return parsed.data;
}

function resolveLocalDataDir(configuredDir: string): string {
  if (isAbsolute(configuredDir)) return configuredDir;
  const repoRoot = resolve(import.meta.dirname, '../../..');
  return resolve(repoRoot, configuredDir);
}

export async function createOpsRuntime(env: WorkerEnv) {
  const logger = createLogger({
    serviceName: `cloudpulse-worker-${env.WORKER_PROFILE}`,
    level: env.LOG_LEVEL,
  });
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

  const queuePublisher = createQueuePublisher({
    queueProvider: env.QUEUE_PROVIDER,
    connectionString: process.env.SERVICEBUS_CONNECTION_STRING,
    fullyQualifiedNamespace: process.env.SERVICEBUS_NAMESPACE,
    topicName: process.env.SERVICEBUS_TOPIC_NAME,
    localQueuePersistPath: join(localDataDir, 'queue.json'),
  });

  const apiPort = process.env.API_PORT ?? '4000';
  const realtimePublisher = createRealtimePublisher({
    realtimeProvider: env.REALTIME_PROVIDER,
    signalrConnectionString: process.env.AZURE_SIGNALR_CONNECTION_STRING,
    signalrHubName: process.env.AZURE_SIGNALR_HUB_NAME,
    localBridgeEndpointUrl:
      process.env.API_INTERNAL_REALTIME_URL ??
      `http://localhost:${apiPort}/api/v1/realtime/local-emit`,
  });

  const outboxDispatcher = new OutboxDispatcher({
    jobs: repositories.jobs,
    jobEvents: repositories.jobEvents,
    queuePublisher,
    telemetry,
    logger,
  });

  const dlqMonitor = new DlqMonitorService({
    jobs: repositories.jobs,
    jobEvents: repositories.jobEvents,
    telemetry,
    logger,
    realtimePublisher,
  });

  return {
    logger,
    telemetry,
    repositories,
    queuePublisher,
    realtimePublisher,
    outboxDispatcher,
    dlqMonitor,
  };
}

export async function createWorkerRuntime(env: WorkerEnv) {
  const ops = await createOpsRuntime(env);
  const localDataDir = resolveLocalDataDir(env.LOCAL_DATA_DIR);
  const storage = createBlobStorage({
    storageProvider: env.STORAGE_PROVIDER,
    connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING,
    accountName: process.env.AZURE_STORAGE_ACCOUNT_NAME,
    localBlobsDir: join(localDataDir, 'blobs'),
  });

  const processorRegistry = createDefaultProcessorRegistry();
  const workerId = `worker_${env.WORKER_PROFILE}_${randomUUID().slice(0, 8)}`;
  const concurrencyLimit =
    env.WORKER_PROFILE === 'high' ? 8 : env.WORKER_PROFILE === 'low' ? 2 : 4;

  const heartbeat = new HeartbeatService(ops.repositories.workers, {
    workerId,
    profile: env.WORKER_PROFILE,
    concurrencyLimit,
    supportedJobTypes: processorRegistry.listSupportedJobTypes(),
    intervalMs: env.WORKER_HEARTBEAT_INTERVAL_MS,
  });

  const workerRunner = new WorkerRunner({
    jobs: ops.repositories.jobs,
    jobEvents: ops.repositories.jobEvents,
    idempotency: ops.repositories.idempotency,
    storage,
    queuePublisher: ops.queuePublisher,
    realtimePublisher: ops.realtimePublisher,
    processorRegistry,
    telemetry: ops.telemetry,
    logger: ops.logger,
    heartbeat,
    workerId,
    leaseDurationMs: env.WORKER_LEASE_DURATION_MS,
    retryBaseDelayMs: env.WORKER_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: env.WORKER_RETRY_MAX_DELAY_MS,
  });

  return {
    ...ops,
    storage,
    processorRegistry,
    workerId,
    heartbeat,
    workerRunner,
  };
}
