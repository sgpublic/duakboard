import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import { auth, ensureAuthSchema, isAuthInitialized } from './auth.js'
import {
  createInstance,
  db,
  deleteInstance,
  getInstanceById,
  listInstances,
  updateInstance,
  validateInstancePayload,
} from './db.js'
import { hub } from './hub.js'
import { handleWsUpgrade, proxyInstanceHttp } from './proxy.js'
import type { UpsertInstancePayload } from './types.js'

const app = new Hono()

app.use('*', secureHeaders({
  crossOriginEmbedderPolicy: false,
}))

// Never cache dynamic API or auth responses
app.use('/api/*', async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
  c.header('Pragma', 'no-cache')
})

// Health check (public)
app.get('/api/health', (c) => c.json({ ok: true }))

// Setup status (public)
app.get('/api/auth/setup-status', (c) => {
  return c.json({ initialized: isAuthInitialized() })
})

// Single-user initial setup (public only when 0 users exist)
app.post('/api/auth/setup', async (c) => {
  if (isAuthInitialized()) {
    return c.json({ message: 'Admin account is already initialized.' }, 403)
  }

  let body: { username?: string; password?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ message: 'Invalid JSON payload.' }, 400)
  }

  const rawUsername = typeof body.username === 'string' ? body.username.trim() : ''
  const password = typeof body.password === 'string' ? body.password : ''

  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(rawUsername)) {
    return c.json({ message: 'Username must be 3-32 characters (letters, numbers, ., _, -).' }, 400)
  }
  if (password.length < 8 || password.length > 128) {
    return c.json({ message: 'Password must be between 8 and 128 characters.' }, 400)
  }

  const email = `${rawUsername.toLowerCase()}@local.duakboard`
  const signUpReq = new Request(new URL('/api/auth/sign-up/email', c.req.url), {
    method: 'POST',
    headers: new Headers({
      'content-type': 'application/json',
      origin: c.req.header('origin') || new URL(c.req.url).origin,
      host: c.req.header('host') || new URL(c.req.url).host,
      ...(c.req.header('x-forwarded-host') ? { 'x-forwarded-host': c.req.header('x-forwarded-host')! } : {}),
      ...(c.req.header('x-forwarded-proto') ? { 'x-forwarded-proto': c.req.header('x-forwarded-proto')! } : {}),
    }),
    body: JSON.stringify({
      name: rawUsername,
      username: rawUsername,
      email,
      password,
    }),
  })

  return auth.handler(signUpReq)
})

// Better Auth handler (sign-in, sign-out, get-session, change-password, etc.)
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))

// Auth guard for all instance & proxy APIs
app.use('/api/instances', async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ message: 'Unauthorized' }, 401)
  await next()
})
app.use('/api/instances/*', async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers })
  if (!session) return c.json({ message: 'Unauthorized' }, 401)
  await next()
})

// Instance CRUD & Hub control
app.get('/api/instances', (c) => {
  return c.json({ instances: listInstances() })
})

app.get('/api/instances/health', (c) => {
  return c.json({ health: hub.getHealthMap() })
})

app.post('/api/instances', async (c) => {
  let payload: UpsertInstancePayload
  try {
    payload = await c.req.json()
  } catch {
    return c.json({ message: 'Invalid JSON payload.' }, 400)
  }
  const error = validateInstancePayload(payload)
  if (error) return c.json({ message: error }, 400)

  const instance = createInstance(payload)
  const stored = getInstanceById(instance.id)
  if (stored) hub.syncInstance(stored)
  return c.json({ instance }, 201)
})

app.put('/api/instances/:id', async (c) => {
  const id = c.req.param('id')
  let payload: UpsertInstancePayload
  try {
    payload = await c.req.json()
  } catch {
    return c.json({ message: 'Invalid JSON payload.' }, 400)
  }
  const error = validateInstancePayload(payload)
  if (error) return c.json({ message: error }, 400)

  const updated = updateInstance(id, payload)
  if (!updated) return c.json({ message: 'Instance not found.' }, 404)
  const stored = getInstanceById(id)
  if (stored) hub.syncInstance(stored)
  return c.json({ instance: updated })
})

app.delete('/api/instances/:id', (c) => {
  const id = c.req.param('id')
  const deleted = deleteInstance(id)
  if (!deleted) return c.json({ message: 'Instance not found.' }, 404)
  hub.removeInstance(id)
  return c.body(null, 204)
})

app.post('/api/instances/:id/refresh', async (c) => {
  const id = c.req.param('id')
  const ok = await hub.refreshInstance(id)
  if (!ok) return c.json({ message: 'Instance worker not found.' }, 404)
  return c.json({ ok: true })
})

app.post('/api/instances/:id/logs/clear', (c) => {
  const id = c.req.param('id')
  const ok = hub.clearInstanceLogs(id)
  if (!ok) return c.json({ message: 'Instance worker not found.' }, 404)
  return c.json({ ok: true })
})

// HTTP Reverse Proxy for Clash REST & sing-box gRPC-Web
app.all('/api/instances/:id/proxy', async (c) => {
  const id = c.req.param('id')
  const instance = getInstanceById(id)
  if (!instance) return c.json({ message: 'Instance not found.' }, 404)
  const reqUrl = new URL(c.req.url)
  return proxyInstanceHttp(instance, '/', reqUrl.search, c.req.raw)
})

app.all('/api/instances/:id/proxy/*', async (c) => {
  const id = c.req.param('id')
  const instance = getInstanceById(id)
  if (!instance) return c.json({ message: 'Instance not found.' }, 404)

  const reqUrl = new URL(c.req.url)
  const prefix = `/api/instances/${encodeURIComponent(id)}/proxy`
  const rawPrefix = `/api/instances/${id}/proxy`
  let subPath = reqUrl.pathname
  if (subPath.startsWith(prefix)) {
    subPath = subPath.slice(prefix.length) || '/'
  } else if (subPath.startsWith(rawPrefix)) {
    subPath = subPath.slice(rawPrefix.length) || '/'
  }
  return proxyInstanceHttp(instance, subPath, reqUrl.search, c.req.raw)
})

// Static frontend hosting in production with explicit cache policies
const distDir = path.resolve(process.cwd(), 'dist')
if (existsSync(distDir)) {
  const indexHtmlPath = path.join(distDir, 'index.html')
  const serveIndexHtml = (c: Context) => {
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate')
    c.header('Pragma', 'no-cache')
    if (existsSync(indexHtmlPath)) {
      return c.html(readFileSync(indexHtmlPath, 'utf8'))
    }
    return c.text('Frontend build not found', 404)
  }

  app.get('/', (c) => serveIndexHtml(c))
  app.get('/index.html', (c) => serveIndexHtml(c))

  app.use('/assets/*', async (c, next) => {
    await next()
    if (c.res.status >= 200 && c.res.status < 300) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable')
    }
  })

  app.use('/*', async (c, next) => {
    await next()
    if (!c.req.path.startsWith('/api/') && !c.req.path.startsWith('/assets/') && c.res.status >= 200 && c.res.status < 300 && !c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', 'public, max-age=0, must-revalidate')
    }
  })

  app.use('/*', serveStatic({ root: './dist' }))

  app.get('*', (c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json({ message: 'Not found' }, 404)
    }
    return serveIndexHtml(c)
  })
}

async function main() {
  await ensureAuthSchema()
  hub.init()

  const host = process.env.HOST || '0.0.0.0'
  const port = Number(process.env.PORT || 3001)

  const server = serve({
    fetch: app.fetch,
    hostname: host,
    port,
  }, (info) => {
    console.log(`Duakboard server listening on http://${info.address}:${info.port}`)
  })

  server.on('upgrade', (req, socket, head) => {
    void handleWsUpgrade(req, socket, head)
  })

  const shutdown = () => {
    hub.shutdown()
    server.close(() => {
      db.close()
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((error) => {
  console.error('Failed to start Duakboard server:', error)
  process.exit(1)
})
