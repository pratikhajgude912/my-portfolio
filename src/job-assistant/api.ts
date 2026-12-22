import { getCurrentIdToken } from '../lib/firebase.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    token?: string | null;
    body?: unknown;
    onUnauthorized?: () => void;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  const freshToken = (await getCurrentIdToken()) || options.token || null;
  if (freshToken) {
    headers.Authorization = `Bearer ${freshToken}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const resp = await fetch(`/api/job-assistant${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { error: text || `HTTP ${resp.status}` };
  }

  if (resp.status === 401 && options.onUnauthorized) {
    options.onUnauthorized();
  }

  if (!resp.ok) {
    throw new ApiError(resp.status, String(data['error'] || data['errorDetail'] || `Request failed (${resp.status})`));
  }

  return data as T;
}

export async function analyticsApiRequest<T>(
  path: string,
  options: {
    method?: string;
    token?: string | null;
    onUnauthorized?: () => void;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  const freshToken = (await getCurrentIdToken()) || options.token || null;
  if (freshToken) {
    headers.Authorization = `Bearer ${freshToken}`;
  }

  const resp = await fetch(`/api/analytics${path}`, {
    method: options.method || 'GET',
    headers,
  });

  const text = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { error: text || `HTTP ${resp.status}` };
  }

  if (resp.status === 401 && options.onUnauthorized) {
    options.onUnauthorized();
  }

  if (!resp.ok) {
    throw new ApiError(resp.status, String(data['error'] || `Request failed (${resp.status})`));
  }

  return data as T;
}

export function safeExternalUrl(rawUrl: string | undefined | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '#';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '#';
  } catch {
    return '#';
  }
}
