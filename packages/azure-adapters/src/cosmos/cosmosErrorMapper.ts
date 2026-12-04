import { ConflictError, NotFoundError, TransientError } from '@cloudpulse/domain';

interface CosmosLikeError {
  code?: number | string;
  statusCode?: number;
  message?: string;
}

export function getCosmosStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as CosmosLikeError;
  if (typeof e.statusCode === 'number') return e.statusCode;
  if (typeof e.code === 'number') return e.code;
  return undefined;
}

export function mapCosmosError(err: unknown, contextMessage: string): never {
  const status = getCosmosStatusCode(err);
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (status === 404) {
    throw new NotFoundError(`${contextMessage}: resource not found`);
  }
  if (status === 409) {
    throw new ConflictError(`${contextMessage}: resource already exists`, {
      reason: 'COSMOS_CONFLICT',
    });
  }
  if (status === 412) {
    throw new ConflictError(`${contextMessage}: optimistic concurrency ETag mismatch`, {
      reason: 'ETAG_CONFLICT',
    });
  }
  if (status === 429 || status === 503 || status === 408 || status === 500) {
    throw new TransientError(
      `${contextMessage}: transient Cosmos DB error (${status})`,
      'COSMOS_TRANSIENT',
      { status },
      err,
    );
  }

  const codeStr = err && typeof err === 'object' ? String((err as CosmosLikeError).code ?? '') : '';
  if (codeStr === 'ECONNRESET' || codeStr === 'ETIMEDOUT' || codeStr === 'ECONNREFUSED') {
    throw new TransientError(
      `${contextMessage}: network error (${codeStr})`,
      'COSMOS_NETWORK',
      { code: codeStr },
      err,
    );
  }

  throw new TransientError(`${contextMessage}: ${rawMessage}`, 'COSMOS_UNKNOWN', { status }, err);
}
