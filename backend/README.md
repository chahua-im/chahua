# Backend

The backend is a Rust/Axum service backed by PostgreSQL and Diesel. It serves
HTTP APIs, JSON-RPC operations, and real-time updates for the PWA and other clients.

## Application boundaries

| Layer | Responsibility |
| --- | --- |
| `src/main.rs`, `src/config.rs`, `src/startup.rs`, `src/state.rs` | Server lifecycle, configuration, dependency wiring, and shared state. |
| `src/transport/http/` | Routes, request extraction, middleware, external integrations, HTTP errors, and OpenAPI. |
| `src/transport/rpc/` | JSON-RPC sessions, dispatch, method parameters, notifications, and OpenRPC. |
| `src/transport/ws/` | WebSocket upgrade, protocol selection, frames, and legacy commands. |
| `src/features/` | Each feature owns its application operations, policy, database queries, and integrations. Its `dto` module defines the wire types other features and transports can use. |
| `src/services/` | Shared infrastructure: event catalog, connection registry, background work, and synchronization utilities. |
| `src/models.rs`, `src/schema/` | Database models and Diesel schema definitions. |

Configuration is resolved once at startup from optional TOML plus environment
overrides; secret values remain outside TOML. See [application configuration](../docs/local-setup.md#application-configuration).

HTTP and RPC call the same feature API handles. Each feature's `api` module
owns request validation, authorization and orchestration. Internal queries and
mutations stay private to the feature or use `pub(in crate::features)` for
cross-feature access. Workers use dedicated entry points. Startup constructs
each handle once with only its dependencies, not the entire `AppState`.
Private tests live in separate files under the module that owns the behavior.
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
sessions authenticate once and retain verified identity. Each operation derives
an `Actor` from that identity. Operations that support service tokens use
`Principal` to enforce delegation and permissions. `ChatMember` and `ChatAdmin`
represent a permission snapshot for one operation, never a session cache.
An authorized operation may finish after membership changes. The next operation
checks access again. Transactional write rules and session revocation checks
still apply. HTTP remains available for
uploads, resource delivery, and external/service-token integrations.

## Client WebSocket controls

Clients report application activity and subscribe to scoped presence and
conversation updates. The two protocols use the same feature-owned watch parameters
and event payloads. `src/services/events.rs` maps each payload to its event name.
Clients can use watch request IDs to reject stale snapshots.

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

- [Client API deprecation inventory](docs/api-deprecations.md)
- [Metrics and operational contracts](docs/metrics.md)
- [Durable message and native conversation-list sync](docs/message-sync.md)
- [Authentication and user-provider design](../docs/auth-provider/README.md)
- [Stickers](docs/stickers.md)
- [Speaking restrictions](docs/speaking-restrictions.md)
