# 旧客户端 API 弃用清单

截至 **2026-12-25**，基准为 [`main@fb72b187a`][fb72b187a]。表中 25 个 HTTP 和 RPC 操作仍可调用，当前 PWA 业务代码均未发现旧调用。字段、事件和 WebSocket 协议另列。

| 弃用时长 | HTTP | RPC | 其中已标记弃用 | 其中据兼容行为推定 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 满 2 个月 | 7 | 0 | 3 | 4 | 7 |
| 满 1 个月、未满 2 个月 | 0 | 3 | 1 | 2 | 3 |
| 未满 1 个月 | 7 | 8 | 10 | 5 | 15 |
| 合计 | 14 | 11 | 14 | 11 | 25 |

- **标记**表示当前 OpenAPI 或 OpenRPC 有 `deprecated: true`。**推定**表示提交、服务端实现或客户端切换表明已有替代路径，尚无正式弃用标记。仅凭 PWA 未调用不纳入。
- 取 `main` 第一父链上首次可确认替代发生的提交时间（`%ct`），统一换算为北京时间。按自然月分档，天数为两个本地日期之差。后续补标、再次更换替代方案不重置日期。
- HTTP 按方法和路径、RPC 按方法名分别计数。同日且同用途的操作合并展示。PWA 核对范围为 [业务源码](../../pwa/src/app) 和 [Service Worker](../../pwa/public/serviceWorker.js)，排除生成代码和测试。未核实原生客户端版本或线上流量。

## 满 2 个月（截至 10 月 25 日）

| 旧 API | 当前替代方式 | 弃用日期 | 天数 | main 提交 | 依据 | PWA 仍用旧项 |
| --- | --- | --- | ---: | --- | --- | --- |
| `GET /users/auth-token` | `POST /auth/refresh` 或 `auth.refresh`，签发 v2 会话 | 2026-07-27 | 151 | [`03e495a67`][03e495a67] | 推定 | 否 |
| `GET /ws/ticket` | 已有会话令牌可直接传给 `session.open` 的 `token`，旧握手可直接填 `auth.ticket` | 2026-07-27 | 151 | [`03e495a67`][03e495a67] | 推定 | 否 |
| `POST /threads/{thread_root_id}/read` | `POST /chats/advance-read`，提供父聊天和话题 ID | 2026-08-17 | 130 | [`a0437fc6e`][a0437fc6e] | 标记 | 否 |
| `GET /threads/{thread_root_id}/read-state` | `POST /chats/unread-states`，提供父聊天和话题 ID | 2026-08-17 | 130 | [`a0437fc6e`][a0437fc6e] | 标记 | 否 |
| `GET /threads/unread` | `POST /chats/unread-snapshot` 的话题集合 | 2026-10-21 | 65 | [`961b27009`][961b27009] | 标记 | 否 |
| `PUT /group/{chat_id}/mute` | `PUT /group/{chat_id}/notification-setting`，指定 `alwaysMuted` 或 `temporarilyMuted` | 2026-10-24 | 62 | [`4554e6425`][4554e6425] | 推定 | 否 |
| `DELETE /group/{chat_id}/mute` | 同一通知设置接口，指定 `alwaysUnmuted`。若要同时取消归档，另调 `DELETE /chats/{chat_id}/archive` | 2026-10-24 | 62 | [`4554e6425`][4554e6425] | 推定 | 否 |

8 月两条话题路由的注释已明确弃用，当时转向带 `chat_id` 的路由，后者也已在 12 月弃用。话题汇总在 10 月 21 日由集合汇总覆盖，[次日切到 WebSocket][7d0703bfc] 并明确保留旧接口。表中只列当前推荐目标。

[旧静音逻辑](../src/features/notifications/preferences/mod.rs)在临时静音到期后恢复默认值，新接口会保留原先的通知偏好。旧版取消静音还会同时取消归档，拆成两次调用后不再具备原子性。

## 满 1 个月、未满 2 个月（10 月 26 日至 11 月 25 日）

| 旧 API | 当前替代方式 | 弃用日期 | 天数 | main 提交 | 依据 | PWA 仍用旧项 |
| --- | --- | --- | ---: | --- | --- | --- |
| `threads.getUnreadCount` | `chats.getUnreadSnapshot` 的话题集合 | 2026-11-01 | 54 | [`a88402cf5`][a88402cf5] | 标记 | 否 |
| `groups.mute` | `groups.updateNotificationSetting` | 2026-11-01 | 54 | [`a88402cf5`][a88402cf5] | 推定 | 否 |
| `groups.unmute` | `groups.updateNotificationSetting`，按需再调 `chats.unarchive` | 2026-11-01 | 54 | [`a88402cf5`][a88402cf5] | 推定 | 否 |

这三个 RPC 方法在引入 JSON-RPC 时就映射到已有兼容逻辑。同一提交已提供集合订阅和新通知设置。按 RPC 首次存在的日期计龄，其中 `threads.getUnreadCount` 在 [12 月 13 日][a1d880cd8] 才加上正式标记。

## 未满 1 个月（11 月 26 日至 12 月 25 日）

| 旧 API | 当前替代方式 | 弃用日期 | 天数 | main 提交 | 依据 | PWA 仍用旧项 |
| --- | --- | --- | ---: | --- | --- | --- |
| `POST /chats/{chat_id}/messages/{message_id}/forward`、`messages.forwardOne` | `messages.sendForward`，传单个来源 ID | 2026-11-29 | 26 | [`da3a31796`][da3a31796] | 推定 | 否 |
| `POST /chats/{chat_id}/messages/forward`、`messages.forward` | `messages.sendForward`，传多个来源 ID | 2026-11-29 | 26 | [`da3a31796`][da3a31796] | 推定 | 否 |
| `GET /chats/{chat_id}/messages/search` | `GET /messages/search` 传 `chatId` 和 `q`，或 `messages.search` | 2026-12-06 | 19 | [`89e754cde`][89e754cde] | 推定 | 否 |
| `POST /chats/{chat_id}/read`、`chats.markAsRead` | `POST /chats/advance-read`、`chats.advanceRead` | 2026-12-13 | 12 | [`14adefccc`][14adefccc] | 标记 | 否 |
| `POST /chats/{chat_id}/threads/{thread_root_id}/read`、`threads.markAsRead` | `POST /chats/advance-read`、`chats.advanceRead`，带 `threadId` | 2026-12-13 | 12 | [`14adefccc`][14adefccc] | 标记 | 否 |
| `GET /chats/{chat_id}/unread`、`chats.getUnreadCount` | `POST /chats/unread-states`、`chats.getUnreadStates` | 2026-12-13 | 12 | [`a1d880cd8`][a1d880cd8] | 标记 | 否 |
| `GET /chats/{chat_id}/threads/{thread_root_id}/read-state`、`threads.getReadState` | `POST /chats/unread-states`、`chats.getUnreadStates`，带 `threadId` | 2026-12-13 | 12 | [`a1d880cd8`][a1d880cd8] | 标记 | 否 |
| `conversations.watchUnread` | 协商 `unreadSync: 1`，用 `chats.getUnreadSnapshot` 和实时事件更新集合 | 2026-12-13 | 12 | [`a1d880cd8`][a1d880cd8] | 标记 | 否 |
| `conversations.watchStates` | 协商 `unreadSync: 1`，用 `chats.getUnreadStates` 和实时事件校准会话 | 2026-12-13 | 12 | [`a1d880cd8`][a1d880cd8] | 标记 | 否 |

[新转发仅提供 RPC](../src/features/messages/api/forward.rs)，[PWA 已切换][1724d4821]。纯 HTTP 客户端需先具备 RPC 能力。新接口按来源 ID 和原因确认占位，重试可能只返回 `messageId`。搜索只淘汰旧 HTTP 路径，[PWA 使用的 RPC 方法名沿用](../../pwa/src/app/chats/chat-search/chat-search.ts)。

[PWA 的 `ChatStore.getReadState`](../../pwa/src/app/chats/chat-store.ts) 先查缓存，再走[批量未读查询](../../pwa/src/app/chats/unread-sync.ts)。它没有调用同名的 `threads.getReadState`。需要跳转到具体消息时，另用 `chats.listMentions` 和 `chats.listUnreadReactions` 获取目标 ID。

## 仍需跟踪的兼容行为

这些行按首次提供替代方式的日期排序。只涉及部分字段、事件或连接模式，不计入上面的操作总数。

| 时长 | 旧行为 | 替代方式 | 日期 | 天数 | main 提交 | PWA 当前使用情况 |
| --- | --- | --- | --- | ---: | --- | --- |
| 满 2 个月 | `/push/subscribe`、`/push/unsubscribe`、`/push/subscription-status` 省略 `provider` 默认 Web Push | 显式传 `webPush` 或 `apns` | 2026-04-09 | 260 | [`08aff8590`][08aff8590] | [订阅和退订均显式传参](../../pwa/src/app/pwa/push-notifications.ts)，未见查状态 |
| 满 2 个月 | Web Push 状态字段 `hasMatchingEndpoint` | `hasMatchingSubscription` | 2026-04-09 | 260 | [`08aff8590`][08aff8590] | 未见读取 |
| 满 2 个月 | 仅消息分页响应 `ListMessagesResponse.nextCursor`、`prevCursor` | 分别用 `olderCursor`、`newerCursor` | 2026-07-08 | 170 | [`73455f0d2`][73455f0d2] | [已改用新字段](../../pwa/src/app/conversations/conversation-store.ts)，其他列表仍用 `nextCursor` |
| 满 2 个月 | 无版本 JWT 的签发和验签 | v2 会话 | 2026-07-27 | 151 | [`03e495a67`][03e495a67] | [仍会刷新已有令牌](../../pwa/src/app/session/session-store.ts)，需核实存量会话和外部登录入口 |
| 满 2 个月 | `POST /attachments/upload-url` 省略 `purpose`，按 MIME 推断 | 显式传 `media`、`voice` 或 `file` | 2026-08-16 | 131 | [`bcf7d00e2`][bcf7d00e2] | [已显式传参](../../pwa/src/app/messages/upload.ts) |
| 满 2 个月 | 显式订阅话题成功后额外发送 `threadUpdate` | 用 `threadMembershipChanged.status` 确定订阅状态 | 2026-10-22 | 64 | [`90f356a72`][90f356a72] | [两种都处理](../../pwa/src/app/chats/chat-store.ts)，回复统计仍需要 `threadUpdate` |
| 满 2 个月 | 同步通知设置时附发 `chatArchiveStateChanged` | `chatNotificationSettingChanged` | 2026-10-24 | 62 | [`4554e6425`][4554e6425] | [两种都处理](../../pwa/src/app/chats/chat-store.ts) |
| 1–2 个月 | `/ws` 的 `auth.ticket` 首帧和旧事件封装 | 同一路径使用 `session.open` 和 `events.*` | 2026-11-01 | 54 | [`a88402cf5`][a88402cf5] | [已使用 RPC](../../pwa/src/app/api/rpc-transport.ts)，后端仍支持双协议 |
| 1–2 个月 | 链接预览输入提供元数据时省略 `status` | 显式表达 `enabled` 或 `disabled` | 2026-11-14 | 41 | [`efb9e353c`][efb9e353c] | [开关操作已传值](../../pwa/src/app/messages/draft-link-previews.ts)，编辑时省略可保留原状态 |
| 1–2 个月 | 未协商消息同步时的逐条推送和历史读取 | `messageSync: 1`、`messageSync.resume`、`messageSync.page` | 2026-11-20 | 35 | [`1263a006f`][1263a006f] | [仍有回退到 `messages.list` 的分支](../../pwa/src/app/conversations/conversation-store.ts) |
| 未满 1 个月 | 旧 WS 命令 `watchConversationUnread`、`watchConversationStates` | 与上方两条 RPC 订阅一样迁往 `unreadSync: 1` | 2026-12-13 | 12 | [`a1d880cd8`][a1d880cd8] | [未读同步已切换](../../pwa/src/app/chats/unread-sync.ts) |

## 下线前核对

- 未读相关操作遵循[已有下线条件](message-sync.md#legacy-read-retirement)。Apple、Android、Web 均支持替代方案，最后一个版本发布至少 30 天，旧调用量可忽略，并取得明确批准。提交年龄不能替代发布时间。
- 用 [`api_requests_total`](metrics.md) 按 `transport` 和 `api` 查看调用。旧签发接口对应 `users.getAuthToken`、`sessions.createWebSocketTicket`。[两套话题读路径和两条搜索路径分别共用指标标签](../src/transport/http/metrics.rs)，区分路径还需查路由级日志。字段使用情况和旧 WS 帧也无法从该指标直接判断。
- 保留 `GET /chats/unread` 的服务令牌代查能力。对应的 `chats.getTotalUnreadCount` 也未被标记弃用。单会话 `POST /chats/{chat_id}/unread` 用于标为未读，不能随同路径的 GET 删除。
- [PWA 仍直接读取聊天和话题列表](../../pwa/src/app/chats/chat-list-store.ts)，原生端的 `GET /chats/difference` 未全面替代它们。[创建贴纸包仍省略 `visibility`](../../pwa/src/app/messages/sticker-discovery/sticker-discovery.ts)，[Web Push 仍读取 `ordinaryMessageBody` 和 `body`](../../pwa/public/serviceWorker.js)，这些行为继续保留。

## 更新方法

刷新 `main` 后，用 [API 导出命令](../README.md#api-schemas) 核对仍注册的操作和弃用标记。对新增兼容项用 `git log main --first-parent -G '方法名或字段名' -- backend pwa` 追溯首次替代，再用 `git show -s --format=%cI <commit>` 核对提交时间。复查 PWA 调用，移除已下线项，按新的快照日重算天数、分组和合计。

[fb72b187a]: https://github.com/chahua-im/chahua/commit/fb72b187ad6c0551c08fb586be43d672558d6bb6
[03e495a67]: https://github.com/chahua-im/chahua/commit/03e495a676958c939d40e25ddf6b69748da9ade2
[a0437fc6e]: https://github.com/chahua-im/chahua/commit/a0437fc6e9d417843bbd909cbea019aff9ce5337
[961b27009]: https://github.com/chahua-im/chahua/commit/961b27009b3c92ce778645095d254cfa3ce00a08
[4554e6425]: https://github.com/chahua-im/chahua/commit/4554e6425d1a34be696a68cfa3b699c78e67c361
[7d0703bfc]: https://github.com/chahua-im/chahua/commit/7d0703bfc058ce23ecf4daed8f7a5ec14cb5f24e
[a88402cf5]: https://github.com/chahua-im/chahua/commit/a88402cf5130b3a5763a9d889fd5e2a205bc3c0b
[a1d880cd8]: https://github.com/chahua-im/chahua/commit/a1d880cd8dfb611a9a1b96315fed549693114c63
[da3a31796]: https://github.com/chahua-im/chahua/commit/da3a31796b7f98b54894246df5f19f7625f30548
[89e754cde]: https://github.com/chahua-im/chahua/commit/89e754cde2b8ea50b10ecdb7b8f5d383418dedad
[14adefccc]: https://github.com/chahua-im/chahua/commit/14adefccc8ae04ad4d6415a096084566607128bc
[1724d4821]: https://github.com/chahua-im/chahua/commit/1724d48216558d4cd77ad4f76bbbee9bb968250b
[08aff8590]: https://github.com/chahua-im/chahua/commit/08aff859005f4e05f6c97d1c3a7a3e0a7787b27f
[73455f0d2]: https://github.com/chahua-im/chahua/commit/73455f0d2f14d0f00bace20bb6e6dcaddc96ce0f
[bcf7d00e2]: https://github.com/chahua-im/chahua/commit/bcf7d00e23d49c637cce5979001517eebd2ca38d
[90f356a72]: https://github.com/chahua-im/chahua/commit/90f356a7262337b555c37ddb2e613a332a4e1e85
[efb9e353c]: https://github.com/chahua-im/chahua/commit/efb9e353cd30dd9c35f80eec8145248a43414948
[1263a006f]: https://github.com/chahua-im/chahua/commit/1263a006fab3120352e5d0a5648f3b97e6334d75
