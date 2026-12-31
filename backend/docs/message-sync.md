# Message sync, version 1

Status: Implemented (v1).

Both protocols on `/ws` can opt in. A ticket client adds `messageSync: 1` to
its `auth` frame and receives `messageSyncHello` with `{version: 1}` before any
other server frame. A JSON-RPC client adds `messageSync: 1` to its
`session.open` with a token, and enables sync only if the authenticated result
echoes `messageSync: 1`. A development client requests the same capability on
`auth.createDevSession` after anonymous `session.open`, and enables sync only
if the binding result echoes `messageSync: 1`. Anonymous sessions do not enable
sync. Non-negotiating clients keep legacy history and live message events.

Message and chat IDs are decimal Snowflake strings. Page `requestId` is an
unsigned 64-bit JSON integer (`u64`). JavaScript clients must keep their
request IDs within the safe integer range.

```mermaid
sequenceDiagram
    participant S as Sender (old or new)
    participant DB as Backend + PostgreSQL
    participant A as Sync client
    participant L as Legacy client
    S->>DB: Existing send, same clientGeneratedId
    Note over DB: Trigger queues change; head allocated at commit
    DB-->>S: Existing send result
    Note over DB: Post-commit broadcast marks the chat dirty
    par Legacy delivery
        DB-->>L: Existing message frame
    and Sync delivery
        DB-->>A: Batch C → D
        Note over A: Apply, then keep D
    end
    A->>DB: Reconnect with D
    alt Retained and authorized
        DB-->>A: Missed changes, Ready; no history request
    else No continuous path
        DB-->>A: Reset; live tail starts now
        A->>DB: messageSyncPage for the visible chat only
    end
```

## Capture

PostgreSQL triggers capture every writer, including an older backend binary
after rollback. At commit, the triggers allocate one log position per changed
chat per transaction. The main timeline and threads share the chat's log.

On the next read, a soft-deleted live attachment retains its metadata, required
URL, dimensions and album position, and has `state: "unavailable"`; available
attachments emit `"available"`. Reply and list previews expose attachment
kind and an optional `fileName` for single-file messages. Media, grouped files
and notification previews omit names. Missing state in older payloads decodes as `"available"`. A deleted
message still redacts every attachment. Attachment browsing remains available-only.

Attachment expiration alone does not produce a message-sync update or invalidate
cached messages. A client with an older cached URL may receive a 404. When a
read reports an attachment unavailable, message bubbles and the media viewer
should render a placeholder instead of offering media actions.

Messages reference shared media through `message_attachments`, with a separate
position for each message. Recalling a message removes its links, not the shared
attachment. Editing one message changes only its links and positions. A single
forward references the same attachment rows; media availability applies to every
linked message. Unlinked media is not automatically deleted.

Saved message and full forwarded bundle snapshots retain only attachment IDs
in capture order. Reads resolve current attachment metadata and availability in
a batch, without consulting the original message's links or requiring access to
its chat. Unavailable rows retain their display slots; missing rows are omitted.
Legacy full attachment snapshots remain readable by ID. Compact forwarded
bundle previews retain the captured attachment kind, so they may still say
image after the media becomes unavailable. Saving a new snapshot preserves
unavailable slots. Creating a new single or merged forward from a
live message with an unavailable attachment fails with a bad-request error
rather than dropping or reviving it. An edit may retain an unavailable
attachment already linked to that message, but cannot reattach one after
removal or attach a deleted upload.

The log retains changes for 72 hours by default. Set `[message_sync].retention_hours`
or override it with `MESSAGE_SYNC_RETENTION_HOURS`. Replay returns `tooLarge`
above 1,024 positions or 1,024 distinct message IDs in one chat.

After commit, the in-process connection registry marks the affected chat dirty
for all attached sync connections, even if the legacy recipients exclude them.
This wake path requires a single backend process.

## Client checkpoints

A cursor is an opaque checkpoint for one account and chat, not a message ID,
send acknowledgement or read receipt. Keep it only after applying the frame.
Do not parse or modify it.
Leaving and rejoining a group changes the membership time and invalidates
the old message checkpoint. A DM remains readable between friendships.
Its checkpoint uses the original chat creation time, so renewing a friendship
alone does not reset message history. Group checkpoints include effective
membership-message visibility. A role, group policy or account preference change
only affects this part of the checkpoint when it changes what the viewer can see.
DM checkpoints ignore membership-message preferences.
For when to report messages as read, see the [client read-position rules](../../docs/badges.md#when-to-advance-the-read-position).

Apple clients persist checkpoints with their local message cache. The Progressive
Web App (PWA) keeps checkpoints and recent windows in tab memory; a reload or new
tab loads history normally. A checkpoint alone does not prove that a local window
covers the requested position. Render eligible local rows while checking that proof.

## Resume and live changes

Send `messageSyncResume` (`messageSync.resume` in RPC) with
`{chats: [{chatId, cursor?}], last, priorityChatId?}`. Send at most 128 entries
per chunk and end with `last: true`, including for an empty manifest. Later
entries for a chat replace earlier ones. The cumulative manifest is bounded
by the RPC frame limit. A malformed manifest or a second resume after `last`
is a protocol error.

The server attaches the listed chats and the account's remaining memberships
before reading any chat head. It processes the priority chat first, then the
rest by ascending chat ID:

- `messageSyncBatch {chatId, from, to, changes}` advances a continuous cursor.
  `from` must equal the client's installed checkpoint. Each change is either
  `{kind: "upsert", appeared, message}` or `{kind: "delete", messageId,
  threadRootId}` (`threadRootId` is null for a main-timeline message). A batch
  may be empty. Apply all changes before installing `to`; replay brings each ID
  to its current viewer-specific state, not through every intervening revision.
- `messageSyncReady {chatId, cursor}` follows a continuous resume, with or
  without a batch. It repeats the checkpoint. Subsequent live advances do not
  emit `Ready`.
- `messageSyncReset {chatId, cursor, reason, messagesUnchanged?}` replaces the checkpoint when
  continuous replay is unavailable. Reasons are `noBaseline`, `invalidCursor`,
  `epochChanged`, `visibilityChanged`, `expired`, and `tooLarge`. Obtain a fresh
  timeline window. Requesting only newer messages cannot repair old deletions.
  On `visibilityChanged` the server includes `messagesUnchanged: true` only if
  the previous checkpoint was at the current message revision. Clients may then
  retain inbox previews while discarding timeline rows under the old policy.
- `messageSyncRevoked {chatId}` means the account is no longer a member. Drop
  the checkpoint and locally retained data. During resume, only explicitly
  listed chats can be revoked.
- `messageSyncResumed {}` is ticket-only. It follows all per-chat frames for
  the final resume chunk, including an empty manifest. JSON-RPC sends the final
  call's `{}` result instead.

Ticket events use `{type, payload}`; RPC uses `events.<type>` with the payload
as params. Other protocols for lists, pins, unread state, presence, and send
acknowledgements are unchanged. A delivery failure closes the connection;
resume from the last checkpoint actually applied.

## History pages

After `messageSyncResumed` (or the final JSON-RPC resume result), send
`messageSyncPage` (`messageSync.page`) with
`{requestId, chatId, threadId?, before?, after?, around?, max?}`. This uses the
same window semantics as ordinary history, capped at a requested size of 100.
Any needed `Batch` or `Reset` comes first. Then `messageSyncPageResult
{requestId, chatId, at, page}` returns history from that same snapshot, with
`at` equal to the installed checkpoint. Both `at` and `page` are null for an
unattached or inaccessible chat. If the server discovers that a membership
was lost, `Revoked` precedes the null result. RPC controls return `{}` after
all events for the call have been enqueued.

## Group thread discovery

After message sync resumes, send `threadDiscovery.snapshot` (ticket frame
`threadDiscoverySnapshot`) with `{requestId, chatId}` to load and watch the
group currently on screen. This call opts in one chat per connection. A
successful request replaces the preceding watch without changing personal
subscriptions, read progress or the chat list. Both transports use the same
ordering as history pages. The RPC acknowledgement is `{}`.

The `threadDiscoverySnapshot` event contains `requestId`, `chatId`, `at`,
`serverNow` and `items`. Only install the latest requested result on the same
connection when `at` matches the applied checkpoint. An empty array with a
checkpoint means a valid group with no active threads. A null checkpoint and
empty array indicate a stopped watch or an unavailable group, including DMs.
To release a watch, send the same call with `stop: true` and its chat ID.
Stopping an older chat leaves a newer watch intact.

Each item has `threadRootId`, `rootPreview`, `replyCount` and `activity`.
A withdrawn root with live replies has a null preview. Order by descending
`activity.lastReplyAt` then ascending root ID. In the watched group's
`messageSyncBatch`, apply top-level upserts even outside the loaded timeline.
Replace the item from the root message and its `threadInfo` when
`threadInfo.activity` is present. Otherwise remove the item, including
when the last reply disappears. A root delete removes the item as well.
Do not derive removals from ordinary history pages or a deleted reply alone.

Activity timestamps are absolute UTC instants. Published, non-system replies
use server creation time even for delayed audio. Each publication earns a
window based on the live reply count, five minutes through 10 replies,
15 minutes at 100 and 30 minutes from 500, interpolated linearly.
A recall reduces `replyCount` but preserves `lastReplyAt` and all deadlines
while any replies remain. A subsequent publication can extend `activeUntil`
but cannot shorten it. When the last reply disappears, remove the thread.
`warmUntil` and `hotUntil` represent three and six distinct authors within
five minutes, including authors of recalled replies. Ignore missing or
expired thresholds. Use `serverNow` to
calibrate expiry locally. Expiration alone produces no event or fetch.

On continuous reconnect, include `threadDiscoveryChatId` with the cached
chat cursor in `messageSync.resume` to receive activity during catch-up.
A reset invalidates that baseline. Fetch one new snapshot for the visible
group after resume. On revocation discard the group state immediately.
Clients without a watch keep the existing payload shape.

### Thread notices in group history

Regardless of the activity watch, one published ordinary reply can produce
a top-level system message in its transaction. With no live replies,
`thread_started` requires a root at least 24 hours old and no other published
ordinary reply in the preceding 24 hours. With live replies, `thread_revived`
requires at least 168 hours of silence. Both checks use creation times and
include recalled replies. The sender is the triggering reply's author.

`systemLinks.threadIntervalDays` records whole 24-hour periods from the root
for a start or from the previous published reply for a revival, ending at the
triggering reply's creation time. Older events can lack this field.

`systemLinks.messageId` identifies the root. `threadTargetPreview` contains its
current preview while there is a thread. A deleted preview remains navigable.
When the preview is missing, show the event without a link. Apply root changes
to loaded notices, including when a thread loses its final live reply.
Keep every event ID in history but exclude these two kinds from chat previews,
ordering, notifications and unread counts. Unknown clients can display the
fallback text. No additional subscription or fetch is required.

## Native conversation list

Authenticated native clients use `GET /chats/difference?cursor=…` for one
account-level checkpoint over active and archived chats and subscribed threads.
The standalone chat and thread lists and per-chat message checkpoints are
independent. Deploy the matching Apple client with the new difference format
and discard its old list baseline; clients requiring a `latestMessages` array
cannot consume this response. The revision split is a forward-only cutover:
stop old backend writers and readers before migrating, then start the matching
backend. Existing list cursors require a new baseline; per-chat message
checkpoints remain valid.

Every response contains `cursor`, `complete`, `reset`, `chatSettings`,
`notificationSettings`, `sharedRevision`, `personalRevision`, `chats`, `threads`,
`unreadStates` and `removed`. Arrays are always present. The revisions are
decimal strings from this page's database snapshot, not a replacement for the
opaque cursor. Each item identifies the main chat with `chatId`, or a thread
with both `chatId` and `threadId`. Removing a chat also removes its cached
threads. Returned rows are current, viewer-specific projections, not a history
of intermediate changes.

- `chats` and `threads` are complete entries. They include the fields of an
  [unread state](#unread-snapshots), plus `peerLastReadMessageId` when
  authorized. A null receipt clears any cached receipt.
- `unreadStates` carries the same read fields without list metadata for a
  change only to a message cursor, reaction cursor or visible peer receipt.
  Merge these fields into the existing entry; never discard its message,
  title or avatar. A full change takes priority on the same page.
- `removed` contains only conversation keys. This includes unsubscribed
  threads, even when their messages are still accessible.

With no cursor, the server returns `reset: "noBaseline"`, empty arrays, and a
baseline start token. **Follow that token**, rather than making another
cursorless request. Baseline pages traverse immutable `(chatId, threadRootId)`
keys, with root `0` for the main chat, regardless of archive state. Each page
contains at most 100 keys. Each baseline token retains the starting revisions
for shared changes and this account's personal changes. The last baseline page
still has `complete: false`: follow its delta
token to repair changes made during enumeration. Only `complete: true` proves
that enumeration and catch-up have finished.

Delta pages process shared changes first, then this account's personal changes.
The two counters advance independently. Pages coalesce changed keys and
preserve whole positions within each counter. Each pass pins both upper
bounds so it can finish even during continuous activity. A completed cursor
covers that pass, not changes made after it started. Request the next pass
for those changes. Pages normally contain at most 100 keys. A first position
with 101–1,000 keys is returned intact; a first position above 1,000 keys
returns `tooLarge` before projection. A large backlog spread across small
positions does not itself require a reset. An unchanged account can still
require probes when another account advances the shared head.

Each response uses one read-only, repeatable-read PostgreSQL snapshot. No
transaction or lock spans requests. Retrying an old cursor can return the same
keys again; it does not consume them. After installing a completed cursor,
an unchanged account receives empty arrays and `complete: true`.

`reset` is null or `noBaseline`, `invalidCursor`, `epochChanged`, `expired`,
`accountChanged`, or `tooLarge`. Each reset returns empty arrays,
`complete: false`, and a new baseline start token at the current head. A change
to account mute defaults invalidates both baseline and delta tokens. Membership
message visibility and unread-count display preferences preserve both tokens.
Both settings objects are returned even when no rows change.

For a chat of the corresponding kind, compute mute state as:
`(mutedUntil > now) || (muteOverride ?? accountDefaultForKind)`.
A timed mute expiring is not a database write. Do not infer the inherited mute
state from `mutedUntil` alone.

`lastMessage` on a chat and `lastReply` on a thread contain the latest eligible
message, or null when none qualifies. `threadRootMessage` is a preview.
System messages sync to history without affecting list previews, ordering,
unread counts or list revisions. Changes to actual membership still update
the affected user's list.
Sort chats by `lastMessageAt` descending, then chat ID descending.
The server uses the later of `joinedAt` and the latest published, undeleted
ordinary message in the main chat. For a DM, both members' `joinedAt` values
track the most recent friendship. Use `lastMessage.createdAt` for the
preview time, which can precede `joinedAt`.
A list response neither advances a message checkpoint nor forms another
message history protocol. Nested message-only changes, edits to sticker names
or emoji, sticker favorite status, provider display names, group tags, and
user-avatar lookups do not alone invalidate list rows. They refresh when a row
is next projected or the client requests a manual baseline.

Personal removal stamps are retained for 30 days by default. Set
`[list_sync].retention_days` or override it with `LIST_SYNC_RETENTION_DAYS`
(integer 1–365). The hourly worker prunes expired removals and atomically raises
the affected account's retention floor. Pruning another account's removals
does not expire this account's cursor. Live stamps and account invalidations remain;
shared stamps are removed by chat ID at group deletion. Historical thread
stamps in existing chats remain available to report disappearance. Cursor age
alone does not cause expiry; a token at the retention floor is still valid.

### Selective entries

`chats.getEntries` (`POST /chats/entries`) accepts the same `conversations`
selection as `chats.getUnreadStates`: at most 100 distinct keys. It returns
`sharedRevision`, `personalRevision`, `chats`, `threads` and `removed` across
both archive buckets. Use it to load a newly active conversation outside the
cached list, or recover an unknown key from `unreadStates`. Unlike an unread
state lookup, a thread must be subscribed to appear in the list. This request
does not change subscriptions or advance a checkpoint.

### Native client storage

- Run one in-flight pass per account. Apply a response only if its request
  cursor still matches. Keep accounts separate and respect live revocations.
- On reset, use an empty staging list. Apply each page, settings, and its next
  token atomically. Replace the installed list atomically only when catch-up
  first returns `complete: true`; do not merge a full baseline into an old list.
- Resume an interrupted scan only with its matching staging rows and token,
  or start again. Never pair an old list with a new cursor.
- For ordinary delta pages, atomically upsert rows by key, move archive buckets
  in place, clear absent latest pointers, apply removals, and save the cursor.
  An inline message must not overwrite newer history just because its
  response arrives later.
- Coalesce connect, network restoration, and invalidation signals for 250 ms.
  Remember invalidations during a pass and run once more. Pull-to-refresh starts
  a new native baseline.
- Only an authenticated **404** means the route is unsupported. Fall back to
  the four legacy scans as best effort in that case. Authentication, server,
  and transport errors do not mean unsupported and must not install a cursor.

## Unread snapshots

`chats.getUnreadSnapshot` (`POST /chats/unread-snapshot`)
takes an optional `limit` (1–100, default 100) and an exclusive conversation key
`after: {chatId, threadId?}`. Display the first page's account-wide `collections`
immediately. Follow `nextAfter` until `complete` is true. Later pages omit the summaries.
Contributions include archived and muted chats and subscribed threads with
unread messages, mentions or reactions. A reaction alone does not increment
the ordinary unread conversation count. `badgeConversationCount` counts
non-archived conversations with unmuted unread messages or any unread mention
or reaction, once per conversation. See [app badge policy](../../docs/badges.md).
Message counts saturate at 1,000.
`muted` is the effective state at the snapshot. Main chat states also supply
`mutedUntil` and `muteOverride` when set so an offscreen mute can expire
without another fetch. A replacement state without those fields has no timer
or override. A thread is effectively muted when it is archived or its own
mute preference is enabled, independently of the parent chat. The `muted`
field in `threads.list`, `threads.getSubscriptionStatus` and
`threadMembershipChanged.status` carries the saved preference.
`threads.setMuted` changes only that preference for a subscribed thread.
Its event sets `muteOnly: true`. Clients with a current subscription can apply
just the preference without reloading list membership or unread counts.

Each response reports `sharedRevision` and `personalRevision` as decimal
strings from that page's database snapshot. Pages are ordered by chat ID,
then main conversation before threads in thread ID order. Record live changes
during pagination and reconcile affected keys before deriving summaries from
the complete map. Neither these revisions nor the page key replaces the
native list checkpoint. The key is an ordering boundary, not a signed checkpoint.

`chats.getUnreadStates` (`POST /chats/unread-states`) takes
up to 100 distinct `conversations`. An empty selection returns no states.
Replace requested entries even when all counts are zero; remove inaccessible
keys omitted from the result. A published, undeleted top-level text message
can be opened before its first reply or after its last ordinary reply is
removed. It returns zero unread messages and no attention flags, and does
not appear as a thread in lists or account summaries. Unsubscribed threads
remain accessible but do not contribute to account summaries. Without saved
thread state, message count is zero, both read cursors are absent, and mention
and reaction flags are evaluated independently. Reading state never subscribes
the viewer.

## Read progress and personal events

Use `chats.advanceRead` (`POST /chats/advance-read`) with a decimal `chatId`,
an optional `threadId` and the `messageId` the viewer reached. Follow the
[client read-position rules](../../docs/badges.md#when-to-advance-the-read-position).
The response contains `lastReadMessageId`, `caughtUp` and `personalRevision`.
A stale request returns the current position; it does not rewind it. A thread
root is not a reply. Reading messages does not acknowledge reactions.

`caughtUp` means there was no eligible message beyond the resulting cursor
when checked. It does **not** cover later arrivals. Deduct only known visible
messages through the acknowledged position, not the difference between IDs.
Reconcile a gap, uncertain outcome or saturated count with `chats.getUnreadStates`
rather than guessing how many messages remain.

Negotiate `unreadSync: 1` independently of message sync. With an authenticated
JSON-RPC `session.open` or `auth.createDevSession`, require the matching
`unreadSync` in the binding result. With ticket `auth`, require
`unreadSyncHello {version: 1}` (after `messageSyncHello` if both are enabled).
Negotiation applies to one connection, not all devices of an account.
The PWA requires confirmation and reports an unread sync error if it is absent;
deploy a compatible backend before deploying the PWA. Native clients may still
use the legacy reads and watches without confirmation.

Every opted-in connection of the reader, including the sender, receives
`conversationReadStateChanged` (`events.conversationReadStateChanged` in RPC).
Its `change` object has one of these `kind` values:

- `advanced`: `chatId`, optional `threadId`, and the same fields as the compact
  read response. Ordinary sends advance the sender. A forward advances only
  if the destination had no earlier unread messages. A separately sent legacy
  forward comment (`markRead: false`) uses the same check.
- `markedUnread`: replace the contribution with `state` at `personalRevision`.
  An explicit `chats.markAsUnread` target must be an undeleted, published
  message on the chat's main timeline. Neither an explicit nor an automatic
  target advances read progress. The peer's receipt does not rewind.
- `reactionsRead`: `chatId`, optional `threadId`, `reactionsReadAt`,
  `hasUnreadReaction` and `personalRevision`. Directed reaction notifications
  include `reaction.added` and the original `reaction.createdAt`. Ignore
  reactions at or before the read boundary; reconcile ambiguous removals.

An authorized direct-message peer can receive `peerLastReadMessageId` and
its own `personalRevision` on `readReceiptChanged`. Without a cursor this is
an invalidation only. Clear cached receipts on privacy changes before refetching.

Apply responses and events through the same path. Compare personal revisions
separately for each conversation and each of message progress, reaction
progress and peer receipts. Delivery can be duplicated or out of order.
Record changes while taking or reconciling a snapshot, and retain messages
and reactions newer than its read boundaries. Live events neither advance
the list checkpoint nor queue for offline delivery. Reconcile on reconnect.

### Legacy read retirement

Keep the following operations and their HTTP equivalents available to clients
without negotiated unread sync. This includes the unscoped thread routes.

| Deprecated operation | Replacement |
| --- | --- |
| `chats.markAsRead`, `threads.markAsRead` | `chats.advanceRead` avoids a recount on each acknowledgement. |
| `chats.getUnreadCount`, `threads.getReadState` | Batch up to 100 keys with `chats.getUnreadStates`. Use the mention/reaction ID APIs for jump targets, not the presence flags. |
| `threads.getUnreadCount` | Select the thread collections from `chats.getUnreadSnapshot`. |
| `conversations.watchUnread`, `conversations.watchStates` | Negotiate `unreadSync: 1` and combine snapshots with personal and message events. |

`GET /chats/unread` still supports service tokens acting on behalf of a user.
The account snapshot does not replace that authorization contract.

Retire the deprecated routes, watches, associated invalidation work and client
fallbacks only after Apple, Android and web support the replacements, at least
30 days have passed since the last of those releases, legacy usage in
[`api_requests_total`](metrics.md) is negligible, and removal is explicitly
approved.

## Database restore

After restoring a database backup, run the following **before accepting clients**:

```sql
UPDATE message_sync_meta SET epoch = gen_random_uuid();
UPDATE list_sync_meta SET epoch = gen_random_uuid();
```

The epoch change prevents a pre-restore checkpoint from being accepted against
a different history. Rotating the JWT signing key also invalidates checkpoints.
