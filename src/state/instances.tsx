import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  createBackendInstance,
  deleteBackendInstance,
  fetchInstances,
  updateBackendInstance,
} from '../api/backend'
import type { BackendInstance, BackendInstanceInput } from '../types'

type InstancesContextValue = {
  instances: BackendInstance[]
  loading: boolean
  error: string
  activeId: string
  activeInstance: BackendInstance | null
  setActiveId: (id: string) => void
  reloadInstances: () => Promise<void>
  upsertInstance: (instance: BackendInstanceInput) => Promise<string>
  removeInstance: (id: string) => Promise<void>
}

const ACTIVE_KEY = 'duakboard.activeInstance'

const InstancesContext = createContext<InstancesContextValue | null>(null)

export function InstancesProvider({ children }: { children: ReactNode }) {
  const [instances, setInstances] = useState<BackendInstance[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [activeId, setActiveId] = useState(() => localStorage.getItem(ACTIVE_KEY) || '')

  const reloadInstances = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await fetchInstances()
      setInstances(list)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reloadInstances()
  }, [reloadInstances])

  useEffect(() => {
    if (activeId) {
      localStorage.setItem(ACTIVE_KEY, activeId)
    } else {
      localStorage.removeItem(ACTIVE_KEY)
    }
  }, [activeId])

  useEffect(() => {
    if (loading) return
    if (!instances.length) {
      setActiveId('')
      return
    }
    if (!instances.some((item) => item.id === activeId)) {
      setActiveId(instances[0].id)
    }
  }, [instances, activeId, loading])

  const upsertInstance = useCallback(async (payload: BackendInstanceInput) => {
    const saved = payload.id
      ? await updateBackendInstance(payload.id, payload)
      : await createBackendInstance(payload)
    setInstances((current) => {
      const index = current.findIndex((item) => item.id === saved.id)
      if (index === -1) return [...current, saved]
      const next = [...current]
      next[index] = saved
      return next
    })
    setActiveId(saved.id)
    return saved.id
  }, [])

  const removeInstance = useCallback(async (id: string) => {
    await deleteBackendInstance(id)
    setInstances((current) => current.filter((item) => item.id !== id))
  }, [])

  const value = useMemo<InstancesContextValue>(() => {
    const activeInstance = instances.find((item) => item.id === activeId) ?? null
    return {
      instances,
      loading,
      error,
      activeId,
      activeInstance,
      setActiveId,
      reloadInstances,
      upsertInstance,
      removeInstance,
    }
  }, [instances, loading, error, activeId, reloadInstances, upsertInstance, removeInstance])

  return <InstancesContext.Provider value={value}>{children}</InstancesContext.Provider>
}

export function useInstances() {
  const context = useContext(InstancesContext)
  if (!context) {
    throw new Error('useInstances must be used inside InstancesProvider')
  }
  return context
}
