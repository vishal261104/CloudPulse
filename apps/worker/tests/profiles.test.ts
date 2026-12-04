import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkerEnv } from '../src/index.js';

function parseHmsToSeconds(hms: string): number {
  const parts = hms.split(':').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(`Invalid duration format: ${hms}`);
  }
  return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
}

describe('Worker host profiles & environment', () => {
  it('validates default worker env', () => {
    const env = loadWorkerEnv({});
    expect(env.WORKER_PROFILE).toBe('all');
    expect(env.WORKER_LEASE_DURATION_MS).toBe(90_000);
  });

  it.each(['host.ops.json', 'host.high.json', 'host.normal.json', 'host.low.json'])(
    '%s enforces functionTimeout >= maxAutoLockRenewalDuration and manual message settlement',
    (filename) => {
      const raw = readFileSync(resolve(import.meta.dirname, '../src/profiles', filename), 'utf8');
      const cfg = JSON.parse(raw);
      const fnTimeoutSec = parseHmsToSeconds(cfg.functionTimeout);
      const lockRenewalSec = parseHmsToSeconds(cfg.extensions.serviceBus.maxAutoLockRenewalDuration);

      expect(fnTimeoutSec).toBeGreaterThanOrEqual(lockRenewalSec);
      expect(cfg.extensions.serviceBus.autoCompleteMessages).toBe(false);
      expect(cfg.extensions.serviceBus.prefetchCount).toBe(0);
    },
  );
});
