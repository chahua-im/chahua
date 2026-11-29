# Backend

The backend is a Rust/Axum service backed by PostgreSQL and Diesel. It serves
HTTP APIs, JSON-RPC operations, and real-time updates for the PWA and other clients.

## Application boundaries

| Layer | Responsibility |
| --- | --- |
| `src/main.rs`, `src/lib.rs`, `src/bootstrap.rs`, `src/config.rs`, `src/app.rs` | Binary entry point, library boundary, startup, configuration, and shared service ownership. |
| `src/transport/http/`, `src/transport/rpc/`, `src/transport/ws/` | HTTP and WebSocket transport, request decoding, session management, and response mapping. |
| `src/features/` | Domain-owned application services, queries, authorization, transactions, and post-commit publication. |
| `src/infra/` | Authentication, provider reads, media, search, push, realtime coordination, and metrics. |
| `src/dto/`, `src/models/`, `src/db/` | Wire contracts, domain-grouped database models, Diesel schema definitions, and database helpers. |

Configuration is resolved once at startup from optional TOML plus environment
overrides; secret values remain outside TOML. See [application configuration](../docs/local-setup.md#application-configuration).

HTTP handlers and RPC sessions share one `AppState` backed by `Arc<AppServices>`.
Application services are constructed once at startup with narrow dependencies;
they do not receive the entire `AppState`. Transport adapters delegate to these services.
HTTP database operations and DB-capable authentication run on blocking workers;
request-body streaming stays on the async side.

## Storage and integrations

- **PostgreSQL** owns chat data, membership, preferences, and persisted activity.
  Embedded Diesel migrations run before the server starts serving requests.
- **Discuz** currently supplies user profiles and group information. Authentication
  uses JWT sessions; application authorization is checked for each operation.
- **S3-compatible storage** holds media; **Meilisearch** provides message search.
- Background workers handle push delivery through Web Push/APNs, media processing,
  search indexing, activity persistence, and maintenance.

Mutations commit before publishing their resulting events. Client ownership changes
are synchronous; routine activity bookkeeping is buffered so analytics writes do not
block warmed requests. Its failure and durability boundaries are documented in the
[metrics catalog](docs/metrics.md#client-tracking-and-daily-activity).

## API schemas

The running server publishes HTTP contracts at `/api-docs/openapi.json` and
JSON-RPC contracts at `/api-docs/openrpc.json`. Both can also be exported offline
with `--export-api-schemas <directory>`. These schemas, DTOs, and focused feature
docs own endpoint and payload details; this overview does not duplicate them.

## JSON-RPC sessions

`/ws` supports JSON-RPC and the legacy ticket-based WebSocket protocol. JSON-RPC
sessions authenticate once and retain verified identity, while authorization and
revocation checks remain enforced during the session. HTTP remains available for
uploads, resource delivery, and external/service-token integrations.

## Client WebSocket controls

Clients report application activity and subscribe to scoped presence and
conversation updates. RPC contracts are defined in `src/transport/rpc/`; legacy command and
event types live in `src/dto/ws.rs`. Watch request IDs are optional correlation
values that clients can supply to reject stale snapshots.

## Scoped WebSocket presence

Presence combines a process-local connection registry with buffered and persisted
last-seen activity. Foreground state, connection liveness, and API activity are
separate concepts. Presence and live coordination currently assume a single backend
instance; multiple instances require shared coordination, not just sticky sessions.

## Individual presence privacy

Presence snapshots enforce discoverability, blocking, and reciprocal sharing
policies. Clients receive only the authorized exact or coarse state and must clear
information no longer included in their scope. Product behavior is described in the
[PWA requirements](../pwa/docs/requirements.md#在线状态与最近上线).

## Development

Use the shared [local development setup](../docs/local-setup.md) for infrastructure,
configuration, and launcher commands. Run `cargo build`, `cargo test`, and
`cargo clippy` from `backend/` as appropriate for the change.

## Further reading

- [Metrics and operational contracts](docs/metrics.md)
- [Durable message and native conversation-list sync](docs/message-sync.md)
- [Authentication and user-provider design](../docs/auth-provider/README.md)
- [Stickers](docs/stickers.md)
- [Speaking restrictions](docs/speaking-restrictions.md)
