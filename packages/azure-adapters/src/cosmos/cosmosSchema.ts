import { createHash } from 'node:crypto';
import type { ContainerRequest, CosmosClient, Database } from '@azure/cosmos';
import { ValidationError } from '@cloudpulse/domain';

export const COSMOS_CONTAINERS = {
  USERS: 'users',
  JOBS: 'jobs',
  JOB_EXECUTION_EVENTS: 'job_execution_events',
  WORKERS: 'workers',
  IDEMPOTENCY_RECORDS: 'idempotency_records',
  LEASES: 'leases',
} as const;

const ILLEGAL_COSMOS_ID_CHARS = /[/\\?#]/;

export function assertValidCosmosId(id: string): void {
  if (!id || id.length > 255 || ILLEGAL_COSMOS_ID_CHARS.test(id)) {
    throw new ValidationError(
      `Invalid Cosmos DB document id "${id}": must be 1-255 chars and cannot contain /, \\, ?, or #`,
    );
  }
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashEmailToUserDocId(email: string): string {
  const hash = createHash('sha256').update(normalizeEmail(email)).digest('hex');
  return `usr_${hash}`;
}

export function hashSubmissionKeyToId(idempotencyKey: string): string {
  const hash = createHash('sha256').update(idempotencyKey).digest('hex');
  return `sub_${hash}`;
}

export function executionLeaseDocId(jobId: string): string {
  const id = `exec_${jobId}`;
  assertValidCosmosId(id);
  return id;
}

export const COSMOS_CONTAINER_DEFINITIONS: readonly ContainerRequest[] = [
  {
    id: COSMOS_CONTAINERS.USERS,
    partitionKey: { paths: ['/id'] },
    defaultTtl: -1,
  },
  {
    id: COSMOS_CONTAINERS.JOBS,
    partitionKey: { paths: ['/userId'] },
    defaultTtl: -1,
    indexingPolicy: {
      automatic: true,
      indexingMode: 'consistent',
      includedPaths: [{ path: '/*' }],
      excludedPaths: [
        { path: '/payload/*' },
        { path: '/error/stack/*' },
        { path: '/"_etag"/?' },
      ],
      compositeIndexes: [
        [
          { path: '/docType', order: 'ascending' },
          { path: '/userId', order: 'ascending' },
          { path: '/createdAt', order: 'descending' },
        ],
        [
          { path: '/docType', order: 'ascending' },
          { path: '/userId', order: 'ascending' },
          { path: '/status', order: 'ascending' },
          { path: '/createdAt', order: 'descending' },
        ],
        [
          { path: '/docType', order: 'ascending' },
          { path: '/status', order: 'ascending' },
          { path: '/createdAt', order: 'descending' },
        ],
        [
          { path: '/docType', order: 'ascending' },
          { path: '/jobType', order: 'ascending' },
          { path: '/createdAt', order: 'descending' },
        ],
      ],
    },
  },
  {
    id: COSMOS_CONTAINERS.JOB_EXECUTION_EVENTS,
    partitionKey: { paths: ['/jobId'] },
    defaultTtl: 7_776_000, // 90 days
  },
  {
    id: COSMOS_CONTAINERS.WORKERS,
    partitionKey: { paths: ['/id'] },
    defaultTtl: 86_400, // 24 hours
  },
  {
    id: COSMOS_CONTAINERS.IDEMPOTENCY_RECORDS,
    partitionKey: { paths: ['/partitionKey'] },
    defaultTtl: -1, // Per-item TTL enabled (60s - 7d)
  },
  {
    id: COSMOS_CONTAINERS.LEASES,
    partitionKey: { paths: ['/id'] },
    defaultTtl: -1, // Change Feed Processor checkpoint store
  },
];

export async function ensureCosmosDatabaseAndContainers(
  client: CosmosClient,
  databaseId: string,
): Promise<Database> {
  const { database } = await client.databases.createIfNotExists({ id: databaseId });
  for (const definition of COSMOS_CONTAINER_DEFINITIONS) {
    await database.containers.createIfNotExists(definition);
  }
  return database;
}
