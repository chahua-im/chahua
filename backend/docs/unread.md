# Inbox unread design

## What clients need

For one user in one conversation (a main chat or a thread), Unread answers three questions. Each conversation has independent read positions.

| Activity | Presence | Count | Target message IDs | Read boundary |
| --- | --- | --- | --- | --- |
| Eligible unread messages | Yes | Yes | No | `last_read_message_id` |
| Unread mentions and replies to me | Yes | No | Yes | `last_read_message_id` |
| New reactions from others on my messages | Yes | No | Yes | `last_reactions_read_at` |

System messages never count as unread in chats or threads. Clients advance to a confirmed eligible message. The server leaves the cursor there when only notices follow. Changes to membership-message visibility do not invalidate unread watches.

History can load the next visible messages after the read cursor. Mentions and reactions can be scattered, and reactions can target older messages. Modern clients count distinct remaining jump targets locally. Keep numeric mention and reaction counts for legacy callers only.

## Ownership

- **Unread** owns both cursors and their mutations, even when stored on membership or subscription rows. Advance through a confirmed message, rewind only on an explicit mark-unread action, and acknowledge reactions separately. Acknowledging a reaction snapshot must preserve newer reactions.
- **Inbox** selects authorized conversations and supplies known cursors to Unread. Mute, archive and subscription settings affect selection and aggregation, not the three answers within a conversation.
- **Inbox aggregation** combines activity by category, archive and mute state. It provides message totals, conversation totals, attention flags and [badge counts](../../docs/badges.md). Count each eligible conversation once, even if several signals qualify it.
- **Sync** records revisions in the same transaction as cursor changes and publishes [read events](message-sync.md#read-progress-and-personal-events) only after commit.

## Query strategy

| Request | Work needed |
| --- | --- |
| Discuz indicator or `caughtUp` | Check for any eligible unread message in the requested scope. |
| List entries or selected states | Batch known conversations. Preserve explicit zeroes for accessible conversations. |
| Account snapshot | Discover positive contributions, including attention-only conversations. Compute first-page totals across the whole account, not just the page. |
| Jump navigation | Fetch target IDs on demand. Return an acknowledgement boundary with reaction targets. |
| Push badges | Aggregate across recipients. Use presence instead of full counts in conversation-count mode. |

Prefer simple batched Diesel queries and Rust business logic. Avoid one query per item. **Use complex combined SQL only when a representative benchmark shows a substantial gain over the simpler approach.** Fewer round trips alone are not evidence. Compare equivalent results, latency and database work before moving aggregation into SQL.

## Push and caching

Drain a bounded batch of queued notifications without waiting to fill it. Resolve delivery eligibility per notification, then calculate one exact account badge per distinct recipient from a consistent snapshot at batch preparation. Deliver notifications individually. If badge calculation fails, omit the badge rather than sending zero or suppressing delivery.

Reuse intermediate results only within the batch. Start without a persistent application cache. Add one only for a measured bottleneck, with evidence for its size, lifetime and invalidation rules.
