import { describe, expect, it } from 'vitest';
import {
  InvalidStateTransitionError,
  JobStateMachine,
  PermanentError,
  TransientError,
  calculateBackoffMs,
} from '../src/index.js';

describe('JobStateMachine', () => {
  it('allows standard lifecycle transitions', () => {
    expect(JobStateMachine.canTransition('QUEUED', 'PROCESSING')).toBe(true);
    expect(JobStateMachine.canTransition('SCHEDULED', 'CANCELLED')).toBe(true);
    expect(JobStateMachine.canTransition('PROCESSING', 'COMPLETED')).toBe(true);
    expect(JobStateMachine.canTransition('PROCESSING', 'RETRYING')).toBe(true);
    expect(JobStateMachine.canTransition('RETRYING', 'PROCESSING')).toBe(true);
    expect(JobStateMachine.canTransition('FAILED', 'QUEUED')).toBe(true);
    expect(JobStateMachine.canTransition('DEAD_LETTERED', 'QUEUED')).toBe(true);
  });

  it('rejects transitions out of terminal states', () => {
    expect(() => JobStateMachine.assertTransition('COMPLETED', 'QUEUED')).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => JobStateMachine.assertTransition('CANCELLED', 'PROCESSING')).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('requires strictly higher leaseEpoch for PROCESSING -> PROCESSING crash takeover', () => {
    expect(JobStateMachine.canTransition('PROCESSING', 'PROCESSING')).toBe(false);
    expect(
      JobStateMachine.canTransition('PROCESSING', 'PROCESSING', {
        currentLeaseEpoch: 1,
        incomingLeaseEpoch: 1,
      }),
    ).toBe(false);
    expect(
      JobStateMachine.canTransition('PROCESSING', 'PROCESSING', {
        currentLeaseEpoch: 1,
        incomingLeaseEpoch: 2,
      }),
    ).toBe(true);
  });
});

describe('calculateBackoffMs', () => {
  it('computes bounded jittered exponential backoff', () => {
    const minJitter = calculateBackoffMs({
      attempt: 0,
      baseDelayMs: 2000,
      maxDelayMs: 60000,
      randomFn: () => 0,
    });
    const maxJitter = calculateBackoffMs({
      attempt: 0,
      baseDelayMs: 2000,
      maxDelayMs: 60000,
      randomFn: () => 1,
    });
    expect(minJitter).toBe(1000);
    expect(maxJitter).toBe(2000);

    const capped = calculateBackoffMs({
      attempt: 10,
      baseDelayMs: 2000,
      maxDelayMs: 60000,
      randomFn: () => 1,
    });
    expect(capped).toBe(60000);
  });
});

describe('Error taxonomy', () => {
  it('distinguishes retryable TransientError from PermanentError', () => {
    const transient = new TransientError('Cosmos 429');
    const permanent = new PermanentError('Corrupt PDF header');
    expect(transient.retryable).toBe(true);
    expect(permanent.retryable).toBe(false);
  });
});
