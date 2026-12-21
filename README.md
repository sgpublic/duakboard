# Duakboard

Full-stack React + Node.js dashboard for Clash-compatible panel APIs and native sing-box deployments.

## Stack

- **Frontend**: React, Vite, TypeScript, Radix Dialog
- **Backend**: Node.js, Hono, Better Auth (single-user authentication), SQLite (`better-sqlite3`), `ws`
- **Package manager**: pnpm

## What is here

- **Single-user authentication**: First-run administrator initialization, `scrypt` password hashing, SQLite-backed sessions with `HttpOnly` / `SameSite=Lax` cookies, brute-force rate limiting, CSRF protection, and authenticated WebSocket upgrades
- **Server-side instance storage**: Multiple Clash / Mihomo / sing-box instances persisted in SQLite with masked API tokens (never returned to the browser)
- **Full backend proxy**: All Clash REST/WebSocket streams and native sing-box gRPC-Web/WebSocket streams are proxied through the backend with automatic token injection
- **Dashboard views**: Overview, Proxies, Connections, Logs, Services, and Settings
- **Responsive layout**: Single-column layout with business-style light/dark themes

## Development

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts both the Vite frontend dev server (proxying `/api` HTTP & WebSocket requests) and the `tsx` backend server (`127.0.0.1:3001`).

## Production Build & Run

```bash
pnpm build
pnpm start
```

The backend serves both `/api/*` endpoints and the built frontend `dist/` on `http://0.0.0.0:3001` by default.

## Docker

Tag pushes matching `v*` automatically build and publish multi-arch (`linux/amd64`, `linux/arm64`) images to GitHub Container Registry (`ghcr.io`).

```bash
docker run -d \
  --name duakboard \
  -p 3001:3001 \
  -v $(pwd)/data:/app/data \
  ghcr.io/<owner>/duakboard:latest
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Listen address |
| `PORT` | `3001` | Listen port |
| `DUAKBOARD_DB_PATH` | `./data/duakboard.db` | SQLite database file path |
| `BETTER_AUTH_SECRET` | Auto-generated in `data/.auth-secret` | Session signing secret (min 32 chars) |
| `DUAKBOARD_TRUSTED_ORIGINS` | _(empty)_ | Optional comma-separated trusted origins when behind a reverse proxy |

## API coverage

The client follows the API surface used by zashboard and keeps all requests scoped to the selected instance through the backend proxy. The Settings page derives its visible capability list from the configured backend, API surface, and the version returned by `/version`; unsupported or too-old capabilities are omitted from the UI.

- Version, configs, config reload/update, Geo data, DNS queries, fake-IP and DNS cache flush
- Proxies, proxy selection/deletion, node/group/provider latency tests and provider updates
- Rules, rule providers, rule enable/disable actions, and reFind UUID rule actions
- Connections, close-all, close-by-id, smart connection blocking, and raw Clash connection snapshots
- `traffic`, `memory`, `connections`, and `logs` WebSocket streams
- Core/UI maintenance, zashboard storage sync, and optional smart/honk extension helpers
- Native sing-box service status, network quality, STUN, Tailscale, Taildrop, USB/IP, VPN auth, notifications, and duplex stream operations

## Notes

- This project was started with heavy AI assistance and is expected to keep evolving that way.
- The current API layer follows the Clash-style panel contract used by zashboard as a reference.
