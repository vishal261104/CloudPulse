import axios, { type AxiosError, type InternalAxiosRequestConfig } from 'axios';
import type {
  Job,
  JobExecutionEvent,
  JobPriority,
  JobStatus,
  JobType,
  PaginatedResult,
  PublicUser,
  QueueRuntimeMetrics,
  WorkerSummary,
  WorkerView,
} from '../types/api.ts';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4000/api/v1';

let inMemoryAccessToken: string | null = null;
let refreshPromise: Promise<string | null> | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setAccessToken(token: string | null): void {
  inMemoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function setUnauthorizedHandler(cb: () => void): void {
  onUnauthorizedCallback = cb;
}

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
});

apiClient.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  if (inMemoryAccessToken) {
    config.headers.Authorization = `Bearer ${inMemoryAccessToken}`;
  }
  config.headers['X-Correlation-Id'] = `web_${crypto.randomUUID()}`;
  return config;
});

apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as
      | (InternalAxiosRequestConfig & { _retry?: boolean })
      | undefined;

    if (
      error.response?.status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      !originalRequest.url?.includes('/auth/login') &&
      !originalRequest.url?.includes('/auth/register') &&
      !originalRequest.url?.includes('/auth/refresh')
    ) {
      originalRequest._retry = true;

      if (!refreshPromise) {
        refreshPromise = axios
          .post<{ accessToken: string }>(`${API_BASE_URL}/auth/refresh`, {}, { withCredentials: true })
          .then((res) => {
            setAccessToken(res.data.accessToken);
            return res.data.accessToken;
          })
          .catch(() => {
            setAccessToken(null);
            onUnauthorizedCallback?.();
            return null;
          })
          .finally(() => {
            refreshPromise = null;
          });
      }

      const newToken = await refreshPromise;
      if (newToken) {
        originalRequest.headers.Authorization = `Bearer ${newToken}`;
        return apiClient(originalRequest);
      }
    }

    return Promise.reject(error);
  },
);

export function extractApiErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { error?: { message?: string } } | undefined;
    return data?.error?.message ?? err.message ?? 'Request failed';
  }
  return err instanceof Error ? err.message : 'Unexpected error';
}

export const authApi = {
  register: async (payload: { email: string; name: string; password: string }) => {
    const { data } = await apiClient.post<{ user: PublicUser; accessToken: string }>(
      '/auth/register',
      payload,
    );
    return data;
  },
  login: async (payload: { email: string; password: string }) => {
    const { data } = await apiClient.post<{ user: PublicUser; accessToken: string }>(
      '/auth/login',
      payload,
    );
    return data;
  },
  refresh: async () => {
    const { data } = await apiClient.post<{ user: PublicUser; accessToken: string }>(
      '/auth/refresh',
      {},
    );
    return data;
  },
  logout: async () => {
    await apiClient.post('/auth/logout');
  },
  me: async () => {
    const { data } = await apiClient.get<{ user: PublicUser }>('/auth/me');
    return data.user;
  },
  updateProfile: async (name: string) => {
    const { data } = await apiClient.patch<{ user: PublicUser }>('/auth/me', { name });
    return data.user;
  },
  changePassword: async (payload: { currentPassword: string; newPassword: string }) => {
    await apiClient.post('/auth/change-password', payload);
  },
};

export interface ListJobsParams {
  status?: JobStatus;
  jobType?: JobType;
  priority?: JobPriority;
  search?: string;
  sortBy?: 'createdAt' | 'updatedAt' | 'priority';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  continuationToken?: string;
}

export const jobsApi = {
  list: async (params: ListJobsParams = {}) => {
    const { data } = await apiClient.get<PaginatedResult<Job>>('/jobs', { params });
    return data;
  },
  get: async (id: string) => {
    const { data } = await apiClient.get<{ job: Job }>(`/jobs/${id}`);
    return data.job;
  },
  history: async (id: string) => {
    const { data } = await apiClient.get<{ events: JobExecutionEvent[] }>(`/jobs/${id}/history`);
    return data.events;
  },
  submitJson: async (
    payload: {
      jobType: JobType;
      jobName: string;
      priority: JobPriority;
      scheduledAt?: string;
      maxRetries?: number;
      payload: Record<string, unknown>;
    },
    idempotencyKey?: string,
  ) => {
    const { data } = await apiClient.post<{ job: Job; idempotentReplay: boolean }>(
      '/jobs',
      payload,
      { headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {} },
    );
    return data;
  },
  submitMultipart: async (formData: FormData, idempotencyKey?: string) => {
    const { data } = await apiClient.post<{ job: Job; idempotentReplay: boolean }>(
      '/jobs',
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
      },
    );
    return data;
  },
  submitBatch: async (
    jobs: Array<{
      jobType: JobType;
      jobName: string;
      priority: JobPriority;
      scheduledAt?: string;
      maxRetries?: number;
      payload: Record<string, unknown>;
    }>,
    idempotencyKey?: string,
  ) => {
    const { data } = await apiClient.post<{ jobs: Job[]; count: number }>(
      '/jobs/batch',
      { jobs },
      { headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {} },
    );
    return data;
  },
  submitBatchMultipart: async (formData: FormData, idempotencyKey?: string) => {
    const { data } = await apiClient.post<{ jobs: Job[]; count: number }>(
      '/jobs/batch',
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
      },
    );
    return data;
  },
  cancel: async (id: string) => {
    const { data } = await apiClient.post<{ job: Job }>(`/jobs/${id}/cancel`);
    return data.job;
  },
  retry: async (id: string) => {
    const { data } = await apiClient.post<{ job: Job }>(`/jobs/${id}/retry`);
    return data.job;
  },
  getOutputUrl: async (id: string) => {
    const { data } = await apiClient.get<{
      downloadUrl: string;
      expiresInSeconds: number;
      mimeType: string;
    }>(`/jobs/${id}/output`);
    return data;
  },
  downloadBlobFromUrl: async (downloadUrl: string) => {
    if (downloadUrl.startsWith('/api/v1/')) {
      const relative = downloadUrl.replace('/api/v1', '');
      const res = await apiClient.get<Blob>(relative, { responseType: 'blob' });
      return res.data;
    }
    const res = await axios.get<Blob>(downloadUrl, { responseType: 'blob' });
    return res.data;
  },
};

export const queuesApi = {
  list: async () => {
    const { data } = await apiClient.get<{ queues: QueueRuntimeMetrics[] }>('/queues');
    return data.queues;
  },
};

export const workersApi = {
  list: async () => {
    const { data } = await apiClient.get<{ workers: WorkerView[]; summary: WorkerSummary }>(
      '/workers',
    );
    return data;
  },
};

export const realtimeApi = {
  negotiate: async () => {
    const { data } = await apiClient.post<
      | { provider: 'signalr'; url: string; accessToken: string }
      | { provider: 'local'; eventsUrl: string }
    >('/realtime/negotiate');
    return data;
  },
  getApiBaseUrl: () => API_BASE_URL,
};

export const adminApi = {
  listUsers: async (limit = 25, continuationToken?: string) => {
    const { data } = await apiClient.get<PaginatedResult<PublicUser>>('/admin/users', {
      params: { limit, continuationToken },
    });
    return data;
  },
  listJobs: async (params: ListJobsParams = {}) => {
    const { data } = await apiClient.get<PaginatedResult<Job>>('/admin/jobs', { params });
    return data;
  },
  listDeadLetterJobs: async (limit = 25, continuationToken?: string) => {
    const { data } = await apiClient.get<PaginatedResult<Job>>('/admin/dead-letter-jobs', {
      params: { limit, continuationToken },
    });
    return data;
  },
};
