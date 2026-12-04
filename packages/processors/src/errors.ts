export class JobCancelledError extends Error {
  constructor(message = 'Job cancelled cooperatively during execution') {
    super(message);
    this.name = 'JobCancelledError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class LeaseFencedError extends Error {
  constructor(message = 'Worker execution fenced out by newer leaseEpoch') {
    super(message);
    this.name = 'LeaseFencedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export async function checkCancellationOrAbort(ctx: {
  signal: AbortSignal;
  isCancellationRequested: () => Promise<boolean>;
}): Promise<void> {
  if (ctx.signal.aborted) {
    throw new LeaseFencedError();
  }
  if (await ctx.isCancellationRequested()) {
    throw new JobCancelledError();
  }
}
