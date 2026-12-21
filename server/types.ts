export type BackendKind = 'clash' | 'mihomo' | 'singbox'
export type BackendApiKind = 'clashapi' | 'singbox'

export type StoredInstance = {
  id: string
  label: string
  kind: BackendKind
  api: BackendApiKind
  protocol: 'http' | 'https'
  host: string
  port: string
  basePath: string
  token: string
  description: string
  createdAt: number
  updatedAt: number
}

export type PublicInstance = Omit<StoredInstance, 'token'> & {
  hasToken: boolean
}

export type UpsertInstancePayload = {
  label?: string
  kind?: BackendKind
  api?: BackendApiKind
  protocol?: 'http' | 'https'
  host: string
  port?: string
  basePath?: string
  token?: string
  clearToken?: boolean
  description?: string
}
