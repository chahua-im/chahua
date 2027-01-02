# 数据流

普通业务请求使用生成的 RpcApi，经唯一 RpcTransport 连接发送 JSON-RPC；实时领域事件由 Connection 发布。共享资料与列表查询属于应用；当前连续消息区间属于页面，离开后可转移至应用内存中的最近区间缓存；滚动、表单、搜索结果与操作反馈属于组件。multipart、存储字节与资源仍使用 HTTP。

## 所有权与存储

| 所有者                    | 保存的状态                                                                         | 生命周期                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| SessionStore              | token、当前用户及用户组、账号消息显示偏好                                          | 应用；token 保存到 localStorage 和 Cookie，账号偏好以服务器为准                              |
| RpcTransport              | 唯一 WebSocket、协议协商、待响应请求、心跳、重连凭据与连接代际                     | 应用；不保存业务查询或跨断线请求                                                             |
| Connection                | 领域事件、监看命令、resync、最近 256 个新消息 ID                                   | 应用                                                                                         |
| MessageSync               | 每个聊天的已应用检查点、连接内覆盖范围、恢复屏障与待返回的对齐分页                 | 应用内存；断线保留检查点，换账号或整页刷新清除                                               |
| Presence                  | 可见用户/普通群范围、最后授权快照、待回包的用户/群范围、一个分钟时钟与当前请求号   | 应用内存；展示消费者释放或文档隐藏即停止范围和时钟，不持久化                                 |
| ChatStore                 | 聊天资料、摘要、归档/静音、已读、话题摘要与订阅、好友关系查询、ChatPins            | 应用缓存，不保存全部历史消息                                                                 |
| ChatListStore             | 查询成员 ID、游标、覆盖范围、消费者、好友请求与共享未读响应                        | 应用；无消费者时取消读取                                                                     |
| ConversationStore         | 连续消息区间、双向游标、请求状态、期间收到的补丁、用于改写引用快照的撤回与编辑记录 | 每个 ConversationPage；由页面生命周期控制                                                    |
| RecentConversationWindows | 不活跃的聊天／话题区间、双向游标、显示筛选、消息锚点、是否贴底与同步对齐状态       | 当前账号的页面内存；离开时转入，打开时取走，退出、失效、换账号或整页刷新清除                 |
| ReadingPositions          | 每个聊天或话题最后主动翻阅的消息 ID                                                | 本机 IndexedDB；按后端环境和账号隔离，进入时按会话读取                                       |
| MessageOutbox             | 已提交内容、编辑/撤回意图、上传、确认与重试                                        | 跨页面；待发文字与贴纸新消息保存到本机 24 小时                                               |
| DraftStore                | 文字、回复目标 ID、保存时间                                                        | 按后端环境、账号和聊天/话题保存到 IndexedDB                                                  |
| Preferences               | 设备显示偏好、账号聊天显示偏好、最近表情、置顶表态表情；派生成员消息偏好           | 设备项存 localStorage；本机账号项经 AccountStorage 保存；成员消息偏好由 SessionStore 保存    |
| StickerPreferences        | 自动整理开关、收藏贴纸使用顺序；读写 SessionStore 中的贴纸包顺序                   | 应用；开关与收藏顺序经 AccountStorage 按账号保存，收藏 ID 为十进制字符串，包顺序以服务器为准 |
| MessageActions            | 请求操作，不保存消息缓存                                                           | 每个 MessageMenu                                                                             |
| ConversationNavigation    | 关闭会话入口弹层、路由与即时定位；不保存消息或位置                                 | 应用；当前页面消费                                                                           |
| PushNotifications         | 本机通知意图、浏览器权限、操作状态、去重记录                                       | 应用；本机意图保存到 localStorage，去重保存到独立 IndexedDB                                  |
| AppUpdates                | 检查更新和可更新状态                                                               | 应用                                                                                         |
| Diagnostics               | RPC、会话加载、页面及 Worker 的脱敏诊断事件与导出快照                              | 当前标签页 sessionStorage；Worker 失败记录独立保存在本机 IndexedDB，账号变化时清除           |

话题订阅的已知值、新鲜度与响应版本保存在同一缓存条目中；失效时继续显示已知值，读取使用新鲜度判断，不另存一套失效 ID。

ChatPins 是 ChatStore 内部的普通对象，不是额外服务。ChatDetails 和 ConversationPage 共享按 UID 的好友关系查询。收藏由 SavedMessageList 持有快照，不进入活消息缓存。`/chats/saved` 的 `detail` 查询参数使用收藏 ID，只从当前列表取快照，未命中时回到列表。合并转发使用收藏 ID 进入独立记录页，不在列表中逐条补读。组件字段见[组件](components.md)。

同一对象被多处引用不构成数据副本，不为节省指针改成 ID。ID 用于查询成员、导航目标和需要回到共享状态查找最新内容的地方；不能从服务派生的表单、滚动与搜索状态由组件持有。

```mermaid
flowchart TD
  API[生成 RpcApi] --> LISTS[ChatListStore：查询成员与分页]
  API --> CHAT[ChatStore：共享资料、关系、已读、置顶]
  API --> RANGE[ConversationStore：连续消息]
  RPC[RpcTransport：唯一 WebSocket] -->|通知| CONNECTION[Connection]
  API <-->|请求与响应| RPC
  CONNECTION -->|监看命令| RPC
  CONNECTION --> PRESENCE[Presence：可见范围快照]
  CONNECTION --> CHAT
  CONNECTION --> LISTS
  CONNECTION --> RANGE
  CONNECTION --> RECENT[RecentConversationWindows：不活跃区间]
  CHAT -->|过滤与访问失效| RECENT
  RANGE <-->|转交区间| RECENT
  CONNECTION --> PAGE[ConversationPage]
  LISTS -->|接收列表数据| CHAT
  CHAT -->|根据成员 ID 派生行| LISTS
  LISTS --> LIST[ChatListContent]
  CHAT --> PAGE
  PAGE -->|打开、分页、接收消息| RANGE
  RANGE -->|消息数组| PAGE
  PAGE -->|提交内容与上传任务| OUTBOX[MessageOutbox]
  OUTBOX -->|预览与发送状态| PAGE
  OUTBOX -->|写请求| API
  OUTBOX -->|RPC 确认| CONNECTION
  CONNECTION -->|事件确认| OUTBOX
  PAGE --> VIEW[Message / Composer / ChatDetails]
  DRAFT[DraftStore] --> LIST
  PAGE <-->|离开时保存、进入时恢复| DRAFT
  CONNECTION --> NOTIFY[PushNotifications]
  CHAT --> NOTIFY
  LISTS -->|同一未读响应| NOTIFY
  NOTIFY <--> WORKER[serviceWorker.js]
  PUSH[Web Push] --> WORKER
```

个人资料、好友请求详情和独立话题面板在路由数据就绪前挂载 ChatDetails，回包后原位更新输入。独立话题可同时读取根消息、会话详情和订阅状态。

普通用户资料面板通过 ChatStore.getProfile 读取论坛资料。当前账号按目标 UID 在内存中保留最多 128 份资料，有效期 5 分钟，切换账号后清空。缓存不含好友关系、共同群聊数量和来源群成员信息。命中时直接展示论坛资料，查看他人时用 `users.getGroupMembership` 补读共同群聊数量。未命中时随 `users.get` 返回 `commonGroupCount`。从群内打开资料时，两种请求均传入 `groupId`，同时确认来源群的入群时间和管理权限。同一账号、目标用户和来源群共享进行中的 `users.get` 请求。面板关闭后请求继续，完成前重新打开面板会复用同一请求。私聊信息与好友请求详情先显示已有的用户摘要，仅在资料首页可见时补齐论坛资料。在同一面板内切换子页复用已加载的结果。消息和成员列表仍使用摘要。

勋章图片按需加载，保留图片原始 URL，由浏览器按照图片服务器的 HTTP 缓存头跨资料页复用。更新同一地址的图片时，缓存有效期内可能仍展示旧图。需要立即换图时使用新文件名。勋章归属和有效性以用户资料为准，PWA 不预取勋章目录。

进入共同群聊二级页（`/common-groups`）才调用 `users.listCommonGroups`，每页最多 50 个群，使用上一页返回的 `nextCursor` 作为 `after`。服务端每页都按当前账号和目标用户的群成员关系取交集，完整列表可校准资料页数量和已失效的来源群。收到涉及双方的成员变动或连接重建时，使用最新状态更新数量和已打开的列表，已知离群的条目立即移除。

群内资料路径 `/profile/:uid/group/:groupId` 在面板地址中写作 `profile=2/group/100`，成员管理页追加 `/manage`。仅使用资料路径指定的来源群。后端在一次查询中校验双方当前群成员资格，返回群名和目标本次进群时间。仅管理员查看其他成员时返回 `groupMembership.management`，包括目标角色、个人发言限制和群发言模式。管理入口复用该结果，写入时服务端重新鉴权。

资料页被其他面板覆盖时保留已有内容，继续应用推送和权限撤销。重连或推送信息不足时，延后会话详情、好友关系、成员列表、共同群聊、来源群成员信息和话题订阅的补读。恢复可见后只补齐仍然缺失或已失效的数据。其他页面正在使用的共享查询照常刷新。

重连、查看者升为管理员或管理操作失败后，资料面板通过 `users.getGroupMembership` 单独刷新成员状态。前台恢复不触发这次补读。管理权限撤销时退出管理页，目标离群时隐藏来源群。账号、来源群或目标切换时丢弃旧请求结果，迟到的读取不得覆盖更新的角色、发言限制或移除事件。

读取资料期间的实时变更使成员信息失效时，资料首页、成员管理和个人发言限制页保留当前页面并补读成员信息。补读暂时失败时可在原页重试，确认无权管理后从管理子页返回资料首页。其他群的发言权限变更不影响当前群的操作确认。个人资料的图片、视频、文件直链只有在好友关系查询确认没有私聊后才返回资料首页。已失效的缓存不能触发跳转，查询失败可以在原页重试，获得私聊 ID 后才查询附件。

好友请求详情路径 `/profile/:uid/request/:requestId` 保留请求定位，刷新或直接进入时可恢复。ChatListStore 复用正在刷新的列表，仅读取未失效的快照，缺失时按请求 ID 查询。PanelPage 按请求方向选择对方资料。请求不存在或与路径中的用户不匹配时沿用面板加载失败反馈。接受、拒绝或归档成功后立即从待处理列表移除该行，历史列表失效并在使用时刷新。详情页返回不等待列表或关系刷新。接受申请的响应和通知携带实际私聊 ID，列表与好友关系系统消息共用单行校准。接受申请后，按响应中的申请人 UID 将共享好友关系标为待刷新。除即将关闭的申请详情外，仍有页面使用该关系时立即刷新，否则在下次使用时读取。处理申请遇到冲突时，详情页显示申请已处理并刷新好友关系。网络错误时保留处理入口，由用户重新选择。

## 本机账号数据

AccountStorage 通过 `idb` 库访问 IndexedDB 数据库 `chahua-accounts`（版本 1），包含 `preferences`、`usage`、`drafts` 与 `meta`。前三者保存 `{ environment, uid, key, value }`，使用 inline 复合主键 `keyPath: ["environment", "uid", "key"]`；其中 environment 是规范化后端 API 地址，key 是项目键，value 是原偏好、使用记录或草稿值。草稿项目键为聊天 ID 或 `聊天ID/话题ID`。`meta` 保存 `{ key, value }`，使用 inline 主键 `keyPath: "key"`，记录旧数据归属、初始偏好与迁移完成标记。四个 Object Store 均不设自增主键或额外索引。后端地址由现有 API 配置解析到绝对地址，不使用 Token 字符串或代际作为存储身份。

内存中的 `preferences`、`usage`、`drafts` 分别使用独立 signal；单项写入或删除只通知所属类别的消费者，保存草稿不触发表情与贴纸使用记录的重新计算。账号加载与退出统一替换三个类别的状态。

主题、语言、字号、宽屏侧栏偏好、错误诊断显示及通知开关保存在设备级 localStorage；登录凭据、开发标记、通知去重、诊断和 Angular 资源缓存保留各自的存储。群消息屏蔽、话题显示、全部头像显示、私聊详情、置顶表态、肤色及贴纸自动整理开关保存在账号 `preferences`；最近表态、表情选择器的频次/使用时间、最近贴纸搜索词和收藏贴纸使用顺序保存在账号 `usage`。这些账号数据只保存在本机，不跨设备同步。

打开聊天的定位偏好和窗口失焦时暂停跟随的开关保存在本机的账号 `preferences`。阅读位置单独写入 `chahua-reading-positions` 的 `positions`，主键为 `[environment, uid, key]`，会话键沿用聊天 ID 或 `聊天ID/话题ID`。每个键保存一个十进制消息 ID。普通记录以该消息为锚，保存消息底部相对视口顶部的偏移。没有偏移或应用偏移后消息会完全离开视口时，按消息顶部对齐。缓存末端和等待已读确认的最新位置都附带 `after: true`，重新打开时从该 ID 之后的第一条可见消息继续。最近会话缓存用 `resumeAfter` 保存同一个边界。校准前主动滑到缓存末端时，视口锚点也保留该边界，直到校准完成或用户再次滚动。已读确认不会清除锚点中的边界。滚动停稳、退出会话或页面隐藏时提交尚未保存的位置。校准和话题返回优先保持当前视口偏移。定位任务保留原始锚点，每次执行滚动前（包括补充分页后）都根据当前消息重新查找目标。原锚点被撤回或隐藏时，保留视口的可见范围，改用下一条可见消息并按顶部对齐。确认没有后续可见消息时，回退到前一条。定位和已读测量前，逐行核对消息组件绑定的对象及顺序，核对结果在数据或绑定变化时重新计算。新窗口尚未渲染时，暂停定位和已读推进。此时用户继续滚动或退出，按同一会话最后一次渲染的消息和末端状态保存实际可见位置。确认缓存末端仍是最新时恢复跟随。前台聚焦且消息未被遮挡时，跟随到实际可读的最新消息会更新续读位置。当前页面、最近会话缓存及重新加载的本地记录按同一规则处理已读确认。服务器游标覆盖续读位置后，只删除匹配的记录，保留新的历史锚点和本次定位已选定的目标。

SessionStore 完成服务端身份查询后、发布 user 前等待 AccountStorage 加载；本地加载与补充用户组查询并行，共用登录截止时间。本地加载超时后失效迟到读取，保留磁盘数据与登录凭据，通过现有登录重试入口重新加载；同账号已激活时保留内存值。首次内容显示不经过默认偏好或空草稿的中间状态。退出或身份变化清空内存并失效迟到读取，不删除该账号磁盘上的偏好、记录和草稿。写入先更新内存，每次事务绑定发起时的账号；已打开数据库时立即提交事务，包括现有 pagehide 草稿保存入口。数据库连接异常关闭时释放连接引用，后续写入重新打开数据库，保留当前内存状态。存储写入失败保留内存状态；数据库不可用时仍可读取当前 UID 的旧草稿，旧全局使用记录只有在归属事务成功后才启用。

## 启动存储迁移

LegacyMigration 通过 Angular 初始化器先于组件和偏好服务运行，只读取旧数据库 `wetty`。不存在旧库时中止创建；有旧库时将 Token 补入 `jwt_token`，把 `draft:聊天ID_thread_话题ID` 转为按原 Token uid 归属的 `chahua.drafts.uid` 与 `聊天ID/话题ID` 键，回复字段转为 `replyTo`，保留保存时间和更晚的新草稿。话题显示、全部头像、最近表情转换为 Preferences 的 localStorage 格式；已有新偏好不覆盖。

没有对应界面的旧设置以及无法确认归属的草稿保存在 `chahua.migration.wetty.backup`；旧贴纸排序同样留在备份中，现用贴纸包顺序以服务器 `stickerPackOrder` 为准。所有写入成功后标记已转换，再后台删除旧库；失败保留旧库供下次重试。旧标签页阻挡删除时不阻塞应用启动，后续启动跳过读取、继续删除；连接释放后完成删除并标记迁移完成。通知独立数据库不受影响。

AccountStorage 在服务端确认身份后接续迁移 localStorage：所有有效 `chahua.drafts.<uid>` 按原 UID 写入当前后端环境，保留文字、回复 ID 与保存时间，相同目标保留较新的草稿。无 UID 或格式不完整的草稿及 `chahua.migration.wetty.backup` 原样保留。全局显式偏好作为新账号的初始值；最近表态、表情选择器最近记录、收藏贴纸使用顺序只归入首次成功提交归属事务的账号。已有账号值不被覆盖。

数据与迁移完成标记在同一个 IndexedDB 事务中提交，成功后才删除对应旧键。失败保留来源供后续加载重试，清理失败保留完成标记，避免再次覆盖新值或复活已清除的草稿。迁移不创建恢复界面、不改变登录入口或多标签页登录规则。

## 身份、协议与入口

SessionStore 先按 localStorage、Cookie（当前键优先于旧键）和开发预设读取已有凭据，再处理 URL token。若两者的 JWT payload 都能解析出安全整数 `uid`、`gen`，且这两个字段分别相同，保留原 token，不因 `cid`、`ver`、`iat` 或签名字符串不同而替换；用户或代际变化时采用 URL token。没有已有凭据或任一 payload 无法比较时仍优先采用 URL token，交给服务端校验。无论采用还是忽略 URL token，均从地址栏移除该参数，保留其他参数、fragment 和历史状态。此处解码仅用于选择凭据，不验证签名、不证明登录有效；服务端在首个 `session.open` 中验证签名与当前代际，后续操作继续检查当前授权。

本地后端开发构建没有显式 URL 凭据或开发预设时，每次页面加载先匿名 `session.open`，再调用 `auth.createDevSession({uid, clientId, messageSync: 1, unreadSync: 1})`，以 sessionStorage 的 `uid`（默认 1）和本机持久化 clientId 换取并绑定身份；本次连接的两项能力以绑定回包为准。显式 URL token 即使因身份相同而保留旧凭据，也不触发开发会话创建。开发凭据在 `auth.refresh` 前保存并设置为下一次重连凭据。

localStorage 和 Cookie 使用同一个键 `jwt_token`；读取身份及刷新 token 时同步写入两处。Cookie 只属于当前主机，使用 `Path=/`、`SameSite=Lax`，HTTPS 下设置 `Secure`，每次写入续期 400 天。Cookie 过期不影响 localStorage；只有 Cookie 时自动补入 localStorage，并同样参与 URL token 的身份比较。退出、初次登录或自动重连握手返回 Unauthorized、服务端 `session.invalidated` 时清除两处；网络、服务器或身份查询暂不可用时保留凭据供重试。自动重连鉴权拒绝与服务端失效通知通过 RpcTransport.sessionInvalidated$ 进入同一失效流程，清除账号状态并由 SessionStore.expired 驱动登录失效提示；新的凭证清除失效标记。初次登录错误仍交由初始化调用者处理，开发身份失败可沿既有凭证回退。保留的 HTTP 上传请求继续使用 Bearer token。

iOS/iPadOS 17.2+ 与 macOS Safari 安装网页应用时复制 Cookie，不复制 localStorage；安装后两边存储独立，已安装应用不会收到 Safari 后续的登录变化。更早 iOS 不提供这条安装登录传递；`start_url` 固定为 `/chats`，不携带 token。[WebKit 安装行为](https://webkit.org/blog/14787/webkit-features-in-safari-17-2/#login-cookies)

选定身份后先完成 `session.open`，再依次调用 `auth.refresh` 和 `users.getMe`。`users.getMe` 返回本人资料、用户组和以斜杠结尾的个人空间地址前缀 `forumSpaceUrl`。资料页直接追加目标 UID 即可打开个人空间，无需等待 `users.get`。本地账号数据就绪后显示业务页面；包括开发会话在内的整次初始化共用 30 秒截止时间，超时退订当前等待，迟到响应不能覆盖后续重试。刷新 token 只替换存储与下一次重连凭据，不重新认证当前连接、不增加连接、不清空同账号资料。SessionStore 从成功解码的 RpcApi 结果和 Connection 领域事件更新本人资料；所有 savedMessages 结果均不参与更新。待发消息从当前身份派生作者资料。

默认 API 基地址为 `/_api`；跨域生产构建通过 `CHAHUA_API_BASE` 使用 `https://chahui.app/_api`，HTTP 与 WebSocket 共用该地址，凭据来自页面源的身份存储。构建与资源部署约定见 [README](../README.md#开发)。SnowflakeID 是有意使用的可排序无损 number 编码，RPC／HTTP／路由边界无损转换为十进制字符串，包含服务令牌 ID；普通 UID、计数与请求关联号不转换。null/undefined 原样保留；仅 UpdateChatBody.avatarImageId 与 PatchInviteBody.expiresAt 显式允许请求 null 表达清除，邀请有效期省略仍为 BadRequest。JSON 拦截器保留 FormData，二进制上传不按 JSON 转换。

App 先调用 SessionStore.restoreToken 同步读取并保存 token，后续 initialize 及登录重试复用内存中的 token；没有 token 时，生产构建显示前往发布帖重新进入的文字指引，不启动登录请求；开发构建在业务路径先获取开发会话，普通浏览器的 `/landing` 无凭证时仍显示该指引。有 token 时，普通浏览器的 `/landing` 只恢复 token，不刷新凭据、不获取用户、不启动通知或打开邀请预览。已安装 PWA 的 `/landing` 由同步路由 guard 重定向到 `/chats` 并替换历史记录，App 正常初始化登录。其他业务页面由 App 的身份加载/错误状态控制，进入时才执行登录请求。

RpcTransport 的请求截止时间从订阅开始计为 30 秒，包含排队；普通请求最多 16 个已发送、64 个未发送，序列化总字节最多 64 MiB，控制命令使用独立的 8 槽串行通道。退订只移除客户端等待，不新增服务端取消协议；迟到结果不再交给消费者。普通请求发送后仍占用并发槽位，收到响应才释放；从发送起满 90 秒仍无响应则重建连接并回收槽位，消费者超时或退订不取消此期限。断线同时失败所有已发送和未发送请求，重连不重放请求，也不回退 HTTP 或旧 WS。只有 MessageOutbox 保留既有的操作级消息重试。协议错误先终止连接及请求调度，再统一失败所有等待者，清理期间不释放槽位发送排队写请求。账号切换先关闭旧连接、失效请求与事件代际，再接收新身份的数据；同账号后台校准保留已知内容。

index.html 的启动恢复层独立于 app-root，内嵌文案从语言文件生成。主脚本错误、未处理的启动异常或 bootstrap 拒绝时保留恢复层；bootstrap 成功后移除恢复层及错误监听。当前语言和回退语言均加载失败时拒绝 bootstrap，避免渲染空白或翻译键。

index.html 的独立内联脚本在 Angular 加载前检查更新，先复用已有 Service Worker，没有注册时确认生产 ngsw.json 后注册 serviceWorker.js。脚本直接使用 Angular Worker 的 CHECK_FOR_UPDATES / OPERATION_COMPLETED 消息，Worker 脚本另用 registration.update() 检查。前台每 60 秒检查，恢复联网和 controller 变化时也尝试检查。同一脚本不并发检查，失败或超时保留当前页面并重试。

Angular Worker 在下次整页加载时提供已就绪的最新版本。内联脚本收到 VERSION_READY 后记录版本 hash，启动期间直接刷新，使用 sessionStorage 避免同一版本反复刷新。业务页面首次渲染后，AppUpdates 注册 reloadOnResume，内联脚本收到新版时只记录版本。toast 消失后，AppUpdates 记录对应 hash 以避免重复提示，不影响前台恢复或下次启动时应用新版。

页面从隐藏变为可见时，尚无就绪版本则发起一次更新检查。已有就绪版本时，页面只向本地 Worker 发送 CHAHUA_CHECK_RESUME。Worker 在通知聚焦窗口前记录点击时间和目标窗口 ID。若此次后台期间的通知点击唤醒了当前窗口，或 Worker 在 1 秒内未能确认，页面保留新版并跳过本次自动更新。再次切到后台后忽略上次恢复的回复。

普通前台恢复收到 Worker 确认后，AppUpdates 读取 Connection 的当前状态。仅当浏览器在线、聊天连接已认证且没有进行中的网络校验时才调用 reload，复用手动更新的发送队列检查。自动更新不发起网络探测，也不监听重连结果补刷页面。手动重新加载和首次进入业务页面前的启动恢复不依赖聊天连接。

设置页的手动检查同时监听 Worker 的版本事件，不把 `checkForUpdate()` 的 `false` 单独视为已是最新版本：收到无新版本确认且没有下载或安装失败时才显示最新；已检测到的后台下载等待 `VERSION_READY`，失败、离线未确认或超过 15 秒显示检查失败。已就绪版本继续保留，并读取启动监听层记录的就绪版本，避免漏过 Angular 订阅前的通知。

Service Worker 缓存应用资源（包括 landing 安装页及含表情数据的延迟加载代码），不缓存业务 API。页面导航（GET、`navigate` 模式且接受 HTML）使用缓存的 `/index.html`，覆盖聊天、话题、资料、设置等所有无文件扩展名的应用路径；查询参数不影响匹配。不为每个聊天或话题 URL 单独缓存 HTML。

导航 fallback 与服务器 SPA fallback 保持相同边界：`/_api`、`/.well-known`、`/icon`、`/icon-maskable`、`/emoji`、`/media` 及其子路径，以及末段带扩展名的路径，不回退为应用 HTML。普通 `fetch`、API 与资源请求不因离线或失败而收到 `index.html`。首次安装前仍依赖服务器的页面 fallback；缓存应用壳不代表聊天消息可离线读取。

表情选择器通过 PickerRecents、PickerSkinTone 替换第三方默认存储，使用 AccountStorage 按账号保存最近记录与肤色；最近记录仍保留十项及三天半衰期的频次排序，与 Preferences 的快捷表态记录独立。共享聊天数据仅在内存，连续消息的保留与释放由页面生命周期决定，没有离线消息数据库。

表情选择器不预取全部国旗图片。国旗图片使用浏览器原生懒加载，在滚动或搜索使对应图片接近可见区域时请求；加载失败沿用组件的 Unicode 字符回退。

## 本机诊断

Diagnostics 在应用初始化时启用，记录构建版本、时间、脱敏路由、联网与可见状态，以及 RPC 请求的方法、ID、连接代际、耗时、错误码／类型和重连状态。ConversationStore 在显示首次加载／分页失败前保留错误关联；页面错误与未处理拒绝保留分类和脱敏源码位置，不抑制原有错误处理。相同事件在 30 秒内合并计数。

聊天附件记录上传阶段、失败、成功和自动重试安排，按本地上传编号关联不同尝试。记录用途、原始及处理后大小、文件类型、尝试次数、耗时、进度、重试能力和可用的 RPC／HTTP／存储错误码及存储请求 ID。上传失败弹窗复制同一份本机诊断报告，以 upload.report 事件标记所选附件的当前失败信息。

页面事件最多 120 条、48 KiB，保存到当前标签页的 sessionStorage，刷新后保留；切换账号或退出时清除。生产 Worker 仅观察 Angular 自身的 fetch 调用，记录网络拒绝及 HTTP 错误的 URL、方法、mode、cache、destination、Accept 分类和耗时，不接管 fetch 事件、不改变响应或异常。Worker 失败环形记录最多 60 条、24 KiB，保存到独立 IndexedDB；账号变化时清除，迟到的旧账号请求不能恢复记录，快照只返回给身份匹配的页面。

导出时通过 MessageChannel 读取 Worker 失败记录，并收集 controller／active／waiting／installing 状态、缓存 index 是否存在，以及 `/ngsw/state` 中的驱动状态和 manifest hash；不导出原始 debug 文本或客户端列表。收集有截止时间，Worker 不可用时仍可导出页面诊断。存储不可用时仅保留内存记录，不影响正常使用。复制直接在用户操作中调用剪贴板，兼容需要同步用户激活的浏览器。下载复用同一报告生成流程，创建本机 JSON Blob 并通过临时对象 URL 触发浏览器下载，延迟释放 URL。异步采集期间账号变化时中止该次导出。

报告不包含 token、Cookie、请求参数／结果、消息正文、任意后端错误文案、URL 查询／fragment 值或邀请凭据；未知路径段与文件名脱敏，保留可识别的应用路径、数字 ID 和构建资源 hash。诊断只在本机保存，不主动上传；入口与反馈见[设置约定](requirements.md#通知静音与设置)，组件职责见[外围组件](components.md#设置与应用外围)。

## 何时请求

下表使用 RPC 方法名；参数是同一层命名字段，c/t/m 分别表示 chatId、threadRootId 和 messageId。

| 触发                                 | 接口与参数                                                                                                                | 消费路径                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 激活聊天分类或续页                   | `chats.list({limit: 50})`，归档加 archived，续页加 after                                                                  | ChatListStore → ChatStore → ChatListContent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 话题 tab，或消息 tab 开启话题        | `threads.list({limit: 20})`，archived 与 before 时间游标                                                                  | ChatListStore → ChatStore → ChatListContent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 消息/好友列表显示请求                | `friends.listRequests({archived: false})`                                                                                 | ChatListStore → ChatListContent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 打开请求历史                         | 同接口 archived=true；无前端续页                                                                                          | 独立历史查询                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 打开好友请求详情                     | 优先复用列表，缺失时读取 `friends.listRequests({requestId})`                                                              | PanelPage 按请求 ID 定位，传递对方资料与请求快照                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 显示 tab、归档计数或系统角标         | `chats.getUnreadSnapshot`，包含普通、归档、静音和未静音各集合                                                             | 消费者共享账号快照及实时变化                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 被覆盖的列表收到消息                 | 保留共享预览并标记读状态过期；返回后用逐会话快照校准，尚无快照时合并 RPC 读取，窗口外的新聊天从首页补读至原覆盖边界       | ChatListStore → ChatStore                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 列表失效（断线重连、手动刷新）       | `chats.list({limit: 50})`，读取到已加载条数或末尾                                                                         | ChatListStore → ChatStore → ChatListContent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 进入会话；缺聊天资料；打开详情或菜单 | `groups.get({chatId: c})`，按缓存新鲜度去重                                                                               | ChatStore → 标题、资料、权限                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 私聊或用户资料缺关系                 | `friends.getRelationship({uid})`                                                                                          | ChatStore.relationship → 三处共用                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 用户资料的验证方式                   | `friends.getAddInfo({uid})`                                                                                               | ChatDetails 在点击添加好友后读取                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 恢复普通对话，读状态无缓存           | `chats.getUnreadStates({conversations: [{chatId: c}]})`                                                                   | 页面决定打开位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 恢复话题，读状态无缓存               | `chats.getUnreadStates({conversations: [{chatId: c, threadId: t}]})`                                                      | 页面决定打开位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 话题缺订阅状态                       | `threads.getSubscriptionStatus({chatId: c, threadRootId: t})`                                                             | ChatStore → 订阅、归档与静音按钮                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 打开、定位、双向分页                 | `messageSync.page`；未协商时使用 `messages.list`。两者均传 `chatId`、`max: 50`、可选 around/before/after；话题加 threadId | ConversationStore → 页面                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 回复预览或话题根缺失                 | `messages.get({chatId: c, messageId: m})`                                                                                 | 页面局部预览                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 活跃可见消息进入视口                 | `chats.advanceRead`，[触底、暂停、离开时确认](../../docs/badges.md#when-to-advance-the-read-position)                     | ChatStore 更新读状态和计数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 活跃私聊或私聊话题的对方已读         | `chats.getReadReceipt({chatId: c})`；话题回复加 threadId，话题根另读普通范围                                              | ConversationPage；切换、重连或回执失效时读取，有授权游标时直接更新                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 进入会话/话题（active）              | `chats.listUnreadReactions`（话题加 threadId）                                                                            | 合并跳转 ID 并保存 readThrough；不立即确认                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| FAB 全部表态目标处理完成             | `chats.acknowledgeReactions({readThrough})`                                                                               | 按已查询快照确认，保留边界之后的新表态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 离开会话/话题                        | `chats.acknowledgeReactions`（不带 readThrough）                                                                          | 无论 FAB 是否查看完，整体确认当前会话表态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 进入会话/话题（mention）             | `chats.listMentions`（话题加 threadId）                                                                                   | 保留本次会话的跳转 ID；mention 计数由消息已读游标派生，不单独 ack                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 置顶栏、置顶页、消息菜单             | `pins.list`／`pins.listForThread`                                                                                         | 共享 ChatPins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 全局收藏                             | `savedMessages.list({limit: 50})`，续页加 before                                                                          | SavedMessageList 快照                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 全局目录搜索                         | `groups.list`（joined）、`users.search` 及候选邀请码的 `invites.getCard`，300ms 防抖                                      | DirectorySearch；群有游标，用户与邀请无游标                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 群成员二级页                         | `groups.listMembers`，chatId、limit、after、q、mode                                                                       | ChatMembers 局部分页                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 资料中的话题列表                     | `threads.listForChat({chatId, limit: 50, order, cursor, includeLastReply})`                                               | ChatThreads 按页请求，群聊和私聊均携带 includeLastReply。原样回传同一排序的 nextCursor，切换排序取消旧请求并重新读取首页。追加页按根 ID 去重，仅群聊按返回的期限本地更新热议标记。                                                                                                                                                                                                                                                                                                                                                     |
| 话题参与者二级页                     | `threads.listParticipants({chatId: c, threadRootId: t, limit: 100})`，cursor 用户 UID                                     | ThreadParticipants 局部分页                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 资料中的媒体二级页                   | `attachments.listForChat`，chatId、可选 threadId、kind、limit、before                                                     | ChatAttachments 局部分页                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 打开媒体或在普通聊天定位附件         | `messages.get({chatId: c, messageId: m})`                                                                                 | 当前消息的媒体集合，或所属话题路由                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 聊天内消息搜索                       | `messages.search`，chatId、q、sort、limit、offset                                                                         | ChatSearch 局部分页                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 邀请预览与管理                       | `invites.getCard`、`invites.getByCode({inviteCode})`、`invites.list`                                                      | InviteCard、StartChat、ChatInvites                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 查看完整表态                         | `reactions.list({chatId: c, messageId: m})`                                                                               | ReactionDetails；用 sortIndex 还原时间顺序并按用户聚合，按表情本地过滤                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 打开贴纸库                           | `stickers.listFavorites`、`stickers.listSubscribedPacks`、`stickers.listOwnedPacks`                                       | StickerPicker；窄屏点击包或收藏立即更新当前选择，再读取缺少的数据；包详情有缓存时先展示缓存并后台刷新；触摸设备的窄屏聊天贴纸面板预取相邻包详情，滑动时用缓存预览；滑入时共用同包在途读取，首次滑入可复用 5 秒内发起且已成功的预取，其余情况保留缓存并后台刷新；切回已加载收藏（包括空列表）直接使用本地内容，不重新读取收藏与包列表；侧栏在分组接近视口或点击定位时读取并缓存该包，不重复请求已加载包，宽窄布局共用进行中的同包请求；迟到响应只更新对应缓存，不改变当前选择；旧选择的失败不在新选择中显示；包列表按用户贴纸包顺序排序 |
| 打开单张贴纸搜索                     | `stickers.searchShortcuts({})`                                                                                            | StickerShortcuts 按响应的 maxAgeSeconds 在应用内存中缓存公开候选，到期后再次打开时后台刷新。并发打开共用请求，失败保留已有候选，一分钟内不重复请求。常用表情只在本机参与排序。                                                                                                                                                                                                                                                                                                                                                         |
| 聊天面板搜索单张贴纸                 | `stickers.search({q, emojis, limit: 40, offset: 0})`                                                                      | StickerSearch；仅在点击搜索、按回车、选择快捷表情或历史词时提交非空关键词。编辑草稿不发请求。同一搜索面板内，清空重输或切换关键词后再次提交会复用同词在途请求。文字按需读取表情词库，完整关键词扩展至多 64 个表情。新建空包和仅改包名不触发搜索。贴纸内容、可见性或订阅影响搜索时，已展示的查询在 250ms 内合并刷新，进行中的查询只补查一次。只有当前已提交的关键词可以更新结果和历史。关闭或切换账号后不再复用请求                                                                                                                     |
| 贴纸市场、翻页、搜索或切换排序       | `stickers.listPacks({q, sort, limit: 20, offset})`                                                                        | StickerDiscovery；榜单按 hasMore 续读，offset 按已返回条数推进，按包 ID 去重；搜索只读首页。重连刷新至已加载深度，保留已知内容并合并订阅状态                                                                                                                                                                                                                                                                                                                                                                                           |
| 打开表情和贴纸设置                   | `stickers.listOwnedPacks`、`stickers.listSubscribedPacks`                                                                 | StickerSettings 合并展示                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 打开贴纸包详情                       | `stickers.getPack({packId})`                                                                                              | StickerPackDetail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 好友验证设置                         | `friends.getSettings`                                                                                                     | 表单组件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

聊天内消息搜索去掉关键词首尾空白；单个字符也可搜索，空白输入不发请求。

从收藏或消息打开单张贴纸详情时，StickerPicker 用 `stickers.get` 读取贴纸及当前账号可查看的包。有包时只读取选中包的详情。选中包确认不可访问时重读一次贴纸归属，再打开仍可查看的包或展示单张贴纸。包内预览先读取该包，若点开的贴纸已移出包，再读取单张贴纸并保留选中状态。单张贴纸确认不可用时提示加载失败，待用户重新选择包内贴纸。重试从失败的读取继续。收藏网格使用收藏列表返回的摘要。

单张贴纸编辑使用 `stickers.update`，只提交相对打开编辑器时已修改的 name 和 emoji，传 null 表示清空。编辑成功后通过 StickerUpdates.captionEdited 发布包快照，触发当前搜索刷新。贴纸库与详情页通过 StickerUpdates.snapshots 接收编辑和包信息变更。收藏按贴纸 ID 同步名称和表情，保留收藏状态与顺序，无需重读收藏列表。贴纸、消息摘要、推送及收藏快照中的 emoji 和 name 缺失时返回空字符串。贴纸包缩略图不含 name，emoji 缺失时也返回空字符串。编辑贴纸名称或表情不会触发会话和话题列表刷新。重新加载对应列表项时，预览显示最新的名称和表情。`stickerPackOrderUpdated` 通过可选的 `subscription` 同步同账号各设备的订阅变更，单纯调整顺序时省略。本机订阅使用已有包摘要，订阅事件先于请求响应到达时也不额外读取详情。贴纸设置被子页面覆盖时，订阅变更留到返回设置页时统一核对。详情页的包摘要与已加载内容同步更新订阅状态，读取期间收到的变更优先于旧回包。`stickerPackChanged` 携带包摘要与最多四张预览。设置和市场原位更新已有条目，保留当前排名及账号订阅状态。贴纸内容变更时只刷新正在查看的包，其他包下次查看时加载。单张搜索盖住贴纸库时暂停相邻包预取，按包合并原库的分组读取和刷新。此时打开的预览独立读取详情。退出搜索时只补读仍选中或接近视口的分组，已移除或转私有的不可访问内容立即清除。同一次详情读取期间收到的多次内容变更合并为一次补读，旧回包不参与展示。私有期间的内容编辑只通知包主，可见性改变和删除仍通知已有订阅者。转私有立即移除订阅者的内容和封面，保留入口与独立收藏。连接恢复时核对订阅和当前详情。

包主删除或用户取消订阅成功后，StickerUpdates 通知已挂载贴纸库立即移除对应包及内容缓存；取消该包的进行中读取，并过滤重叠库列表响应中的旧条目。取消有效公开包订阅仍保留显式打开的贴纸详情。后续新发起的库读取以服务器结果为准。创建包与设置中重命名成功后，通过 StickerUpdates.changed 发布当前包快照；选择器与管理页上传成功后均直接用返回的 StickerSummary 通过 added 发布新增贴纸，不追加整包读取；移除贴纸通过 stickerRemoved 发布目标包与贴纸 ID，各视图在自身最新内容上移除成员，保留后续新增项和收藏状态。只有包摘要、尚无成员缓存时，不直接扣减摘要数量；按包 ID 去重补读该包，以成员结果更新数量和剩余贴纸预览。补读期间保留已知数量与仍有效的预览，移除已确认删除的预览；补读失败保留摘要，通过该分组的重试恢复。包详情读取结果同步包栏摘要，重叠的库列表读取保留已经确认的摘要更新。移除贴纸请求在详情页退出后仍向同一账号的已挂载视图发布成功结果，账号变化后丢弃迟到结果；已销毁页面不再更新局部状态。已挂载选择器与包详情原位更新内容、数量、预览和包名；重叠的包详情及库列表读取合并期间的确认变更，迟到响应不恢复已移除的贴纸。包顺序从 StickerPreferences 响应式派生，拖拽、服务器同步和失败回滚均保留当前包及滚动锚点，不重新读取贴纸库。

贴纸详情、选择器和消息菜单的收藏操作在发起处乐观更新，失败在原处回滚；成功后通过 StickerUpdates.favoriteChanged 发布完整贴纸及确认的收藏状态，同步所有已挂载选择器的收藏成员、各包中的收藏标记和 StickerFavorites 菜单状态，不重读贴纸库。与操作重叠的收藏列表和包读取合并确认变更，迟到响应不能恢复已取消的收藏或移除新收藏；原有贴纸 DOM、选中包及滚动锚点保留。账号变化后不广播旧账号写入的迟到确认。

创建贴纸包的请求省略 visibility，采用服务端公开默认值。管理页的编辑面板在点击保存时通过一次 `PATCH /stickers/packs/{id}` 提交已修改的 name 和 visibility；仅调整选择不发请求。成功后同步 StickerUpdates.changed，保留当前贴纸成员；失败保留名称与可见性草稿供重试。账号切换、离开或切换包后的迟到结果不更新界面。

发现面板搜索栏的创建入口通过 `stickers.createPack` 创建包，以 StickerUpdates.changed 同步空包详情并更新本地顺序；等待创建表单关闭后进入包管理页。创建失败保留表单输入，账号变化后不采用旧创建结果。

发现列表通过 `PUT /stickers/packs/{id}/subscription` 添加包，发现列表或整包预览订阅成功后由 StickerUpdates.subscribed 发布已有包摘要并更新本地顺序；已挂载贴纸库原位加入该包，详情仍按需读取，不刷新整个库。与添加重叠的库列表和发现请求保留已确认的订阅结果。账号切换清空发现内容并丢弃旧账号迟到响应；关闭面板后的同账号成功写入仍通知已挂载贴纸库。

贴纸收藏操作立即同步已加载分组，失败回滚。只有与操作重叠的收藏或包详情读取需要合并本地收藏结果，避免迟到回包撤销操作；操作完成后新发起的读取以服务器结果为准，允许其他客户端的修改生效。

Reaction 的已读是会话级：首次进入前台会话/话题时读取 messageIds 与 readThrough，只保存快照、不立即确认。后续查询将最近一次成功采用的 readThrough 作为 after，仅返回该边界之后新增且仍未读的表态消息 ID；空增量也推进读取边界，读取本身不推进服务端已读游标。重复生命周期共享当前查询或已知结果；有效未读零跳过查询，新通知触发增量校准，请求期间多条通知合并为一次后续增量查询。增量与尚未查看的目标合并；返回的消息即使此前已查看，也重新加入目标并重置可见时长，不依赖该消息的通知先到达。确认成功后仍保留读取边界。查询失败以及后台、面板遮挡、离开或重连导致失效的回包不推进读取边界。真实重连时清除读取边界和已访问记录，使旧查询失效并取消可见计时。等待期间和查询失败时保留原先可见的目标，成功后用完整快照替换旧列表。健康连接恢复前台保留已知结果。普通消息已读既不推进 reaction 游标，也不移除 FAB 目标。

页面完成进入及定位后，以消息滚动容器为根，通过一个 IntersectionObserver 观察已加载待查看目标的 reaction 区域。区域与消息视口相交时启动连续停留计时，不要求整个区域完整可见，消除条件见[需求与边界](requirements.md)；滚出视口、后台、面板遮挡、导航定位和节点替换取消计时。到时再次核对页面状态与区域边界，避免布局变更先于 observer 回调导致误清。迟到目标快照和 reaction DOM 更新后同步观察范围，无须再次滚动。普通消息与表态区域的可见性独立，普通消息已读游标不会消除视口外的表态目标。

表态 FAB、定位、可见计时和已读确认使用同一组过滤后的目标。来源未知或可能有未屏蔽用户表态的目标仍需处理。至少处理过一个目标、过滤后没有剩余目标且查询已结束时，按最新快照的 readThrough 确认，避免清除边界之后的新表态。确认期间暂停新查询，成功后清除本次已查看记录和快照内的隐藏目标；若返回仍有未读或期间收到通知，再增量读取新的目标，不自动确认尚未查看的目标。确认失败保留待确认边界，恢复前台时重试。查询失败不确认。真正离开会话时清空本地目标，以保存的聊天/话题身份发起不带 readThrough 的整体确认，不依赖旧路由仍激活，也不受面板遮挡影响。仅进入后台或打开面板不会确认；覆盖期间暂停读取，关闭面板后合并增量刷新。接口最多返回 1000 个消息目标。

Mention/reply 的未读由消息已读游标派生（`message_id > last_read_message_id`），没有单独的 ack：进入会话时读取 messageIds 供会话内跳转，读到最新后计数自然清零；跳转同样按时间从旧到新。

Mention 跳转列表按当前页面会话保存，首次读取、真实重连及新提及/相关编辑时校准。有效的已知零可跳过首次请求，未知或过期计数不能当作零；冷进入先复用聊天资料请求，确认群聊后再查。普通前台恢复和重复进入共享已知结果或进行中的请求；新数据在 100ms 窗口合并，查询期间发生变化才追加校准。离开、隐藏及切换会话取消请求；覆盖后返回保留已有目标，撤回和成功跳转的 ID 不被迟到快照重新加入。

提及候选取当前群聊或话题消息窗口末尾最多 100 条消息，按 UID 去重，结合其中的进退群事件判断成员是否已离开。默认列表按[候选规则](requirements.md#输入草稿与待发队列)展示，本地人数不足时才用 `groups.listMembers` 补充。输入关键词后立即按名字前缀匹配最近发言人，同时搜索整个群，结果就绪后按服务端返回的成员和资料展示，最近发言人优先。转发附言只查询目标群成员。

候选搜索不延迟正文或草稿更新。输入法组字期间也按光标前的文字查询，组字结束时用最终文本和光标位置重新判断。服务端查询按账号、chatId、关键词去重，关键词变化时取消上一查询，等待 200ms 后发出新请求。当前查询有本地匹配时即可选择，查询失败仍保留本地匹配。暂无匹配时等待期间保留上一轮候选，但不可高亮或插入。同一查询中用方向键选中的候选按身份匹配新结果。组件内最多缓存 32 个服务端结果，各自有效 30 秒；账号、聊天或 mention 开关变化取消请求并清空候选。

单会话读状态与账号汇总共用快照及实时变化，校准时机见[通知与静音](#通知与静音)。已知消息的编辑比较当前用户的提及状态，未改变时不刷新；比较用的最多 256 条提及状态由已接受消息快照与实时事件维护，未知旧内容仍需校准。提及和表态标记只表示有无，目标数量取自跳转列表；读取状态不推进游标。已加载话题更新自身计数及实时摘要，不重取其他分页；普通消息不引入未知话题；仅订阅者收到的 threadUpdate 补列表头部到原头部时间边界，订阅变化直接更新已知项，未知项或无法确认位置的通知按 ID 校准。普通话题消息不作废订阅缓存，threadMembershipChanged 的 status 快照直接更新 subscribed 与 archived；旧事件缺少 status 时才读取校准。

创建、编辑、归档、订阅、置顶、收藏、好友和群管理等写操作仅由用户动作触发。消息读标记由可见性触发。发送贴纸（自动整理开启且所属包在统计范围内）与拖拽重排后调用 `users.updateStickerPackOrder`；同步失败时重新读取 `users.getMe`，以服务器顺序恢复。请求期间的具体反馈见[加载标识](loading-indicators.md)。

消息图片转贴纸在点击菜单操作后、打开保存弹窗前读取 `stickers.listOwnedPacks`，提交 `stickers.createFromMessage`，只传 packId、chatId、messageId、emoji 和可选名称，前端不下载或重新上传图片。目标仅限自有包；列表成功返回后直接交给弹窗，空列表也打开，读取失败仅提示 Toast。用户可通过 `stickers.createPack` 创建新包，使用创建响应加入局部候选、自动选中，并通过 StickerUpdates.changed 和 StickerPreferences 同步贴纸库及顺序，不重新读取包列表。创建包与保存贴纸是两个独立提交，贴纸保存失败保留已创建的包，不重复创建。写请求不自动重试，60 秒截止或断网后的结果按未确认处理。成功返回的 StickerSummary 通过 StickerUpdates 同步当前已挂载的包详情与贴纸面板；进行中的包读取合并期间新增的贴纸并按 ID 去重，库列表读取保留期间新增包及数量，不追加刷新请求。离开或账号变化后的迟到写入回包不更新当前界面。后端不发送消息更新事件。

## 分页、刷新与页面生命周期

进入 `/chats/chat/:id` 及所属子页前，已有聊天资料时直接进入。私聊信息页复用仍有效的聊天列表资料，缺少对方摘要或通知状态、资料失效时才补读聊天详情。论坛资料与共同群聊数量仍按用户资料规则读取。未知聊天由 `resolveChatAccess` 等待当前账号登录，再通过 `ChatStore.ensureDetails` 复用进行中的查询与详情缓存。首次导航等待期间保留启动指示。已撤权或当前账号的群详情查询确认 Forbidden / NotFound 时，转到 `/chats/unavailable`，丢弃目标面板参数。首次导航及错误页返回聊天列表时替换当前历史项。账号切换后重新检查，旧账号和已取消导航的结果不再决定去向。

控制请求保持串行；`presence.watch` 和 `session.setAppState` 的同类未发送请求只保留最新完整参数（包含 requestId 与清空范围），被替代调用直接结束、不伪造服务端确认。已发送请求不替换、不跨连接重放。控制队列为心跳保留一个容量；心跳入队失败或收到错误后恢复后续尝试，已发送控制请求超时则重建连接，退订不会取消该截止时间。

Connection 对 `presence.watch` 的暂时性失败按 1 秒起、最多 30 秒间隔重试，只保留最新范围；权限、参数或协议错误不自动重试。范围更新、断线、账号切换与销毁会取消旧重试，重连后的范围由现有消费者重新发布。失败反馈结束未知状态的加载，已有可展示快照在暂时失败时保留，权限拒绝清除对应在线状态。

当前会话打开失败后，重连成功或健康连接恢复前台时重试原加载动作，保留消息定位、话题、过滤与滚动目标；加载进行中不重复打开，离开页面或失去访问权限后不重试。已有消息仍沿用增量同步。

健康连接恢复前台时，消息区间、话题列表、订阅、置顶和成功读取的私聊回执由已接收的事件保持，不重复读取；失败的查询仍可重试。保留的会话区间在隐藏时也应用消息同步变更，滚动和已读副作用只在当前页面执行。群资料、好友关系和申请历史缺少完整跨设备事件，仍校准；收藏等无可靠事件的数据保留原有读取。真正重连恢复监看，并独立校准列表与元数据。服务端普通事件队列溢出会断开该连接，强制走重连校准。

有 token 的 `session.open` 请求消息同步；只有服务器确认 `messageSync: 1` 才启用。每次重连先分块提交内存检查点，优先恢复当前聊天；确认连续且区间有效时不重新读历史。恢复前收到的新消息不触发本地通知，撤回仍关闭已有通知。同步新增或恢复已撤回的话题根时，按区间边界合并占位行，不触发新消息的摘要或未读更新；同步移除根消息时一并移除话题入口。服务端确认的占位行优先于本地编辑状态。单条撤回 RPC 回包清除消息内容，话题入口沿用当前区间掌握的回复状态；已收到撤回状态时，回包只确认操作完成。分页等待恢复完成，返回与检查点对齐的窗口：只合并检查点之后收到的补丁，历史窗口不跨越较新边界。未协商时保留一次有界向后补读及普通实时事件；历史不持久化。

普通切换或路由改绑时转移已成功加载的区间，包含已知空区间。最近区间缓存按聊天与话题区分，最多保留最近离开的 8 个范围，每个最多 50 条消息。跟随最新时取尾部，阅读历史时优先保留可见范围，保存首条可见消息 ID、其底部相对视口顶部的偏移和末条可见消息 ID；裁剪一侧用保留边缘的消息 ID 作为分页游标。重新打开时取走区间；缓存不持有页面、DOM、草稿、媒体资源或在途请求。缓存只将已接收的消息变更应用到已保留的范围，不主动补读或确认已读。断线后只暂停确认新鲜度；此前与同步流对齐的区间收到连续重放并通过恢复确认后才恢复证明，旧服务器提供的区间不能仅凭恢复确认变得可信。已知区间在校准前仍可展示。目标不在区间、筛选不同或缺少连续证明时，仅校准当前所需范围。缓存校准、重连或切换消息筛选期间，以用户最近一次主动滚动的锚点为准；保留旧区间直到对应区间就绪。

检查点过期、变更过多或已有区间缺基线时，保留可展示的消息，重新读取当前锚点窗口（贴底时读取最新）；隐藏区间在重进后再读。恢复窗口时同步更新输入栏引用和多选消息，只有窗口覆盖范围内缺失的消息才按撤回处理。保留窗口外的多选项。显示筛选不再匹配时丢弃对应的最近区间。权限可见性变化或检查点无效时立即清除聊天的消息、预览与置顶，仅重读当前窗口。逐会话快照或同步撤权确认不可访问时，立即停止展示消息、置顶和发送入口，并使进行中的读取失效；父聊天撤权同时覆盖话题，单个话题撤权不影响其他范围。迟到的旧回复不能恢复内容；重新加入后使用新基线。断线本身不等同于撤权。

回退到未协商消息同步的服务器时，逐会话监看仍保留此前撤权的父聊天。成员变化事件触发重新监看；只有服务端确认可访问后才恢复列表和当前会话，不重新启用旧的消息区间。

普通对话列表查询按普通/归档范围共享成员和进行中的请求；记录成员 ID、游标、覆盖边界和待补未读，字段从 ChatStore 派生。刷新从首页逐页读取到已加载条数或末尾，每页到达即合并进列表；刷新完成后以响应中的成员替换旧窗口，期间保留现有内容。被其他页面覆盖不使列表失效，也不在返回时读取内容：实时消息已更新预览，隐藏列表记录受影响聊天，返回后恢复逐会话 WS 订阅；尚无快照的范围按需补读，未加载窗口外的新聊天从首页按需补页至原覆盖边界或末尾。普通聊天撤回最新消息时，若会话页已加载包含该消息的连续最新区间，从区间内恢复上一条符合条件的摘要，按最近的普通消息和入群时间恢复排序。完整区间没有符合条件的消息时清空摘要。历史区间、未加载的被删消息或前一条消息落在更早分页时，仍由列表对账恢复。删除后的对账用于校准成员与未读，本地可确定的摘要不等待对账。连接实际断开后重连及手动刷新才校准完整已加载范围；归档、成员关系和删除按项更新。恢复前台本身不重读，避免切回窗口时等待请求。列表在进入动画开始前激活查询。初次显示或切分类等待当前分类的列表查询，固定入口和归档角标不参与等待。

已加载话题的回复消息通过 RPC 确认与实时通知的共用路径直接更新 ChatStore 的 lastReply 与 lastReplyAt；摘要版本阻止消息之前发起的列表响应覆盖新预览。待发回复直接从 MessageOutbox 派生预览与排序，不等待确认。话题列表的范围或按项校准负责列表成员与回复数，逐会话推送负责未读对账，已加载行的预览与排序不等待这些请求。私聊话题响应携带对方摘要，聊天资料缺失时直接用于列表头像和名称；群话题不携带对方摘要，列表不读取参与者。撤回最新话题回复时，复用会话页已加载的连续最新区间恢复前一条回复及其时间，根消息不作为回复预览；完整区间已无有效回复时立即隐藏话题，并清除当前区间根消息的话题信息。摘要版本阻止旧列表响应复活已清空的话题；后续新回复可使缓存话题重新显示。无法从当前区间确定前一条回复时保留对账兜底。

最新的根消息被撤回但仍有话题回复时，聊天时间线保留占位，聊天摘要按普通消息撤回的规则恢复。有效的连续区间可以在成员消息显示偏好变更期间恢复摘要。断点过期、区间仍待验证或无法确定上一条消息时，只校准该聊天列表项。普通聊天摘要、话题根和最后回复都与已知撤回状态核对。同一占位行的回复数更新不重新校准摘要。

只有消息 tab 开启话题时才使用两来源共同覆盖范围：未加载边界为 Infinity，末尾为 -Infinity，展示时间不早于两边较新边界的行。触底补覆盖较浅的一侧，相同则同时补。其他分类独立分页。群/好友的归档数字都是后端归档对话未读总数，不遍历归档历史分类型 count。

ThreadParticipants 独立读取服务端参与者分页，名单不从 ChatStore 或会话消息推导；ChatDetails 只传 chatId 与 rootId，根消息仍用于信息头部，应用壳向路由面板传入当前会话中同一话题的根消息；独立话题详情通过消息接口读取根消息。参与者 UID 游标是普通 number，ChatThreads 的根 ID 游标使用 SnowflakeID 品牌类型，生成客户端在 RPC 边界无损转换；两者的 null 末页游标原样保留。资料列表不写入订阅、归档或未读缓存。SavedMessagesPage 通过 SavedMessageList 读取全局收藏快照；进入媒体详情时保留列表与滚动位置；离开收藏及其详情时销毁列表，重新进入时重新读取。 重连或恢复前台时从首页刷新到已加载数量，新范围全部就绪后原位替换；等待或暂时失败保留已有快照及分页游标，重试沿失败操作的首屏或续页方向执行。刷新提交时，已打开的收藏菜单同步到同 ID 的最新条目；条目不再存在则关闭菜单。取消收藏只操作当前列表中仍存在的条目，失败恢复实际移除的快照。取消收藏期间合并并延后刷新，删除完成或回滚后再读取；账号切换或确认权限拒绝时清除旧快照，迟到回包不得恢复。

ChatDetails 可由 chatId 或用户资料打开；后者从共享好友关系派生 dmChatId，得到可访问会话后读取详情。直接进入个人资料的媒体子页也要等到 dmChatId 可用才发起附件查询。不为资料另存好友状态。验证方式在点击添加好友后读取，发送前在确认弹窗内收集验证信息；添加、解除好友与拉黑操作完成后刷新共享关系。

ChatMembers 的搜索输入使用 200ms 防抖，沿用 mention 的 `autocomplete` 模式；服务端搜索覆盖整个群，续页携带相同查询词。新查询取消旧读取并重置游标，响应就绪前保留当前列表；清空查询重新读取完整列表。搜索期间收到的成员变更优先于旧查询结果。切换群或账号清空搜索词及列表。成员列表和资料页收到 `canManageMembers: false` 时，依据请求版本更新本人角色并从本机管理群列表移除该群，不额外查询群详情。群详情或成员查询收到 `Forbidden` 或 `NotFound`，按请求版本清除本人角色、管理群记录和待审计数；群访问权的移除与恢复仍由会话同步处理。

从成员行进入资料后，在「成员管理」页提交操作。角色修改调用 `groups.updateMember`，移除调用 `groups.removeMember`，成功后仅更新本地对应成员，不重读全部分页。移除成功时，如果上一条历史记录是同一用户在该群的资料首页，则返回该记录；直接打开管理链接时原位替换为资料首页。切换群或账号后忽略旧操作回包。

资料视频网格只使用附件列表返回的文件名和大小，进入或滚动列表时不请求视频资源、首帧或播放时长。打开图片或视频查看器时按消息读取相册，单纯揭示遮挡不读取相册，文件直接用列表中的 URL 和类型预览。长按或右键打开菜单不发请求。“查看原消息”在话题内直接定位，在聊天汇总页先读取原消息确定所属话题。附件菜单、媒体查看器和文件卡片共用[附件下载逻辑](#媒体与语音)。同一消息中的附件按附件 ID 区分，跨消息转发的副本按消息 ID 区分。

资料列表的游标与请求属于各组件，组件销毁时释放；有下一页且无错误时挂载 Ionic infinite-scroll，触底请求完成后调用 complete，不用 loading 禁用正在工作的控件；无下一页或错误时移除，重试恢复游标后重新挂载；成员（含话题参与者）、媒体和搜索首屏不足一屏时 fillScrollViewport 继续补页。ChatThreads 直接接收服务端的根消息顺序与 nextCursor，只由触底触发续页，不读取普通消息，结果不限订阅状态。ChatThreads 与 ThreadParticipants 刷新同一范围时保留已有行及 DOM，临时失败保留游标并按失败请求的首页或续页方式重试；聊天/话题切换或销毁时取消旧请求，迟到结果不覆盖新范围。服务端确认无权访问或话题不存在时清空对应内容，不显示重试按钮。搜索与媒体汇总作用于所属聊天。

聊天搜索移除撤回的命中后保留其余已显示结果。续页按当前查询中已知撤回的命中数向前重叠读取，按消息 ID 去重，覆盖搜索索引处理删除前后可能变化的偏移量。撤回若使列表不足一屏，由同一补页流程继续；列表为空且正在补页时显示加载状态。

会话阅读状态分为跟随最新、暂停跟随和阅读历史。暂停原因消失后，等视口测量确认是否仍在最新位置再决定恢复跟随或转入阅读历史。一次视口测量保留主锚点，首条消息是成员变动时一并记录可用的非成员变动消息锚点。定位任务按对象身份判断定位结果是否仍有效。

入场已读边界属于当前账号对本次会话的访问。边界尚未返回时可以先恢复已保存的阅读位置，但暂停已读上报。定位完成、手动滚动、显式跳转和同步换页都保留进行中的边界请求。迟到结果更新未读分隔线和已读判断，不重新发起定位。会话访问结束或账号切换后丢弃旧结果。

定位任务在空闲、加载和定位三个状态间切换。从选择目标到实际滚动完成，同一任务负责取数、等待消息渲染和补页。显式跳转可以接管自动恢复，同级跳转只接受第一个。表态跳转在提交新窗口前检查目标是否仍有表态，失效时跳过该目标，保留仍有效的原窗口。会话存储先使被接管的请求失效，再判断现有窗口能否直接定位。本地命中无需请求，也要等滚动完成后才接受下一次跳转。缓存预览、日常跟随和前插消息后的视口补偿单独处理。跳转按钮根据任务来源和实际取数状态显示加载反馈。

打开窗口和分页分别返回本次请求的结果。定位任务根据请求成功、目标缺失、失败或取消决定下一步，全局错误用于界面提示和恢复入口。独立同步刷新接管窗口时清除旧任务及重试信息。普通翻页和消息变动保留原始目标，在渲染时重新解析。

补页失败后任务回到空闲，只保留重试所需的目标。点击重试会创建新任务，主动滚动、新定位、普通分页或离开会话会清除旧的补页重试信息。补页期间及失败后，已加载的消息可能尚未出现在正确的位置。此时暂停已读推进，直到成功定位、恢复视口或测量到用户主动滚动。

视口状态归属当前消息窗口，分为等待定位、恢复中和已确认。取数期间保留原窗口的状态。恢复中的窗口保留定位目标，显式跳转接管时暂停恢复，跳转失败或目标消失后继续恢复。补页被中断时仍可从原游标继续，失败时等待重试。替换窗口后，只有完成阅读定位、恢复可信位置或测量到用户实际滚动才能确认视口。普通分页、前插补偿和日常跟随保持原有确认状态。暂停跟随可以取消日常跟随。若同步或筛选换页已提交但还未定位，暂停时按换页前的可见锚点恢复，当前窗口未覆盖锚点时围绕它重新取数。未确认期间的布局测量不能覆盖上次确认的阅读锚点。

跳转期间主动滚动会取消目标窗口读取，恢复期间主动滚动则按实际视口校准区间。缓存恢复和同步刷新共用本次换页的手动滚动位置和暂停锚点，手动滚动优先。替换消息节点前、滚动结束、离开和页面隐藏时，按屏幕上实际显示的消息补测尚未上报的原生滚动。若回包后、渲染前的滚动使新窗口无法覆盖视口，保留原窗口并按新锚点重新校准，期间不推进已读。原窗口与服务器返回区间重叠的部分以服务器结果为准，避免补取期间重新显示已撤回的消息。开始离开时测量原会话的视口并保存阅读位置、提交已读进度。退出动画期间忽略后续滚动。返回保留的页面时，先恢复退出前的可见消息和偏移，再判断已读进度。若同步换页已使原视口落在当前窗口之外，围绕原锚点重新取数，期间不确认视口。只有前台聚焦、消息未被遮挡且符合已读条件时，补测才推进已读。进入时用同一会话尚在上报的已读消息 ID 校正过期的未读边界，后续新增的未读消息仍可定位。

下箭头以当前会话或话题的共享未读数和已读边界为基准。待上报和上报中的进度共用本次访问的有序消息 ID。跳转后保留已知进度，新窗口覆盖的区间以新数据为准，重叠消息只计一次，额外保留的旧窗口前缀至多 1000 条。待上报位置被撤回时，只能回退到用户确实看到末尾的有效消息。为此最多保留最近 1000 个候选位置的 ID 和消息类型，上报时清空。

- 已确认从本地阅读位置到最新消息的完整区间时，直接统计位置之后的有效消息。跳到历史窗口后，仍按同一会话或话题的消息 ID 去重、补入新消息并移除撤回消息。即使共享总数封顶，仍能显示确切的剩余数。保留的尾部超过 1000 条后回到共享计数规则。
- 未确认完整尾部时，只从普通计数中扣除已确认的有效消息，不估算缺页。撤回后等待共享数量校准时，移除已读记录不会暂时抬高数字。封顶计数保持 `999+`，按[已读位置规则](../../docs/badges.md#when-to-advance-the-read-position)分段上报。每段从服务端已读位置和上次尝试上报的位置中较新的一处开始，只计入已加载的有效消息。

事件无法回放的重连、消息同步重置或成员消息可见性变化会使旧窗口记录失效。如果服务端先确认已读位置、稍后校准数量，页面在校准期间沿用上一组边界和数量，避免重复扣减或数字回跳。上报失败时撤销对应的本地进度。本地计算只用于当前页面，共享读状态仍由服务端同步。

定位任务保留原始消息 ID 或已读边界，在渲染时按当前可见消息解析目标。进入会话时使用冻结的未读分隔线，下箭头使用点击时共享已读边界和本地阅读进度中较新的一处。按未读位置进入时，如果已读边界之后只有系统消息且仍有更新页，直接向后取页，保留最终窗口和向前翻页的游标。本人消息和保留的话题根可用于定位，但不显示未读分隔线。缓存校准期间也按实际视口判断是否已经到达未读起点。起点已在视口内或上方时继续前往最新，否则在缓存尚未校准或需要跨页时按边界读取消息。定位前发生撤回时，重新查找边界之后第一条有效未读消息；当前页没有候选且仍有更新页时，继续翻页，定位完成前不推进已读。按上次读到的消息 ID 续读时，如果其后的候选消息在渲染前全部撤回，也沿更新方向补页，直到找到下一条有效消息或到达末尾。

连续消息每页最多 50 条，使用普通 DOM。接近边缘 1.5 个视口时预取，一次一个方向；手指离开且惯性结束后才合并历史，以首条可见消息底部为锚。展开或收起长文时，用当前时间线的行键保持消息顶部位置。收起时若消息顶部已移出视口，则将其移回视口顶部。待发送消息取得服务端 ID 后仍沿用原行键。媒体预留尺寸；异步内容高度变化（如预览失败移除）保持同一可见消息的底部位置，跟随时继续贴底。实时到达、视口尺寸补偿与同步窗口恢复共用跟随限制。暂停期间用可见消息锚点恢复阅读位置，取消已排队的自动贴底。复用缓存或校准时，如果还有更新页且未覆盖原视口中最后一条已确认的可见消息，先合并后续页，再完成区间替换。渲染后如果锚点偏移仍超出列表底部，保留恢复目标并继续读取更新页，直到偏移可达、已到最新一页或用户主动滚动。最近请求的分页游标只属于本次定位目标，避免重复请求同一页。跟随基于页面可见性、站内遮挡及失焦偏好判断；普通消息已读仍要求窗口聚焦。显式分页与导航定位仍由原定位流程负责，避免重复补偿。浮动日期复用同一滚动状态和可见消息测量。

Ionic 会缓存页面实例。群聊进入其话题时保留群聊区间、消息 DOM 和滚动位置，取消未完成的消息读取、清理菜单和未提交附件并暂停语音；打开面板不触发主页面的 Ionic 离开生命周期，原位保留消息、编辑与未发送附件；遮罩覆盖期间不确认消息与表态已读，关闭后恢复阅读。置顶及转发记录页面保留来源区间和输入资源，返回复用原节点并按已有重连逻辑补取新消息。导航离开该群及其话题范围时释放保留的群聊页面资源。普通离开会话把符合条件的区间交给最近区间缓存，清理页面局部输入、菜单和读取；仅在真正离开后执行，允许取消 iOS 返回手势。列表释放查询消费者，共享资料/置顶仍可复用。局部读取和查询消费者随页面释放。已发出的资料写操作仍可更新原聊天的共享数据，界面收尾只作用于原范围；菜单等使用 takeUntilDestroyed 的请求随组件销毁结束订阅，MessageOutbox 则跨页面继续。异步结果使用请求版本或进入上下文，旧结果不能覆盖新页面。[Ionic 生命周期](https://ionicframework.com/docs/angular/lifecycle)

分栏下 App 持有 sidebarSelection，分类切换不改路由；单列分类共用 ChatListPage，通过无组件的子路由保留分类地址；普通分类之间切换使用 replaceUrl 替换当前历史项，打开归档和好友请求历史仍新增历史项。ChatList 保留四个 ChatListContent，仅起点与终点参与切换动画，各分类保留自己的滚动位置，只有当前分类激活查询和续页。ChatLink 在应用壳中维护一个稳定面板容器，PanelPage 根据静态配置加载内容并在销毁时退订预读取。关闭与内部返回遵循 PanelNavigation 的 URL 与历史规则；详情直接进入时以所属聊天为底层，通用面板以聊天列表为底层。ConversationNavigation.open 统一收藏、搜索、媒体定位、话题、好友资料、创建/加入与通知入口：导航成功后关闭局部弹层，失败保留原操作界面；同一会话直接通过 requests$ 定位。需要退出路由面板或切换会话时，定位随导航的临时 info 传入目标页面且只消费一次。goTo 供当前会话接收列表点击等即时指令。

## 实时事件与未推送的数据

| 事件                                                      | 更新路径                                                                                                                                                                |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| message                                                   | Connection 合并 RPC 确认与实时通知并去重；ChatStore 更新摘要，在已知范围合并未读变化；隐藏列表记录待补未读或首页位置；当前页面决定接收和是否跟随底部                    |
| messageUpdated / messageDeleted / messagesBulkDeleted     | 更新摘要、置顶与已加载区间。编辑同步引用摘要、提及计数与全局汇总，撤回将引用改为墓碑并移除对应搜索结果。会话、置顶和搜索的迟到快照遵循已确认的撤回状态                  |
| reactionUpdated                                           | 更新区间与置顶表态，保留广播缺省的个人选择                                                                                                                              |
| notification（mention/reply/reaction）                    | 服务端定向发送（包括撤销他人消息上的表态）；按会话更新提及和表态，无法判定时只校准受影响范围；当前会话合并读取对应跳转 ID（reaction 全部查看或离开时按会话级 ack 清除） |
| pinAdded / pinRemoved / threadPinAdded / threadPinRemoved | 更新已缓存的 ChatPins。置顶读取在途时合并新增、移除和撤回。相关事件与回包不一致时重新校准，已经反映的更新和无关事件不追加请求                                           |
| conversationReadStateChanged                              | 跨设备合并消息已读、标记未读与表态已读，和本机确认回包按相同版本规则处理                                                                                                |
| threadUpdate                                              | 更新已加载根消息统计；新订阅话题补列表头部，未读由 WS 推送                                                                                                              |
| threadMembershipChanged                                   | 用 status 快照更新订阅、归档与静音；旧事件无 status 时补读，列表按项更新                                                                                                |
| friendRequestReceived / friendRequestResolved             | 请求列表失效；接受时刷新聊天，相关好友关系查询失效                                                                                                                      |
| friendshipRemoved                                         | 刷新相关关系查询和聊天归档计数                                                                                                                                          |
| chatArchiveStateChanged                                   | 更新归档/静音字段并迁移已知列表项，未知项按 ID 校准                                                                                                                     |
| readReceiptChanged                                        | 已授权的游标按会话和版本更新；`privacyChanged` 先清除已知回执，无游标时重新校准                                                                                         |
| 首次 presenceUpdate、恢复前台                             | Connection 区分认证连接与前台恢复的 resync，同一次 focus/visibility 恢复只发布一次；健康连接保留事件维护的数据，断线重连校准已加载范围                                  |
| presenceSnapshot                                          | Presence 仅接收当前 `requestId` 的绝对授权快照；清除当前请求中缺席的用户/群，刷新期间保留已知状态；本机断网、断开或文档隐藏时不显示实时结论                             |

置顶栏和完整列表共用 ChatPins 的可见顺序。未手动排序的置顶排在已有手动顺序之前。完成排序时按范围调用 `pins.reorder` 或 `pins.reorderForThread`，提交全量可见置顶 ID。服务端在事务内校验权限及置顶集合，按提交顺序通过 `pinsReordered` 广播范围和顺序。客户端保留读取期间收到的排序，迟到的保存回包不覆盖已收到的广播。置顶集合不一致时提交方重新读取列表。列表取消置顶按确认时仍可见的原置顶 ID 调用 `pins.delete` 或 `pins.deleteForThread`，同一消息重新置顶后获得的新 ID 不受影响。

收到其他成员的置顶广播时，只用已列出的表态用户确认本人的选择。样本不完整且未列出本人时，选择保持未知。置顶列表回包提供当前账号的选择。

已认证的 RpcTransport 收到浏览器离线提示时提前触发现有心跳。验证以当前连接上提示之后实际发出的请求为准，匹配的成功或业务错误回包都能确认往返。此前已发出的心跳结束后，如仍待验证，随即发送新心跳。浏览器持续报告离线不阻止消息、在线订阅、自动重连或重新鉴权。验证通过只结束连接检查，单个请求按实际结果完成。浏览器恢复联网时可提前唤醒已安排的重连；确认失效的会话仍由登录流程处理。诊断中的 `rpc.network.check`、`rpc.network.verified` 和 `rpc.stopped` 按连接代次记录检查、应答与关闭原因。

RpcTransport 每 10 秒发送一次 `session.ping`，最多一个在途心跳；90 秒未收到有效心跳则重连，恢复前台时使用 30 秒过期边界。退避从 1 秒倍增至 30 秒并带抖动；套接字关闭与主动终止共用清理路径，先失效连接代际再通知等待者，每次失败只推进一次退避，认证成功后重置。只有文档可见且窗口拥有焦点时才上报 active，否则为 inactive；鉴权成功和 visibilitychange、窗口 focus/blur 时立即调用 `session.setAppState`，不等待下次心跳。Connection.connected 由成功的认证握手或开发身份绑定决定；真实绑定／重连只发布一次 Connected，健康连接恢复可见且聚焦时发布 Foreground，刷新凭据不发布 Connected。presenceUpdate 无在线用户列表消费者；stickerPackOrderUpdated 由 StickerPreferences 接收，替换 SessionStore 中的贴纸包顺序。重连时最新区间至多补一页，不扫旧历史；自动补读失败后记住待补游标，下次重连或前台校准继续重试，主动切换区间则取消该恢复状态；离线期间编辑/撤回/表态可能在重开区间后才更新。Presence 通过 Connection 调用 `presence.watch({requestId,userIds,chatIds})`，以该连接的可见范围替换服务端监看范围；Snowflake chatId 按生成的 RPC 元数据还原为十进制字符串。各处订阅合并、去重并应用数量上限后，只有最终的用户或群集合发生变化才更新订阅，顺序变化不重复发送。重新认证、恢复可见和隐私状态失效时仍重新发布订阅；非空范围立即取得 `presenceSnapshot`，随后每 15 秒刷新，发布前重新授权。客户端只采用最新请求的完整快照，绝不从本地页面推算群人数。

ChatListContent 在活跃列表中使用一个 IntersectionObserver，按实际进入视口的私聊行收集并去重对方 UID，注册到同一 Presence；滚出视口、切换分类、离开页面或销毁时释放对应范围。群组、话题和好友请求不注册列表在线范围；不为已加载但未显示的分页成员请求在线状态，也不为每行创建 observer、WebSocket 或轮询。列表、会话标题和资料的范围由 Presence 合并，聊天列表响应不另存在线副本。

当前请求范围、未知 ID 的 pending 与已接受状态分开保存；重新发布范围或 resync 不清空已知值，只有尚无已知值的用户/群 ID 进入加载状态。接受匹配请求号的快照时，先移除当前请求范围的旧值（包括服务端省略的 ID），再写入授权结果并结束等待；范围外的已知值可供切回时立即展示。按最近接受快照的顺序，最多保留 100 个用户及 4 个群的状态，不随滚动无限增长。文档隐藏时发布空范围并保留已知值，恢复可见后重新校验；实际断网、断开和账号切换才清空状态及失效旧请求，迟到回包不能恢复旧的在线断言或加载状态。状态行反馈见[加载与操作反馈](loading-indicators.md)。

本 PWA 始终发送 `requestId` 并拒绝缺少该字段的快照，以保留切换范围时的迟到回包保护；其他客户端可按[后端协议](../../backend/README.md#client-websocket-controls)省略该可选关联字段。

个人隐私策略在每次服务端快照发布时重新判断；隐藏时接收 `lastSeenBucket` 并整体替换旧快照，清除旧的精确时间、在线及 away 断言，前端不自行推算隐私区间。字段与存储约定见[后端在线隐私协议](../../backend/README.md#individual-presence-privacy)。PresenceSettings 进入时读取全局设置；ChatDetails 仅在好友的隐私设置子页可见时读取本人的在线状态和已读回执覆盖值，同一面板内再次进入时复用已确认的值。读取版本与对象 UID 一起校验，切换对象后不接收旧响应。保存全局设置成功后，`Presence.invalidateUsers()` 清除全部个人状态；保存好友覆盖成功后仅清除该 UID，包括范围外的保留值。失效操作推进请求号并重新发布当前范围，群人数不清空，迟到旧快照不能恢复隐私已失效的状态。服务端在全局策略、好友覆盖、拉黑／解除拉黑和好友关系变化提交后，通过进程内通知立即重算受影响的当前订阅并发送同一 requestId 的绝对快照；仍保留 15 秒周期，不增加公共隐私变更事件。范围外保留值在重新订阅时校正。查询或序列化失败时仍仅记录日志，前端可能继续保留旧状态，不新增 TTL 或强制断线机制。

PeerReadReceipts 只在活跃 DM 范围读取回执；普通聊天和话题使用不同的 scope。`readReceiptChanged` 不携带游标，仅使该 scope 的请求失效。范围、账号或页面生命周期变化会使旧请求失效；普通失效请求期间保留已知回执，隐私、拉黑或好友关系失效则先清除，迟到响应不能恢复它。置顶、搜索及其他预览不拥有回执状态；列表预览的私聊对方回执由 ChatStore 持有，仅用于本人最后一条消息的发送状态。列表初次加载使用后端列表响应的 `peerLastReadMessageId`；活跃会话取得的授权回执也按普通聊天、话题范围同步到已加载的列表缓存。同一范围的连续回执事件合并为在途请求之后的一次校准；请求与列表快照按版本合并，旧响应不得覆盖新状态。隐私事件不要求父聊天已加载，立即清除该聊天及已加载话题的回执，再读取当前授权结果；此前发出的列表快照和会话回执请求也不能恢复旧回执。

本机成功保存全局或好友回执策略、拉黑或解除好友时，ChatStore 同步发布对应隐私失效，已保留的会话页及列表缓存立即清除回执，不依赖 WebSocket 回声。好友操作按已知对方 UID 筛选；仅有话题且缺少对方资料的列表缓存重新校验授权；全局策略影响全部私聊。页面覆盖期间保留普通回执状态但仍接收隐私失效，返回时再读取当前授权结果。

没有推送的数据靠本地写响应、页面进入、手动刷新或 resync。好友验证配置进入时读取；贴纸库与表情和贴纸设置进入时读取；创建贴纸包直接使用完整响应，贴纸库及包详情页上传后按 ID 追加响应，数量以服务端摘要为准。自动整理开关与收藏贴纸顺序保存在本机，不跨设备同步。远端读进度和对方回执独立更新。较早开始的读取不能覆盖较新推送或本地操作；已读交错时补取对应读状态，不猜增减值。

### 群级活跃话题

[群聊话题发现](requirements.md#群聊话题发现)使用[消息同步协议](../../backend/docs/message-sync.md#group-thread-discovery)。MessageSync 持有 ThreadDiscovery，群聊主页与活跃列表共享当前群的一份内存集合。恢复完成后发起一次 `threadDiscovery.snapshot`，不等待历史、置顶或个人话题列表。两页都离开后停止关注。每个群的折叠偏好存入 AccountStorage 的 preferences，键为 `groupStatus:<群 ID>`。收起置顶栏时记录可见置顶中最大的置顶 ID，实时更新与重连后的列表按此判断新增。没有记录时以首次成功加载的列表为准。

只接收匹配当前请求、群和检查点的快照。已验证连续的消息批次按顶层根 ID 更新集合，删除根或根不再活跃时移除，单独删除一条回复不推断话题消失。按服务端时间校正本地定时器，在最近一个降级或过期时刻批量更新，前台恢复时重新检查。轮播、降级和过期都不发请求。

重连时用 `threadDiscoveryChatId` 和已有游标接续。同步重置后重取基线，权限或可见性变化立即清理，换号丢弃旧状态和迟到结果。断线期间仍按已知截止时间移除过期项。

## 输入、草稿与队列

输入和回复选择属于 ConversationEditor，Composer 持有未提交上传任务。离开、切换会话、后台和 pagehide 才写 DraftStore；相同内容不重复写，空内容删除。编辑已发送消息的目标、文本及链接开关仅保存在当前页面内存，不写 DraftStore，重新进入不读取或恢复旧编辑。ConversationPage 为当前聊天／话题注册主页面退出检查；导航到不同主路径时，有未提交修改先确认放弃编辑，取消导航保留输入，真正离开才清理编辑。查询参数面板及消息锚点变化保留编辑。刷新或关闭页面时，有修改的编辑通过 beforeunload 请求浏览器原生确认。普通发送草稿的文字、个人提及名称、回复目标及链接开关持久化，预览标题、图片和加载状态不写入本机存储。草稿正文保留 `@[uid:…]` 标记，`mentions` 只保存正文中仍存在且已知名称的个人提及，按 UID 去重并排除代码中的标记。列表和输入框直接使用保存的 UID 与用户名，不额外查询成员。普通发送在同步移交内存队列时清理发送草稿，编辑入队只清理临时编辑。列表按消息活动、草稿保存时间和待发消息时间的较新者排序；待发消息立即提供预览并置顶，确认后的摘要替换它，不为未加载聊天创建草稿行。

消息同步重新读取会话窗口后，草稿引用复用该窗口的消息；窗口确认目标消失时保留引用 ID 并显示撤回占位，窗口之外的目标复用本次同步重置后已发起的查询，缺少该查询时再单独确认。草稿引用话题根时与标题共享在途的根消息查询。旧同步模式在实际重连后按目标确认引用。

附件选择后立刻处理和上传；发送时把任务引用移交 MessageOutbox，立即上屏并释放输入区。编辑借用原任务，取消编辑不取消队列上传。文件、语音、贴纸单独发送时保留其他输入内容。已知私聊不可发送时，点击提交说明原因并保留文本、附件和录音；关系未知时交给服务器最终判断。

附件等待任一失败即结束，不等待其他上传；重试复用已完成 ID、继续进行中的上传并重试失败任务。待发送的新消息允许修改文字，附件保持提交时的选择。附件失败使用气泡上的感叹号重试整条消息，无法重试时说明原因。编辑已确认消息时仍可单独重试或移除失败附件。如果移除后没有内容，则恢复已确认的内容。如果有旧编辑在途，队列继续同步最新编辑。附件准备不占发送顺序；准备好后与文字共用每会话（chatId + threadId）的串行发送。前一条等待确认时暂停后续提交，失败后放行下一条；不同聊天/话题独立。创建请求发出后冻结正文、附件 ID 与 clientGeneratedId，重试使用原请求。编辑已发请求需先取得 ID，再调用 `messages.edit`；未发请求的编辑直接修改待发内容。

发送队列仅在 RPC 连接已鉴权时派发消息。断线期间点击重试，消息进入待发送状态，恢复鉴权后沿用冻结的请求和 `clientGeneratedId` 发送。连接可用时，超时、限流及服务端内部错误（含 `DispatcherInternal`）按 1 秒起、最多 30 秒间隔退避重试。前台校准及浏览器 `online` 事件可提前唤醒已连接的队列。权限、参数等确定拒绝保留失败状态，供用户手动重试。气泡与列表的投递状态来自同一队列项。新编辑产生新版本，只有服务器确认当前版本后才显示已发送。重新加载前由队列检查尚未可靠落盘的本地操作。

撤回立即停止创建重试。已有本机记录时，先在持有 Web Lock 期间写入撤回标记，再释放附件并清理记录。写入失败会恢复失败气泡并提示重试撤回，重连期间继续暂停发送。已标记的记录即使清理失败也不会重新创建。创建尚未派发或历次创建均已被明确拒绝（包括服务端过载拒收），且在途写入结束后确认没有本机记录时，直接清理内存任务。一旦有创建结果未知，就保留撤回意图，迟到响应、实时通知或正常加载取得对应 ID 后补 `messages.delete`。撤回会丢弃尚未派发的编辑。已派发的编辑独立接收确认，撤回被拒绝时立即恢复最近确认的正文并提示一次。迟到的编辑确认更新正文；编辑也失败时保留已确认的正文与该次编辑的失败状态。重连后的推送或消息窗口可以确认已发编辑，手动重试只提交当时已派发的版本。确认撤回后，迟到的编辑不能恢复正文。暂时断线或撤回回执未知时继续保留撤回意图。协议不能按 clientGeneratedId 查询/撤回，不扫历史兜底。已发送消息的编辑与撤回只在本次页面会话内处理。

含非空正文的新消息与贴纸使用独立 IndexedDB 发件箱 `chahua-outbox`。按后端地址、UID、clientGeneratedId 隔离，保存目标聊天/话题、回复 ID、当前请求与首次可能已发出的请求。正文保留链接预览开关，附件文件与附件 ID 只在当前页面使用。刷新后只恢复文字，纯附件消息随页面释放。如果服务端已接收带附件的原消息，则通过同一 clientGeneratedId 认领已有消息，后续文字编辑保留服务器上的附件。贴纸只保存 stickerId，离线恢复时用贴纸占位，确认后使用服务端贴纸。创建请求在派发前保存到本机，事务成功后才可跨刷新恢复。保存失败保留内存队列项，并在存储可写时将已有记录标记为等待手动重试。刷新恢复该状态，手动重试使用同一条消息和 clientGeneratedId。暂停标记和当前版本均已保存时，只有仍在内存的附件需要离开提示。编辑、重试和刷新都沿用首次提交起算的 24 小时期限。页面按到期时间清除本地项，启动或回到可见时清理过期记录。过期不撤回已送达消息。

登录和切换 UID 时恢复该账号记录，更新同一账号资料不会重新扫描。连接恢复时唤醒内存队列。同源标签页通过每条消息的 Web Lock 取得处理权；回到可见时可以接管已关闭标签页的记录。明确创建失败的记录恢复为可手动重试的气泡。结果未知时按冻结的创建版本重试，跨刷新时使用其文字或贴纸，取得 ID 后交接用户在待发期间提交的编辑或撤回。已取消且创建结果未知的记录只等待原消息的确认、推送或历史窗口，不为查找 ID 再次创建。包含本地上传的消息、已确认消息上的独立修改，以及浏览器无法使用 IndexedDB 或 Web Locks 时的内存任务，由浏览器离开提示保护。

会话页面持有或保留聊天／话题区间期间，已发布且最新编辑已确认的队列项交给该区间。没有页面持有对应区间时，发送队列在确认或页面离开时直接释放已完成项。待重试、待发布及尚未完成的撤回继续由队列处理。

本地与确认回声按 clientGeneratedId 保持行身份。已接受但尚未发布的语音继续用本地音频；实时通知、列表或后续 `messages.get` 确认发布后再换服务器附件。此时读取的 NotFound 不触发重新创建。

## 消息链接预览

新消息草稿在 250ms 输入防抖后按顺序尝试前三个未关闭 URL，找到首个 ready 后停止；编辑草稿仅在用户打开链接预览管理区后调用 `messages.previewLinks({chatId, urls})`，每次最多三个 URL；后端验证当前成员身份，复用安全页面与图片获取规则。前端按 URL 复用已知展示结果，面板关闭时仅保留新消息草稿首个可显示预览的自动获取；打开期间正文变化经过 250ms 防抖，开关操作立即重算名额。URL、账号、会话或编辑目标变化后丢弃不再匹配的响应。

后端草稿缓存按 UID 和规范化 URL 隔离，同一键并发请求合并；内存最多 128 项、10 分钟有效期，每个后端进程最多八个草稿抓取并发，单项含排队的截止时间为 20 秒。缩略图在内存中保留 WebP 字节，以 data URL 返回草稿界面，不写 S3。发送和编辑的准备阶段复用未过期缓存的标题、描述及失败结果；已关闭条目不被缓存覆盖。缓存缩略图仅在已接受的消息后台任务中上传；上传期间消息预览保持 pending 并保留标题、描述及截止时间，图片处理结束后转为 ready，上传失败则保留无图预览。期间编辑会为新版本重新安排任务，沿用过期编辑版本保护和废弃对象清理。缓存丢失或过期时发送不受阻，沿用正常消息异步抓取。删除链接并保存后会移除消息中的该条预览，再加回并保存可重新安排抓取，但仍复用同一 UID／URL 的有效草稿缓存；失败缓存有效期内不会因此立即重抓。

完整消息的可选 `metadata.linkPreviews` 随现有消息读取、发送确认和 `messageUpdated` 整体传递，不增加端点或订阅。聊天列表、话题、回复引用及转发的精简摘要也携带链接 URL、状态和标题，省略图片、描述与过期时间；前端从完整消息构造摘要时保留链接元数据，供统一的分享摘要判定使用。新发送的用户正文与媒体说明按出现顺序识别不同的 HTTPS 域名 URL，排除 disabled 后选取前三个，保留查询与片段；不推断裸域名，不读取历史消息补抓，不抓取 HTTP、IP 地址、凭据或非默认端口。系统、邀请、贴纸、占位和合并记录容器不生成预览。

预览状态为 pending、ready、unavailable 和 disabled；disabled 仅表示用户主动关闭，保存规范化 URL 与状态，不保存标题、图片或过期时间，也不发起抓取。关闭记录不占三条预览额度，不因排序或展示截断丢失。正文中重复的同一 URL 共用状态，删除链接会移除其状态。

发送与编辑的 `metadata.linkPreviews` 条目可提交 `status: disabled` 关闭、`status: enabled` 开启；请求状态枚举只允许这两种意图，不接受客户端指定 pending、ready 或 unavailable。disabled 不允许同时携带标题或图片源。编辑时未指定的 URL 保留旧的终态（含 disabled），pending 重新准备；省略 metadata 或传空列表不会重新开启已关闭链接，必须显式 enabled。重新开启且未提供标题或图片源时复用已有就绪结果或有效草稿缓存，否则重新抓取。状态修改沿用消息编辑版本与广播。

发送与编辑可提供最多三个所选开启 URL 的标题和图片源；无 status 的条目兼容原有提供内容的语义；新消息未提供或空列表仍启用自动预览。提供的卡片立即就绪且无描述，后端不抓取其页面，只按需缓存图片。未提供的卡片在入库后进入有界内存队列，等待与处理共用 30 秒截止时间；丢失、失败、服务重启或队列满均不重试。自动抓取使用纯 Rust 有序提取规则：标题依次尝试 Open Graph、Twitter、普通 meta title、HTML title、itemprop headline、JSON-LD 和文章标题元素；描述依次尝试 Open Graph、Twitter、普通 meta description、itemprop description 和 JSON-LD（description 优先于 articleBody）。标题与描述归一化空白并限制为 512 个 Unicode 标量。图片依次尝试 Open Graph、Twitter、itemprop image、JSON-LD image 和 image_src；空值或不合法地址继续尝试后续候选，相对地址基于最终页面 URL 解析。JSON-LD 支持对象、数组、@graph 与 mainEntity，不遍历作者或发布者等无关嵌套数据；不猜测正文图片，不执行页面 JavaScript。页面和图片只允许解析到公共 IP 的 HTTPS 域名，每次跳转重新验证并固定连接地址；浏览器只读取后端缓存的缩略图。通用抓取支持 identity 与 gzip 响应，gzip 流式解压；传输字节与解压后的字节分别受页面 1 MiB、图片 4 MiB 上限约束，解压沿用整体抓取超时，损坏或不支持的编码视为抓取失败。

后端根据部署配置为精确域名选择预览处理器和请求头，每次重定向按目标域名重新选择。未配置专用处理器的域名使用通用预览。配置格式见[后端应用配置](../../docs/local-setup.md#application-configuration)。

预览不修改消息的编辑标志。工作提交通过数据库行锁与 nullable `updated_at` 原子比较拒绝过期编辑版本或已撤回消息，并跳过 disabled 条目，保留其他 metadata 字段；编辑时间在微秒精度下严格递增。补齐消息资料后，后台在同一行的短暂共享锁内确认消息仍已发布、未撤回且编辑版本和元数据仍与快照一致，再将更新加入 WebSocket 发送队列。前端的 `Connection` 在当前账号内记住实时通知及本地确认中的撤回 ID，拦截随后到达的未撤回消息更新；重连时保留记录，切换账号时清除。语音未发布时可存入预览但不广播，正常发布包含已存结果。转发与收藏复制已就绪标题、描述和缓存图片，并保留 disabled 选择，不复制等待状态或重新抓取；缓存对象可被快照共享，源消息编辑和撤回不删除它们。

## 转发与聊天记录

服务端处理发送时为所选话题根消息批量捕获有效回复数，计数与会话话题入口采用同一查询条件。单条转发将计数写入 `metadata.forward.threadReplyCount`，合并转发将计数写入记录项和精简摘要。发送响应、卡片和详情通过 `forwardedThreadReplyCount` 展示快照中的计数。再次转发时沿用首次捕获的回复数，即使转发副本在目标聊天中又收到了回复。消息没有回复数快照时，才读取它当前的话题回复数。

话题页用已有的回复数加上未撤回的根消息判断是否显示整体转发入口，可转发数量为 1 到 100 条时显示。选定目标时通过 `threads.listForwardSources` 读取可见的原消息。服务端排除已撤回、未发布和系统消息，最多读取 101 条，超过 100 条时返回超限。客户端以返回的消息固定本次选择，更换目标沿用这批 ID。

转发由 `ForwardPicker` 包装共用的 `ChatPicker`，后者在 ChatsAndThreads 范围消费 `ChatListStore.chats(false)` 和 `threads(false)`，打开时激活、销毁时释放。两边所有已加载目标按最近活动混排，触底或手动继续加载时补覆盖较浅的可用流；并发入口等待同一个分页操作，完成后结束各自的无限滚动事件。一侧尚未加载或请求失败不遮蔽另一侧。查询独立保存首次／头部校准／续页的列表错误与按会话记录的未读错误；统一 error 优先展示列表错误，仅共享缓存已接受的有效读状态清除对应会话的未读错误，迟到的旧列表回包不清除较新的未读失败。有效推送快照被共享缓存接受后同样清除对应会话的未读错误，不影响其他会话或列表读取错误；随后到达的旧 RPC 失败不恢复已解决的错误。选择器只消费 listError，未读失败不覆盖目标读取失败或隐藏其重试入口；目标读取错误通过查询的 retry 重试，续页失败沿当前有效游标继续，不从头重读已加载窗口。已有数据在刷新期间保留。搜索为已加载目标的本地过滤，不请求群／用户目录或扫描所有历史。

`ForwardPicker` 在选定目标时将队列来源转换为 `confirmed()` 中的服务器消息数据，校验完成后在原弹层内渲染 `ForwardPanel`，不导航、不写入聊天草稿。关闭选择器时取消整话题来源读取。来源读取完成时重新检查选择器生命周期、来源失效和目标仍在当前集合中，关闭后的迟到结果不能打开面板。返回选择器时保留列表节点与确认面板，更换目标只校验新目的地。取消更换使该次校验的迟到结果失效。

`ForwardPanel` 用已选消息在本地构造单条气泡、合并卡片和合并明细。预览根据消息的 `audioPending` 和原记录的嵌套标志提示占位确认。发送时若出现尚未获准的替换，服务端在该次响应中返回当前所有需要确认的消息 ID 和原因。客户端仅就新增或原因有变的替换再次询问，并据此更新预览气泡、合并摘要及明细。更换目标保留预览和附言，关闭未发送的面板直接释放本地状态。

`ForwardDetails` 点击后才读取目标最近消息或转发记录。目标调用 `messages.list` 并指定 chatId、threadId 和 max: 20。每次打开单独读取一次。目标权限在读取完成前失效时取消请求。读取成功后，已取得的内容只保存在本次打开的子面板中，遵循[最近消息快照约定](requirements.md#消息转发)。本次合并的顶层明细直接取自本地预览。展开已经发送过的记录时，通过原聊天和原消息读取已有记录及其允许访问的子记录。待发记录详情保留已加载父层内容与滚动位置，返回时直接恢复。关闭详情、退出正在加载的子记录或失去记录来源的访问权限时，取消对应读取。

`MessageSelection` 持有多选消息 Map，分页不清空；已确认消息用服务端 ID、待发消息用 clientGeneratedId 保留对应消息或队列对象引用，消息更新替换对应引用、撤回移除选择。只允许已有服务端 ID 的消息参与勾选；尚未发布的音频使用队列 confirmed() 中的 ID。勾选不检查转发资格，点击转发时校验来源和消息类型；目标选择器固定 MessageResponse 或 OutgoingMessage 引用，选择目标时读取队列的 confirmed()，进入转发面板后不再持有队列项或跟踪 published()。选择器监听所选消息的撤回，收到通知后提示重新选择。已提交任务不再读取页面选择状态。批量撤回在确认时固定待处理数组；队列项先通过 MessageOutbox.waitForPublication 读取已发布确认或等待对应发布事件，沿用 30 秒请求超时。等待期间不取消队列项或释放上传资源；收集完成后重新检查选择与权限，通过 MessageActions.recallMany 一次调用 `messages.deleteMany({chatId, messageIds})`（1–100 条）。等待失败项保留，其余可提交项仍按一批处理；已由服务器撤回的所选项跳过。服务端整批校验并事务撤回，已撤回 ID 可重复提交；成功响应返回 `BulkDeletedPayload`，含 `complete: true` 与受影响的 `threadRootIds`，直接合并到现有批量删除事件路径，不等待通知回声。仅成功响应中的 ID 计入成功，请求失败时保留未撤回项。切换会话、退出选择或销毁页面后停止提交后续请求，迟到响应仍可更新原聊天数据，但不得修改新选择的界面状态。

用户确认发送后，客户端为本次提交生成 UUID，调用 `messages.sendForward` 提交来源聊天、消息 ID、目标和按原消息 ID 记录的已确认占位原因。服务端按操作 ID 获得事务锁，校验来源和目标权限，锁定当前所选消息，再复制附件或创建合并记录并发布。任一来源已失效则整批回滚。提交后广播更新。重试时，服务端通过操作 ID 在消息表的唯一索引中查找正文，核对发送人、目标聊天和话题后返回原消息 ID。撤回保留消息行，仍能确认已发送；更改已提交的目标会冲突。单条转发的两个入口共用快照逻辑；单条贴纸转发沿用普通贴纸 ID。合并记录保存完整贴纸元数据以兼容旧版读取，展示时按 ID 批量解析当前贴纸和读者的收藏状态。单条转发通过原消息 ID 显示来源；有引用预览时在 `metadata.forward.origin` 保存当时的来源与引用。没有已保存引用快照的旧单条转发从原消息关系读取摘要。消息响应中的可选字段 `canJumpToOriginalReply` 由服务端按目标消息的存活状态、聊天和话题范围计算，复用原引用的批量读取。会话页据此复用普通回复的定位和返回路径，收到目标撤回时撤销跳转。发送回执或匹配账号、操作 ID、目标聊天与话题的实时消息均可确认转发成功。首次确认将非空附言交给 MessageOutbox，若面板仍打开则关闭并提示成功。发送结果未知时，面板保留原操作 ID 和附言，用户可重试确认。关闭面板、离开页面或切换账号即丢弃尚未入队的附言。附言由普通发送队列处理失败、重试及回执。面板发送保留目标的已读位置，附言提及沿用普通消息规则，转发引用中的提及只用于展示。

`ForwardedRecords` 直接由 IonRouterOutlet 托管，沿用话题页面的导航与分栏；进入时保留来源会话的消息 DOM、滚动位置、草稿和未提交附件，返回复用已知内容。记录页在进入子记录或媒体页时同样保留内容和滚动位置；账号或路由授权范围变化时重置详情，迟到响应不能覆盖新的范围。聊天授权页面在可见时通过 ChatStore.watchReadStates 共享成员权限订阅；根消息删除或聊天权限失效时清除详情并递增请求版本，覆盖中的页面也处理失效事件。重连时重新校验详情，覆盖中的页面延至返回时校验；刷新和临时失败保留已知内容，Forbidden／NotFound／Gone 清除内容。收藏授权页面不受源聊天删除和成员权限事件影响。根消息详情使用 `messages.listForwardedMessages`，子记录使用根消息加 bundleId 的 `messages.listForwardedBundleMessages`；收藏使用对应的 `savedMessages.listForwardedMessages`／`savedMessages.listForwardedBundleMessages`。不可仅凭 bundleId 读取。卡片展示消费附带预览，不为每行请求详情；内部引用使用同一记录中的消息，外部引用显示发送时保存的可见摘要，内嵌语音不进入可跳转源消息的吸顶播放条。Snowflake 编解码涵盖 bundleId、原消息 ID 和内部引用的联合类型。

## 媒体与语音

发送和编辑时，已有附件按 ID、上传中的附件按任务引用记录遮挡选择。发件箱在上传就绪后，按本次上传结果生成 `spoileredAttachmentIds`，它是 `attachmentIds` 的子集。编辑省略该字段时保留未移除附件的遮挡设置，空数组清除全部遮挡。消息和资料页的附件响应中，`spoilered` 缺失按未遮挡处理。揭示仅保存在当前账号的页面内存中，按消息和附件区分，不写入路由历史或发往服务器。

浏览器原生下载使用 API 基地址下的 `GET /attachments/{attachment_id}/download?url=…`。链接带十进制附件 ID 和经过编码的公开原件 URL，点击之前不请求下载地址。后端按主键读取未删除的附件，核对原件 URL 后发出不可缓存的 307 重定向。存储服务的预签名 GET 地址有效期为 15 分钟，按库中的原文件名设置此次响应的 `Content-Disposition`，并使用 `application/octet-stream` 防止浏览器在重定向后直接展示文件。预览保留原始媒体类型。签名只在下载时生成，文件内容由浏览器直接读取。无附件 ID 的头像和本机 Blob 沿用原链接。

仅 iOS 主屏幕版使用 AttachmentDownloads。点击下载后按账号和 URL 合并任务，按[下载并发限制](requirements.md#媒体与录音)依次读取原件。取消排队任务直接移除，取消传输中任务中止读取。文件读取完成、传输失败或取消后立即让下一项开始，等待保存和系统分享不占用下载名额。失败后重试排到队尾。按实际读取的字节数更新已下载量。总大小优先使用附件大小，缺失时使用可靠的响应长度。已接收量超过声明大小时按总量未知处理。

文件卡片、资料页和查看器按附件 URL 和来源消息 ID 匹配下载状态。消息刷新或重新打开预览后仍显示同一任务的进度，同一附件的转发副本独立显示状态。传输失败后从转发副本重试时，任务来源更新为该副本。从面板重试或在传输中重复点击时保留原来源。重名附件从消息或资料页取得来源会话、发送人和发送时间，查看器沿用来源信息。会话名称从 ChatStore 读取，不额外请求。

下载胶囊按同一账号下连续进行的传输计算批次进度。排队中的文件按已接收 0 字节计算。将面板中排队和传输任务的已接收字节数和总字节数分别求和，两者都加上本批已完成的文件字节数，再相除。任一排队或传输中的文件大小未知时，仍汇总已接收量，隐藏总大小和百分比并显示不定进度条。文件读取完成后只累计一次，等待保存、重试保存或从面板移除都不改变累计值。传输中途取消或失败的文件不计入已完成量。所有传输结束或切换账号时清零，即使面板仍有待保存或失败的任务。

iOS 主屏幕版使用原文件名和响应类型构造 File，检查系统对该文件的分享支持。来源仍有效、页面可见、用户激活未过期且期间没有触摸、按键或切页时直接调用系统分享。首次调用收到 `NotAllowedError`、另一项正在分享或已不适合自动打开时保留文件，由下一次保存点击同步发起分享。分享接口报错时保留 File，重试保存直接调用分享接口。系统不支持分享的非视频文件用临时对象 URL 和原文件名交给浏览器，30 秒后释放 URL，不通过链接打开视频。任务只存在于当前页面，取消、交给浏览器、分享成功、用户取消分享或账号切换时释放。切换到其他应用后传输可能被系统暂停。

消息气泡、发送框和待发附件网格中的普通视频默认只预加载元数据；进入可视区域后临时允许自动预加载，并在元数据就绪时定位到片头请求首帧，不调用播放。定位完成、离开视口或失败后恢复元数据预加载提示；已定位的视频再次进入视口不重复定位，源文件替换后重新准备。预加载量由浏览器决定，无法保证只下载一帧。单视频的模糊背景复用已解码的预览帧，在本地画布上缩小绘制，不额外请求视频或封面；源文件替换时清空旧画面。视频贴纸在聊天和转发预览中均静音循环播放，图片和图片贴纸保留原格式的动画。画面就绪前的占位见[加载反馈](loading-indicators.md)。

上传先检查空文件与文件名，再读取限制，照片入口检测/压缩后申请签名 URL；文件入口保留原字节，MIME 缺失或为 application/octet-stream 时检测文件头并补齐上传类型，检测结果同时用于待发文件预览。签名 PUT 使用返回头，不携带聊天 token。AttachmentUpload 持有当前阶段进度（未知时不提供数值，呈现见[加载反馈](loading-indicators.md)）、AbortSignal、本地 URL 和成功 ID；重试复用已有任务/ID，释放时取消处理与上传。失败状态保留阶段、原因、大小上限及手动/自动重试能力，已完成的附件不重传。文件名按 Unicode 字符计数最多 255 个字符，压缩追加扩展名时截短原名以符合限制。

文件卡片的展示类型由消息类型与媒体类别决定，预览类型按附件 MIME 判断。图片、视频、音频和 PDF 优先使用各自的预览方式。MediaViewer 通过 img/video 加载图片和视频的原 URL。其余附件中，`text/*`、以 `+json` 或 `+xml` 结尾的 MIME 类型，以及 [mediaKind](../src/app/messages/message-attachments/media-kind.ts) 列出的 JSON、XML、配置文件和脚本等 `application/*` 类型使用独立的纯文本视图。点击后最多解码前 128 KiB 的 UTF-8 内容，以文本节点显示，关闭时取消读取。查看器历史状态保存附件 ID、URL、媒体类型、文件名、文件大小和尺寸，不携带上传任务。PDF 点击时打开浏览器标签并读取原件，确认 PDF 文件头后在该标签导航至 application/pdf 对象 URL。文本和 PDF 的读取需要存储地址允许页面发出读取请求。对象存储的 attachment 响应头保留。附件软删除后在下一次读取中标记不可用；已有缓存不主动失效，旧 URL 可能返回 404。展示集合保留不可用附件占位，查看器过滤不可用项并以附件身份计算点击索引。

同一账号会话中的附件共享上传大小配置和进行中的配置请求，配置读取失败后可重试。每个文件分别签名。配置和签名请求的截止时间为 30 秒，存储上传连续 30 秒没有新增字节则中止；媒体检测、元数据读取和压缩连续 30 秒没有进度增长则终止本轮，释放元数据资源，迟到的编码结果不再上传。HEIC 串行转换的排队等待不计入处理超时，取得执行机会后重新计时，排队期间仍可取消。普通压缩异常仍回退原文件。网络、超时、限流和服务异常（含 `DispatcherInternal`）按 1 秒起、最多 30 秒间隔自动重试，`online` 事件可提前触发重试；配置、签名及存储上传均以实际请求结果和超时判定，不根据 `navigator.onLine` 或 `offline` 事件拦截、取消或覆盖错误；无法读取或无效文件不重试，处理失败或处理超时、登录失效、权限及存储拒绝只允许手动重试。自动重试期间保留错误信息直到成功；弹窗操作重新检查附件当前状态，成功后忽略迟到操作，展示规则见[加载反馈](loading-indicators.md)。

静态图片保持比例、不放大、不裁剪，压缩候选同时限制短边 1400、总像素 800 万、长边 16000，尺寸向下取整。按实际像素透明度选择编码顺序：不透明图片 WebP → JPEG，透明图片 WebP → PNG；不支持或编码失败时尝试下一格式，第一个可用格式低于原体积 75% 才采用，否则保留原文件及原尺寸。HEIC 必要时解码为位图，该路径不要求体积节省。保留动图；所有格式编码失败回退原文件。原文件保留其原始格式，不禁止 AVIF 输入。浏览器已启动的不可取消编码结束后丢弃结果，不再上传。

视频通过 Mediabunny 转码，保留文件和视频轨道共同决定的显示方向。仅当转码结果低于原体积 50% 且轨道完整时，才用浏览器重读其显示尺寸。方向须与原视频一致，按长边等比缩放后允许短边有最多 2 像素的取整误差。通过校验后上传转码文件及实测尺寸。尺寸无效、读取失败、5 秒内未读到结果或校验不通过时保留原文件及原尺寸。取消上传会中止校验。

媒体处理后保留原图或原视频时，若上传未报告已发送字节且对象存储返回 `403 SignatureDoesNotMatch`，在同一轮上传内将原字节读入内存生成 Blob，使用同一个签名 URL 和请求头再上传一次。本地读取在取消或 30 秒超时后中止，读取超时仅可手动重试。重传失败沿用上传重试规则。

录音保存阶段只留本地 Blob，明确发送才上传。VoicePlayer 挂载时创建 Audio 并用 WaveSurfer 读取真实波形；音频文件首次点击播放时才创建 Audio。拖动时仅在当前文件卡片预览目标时间，松手时一次性更新当前音频的播放位置和共享进度。拖回起点后松手、取消拖动或更换音频时丢弃预览，恢复显示实际播放进度。两者都在点击手势中调用 play() 并通过根服务 VoicePlayback 互斥播放。主聊天、话题根和吸顶条按聊天、消息、附件和 URL 共用同一音频元素、播放进度和控制状态。语音波形解码后复用峰值数据，挂载时按当前播放位置绘制。波形加载失败不影响音频播放，下一次挂载时重试。最后一个气泡卸载后仅保留仍吸顶的音频。消息撤回、会话权限失效或文件音频的附件经新消息快照确认已移除或不可用时，停止对应播放并移除吸顶条。初始区间校准和分页返回的已确认消息都用于校验播放状态。仅在完整刷新范围内才根据消息缺失停止播放，分页窗口以外的消息不受影响。吸顶播放条读取其状态，点击标题经 ConversationNavigation 打开消息所属会话或话题并锚定到该消息；语音及可吸顶的音频文件共用全局倍速，独立音频文件预览始终使用原速。MediaViewer 的相册仅浏览当前消息的图片/视频，文本以单文件打开。

## 通知与静音

App 在会话初始化并确认登录后启动 PushNotifications。在线 WebSocket 优先，前后台页面均直接让 Worker 展示系统通知，未运行时由 Web Push 兜底。各平台与分栏布局共用同一流程；前台正在阅读对应会话且未被设置或 modal 覆盖时，只登记去重，不展示通知。

开发模式通过 `serviceWorker.js?development=1` 立即注册通知 Worker，安装后立即激活并接管页面；与生产共用通知展示、账号隔离和去重逻辑，但不导入 `ngsw-worker.js`、不监听 fetch。开发 Worker 自行处理当前通知点击，通过 `NOTIFICATION_CLICK` 交给 SwPush 和现有会话导航；没有打开页面时直接打开消息链接。AppUpdates 和启动更新脚本跳过开发 Worker 的应用版本检查。

NotificationPrompt 在登录后的应用壳内读取本机通知选择；支持通知、选择不存在且浏览器已经授权时，直接保存开启并在后台登记订阅，不再询问。明确保存过的关闭选择保持关闭；其余选择不存在的场景显示 Ionic alert。拒绝立即保存关闭并结束弹窗；允许在点击事件内调用 PushNotifications，授权和推送登记成功后结束，失败保留重试。弹窗等待状态由组件持有。

设置行不等待异步请求。PushNotifications 同步检查浏览器 API 与 Worker 配置，读取 `chahua.notifications.enabled` 和 `Notification.permission`；本机关闭直接显示关，开启且已授权显示开。NotificationSettings 未授权时提供申请按钮，直接在点击事件内调用 setEnabled(true) 保留浏览器用户手势，已授权时以开关控制本机是否接收通知。拒绝、关闭权限弹窗或无手势直接进入设置且缺授权时，保存关闭选择；NotificationSettings 的 refresh 不打断已开始的授权。

启动、进入通知子页，以及 Connection 在重连或恢复前台时发出的 resync，通过 refresh 在后台同步订阅；没有本机选择或环境不支持时不继续。开启且已授权时，读取浏览器当前订阅，缺少则通过 `push.getVapidPublicKey` 取得 VAPID key 并创建订阅，按账号、clientId、endpoint 和密钥复用 24 小时内成功的登记；内容变化或过期才调用 `push.subscribe`，不额外查询后端登记状态。相同同步共享进行中的请求，失败保留重试能力。后台检查无等待标识、失败静默；权限仍为 granted 时保留本机开启选择和已创建的 endpoint，下一次 refresh 重试，在线系统提醒不受登记失败影响。

关闭立即保存本机意图并清除已显示的通知，再调用 `push.unsubscribe` 和浏览器取消订阅；后端请求失败仍尝试浏览器取消。订阅操作按顺序执行并读取最新选择，后台登记进行中关闭会在该请求结束后清理。未增加持久重试队列；浏览器取消成功但后端未删除的过期 endpoint，由后端投递失败时清理。用户主动开关才设置 busy 并展示错误；后台操作不占用开关。

群聊主时间线管理员发送或编辑新增正文中的 `@[all]` 时，服务端在消息元数据中记录 `mentionsEveryone: true`，在 `message_mentions` 中按当时的成员保存收件记录。消息、列表预览和 WebSocket 事件携带该标记及显式点名的用户资料。展示、通知和搜索使用这项元数据。搜索跳过生效的全体提及，保留作为普通文字或代码的标记。编辑新增全体提及时，服务端在消息元数据中保存这次编辑的时间以识别对应收件记录，并通过与个人编辑提及相同的 WebSocket 事件提醒新收件人。以后编辑时保留原收件范围，移除最后一个生效标记时清除全体提及。离线推送在英文预览中用 `@Everyone` 表示生效的全体提及。`messagePreview.allMentionOffsets` 按 UTF-16 记录这些标记在预览正文中的起点。Web Worker 按本机语言替换这些位置，再按 100 个 Unicode 码点截取正文。Apple 通知扩展也可从 `wettyChat.messagePreview` 读取这些位置，系统提醒使用现有模板和英文提及兜底。

话题列表和订阅状态中的 `muted` 保存用户偏好，`threads.setMuted({chatId, threadRootId, muted})` 仅修改这一项。`threadMembershipChanged` 同步完整订阅状态，未读状态中的 `muted` 为实际生效的 `archived || muted`。带 `muteOnly` 的通知只更新静音偏好和有效静音状态，不改变列表归属，不补查未跟踪的话题。与未读快照重叠时仍校准受影响范围。

ChatStore 按账号和话题串行提交订阅、归档与静音操作。列表行、标题栏和资料页在最近一次确认的状态上叠加排队中的选择。普通与归档列表的成员同步、通知判断只使用已确认状态。服务端推送优先于正在提交的操作，后续选择仍按顺序生效。请求失败时只移除对应操作，保留期间收到的查询结果和推送。切换账号或失去访问权限后丢弃尚未发送的操作。

规则读取 ChatStore：自己、系统和已撤回消息不提醒。私聊及其话题的提及和回复按普通消息处理，不绕过静音、归档或话题订阅规则，不显示额外的 `@` badge、跳转按钮或后台标题提醒；普通未读数和表态提醒保留。群聊提及绕过静音，回复自己可绕过归档；群聊话题按订阅、静音与归档判断，提及自己或回复自己均可绕过话题静音、归档和取消订阅，父聊天归档仍优先。缺元数据只补必要详情/订阅，不扫描归档历史；群聊话题的提及/回复已经能确定通知结果时，不再查询话题订阅状态。后台 Web Push 在服务端按私聊普通消息规则筛选收件人，不投递仅由提及/回复例外触发的通知；私聊载荷携带 `ordinaryMessageBody`，Worker 使用普通消息文案。APNs 保留原有策略。

Worker 串行处理页面与 Push，在独立的 `chahua-notifications` IndexedDB 中按账号保存已处理消息 ID、聊天/话题已读边界。通知成功展示、前台阅读时抑制或撤回后登记具体 ID；仅确认已读才推进范围边界，乱序消息不会因更大的 ID 已提醒而被忽略。记录保存 30 天，覆盖后端 web-push 默认 28 天有效期，按过期索引清理；Worker 重启和通知被划掉均不丢失有效记录。通知中心补回仍显示的通知，账号变化清理旧通知，退出后停止处理 Push。页面通过 CHAHUA_SESSION 同步账号和设备语言偏好，Worker 将偏好保存在本机。控制器切换时页面重读共享偏好，自动模式下 Worker 在通知到达时匹配浏览器语言。新通知由 Angular onActionClick 唤起，缺少该字段的旧通知由兼容监听器唤起并发送导航事件。已有页面直接接收定位指令，冷启动使用兼容的 `#msg=ID` 入口，由路由守卫转换成一次性定位。

有 token 的 `session.open` 和 `auth.createDevSession` 单独协商 `unreadSync: 1`，每次绑定以本次确认结果为准，与消息历史同步互不依赖。ChatListStore.viewUnread 为 tab、归档入口、后台标题和系统角标共享账号级 `chats.getUnreadSnapshot`。首屏使用第一页的完整汇总，不等未读会话明细翻页完成。后续用 `nextAfter` 作为 `after`，按会话键读取有未读消息、提及或表态的会话，每页最多 100 条。全部就绪后由这些会话的贡献维护汇总，与列表覆盖范围无关。切 tab、切角标单位及健康连接恢复前台不重取整份快照。重连和手动刷新重新校准；同账号等待期间保留已知数字，切换账号时立即清除。

消息确认、本人其他设备的操作和服务器事件可能重复或乱序。消息进度、表态进度和对方回执按会话分别比较个人版本，不能仅凭账号最大版本丢弃另一会话的事件。快照翻页和定向校准期间都记录受影响的范围，防止迟到回包覆盖新状态。已知范围按新消息和已读位置更新；未读数封顶、可见性不明或无法判定剩余消息时，合并 `chats.getUnreadStates` 校准，每次最多 100 个不同范围。`caughtUp` 只覆盖本次确认的位置，不清除后来到达的消息。协议见[未读快照与已读事件](../../backend/docs/message-sync.md#unread-snapshots)。

PWA 必须获得 `unreadSync: 1` 确认；未确认时记录诊断并显示未读同步错误，不发送旧版未读请求。部署时先升级后端。范围、封顶和平台差异见[角标策略](../../docs/badges.md)。ChatList 只在 active 时发布当前 selection，隐藏的缓存页不覆盖选择。PushNotifications 根据主路由确定当前会话，按 Preferences.showChatNameInTitle 从 ChatStore 的现有资料派生浏览器标题，不额外请求聊天详情。后台标题前缀在会话页读取当前会话的共享读状态；系统角标和通知不受 selection 影响。

ChatStore 使用 SessionStore 当前账号的两个默认值，集中按「有效临时静音 > 会话 muteOverride > 群聊／私聊默认值」计算静音。列表图标、行内提醒和在线通知共用该规则；服务端 isMuted 是响应时刻的快照，不作为长期缓存。有限静音复用最近到期计时器，到期恢复例外或默认值，不修改已读状态。

ChatMute 的通知操作调用 `groups.updateNotificationSetting`，支持 inherit、alwaysMuted、alwaysUnmuted 和 temporarilyMuted。归档与静音字段分别维护版本；省略字段保留原值，显式 null 清除。保存期间，列表、详情和例外读取不覆盖该操作正在修改的字段；其他字段照常合并。RPC 结果和失败回滚只修改仍属于该操作的字段，较晚的通知或用户选择优先。保存结束推进字段版本，包括归档的 null 成功结果，拒绝保存期间发起的迟到读取。账号切换立即隔离聊天偏好，旧账号响应不能写入当前账号。

`notificationSettingsChanged` 更新账号默认值，已加载聊天直接重新计算，不逐聊天发请求；`chatNotificationSettingChanged` 合并完整会话偏好。兼容的 `chatArchiveStateChanged` 只合并携带字段。重连通过 `users.getNotificationSettings` 校准默认值，聊天沿用列表／详情刷新；详情同时返回当前用户的 archived，在线通知无需预先加载归档列表就能判断归档。健康连接回到前台不重新读取默认值。保存期间的重连读取延后执行，读取期间再次重连会补读，迟到快照不覆盖新选择。未读同步按本地到期时间更新会话贡献，不增加静音轮询。

NotificationCategory 分别调用 `users.listNotificationExceptions({kind})`，kind 为 group 或 dm，首页各读取 1 项以取得服务端 totalCount，分类详情以 chat ID 游标加载每页 20 项。下一页只读取该页；偏好事件及重连从第一页校准至已加载深度，重复失效合并且旧响应不落入新列表。刷新与失败保留已有列表；账号变化清除旧列表。恢复默认后刷新对应分类的真实总数，不从已加载聊天推算。默认开关通过 `users.updateNotificationSettings` 只修改对应分类，例外不受默认值变化影响。添加选择器仅在打开时激活 ChatListStore 的普通／归档查询，关闭时释放。删除所有例外调用一次 `users.clearNotificationExceptions({kind})`；响应和 `notificationExceptionsCleared` 事件携带实际清除的 chatIds，合并清空这些聊天的 muteOverride、mutedUntil，保留 archived，不逐聊天补请求。列表、例外和批量清除按整批合并聊天状态及字段版本，缓存 Map 每批只复制一次。RPC 结果只更新操作开始后没有新偏好写入的聊天，较晚的通知或本地选择优先，期间读到的旧快照不能恢复已清除例外；同一批通知已到达时不重复刷新例外列表。

测试拦截 HTTP、WebSocket 与上传。禁止向生产服写入或测试上传 S3；必须实测写入时使用本地后端及开发数据库。

静音与归档通过 ChatStore 乐观修改共享字段；归档与取消归档只改变 archived，保留原有通知偏好。兼容的 chatArchiveStateChanged 事件携带实际 mutedUntil，不能把归档视为永久静音或把取消归档视为取消静音。话题订阅修改已知订阅状态；未知状态在写入后读取。失败只回退版本仍属于本次操作的字段，后到的推送或选择优先。汇总计数使用写入提交后的会话事件更新。SavedMessageList 取消收藏时先移除快照，失败且列表未重置时按原位置恢复。

媒体查看通过 `/media` 路由打开，已发送附件的相册和选中位置保存在浏览器 history.state，支持返回、前进和刷新，不把签名附件 URL 放入地址。发送框预览的历史状态保存选中附件 ID，查看器从当前发送框解析已完成的上传任务及对应的本地预览；草稿或附件失效时退出查看器。上传任务使用实际提交的文件生成预览 URL，并在任务释放时撤销本地 URL。消息贴纸详情先读取该贴纸用于主图，再读取所属包填充网格。从贴纸面板预览时，详情先读取面板已加载的贴纸和所属分组，包内预览直接刷新当前包，收藏预览读取贴纸及其所属包。搜索结果预览有 packId 时直接读取该包。缺少 packId、包不可访问或贴纸已移出时，按单张贴纸重新确认归属。预览地址保存贴纸 ID，包内预览同时保存包 ID。确认发送按原分组记录使用顺序。详情面板从活跃会话绑定发送操作，通过该会话的输入框提交当前选中的贴纸。直接复制该地址不携带相册；对外分享继续使用消息链接。导航成功后关闭局部 modal、popover、alert 和 action-sheet；路由面板由面板状态管理，不参与全局关闭，Toast 保留自己的生命周期。

会话集合由 conversation-views 定义，列表筛选和汇总请求共用 categories、include、exclude、archived 的语义；主聊天与 thread 分开选择，显式加入不绕过成员、订阅或归档条件。集合消息数包含静音；PWA tab 数字和列表标题固定使用未静音集合的 `unreadConversationCount`，会话内标题始终使用该会话读状态的未读消息数。归档入口取 `unreadMessageCount`，不取会话数、未静音数或 attention。群聊及群聊话题的未读提及/回复统一记为 `hasUnreadMention`；tab badge 与列表标题的 mention 排除静音主聊天和静音话题，会话内标题使用该会话读状态的 `unreadMentions`。话题列表通过响应的 `chatKind` 区分群聊和私聊，不等待父聊天详情。行内 `@` 仍使用单会话 `unreadMentions`，按各自的有效静音状态决定灰色。重叠集合各自计数，不能相加充当全局总数。临时静音到期时按例外与默认值重新归类，即使该会话不在已加载列表中也要更新汇总。自定义文件夹属于未来范围，不改变当前 tab 集合。

Push 注册按当前账号、设备标识及浏览器订阅内容复用会话内成功结果；相同同步请求共享进行中的操作，失败可重试，关闭通知清除成功记录。订阅不变时最多每 24 小时在正常同步入口修复一次服务端注册，重新加载应用仍会注册。

会话归档或取消归档得到确认后，直接在普通和已归档列表之间移动已知行，只迁移该会话尚未完成的预览校准。静音推送携带的归档状态与当前列表归属一致时，保留进行中的补查，不重试已失败的请求。从头读取列表时，临时记录期间每个会话最后确认的归属，合并到读取结果后释放。撤权时清除对应记录。两边都没有该会话时，只由目标列表补齐预览。首次打开时先用整页结果，已缓存的列表在可见时才补查缺少的单行。

列表按项校准使用 `chats.list({chatId})` 或 `threads.list({rootId})`，仍受账号成员、订阅及 archived 条件约束。单项请求失败只重试该项；整页已带回有效的新摘要时复用该结果。单项回包包含期间已撤回的摘要时，遮盖正文并继续校准到有效摘要。操作回包或消息同步确认只有话题回复被撤回时，只校准对应话题。校准不移动已有分页游标。已知话题订阅变更直接迁移已有列表项，未知项才读取。RPC 操作完成与同一实时状态共用更新，已经校准的撤回回声继续更新会话数据，列表复用原校准。正在校准聊天或话题项时，未读补查和进入话题定位可复用同一回包。等待期间收到有效的逐会话已读推送即可继续定位。离开话题后，只有仍在等待未读数据的调用方才会触发补查。话题定位在路由切走后停止读取历史。话题更新与单行回包的回复数及活动时间一致时，可合并两者，保留期间独立更新的数据。零回复通知与列表中的有效回复冲突时，只校准该话题项，回包前保留已知内容。请求期间收到新的有效回复时，较早的单项或整页回包遗漏该话题时保留该行，只重新核对该项。批量撤回 `complete: false` 只应用墓碑，元数据与游标校准完成后的 `complete: true` 才读取摘要，threadRootIds 指定受影响话题；旧事件按聊天内已加载话题校准。好友申请决定的通知回声避免重复读取。

私聊回执事件可携带 readerUid 和 threadRootId：自己的读游标不触发对方回执查询，无关话题不查询；话题内主聊天回执变化只读取根范围，回复回执只读取对应话题。重复生命周期共享请求，查询期间新回执变化合并为后续校准；隐私失效立即清除旧值并隔离旧响应。旧事件缺 readerUid 时仍校准当前完整范围。

当前可见列表的已加载行、当前会话与后台标题通过 ChatStore 共享读状态，合并最多 512 个唯一范围。隐藏时释放列表范围，保留当前会话范围。未协商新版协议时，实时校准合并同一聊天内的变化，复用已有列表单行请求，或等订阅完整快照。订阅快照失败或等待超过 60 秒时，同一已订阅聊天最多每 60 秒发起一次兜底读取，期间收到消息也不会追加即时重读。首次定位和未纳入订阅的范围仍可用 RPC 校准。requestId 隔离范围、账号和本地写操作前的旧快照；权限撤销清零并移除列表项。协议见[后端 RPC 协议](../../backend/README.md#json-rpc-sessions)。

`MessagePreview` 按 messageType 判别 placeholder，再用固定枚举将 message 原因代码映射到翻译键；正文复用该预览，收藏和记录 DTO 保留原类型与代码。应用生成的通知使用相同映射，后台 Web Push 保留服务端的回退文案。既有占位消息再次转发不列入待确认替换集合。

实验室开关开启时，BlockedGroupMessages 在登录后首次使用、重新连接和返回前台时读取 `blocks.list`，只在内存保留当前账号的 UID 集合。资料页拉黑或解除拉黑成功后更新集合，读取期间已确认的变动覆盖迟到的快照。刷新期间和失败时保留已知集合，切换账号清空。关闭开关后停止额外读取。折叠只改变展示行，保留消息窗口和分页游标。定位时将段内 ID 映射到折叠行，测量已读位置时以该行所含的最后一条可读消息为准。

群聊实时提醒按 `actorUid` 过滤，消息到达和编辑按发送者过滤。未读列表只提供消息 ID，跳转时使用当前窗口和已有提及缓存中的发送者、消息自带的表态摘要判断，缺少信息时沿用原有定位请求。会话内保留待处理目标的表态摘要，消息移出窗口后仍可按当前屏蔽名单判断。未加载的目标可先用实时提醒的来源判断。快照返回前，同一消息上已知的未屏蔽用户表态不会被后到的屏蔽用户提醒覆盖，有表态摘要时以摘要为准。定位目标缺失、表态已撤销或全部被屏蔽时，一并检查定位页内的其他目标，按时间顺序复用同页的下一个可见目标。只有页面游标覆盖的范围内，才将未返回的其他消息视为已删除。整页目标均被屏蔽时保留当前窗口。每种表态的摘要最多提供五个用户，展示时只扣除已知被屏蔽者，保留原始数据用于更新、撤销和上限判断。打开详情时用 `reactions.list` 返回的完整名单过滤并重新统计。过滤不触发额外查询。

隐私首页通过 rxResource 独立读取 `blocks.list`、`friends.getSettings`、`privacy.getPresenceSettings` 与 `privacy.getReadReceiptSettings`，不以本地默认值填充未完成或失败的摘要。子页通过面板导航打开，返回时保留首页实例并重新读取最新设置，已知摘要在刷新期间继续展示；拉黑列表使用 `blocks.list`，用户项链接到现有资料页，复用其中的解除拉黑与关系刷新流程。

## 系统消息链接

`MessageResponse` 与 `MessagePreview` 的可选 `systemLinks` 提供目标 `uid` 或 `messageId`。`systemKind` 使用后端生成的事件枚举，决定成员变动过滤与译文选择；未知或缺失类型保留原文。`message` 保留可读协议短语及名字，PWA 从成员变动和好友申请通知的正文提取显示名字，[发言权限通知](#群发言权限)使用结构化字段。名字按纯文本渲染，切换语言时同步更新译文。目标 UID 不通过名字搜索；缺少 ID 的旧消息只显示文字。消息链接复用 `/m/` 短链接，点击时由消息链接路由守卫读取目标消息，成功后才进入实际所属聊天／话题并定位，取消置顶后仍指向同一条消息。目标读取失败取消导航，保留当前页面与历史记录并显示 Toast；NotFound / Gone 提示“消息已撤回或不存在”，Forbidden 提示“你不是该聊天的成员，无法查看此消息”，其他失败提示“链接无法打开”。浏览器直接打开短链接时，守卫等待 SessionStore.user 就绪后才查询消息；登录未完成或失败时保留原 URL，由 App 显示登录状态并处理重试，登录成功后继续原导航。首次直接打开时，Forbidden 进入聊天不可用页，其他失败进入聊天列表并显示 Toast。离开等待中的导航会取消登录等待或消息请求，迟到结果不跳转、不显示提示。

后端在消息流中，为置顶或取消置顶通知批量附上被引用消息的单层摘要 `pinTargetPreview`。PWA 首次展示直接使用该字段。目标不可见、已撤回、缺失或摘要为空时显示「消息」。摘要中的 URL 和 Markdown 链接只展示文字，点击聊天消息区的摘要定位被置顶的原消息。实时编辑更新已加载通知中的摘要，实时撤回清除被引用内容。编辑事件先到、旧通知后到时，客户端采用通知自带的摘要，正常重读时校准。重连通过消息同步补齐变化。旧协议重连时重新读取含置顶摘要的会话窗口，只在读取最新窗口期间出现分页缺口时继续补读。转发面板中打开的「最近消息」保留本次打开取得的快照。

聊天和话题守卫将旧地址中的 `#msg=` 或 `?message=` 转换成一次性导航指令，保留其他参数与面板状态。短链接先校验消息，再转向普通会话地址并携带同样的临时指令。目标地址已经打开时，ConversationNavigation 只响应携带消息指令的同 URL 导航跳过事件，把指令交给当前会话，不重建页面或新增历史条目。定位指令不写入 URL 或浏览器历史状态。

账号聊天偏好由 `users.getMe` 在登录初始化时返回：`showMembershipMessages` 默认 true，`showUnreadMessageCount` 默认 false。SessionStore 保存当前账号的选择，Preferences 只派生值并转交保存，不读写本机键。`users.updateChatSettings` 只提交被修改的字段，省略字段保持原值；返回的 `ChatSettings` 与 `chatSettingsChanged` 都携带两项完整值。账号偏好按数据库最后成功写入的值生效，不保存版本号。保存成功后 SessionStore 合并返回值并保留其他资料，失败保留旧值，退出或切换账号后的迟到响应不能更新新会话；较新的实时设置事件优先于在途保存响应。列表和消息响应的 `chatSettings` 携带账号偏好，正常读取继续校准。迟到的响应不能覆盖请求期间已变化的设置。共享计数偏好影响服务端 `appBadgeCount`，不改变 PWA tab、归档入口或后台标题的计数方式。不增加设置轮询。

群级成员消息策略保存在 `groups.membership_message_visibility`，枚举为 `members`、`admins`、`nobody`，默认 `members`。`groups.update` 的 `membershipMessageVisibility` 由本群管理员修改。群详情、聊天列表项和消息分页返回 `membershipMessagePolicy: { visibility, canView }`，账号 `chatSettings` 保持独立。后端按群策略、当前角色和账号偏好过滤群聊历史，再进行分页。摘要、未读及已读推进都不依赖成员消息的可见性。群策略拒绝时，单条消息、定位请求及伪造的话题查询均不得返回成员消息；WebSocket 消息与删除事件按群权限选择接收人。系统消息不产生内容推送。成员消息不允许引用、置顶或表态，旧引用及置顶入口不展示成员消息内容。

群策略变化时向群成员发送 `membershipMessagePolicyChanged`，角色变化时只通知角色变动的账号。事件只携带 `chatId`。ChatStore 将对应资料标记过期。只在列表出现过的群等下次访问时校准策略。群详情或历史已加载或正在加载时，通过共用详情请求校准，连续通知合并读取。前端按群记录策略变化时的请求序号，拒绝对应群的过期策略。同期发出的列表请求仍可合并摘要和分页，其他群的在途请求照常完成。确认权限收紧后，ConversationStore 清除受限消息，沿已有阅读锚点重建分页。历史分页在异步合并前再次核对请求是否失效。断线或刷新失败后随正常详情、列表和消息请求校准。策略开放后保留个人隐藏选择。

聊天列表和消息请求统一由后端读取账号偏好，不提供覆盖偏好的查询参数。切换偏好时，聊天列表、私聊和话题消息流保留原有分页，正常合并在途响应。群聊主消息流按新规则重新读取受影响的区间，迟到的旧规则响应不会混入当前区间。账号偏好仅对群聊主消息流先过滤成员变动再分页，群级权限则覆盖所有读取入口；查询与部分索引按 `system_kind` 排除四种成员变动事件；普通消息的类型为空，未知系统事件为 `unknown`，均保留。数据库约束保证仅系统消息具有事件类型，日常查询不解析正文。消息流以消息 ID 为游标；响应只提供消息与分页边界，不另行提供隐藏尾部的读取边界。重连从最后一条已加载消息继续查询；隐藏实时事件不更新可见区间的最新消息标记，不制造虚假的向后游标；空响应且无 newerCursor 时结束补读。空区间重连直接重取最新页，等待或失败保留已知空区间。

ConversationPage 继续过滤实时消息和显式定位的隐藏目标，日期、作者分组和未读分隔线均基于可见行。前端仅在窗口聚焦且可见消息完整进入视口后确认该消息已读，不对纯隐藏区间发送已读请求。系统消息不作为已读目标或未读分隔线起点。显示偏好和群策略的变化不触发未读重算。仅在请求完成、无错误、没有双向分页游标且可见行为空时显示空态。切换偏好重新请求相同阅读锚点附近的区间；当前历史位置之后没有普通消息可作锚点时，保留成员消息 ID 查询其附近区间，回包后定位下一条可见消息，没有下一条时使用前一条，确认没有可见消息时定位到底部。等待与失败保留已知内容；已在最新位置时继续贴底，被设置页覆盖期间保留锚点并在返回时校准。过期请求取消，迟到响应不能覆盖新偏好。刷新期间切回原偏好也重新读取区间，补回期间暂缓合并或被隐藏的实时消息；读取失败保留旧区间，重试仍向服务器读取。显式定位到仅被个人偏好隐藏的消息时，后端额外返回目标供存在性校验；前端定位下一条可见消息，没有下一条时使用前一条，整个区间均隐藏时定位到底部，不临时显示隐藏消息。

后端按[聊天列表规则](requirements.md#聊天列表)先用成员关系和群聊记录计算 `lastMessageAt`，排序和分页游标使用相同的时间与聊天 ID。命中页通过 `groups.last_message_id` 读取最近一条普通消息。ChatStore 同步更新摘要与排序时间，忽略实时系统消息，阻止迟到的列表回包覆盖新摘要。撤回后，连续的本地消息区间能确定上一条普通消息时，按它和 `joinedAt` 恢复排序。区间不足时通过列表单项查询校准。

建群、被添加或通过邀请码入群后，服务端向本人的所有在线设备发送 `chatMembershipChanged`，首次或重新加好友时发送给双方。事件通过 `kind` 区分建群、入群和建立好友关系，不依赖系统消息的发送或可见性。建群响应和事件共用一次单行查询。建立好友关系只更新私聊相关状态，不使共同群组或群成员资料失效。ChatListStore 按聊天 ID 校准列表项，保留已有分页边界。列表隐藏或首屏加载期间暂存，恢复可见或加载完成后补查。断线期间错过的事件通过重连刷新校准。其他成员的进出群消息不触发列表查询。

列表的“标记已读”提交摘要消息，后端推进到确认的位置。“标记未读”回退到摘要消息之前，跳过所有系统消息。收到带 `messagesUnchanged: true` 的 `visibilityChanged` 同步重置时，客户端仍清除旧权限下的历史窗口，保留列表摘要和分页。若消息版本也发生变化，则重新校准列表，避免遗漏并发消息。

## Discuz 用户组写入限制

`users.getMe` 返回当前账号的 `groupChatWriteRestricted`。SessionStore 在登录时读取，重连或回到前台时共用一次刷新；刷新期间保留已确认的值。收到带 `groupChatWriteRestricted` 原因的 RPC Forbidden 时立即应用限制，先于该拒绝发出的资料请求不能解除限制。账号切换清除旧状态。

群聊和群聊话题共用账号级写入限制。输入区保留草稿、附件和录音，并在置灰时显示「当前用户组禁止发言」。消息菜单、表情回应、批量撤回和发件箱重试根据同一状态禁用写操作。查看已有表情回应或话题、复制、收藏和管理员置顶继续使用各自的权限。转发和邀请卡片只禁用群聊发送目标。服务端拒绝的待发消息保留在原位置，解除限制后由用户手动重试。

话题的写入权限优先使用父会话类型，父会话未缓存时使用当前话题摘要中的类型。已知账号受限而会话类型待确认时，输入区先置灰并保留草稿。确认是私聊后立即启用输入，确认是群聊后显示禁言提示。

## 群发言权限

ChatStore 共享群模式、本人身份与个人模式，按更严格者派生有效模式，管理员豁免。进入群会话和打开详情使用去重的 `groups.get` 补齐权限；私聊会话复用已有资料缓存，不为群发言权限额外读取详情。列表行不逐项请求权限，转发与邀请卡片只在选定群目的地后读取详情；转发到已知私聊或私聊话题跳过群权限查询。管理员通过 `groups.updateSpeakingMode` 或 `groups.updateMemberSpeakingMode` 保存，成功响应进入共享状态。

`groupSpeakingModeChanged` 更新群模式；`memberSpeakingModeChanged` 更新目标成员身份和个人模式，并通知已打开的成员列表。群与本人字段分别记录版本，迟到的详情和保存响应不能覆盖更新的推送；保存期间的详情读取不能恢复旧群模式。账号切换清空权限缓存。重连使详情失效并校准当前会话、信息面板和成员列表；成员列表保持已有行，读到原加载深度后原位合并，期间的实时变更优先。

群内发言设置变更通知通过普通系统消息同步。MessagePreview 根据 `systemKind` 和 `systemLinks.speakingMode` 选择译文，个人通知使用 `systemLinks.targetName` 显示当时的名字，使用 `systemLinks.uid` 打开群内资料。消息仅用于展示，重放历史不更新当前权限，也不额外查询成员资料。

目录搜索对群与用户并行查询，8–12 位字母数字输入及可解析邀请链接同时查询邀请；仅用户模式不查询群或邀请。普通关键词未匹配邀请码时不显示邀请结果，明确邀请链接不存在或邀请已过期时显示对应状态卡片。各类别响应到达后立即展示，不等待其他类别请求结束；尚未完成时保留加载反馈，不显示空结果，群续页按钮仅在实际续页时显示等待；失败不丢弃其他类别结果；同条件重试保留已知内容，修改条件、清空输入或切换账号后旧回包不得覆盖新结果。群续页只请求群，不重复查用户或邀请；各类别分别保存错误状态，群续页只更新群错误，其他类别的失败提示保留到重新搜索或重试；请求期间禁用重复重试。邀请卡片复用搜索结果，不重复发起预览请求。

消息卡片和目录搜索通过 `invites.getCard` 获取群名、简介、头像及过期时间。同一邀请码只共享进行中的查询，再次加载时重新检查链接状态。卡片不查询个人资格和申请记录，已使用的指定账号邀请仍展示群信息。BadRequest 与 NotFound 均显示不存在，过期或撤销时返回 Gone 并显示已过期，网络或服务异常单独显示加载失败。

StartChat 从邀请卡片或链接获得 code 时立即调用 `invites.getByCode`；手动输入先解析邀请码或邀请链接，停止输入 300ms 后自动查询，空值或不能解析的链接不请求。同一邀请码的格式变化不重复查询；修改邀请码、切换账号或销毁组件会取消等待和旧订阅，迟到回包不恢复旧预览。邀请预览由后端先检查邀请码是否存在、是否过期或撤销：NotFound 表示不存在，Gone 表示已过期或撤销且无可查看的申请记录，空码返回 BadRequest；只要有效，就返回群资料及独立的 alreadyMember、canJoin，不因当前用户未受邀或定向邀请已使用而拒绝预览。StartChat 使用 alreadyMember 显示打开群聊，使用 canJoin 控制加入按钮，未受邀时保留群资料与禁用按钮。兑换遇到 403/409 时保留已知群资料并重查邀请资格，以处理成员条件变化、已入群或邀请被使用；重查结果原位更新。详情只使用邀请响应中的群资料及字段，不补发群资料、成员、在线人数或历史消息请求。

同一群聊的有效审核链接共用待审核状态，已结束的申请只在原链接上显示。过期或撤销的审核链接只允许原申请人查询该链接的状态。提交时取消同一邀请正在等待或查询的预览，防止旧响应覆盖提交结果。连接正常时回到前台仅重查待审核的邀请，收到当前用户入群事件时仍刷新相应邀请。预览确认已入群时清空验证草稿，避免隐藏的输入阻止打开群聊。

兑换邀请成功后，StartChat 直接将响应中的群详情交给 ChatStore，替换上一次成员关系的个人限制并复用详情，不再补发详情请求；入群请求期间收到的较新权限事件优先，旧账号回包不更新缓存或导航。已是成员时，邀请预览只用于导航，不覆盖现有权限。

ConversationThread 按主聊天、新话题、已有话题回复计算发送权限；话题根与回复数读取不受订阅状态过滤的共享摘要，取消订阅不改变已有话题的回复权限，回复数归零仍及时撤销“仅回复”权限。单独获取的话题根同样应用 `threadUpdate`，读取期间收到的回复数更新和根消息编辑优先于迟到的根消息响应，不增加补读请求；编辑按原消息的 `replyRootId` 判断。MessageComposer 保留本地未提交内容，MessageMenu 单独限制编辑与创建话题。MessageOutbox 识别 `RpcErrorCode.SpeakingRestricted` 及其 `effectiveSpeakingMode` 数据，记录有效模式供消息行展示，手动重试保留原 `clientGeneratedId`。客户端提示不替代服务端授权，协议见[后端发言权限](../../backend/docs/speaking-restrictions.md)。

隐私设置响应 `PresenceSettingsResponse`、`ReadReceiptSettingsResponse` 包含 `exceptionCount`，仅统计当前账号在当前好友关系中的显式覆盖。`privacy.listExceptions({kind})` 批量返回好友资料和分享规则；添加选择器读取 `friends.list`，不逐好友读取规则。单项修改复用 `friends.updatePresenceSettings` 或 `friends.updateReadReceiptSettings`，移除写入 inherit；`privacy.clearExceptions` 在事务中仅清除调用者对应方向及类别的覆盖，不改全局规则、对方规则或好友关系。查询沿用 friendships 的 uid1 主键前缀和 uid2 索引，不扫描消息表。

隐私例外保存成功后通过 ChatStore.privacyOverrides$ 更新仍挂载的好友资料并使旧读取失效；单项保存同时失效相应在线状态或已读回执快照。批量清空已读回执例外由后端仅向实际修改的好友私聊发送 `readReceiptChanged`，客户端通过该事件失效对应私聊及话题回执；RPC 成功后不再执行全局回执失效或重复补读，无关聊天保留原回执。账号切换清除例外列表及选择器，迟到请求不能写入新账号；刷新期间保留已知行，初次读取失败不显示空列表。返回隐私首页时重新读取摘要。

PanelNavigation 优先显示显式信息路由，其次使用当前会话内存中的主动选择，最后在宽屏读取 Preferences.sidebarMode。只有宽屏主动切换和关闭会更新本机偏好，写入失败时保留内存选择。切换聊天或话题时清除主动选择。缩放行为见[启动布局和导航](requirements.md#启动布局和导航)。

宽屏贴纸栏在会话间复用同一账号的选择器、进行中的读取和已加载分组。切换宽窄屏布局时，关闭贴纸菜单并取消进行中的手势。自动显示的贴纸栏因缩窄而隐藏时，选择器脱离页面，当前会话内再次显示时复用，离开会话后释放。因窗口缩窄或编辑消息等原因暂时隐藏的选择器继续处理删除和权限变更。隐藏期间重连只标记待刷新，再次显示时合并刷新一次。主动关闭时立即停止向发送框传递选择，退出动画完成后释放选择器。动画期间重新打开或切换到其他会话时，原动画结束不影响新宿主。切换账号立即释放旧选择器。

切换侧栏和缩放窗口都不添加浏览器历史条目。从没有面板参数的信息首页首次进入子页时，保留会话原地址，依次压入 `?info` 首页和子页，用同一标识关联会话原记录、首页及其子页。首页导航被重定向时停止进入子页。切换邀请页标签只替换当前子页，保留父级和深度。宽屏仅在来源标识匹配时按原方向跳过重复首页。在恢复的宽屏信息首页重选当前会话时回到原记录，保留前进到子页的路径。窄屏按子页、信息弹窗、当前会话逐层返回。从主动打开的信息首页进入搜索或头像预览后，即使返回的会话地址没有面板参数，也按历史记录中的来源恢复信息首页。关闭整个流程或选中搜索结果时直接回到会话。从信息子页切换到贴纸栏时，先通过退出检查并退出该面板流程，取消则保留原页面和偏好。浏览器前进可恢复原信息页。贴纸预览和贴纸包浏览保留底层贴纸面板及其浏览位置。

PanelNavigation 使用按类型命名的查询参数保存当前面板层级，例如 `?settings=privacy/blocked-users&profile=2`。面板参数从左到右表示从底层到顶层，最后一个显示；非面板参数不参与层级。设置、当前聊天信息、搜索、邀请、媒体和创建等首页使用无值参数，例如 `?settings`、`?info`、`?search`、`?media`；资料使用 `profile=2`，表态使用 `reactions=200`，贴纸与贴纸包分别使用 `sticker=123`、`stickers=123`，加入群使用 `join=code`，创建群和添加好友分别使用 `create`、`add-friend`。

设置内部的实际父子链压缩到同一个值，例如 `settings=privacy/blocked-users`、`settings=notifications/dm`、`settings=stickers/123`。跳过父页的稀疏链保留显式标记，例如 `settings=~privacy` 只有隐私页，`settings=~settings~blocked-users` 不补出隐私页。当前聊天或话题的信息页使用 `info=images`、`info=management` 等可读内部页，用户资料内部页使用 `profile=2/privacy`；其他聊天的面板值保留完整所属聊天路径。

每种类型只保留一个面板流程。同类新对象替换旧对象并移到最上层，其他类型保持相对顺序；设置内部切换保留实际经过且仍属于目标页的父级，移除旧分支。替换新增浏览器历史，因此原窗口返回可恢复替换前的界面；当前链接不再携带被替换的对象。退出检查覆盖当前顶层以及所有将被移除的面板，包括被其他类型覆盖的未保存表单；取消时 URL、输入和实例保持不变。

PanelUrlSerializer 按原始参数顺序解析，兼容绝对路径、重复 panel 参数及单个 panel 的旧链格式；重复的同名参数按最后出现位置归并，输出不保留重复面板 key。参数顺序属于导航协议，不排序。命名参数的值保留可读斜杠，其他参数和 fragment 继续使用 Angular 默认编码。旧入口路径仍由守卫兼容，内部组件继续接收原有面板路径及 view 值。

`history.state.panelDepth` 记录当前流程实际新增的历史步数，返回退一步，关闭回到流程起点并清除起点已有的面板参数；直接打开或复制链接时按 URL 的实际面板链退回，资料内部页先返回其首页。复制链接不复制浏览器操作历史，不人为补写历史条目；页面按钮可以逐层返回，浏览器返回仍遵循新标签页自己的历史。媒体载荷继续保存在 history.state，不放入 URL；只有媒体地址时不能恢复相册。媒体查看器由独立路由弹层呈现，从会话或已有面板打开均执行相同的入退场动画；底层面板保持挂载，关闭媒体只退回来源层级。弹层打开和关闭串行处理，退出动画期间保留媒体内容。

主路由守卫在查询参数变化和主页面切换时检查当前面板退出条件。好友验证注册未保存问题检查，浏览器返回、面板按钮及遮罩退出共用检查；保存成功先结束保存状态再返回。取消导航保留表单和历史位置。浏览器返回遇到可见的局部弹层时先关闭该弹层并取消主导航。会话跳转失败保留来源界面，只有成功后才清理局部弹层。

资料侧栏的隐私、群管理、邀请与图片/视频/文件切换通过面板地址的内部页后缀驱动，不改变会话主路径。首页的内容列表在进入二级页时保留实例，返回不重复读取；邀请和媒体组件按进入/离开创建和释放；首页不读取媒体列表或数量，打开媒体页才按当前聊天与类别读取。图片和视频网格传入 `includeSender: false`，服务端跳过发送者资料与头像查询。文件列表保留发送者，旧客户端省略参数时也返回发送者。话题详情的首屏与续页请求都携带 threadId，服务端先按话题筛选再分页。话题内定位附件直接跳转，由会话页提示目标消息已删除或无法查看。普通聊天定位需查询消息所属话题，打开相册需读取消息的完整媒体集合。切换话题后忽略旧列表、预览与定位请求的迟到响应。退出媒体页取消未完成读取；返回首页复用保留的列表与滚动位置。好友隐私子页等待好友关系确认，群管理和邀请子页等待本人群角色确认；列表摘要中的未知角色不视为无权限。加载失败在原页重试，只有确认无权限后才退出子页，并原位替换对应面板地址；被其他面板覆盖时也只更新所属资料页，保留来源层级和关闭深度。现有好友隐私和群设置保存接口、共享状态与权限更新路径不变。

会话激活后由 ConversationThread 读取缺少的话题根消息。恢复的消息窗口被替换时，如果新窗口和话题摘要都没有根消息且本次会话尚未单独获取过，保留同一次访问的已知标题并补读根消息。同步重置清空消息预览或聊天、话题恢复访问权限时，仅当前可访问的话题重新读取根消息，重置前的响应失效。同一聊天、同一话题的信息面板直接使用会话的根消息和读取状态。撤销访问权限时立即清除根消息，面板显示无权访问提示，不再等待或重试。返回缓存页面时等待会话重新激活，重试复用会话的读取入口。仅当来源不匹配或没有来源会话时，面板才独立读取根消息。回复数和最后回复时间取自根消息的 threadInfo 或 ChatStore 的话题摘要。threadUpdate 同步更新 replyCount 和 lastReplyAt。缺少时间时只显示回复数，不从当前消息区间或活跃时间推断。话题信息面板从匹配的 ConversationPage 获取转发入口，由 ConversationThread 根据消息总数控制可用性。话题通知开关和标题栏共用 ChatStore 的订阅状态与 setThreadMuted。面板遮挡会话时使在途表态快照失效，保留当前会话、已有跳转目标及已访问记录；关闭面板恢复可见后重新读取并合并，整体确认时机见表态已读数据流。

群资料首页复用 ChatStore 的会话偏好和入群申请概览，展示消息通知状态和本群待审数，无需额外请求。消息通知入口调用 ChatMute.openDetails，选中永久静音时提交 alwaysMuted，取消静音时复用快捷入口的恢复规则。ChatMute 读取 ChatStore 的分类默认、muteOverride 和临时静音到期状态。直接取消临时静音时，如果长期偏好本身会通知，则用对应的 inherit 或 alwaysUnmuted 清除时长并保留长期偏好。例外编辑器沿用 muteOverride 区分跟随默认与显式例外；有有效临时静音时也显示当前长期偏好，选择后提前结束临时静音。打开的菜单订阅 ChatStore 的临时静音到期时钟和通知偏好。

话题信息面板通过 ConversationNavigation.open 进入所属聊天并定位根消息。从共同群聊进入群聊时在目标历史条目记录来源，即使 Ionic 复用了栈底页面，移动端左上角也沿浏览器历史返回共同群聊列表。直接进入且没有前序页面时替换当前条目进入兜底页面。

### 邀请管理分页与发送

ManagedGroups 将本人管理的群 ID 以十进制字符串列表写入 AccountStorage 的 `usage.managedGroupIds`，按后端地址与账号隔离，默认为空，仅用于调度查询。群详情、本人角色推送、入群申请变化和待审概览可补充对应群 ID。待审概览只包含有待审申请的群，未出现在概览中的群保留原有记录。确认本人为普通成员、退群或失去访问权限时移除对应群 ID。

登录和重连时仅在管理群列表非空时读取入群申请概览。首次通过群详情确认管理员身份或收到本人升任管理员的事件时查询概览。普通入群和普通成员发言限制变化不触发查询。打开申请群列表复用概览。

收到 `inviteJoinRequestsChanged` 时记录对应群 ID，概览按 3 秒窗口合并刷新，当前群可见的审核队列按 500 毫秒窗口合并刷新。窗口结束时若上一次查询仍在进行，等其结束后再补查一次。审核成功后立即移除该行。连接正常时回到前台只重试失败的查询。消息主列表下拉刷新时，若入群申请概览加载失败，一并重试。同一账号更新个人设置不刷新申请概览或审核列表。退群成功或收到群访问权撤销事件后立即移除该群的待审数量。较早发出的查询仍可更新其他数据，但不能恢复已撤权的群或已处理的申请。

创建邀请时，指定账号使用 `targeted`，其他邀请使用 `generic`，所有加入条件统一通过 `requirement` 提交。单独的群成员条件使用 `chatMembership`。组合规则使用 `allOf` 或 `anyOf` 的 `rules` 数组。管理列表通过 `requiredChatName` 展示条件群名，只有群成员身份为必选条件时才返回直接发送目标 `requiredChatId`。在加入条件弹窗首次点击阅读权限信息按钮时通过 `invites.readAccessGroups` 加载用户组，同一次编辑期间复用结果，按 `readAccess >= minimum` 筛选。首次启用勋章条件或加载到含勋章的邀请时调用 `invites.medalCatalog`，同一群聊面板复用目录。预览仅返回资格判定结果和申请状态，隐藏条件详情。

`invites.list` 接受可选 `activeOnly` 和 `after`，按 `(createdAt DESC, id DESC)` 使用游标分页，响应提供 `nextCursor`；省略或传 false 仍返回全部类型以兼容已有客户端。有效记录未撤销、未使用且未过期。筛选先于分页，较早的永久有效邀请不受近期历史记录数量影响。每页批量补齐 `targetName`、`requiredChatName`，不逐行补发请求。查询复用群聊/创建者与创建时间索引，限定当前群或创建者范围。

ChatInvites 只请求并缓存 `activeOnly: true` 的有效邀请列表，不提供历史入口或主动刷新按钮，重新进入时加载；重试保留已知行，续页失败保留游标，首次成功空响应才显示空态。群聊切换或组件销毁后的迟到回包不更新状态。创建成功后结果直接插入有效列表；仅生成时立即关闭创建弹窗，直接发送邀请时等待发送流程结束后关闭。创建表单和已有邀请共用 checkRecipient、confirmDestination 与 share：直接发送邀请先检查目标再确认，随后创建并发送；已有邀请先检查再确认发送。检查和确认期间保持操作锁，失败或取消时不提交创建与发送，切换群聊后的回包不继续流程；撤销成功或已加载邀请到期后从列表移除，数据库记录仍保留。创建和发送各自保留失败输入；同一邀请和目的群的一次发送重试复用 `clientGeneratedId`。共用 ChatPicker 只在指定用户、创建成员条件或分享选择阶段打开，搜索、游标和错误状态归各实例所有。Users 范围激活普通与归档聊天列表，空关键词展示私聊 peer，按最近消息排序、UID 去重并支持列表分页；输入关键词后调用 `users.search({q, limit: 40})` 搜索用户，不限制为已有私聊，空关键词不请求 users.search，清空后恢复联系人；搜索期间不展示聊天列表的错误或分页入口，也不重新激活列表订阅，不创建会话；选中通过 `userSelected` 回填用户，取消保持原选择。查询失败可重试，迟到及关闭后的结果不更新选择器。JoinedGroups 范围通过 `groups.list({scope: joined})` 服务端搜索，保留所有已加入群（含归档）；分页游标绑定对应搜索词，切换搜索时保留已知行并失效旧游标，新首页返回前不续页；旧搜索的分页响应及结束处理不改变新搜索的结果、游标或加载状态。Chats 范围激活 `ChatListStore.chats(false/true)` 并合并分页，不激活话题查询。打开和销毁仅负责相应来源的激活和释放，后台状态变化不重新激活查询。选择器返回目标，调用方负责后续业务；限制群成员只填写条件，发送邀请通过确认框确认后才调用 `invites.send`，不展示发送详情页。普通邀请在 picker 内选定目标后检查权限，再弹确认或原因提示，取消确认或发送失败时保留 picker，成功才关闭。所有人可用的邀请通过 picker 选择目标；指定群聊使用 requiredChatId，并由 ChatStore.ensureDetails、isAccessible 与 canSpeak 检查访问及发言权限。指定用户在确认前调用 friends.getRelationship 获取 dmChatId 和 canDm；普通邀请的私聊目标从已知群资料获取 peer UID，缺少资料时才补读，然后同样读取关系。没有可用私聊、canDm 为 false 或群权限不足时只弹原因提示；查询失败不推断无权限。确认或查询期间切换群聊后不继续发送。实际发送前再检查邀请有效性及共享访问／发言状态，服务端保留最终校验；确认后权限变化或请求失败也使用提示框，不用失败 Toast。
