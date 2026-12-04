export class AppError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    options: {
      code: string;
      statusCode: number;
      retryable?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = this.constructor.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, { code: 'VALIDATION_ERROR', statusCode: 400, retryable: false, details });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, { code: 'UNAUTHORIZED', statusCode: 401, retryable: false });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Insufficient permissions') {
    super(message, { code: 'FORBIDDEN', statusCode: 403, retryable: false });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, { code: 'NOT_FOUND', statusCode: 404, retryable: false });
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, { code: 'CONFLICT', statusCode: 409, retryable: false, details });
  }
}

export class RateLimitError extends AppError {
  constructor(message = 'Rate limit or queue backpressure threshold exceeded') {
    super(message, { code: 'RATE_LIMIT_EXCEEDED', statusCode: 429, retryable: true });
  }
}

export class InvalidStateTransitionError extends AppError {
  constructor(from: string, to: string, reason?: string) {
    super(
      reason
        ? `Invalid job state transition from ${from} to ${to}: ${reason}`
        : `Invalid job state transition from ${from} to ${to}`,
      {
        code: 'INVALID_STATE_TRANSITION',
        statusCode: 409,
        retryable: false,
        details: { from, to },
      },
    );
  }
}

export class TransientError extends AppError {
  constructor(message: string, code = 'TRANSIENT_FAILURE', details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code, statusCode: 503, retryable: true, details, cause });
  }
}

export class PermanentError extends AppError {
  constructor(message: string, code = 'PERMANENT_FAILURE', details?: Record<string, unknown>, cause?: unknown) {
    super(message, { code, statusCode: 422, retryable: false, details, cause });
  }
}
