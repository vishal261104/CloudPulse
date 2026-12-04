import { app, type InvocationContext } from '@azure/functions';
import type { OutboxDispatcher } from '../ops/outboxDispatcher.js';

export function registerOutboxDispatcherFunction(getDispatcher: () => Promise<OutboxDispatcher>): void {
  app.cosmosDB('outboxDispatcher', {
    connection: 'COSMOS_CONNECTION',
    databaseName: '%COSMOS_DATABASE_NAME%',
    containerName: 'jobs',
    leaseContainerName: 'leases',
    createLeaseContainerIfNotExists: true,
    handler: async (documents: unknown[], context: InvocationContext): Promise<void> => {
      const dispatcher = await getDispatcher();
      const report = await dispatcher.processBatch(documents);
      if (report.processed > 0) {
        context.log(`OutboxDispatcher processed ${report.processed} outbox item(s)`);
      }
    },
  });
}
