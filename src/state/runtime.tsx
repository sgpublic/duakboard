import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPanelClient } from '../api/client'
import type { PanelSocket } from '../api/client'
import { clearBackendInstanceLogs, instanceSubscribeWsUrl, refreshBackendInstance } from '../api/backend'
import type {
  ClashConnectionSnapshot,
  ConnectionRecord,
  ConnectionSnapshot,
  MemorySnapshot,
  NativeRuntimeStatus,
  PanelConfig,
  ProxyNode,
  ProxyProvider,
  LogRecord,
  Rule,
  RuleProvider,
  TelemetryPoint,
  TrafficSnapshot,
  VersionInfo,
} from '../types'
import { useInstances } from './instances'
import { hasCapability, resolveBackendProfile, type BackendProfile } from '../utils/capabilities'

type RuntimeContextValue = {
  status: 'idle' | 'connecting' | 'ready' | 'error'
  error: string
  version: string
  config: PanelConfig | null
  proxies: Record<string, ProxyNode>
  providers: Record<string, ProxyProvider>
  rules: Rule[]
  ruleProviders: RuleProvider[]
  logs: LogRecord[]
  activeConnections: ConnectionRecord[]
  closedConnections: ConnectionRecord[]
  downloadTotal?: number
  uploadTotal?: number
  memory?: number
  runtimeStatus: NativeRuntimeStatus | null
  traffic: TrafficSnapshot
  refresh: () => void
  clearLogs: () => void
  history: TelemetryPoint[]
  client: ReturnType<typeof createPanelClient> | null
  backendProfile: BackendProfile
}

const RuntimeContext = createContext<RuntimeContextValue | null>(null)

function normalizeProxies(raw: Record<string, ProxyNode>) {
  return Object.fromEntries(
    Object.entries(raw).map(([name, proxy]) => [
      name,
      {
        ...proxy,
        providerName:
          proxy.providerName ??
          (proxy as unknown as { 'provider-name'?: string })['provider-name'],
      },
    ]),
  )
}

function normalizeRules(raw: Rule[]) {
  return raw.map((rule, index) => ({
    ...rule,
    // sing-box's Clash API intentionally omits Mihomo's index field.
    index: Number.isFinite(rule.index) ? rule.index : index,
  }))
}

function normalizeProxyProviders(raw: unknown): Record<string, ProxyProvider> {
  if (Array.isArray(raw)) {
    return Object.fromEntries(raw
      .filter((item): item is ProxyProvider => Boolean(item && typeof item === 'object' && typeof (item as ProxyProvider).name === 'string'))
      .map((item) => [item.name, item]))
  }
  if (!raw || typeof raw !== 'object') return {}
  return raw as Record<string, ProxyProvider>
}

function normalizeRuleProviders(raw: unknown): RuleProvider[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is RuleProvider => Boolean(item && typeof item === 'object'))
  }
  if (!raw || typeof raw !== 'object') return []
  return Object.values(raw as Record<string, RuleProvider>)
}

function isClashConnectionSnapshot(value: unknown): value is ClashConnectionSnapshot {
  return Boolean(value && typeof value === 'object' && Array.isArray((value as ClashConnectionSnapshot).connections))
}

const MAX_CLOSED_CONNECTIONS = 200
const MAX_LOGS = 1000
const HISTORY_WINDOW_MS = 5 * 60 * 1000

function pruneHistoryWindow(points: TelemetryPoint[], now = Date.now()) {
  const cutoff = now - HISTORY_WINDOW_MS
  let drop = 0
  while (drop < points.length && points[drop].time < cutoff) drop += 1
  return drop > 0 ? points.slice(drop) : points
}

function mergeHistoryPoint(points: TelemetryPoint[], next: TelemetryPoint) {
  const previous = points[points.length - 1]
  const merged = previous && Math.abs(next.time - previous.time) < 800
    ? [...points.slice(0, -1), next]
    : [...points, next]
  return pruneHistoryWindow(merged, next.time)
}

function getSingBoxLogId(payload: string) {
  return payload.match(/^\[([^\]\s]+)\s+\d+(?:\.\d+)?ms\]/)?.[1]
}

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const { activeInstance } = useInstances()
  const [status, setStatus] = useState<RuntimeContextValue['status']>('idle')
  const [error, setError] = useState('')
  const [version, setVersion] = useState('')
  const [backendMeta, setBackendMeta] = useState(false)
  const [config, setConfig] = useState<PanelConfig | null>(null)
  const [proxies, setProxies] = useState<Record<string, ProxyNode>>({})
  const [providers, setProviders] = useState<Record<string, ProxyProvider>>({})
  const [rules, setRules] = useState<Rule[]>([])
  const [ruleProviders, setRuleProviders] = useState<RuleProvider[]>([])
  const [logs, setLogs] = useState<LogRecord[]>([])
  const [activeConnections, setActiveConnections] = useState<ConnectionRecord[]>([])
  const [closedConnections, setClosedConnections] = useState<ConnectionRecord[]>([])
  const [downloadTotal, setDownloadTotal] = useState<number | undefined>(undefined)
  const [uploadTotal, setUploadTotal] = useState<number | undefined>(undefined)
  const [memory, setMemory] = useState<number | undefined>(undefined)
  const [runtimeStatus, setRuntimeStatus] = useState<NativeRuntimeStatus | null>(null)
  const [traffic, setTraffic] = useState<TrafficSnapshot>({})
  const [historyByInstance, setHistoryByInstance] = useState<Record<string, TelemetryPoint[]>>({})
  const [tick, setTick] = useState(0)
  const runtimeInstanceRef = useRef<string | null>(null)

  const client = useMemo(() => (activeInstance ? createPanelClient(activeInstance) : null), [activeInstance])

  useEffect(() => {
    if (!client) {
      runtimeInstanceRef.current = null
      setStatus('idle')
      setError('')
      setVersion('')
      setBackendMeta(false)
      setConfig(null)
      setProxies({})
      setProviders({})
      setRules([])
      setRuleProviders([])
      setLogs([])
      setActiveConnections([])
      setClosedConnections([])
      setDownloadTotal(undefined)
      setUploadTotal(undefined)
      setMemory(undefined)
      setRuntimeStatus(null)
      setTraffic({})
      return
    }
    if (!activeInstance) return

    const switchedInstance = runtimeInstanceRef.current !== client.instance.id
    runtimeInstanceRef.current = client.instance.id
    if (switchedInstance) {
      setVersion('')
      setBackendMeta(false)
      setConfig(null)
      setProxies({})
      setProviders({})
      setRules([])
      setRuleProviders([])
      setLogs([])
      setActiveConnections([])
      setClosedConnections([])
      setDownloadTotal(undefined)
      setUploadTotal(undefined)
      setMemory(undefined)
      setRuntimeStatus(null)
      setTraffic({})
    }

    // Clash API instances subscribe to the persistent backend InstanceHub
    // over a single WebSocket, receiving immediate full snapshots (including
    // active connections, 200 closed connections, 1000 logs, and 5m history)
    // followed by incremental real-time broadcasts.
    if (activeInstance.api !== 'singbox') {
      let cancelled = false
      let hubSocket: WebSocket | null = null
      let reconnectTimer: number | null = null

      const scheduleReconnect = () => {
        if (cancelled || reconnectTimer != null) return
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null
          if (!cancelled) connectHub()
        }, 2000)
      }

      const applyHistoryPoint = (point?: TelemetryPoint) => {
        if (!point) return
        setHistoryByInstance((current) => ({
          ...current,
          [activeInstance.id]: mergeHistoryPoint(current[activeInstance.id] ?? [], point),
        }))
      }

      const connectHub = () => {
        if (cancelled) return
        setStatus((current) => (current === 'ready' ? 'ready' : 'connecting'))
        const ws = new WebSocket(instanceSubscribeWsUrl(activeInstance.id))
        hubSocket = ws

        ws.onmessage = (event) => {
          if (cancelled) return
          let msg: { type?: string; data?: Record<string, unknown> }
          try {
            msg = JSON.parse(String(event.data)) as { type?: string; data?: Record<string, unknown> }
          } catch {
            return
          }

          const data = msg.data
          if (msg.type === 'snapshot' && data) {
            setStatus((data.status as RuntimeContextValue['status']) ?? 'connecting')
            setError(typeof data.error === 'string' ? data.error : '')
            setVersion(typeof data.version === 'string' ? data.version : '')
            setBackendMeta(Boolean(data.backendMeta))
            setConfig((data.config as PanelConfig | null) ?? null)
            setProxies((data.proxies as Record<string, ProxyNode>) ?? {})
            setProviders((data.providers as Record<string, ProxyProvider>) ?? {})
            setRules((data.rules as Rule[]) ?? [])
            setRuleProviders((data.ruleProviders as RuleProvider[]) ?? [])
            setLogs(((data.logs as LogRecord[]) ?? []).slice(-MAX_LOGS))
            setActiveConnections((data.activeConnections as ConnectionRecord[]) ?? [])
            setClosedConnections(((data.closedConnections as ConnectionRecord[]) ?? []).slice(0, MAX_CLOSED_CONNECTIONS))
            setDownloadTotal(typeof data.downloadTotal === 'number' ? data.downloadTotal : undefined)
            setUploadTotal(typeof data.uploadTotal === 'number' ? data.uploadTotal : undefined)
            setMemory(typeof data.memory === 'number' ? data.memory : undefined)
            setRuntimeStatus(null)
            setTraffic((data.traffic as TrafficSnapshot) ?? {})
            setHistoryByInstance((current) => ({
              ...current,
              [activeInstance.id]: pruneHistoryWindow((data.history as TelemetryPoint[]) ?? []),
            }))
            return
          }

          if (msg.type === 'status' && data) {
            setStatus((data.status as RuntimeContextValue['status']) ?? 'connecting')
            setError(typeof data.error === 'string' ? data.error : '')
            if (typeof data.version === 'string') setVersion(data.version)
            if (typeof data.backendMeta === 'boolean') setBackendMeta(data.backendMeta)
            return
          }

          if (msg.type === 'snapshots' && data) {
            if ('config' in data) setConfig((data.config as PanelConfig | null) ?? null)
            if ('proxies' in data && data.proxies) setProxies(data.proxies as Record<string, ProxyNode>)
            if ('providers' in data && data.providers) setProviders(data.providers as Record<string, ProxyProvider>)
            if ('rules' in data && data.rules) setRules(data.rules as Rule[])
            if ('ruleProviders' in data && data.ruleProviders) setRuleProviders(data.ruleProviders as RuleProvider[])
            return
          }

          if (msg.type === 'connections' && data) {
            if (Array.isArray(data.activeConnections)) {
              setActiveConnections(data.activeConnections as ConnectionRecord[])
            }
            const closedAdded = Array.isArray(data.closedAdded) ? (data.closedAdded as ConnectionRecord[]) : []
            if (closedAdded.length > 0) {
              setClosedConnections((current) => [...closedAdded, ...current].slice(0, MAX_CLOSED_CONNECTIONS))
            }
            if (typeof data.downloadTotal === 'number') setDownloadTotal(data.downloadTotal)
            if (typeof data.uploadTotal === 'number') setUploadTotal(data.uploadTotal)
            if (typeof data.memory === 'number') setMemory(data.memory)
            applyHistoryPoint(data.historyPoint as TelemetryPoint | undefined)
            return
          }

          if (msg.type === 'traffic' && data) {
            if (data.traffic) setTraffic(data.traffic as TrafficSnapshot)
            applyHistoryPoint(data.historyPoint as TelemetryPoint | undefined)
            return
          }

          if (msg.type === 'memory' && data) {
            if (typeof data.memory === 'number') setMemory(data.memory)
            applyHistoryPoint(data.historyPoint as TelemetryPoint | undefined)
            return
          }

          if (msg.type === 'log' && data) {
            const record = data as unknown as LogRecord
            setLogs((current) => [...current, record].slice(-MAX_LOGS))
            return
          }

          if (msg.type === 'logs_cleared') {
            setLogs([])
          }
        }

        ws.onclose = () => {
          if (hubSocket === ws) hubSocket = null
          scheduleReconnect()
        }
        ws.onerror = () => {
          // reconnect is handled in onclose
        }
      }

      connectHub()

      return () => {
        cancelled = true
        if (reconnectTimer != null) window.clearTimeout(reconnectTimer)
        hubSocket?.close()
      }
    }

    let cancelled = false
    let connectionsSocket: PanelSocket | null = null
    let trafficSocket: PanelSocket | null = null
    let memorySocket: PanelSocket | null = null
    let logsSocket: PanelSocket | null = null
    let previousConnections = new Map<string, ConnectionRecord>()
    let lastConnectionsAt = 0
    let logSequence = 0
    let detectedVersion = ''
    let detectedMeta = false
    let reconnectTimer: number | null = null
    let pollTimer: number | null = null

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer != null) return
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null
        if (!cancelled) setTick((value) => value + 1)
      }, 3000)
    }

    const appendHistory = (patch: Partial<TelemetryPoint>) => {
      const now = Date.now()
      setHistoryByInstance((current) => {
        const points = current[activeInstance.id] ?? []
        const previous = points[points.length - 1]
        const base: TelemetryPoint = previous ?? {
          time: now,
          down: 0,
          up: 0,
          memory: 0,
          connections: 0,
        }
        const next: TelemetryPoint = { ...base, ...patch, time: now }
        const merged = previous && now - previous.time < 800
          ? [...points.slice(0, -1), next]
          : [...points, next]
        return { ...current, [activeInstance.id]: merged.slice(-120) }
      })
    }

    const load = async () => {
      setStatus('connecting')
      setError('')
      try {
        const [versionInfo, proxyInfo, configInfo, providerInfo, ruleInfo, ruleProviderInfo] = await Promise.all([
          client.probe(),
          client.proxies(),
          client.config().catch(() => null),
          client.providers().catch(() => ({ providers: {} })),
          client.rules().catch(() => ({ rules: [] })),
          client.ruleProviders().catch(() => ({ providers: {} })),
        ])
        if (cancelled) return

        detectedVersion = (versionInfo as VersionInfo).version ?? ''
        setVersion(detectedVersion)
        detectedMeta = Boolean((versionInfo as VersionInfo).meta)
        setBackendMeta(detectedMeta)
        setConfig(configInfo)
        setProxies(normalizeProxies(proxyInfo.proxies ?? {}))
        setProviders(normalizeProxyProviders(providerInfo.providers))
        setRules(normalizeRules(ruleInfo.rules ?? []))
        setRuleProviders(normalizeRuleProviders(ruleProviderInfo.providers))
        setStatus('ready')
      } catch (err) {
        if (cancelled) return
        setStatus('error')
        setError(err instanceof Error ? err.message : String(err))
        scheduleReconnect()
        return
      }

      const detectedProfile = resolveBackendProfile(activeInstance, detectedVersion, detectedMeta)
      const canConnections = hasCapability(detectedProfile, 'connections', detectedVersion)
      const canRuntimeStatus = hasCapability(detectedProfile, 'runtime-status', detectedVersion)
      const canMemory = hasCapability(detectedProfile, 'memory', detectedVersion)
      const canLogs = hasCapability(detectedProfile, 'logs', detectedVersion)

      // Do not keep values from a previous connection when the detected
      // backend does not expose one of the streams.
      if (!canConnections) {
        setActiveConnections([])
        setClosedConnections([])
        setDownloadTotal(undefined)
        setUploadTotal(undefined)
      }
      if (!canRuntimeStatus) setTraffic({})
      if (!canRuntimeStatus) setRuntimeStatus(null)
      if (!canMemory) setMemory(undefined)

      connectionsSocket = canConnections ? client.connectionsSocket() : null
      trafficSocket = canRuntimeStatus ? client.trafficSocket() : null
      // Native sing-box includes memory and runtime counters in the same
      // SubscribeStatus stream used for traffic. Opening a second status
      // stream only duplicates websocket traffic, so keep the dedicated
      // memory stream for Clash REST backends.
      memorySocket = canMemory && detectedProfile.api !== 'singbox' ? client.memorySocket() : null
      logsSocket = canLogs ? client.logsSocket() : null

      if (connectionsSocket) connectionsSocket.onmessage = (event) => {
        if (cancelled) return
        let raw: unknown
        try {
          raw = JSON.parse(String(event.data)) as unknown
        } catch {
          return
        }

        if (isClashConnectionSnapshot(raw)) {
          const now = Date.now()
          const elapsedSec = lastConnectionsAt > 0
            ? Math.max(0.25, (now - lastConnectionsAt) / 1000)
            : 1
          lastConnectionsAt = now
          const currentConnections = new Map<string, ConnectionRecord>()
          const active = raw.connections.map((connection) => {
            const previous = previousConnections.get(connection.id)
            const normalized = {
              ...connection,
              downloadSpeed: previous ? Math.round(Math.max(0, connection.download - previous.download) / elapsedSec) : 0,
              uploadSpeed: previous ? Math.round(Math.max(0, connection.upload - previous.upload) / elapsedSec) : 0,
            }
            currentConnections.set(connection.id, normalized)
            return normalized
          })
          const closed = [...previousConnections.values()]
            .filter((item) => !currentConnections.has(item.id))
            .map((item) => ({ ...item, downloadSpeed: 0, uploadSpeed: 0 }))
          previousConnections = currentConnections
          setActiveConnections(active)
          setClosedConnections((current) => [...closed, ...current].slice(0, MAX_CLOSED_CONNECTIONS))
          if (canMemory) {
            setMemory(raw.memory)
            appendHistory({ memory: raw.memory ?? 0, connections: active.length })
          } else {
            appendHistory({ connections: active.length })
          }
          setDownloadTotal(raw.downloadTotal)
          setUploadTotal(raw.uploadTotal)
          return
        }

        if (!raw || typeof raw !== 'object' || !Array.isArray((raw as ConnectionSnapshot).active)) return
        const payload = raw as ConnectionSnapshot
        const active = payload.active ?? []
        previousConnections = new Map(active.map((connection) => [connection.id, connection]))
        setActiveConnections(active)
        appendHistory({ connections: active.length })
        setClosedConnections((current) => [...(payload.closed ?? []), ...current].slice(0, 80))
        setDownloadTotal(payload.downloadTotal)
        setUploadTotal(payload.uploadTotal)
      }

      if (trafficSocket) trafficSocket.onmessage = (event) => {
        if (cancelled) return
        try {
          const payload = JSON.parse(String(event.data)) as TrafficSnapshot & Partial<NativeRuntimeStatus>
          setTraffic(payload)
          if (detectedProfile.api === 'singbox' && typeof (payload as TrafficSnapshot & Partial<NativeRuntimeStatus>).goroutines === 'number') {
            const statusPayload = payload as TrafficSnapshot & Partial<NativeRuntimeStatus>
            setRuntimeStatus({
              memory: Number(statusPayload.memory ?? 0),
              goroutines: Number(statusPayload.goroutines ?? 0),
              connectionsIn: Number(statusPayload.connectionsIn ?? 0),
              connectionsOut: Number(statusPayload.connectionsOut ?? 0),
              trafficAvailable: Boolean(statusPayload.trafficAvailable),
            })
            setMemory(Number(statusPayload.memory ?? 0))
            appendHistory({ memory: Number(statusPayload.memory ?? 0) })
          }
          appendHistory({ down: payload.down ?? 0, up: payload.up ?? 0 })
        } catch {
          // Ignore malformed frames from a reconnecting backend.
        }
      }

      if (memorySocket) {
        memorySocket.onmessage = (event) => {
          if (cancelled) return
          try {
            const payload = JSON.parse(String(event.data)) as MemorySnapshot
            setMemory(payload.inuse)
            appendHistory({ memory: payload.inuse ?? 0 })
          } catch {
            // Ignore malformed frames from a reconnecting backend.
          }
        }
      }

      if (logsSocket) logsSocket.onmessage = (event) => {
        if (cancelled) return
        try {
          const payload = JSON.parse(String(event.data)) as { type?: string; payload?: string }
          const message = payload?.payload
          if (typeof message !== 'string') return
          if (payload.type === 'reset') {
            setLogs([])
            return
          }
          logSequence += 1
          setLogs((current) => [
            ...current,
            {
              seq: logSequence,
              time: new Date().toISOString(),
              // sing-box calls the warning level `warn`; Mihomo uses
              // `warning`. Keep one UI value so filtering works for both.
              type: payload.type === 'warn' ? 'warning' : payload.type ?? 'info',
              payload: message,
              connectionId: getSingBoxLogId(message),
            },
          ].slice(-1000))
        } catch {
          // Ignore malformed frames from a reconnecting backend.
        }
      }

      if (connectionsSocket) {
        connectionsSocket.onerror = () => {
          if (!cancelled) setError('connections websocket disconnected')
        }
        connectionsSocket.onclose = scheduleReconnect
      }
      if (trafficSocket) {
        trafficSocket.onerror = () => {
          if (!cancelled) setError('traffic websocket disconnected')
        }
        trafficSocket.onclose = scheduleReconnect
      }
      if (memorySocket) {
        memorySocket.onerror = () => {
          if (!cancelled) setError('memory websocket disconnected')
        }
        memorySocket.addEventListener('close', scheduleReconnect)
      }
      if (logsSocket) {
        logsSocket.onerror = () => {
          if (!cancelled) setError('logs websocket disconnected')
        }
        logsSocket.onclose = scheduleReconnect
      }

      // REST snapshots and native group/config streams are not all exposed as
      // subscriptions. Refresh their inexpensive snapshots in place so a
      // backend change becomes visible without tearing down live sockets.
      const pollSnapshots = async () => {
        if (cancelled) return
        try {
          const [proxyInfo, configInfo, providerInfo, ruleInfo, ruleProviderInfo] = await Promise.all([
            client.proxies().catch(() => null),
            client.config().catch(() => null),
            client.providers().catch(() => null),
            client.rules().catch(() => null),
            client.ruleProviders().catch(() => null),
          ])
          if (cancelled) return
          if (proxyInfo?.proxies) setProxies(normalizeProxies(proxyInfo.proxies))
          if (configInfo) setConfig(configInfo)
          if (providerInfo?.providers) setProviders(normalizeProxyProviders(providerInfo.providers))
          if (ruleInfo?.rules) setRules(normalizeRules(ruleInfo.rules))
          if (ruleProviderInfo?.providers) setRuleProviders(normalizeRuleProviders(ruleProviderInfo.providers))
        } catch {
          // The live streams continue to provide telemetry when a snapshot is
          // temporarily unavailable.
        }
      }
      pollTimer = window.setInterval(() => { void pollSnapshots() }, 5000)
    }

    load()

    return () => {
      cancelled = true
      if (reconnectTimer != null) window.clearTimeout(reconnectTimer)
      if (pollTimer != null) window.clearInterval(pollTimer)
      connectionsSocket?.close()
      trafficSocket?.close()
      memorySocket?.close()
      logsSocket?.close()
    }
  }, [client, tick])

  const refresh = useCallback(() => {
    if (activeInstance && activeInstance.api !== 'singbox') {
      void refreshBackendInstance(activeInstance.id).catch(() => {})
      return
    }
    setTick((value) => value + 1)
  }, [activeInstance])

  const clearLogs = useCallback(() => {
    setLogs([])
    if (activeInstance && activeInstance.api !== 'singbox') {
      void clearBackendInstanceLogs(activeInstance.id).catch(() => {})
    }
  }, [activeInstance])

  const value = useMemo<RuntimeContextValue>(
    () => ({
      status,
      error,
      version,
      config,
      proxies,
      providers,
      rules,
      ruleProviders,
      logs,
      activeConnections,
      closedConnections,
      downloadTotal,
      uploadTotal,
      memory,
      runtimeStatus,
      traffic,
      refresh,
      clearLogs,
      history: activeInstance ? historyByInstance[activeInstance.id] ?? [] : [],
      client,
      backendProfile: resolveBackendProfile(activeInstance ?? undefined, version, backendMeta),
    }),
    [status, error, version, backendMeta, config, proxies, providers, rules, ruleProviders, logs, activeConnections, closedConnections, downloadTotal, uploadTotal, memory, runtimeStatus, traffic, refresh, clearLogs, historyByInstance, client, activeInstance],
  )

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>
}

export function useRuntime() {
  const context = useContext(RuntimeContext)
  if (!context) {
    throw new Error('useRuntime must be used inside RuntimeProvider')
  }
  return context
}
