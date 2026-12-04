import type { JobStatus } from './constants.js';
import { InvalidStateTransitionError } from './errors.js';

const ALLOWED_TRANSITIONS: Readonly<Record<JobStatus, ReadonlySet<JobStatus>>> = {
  QUEUED: new Set(['PROCESSING', 'CANCELLED', 'FAILED']),
  SCHEDULED: new Set(['PROCESSING', 'CANCELLED', 'FAILED']),
  PROCESSING: new Set([
    'PROCESSING', // Allowed strictly for higher-epoch crash lease takeover
    'COMPLETED',
    'RETRYING',
    'FAILED',
    'DEAD_LETTERED',
    'CANCELLED',
  ]),
  RETRYING: new Set(['PROCESSING', 'CANCELLED', 'DEAD_LETTERED']),
  FAILED: new Set(['QUEUED']),
  DEAD_LETTERED: new Set(['QUEUED']),
  COMPLETED: new Set([]),
  CANCELLED: new Set([]),
};

export interface TransitionContext {
  currentLeaseEpoch?: number;
  incomingLeaseEpoch?: number;
}

export class JobStateMachine {
  static canTransition(from: JobStatus, to: JobStatus, context?: TransitionContext): boolean {
    const allowed = ALLOWED_TRANSITIONS[from];
    if (!allowed.has(to)) {
      return false;
    }

    // PROCESSING -> PROCESSING is only valid when a new worker takes over an expired lease with a strictly higher epoch.
    if (from === 'PROCESSING' && to === 'PROCESSING') {
      if (
        context?.currentLeaseEpoch === undefined ||
        context?.incomingLeaseEpoch === undefined
      ) {
        return false;
      }
      return context.incomingLeaseEpoch > context.currentLeaseEpoch;
    }

    return true;
  }

  static assertTransition(from: JobStatus, to: JobStatus, context?: TransitionContext): void {
    if (!this.canTransition(from, to, context)) {
      const reason =
        from === 'PROCESSING' && to === 'PROCESSING'
          ? 'crash lease takeover requires incomingLeaseEpoch > currentLeaseEpoch'
          : undefined;
      throw new InvalidStateTransitionError(from, to, reason);
    }
  }
}
