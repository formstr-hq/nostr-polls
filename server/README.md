# pollerama-web

A small gateway in front of the Pollerama SPA. It serves the existing build and
adds per-route link previews — no framework, no database, no external services.

- Serves the CRA build (`../build`) and its static assets.
- For share routes, resolves the event directly from relays and injects
  Open Graph / Twitter tags into the SPA shell.
- Humans get the same SPA; the app is unchanged.

```
reverse proxy → pollerama-web :8080
                  ├─ build/ (SPA + assets)
                  ├─ /note/:id, /feeds/articles/:id, /result/:id, /respond/:id
                  │    └─ resolve from relays → inject og:* → index.html
                  └─ /og-default.png (bundled 1200×630 card)
```

## Routes

| Route | Behaviour |
|---|---|
| `/note/:nevent` / `/note/:note` | kind 1 (post/reply) or 1068 (poll) preview |
| `/feeds/articles/:naddr` | kind 30023 preview |
| `/result/:id`, `/respond/:id` | poll preview |
| `/feeds/games/chess/game/:gameId?host=<pubkey>` | chess challenge preview: resolves the kind-33405 challenge and the creator's kind-0 profile, then renders "Name is challenging you to a game of chess" for a private link or direct challenge, "Name is challenging you to a private encrypted game of chess" for an encrypted link, or "Name is looking for a chess opponent" for an open challenge |
| `/p/:id` | `noindex,nofollow`, no preview |
| `/api/link-preview?url=` | OG metadata (JSON) for links inside notes; includes direct video files when the page exposes one |
| `/og-default.png` | bundled fallback card |
| `/.well-known/assetlinks.json` | Android App Links certificate proof (copied from `public/`) |
| `/healthz` | `{"ok":true}` |
| everything else | the SPA shell / static assets |

## Env

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | listen port |
| `STATIC_DIR` | `../build` | SPA output |
| `SITE_URL` | `http://localhost:8080` | canonical origin used for `og:url` |
| `NOSTR_RELAYS` | `wss://relay.formstr.app,wss://relay.damus.io,wss://relay.primal.net,wss://nos.lol,wss://relay.nostr.wirednet.jp,wss://nostr-01.yakihonne.com,wss://nostr21.com` | fallback relays; reference relay hints win |
| `RELAY_TIMEOUT_MS` | `10000` | per-lookup relay timeout |
| `PREVIEW_CACHE_MS` | `86400000` | in-memory preview TTL |
| `PREVIEW_CACHE_MAX` | `5000` | max cached previews |
| `CHESS_PREVIEW_CACHE_MS` | `60000` | in-memory chess invite preview TTL |
| `CHESS_PREVIEW_CACHE_MAX` | `1000` | max cached chess invite previews |
| `DEFAULT_OG_IMAGE` | `${SITE_URL}/og-default.png` | override the fallback card |
| `SITE_NAME` | `Pollerama` | `og:site_name` |
| `APP_TITLE` | `Pollerama — The fun Nostr client` | title for the homepage and other non-event pages |
| `DEFAULT_DESCRIPTION` | `Polls, notes, articles, music, movies, games and topics — all on Nostr.` | description for the homepage and other non-event pages |
| `LINK_PREVIEW_TIMEOUT_MS` | `6000` | per-request timeout for `/api/link-preview` |
| `LINK_PREVIEW_CACHE_MS` | `21600000` | in-memory link-preview TTL |
| `LINK_PREVIEW_CACHE_MAX` | `5000` | max cached link previews |

## Local

```bash
yarn install --frozen-lockfile
yarn build
(cd server && npm ci)   # the gateway sidecar uses npm
SITE_URL=http://localhost:8080 node server/index.mjs

curl -s http://localhost:8080/note/<identifier> | grep -oE 'property="og:[^"]*" content="[^"]*"'
curl -s 'http://localhost:8080/feeds/games/chess/game/<gameId>?host=<creatorPubkey>' | grep -oE '<title>[^<]*</title>|property="og:title" content="[^"]*"'
curl -sI http://localhost:8080/og-default.png
curl -s http://localhost:8080/healthz
```

## Deploy

```bash
docker compose up -d --build
```

Set `SITE_URL` to the public origin. The service binds to `127.0.0.1:8080`, so
put any reverse proxy in front of it. No hostnames, certificates or upstream
configuration are committed here.

The build retries slow registry fetches and falls back to the npm lockfile. If
npmjs is consistently slow from the build host, use a mirror:

```bash
NPM_MIRROR=https://registry.npmmirror.com docker compose build
```

**Small production hosts should not build.** The runtime image is ~232 MB, but
the build stage installs ~1.4 GB of `node_modules` and can OOM or fill the disk.
Build locally/CI and ship the image instead:

```bash
HOST=root@your-server REMOTE_DIR=/opt/nostr-polls ./scripts/deploy-web.sh
```

See `docs/deploy.md` for the full deploy/recovery notes.

## Behaviour

- resolved preview: `x-preview: hit`, `Cache-Control: public, s-maxage=300, stale-while-revalidate=86400`
- miss/timeout: generic branded head, `Cache-Control: no-store` (so it is retried)
- injected values are HTML-escaped; images must be `http(s)`
- share previews for notes/articles/polls include `og:video` when the content
  contains a direct video URL (`.mp4`, `.webm`, `.ogv`, `.ogg`, `.mov`, `.m4v`)
- private `/p/...` is `noindex,nofollow`
- previews are cached in memory for `PREVIEW_CACHE_MS`
- `/api/link-preview` only fetches public `http(s)` hosts: private, loopback and
  link-local addresses are rejected at DNS-lookup time (every redirect hop
  included), responses must be HTML, and at most 2 MB of the page is read.
  The Android app doesn't use it; it fetches pages natively via CapacitorHttp.

## Limits

- No sitemap/enumeration; previews resolve by identifier only.
- Some relays do not serve older events by id; those fall back to the generic card.
- The fallback card is `server/assets/og-default.png` (1200×630).
