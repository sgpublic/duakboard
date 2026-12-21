import crypto from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { BackendApiKind, BackendKind, PublicInstance, StoredInstance, UpsertInstancePayload } from './types.js'

const defaultDbPath = path.resolve(process.cwd(), 'data/duakboard.db')
export const dbPath = process.env.DUAKBOARD_DB_PATH
  ? path.resolve(process.env.DUAKBOARD_DB_PATH)
  : defaultDbPath
export const dataDir = path.dirname(dbPath)

mkdirSync(dataDir, { recursive: true })

export const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

db.exec(`
  CREATE TABLE IF NOT EXISTS instances (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    kind TEXT NOT NULL,
    api TEXT NOT NULL DEFAULT 'clashapi',
    protocol TEXT NOT NULL DEFAULT 'http',
    host TEXT NOT NULL,
    port TEXT NOT NULL DEFAULT '',
    base_path TEXT NOT NULL DEFAULT '',
    token TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`)

type InstanceRow = {
  id: string
  label: string
  kind: string
  api: string
  protocol: string
  host: string
  port: string
  base_path: string
  token: string
  description: string
  created_at: number
  updated_at: number
}

function normalizeKind(kind: unknown, api: BackendApiKind): BackendKind {
  if (api === 'singbox') return 'singbox'
  if (kind === 'clash' || kind === 'mihomo' || kind === 'singbox') return kind
  return 'mihomo'
}

function normalizeApi(api: unknown): BackendApiKind {
  return api === 'singbox' ? 'singbox' : 'clashapi'
}

function normalizeProtocol(protocol: unknown): 'http' | 'https' {
  return protocol === 'https' ? 'https' : 'http'
}

function rowToStoredInstance(row: InstanceRow): StoredInstance {
  const api = normalizeApi(row.api)
  return {
    id: row.id,
    label: row.label,
    kind: normalizeKind(row.kind, api),
    api,
    protocol: normalizeProtocol(row.protocol),
    host: row.host,
    port: row.port,
    basePath: row.base_path,
    token: row.token,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function toPublicInstance(instance: StoredInstance): PublicInstance {
  const { token, ...rest } = instance
  return {
    ...rest,
    hasToken: token.length > 0,
  }
}

export function validateInstancePayload(payload: UpsertInstancePayload): string | null {
  if (!payload || typeof payload !== 'object') return 'Invalid request payload.'
  const host = typeof payload.host === 'string' ? payload.host.trim() : ''
  if (!host) return 'Host is required.'
  const port = typeof payload.port === 'string' ? payload.port.trim() : ''
  if (port && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    return 'Port must be a number between 1 and 65535.'
  }
  return null
}

const listStmt = db.prepare('SELECT * FROM instances ORDER BY created_at ASC')
const getStmt = db.prepare('SELECT * FROM instances WHERE id = ?')
const insertStmt = db.prepare(`
  INSERT INTO instances (id, label, kind, api, protocol, host, port, base_path, token, description, created_at, updated_at)
  VALUES (@id, @label, @kind, @api, @protocol, @host, @port, @base_path, @token, @description, @created_at, @updated_at)
`)
const updateStmt = db.prepare(`
  UPDATE instances
  SET label = @label,
      kind = @kind,
      api = @api,
      protocol = @protocol,
      host = @host,
      port = @port,
      base_path = @base_path,
      token = @token,
      description = @description,
      updated_at = @updated_at
  WHERE id = @id
`)
const deleteStmt = db.prepare('DELETE FROM instances WHERE id = ?')

export function listInstances(): PublicInstance[] {
  const rows = listStmt.all() as InstanceRow[]
  return rows.map((row) => toPublicInstance(rowToStoredInstance(row)))
}

export function listStoredInstances(): StoredInstance[] {
  const rows = listStmt.all() as InstanceRow[]
  return rows.map(rowToStoredInstance)
}

export function getInstanceById(id: string): StoredInstance | null {
  const row = getStmt.get(id) as InstanceRow | undefined
  return row ? rowToStoredInstance(row) : null
}

export function createInstance(payload: UpsertInstancePayload): PublicInstance {
  const now = Date.now()
  const api = normalizeApi(payload.api)
  const host = payload.host.trim()
  const port = (payload.port ?? '').trim()
  const id = `inst_${crypto.randomBytes(8).toString('hex')}`
  const row: InstanceRow = {
    id,
    label: (payload.label ?? '').trim() || `${host}${port ? `:${port}` : ''}`,
    kind: normalizeKind(payload.kind, api),
    api,
    protocol: normalizeProtocol(payload.protocol),
    host,
    port,
    base_path: (payload.basePath ?? '').trim(),
    token: (payload.token ?? '').trim(),
    description: (payload.description ?? '').trim(),
    created_at: now,
    updated_at: now,
  }
  insertStmt.run(row)
  return toPublicInstance(rowToStoredInstance(row))
}

export function updateInstance(id: string, payload: UpsertInstancePayload): PublicInstance | null {
  const existing = getInstanceById(id)
  if (!existing) return null

  const now = Date.now()
  const api = normalizeApi(payload.api ?? existing.api)
  const host = payload.host.trim()
  const port = (payload.port ?? '').trim()

  let nextToken = existing.token
  if (payload.clearToken) {
    nextToken = ''
  } else if (typeof payload.token === 'string' && payload.token.trim().length > 0) {
    nextToken = payload.token.trim()
  }

  const row: InstanceRow = {
    id,
    label: (payload.label ?? '').trim() || `${host}${port ? `:${port}` : ''}`,
    kind: normalizeKind(payload.kind ?? existing.kind, api),
    api,
    protocol: normalizeProtocol(payload.protocol ?? existing.protocol),
    host,
    port,
    base_path: (payload.basePath ?? '').trim(),
    token: nextToken,
    description: (payload.description ?? '').trim(),
    created_at: existing.createdAt,
    updated_at: now,
  }
  updateStmt.run(row)
  return toPublicInstance(rowToStoredInstance(row))
}

export function deleteInstance(id: string): boolean {
  const result = deleteStmt.run(id)
  return result.changes > 0
}

export function countUsers(): number {
  try {
    const row = db.prepare('SELECT COUNT(*) as count FROM "user"').get() as { count: number } | undefined
    return row?.count ?? 0
  } catch {
    return 0
  }
}
