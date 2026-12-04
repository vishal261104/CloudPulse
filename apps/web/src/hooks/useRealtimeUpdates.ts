import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as signalR from '@microsoft/signalr';
import { getAccessToken, realtimeApi } from '../api/client.ts';
import { useAuth } from '../context/AuthContext.tsx';

export type RealtimeConnectionStatus = 'connected' | 'connecting' | 'disconnected';

interface JobUpdatedEvent {
  jobId: string;
  userId: string;
  status: string;
}

/**
 * Subscribes to real-time job status notifications (Azure SignalR Serverless or local SSE)
 * and invalidates TanStack Query caches so Cosmos DB REST state stays authoritative.
 */
export function useRealtimeUpdates(): {
  status: RealtimeConnectionStatus;
  provider: 'signalr' | 'local';
} {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RealtimeConnectionStatus>('disconnected');
  const [provider, setProvider] = useState<'signalr' | 'local'>(
    import.meta.env.VITE_REALTIME_PROVIDER === 'signalr' ? 'signalr' : 'local',
  );

  useEffect(() => {
    if (!user) {
      setStatus('disconnected');
      return;
    }

    let cancelled = false;
    let hubConnection: signalR.HubConnection | null = null;
    let eventSource: EventSource | null = null;

    const handleJobUpdated = (event: JobUpdatedEvent) => {
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      void queryClient.invalidateQueries({ queryKey: ['queues'] });
      void queryClient.invalidateQueries({ queryKey: ['workers'] });
      if (event?.jobId) {
        void queryClient.invalidateQueries({ queryKey: ['job', event.jobId] });
        void queryClient.invalidateQueries({ queryKey: ['job-history', event.jobId] });
      }
    };

    const connect = async () => {
      setStatus('connecting');
      try {
        const neg = await realtimeApi.negotiate();
        if (cancelled) return;

        if (neg.provider === 'signalr') {
          setProvider('signalr');
          const conn = new signalR.HubConnectionBuilder()
            .withUrl(neg.url, {
              accessTokenFactory: () => neg.accessToken,
            })
            .withAutomaticReconnect()
            .configureLogging(signalR.LogLevel.Warning)
            .build();

          conn.on('jobUpdated', (payload: JobUpdatedEvent) => {
            handleJobUpdated(payload);
          });
          conn.onreconnecting(() => setStatus('connecting'));
          conn.onreconnected(() => setStatus('connected'));
          conn.onclose(() => setStatus('disconnected'));

          hubConnection = conn;
          await conn.start();
          if (!cancelled) setStatus('connected');
          return;
        }

        setProvider('local');
        const token = getAccessToken();
        if (!token) {
          setStatus('disconnected');
          return;
        }
        const baseUrl = realtimeApi.getApiBaseUrl().replace(/\/+$/, '');
        const es = new EventSource(
          `${baseUrl}/realtime/events?token=${encodeURIComponent(token)}`,
          { withCredentials: true },
        );
        eventSource = es;

        es.addEventListener('connected', () => {
          if (!cancelled) setStatus('connected');
        });
        es.addEventListener('jobUpdated', (msg) => {
          try {
            const parsed = JSON.parse((msg as MessageEvent<string>).data) as JobUpdatedEvent;
            handleJobUpdated(parsed);
          } catch {
            // Ignore malformed frame
          }
        });
        es.onerror = () => {
          if (!cancelled) setStatus('connecting');
        };
      } catch {
        if (!cancelled) setStatus('disconnected');
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (hubConnection) {
        void hubConnection.stop();
      }
      if (eventSource) {
        eventSource.close();
      }
    };
  }, [user, queryClient]);

  return { status, provider };
}
