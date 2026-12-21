import type { BackendInstance, BackendInstanceInput } from '../types'
import { notifyUnauthorized } from './auth'

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const data = await response.json() as { message?: string }
    if (typeof data?.message === 'string' && data.message) return data.message
  } catch {
    // ignore
  }
  return `${response.status} ${response.statusText}`.trim()
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
  })
  if (response.status === 401) {
    notifyUnauthorized()
    throw new Error('Unauthorized')
  }
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export async function fetchInstances(): Promise<BackendInstance[]> {
  const data = await apiRequest<{ instances: BackendInstance[] }>('/api/instances')
  return Array.isArray(data.instances) ? data.instances : []
}

export async function createBackendInstance(payload: BackendInstanceInput): Promise<BackendInstance> {
  const data = await apiRequest<{ instance: BackendInstance }>('/api/instances', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return data.instance
}

export async function updateBackendInstance(id: string, payload: BackendInstanceInput): Promise<BackendInstance> {
  const data = await apiRequest<{ instance: BackendInstance }>(`/api/instances/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return data.instance
}

export async function deleteBackendInstance(id: string): Promise<void> {
  await apiRequest<void>(`/api/instances/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export function proxyHttpUrl(instanceId: string, path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `/api/instances/${encodeURIComponent(instanceId)}/proxy${normalized}`
}

export function proxyWsUrl(instanceId: string, path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/instances/${encodeURIComponent(instanceId)}/ws${normalized}`
}

export function instanceSubscribeWsUrl(instanceId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/instances/${encodeURIComponent(instanceId)}/subscribe`
}

export function healthEventsWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/api/events/health`
}

export async function refreshBackendInstance(instanceId: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/api/instances/${encodeURIComponent(instanceId)}/refresh`, {
    method: 'POST',
  })
}

export async function clearBackendInstanceLogs(instanceId: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/api/instances/${encodeURIComponent(instanceId)}/logs/clear`, {
    method: 'POST',
  })
}
