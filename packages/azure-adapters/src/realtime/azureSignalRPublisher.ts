import { createHmac } from 'node:crypto';
import type { IRealtimePublisher, JobStatusNotification } from '@cloudpulse/domain';

export interface AzureSignalROptions {
  connectionString?: string;
  hubName?: string;
}

export interface SignalRNegotiateResult {
  url: string;
  accessToken: string;
}

interface ParsedConnectionString {
  endpoint: string;
  accessKey: string;
}

function parseSignalRConnectionString(connectionString: string): ParsedConnectionString {
  const parts = new Map<string, string>();
  for (const segment of connectionString.split(';')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex > 0) {
      const key = segment.slice(0, eqIndex).trim().toLowerCase();
      const val = segment.slice(eqIndex + 1).trim();
      parts.set(key, val);
    }
  }
  const endpoint = parts.get('endpoint')?.replace(/\/+$/, '');
  const accessKey = parts.get('accesskey');
  if (!endpoint || !accessKey) {
    throw new Error('Invalid AZURE_SIGNALR_CONNECTION_STRING: missing Endpoint or AccessKey');
  }
  return { endpoint, accessKey };
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signSignalRJwt(
  audience: string,
  accessKey: string,
  subject?: string,
  ttlSeconds = 3600,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadObj: Record<string, unknown> = {
    aud: audience,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  if (subject) {
    payloadObj.sub = subject;
  }
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', accessKey).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Azure SignalR Service (Serverless Mode) publisher and client token negotiator.
 * Push notifications are strictly best-effort cache-invalidation hints; Cosmos DB remains authoritative.
 */
export class AzureSignalRPublisher implements IRealtimePublisher {
  private readonly endpoint: string;
  private readonly accessKey: string;
  private readonly hubName: string;

  constructor(options: AzureSignalROptions) {
    if (!options.connectionString) {
      throw new Error(
        'AZURE_SIGNALR_CONNECTION_STRING is required when REALTIME_PROVIDER=signalr',
      );
    }
    const parsed = parseSignalRConnectionString(options.connectionString);
    this.endpoint = parsed.endpoint;
    this.accessKey = parsed.accessKey;
    this.hubName = options.hubName ?? 'jobs';
  }

  /** Mint a short-lived client access token for the given userId to connect via @microsoft/signalr. */
  negotiate(userId: string): SignalRNegotiateResult {
    const clientUrl = `${this.endpoint}/client/?hub=${encodeURIComponent(this.hubName)}`;
    const accessToken = signSignalRJwt(clientUrl, this.accessKey, userId, 3600);
    return { url: clientUrl, accessToken };
  }

  async publishJobUpdate(notification: JobStatusNotification): Promise<void> {
    const targetUrl = `${this.endpoint}/api/v1/hubs/${encodeURIComponent(this.hubName)}/users/${encodeURIComponent(notification.userId)}`;
    const token = signSignalRJwt(targetUrl, this.accessKey, undefined, 300);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    timeout.unref();

    try {
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          target: 'jobUpdated',
          arguments: [notification],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // Best-effort delivery: swallow non-2xx responses without throwing into worker state commits.
        return;
      }
    } catch {
      // Best-effort push must never fail job processing.
    } finally {
      clearTimeout(timeout);
    }
  }
}
