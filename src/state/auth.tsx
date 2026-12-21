import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  fetchSession,
  fetchSetupStatus,
  onUnauthorized,
  setupAdmin,
  signInWithUsername,
  signOutSession,
} from '../api/auth'
import type { AuthUser } from '../types'

type AuthStatus = 'loading' | 'setup' | 'unauthenticated' | 'authenticated'

type AuthContextValue = {
  status: AuthStatus
  user: AuthUser | null
  error: string
  setup: (username: string, password: string) => Promise<void>
  signIn: (username: string, password: string) => Promise<void>
  signOut: () => Promise<void>
  refreshAuth: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [user, setUser] = useState<AuthUser | null>(null)
  const [error, setError] = useState('')

  const refreshAuth = useCallback(async () => {
    setError('')
    try {
      const setupStatus = await fetchSetupStatus()
      if (!setupStatus.initialized) {
        setUser(null)
        setStatus('setup')
        return
      }
      const sessionUser = await fetchSession()
      if (sessionUser) {
        setUser(sessionUser)
        setStatus('authenticated')
      } else {
        setUser(null)
        setStatus('unauthenticated')
      }
    } catch (err) {
      setUser(null)
      setError(err instanceof Error ? err.message : String(err))
      setStatus('unauthenticated')
    }
  }, [])

  useEffect(() => {
    void refreshAuth()
  }, [refreshAuth])

  useEffect(() => {
    return onUnauthorized(() => {
      setUser(null)
      setStatus((current) => (current === 'setup' ? 'setup' : 'unauthenticated'))
    })
  }, [])

  const setup = useCallback(async (username: string, password: string) => {
    const created = await setupAdmin(username, password)
    const activeUser = created ?? await fetchSession()
    setUser(activeUser)
    setStatus(activeUser ? 'authenticated' : 'unauthenticated')
  }, [])

  const signIn = useCallback(async (username: string, password: string) => {
    const signedIn = await signInWithUsername(username, password)
    const activeUser = signedIn ?? await fetchSession()
    if (!activeUser) {
      throw new Error('Authentication succeeded but session was not established.')
    }
    setUser(activeUser)
    setStatus('authenticated')
  }, [])

  const signOut = useCallback(async () => {
    try {
      await signOutSession()
    } finally {
      setUser(null)
      setStatus('unauthenticated')
    }
  }, [])

  const value = useMemo<AuthContextValue>(() => ({
    status,
    user,
    error,
    setup,
    signIn,
    signOut,
    refreshAuth,
  }), [error, refreshAuth, setup, signIn, signOut, status, user])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used inside AuthProvider')
  }
  return context
}
