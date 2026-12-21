import type { AuthUser } from '../types'

const UNAUTHORIZED_EVENT = 'duakboard:unauthorized'

export function notifyUnauthorized() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
  }
}

export function onUnauthorized(listener: () => void) {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(UNAUTHORIZED_EVENT, listener)
  return () => window.removeEventListener(UNAUTHORIZED_EVENT, listener)
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const data = await response.json() as { message?: string; error?: string }
    if (typeof data?.message === 'string' && data.message) return data.message
    if (typeof data?.error === 'string' && data.error) return data.error
  } catch {
    // ignore
  }
  return `${response.status} ${response.statusText}`.trim()
}

export async function fetchSetupStatus(): Promise<{ initialized: boolean }> {
  const response = await fetch('/api/auth/setup-status', {
    credentials: 'same-origin',
  })
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
  return response.json() as Promise<{ initialized: boolean }>
}

export async function fetchSession(): Promise<AuthUser | null> {
  const response = await fetch('/api/auth/get-session', {
    credentials: 'same-origin',
  })
  if (!response.ok) return null
  const data = await response.json() as { user?: AuthUser } | null
  return data?.user ?? null
}

export async function setupAdmin(username: string, password: string): Promise<AuthUser | null> {
  const response = await fetch('/api/auth/setup', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
  const data = await response.json() as { user?: AuthUser } | null
  return data?.user ?? null
}

export async function signInWithUsername(username: string, password: string): Promise<AuthUser | null> {
  const response = await fetch('/api/auth/sign-in/username', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
  const data = await response.json() as { user?: AuthUser } | null
  return data?.user ?? null
}

export async function signOutSession(): Promise<void> {
  await fetch('/api/auth/sign-out', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
}

export async function changeAccountPassword(currentPassword: string, newPassword: string): Promise<void> {
  const response = await fetch('/api/auth/change-password', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      currentPassword,
      newPassword,
      revokeOtherSessions: true,
    }),
  })
  if (!response.ok) {
    throw new Error(await readErrorMessage(response))
  }
}
