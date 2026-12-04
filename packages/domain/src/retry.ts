export interface BackoffOptions {
  attempt: number; // 0-indexed retry count
  baseDelayMs?: number;
  maxDelayMs?: number;
  randomFn?: () => number;
}

/**
 * Computes exponential backoff with bounded jitter in [0.5 * cap, 1.0 * cap]
 * to prevent thundering-herd retry storms while guaranteeing a minimum delay floor.
 */
export function calculateBackoffMs(options: BackoffOptions): number {
  const attempt = Math.max(0, Math.floor(options.attempt));
  const baseDelayMs = options.baseDelayMs ?? 2000;
  const maxDelayMs = options.maxDelayMs ?? 60000;
  const rand = options.randomFn ?? Math.random;

  const exponential = baseDelayMs * Math.pow(2, attempt);
  const capped = Math.min(maxDelayMs, exponential);
  const jitterMultiplier = 0.5 + 0.5 * Math.min(1, Math.max(0, rand()));
  return Math.round(capped * jitterMultiplier);
}
