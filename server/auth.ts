import crypto from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { betterAuth } from 'better-auth'
import { APIError } from 'better-auth/api'
import { getMigrations } from 'better-auth/db/migration'
import { username } from 'better-auth/plugins'
import { countUsers, dataDir, db } from './db.js'

function loadOrCreateAuthSecret(): string {
  const envSecret = process.env.BETTER_AUTH_SECRET?.trim()
  if (envSecret && envSecret.length >= 32) return envSecret

  const secretPath = path.join(dataDir, '.auth-secret')
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, 'utf8').trim()
    if (existing.length >= 32) return existing
  }

  const generated = crypto.randomBytes(32).toString('hex')
  writeFileSync(secretPath, `${generated}\n`, { mode: 0o600 })
  return generated
}

function parseExtraOrigins(): string[] {
  const raw = process.env.DUAKBOARD_TRUSTED_ORIGINS || ''
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

const extraTrustedOrigins = parseExtraOrigins()

function resolveTrustedOrigins(request?: Request): string[] {
  const origins = new Set<string>(extraTrustedOrigins)
  if (request) {
    const host = request.headers.get('x-forwarded-host') || request.headers.get('host')
    if (host) {
      origins.add(`http://${host}`)
      origins.add(`https://${host}`)
    }
    try {
      const reqUrl = new URL(request.url)
      origins.add(reqUrl.origin)
    } catch {
      // ignore malformed URL
    }
  }
  return [...origins]
}

export const auth = betterAuth({
  database: db,
  secret: loadOrCreateAuthSecret(),
  basePath: '/api/auth',
  trustedOrigins: (request) => resolveTrustedOrigins(request),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    autoSignIn: true,
  },
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 32,
    }),
  ],
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // refresh daily
    cookieCache: {
      enabled: false,
    },
  },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 30,
    customRules: {
      '/sign-in/*': {
        window: 60,
        max: 5,
      },
    },
  },
  advanced: {
    cookiePrefix: 'duakboard',
  },
  databaseHooks: {
    user: {
      create: {
        before: async () => {
          if (countUsers() > 0) {
            throw new APIError('FORBIDDEN', {
              message: 'Single-user mode: registration is permanently disabled after initial setup.',
            })
          }
        },
      },
    },
  },
})

export function isAuthInitialized(): boolean {
  return countUsers() > 0
}

export async function ensureAuthSchema(): Promise<void> {
  const { runMigrations } = await getMigrations(auth.options)
  await runMigrations()
}
