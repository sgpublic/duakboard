import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { fromNodeHeaders } from 'better-auth/node'
import { WebSocket, WebSocketServer } from 'ws'
import { auth } from './auth.js'
import { getInstanceById } from './db.js'
import { hub } from './hub.js'
import type { StoredInstance } from './types.js'

function normalizeBasePath(basePath: string): string {
  if (!basePath || basePath === '/') return ''
  return `/${basePath.replace(/^\/+|\/+$/g, '')}`
}

function normalizeHost(host: string): string {
  const value = host.trim()
  if (!value) return ''
  if (value.startsWith('[') && value.endsWith(']')) return value
  return value.includes(':') ? `[${value}]` : value
}

export function buildInstanceBaseUrl(instance: Pick<StoredInstance, 'protocol' | 'host' | 'port' | 'basePath'>): string {
  const host = normalizeHost(instance.host)
  const port = instance.port.trim()
  return `${instance.protocol}://${host}${port ? `:${port}` : ''}${normalizeBasePath(instance.basePath)}`
}

export function buildUpstreamHttpUrl(instance: StoredInstance, subPath: string, search: string): string {
  const normalizedPath = subPath.startsWith('/') ? subPath : `/${subPath}`
  return `${buildInstanceBaseUrl(instance)}${normalizedPath}${search}`
}

export function buildUpstreamWsUrl(instance: StoredInstance, subPath: string, search: string): URL {
  const url = new URL(buildUpstreamHttpUrl(instance, subPath, search))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  if (instance.api !== 'singbox' && instance.token) {
    url.searchParams.set('token', instance.token)
  }
  return url
}

const HOP_BY_HOP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'authorization',
  'origin',
  'referer',
  'content-length',
  'accept-encoding',
])

const HOP_BY_HOP_RES_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'set-cookie',
])

export async function proxyInstanceHttp(
  instance: StoredInstance,
  subPath: string,
  search: string,
  request: Request,
): Promise<Response> {
  const targetUrl = buildUpstreamHttpUrl(instance, subPath, search)
  const headers = new Headers()

  request.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_REQ_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value)
    }
  })

  headers.set('accept-encoding', 'identity')
  if (instance.token) {
    headers.set('authorization', `Bearer ${instance.token}`)
  }

  const method = request.method.toUpperCase()
  const hasBody = method !== 'GET' && method !== 'HEAD' && request.body != null

  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
    signal: request.signal,
    redirect: 'manual',
  }

  if (hasBody) {
    init.body = request.body
    init.duplex = 'half'
  }

  let upstream: Response
  try {
    upstream = await fetch(targetUrl, init)
  } catch (error) {
    if (request.signal.aborted) {
      return new Response(null, { status: 499 })
    }
    const message = error instanceof Error ? error.message : 'Failed to connect to upstream instance'
    return Response.json({ message }, { status: 502 })
  }

  const responseHeaders = new Headers()
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_RES_HEADERS.has(key.toLowerCase())) {
      responseHeaders.set(key, value)
    }
  })

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  })
}

function injectSingBoxWsAuthMetadata(data: Buffer, token: string): Buffer {
  const text = data.toString('utf8')
  const lines = text
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.toLowerCase().startsWith('authorization:'))
  if (token) {
    lines.push(`Authorization: Bearer ${token}`)
  }
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8')
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string) {
  socket.write(`HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`)
  socket.destroy()
}

const wsServer = new WebSocketServer({ noServer: true })

export async function handleWsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  let url: URL
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  } catch {
    rejectUpgrade(socket, 400, 'Bad Request')
    return
  }

  const isHealthStream = url.pathname === '/api/events/health'
  const subscribeMatch = url.pathname.match(/^\/api\/instances\/([^/]+)\/subscribe$/)
  const proxyMatch = url.pathname.match(/^\/api\/instances\/([^/]+)\/ws(\/.*)?$/)

  if (!isHealthStream && !subscribeMatch && !proxyMatch) {
    rejectUpgrade(socket, 404, 'Not Found')
    return
  }

  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    })
    if (!session) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
  } catch {
    rejectUpgrade(socket, 401, 'Unauthorized')
    return
  }

  if (isHealthStream) {
    wsServer.handleUpgrade(req, socket, head, (clientWs) => {
      hub.subscribeHealth(clientWs)
    })
    return
  }

  if (subscribeMatch) {
    const instanceId = decodeURIComponent(subscribeMatch[1])
    const instance = getInstanceById(instanceId)
    if (!instance) {
      rejectUpgrade(socket, 404, 'Instance Not Found')
      return
    }
    wsServer.handleUpgrade(req, socket, head, (clientWs) => {
      hub.subscribeInstance(instanceId, clientWs)
    })
    return
  }

  const instanceId = decodeURIComponent(proxyMatch![1])
  const subPath = proxyMatch![2] || '/'
  const instance = getInstanceById(instanceId)
  if (!instance) {
    rejectUpgrade(socket, 404, 'Instance Not Found')
    return
  }

  const upstreamUrl = buildUpstreamWsUrl(instance, subPath, url.search)
  const isNativeSingBox = instance.api === 'singbox'
  const protocols = isNativeSingBox ? ['grpc-websockets'] : undefined

  wsServer.handleUpgrade(req, socket, head, (clientWs) => {
    const upstreamHeaders: Record<string, string> = {}
    if (!isNativeSingBox && instance.token) {
      upstreamHeaders.Authorization = `Bearer ${instance.token}`
    }

    const upstreamWs = protocols
      ? new WebSocket(upstreamUrl.toString(), protocols, { headers: upstreamHeaders })
      : new WebSocket(upstreamUrl.toString(), { headers: upstreamHeaders })

    const pendingClientMessages: { data: Buffer; isBinary: boolean }[] = []
    let firstFrameProcessed = false

    const closeBoth = (code?: number, reason?: string) => {
      const safeCode = code && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
        ? code
        : 1000
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        try {
          clientWs.close(safeCode, reason)
        } catch {
          clientWs.terminate()
        }
      }
      if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
        try {
          upstreamWs.close(safeCode, reason)
        } catch {
          upstreamWs.terminate()
        }
      }
    }

    const forwardToUpstream = (raw: Buffer, isBinary: boolean) => {
      let payload = raw
      if (isNativeSingBox && !firstFrameProcessed) {
        firstFrameProcessed = true
        payload = injectSingBoxWsAuthMetadata(raw, instance.token)
      }
      upstreamWs.send(payload, { binary: isBinary })
    }

    upstreamWs.on('open', () => {
      while (pendingClientMessages.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const queued = pendingClientMessages.shift()!
        forwardToUpstream(queued.data, queued.isBinary)
      }
    })

    upstreamWs.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary })
      }
    })

    upstreamWs.on('close', (code, reason) => {
      closeBoth(code, reason.toString())
    })

    upstreamWs.on('error', () => {
      closeBoth(1011, 'Upstream connection error')
    })

    clientWs.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data)

      if (upstreamWs.readyState === WebSocket.OPEN) {
        forwardToUpstream(buf, isBinary)
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        pendingClientMessages.push({ data: buf, isBinary })
      }
    })

    clientWs.on('close', (code, reason) => {
      closeBoth(code, reason.toString())
    })

    clientWs.on('error', () => {
      closeBoth(1011, 'Client connection error')
    })
  })
}
