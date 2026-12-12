export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch {
    throw new ApiError('couldn’t reach aurelia. check your connection and try again.', 0)
  }
  const body = (await res.json().catch(() => null)) as { error?: string } | null
  if (!res.ok) {
    throw new ApiError(body?.error ?? `Request failed (${res.status})`, res.status)
  }
  return body as T
}

export type GoogleStatus =
  | { available: boolean; stage: 'idle' | 'expired' }
  | { available: boolean; stage: 'connected'; email: string; services: ('gmail' | 'calendar' | 'tasks')[] }

export function getGoogleStatus() {
  return request<GoogleStatus>('/api/google/status')
}

export async function previewGoogle(token: string) {
  const result = await request<{ stage: string; phone: string }>('/api/google/preview', {
    method: 'POST', body: JSON.stringify({ token }),
  })
  if (result?.stage !== 'ready' || !/^\+[1-9]\d{6,14}$/.test(result.phone)) throw new ApiError('Invalid destination.', 0)
  return result.phone
}

/** Starts Google sign-in; resolves to the accounts.google.com URL to visit. */
export async function connectGoogle(token: string): Promise<string> {
  const res = await request<{ url?: string }>('/api/google/connect', {
    method: 'POST',
    body: JSON.stringify({ token }),
  })
  if (!res?.url?.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')) {
    throw new ApiError('Could not start Google sign-in.', 0)
  }
  return res.url
}

export async function disconnectGoogle(): Promise<void> {
  const result = await request<{ ok: boolean }>('/api/google/disconnect', { method: 'POST', body: '{}' })
  if (!result?.ok) throw new ApiError('Could not disconnect Google.', 0)
}
