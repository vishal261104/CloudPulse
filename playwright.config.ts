import { defineConfig } from '@playwright/test';

const e2eDataDir = '.local-data-e2e';
const e2eApiPort = '4099';
const e2eWebPort = '5179';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 45_000,
  use: {
    baseURL: `http://127.0.0.1:${e2eWebPort}`,
    trace: 'on-first-retry',
  },
  webServer: [
    {
      command: 'npx tsx --conditions=development apps/api/src/server.ts',
      url: `http://127.0.0.1:${e2eApiPort}/health`,
      reuseExistingServer: false,
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        API_PORT: e2eApiPort,
        CORS_ORIGIN: `http://127.0.0.1:${e2eWebPort},http://localhost:${e2eWebPort}`,
        DB_PROVIDER: 'local',
        QUEUE_PROVIDER: 'local',
        STORAGE_PROVIDER: 'local',
        REALTIME_PROVIDER: 'local',
        SECRETS_PROVIDER: 'env',
        LOCAL_DATA_DIR: e2eDataDir,
      },
    },
    {
      command: 'npx tsx --conditions=development apps/worker/src/localDevRunner.ts',
      reuseExistingServer: false,
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        WORKER_PROFILE: 'all',
        DB_PROVIDER: 'local',
        QUEUE_PROVIDER: 'local',
        STORAGE_PROVIDER: 'local',
        REALTIME_PROVIDER: 'local',
        LOCAL_DATA_DIR: e2eDataDir,
        API_PORT: e2eApiPort,
      },
    },
    {
      command: `npm run dev --workspace=@cloudpulse/web -- --host 127.0.0.1 --port ${e2eWebPort}`,
      url: `http://127.0.0.1:${e2eWebPort}`,
      reuseExistingServer: false,
      env: {
        VITE_API_BASE_URL: `http://127.0.0.1:${e2eApiPort}/api/v1`,
        VITE_REALTIME_PROVIDER: 'local',
      },
    },
  ],
});
