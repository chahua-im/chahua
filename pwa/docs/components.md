# 组件

组件负责本地交互和显示；跨页面数据通过共享 Store 读取。表格只描述输入输出、字段归属和依赖，产品行为见[需求](requirements.md)，请求协议见[数据流](data-flow.md)，尺寸见[外观](appearance.md)。

## 组件关系

```mermaid
flowchart TD
  APP[App] --> LANDING[Landing]
  APP --> OUTLET[IonRouterOutlet]
  APP --> LIST[ChatList：分栏侧栏]
  PANEL --> SETTINGS[Settings]
  SETTINGS --> STICKERSET[StickerSettings]
  STICKERSET --> PACKDETAIL[StickerPackDetail]
  APP --> NOTIFICATIONS[NotificationPrompt]
  OUTLET --> LISTPAGE[ChatListPage]
  LISTPAGE --> MOBILE[ChatList：单列内容]
  LIST --> CONTENT[ChatListContent：分类列表与分页]
  MOBILE --> CONTENT
  CONTENT --> ROW[ChatListItem]
  OUTLET --> PAGE[ConversationPage]
  OUTLET --> PINS[PinnedMessagesPage]
  OUTLET --> SAVED[SavedMessagesPage]
  APP --> LINK[ChatLink]
  LINK --> PANEL[PanelPage]
  PAGE --> MSG[Message]
  PINS --> PREVIEW
  PAGE --> MENU[MessageMenu]
  PAGE --> COMPOSER[MessageComposer]
  PANEL --> DETAILS[ChatDetails：侧栏或 modal]
  PAGE --> PRESENCE[UserPresenceDisplay / GroupPresenceDisplay]
  COMPOSER --> RECORDER[VoiceRecorder]
  COMPOSER --> LIBRARY[StickerLibrary] --> STICKERS[StickerPicker]
  COMPOSER --> VOICE[VoicePlayer]
  RECORDER --> VOICE
  MOBILE --> VOICEBAR[VoiceBar]
  PAGE --> VOICEBAR
  VOICEBAR --> PLAYBACK[VoicePlayback]
  VOICE --> PLAYBACK
  MSG --> QUOTE[MessageReplyPreview]
  MSG --> SELECTION[MessageSelectionMark]
  MSG --> SWIPE[MessageSwipeReply]
  MSG --> AUTHOR[MessageAuthor]
  MSG --> TEXT[MessageText]
  MSG --> PREVIEW[MessagePreview]
  MSG --> LINKS[MessageLinkPreviews]
  MSG --> ATTACH[MessageAttachments]
  MSG --> REACTIONS[MessageReactions]
  MSG --> THREAD[MessageThread]
  MSG --> STATUS[MessageStatus]
  MSG --> INVITE[InviteCard]
  ATTACH --> VOICE
  MENU --> REACTORS[ReactionDetails]
  MENU --> EMOJIPANEL[EmojiPanel]
  STICKERSET --> EMOJIPANEL
  EMOJIPANEL --> EMOJI[EmojiPicker]
  STICKERSET --> EMOJI
  DETAILS --> TOPICS[ChatThreads]
  DETAILS --> MEMBERS[ChatMembers]
  DETAILS --> PARTICIPANTS[ThreadParticipants]
  SAVED --> SAVEDLIST[SavedMessageList]
  SAVEDLIST --> MSG
  DETAILS --> MEDIA[ChatAttachments]
  DETAILS --> SEARCH[ChatSearch]
  DETAILS --> INVITES[ChatInvites]
  DETAILS --> MUTE[ChatMute]
```

收藏、搜索、附件定位、话题列表、好友资料、创建/加入和通知通过 ConversationNavigation.open 关闭弹层并进入会话；消息定位由目标页面执行，当前会话的定位通过 requests$ 交给已有页面，导航附带的定位由目标页面一次性消费。

panel-definitions 集中定义面板路径、类型、参数输入绑定、设置父子关系与可读地址；它不导入页面组件。panel-routes 静态映射内容类型到组件，并从协议定义生成旧入口路由。panel-url 将按类型命名的有序查询参数转换为内部面板路径，并归并同类面板；PanelNavigation 管理面板链、替换退出检查与历史，PanelUrlSerializer 保留参数顺序和查询值中的可读斜杠。

ChatLink 在应用壳中承载稳定的普通路由面板容器与独立媒体弹层；媒体弹层覆盖已有面板时保留底层实例、尺寸与滚动位置，关闭动画完成后释放媒体内容。PanelNavigation 根据全屏状态和来源层级决定首页返回与关闭按钮的显示。PanelPage 使用同一协议匹配路径并绑定无损 ID 等输入，按 panel-routes 的组件映射加载 MediaViewer、ChatDetails、StartChat、StickerPicker 和设置页面；父页隐藏时保留组件，返回后恢复。ChatLink 在内部转场完成前保留退出页，快速导航取消旧动画；PanelNavigation 从已提交的面板历史深度判断进退方向，并记录浏览器原生转场以避免重复动画。PanelPage 仅在已挂载的隐藏页面变为可见时调用 panelResume，包括从复制链接创建后首次显示的父页；初始可见页面由组件自身加载。简单展示组件不为数据传递新建服务。

SidebarFrame 是详情与贴纸共用的侧栏容器，通过内容投影保留内部组件；`docked` 控制右栏外观，`overlay` 表示由 Ionic 弹窗承载。组件统一定义侧栏表面、布局与动画，尺寸和时序见[外观](appearance.md#导航动画)。贴纸使用 Angular 的进出生命周期，关闭动画完成后移除内容；详情使用组件提供的 Ionic 动画，弹窗与路由关闭时机仍由 ChatLink 管理。跨断点继续显示时只更新容器呈现，内容实例保持不变。自动收起的贴纸栏由 OpenStickerLibrary 管理选择器的复用与释放，见[数据流](data-flow.md)。

EscapeNavigation 在捕获阶段统一接收 Esc，按当前可见弹层限定处理范围；组件通过 registerEscape 注册并随销毁注销局部状态处理。提及候选、侧栏、列表搜索、会话状态和最终页面导航依次处理，某一层消费按键后不再触发 Ionic 或其他组件的按键监听；Toast 不占用层级。等待放弃确认时锁定原操作，但新弹出的确认框仍可用 Esc 取消。群资料与创建／加入群表单使用 PanelNavigation 的退出检查覆盖页面按钮和历史导航，退出后重置本地编辑状态；邀请和贴纸编辑使用 Ionic canDismiss 检查局部弹窗退出。DiscardChanges 共用放弃修改、附件和录音的确认文案；状态归各组件所有，层级约定见[Esc 退出层级](requirements.md#esc-退出层级)。

## 根布局与聊天列表

| 组件               | 输入、输出与局部字段                                                                                                                                   | 数据依赖                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App                | landingPage、启动 loading/slow/error、entryState、splitPaneVisible、sidebarSelection、浏览器返回动画状态、全局更新 toast 和可交互标记                  | SessionStore；路由决定单列页面，分栏分类选择保存在根组件                                                                                                                                                |
| NotificationPrompt | 首次通知询问；弹窗开关、允许按钮等待状态、toast 引用                                                                                                   | PushNotifications                                                                                                                                                                                       |
| ChatListPage       | 路由分类/归档范围；active；接收 openList 并导航                                                                                                        | 将 selection 和 active 传给单列 ChatList                                                                                                                                                                |
| ChatList           | selection、active → openList；搜索词、原生 segment 与内容 ID                                                                                           | SessionStore、ChatListStore、Preferences、AppInstall；控制分类面板与菜单，active 时同步 selection，提供头像菜单及群聊、用户、邀请的统一搜索入口                                                         |
| ChatListContent    | selection、active → openList；刷新状态、查询消费者、显示准备状态、派生列表行、一个可见行 observer 和在线范围释放函数                                   | ChatListStore、ChatStore、DraftStore、MessageOutbox、Preferences、SessionStore、Presence                                                                                                                |
| ChatListItem       | entry（含未读数、unreadMentions 与 unreadReactions）、online、button、两侧 actions、actionsAlwaysVisible → selected；pendingAction、操作失败与滑动引用 | 接收行数据和回调，不自行读取聊天或在线数据；mention 显示 @ 徽标，reaction 只显示心形徽标，均不显示数量                                                                                                  |
| ChatAvatar         | entry、size、textLength、online；当前头像和角标图片的加载状态                                                                                          | 文字占位保持至当前 URL 图片成功加载；挂载后检查图片完成状态与有效宽度，已就绪的浏览器缓存图片直接展示；同 URL 的 entry 更新保留加载状态，URL 切换才重置并忽略旧事件；失败回退；展示在线圆点，无业务请求 |
| DirectorySearch    | query、usersOnly；群/用户/邀请结果、群游标和请求版本                                                                                                   | RpcApi.groups/users/invites；分组搜索并打开群聊、用户资料或邀请详情                                                                                                                                     |
| ChatLink           | 响应式容器、保留关闭动画中的页面；PanelPage 持有解析结果与 failed                                                                                      | 容器负责响应式呈现和弹窗生命周期；PanelPage 解析配置并查询用户／话题／好友请求；PanelNavigation 管理 URL、历史与退出检查（消息短链接由独立守卫解析）                                                    |

ChatListItem 在桌面系统将两侧 actions 合并为右键菜单，菜单事件与 pendingAction 保存在行组件内；移动系统继续使用滑动操作，直接可见的好友请求按钮不进入菜单。

ChatListPage 在 ionViewWillEnter 中先同步检测缓存视图，再激活列表查询，使 pop 动画使用已更新的本地行；ionViewDidLeave 同步释放子查询消费者。

ChatListContent 的普通会话行和话题行都是共享资料、查询成员、草稿和待发消息的派生结果；本人发送的最后一条非系统、未撤回消息在预览正文后显示待发队列派生的发送中或已发送，私聊另外使用 ChatStore 的对方回执显示已读；待发消息按聊天或话题根区分，在服务器摘要回显前提供预览和排序时间，话题回复不改变父会话行，已确认后由共享摘要替换。分类内容各自保留滚动位置，仅当前分类激活查询和续页。tab、归档范围属于父组件；操作进度属于被点击的行。固定入口与独立角标不参与初次内容等待。隐私首页摘要失败在对应行显示重试文案，其余加载失败使用 LoadError（message、compact、retryable、busy、disabled → retry），内容投影承载诊断复制等次要操作：页面级居中，列表和设置分区使用紧凑行。

ChatDetails 的可选 friendRequest 输入承载请求快照，在资料首页展示验证问题与回答或验证信息；普通用户资料不显示请求区块。处理申请复用 ChatListStore.decideRequest。

ChatDetails 负责头像、性别角标、姓名、活动状态、好友操作及来源群。PanelPage 通过 panelActive 传递面板是否可见，通过 profileReadVersion 标记资料请求发起的顺序。panelLoading 表示路由资料仍在读取，retryPanel 用于失败时重试。ForumProfile 通过 loading 标记资料待补齐，展示个人介绍、勋章、注册年月和用户组。ChatDetails 和 ForumProfile 复用 ProfileDescription。群简介传入 label 译文键和 text 正文，个人介绍传入 customStatus 头衔和 text 签名。组件根据正文实际排版高度决定是否显示展开按钮。ForumProfile 使用浏览器原生图片懒加载，按当前用户记录加载失败的图片地址，切换用户时重置失败记录。

## 消息页面

| 组件                | 输入与局部字段                                            | 数据依赖与传递                                                                                                                                                   |
| ------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ConversationPage    | id、threadId、reply，Ionic 生命周期、视图查询和页面级状态 | 提供 ConversationStore 和 MessageActions，分发实时事件，向 Message、MessageMenu、MessageComposer 和在线状态组件传值，通过应用壳向 ChatDetails 提供当前话题上下文 |
| PinnedMessagesPage  | id、threadId，加载状态、排序草稿和保存状态                | 从共享 ChatPins 派生可见行，使用 MessagePreview 显示摘要，通过 IonAlert 确认取消置顶，通过 IonReorderGroup 拖动                                                  |
| SavedMessagesPage   | active、detail、selected                                  | 根据路由参数在当前列表中选择快照，切换标题栏和内容区，离开收藏范围时释放列表                                                                                     |
| SavedMessageList    | saved、loaded、nextCursor、加载、菜单及取消收藏状态       | 全局收藏接口、分页和快照操作                                                                                                                                     |
| SavedMessagePreview | item                                                      | 使用 MessagePreview、MarkdownSummary、FileBadge 和媒体组件显示列表摘要                                                                                           |
| SavedMessageDetail  | item                                                      | 使用 MessageText、MessageAttachments、MessageLinkPreviews 等显示完整快照                                                                                         |

### 会话页面的状态归属

ConversationPage 为每个页面实例创建以下对象。它们随页面销毁，Ionic 缓存页面时由进入和离开回调控制活动范围。ConversationView 只提供视图查询和遮挡状态，各对象只读取所需字段。

- ConversationScope 用聊天 ID、话题 ID 和进入版本标识一次访问。路由变化时，页面先保存旧会话的草稿和阅读进度，再激活新会话。显式跳转、话题订阅、读状态观察和发件箱交接使用新会话。
- ConversationTimeline 生成消息行和可读消息索引。ConversationHistory 负责打开、分页、重试及跳转，在渲染后执行定位。ConversationPosition 保存定位任务、跟随模式和阅读锚点。ConversationScroll 测量视口，区分用户滚动与布局变化。
- ConversationReads 根据视口推进本地阅读进度并提交已读。PeerReadReceipts 管理私聊及其话题的对方已读回执。ConversationAttention 管理提及和表态提醒，委托 ConversationHistory 定位目标。
- ConversationHeader 管理标题、工具栏布局与静音操作。ConversationThread 管理话题根消息、订阅和发言权限。ConversationPins 管理置顶选择与定位。GroupStatus 管理群聊状态区、独立收起偏好和轮播。ActiveThreadsPage 与群聊主页共享 [ThreadDiscovery](data-flow.md#群级活跃话题)，路由保留来源会话。ConversationEditor 管理草稿、回复、编辑和发送。MessageSelection 管理多选、转发及批量撤回。

ConversationTimeline.rows 合并已确认区间与队尾，按 clientGeneratedId 保持行身份，在原位置覆盖待保存的编辑，过滤撤回意图不可见的消息（撤回的普通消息整行移除，话题根保留为墓碑行）。日期与连续作者分组从最终可见行派生；未读分界线断开连续作者分组，分界线两侧各自显示组尾头像并独立处理悬浮头像。

ConversationTimeline 分别记录展开的长正文和已屏蔽消息。ConversationHistory.toggleText 在切换前记录滚动锚点。groupBlockedRows 从消息行派生折叠段，沿用段首消息的行身份。Message 渲染折叠提示和可独立打开的 MessageThread，由 ConversationHistory.toggleBlocked 记录提示位置后切换展开状态。

MessageListSkeleton 复用消息行的布局样式，根据 showDetails 和 showAllAvatars 渲染首次加载的占位行。ConversationPage 决定占位何时显示。

DraftLinkPreviews 接收 chatId、scope、text、initial、automatic、colors 及双向 choices/open；派生去重 URL 与前三个未关闭链接，持有当前草稿的抓取结果和请求身份，通过 firstReady 提供首个可显示预览，fallbackUrl 在没有就绪预览时提供首个未关闭的失败链接；automatic 在管理区关闭时按顺序获取首个可显示结果，管理列表置于保留内容的独立 IonModal，复用 MessageLinkPreviews 展示内嵌预览。ConversationPage 持有发送／编辑的开关选择，仅将普通发送草稿交给 DraftStore；编辑选择随页面离开清理。Composition 携带请求 metadata 与乐观展示 previewMetadata，MessageOutbox 将 metadata 保留到发送、编辑和重试，不把客户端展示结果作为可信抓取结果提交。

MessagePreview 通过 messageLinkSummary 统一识别单个裸链接和空文字 Markdown 链接，后者复用 Markdown 解析器提取 URL；分享标题与 URL 回退规则见[需求](requirements.md#会话阅读与滚动)。精简消息与转发摘要携带 URL、状态和标题，不携带缩略图或描述，也不发起额外请求。

MessageLinkPreviews 接收完整消息的链接元数据，管理本地待处理过期计时及缩略图失败回退；它不发起预览获取请求。菜单预览和选择模式不可打开卡片，收藏与转发记录仍可浏览链接。
会话标题在普通私聊显示 `UserPresenceDisplay`，普通群聊为 `GroupPresenceDisplay` 启用 `subtitle`，按[群规模对应的阈值](requirements.md#在线状态与最近上线)显示在线人数。群资料沿用默认的完整计数。话题不显示群人数。展示组件注册可见范围到应用级 Presence，ChatDetails 的私聊资料和群资料复用相同展示组件，不自行保存在线或人数副本。
UserPresenceDisplay 按 online、away、模糊区间、精确时间的顺序展示；away 使用普通状态文字，不向头像传递在线断言。UserPresenceDisplay 和 GroupPresenceDisplay 始终保留状态行，仅在对应有效范围等待快照时展示紧凑线框；pending 范围属于 Presence，而不是组件自行启动的定时器。列表行的在线布尔值直接派生自同一 Presence，不向 ChatStore 或聊天列表响应复制在线字段。

输入文字、回复对象与编辑目标由 ConversationEditor 持有。编辑待发消息时保留打开时的内容，按创建回包、实时撤回和同步恢复结果判断目标是否已撤回。服务端撤回即使先于创建确认到达，也保留编辑文字并禁止提交。本地取消待发消息时退出编辑。Composer 通过 model 和输出传递变化。引用来源栈、当前置顶选择等只保留需要重新查找的 ID；已有同一对象引用无需转成 ID。下箭头的未读数字和定位边界由 ChatStore 的共享读状态与[本地阅读进度](data-flow.md)共同决定。滚动中的已读与分页判断共用一次滚动尺寸读取；已确认消息的元素集合随消息行和视图变化派生，不在每次滚动时重新过滤。置顶栏持有当前显示的置顶对象引用，仅在栏位出现或消失时等待触摸与惯性结束；共享的置顶数据仍即时更新。

ConversationAttention 持有当前群聊或群聊话题的 mention 跳转 ID、请求及过期状态。私聊及其话题不显示 mention 跳转入口。ConversationAttention 按消息 ID 记录表态来源和处理状态（已通知、待查看、已处理），并管理快照边界及确认请求。ReactionVisibility 是会话页面内的 DOM 观察器，管理 reaction 区域的连续可见计时；页面负责观察范围、前后台及面板状态。新目标与尚未处理的目标去重合并，加载、确认及并发规则见[数据流](data-flow.md)。FAB 按消息时间从旧到新逐个定位，同时可见时纵向堆叠。消息已读游标推进时仅移除游标及之前的 mention 目标；reaction 目标在对应表态区域达到可见条件后移除；FAB 定位表态区域，使用同一判断，目标已删除或确认没有表态时跳过，临时失败保留。表态 FAB 的消失及退出语义见[需求与边界](requirements.md)。

时间线普通头像通过 Message 的 canMention 输入与 mention 输出交给 ConversationPage，浮动头像由页面直接交给 MessageComposer.insertMention。两种头像与资料页附件复用 ContextPress 指令处理右键、长按、移动取消及后续点击抑制；Composer 复用候选选择的提及编码与用户展示快照，在原生输入选区插入。

scrollActivity.moving 控制浮动日期，idle 同时要求没有触摸与惯性，用于分页合并和置顶栏显隐；visibleDate 来自已有视口测量。MessageSelection 根据 ConversationScroll 的测量结果记录多选的可见首尾、滚动方向与边界，`selection-range.ts` 根据这些数据及已加载区间决定可扩选范围和按钮方向。Ionic 缓存页面通常在离开时释放区间和组件资源；群聊被其话题覆盖时保留消息节点和位置，返回时补取消息，离开这组群聊/话题后释放。DraftStore 与 MessageOutbox 的生命周期独立于页面。

## 消息展示与操作

| 组件               | 输入、输出与局部状态                                                                                                                                                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Message            | message、own、分组标志、textExpanded、blockedGroup、blockedReactors、preview/interactive、待发状态/附件、菜单操作等待、跳转状态 → toggleText、toggleBlocked、reply、jump、openThread、menu、react、retry、retryUpload、removeUpload；测量正文高度，持有手势和点击抑制状态                                                  |
| MessageAuthor      | sender；派生用户名、用户组和性别，配色继承消息容器                                                                                                                                                                                                                                                                         |
| MessageText        | text、mentions、interactive、profilesEnabled；派生文本片段，点击提及才打开资料                                                                                                                                                                                                                                             |
| MessagePreview     | 消息摘要字段、interactive（默认 false）；按附件类型汇总数量，单文件可展示文件名，按服务端 systemKind 选择系统译文；系统消息按完整译文插入用户名或消息链接，交互模式下允许跳转                                                                                                                                              |
| MessageAttachments | message、overlayTime、outgoing、delivery、read、uploads → retryUpload、removeUpload；派生媒体框、相册布局、时间、发送/已读及上传反馈；局部保留相册初始尺寸、容器宽度、视口短边、像素比与资源加载失败；超过九项时可打开完整上传附件网格处理隐藏的失败项                                                                     |
| MessageStatus      | delivery、read；显示上传、发送中与已确认图标（失败重试由 Message 在气泡左侧显示），并仅按 ConversationPage 传入的当前 DM 范围授权回执将确认单勾替换为双勾                                                                                                                                                                  |
| MessageReactions   | reactions、own、preview → react；头像与数量由输入派生                                                                                                                                                                                                                                                                      |
| MessageThread      | info、preview → open                                                                                                                                                                                                                                                                                                       |
| InviteCard         | code、可选 result；preview、loading、failed、issue；卡片维护固定几何，无 result 时自行请求预览，目录搜索传入已解析结果                                                                                                                                                                                                     |
| MessageMenu        | messages、chatId、threadId、canReply → reply、edit、editQueued、openThread；公开 open、reset、reactTo、busy、busyMessageId                                                                                                                                                                                                 |
| ReactionDetails    | chatId、messageId；完整表态名单、按屏蔽名单派生的可见分组、选中表情、loading/error                                                                                                                                                                                                                                                                   |
| EmojiPanel         | title、anchor、active → chosen、back、dismissed；消息表态与置顶设置共用标题栏、面板样式、安全区定位与延迟加载反馈；无 anchor 时居中，有 anchor 时桌面锚定点击位置、移动端居中；置顶设置不传 anchor，通过 keepContentsMounted 保留实例；active 控制首次网格渲染与定位，消息菜单内返回时隐藏并保留实例，调用方处理选中与关闭 |
| EmojiPicker        | chosen 输出 Unicode 字符串；封装 @nicematic/emoji-picker 的尺寸与中英文语言映射，局部提供 PickerData、PickerSearch、PickerFlags，使用组件自带最近记录服务；安装时通过固定版本补丁将分类与搜索网格改为按行渲染视口及前后各 2 行，保留分类标题与等高占位                                                                     |

`MessageReplyPreview` 复用普通回复和转发原始引用的作者与摘要展示，以属性选择器保留原生 button/div 容器；每个引用按自己的作者名派生 hash 色；父组件管理跳转、禁用状态，并通过共用 CSS 变量提供实际背景对应的强调文字、竖线、浅底色和占位底色。MessageAuthor 与内嵌 MessageLinkPreviews 消费同一套配色变量，不各自判断发送方向。消息的 `MessageSelectionMark` 负责多选圆圈与勾选展示，`MessageSwipeReply` 负责滑动回复的位移、填充、缩放和触发动画。选择交互、手势识别、阈值判断与回复动作由 `Message` 管理。

`picker-emojis.generated.json` 由 `npm run emoji:picker:generate` 从固定版本 `emojibase-data` 生成并提交，包含英文名称、英/简中/繁中搜索关键词、分类和准确的肤色序列。PickerData 与 PickerSearch 通过组件局部 provider 替换库内各自独立的数据源，网格、搜索、肤色浮层使用同一份数据；普通肤色查表转换，混合肤色作为独立条目保持原序列。搜索忽略大小写，空白分隔词取交集，完整表情精确匹配优先并容忍省略 VS16，输出使用与输入校验一致的 Unicode 17 RGI 序列，避免额外 VS16 将相同表态拆成不同键。生成器校验覆盖全部 RGI 序列。数据及索引只随 EmojiPicker 的延迟代码加载，静态索引在模块内复用，每个选择器的查询状态独立。

PickerFlags 禁用第三方组件的全量国旗预加载，保留图片 URL 缓存和浏览器原生图片懒加载；初始化不依赖 `requestIdleCallback`。肤色浮层在渲染后使用原生 `popover="manual"` 进入浏览器顶层，沿用库内视口坐标和选择、关闭事件，避免外层 modal/popover 的 transform 和 overflow 改变定位或裁切；元素销毁时浏览器自动移除顶层浮层。

MessageMenu 的 selection 保存消息标识、原消息元素和点按坐标，从页面数组或 MessageOutbox 解析当前内容。可用操作、排序和翻页页码由消息状态、聊天类型与好友关系派生，页码在 open 和 reset 时归零。确认意图、操作提示、选择表情和弹窗状态属于菜单，busyMessageId 标识正在执行操作的消息；菜单测量完整预览与面板的尺寸，预览保留原横向位置与宽度，面板各自避让左右边缘；高度能容纳时整体竖向定位，超长时把预览正文对齐原元素、面板定位到点按附近；不修改底层列表和滚动位置。

MessageActions 由菜单和会话页各自提供，复用逐条撤回及表态请求；收藏由 SavedMessageStore 执行；ChatPins 执行置顶。菜单关闭后的 busyMessageId 由页面传给对应消息，在消息右上角显示等待。复制在点击处理内发起，以保留 Safari 用户激活；缺少异步剪贴板（非安全上下文、部分 WebView）时由 `api/clipboard.ts` 降级到临时文本框和 `document.execCommand`，两者都失败才作为操作失败。菜单 reset 使旧操作的界面反馈失效，最近表情保存到 Preferences。

## 转发组件

| 组件             | 状态与职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ForwardPicker    | messages/topic 输入、closed/sent 输出；沿用 ChatPicker 选择目标并验证来源，选中后在同一弹层内渲染 ForwardPanel，不导航或保存草稿                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ForwardPanel     | initialTarget/sources/visible 输入、open 双向状态、back/changeTarget/sent 输出；持有目标、本地预览、纯文本附言、占位确认及发送状态，更换目标保留本次输入，关闭释放本地预览                                                                                                                                                                                                                                                                                                                                                                                   |
| ForwardDetails   | target/forwardPreview 输入、closed 与 sourceUnavailable 输出；展示本地合并明细，按需读取最近消息或已有记录，复用 Message 只读展示，持有子记录层级、缓存、滚动位置和读取订阅                                                                                                                                                                                                                                                                                                                                                                                  |
| ChatPicker       | 共用会话选择弹窗；scope、title、backButton、excludedId、choose 输入，open 双向状态、closing/closed 输出；ChatsAndThreads 使用非归档聊天和已订阅话题，Chats 合并普通和归档聊天，JoinedGroups 服务端搜索全部已加入群，Users 默认展示已有私聊联系人、输入关键词后搜索用户，并通过 userSelected 返回 MemberSummary；负责头像、搜索、独立错误重试、分页合并、按压排序稳定和可见行锚点，不执行转发或发送；choose 回调提供目标仍可用的检查函数，成功后关闭或显示 selectionContent；showList 返回原列表并保留确认内容，可启用返回确认页的模式并指定 reselectionTitle |
| ForwardedLabel   | name 输入；复用转发来源图标与文案，用于气泡、引用和输入栏                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ForwardedCard    | preview 输入；只展示标题、前三条摘要与总数，不请求详情                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ForwardedRecords | 路由 id／messageId 或 savedId，以及可选 bundleId；独立只读会话页面，复用 conversation-header、messageRows、Message 和 scrollActivity，视口测量同时派生浮动头像与日期；内部引用定位，子记录路由导航；持有详情失效与后台校验状态，订阅根消息删除和共享聊天权限事件                                                                                                                                                                                                                                                                                             |

MessageSelection 的选择项保存已确认消息或 OutgoingMessage 引用，分别用服务端 ID 或 clientGeneratedId 标识；仅已获得服务端 ID 的队列消息可选；发布后沿用选择，选择目标时读取其最新确认数据并脱离队列对象。多选期间停用浮动头像，显示消息行原位头像，点击统一用于选择。MessageSelection 持有多选撤回确认快照、处理状态与结果提示；权限沿用单条撤回规则，失败项保留选中。

SelectionRangeButton 在消息区的固定槽内显示范围操作，根据页面传入的方向、数量和剩余名额渲染，点击后将扩选方向交回 MessageSelection。

ForwardPanel 复用 Message 展示待发气泡和记录卡片，使用 MessageComposer 的 forwarding 模式提供纯文本附言、空文本发送和现有提及编辑；disabled 输入统一禁用等待期间的输入及发送。附言在转发成功前保存在面板中，成功后交给普通消息队列。允许修改附言时，重试通过 MessageComposer.submit() 重新检查长度。发送结果未知时，重试沿用已确认的原始请求与附言。静态语音预览显示麦克风图标和语音标签，不加载音频。

Message 的 selecting／selected／selectable 与 toggleSelected 输出用于会话多选；多选时内部消息行设为 inert，使禁用按钮、媒体控件及其他内容均不参与点击命中，由外层宿主统一捕获点击并按 selectable 切换选择。record 输入禁用内嵌消息菜单、普通回复及语音源位置跳转，bundleOpened 由详情处理。MessageMenu 持有直接转发的选择器，仅 allowSelect 为真时显示多选并向页面输出 select。

MessageSelection 持有 selecting、selectedMessages 与 forwardSources。输入组件在多选时隐藏而不销毁。转发面板按所选消息的转码和嵌套状态确认占位。正式提交后的重试沿用操作 ID。详情快照不写入活消息缓存。

ForwardPlaceholder 枚举定义后端原因代码，placeholderLabel 返回翻译键；MessagePreview 和应用通知共同使用，Message 正文复用预览展示占位内容。

## 输入和媒体

| 组件             | 输入、输出与局部字段                                                                                                                                                                                                              | 所有权                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MessageComposer  | chatId、text、mentionInfos model、editing、editRecalled、editingUploads、relationship、mentionsEnabled、restriction、dockStickers、stickersOpen。stickersChange 请求切换，stickersVisible 供会话页预留右栏。submitted 输出包含文字/附件/语音/贴纸的 Composition | 根据 mentionMessages 和 replySenderUid 生成提及候选；持有长度弹窗、上传、面板与拖入层数；手动键盘操作输出 editLast / escape 给页面                                                                                                                                                                                                                                                  |
| VoiceRecorder    | disabled、active model → submitted(File)、discarded；录音状态、计时、Blob、手势目标与错误                                                                                                                                         | 设备资源和未发送录音属于组件，离开时释放                                                                                                                                                                                                                                                                                                                                            |
| UploadFailure    | upload → retry、remove                                                                                                                                                                                                            | 输入栏和消息附件共用的失败图标与原因弹窗，操作只作用于该附件，后台重试与语言切换时更新弹窗                                                                                                                                                                                                                                                                                          |
| UploadProgress   | value（可选的阶段进度 0–1）、processing                                                                                                                                                                                           | 输入栏和消息附件共用的固定尺寸阶段指示器：未知进度显示 Ionic spinner，已知进度显示 SVG 圆环与处理／上传图标，满环期间显示确认等待动画；只负责呈现                                                                                                                                                                                                                                   |
| VoicePlayer      | src、dock；playing、loading、failed、elapsed、duration、波形状态                                                                                                                                                                  | 挂载时从 VoicePlayback 取得音频并用 WaveSurfer 显示波形。主聊天、话题根和吸顶条共用同一消息的播放状态，录音预览独立播放                                                                                                                                                                                                                                                             |
| VoiceBar         | 无输入，读取 VoicePlayback；toggle/dismiss/speed 控制当前音频，locate 经 ConversationNavigation 定位原消息                                                                                                                        | 只负责呈现吸顶播放条，挂在主栏 header 底部：会话页、聊天列表移动端页与桌面空态页各挂一个，桌面侧栏列表实例不挂                                                                                                                                                                                                                                                                      |
| StickerDiscovery | query、sort、packs、loading/loaded/error、adding、createOpen/creating/createFailed                                                                                                                                        | 贴纸包搜索与排序、整包预览入口和订阅，复用 StickerEditor 创建包；持有当前结果的查询条件、局部请求版本与订阅覆盖状态，通过 StickerUpdates.subscribed 同步库摘要                                                                                                                                                                                                                      |
| StickerPicker    | embedded、grouped、selectable、packId、stickerId → selected、interacted；contents、activeId、libraryPacks、packs、busy/error、分组加载与上传错误状态、长按菜单                                                                    | contents 按包 ID 缓存内容（空键为收藏），activeId 选择当前包，content、pack 和 stickers 从中派生；grouped 启用连续分组；局部 StickerLibraryScroll 负责接近视口的渲染窗口、包图标定位、滚动高亮与尺寸/内容变化时的锚点恢复；详情选中项按 ID 从当前列表派生，不复制包内贴纸；packs 从 libraryPacks 与用户贴纸包顺序派生，排序更新保留当前包和网格节点；发送贴纸时按开关记录包使用顺序 |
| MediaViewer      | media、initial；index、scale、加载状态与拖动坐标                                                                                                                                                                                                | 消息、发送草稿或资料页附件的预览，音频复用 FileAudio，不写入聊天状态                                                                                                                                                                                                                                                                                                                |

MessageComposer 的媒体缩略图使用 ContextPress 和 IonPopover，提交时通过 Composition.spoilered 传递选择。MediaSpoiler 接收 url 与 video，复用 SpoilerParticles 绘制[媒体遮罩](appearance.md#媒体遮罩)。MessageAttachments、MediaViewer 与 ChatAttachments 通过 MediaReveals 共享[揭示状态](data-flow.md#媒体与语音)。

附件菜单使用原生 popover 顶层浮层，打开时按附件按钮当前位置定位，不改变输入焦点；点选媒体或文件时先关闭菜单、同步释放当前焦点，Android 上若选择前仍有输入焦点，等待至少 400ms 且 resize/scroll 静默 150ms 后触发文件输入，最长等待 1s，保持在浏览器临时用户激活时限内；其他情况直接触发文件输入。重新输入、重开菜单或重置输入区会取消尚未触发的选择器，重置也关闭菜单。菜单项继续使用 Ionic 列表组件。

AttachmentDownloadUrl 为文件卡片、资料页附件菜单和查看器生成下载链接。仅 iOS 主屏幕版注入 AttachmentDownloads，维护跨会话的下载、取消、重试和待保存文件。登录后的应用壳首次需要显示[下载面板](loading-indicators.md)或下载提示时，才通过 `@defer` 加载并挂载 DownloadBar。详见[媒体与语音](data-flow.md#媒体与语音)。

上传任务提交后归 MessageOutbox，编辑只借用任务引用。输入区可以继续输入和录音。VoicePlayer 不显示原生音频控制条，挂载即下载音频并解码波形，波形读取失败时仍保留可用播放。FileAudio 使用原生滑块显示和调整文件播放进度，通过消息附件提供的 dock 接入同一个 VoiceBar。录音预览、待发送预览、收藏快照与转发记录内的音频在原位播放。

StickerLibrary 将打开的 StickerPicker 挂到当前 MessageComposer。OpenStickerLibrary 管理实例的生命周期，通过 interacted 将搜索和分组选择通知 PanelNavigation，选中的贴纸只交给当前输入框。聊天切换后由 StickerLibraryScroll 恢复滚动锚点。

StickerShortcuts 在应用内共享公开表情候选，结合当前账号的 PickerRecents 和面板已加载的收藏生成快捷表情。StickerPicker 内的 StickerSearch 持有关键词、搜索结果、加载与错误状态，按账号读取最近搜索。搜索面板与贴纸库分别保留滚动位置，预览和收藏共用选择器的操作。

添加贴纸包面板中的创建操作直接使用创建返回的摘要与空 stickers 列表构成的详情，同步贴纸库；贴纸库上传新贴纸后重读该包，创建包及设置中重命名、移除贴纸和上传成功后，通过 StickerUpdates 原位同步已挂载的贴纸选择器；包详情页上传复用新增贴纸通知。收藏状态同步写回所有已加载分组，并即时增删已加载收藏列表的成员；失败恢复原状态与原收藏顺序。独立贴纸详情保留正在浏览的贴纸，不作为收藏列表处理。面板内的收藏变更覆盖迟到包响应及收藏列表响应中的旧值；随后订阅更新不会恢复过期的收藏值。收藏失败通过独立 Toast 提示，不混入分组加载错误。发送时按被点击的分组记录使用顺序，不使用当前滚动高亮包推断来源。

## 资料、搜索与管理

| 组件                                 | 输入与局部字段                                                                                                                                                                                                | 共享数据/输出                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatDetails                          | chatId 或 user、view、currentConversation、threadId、threadRoot；page、字段编辑草稿、头像上传进度、pending/error、详情 loading、当前好友的 presenceOverride/readReceiptOverride 及其 loading/error 与请求版本 | ChatStore 的头像、标题、详情、订阅与好友关系；RpcApi.friends 读取/保存本人在线状态和已读回执覆盖值，Presence 失效个人状态                                              |
| ChatThreads                          | chatId、group、order、items、cursor、heat、loaded、loading/error、retryable、失败请求分页方式、打开状态                                                                                                       | RpcApi.threads 的聊天话题分页，均使用 threadInfo.lastReply，仅群聊使用 threadInfo.activity，点击根消息导航                                                                    |
| ChatMembers                          | chatId；canManage、query、members、cursor、loading/error、成员实时更新版本                                                                                                                                    | RpcApi.groups、ChatStore；整行点击打开带来源群的资料，右侧标注管理员身份                                                                                               |
| CommonGroups                         | uid、active、groups、cursor、loading/error                                                                                                                                                                    | RpcApi.users 读取共同群聊，loaded 输出完整列表与读取版本，点击群聊通过 ConversationNavigation.openCommonGroup 进入会话                                                 |
| ThreadParticipants                   | chatId、rootId；participants、cursor、loaded、loading/error、retryable、失败请求分页方式                                                                                                                      | RpcApi.threads 的话题参与者分页；点击打开资料，不依赖 ChatStore 或会话消息                                                                                             |
| ChatAttachments                      | chatId、可选 threadId、kind；items、cursor、loading/error、菜单选中项、打开与下载状态                                                                                                                         | 列表归组件，点击预览，长按或右键通过 IonPopover 下载或定位原消息                                                                                                       |
| ChatSearch                           | chatId；query、sort、messages、cursor、loading/error                                                                                                                                                          | 聊天消息搜索，点击定位原消息                                                                                                                                           |
| ChatInvites                          | chatId；有效邀请分页缓存、创建弹窗、发送确认、使用条件、有效期与操作状态                                                                                                                                      | RpcApi.invites；ChatPicker 选择指定用户、限制群与普通邀请发送目标；创建与列表共用发送前权限检查、确认及原因提示；用户目的地与可发送状态由 friends.getRelationship 查询 |
| JoinRequestInbox / ChatInviteReviews | 按账号保存待审群与数量，群审核队列按页加载并逐行处理。                                                                                                                                                        | RpcApi.invites；事件更新待审数量，重连时从服务端校准。                                                                                                                 |
| StartChat                            | kind、code；创建/加入表单、搜索词、邀请预览、previewIssue、busy/error                                                                                                                                         | 按入口 code 或表单输入自动预览；卡片及链接入口只展示详情，手动入口保留输入框；点击提交才创建或加入                                                                     |
| ChatMute                             | 公开 toggle(chatId)、openDetails(chatId) 和 edit(chatId)；根据共享永久偏好筛选临时静音选项，首次展示与菜单打开期间均同步                                                                                      | 调用 ChatStore.setNotificationSetting，原调用按钮持有等待状态                                                                                                          |

ChatDetails 的侧栏、会话信息 modal 和用户资料 modal 共用一个组件，会话信息首页和二级页使用 Ionic header，用户资料首页保留悬浮按钮。话题信息页用 MessageDatePipe 的 dateTime 格式显示最后回复时间。基础资料有缓存就直接显示；共同群聊、成员、话题参与者、话题和媒体列表在打开对应二级页时读取，入口顺序见[需求](requirements.md#信息群组好友与搜索)。名称和简介仅在进入编辑时创建各自的 Signal Form 字段草稿，保存只提交对应字段，另一个字段的草稿保持不变；切换会话清空草稿及头像上传进度。群聊和私聊的归档操作由 ChatStore 按会话防止重复提交。其他资料写操作共用组件内 perform，等待与错误随聊天或话题范围重置，迟到响应仍更新原聊天的共享数据，但不关闭当前表单或触发旧页面导航。

DetailListSkeleton 复用 Ionic 列表行，供共同群聊、成员和话题参与者列表使用，topics 输入切换为带摘要和时间栏的话题行。资料与子页的占位和重试规则见[加载反馈](loading-indicators.md)。

ChatDetails 的成员变动消息与全群发言权限子页使用 IonRadioGroup。成员变动消息的可见范围来自 ChatStore 的群策略，组件仅保存待提交选择；保存复用 perform，成功后重读当前群资料，失败恢复已知选择。权限和设置同步见[数据流](data-flow.md#系统消息链接)。

ChatDetails 和 ConversationPage 激活同一个好友关系查询。用户资料中的添加/删除/拉黑成功后刷新它；所有消费者随共享值变化，不各自请求并维护副本。

## 设置与应用外围

| 组件                        | 状态与职责                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings                    | 当前用户和更新状态；持有局部更新结果，打开通知、隐私、聊天、语言与实验室子页                                                                                                                   |
| DiagnosticsActions          | rows 输入决定显示实验室的复制和下载两行操作，或会话失败页的复制按钮；分别维护两个操作的等待状态，共用 Toast；创建时采集 Worker 状态                                                  |
| NotificationSettings        | 本机通知开关、权限申请及重试；私聊／群组 NotificationCategory 摘要行；进入时检查本机订阅，权限拒绝使用 toast                                                                                   |
| NotificationCategoryPage    | 分类通知独立路由页面；标题、返回和 NotificationCategory 详情                                                                                                                                   |
| NotificationExceptionPicker | 激活普通／归档聊天查询，搜索已加载聊天，添加与默认相反的永久例外                                                                                                                               |
| NotificationCategory        | 紧凑摘要或分类详情；正向通知开关、完整总数、例外分页、添加／移除／确认批量清除；刷新保留内容                                                                                                   |
| AdvancedSettings            | 实验室页，提供群消息屏蔽、打开聊天时的定位、窗口失焦时暂停跟随、错误诊断入口和 DiagnosticsActions                                                                                           |
| GeneralSettings             | 提供表情和贴纸子页入口，编辑 Preferences 的颜色模式、消息字号及按账号保存的聊天显示开关；群成员进出群消息开关从账号资料派生，通过 Preferences 调用 SessionStore 保存，持有局部保存中与错误状态 |
| LanguageSettings            | 自动/三种语言的单选；写入 Preferences 并调用 Localization 切换 catalog                                                                                                                         |
| FriendVerificationSettings  | Signal Form、读取/保存状态与结果；FriendsService                                                                                                                                               |
| PrivacySettings             | 四项隐私入口；独立读取拉黑列表、好友验证、在线状态和已读回执设置资源，显示实际摘要与加载状态，窄屏摘要位于标题下方                                                                             |
| ReadReceiptSettings         | 全局回执开关、读取/自动保存状态；FriendsService 读取/保存，成功后通过 ChatStore 失效回执隐私                                                                                                   |
| BlockedUsers                | 拉黑用户列表、空状态和加载失败重试；点击用户路由打开资料页                                                                                                                                     |
| PresenceSettings            | 全局 visibility、loading/saving、读取/保存失败与成功反馈；FriendsService 读取/保存，成功后通过 Presence 失效个人状态                                                                           |
| StickerSettings             | 置顶表态编辑（输入过滤与表情选择器）、自动整理开关、添加贴纸包面板入口、贴纸包重排列表                                                                                                         | RpcApi、StickerPreferences、Preferences；重排写入中点使用时间并同步服务器 |
| StickerPackDetail           | packId；包详情、owned 状态、名称与可见性编辑、删除/退订与添加、点按移除贴纸                                                                                                                    | RpcApi、StickerPreferences；删除与退订移除顺序条目并关闭弹窗              |
| AppInstall                  | 启动时捕获浏览器安装事件，available 控制菜单入口；点击消费事件并调用安装提示，安装完成时清除事件                                                                                               |
| Landing                     | 检测平台与选中平台；公开安装指引                                                                                                                                                               |

置顶表态输入由 `settings/emoji-sequences.ts` 提取完整的 Unicode 17.0.0 RGI emoji 序列；匹配集合固定，不依赖浏览器自带的 Unicode 数据或正则 `u` / `v` 标志。该文件由 `npm run emoji:generate` 生成并提交，生成器及 Unicode 数据依赖使用精确版本；升级匹配集合时更新依赖并重新生成。交互约定见[表情与贴纸设置](requirements.md#通知静音与设置)。

设置与详情统一由 ChatLink 承载；面板变化不激活新的主页面，会话维持挂载，遮罩覆盖期间停止确认消息已读并继续正常通知。Localization 在首个页面渲染前读取保存的语言并加载 catalog；语言页切换时先加载目标 catalog，再更新活动语言。Landing 只提供安装指引，普通浏览器中 App 在该入口只同步恢复并保存 token；已安装 PWA 由路由 guard 重定向到聊天并正常初始化登录。

消息、提及、成员和目录结果通过 Router 打开资料，不直接依赖 ChatDetails；弹窗组件的静态导入集中在路由入口，展示组件之间没有循环依赖。

普通会话标题栏和会话信息面板通过 ConversationNavigation.search 打开 ChatSearch。ChatDetails 与聊天列表共用 ChatStore.chatState 和 ChatStore.setArchived 读取和修改聊天归档状态。主聊天静音复用 ChatMute，话题静音调用 ChatStore.setThreadMuted。

ChatList 的四个 tab 数字消费集合 `unreadUnmutedConversationCount`，有未静音 mention 时由 `@` 替代数字，两者均为零时隐藏。ChatList 与 PushNotifications 的后台标题共用 ChatListStore.tabBadges，其 `@` 仅消费 `unreadUnmutedAttentionCount`，原始 attention 不驱动这两处提醒。会话内标题改用该会话的共享读状态。ChatListContent 的归档入口只读取原始 `unreadMessageCount`，不消费 mention。上述 PWA 计数不随共享账号角标偏好改变。ChatListContent 使用话题响应的 `chatKind` 决定 mention、作者与头像徽标；父聊天详情仅补充名称和头像，不影响类型判断。ChatListItem 保留静音群聊和静音话题的行内 mention badge，使用 medium 色，选中时仍保持灰色；行内数字始终为消息数。

`UnreadSync` 维护账号未读快照和会话读状态，`conversationUnread` 将共享汇总转换为各列表集合和系统角标。列表和系统角标不会各发一份汇总请求；需要单会话状态时合并校准。请求与一致性规则见[数据流](data-flow.md#通知与静音)。

ChatDetails 的 sourceGroupId 由资料面板路径传入。profileMembership 负责来源群与目标成员状态，成员管理和个人发言限制使用独立子页。ChatDetails 负责身份变更与移除确认，通过 effectiveSpeakingMode 计算个人发言限制页展示的群内有效权限。ChatMembers 通过 ChatStore.memberChanges$ 同步身份、发言限制和移除结果；延迟返回的成员搜索不能覆盖已确认的变更。

群模式与有效发言权限由 ChatStore 共享，ConversationPage 将当前操作的 restriction 传给 MessageComposer；VoiceRecorder 接收 disabled，限制生效时保留尚未发送的录音。

PrivacyExceptions 接收 PrivacyExceptionKind，持有例外列表、好友选择器、搜索、保存与清空状态；FriendsService 提供批量读取和单项覆盖写入，ChatStore.privacyOverrides$ 通知已挂载资料同步。PresenceSettings、ReadReceiptSettings 各自保留已保存值和失败待重试值，选择控件始终可回退到真实状态。

StickerEditor 接收标题、初始名称、可选的初始可见性、是否填写对应表情、busy、error、附加内容模板 content 和 saveDisabled，输出 confirmed（名称、表情和可选的可见性）及 closed；仅管理页编辑包传入初始可见性，创建与上传表单不显示该字段。Signal Form 保留未提交输入并验证必填字段，表情可手动输入，也可通过输入框右侧按钮打开统一表情面板追加，使用现有 Unicode emoji 序列集合校验；父页面持有文件和 API 写入状态，保存成功后先等待编辑器 dismiss 完成，再销毁编辑器或跳转。编辑器和隐私好友选择器在保存期间阻止用户取消，但允许已获准的路由离开及父容器移除清理子弹窗。

StickerFromMessage 接收来源 message 和已读取的自有包列表 packs，持有目标包 ID、局部新建包与两个表单的提交状态，输出 saved 与 closed；通过 StickerEditor 的 content 模板展示来源图片和选包表单，独立 StickerEditor 创建新包并保留原贴纸表单实例。MessageMenu 在打开保存弹窗前读取自有包；读取失败只显示 Toast，成功后无论列表是否为空都保存来源与包列表并打开弹窗，reset 时清理并使迟到回包失效。StickerUpdates 传递本地新增结果，并在包读取期间暂存新增项以避免迟到回包覆盖；不持久缓存包内容。具体入口与字段规则见[需求](requirements.md#通知静音与设置)，请求时机见[数据流](data-flow.md)。

ChatDetails 的 view 输入由面板路径派生（DetailView 与媒体类别），切换资料、隐私、群管理、邀请、成员及话题/图片/视频/文件；宽屏信息栏和 modal 复用同一组件实例。资料首页的 ion-content 隐藏时保留当前内容组件，返回恢复滚动；二级页切换重建各自的滚动容器。邀请链接和待审核属于同一二级页，切换时保留两个列表及各自的滚动位置，仅激活选中列表；成员页按会话范围创建 ChatMembers 或 ThreadParticipants，话题列表页创建 ChatThreads，媒体页创建 ChatAttachments，退出时销毁并取消未完成读取。页面与返回位置随聊天/用户/话题范围重置；权限撤销关闭相应内部页。好友和管理员操作直接展示，破坏性操作沿用确认，并拒绝切换对象前遗留的确认。

`npm run postinstall` 依次隔离表情库样式并应用 `scripts/virtualize-emoji-picker.mjs`；仅支持 @nicematic/emoji-picker 2.3.6，升级时必须复核模板与滚动逻辑。补丁校验替换次数，重复运行不重复修改。
