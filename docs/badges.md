# Badge and unread-count behavior

## Account preference

**Show unread message count** is a server-backed account setting, shared across devices and clients. It defaults to **off**. Off counts unread chats/conversations; on counts unread messages. Changing it does not mark anything read, change mute/archive state, or change which conversations belong to a scope. Concurrent settings patches preserve omitted preferences.

The native Apple client applies this preference to its app icon, active top-tab numbers, and back badge. The web app applies the same setting to the app icon, not to tabs or archive counts. The preference remains shared because APNs must select the same unit while a client is not running.

## Scope and units

“Main” means non-archived main group chats and direct chats. The app icon includes Main and non-archived subscribed threads. Each thread counts independently of its parent chat’s mute and archive settings and the “show threads in Messages” preference. The native back badge remains limited to unmuted Main chats.

In message-count mode the app icon counts unread messages in unmuted conversations, including unread thread replies. Mutes include account defaults, per-chat overrides, active timed mutes and independent thread mutes. In conversation-count mode each unmuted conversation with unread messages counts once. The PWA and push also count unread mentions and reactions, even in muted chats, without counting a conversation twice. Archived conversations never contribute.

Folders are a future feature, not part of the current scope model; category tabs are filters, not folders.

| Surface | Toggle off | Toggle on | Scope / precedence |
| --- | --- | --- | --- |
| Chat or thread row | Unread messages | Unread messages | The row's conversation, including muted unread state; mention/reaction indicators remain separate |
| App icon / Dock / browser app badge | Eligible unread conversations | Unmuted unread messages | Main and non-archived subscribed threads, independent of the selected tab or loaded page |
| Apple active top tab | Unread conversations | Unread messages | Tab's eligible unmuted scope; unread mentions/replies replace the numeric badge with `@` |
| PWA active top tab | Unread conversations | Unread conversations | Existing PWA policy; unread mentions/replies replace the numeric badge with `@` |
| Apple archive entry | Unread conversations | Unread conversations | Archived scope corresponding to the current tab, including muted conversations; always numeric, never replaced by `@` |
| PWA archive entry | Unread messages | Unread messages | Existing PWA policy; always numeric, never replaced by `@` |
| Apple chat back button | Unread Main chats excluding current parent chat | Unread Main messages excluding current parent chat | Always Main, regardless of navigation history |

Top-tab scope retains the existing categories: Groups, DMs/Friends, Threads, and Messages. Messages includes threads only when “show threads in Messages” is enabled. Threads use their own mute and archive settings independently of their parent chat. Top tabs overlap and their counts must not be added together. Archive entry scope follows the corresponding category and thread-display choice.

## Apple back badge

The badge answers “is there unread activity elsewhere in Main?”, not “does the previous page have unread activity?”

- Main → Chat A: exclude A from eligible Main activity.
- Main → Archive → Chat A: still show eligible Main activity. Archived A already contributes nothing.
- Inside a thread: exclude its parent main chat; thread replies themselves never contribute.
- Different windows derive their own exclusion from the same account snapshot without changing the unread subscription.

The setting changes only the counting unit. Reading or receiving messages in the excluded chat must not change the back badge through independent client-side arithmetic.

## Authoritative delivery

The web app requires `unreadSync: 1`. It uses the first page's account-wide collections immediately, then maintains those totals from live changes after loading all [unread contributions](../backend/docs/message-sync.md#unread-snapshots). It reconciles uncertain keys with `chats.getUnreadStates`. The conversation-mode app icon sums `badgeConversationCount` across all non-archived collections; tabs and archive entries do not use that field.

On native legacy connections the account unread watch supplies `appBadgeCount` for the app icon and a coherent `mainUnread` snapshot for route-local exclusions. The snapshot contains its own `showUnreadMessageCount` mode and eligible positive-unread chat entries (`chatId`, `unreadCount`). It reuses backend unread counting; no per-navigation recount or exclusion subscription is required.

A present `mainUnread` replaces the entire previous snapshot, including an empty chat list. An omitted field in a partial frame retains the previous snapshot; omission in a full frame means the snapshot is unavailable. Changes in membership, per-chat counts, or counting mode must publish a replacement even when the final aggregate number is unchanged. Request identity and full-snapshot readiness prevent stale subscriptions from restoring obsolete data. Disconnect, account reset, and unread-watch errors invalidate the Apple back snapshot; unknown state hides the badge rather than estimating it.

Clients must not subtract independently delivered row/read-state counts from an app-icon total. The Apple back badge selects the unit from the same `mainUnread` snapshot as the per-chat counts, excludes the current parent chat, and only then sums/caps. Individual backend message counts and aggregate message badges are capped at 1,000; chat counts are not subject to this message-count cap. UI compact labels may apply their existing visual limits (for example `99+`) without changing counting semantics. Zero hides an in-app badge or clears the app-icon badge.

Backend push badges and PWA app-icon values honor the same persisted account preference and eligibility policy. Notifications prepared together use the same badge value for each recipient. If the badge is unavailable, the notification omits it and leaves the existing icon unchanged. Only an explicit zero clears the icon.

## When to advance the read position

Apple, Android and web clients should track pending read progress separately for each account and conversation. A chat and each of its threads have independent read positions. While the conversation is active and focused, keep the newest confirmed message the user has seen through its end. Loading a message does not make it read. Skip membership notices and thread discovery cards when selecting a read target.

| Trigger | Client action |
| --- | --- |
| Reach the live bottom | Send immediately when the latest eligible message is visible through its end. This includes opening at the bottom, scrolling there, and following new arrivals. The end of a history page with newer messages still to load is not the live bottom. |
| Read through a capped count on the web | While the down button still shows `999+`, send progress after each 100 newly read, countable messages. Stop these intermediate writes once the remaining count falls below the cap, whether determined from the confirmed tail or a server update. |
| Pause in history | Send after one full second without scrolling or a change in which messages are visible. Restart the timer on either event. Do not send once per second during continuous scrolling. |
| Leave the conversation | Cancel the timer and send pending progress immediately for the conversation being left, even if less than one second has elapsed. This includes switching chats or threads and returning to the list. Do not mark unseen messages as read. |

Send the pending message ID, not a request to mark everything read. A newer message can arrive before the server processes the request. Reaching the bottom or leaving cancels any pending delay. Skip positions already acknowledged or in flight. Scrolling back does not rewind the read position, and reading messages does not acknowledge reactions.

## Update behavior

Message arrival/deletion/publication, read-state changes on any device, archive/mute changes, timed-mute expiry, membership/access changes, and the count-mode preference can change the authoritative result. Use the complete account snapshot as the baseline. Never sum loaded list pages or infer a message count by subtracting message IDs. Membership notices and thread discovery cards never count toward badges, even when visible.

## Examples

For eligible Main chats A with 5 unread messages and B with 2, plus archived C with 8 and muted D with 4:

- App icon: **2** with the toggle off, **7** with it on. With an additional non-archived subscribed thread in D containing 3 unread replies, the icon shows **3** or **10** respectively. The back badge does not change.
- Back badge inside A (or A's thread): **1** off, **2** on.
- Back badge inside archived C: **2** off, **7** on.
- A's row: **5** in both modes; C's row: **8** in both modes.
- Apple archive entry for a scope containing only C: **1** in both modes, even if C has unread mentions. The unchanged PWA archive entry shows **8**.

A top tab with eligible unread mentions shows `@` in either mode on both clients. Once those mentions are read, Apple uses the selected numeric unit; PWA retains conversation counts.
