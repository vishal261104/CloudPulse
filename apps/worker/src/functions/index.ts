import {
  createOpsRuntime,
  createWorkerRuntime,
  loadWorkerEnv,
} from '../index.js';
import { registerWorkerSignalHandlers } from '../runtime/gracefulShutdown.js';
import { registerDlqMonitorFunctions } from './dlqMonitorFunction.js';
import { registerOutboxDispatcherFunction } from './outboxDispatcherFunction.js';
import { registerPriorityWorkerFunctions } from './priorityWorkerFunction.js';

const env = loadWorkerEnv();

let opsPromise: ReturnType<typeof createOpsRuntime> | null = null;
let workerPromise: ReturnType<typeof createWorkerRuntime> | null = null;

function getOpsRuntime() {
  if (!opsPromise) {
    opsPromise = createOpsRuntime(env);
  }
  return opsPromise;
}

function getWorkerRuntime() {
  if (!workerPromise) {
    workerPromise = createWorkerRuntime(env).then((rt) => {
      rt.heartbeat.start();
      registerWorkerSignalHandlers({
        heartbeat: rt.heartbeat,
        telemetry: rt.telemetry,
        logger: rt.logger,
      });
      return rt;
    });
  }
  return workerPromise;
}

if (env.WORKER_PROFILE === 'ops' || env.WORKER_PROFILE === 'all') {
  registerOutboxDispatcherFunction(async () => (await getOpsRuntime()).outboxDispatcher);
  registerDlqMonitorFunctions(async () => (await getOpsRuntime()).dlqMonitor);
}

if (
  env.WORKER_PROFILE === 'high' ||
  env.WORKER_PROFILE === 'normal' ||
  env.WORKER_PROFILE === 'low' ||
  env.WORKER_PROFILE === 'all'
) {
  registerPriorityWorkerFunctions(
    env.WORKER_PROFILE,
    async () => (await getWorkerRuntime()).workerRunner,
  );
}
