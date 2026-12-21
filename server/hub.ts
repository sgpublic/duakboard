import { WebSocket } from 'ws'
import { listStoredInstances } from './db.js'
import { buildUpstreamHttpUrl, buildUpstreamWsUrl } from './proxy.js'
import type { StoredInstance } from './types.js'

export const MAX_ACTIVE_CONNECTIONS = 1000
export const MAX_CLOSED_CONNECTIONS = 200
export const MAX_LOGS = 1000
export const HISTORY_WINDOW_MS = 5 * 60 * 1000

export type HubStatus = 'idle' | 'connecting' | 'ready' | 'error'

export type HubHealthEntry = {
  tone: 'good' | 'bad' | 'info'
  version?: string
  error?: string
}

export type HubLogRecord = {
  seq: number
  time: string
  type: string
  payload: string
  connectionId?: string
}

export type HubTelemetryPoint = {
  time: number
  down: number
  up: number
  memory: number
  connections: number
}

export type HubConnectionRecord = {
  id: string
  chains: string[]
  rule?: string
  rulePayload?: string
  download: number
  upload: number
  downloadSpeed?: number
  uploadSpeed?: number
  start: string | number
  metadata: Record<string, unknown>
}

export type HubInstanceSnapshot = {
  status: HubStatus
  error: string
  version: string
  backendMeta: boolean
  config: Record<string, unknown> | null
  proxies: Record<string, Record<string, unknown>>
  providers: Record<string, Record<string, unknown>>
  rules: Record<string, unknown>[]
  ruleProviders: Record<string, unknown>[]
  logs: HubLogRecord[]
  activeConnections: HubConnectionRecord[]
  closedConnections: HubConnectionRecord[]
  downloadTotal?: number
  uploadTotal?: number
  memory?: number
  traffic: { down?: number; up?: number; downTotal?: number; upTotal?: number }
  history: HubTelemetryPoint[]
}

function normalizeProxies(raw: Record<string, Record<string, unknown>>) {
  return Object.fromEntries(
    Object.entries(raw).map(([name, proxy]) => [
      name,
      {
        ...proxy,
        providerName: proxy.providerName ?? proxy['provider-name'],
      },
    ]),
  )
}

function normalizeRules(raw: Record<string, unknown>[]) {
  return raw.map((rule, index) => ({
    ...rule,
    index: typeof rule.index === 'number' && Number.isFinite(rule.index) ? rule.index : index,
  }))
}

function normalizeProxyProviders(raw: unknown): Record<string, Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return Object.fromEntries(
      raw
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'))
        .map((item) => [String(item.name), item]),
    )
  }
  if (!raw || typeof raw !== 'object') return {}
  return raw as Record<string, Record<string, unknown>>
}

function normalizeRuleProviders(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
  }
  if (!raw || typeof raw !== 'object') return []
  return Object.values(raw as Record<string, Record<string, unknown>>)
}

function getSingBoxLogId(payload: string): string | undefined {
  return payload.match(/^\[([^\]\s]+)\s+\d+(?:\.\d+)?ms\]/)?.[1]
}

async function fetchUpstreamJson<T>(instance: StoredInstance, subPath: string, timeoutMs = 8000): Promise<T> {
  const url = buildUpstreamHttpUrl(instance, subPath, '')
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Encoding': 'identity',
  }
  if (instance.token) {
    headers.Authorization = `Bearer ${instance.token}`
  }

  const response = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`.trim()
    try {
      const data = await response.json() as { message?: string }
      if (typeof data?.message === 'string' && data.message) message = data.message
    } catch {
      // ignore
    }
    throw new Error(message)
  }
  const text = await response.text()
  if (!text) return undefined as T
  return JSON.parse(text) as T
}

function openUpstreamWs(instance: StoredInstance, subPath: string): WebSocket {
  const url = buildUpstreamWsUrl(instance, subPath, '')
  const headers: Record<string, string> = {}
  if (instance.token) {
    headers.Authorization = `Bearer ${instance.token}`
  }
  return new WebSocket(url.toString(), { headers })
}

function sendJson(ws: WebSocket, message: unknown) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(message))
    } catch {
      // ignore closed socket race
    }
  }
}

class InstanceWorker {
  readonly instance: StoredInstance
  private readonly onHealthChange: () => void
  private readonly subscribers = new Set<WebSocket>()

  private stopped = false
  private status: HubStatus = 'connecting'
  private error = ''
  private version = ''
  private backendMeta = false
  private config: Record<string, unknown> | null = null
  private proxies: Record<string, Record<string, unknown>> = {}
  private providers: Record<string, Record<string, unknown>> = {}
  private rules: Record<string, unknown>[] = []
  private ruleProviders: Record<string, unknown>[] = []
  private logs: HubLogRecord[] = []
  private logSequence = 0
  private activeConnections: HubConnectionRecord[] = []
  private closedConnections: HubConnectionRecord[] = []
  private previousConnections = new Map<string, HubConnectionRecord>()
  private lastConnectionsAt = 0
  private downloadTotal: number | undefined
  private uploadTotal: number | undefined
  private memory: number | undefined
  private traffic: { down?: number; up?: number; downTotal?: number; upTotal?: number } = {}
  private history: HubTelemetryPoint[] = []

  private connectionsWs: WebSocket | null = null
  private trafficWs: WebSocket | null = null
  private memoryWs: WebSocket | null = null
  private logsWs: WebSocket | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private connecting = false

  constructor(instance: StoredInstance, onHealthChange: () => void) {
    this.instance = instance
    this.onHealthChange = onHealthChange
  }

  start() {
    this.stopped = false
    void this.connect()
  }

  stop() {
    this.stopped = true
    this.clearTimers()
    this.closeUpstreamSockets()
    for (const ws of this.subscribers) {
      try {
        ws.close(1001, 'Instance stopped')
      } catch {
        ws.terminate()
      }
    }
    this.subscribers.clear()
  }

  getHealth(): HubHealthEntry {
    const tone = this.status === 'ready' ? 'good' : this.status === 'error' ? 'bad' : 'info'
    return {
      tone,
      ...(this.version ? { version: this.version } : {}),
      ...(this.error ? { error: this.error } : {}),
    }
  }

  getSnapshot(): HubInstanceSnapshot {
    this.pruneHistory(Date.now())
    return {
      status: this.status,
      error: this.error,
      version: this.version,
      backendMeta: this.backendMeta,
      config: this.config,
      proxies: this.proxies,
      providers: this.providers,
      rules: this.rules,
      ruleProviders: this.ruleProviders,
      logs: this.logs,
      activeConnections: this.activeConnections,
      closedConnections: this.closedConnections,
      downloadTotal: this.downloadTotal,
      uploadTotal: this.uploadTotal,
      memory: this.memory,
      traffic: this.traffic,
      history: this.history,
    }
  }

  subscribe(ws: WebSocket) {
    if (this.stopped) {
      ws.close(1001, 'Instance stopped')
      return
    }
    this.subscribers.add(ws)
    sendJson(ws, { type: 'snapshot', data: this.getSnapshot() })
    this.reschedulePolling()

    const cleanup = () => {
      this.subscribers.delete(ws)
      this.reschedulePolling()
    }
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  }

  async refreshNow(): Promise<void> {
    if (this.stopped) return
    if (this.status === 'error' || this.status === 'idle') {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      await this.connect()
      return
    }
    await this.pollSnapshots()
  }

  clearLogs() {
    this.logs = []
    this.broadcast({ type: 'logs_cleared' })
  }

  private broadcast(message: unknown) {
    if (this.subscribers.size === 0) return
    const payload = JSON.stringify(message)
    for (const ws of this.subscribers) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload)
        } catch {
          // ignore
        }
      }
    }
  }

  private setStatus(status: HubStatus, error = '') {
    const changed = this.status !== status || this.error !== error
    this.status = status
    this.error = error
    if (changed) {
      this.broadcast({
        type: 'status',
        data: {
          status: this.status,
          error: this.error,
          version: this.version,
          backendMeta: this.backendMeta,
        },
      })
      this.onHealthChange()
    }
  }

  private clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  private closeUpstreamSockets() {
    const sockets = [this.connectionsWs, this.trafficWs, this.memoryWs, this.logsWs]
    this.connectionsWs = null
    this.trafficWs = null
    this.memoryWs = null
    this.logsWs = null
    for (const sock of sockets) {
      if (!sock) continue
      sock.removeAllListeners()
      try {
        sock.terminate()
      } catch {
        // ignore
      }
    }
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopped) void this.connect()
    }, 3000)
  }

  private reschedulePolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.stopped || this.status !== 'ready') return
    const intervalMs = this.subscribers.size > 0 ? 5000 : 15000
    this.pollTimer = setInterval(() => {
      void this.pollSnapshots()
    }, intervalMs)
  }

  private pruneHistory(now: number) {
    const cutoff = now - HISTORY_WINDOW_MS
    let dropCount = 0
    while (dropCount < this.history.length && this.history[dropCount].time < cutoff) {
      dropCount += 1
    }
    if (dropCount > 0) {
      this.history = this.history.slice(dropCount)
    }
  }

  private appendHistory(patch: Partial<HubTelemetryPoint>): HubTelemetryPoint {
    const now = Date.now()
    const previous = this.history[this.history.length - 1]
    const base: HubTelemetryPoint = previous ?? {
      time: now,
      down: 0,
      up: 0,
      memory: 0,
      connections: 0,
    }
    const next: HubTelemetryPoint = { ...base, ...patch, time: now }
    if (previous && now - previous.time < 800) {
      this.history[this.history.length - 1] = next
    } else {
      this.history.push(next)
    }
    this.pruneHistory(now)
    return next
  }

  private async pollSnapshots() {
    if (this.stopped) return
    try {
      const [proxyInfo, configInfo, providerInfo, ruleInfo, ruleProviderInfo] = await Promise.all([
        fetchUpstreamJson<{ proxies?: Record<string, Record<string, unknown>> }>(this.instance, '/proxies').catch(() => null),
        fetchUpstreamJson<Record<string, unknown>>(this.instance, '/configs').catch(() => null),
        fetchUpstreamJson<{ providers?: unknown }>(this.instance, '/providers/proxies').catch(() => null),
        fetchUpstreamJson<{ rules?: Record<string, unknown>[] }>(this.instance, '/rules').catch(() => null),
        fetchUpstreamJson<{ providers?: unknown }>(this.instance, '/providers/rules').catch(() => null),
      ])
      if (this.stopped) return

      const patch: Record<string, unknown> = {}
      if (proxyInfo?.proxies) {
        this.proxies = normalizeProxies(proxyInfo.proxies)
        patch.proxies = this.proxies
      }
      if (configInfo) {
        this.config = configInfo
        patch.config = this.config
      }
      if (providerInfo?.providers) {
        this.providers = normalizeProxyProviders(providerInfo.providers)
        patch.providers = this.providers
      }
      if (ruleInfo?.rules) {
        this.rules = normalizeRules(ruleInfo.rules)
        patch.rules = this.rules
      }
      if (ruleProviderInfo?.providers) {
        this.ruleProviders = normalizeRuleProviders(ruleProviderInfo.providers)
        patch.ruleProviders = this.ruleProviders
      }
      if (Object.keys(patch).length > 0) {
        this.broadcast({ type: 'snapshots', data: patch })
      }
    } catch {
      // Keep live streams running even if a periodic snapshot poll fails
    }
  }

  private async connect() {
    if (this.stopped || this.connecting) return
    this.connecting = true
    this.closeUpstreamSockets()
    this.clearTimers()
    this.setStatus('connecting', '')

    try {
      const [versionInfo, proxyInfo, configInfo, providerInfo, ruleInfo, ruleProviderInfo] = await Promise.all([
        fetchUpstreamJson<{ version?: string; meta?: boolean }>(this.instance, '/version'),
        fetchUpstreamJson<{ proxies?: Record<string, Record<string, unknown>> }>(this.instance, '/proxies'),
        fetchUpstreamJson<Record<string, unknown>>(this.instance, '/configs').catch(() => null),
        fetchUpstreamJson<{ providers?: unknown }>(this.instance, '/providers/proxies').catch(() => ({ providers: {} })),
        fetchUpstreamJson<{ rules?: Record<string, unknown>[] }>(this.instance, '/rules').catch(() => ({ rules: [] })),
        fetchUpstreamJson<{ providers?: unknown }>(this.instance, '/providers/rules').catch(() => ({ providers: {} })),
      ])
      if (this.stopped) return

      this.version = versionInfo?.version ?? ''
      this.backendMeta = Boolean(versionInfo?.meta)
      this.config = configInfo
      this.proxies = normalizeProxies(proxyInfo?.proxies ?? {})
      this.providers = normalizeProxyProviders(providerInfo?.providers)
      this.rules = normalizeRules(ruleInfo?.rules ?? [])
      this.ruleProviders = normalizeRuleProviders(ruleProviderInfo?.providers)

      this.status = 'ready'
      this.error = ''
      this.onHealthChange()
      this.broadcast({
        type: 'status',
        data: {
          status: this.status,
          error: this.error,
          version: this.version,
          backendMeta: this.backendMeta,
        },
      })
      this.broadcast({
        type: 'snapshots',
        data: {
          config: this.config,
          proxies: this.proxies,
          providers: this.providers,
          rules: this.rules,
          ruleProviders: this.ruleProviders,
        },
      })

      this.attachStreams()
      this.reschedulePolling()
    } catch (err) {
      if (this.stopped) return
      const message = err instanceof Error ? err.message : String(err)
      this.setStatus('error', message)
      this.scheduleReconnect()
    } finally {
      this.connecting = false
    }
  }

  private attachStreams() {
    if (this.stopped) return

    const onDisconnect = () => {
      if (this.stopped) return
      this.closeUpstreamSockets()
      this.scheduleReconnect()
    }

    // 1. Connections stream
    const connectionsWs = openUpstreamWs(this.instance, '/connections')
    this.connectionsWs = connectionsWs
    connectionsWs.on('message', (data) => {
      if (this.stopped) return
      let raw: unknown
      try {
        raw = JSON.parse(data.toString()) as unknown
      } catch {
        return
      }
      if (!raw || typeof raw !== 'object') return

      const clash = raw as {
        connections?: HubConnectionRecord[]
        downloadTotal?: number
        uploadTotal?: number
        memory?: number
      }
      if (Array.isArray(clash.connections)) {
        const now = Date.now()
        const elapsedSec = this.lastConnectionsAt > 0
          ? Math.max(0.25, (now - this.lastConnectionsAt) / 1000)
          : 1
        this.lastConnectionsAt = now

        const currentMap = new Map<string, HubConnectionRecord>()
        const normalizedList: HubConnectionRecord[] = []
        for (const conn of clash.connections) {
          const prev = this.previousConnections.get(conn.id)
          const normalized: HubConnectionRecord = {
            ...conn,
            downloadSpeed: prev ? Math.round(Math.max(0, conn.download - prev.download) / elapsedSec) : 0,
            uploadSpeed: prev ? Math.round(Math.max(0, conn.upload - prev.upload) / elapsedSec) : 0,
          }
          currentMap.set(conn.id, normalized)
          normalizedList.push(normalized)
        }

        const newlyClosed: HubConnectionRecord[] = []
        for (const prev of this.previousConnections.values()) {
          if (!currentMap.has(prev.id)) {
            newlyClosed.push({
              ...prev,
              downloadSpeed: 0,
              uploadSpeed: 0,
            })
          }
        }

        this.previousConnections = currentMap
        const cappedActive = normalizedList.length > MAX_ACTIVE_CONNECTIONS
          ? normalizedList.slice(-MAX_ACTIVE_CONNECTIONS)
          : normalizedList
        this.activeConnections = cappedActive

        if (newlyClosed.length > 0) {
          this.closedConnections = [...newlyClosed, ...this.closedConnections].slice(0, MAX_CLOSED_CONNECTIONS)
        }
        this.downloadTotal = clash.downloadTotal
        this.uploadTotal = clash.uploadTotal
        if (typeof clash.memory === 'number') {
          this.memory = clash.memory
        }

        const historyPoint = this.appendHistory({
          ...(typeof clash.memory === 'number' ? { memory: clash.memory } : {}),
          connections: currentMap.size,
        })

        this.broadcast({
          type: 'connections',
          data: {
            activeConnections: this.activeConnections,
            closedAdded: newlyClosed,
            downloadTotal: this.downloadTotal,
            uploadTotal: this.uploadTotal,
            ...(typeof clash.memory === 'number' ? { memory: clash.memory } : {}),
            historyPoint,
          },
        })
      }
    })
    connectionsWs.on('close', onDisconnect)
    connectionsWs.on('error', () => {
      // handled on close
    })

    // 2. Traffic stream
    const trafficWs = openUpstreamWs(this.instance, '/traffic')
    this.trafficWs = trafficWs
    trafficWs.on('message', (data) => {
      if (this.stopped) return
      try {
        const payload = JSON.parse(data.toString()) as { up?: number; down?: number; upTotal?: number; downTotal?: number }
        this.traffic = payload
        const historyPoint = this.appendHistory({
          down: payload.down ?? 0,
          up: payload.up ?? 0,
        })
        this.broadcast({
          type: 'traffic',
          data: {
            traffic: this.traffic,
            historyPoint,
          },
        })
      } catch {
        // ignore malformed frame
      }
    })
    trafficWs.on('close', onDisconnect)
    trafficWs.on('error', () => {
      // handled on close
    })

    // 3. Memory stream (optional on older backends; failure does not tear down other streams)
    const memoryWs = openUpstreamWs(this.instance, '/memory')
    this.memoryWs = memoryWs
    memoryWs.on('message', (data) => {
      if (this.stopped) return
      try {
        const payload = JSON.parse(data.toString()) as { inuse?: number }
        if (typeof payload.inuse === 'number') {
          this.memory = payload.inuse
          const historyPoint = this.appendHistory({ memory: payload.inuse })
          this.broadcast({
            type: 'memory',
            data: {
              memory: payload.inuse,
              historyPoint,
            },
          })
        }
      } catch {
        // ignore malformed frame
      }
    })
    memoryWs.on('error', () => {
      // Memory stream is optional on some backends; ignore errors silently
    })

    // 4. Logs stream
    const logsWs = openUpstreamWs(this.instance, '/logs?level=info')
    this.logsWs = logsWs
    logsWs.on('message', (data) => {
      if (this.stopped) return
      try {
        const payload = JSON.parse(data.toString()) as { type?: string; payload?: string }
        if (typeof payload?.payload !== 'string') return
        if (payload.type === 'reset') {
          this.clearLogs()
          return
        }
        this.logSequence += 1
        const record: HubLogRecord = {
          seq: this.logSequence,
          time: new Date().toISOString(),
          type: payload.type === 'warn' ? 'warning' : payload.type ?? 'info',
          payload: payload.payload,
          connectionId: getSingBoxLogId(payload.payload),
        }
        this.logs = [...this.logs, record].slice(-MAX_LOGS)
        this.broadcast({ type: 'log', data: record })
      } catch {
        // ignore malformed frame
      }
    })
    logsWs.on('error', () => {
      // Logs stream errors do not tear down core telemetry
    })
  }
}

class InstanceHub {
  private readonly workers = new Map<string, InstanceWorker>()
  private readonly healthSubscribers = new Set<WebSocket>()

  init() {
    const stored = listStoredInstances()
    for (const instance of stored) {
      if (instance.api !== 'singbox') {
        this.startWorker(instance)
      }
    }
  }

  syncInstance(instance: StoredInstance) {
    this.stopWorker(instance.id)
    if (instance.api !== 'singbox') {
      this.startWorker(instance)
    }
    this.broadcastHealth()
  }

  removeInstance(id: string) {
    this.stopWorker(id)
    this.broadcastHealth()
  }

  subscribeInstance(id: string, ws: WebSocket) {
    const worker = this.workers.get(id)
    if (!worker) {
      ws.close(1008, 'Instance worker unavailable')
      return
    }
    worker.subscribe(ws)
  }

  subscribeHealth(ws: WebSocket) {
    this.healthSubscribers.add(ws)
    sendJson(ws, { type: 'health', data: this.getHealthMap() })
    const cleanup = () => {
      this.healthSubscribers.delete(ws)
    }
    ws.on('close', cleanup)
    ws.on('error', cleanup)
  }

  getHealthMap(): Record<string, HubHealthEntry> {
    const result: Record<string, HubHealthEntry> = {}
    for (const [id, worker] of this.workers.entries()) {
      result[id] = worker.getHealth()
    }
    return result
  }

  async refreshInstance(id: string): Promise<boolean> {
    const worker = this.workers.get(id)
    if (!worker) return false
    await worker.refreshNow()
    return true
  }

  clearInstanceLogs(id: string): boolean {
    const worker = this.workers.get(id)
    if (!worker) return false
    worker.clearLogs()
    return true
  }

  shutdown() {
    for (const worker of this.workers.values()) {
      worker.stop()
    }
    this.workers.clear()
    for (const ws of this.healthSubscribers) {
      try {
        ws.close(1001, 'Server shutting down')
      } catch {
        ws.terminate()
      }
    }
    this.healthSubscribers.clear()
  }

  private startWorker(instance: StoredInstance) {
    const worker = new InstanceWorker(instance, () => this.broadcastHealth())
    this.workers.set(instance.id, worker)
    worker.start()
  }

  private stopWorker(id: string) {
    const existing = this.workers.get(id)
    if (existing) {
      existing.stop()
      this.workers.delete(id)
    }
  }

  private broadcastHealth() {
    if (this.healthSubscribers.size === 0) return
    const payload = JSON.stringify({ type: 'health', data: this.getHealthMap() })
    for (const ws of this.healthSubscribers) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload)
        } catch {
          // ignore
        }
      }
    }
  }
}

export const hub = new InstanceHub()
