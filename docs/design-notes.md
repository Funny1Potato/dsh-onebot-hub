# dsh-onebot-hub · 设计与验证笔记

> **使用者只需要看根目录的 [README.md](../README.md)**——安装、配置、要知道的行为约定、工具清单都在那里。
> 本文是完整的设计与验证记录：拓扑推导、协议取证、每个测试断言覆盖什么、历次真机事故的复盘。
> 章节号沿用旧文档，方便回溯"当初为什么这么写"。

**[English](#english-summary) | 中文**

把 **DeepSeek Harness 挂到 OneBot v11 总线上的双向枢纽**。它同时扮演两个角色：

- **上游的客户端**：以正向 WebSocket 拨号连上真正的 OneBot v11 实现端（NapCat / LLOneBot / go-cqhttp 等），拿到**全部**事件与全部 API 能力，DSH 自己也是一个 bot。
- **下游的实现端**：用同一套协议对下游 bot 提供反向 WebSocket 端点（并可主动拨号下游实现端），把用户指令**零改写**透传给下游，同时把下游的每一次 API 调用（`send_msg`、`get_msg`…）看得一清二楚。

一句话：**DSH 站在协议层，既能让指令畅通无阻地穿过它进入下游，又能知道所有消息和下游到底做了什么。**

## English summary

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that puts DSH on an **OneBot v11** bus (QQ / Lagrange / NapCat / LLOneBot up top, NoneBot or any OneBot implementation down below):

- **Upstream client** — dials the real implementation over a forward WebSocket, so the agent sees every event and has every action available.
- **Downstream implementation** — serves (or dials) downstream links with the same protocol and **relays events verbatim**, so existing bot plugins keep working with no adapter shims.
- **A node that observes** — a full timeline of every message plus an action ledger of what each downstream bot did, which is what makes "how do I use this bot?" learnable.
- **Agent-facing** — 28 `onebot_*` tools (observe people/groups/messages, control downstream bots, reply as the bot, admin actions, media, memetic-image library, cross-session memory) plus a persona system that decides when the agent should speak at all.

Everything else in this README is in Chinese.

## 1. 为什么需要它（与 `dsh-onebot` 的区别）

已有的 `dsh-onebot` 适配器只做一件事：把上游的 `post_type: message` 变成一次 Agent 交互。它**不暴露任意 OneBot action**，也无法观察下游。

而 `nonebot-plugin-aigf-master` 这类"AI 群友"方案在**插件层**合成事件去调用下游插件，因而有 7 类系统性失效（见方案文档 `../docs/dsh-onebot-hub-方案.md` §18.2）：`to_me` 恒为假、`sender.role` 恒为 `member`、只支持群聊、`reply` 恒为空、拿不到群名片/头衔/等级、`message_id` 恒为 `0`、`on_keyword`/`on_regex`/`on_message` 型插件根本扫不到。

**本插件把这件事下沉到协议层**：事件不再被合成，而是从上游原样搬来、原样搬给下游。下游适配器自己会 `event.message.reduce()` → `_check_reply()` → `_check_at_me()` → `_check_nickname()`（`nonebot/adapters/onebot/v11/bot.py:202-210`），所以只要事件是真的，上述 7 类失效就**自然消失**。

## 2. 拓扑

```
   QQ 实现端（上游，真 OneBot v11）
        ▲  hub 正向 WS 拨号（X-Self-ID: hub 自己的号）
        │  事件下发 / action 上行
   ┌────┴─────────────────────────────────┐
   │        dsh-onebot-hub（DSH 插件）      │
   │  protocol.js  零改写编解码 + 重签      │
   │  trace.js     四道防环闸              │
   │  virtual-world.js  实现端语义（get_msg…）│
   │  router.js    策略：relay / bridge / … │
   │  capture.js   时间线 + action 台账      │
   └────┬─────────────────────────────────┘
        │  ① hub 在 /onebot-hub/ws 上做反向 WS 端点（下游拨入）
        │  ② hub 也可主动拨号下游（下游是反向 WS 服务端时）
        ▼  X-Self-ID: 下游自己的号
   下游 bot（NoneBot / 其它 OneBot v11 实现端）
        └─ 下游插件被真实事件触发，回复走 send_msg 回到 hub
```

## 3. 安装

插件就是一个普通 npm 包（无构建步骤，纯 ESM；唯一的运行时依赖是 `ws`；**包内自带编译好的 `lib/`**），已发布到 npm。DSH 的插件管理器本质就是 `pnpm add <spec>` 装进当前 profile，所以首选 npm 源装：

```sh
# 1) 装进 profile（DSH 插件管理器把参数转给该 profile 目录下的 pnpm）
dsh plugin --profile <你的 profile> add dsh-onebot-hub
# 等价写法：cd ~/.dsh/profiles/<你的 profile> && pnpm add dsh-onebot-hub
# 本地开发：pnpm add file:D:/path/to/dsh-onebot-hub
# 或 Git 源：pnpm add github:Funny1Potato/dsh-onebot-hub（拉的是源码，需要 prepare 脚本并放行构建）

# 2) 装配：包内声明了 dsh.bundle（指向自带的 cordis.patch.yml），装好即并入 profile 插件层，
#    默认不需要手改配置；个别版本没自动并入时，再把下面三行追加到 profile 的 cordis.patch.yml
- insert:
    - id: onebot-hub
      name: 'dsh-onebot-hub'

# 3) 重启 DSH / 热加载 profile，然后在「设置 → OneBot 枢纽」里填配置
```

要点：

- **上游**：`upstreamUrl`（正拨）或 `upstreamListen`（等实现端拨进来，插件自己开监听端口）。
- **下游**：`downstreamTargets` 数组，四种形态 `ws-dial` / `ws-listen` / `http-api` / `http-post`。
- **浏览器半侧**（设置页）：本包已声明 `dsh.client`，DSH 会自动加载 `./client`。
- 想看它能干什么：装好后按 §8 的清单复验，或者直接让 agent 调 `onebot_hub_status` 看链路。

## 4. 配置

**这些配置项都可以在 GUI 里改**：设置页左侧多了一个 **OneBot 枢纽**（`client.js` 注册进 `settings.section`），里面按配置族分组列出全部字段，改完点保存即写进当前 profile 的 `cordis.patch.yml` 并**即时重挂插件**（效果与手改配置文件后 Loader 重载完全一致）。`cordis.patch.yml` 仍然可以直接手改，两条路互不冲突。**每个字段都有人话**：中文名（如「反向监听地址」）+ 下方小字一句说明（这项管什么、改了会怎样）+ **完整配置键**仍然并列显示（形如 `upstreamListen`，方便拿去配置文件里对照）；过滤框**同时认配置键与中文名**（敲「看图」能找到 `vision.mode`）。凭据字段（`upstreamAccessToken` / `downstreamAccessToken` / `anime.recognizeToken` / `imageGen.apiKey`）**不回显明文**：留空 = 不改，只告诉你"设过没设过"。JSON 字符串字段（`actionPolicy` / `chatCommands.superUsers` / `capability.writeAllow` 等）是多行**文本框**，得按 JSON 写——这一条是已知的粗糙处，不是 bug；**`downstreamTargets` 例外**：它是"连多个下游"的入口（§19），所以有**行编辑器**（类型下拉 + 地址 + 账号 + 备注名 + token + **探针账号/下游组** + 重连，加/删/逐条停用，改完照样序列化成同一个 JSON 字符串写回），旁边留「以 JSON 编辑」逃生口。取值封闭的字段是**下拉列表**（`preset` / `deliveryMode` / `agent.mode` / `vision.mode` / `probe.isolation` / `anime.backend` / `memory.isolation.level` / `memory.isolation.crossGroupFacts` / `memory.isolation.privateFacts`），选项也带中文说明；下拉里另有"自定义…"，当前值不在预设里时会**如实列出**（不静默改写）并允许切回文本框。**`agent.defaultModel` 与 `agent.defaultVisionModel` 两行也从下拉选**（`m024193`）：选项是 **DSH 自己的模型清单**（`llm.listProviders()` + `llm.listModels()`，取回后拍成 `provider/model`），由宿主侧一条只读路由 `GET /onebot-hub/model-list` 提供（`lib/llm-models.js`；浏览器半侧 inject 只有 `slots`/`configForms`，拿不到 `llm` 服务）。**两个思考强度行**（`agent.defaultReasoningEffort` / `agent.defaultVisionReasoningEffort`）的档位**只从配对那个模型的 `reasoning.efforts` 出**（`llm.resolveModelInfo`；`listModels` 本身不含 reasoning），上游没声明档位就**不列这一项**、页面改成文本框并在旁边写明原因（"没取到清单"/"先选模型"/"该模型没声明档位"）。取不到清单时全部退回手写文本框，功能不受影响；装机状态看 `onebot_hub_status.host.modelList`。**这套文字由 `lib/client.js` 的 `FIELD_TEXT` 维护**（141 条，键是完整配置路径）；`test/load-check.mjs` 会拿真 schema 的叶子清单跟它对账——**新增配置项却忘了补文字，测试直接红**；`test/client-manifest.mjs` 另外钉住 `MODEL_FIELDS` 的键集、effort↔模型的配对、以及两处 `/onebot-hub/model-list` 字面量一致。为什么这个页面要自带、而不是等宿主生成，见 §6.2「配置 UI」。另外**两项刻意的例外**：`upstreamListen` 与 `downstreamTargets` 的 schema 里**没有默认值**（没配过就是没这一项），页面靠 `ALWAYS_FIELDS` 给它们补空行才渲染得出来，并且这两行**只有「撤销」、没有「恢复默认」**——它们本来就没有"默认"可恢复（`lib/client.js` 的 `NO_RESET_KEYS`）。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后 hub 不建立任何链路 |
| `upstreamUrl` | `''` | 上游实现端**正向 WS**地址，如 `ws://127.0.0.1:3001`（hub 拨号过去）。留空 = 不拨号 |
| `upstreamListen` | （无默认） | 上游**反向 WS**监听地址，**地址里直接带路径**：`'127.0.0.1:14514/onebot/v11/ws'`（也接受直接粘 `ws://…` 完整 URL；`:14514/onebot/v11/ws`、`14514/onebot/v11/ws` 缺 host 时默认 `127.0.0.1`；**不写路径 = 只接受根路径 `/`**，写什么就是什么、不偷偷补默认；留空 = 不监听）。用于实现端主动拨进来的场景（LLBot/Lagrange 常见），与 `upstreamUrl` 二选一，`upstreamListen` 优先。路径对不上仍按老规矩 `close(1008)` |
| `upstreamSelfId` | `''` | hub 在上游的登录账号（拨号时作为 `X-Self-ID`；监听模式下用于识别"我自己"）。**留空 = 连上后自动认**：对方握手头 `X-Self-ID` → 上游事件的 `self_id` → `get_login_info` 探测，三条路任一条到了就记下（状态里 `upstreamAccount.source` 会写 `configured`/`learned`/`unknown`）。写了的**以配置为准**：观测到别的账号只回一条 `config-wins`，不改行为。下游那些"不写对方账号 = 与上游相同"的目标也靠它建链 |
| `upstreamAccessToken` | `''` | 非空则以 `Authorization: Bearer <token>` 握手 |
| `downstreamAccessToken` | `''` | 校验下游拨入 / 推事件时的 token（每条目标可覆盖）。留空 = 不校验 |
| `downstreamTargets` | （无默认） | 下游连接列表（**多条**，像 LLBot 的 `ob11.connect[]`）：`[{"type":"ws-dial","address":"127.0.0.1:8080/onebot/v11/ws","selfId":"30001000","nickname":"probe-bot"}]`。**四种类型**：`ws-dial`（默认，hub 拨过去）｜`ws-listen`（hub 监听、对方拨进来）｜`http-api`（hub 提供 HTTP API，对方 `POST /<path>/<action>`）｜`http-post`（hub 把事件 POST 给对方）；也认 LLBot 的 `ws-reverse`/`ws`/`http`。**地址统一写 `host:port/path`**（scheme 可省，按类型补 `ws://`/`http://`；写了 `wss://`/`https://` 就按 TLS 走）；不写路径 = 根路径 `/`。`selfId` 是这条链路上**对方（app）的账号**（拨号/POST 型当 `X-Self-ID` 发出去，也用来重签事件里的 `self_id`）：**不写 = 与上游账号相同**（取 `upstreamSelfId`）；上游账号**也还不知道**时**不丢这条目标**——先登记、状态里标 `pendingAccount`，hub 先不建链（拿空身份握手没意义），等学到上游账号（握手头 / 事件 `self_id` / `get_login_info`）**自动补建**（监听型本来就不需要账号，对端在握手头里自己报）。`id` 是唯一键（缺省 = 显式写的 `selfId`；没写就用 `host:port`，免得几条"默认账号"的目标互相撞成 `#2`）；`enabled:false` = 配着但先不连；`reconnectInterval` 每条可不同。**探针隔离相关三个可选字段**（§5 / §19）：`probeSelfId` = **同一下游的另一个 bot 账号**——写了它就等于一次声明两条链路，hub 把这条展开成"主链路 + 一条 `probeOnly` 的探针链路"（**地址不变、只有 `selfId` 不同**；探针那条 `id` 为 `<id>~probe`、没写 `id` 就用主链路的键，口令/`downstreamId` 与主链路共用；`probeSelfId` 与主链路 `selfId` 相同或留空都**不展开**），所以不用写两条必须互相对齐、写岔了就会把注入打到真链路上的条目；**不设默认值**——链路隔离（`probe.isolation: 'link'`）离了它不生效（自动回退到 `off`）；`probeOnly: true` = 这条链路只收 `onebot_invoke` 的注入、不收上游真人消息（同上，`link` 档用它；也可以不写 `probeSelfId`、直接另写一条标 `probeOnly` 的目标，两种写法等价）；`downstreamId` = **逻辑下游**（缺省 = `selfId`），"两条物理链路属于同一个下游"只能由人声明，agent 猜不出来。设置页里是**行编辑器**（类型下拉 + 地址 + 账号 + 备注名 + token + **探针账号/下游组** + 重连），不用手写 JSON |
| `preset` | `relay` | 策略预设，见 §5 |
| `deliveryMode` | `transparent` | 事件投递模式：`transparent` / `replay` / `synthesize` |
| `broadcast` | `true` | 上游事件是否分发给**所有**下游链路（关掉只发目标链路） |
| `readonly` | `false` | **只读**：hub 自己绝不动作——不唤醒 agent（不花 token）、不代答聊天管理命令、也不发消息；事件照旧广播给下游（"全量观察，绝不动作"）。`shadow` 预设自带打开；**只能打开、不能用 `false` 关掉预设自带的那份**（不想只读就换预设） |
| `deliverMessageSent` | `false` | 是否把上游的 `post_type: message_sent` 也下发给下游 |
| `virtualizeMessageId` | `false` | 下发时是否把 `message_id` 换成 `virtual:<linkId>:<seq>:<ts>`（默认保留原值） |
| `reconnectInterval` | `5000` | 断线重连间隔（ms） |
| `requestTimeout` | `30000` | action 请求超时（ms） |
| `heartbeatTimeout` | `120000` | 上游心跳超时（ms） |
| `downstreamHeartbeatMs` | `30000` | 往 `implementation` 型下游链路推 `meta_event: heartbeat` 的间隔（ms）；**`0` = 不发**。`bot-app` 型（NoneBot 这类）永远不发 |
| `echoWindowMs` | `3000` | 防环去重窗口（ms） |
| `maxHop` | `3` | `dsh_trace.hop` 上限，超过即丢弃 |
| `actionPolicy` | `'{}'` | JSON 字符串，覆盖预设的动作策略，如 `{"get_group_member_list":"relay"}` |
| `logFrames` | `false` | 打印每一帧收发（排查用） |
| `persist` | `true` | 是否落盘（只读缓存与实测能力结论）。关掉即完全不碰磁盘 |
| `storageDir` | `''` | 落盘目录；留空用 `~/.dsh/onebot-hub`。`persist: false` 时该项无意义 |
| `agent.mode` | `assist` | 唤醒档位（每会话一套"休眠/激活"状态机，见 §21.7）：`observer`（只看不说，模型完全不被调用）/ `assist`（平时**休眠**只记录，**被叫到**才醒并进激活；激活期按批量窗口持续参与）/ `active`（休眠时每 `activeTickMs` 看一眼有没有新消息，有就醒一次并进激活；被叫到同 `assist`） |
| `agent.batchSize` | `10` | **激活状态下**攒够多少条消息就再唤醒一次（休眠期的消息只是攒着，醒来时一起看） |
| `agent.batchMs` | `20000` | **激活状态下**批量窗口最长等待（ms），从进入激活/上次唤醒后的第一条新消息算起，到期再唤醒一次 |
| `agent.awakeMs` | `300000` | 激活状态能挂多久（ms）：**从"最后一次有人说话或它自己回话"算起**，这么久两边都没动静才回休眠（`0` = 不超时，一直挂着激活）。回话本身续期，所以是"说完还能再待一会儿"，不是"说完立刻睡" |
| `agent.activeTickMs` | `300000` | `active` 档休眠时的判断间隔（ms）：每隔这么久看一眼该会话有没有新消息（`0` = 关掉节拍唤醒） |
| `agent.maxActive` | `8` | 同时活着的会话 agent 上限，超出按 LRU 回收 |
| `agent.idleDisposeMs` | `1800000` | 空闲多久回收会话 agent（ms，默认 30 分钟） |
| `agent.tickMs` | `1000` | 编排层定时检查间隔（ms：批量到期、激活超时、`active` 节拍、空闲回收） |
| `agent.silenceWhenDownstreamResponded` | `true` | **命令静默硬约束**：本轮下游已应答则不唤醒、不发言 |
| `agent.wakeOnPrivate` | `true` | 私聊是否算"被叫到"（打开时私聊每条都立刻唤醒；关掉则私聊也只记录） |
| `agent.wakeOnNotice` | `false` | `notice`/`request` 类事件是否唤醒（休眠态仍只记录；激活态才会按窗口唤醒） |
| `agent.speakAssistantText` | `false` | **发言兜底（默认关，m30383 定案）**：本轮没调 `onebot_reply` 时，把 agent 的最终回复文本当作发言发出去。默认只有工具能发言——普通回复文本只是内部草稿；开成 `true` 才恢复"文本也是发言"的老行为 |
| `agent.guidance` | `''` | 覆盖默认的全局指导段（留空用内置文本） |
| `agent.defaultModel` | `''` | **hub 配置的默认聊天模型**（`m024167`）：留空 = 跟 DSH 系统默认路由；选一个模型就以它为默认——激活建会话、`/model default` 复位、命令面显示的"当前"都回到它。设置页从 **DSH 的模型清单里选**（`m024193`），清单取不到时退回手写 `provider/model`（或只写 `model`，provider 沿用会话现有值） |
| `agent.defaultVisionModel` | `''` | **hub 配置的默认识图模型**：留空 = 系统默认模型；选定就以它为看图默认，会话里的 `/vmodel` 仍然覆盖它。同样从模型清单里选 |
| `agent.defaultReasoningEffort` | `''` | **聊天思考强度**（`m024193`）：档位由**模型自己**定义（上游 `reasoning.efforts`），hub 不解释也不校验——空 = 不带这个参数，模型走它自己的默认档位。设置页只列配对模型声明过的档位，没声明就不列这一项 |
| `agent.defaultVisionReasoningEffort` | `''` | **识图思考强度**，与 `agent.defaultVisionModel` 配对，同上；非空时才给识图请求带 `reasoningEffort` |
| `agent.groups` | `'[]'` | **群白名单（m31030）**：JSON 数组字符串，如 `'[{"id":"123456789"},{"id":"55555","mode":"observer"}]'`。**白名单制**——名单没出现的群一律不调模型（@ 也不理）；条目只认 `id`（群号）与 `mode`（可省 = 跟随全局 `agent.mode`，写 `observer`/`assist`/`active` 则只覆盖这一档，其余节奏参数仍用全局）。设置页有**行编辑器**（加行/下拉选模式/取消勾选=这条不生效），不用手写 JSON；配置表里写坏 JSON 按空名单处理 = 全部不喂模型 |
| `agent.privates` | `'[]'` | **私聊白名单（m31030）**：与 `agent.groups` 同形，`id` 是 QQ 号。两张名单**都**没配置 = 功能未启用（不过滤）；配置了任意一张，没列出的那一类也全拦。注意：这张表是"**谁能用 agent**"，与"连哪些下游/上游"（§19）无关 |
| `agent.steer` | `true` | **激活期插话（m31311）**：回合还在跑时到来的新消息，直接以【插话 N 条】递进**正在进行的回合**（宿主原语 `steer`/next-step，下一步开始前送达），而不是排到下一轮。被 @ 的和批量窗口触发的都会插。关掉则回到"等这一轮说完再看"（消息留在批量窗口里，不会丢） |
| `agent.replyGapMs` | `400` | **多条消息之间的间隔（m32420）**：一次 `onebot_reply` 拆成多条后按这个间隔逐条发（`0` = 连着灌） |
| `agent.replyMaxText` | `3` | **一次回复最多几条文字消息（m32420）**：`0` = 不限。超出的从尾部丢弃，并在工具回执里说清"另有 N 条文字超出上限未发" |
| `agent.replyMaxImages` | `9` | **一次回复最多几张图（m32420）**：`0` = 不限。图**不占**文字额度（文字/图两个上限分开算） |
| `memory.limit` | `5000` | 内存记忆条数上限（写入永远全量，隔离只作用于装配与检索） |
| `memory.isolation.level` | `balanced` | 隔离级别：`strict` / `scoped`（仅身份可跨会话）/ `balanced`（默认：+ shareable 事实，活跃层可在白名单会话间共享）/ `open`（全放，仅测试） |
| `memory.isolation.crossGroupIdentity` | `true` | 身份档案是否可跨群复用 |
| `memory.isolation.crossGroupFacts` | `shareable` | 跨群事实：`never` / `shareable` / `all` |
| `memory.isolation.privateFacts` | `sameActor` | 私聊内容：`never` / `sameActor`（默认：那个人自己在场时可见）/ `all` |
| `memory.isolation.sensitivityAlwaysLocal` | `true` | 敏感信息（住址/证件/收入/病历…）一票否决，永不跨会话 |
| `memory.isolation.overrides` | `'[]'` | JSON 数组，按 glob 覆盖某个 scope 的级别，如 `[{"match":"group:55555","level":"strict"}]` |
| `memory.isolation.trustedGroups` | `'[]'` | JSON 数组，互为"同世界"的群组，如 `[["group:1","group:2"]]` |
| `memory.isolation.recallEscape` | `false` | 是否允许检索越过隔离级别（`onebot_recall` 的 `scope: "all"`） |
| `memory.isolation.recallEscapeNeedsApproval` | `true` | 越界检索是否必须 `confirm: true` 才给内容（`recallEscape` 为真时才起作用；为假则该次检索按 write 级要求审批） |
| `memory.isolation.audit` | `true` | 是否记录跨会话记忆的放行/拦截留痕 |
| `memory.isolation.auditRetain` | `200` | 审计账本保留条数 |
| `memory.reminders.enabled` | `true` | 是否启用主动回忆的防骚扰安全阀（`false` 等价于窗口为 0 = 每次都提） |
| `memory.reminders.windowHours` | `24` | 同一条未兑现承诺两次进 prompt 的最小间隔（小时） |
| `memory.reminders.limit` | `5` | 一次最多交出去几条待办事实 |
| `memory.reminders.max` | `200` | 冷却账本（`<storageDir>/reminders.json`）保留条数上限 |
| `media.enabled` | `true` | 是否把消息里的图/语音/文件落地成 durable ref（关掉=只做文本语义化，转发照旧） |
| `media.keepBytes` | `true` | 是否把字节写进 `<storageDir>/media/blobs`（关掉只记 sha256/大小，不存副本） |
| `media.transcribe` | `true` | 语音是否试实现端转写（`fetch_ptt_text` / `voice_msg_to_text`）；拿不到就标注"我听不了"，**不猜内容** |
| `media.maxBytes` | `8388608` | 单个媒体落地字节上限（默认 8 MiB），超了只记元信息 |
| `media.fetchTimeoutMs` | `5000` | 取媒体字节（下载/换 URL）的超时（ms） |
| `turns.windowMs` | `8000` | 回合配对窗口（ms）：一条用户消息发出后，多久内的下游 `send_*` 算作"对它的响应" |
| `turns.retain` | `400` | 内存里保留多少个已封口的回合（更早的只在 `turns/<linkId>.jsonl` 里） |
| `learn.threshold` | `3` | 同一用法被观测到几次才从 candidate 转 active（§17.2④；`confidence` 的语义就是观测次数） |
| `learn.staleAfter` | `3` | 连续几次没复现就标 `stale` 并降置信（**不删**，§17.7） |
| `learn.forgetAfter` | `6` | 连续几次没复现才真删（`delete_confidence` 达阈值），必须 ≥ `staleAfter` |
| `learn.maxEvidence` | `20` | 每条用法最多留几个证据 message_id（超了丢最老的） |
| `cards.maxLines` | `40` | 落盘的那份会话卡最多留几行近况（渲染进 prompt 时还会再截到 12 行） |
| `cards.maxSessions` | `200` | 内存里最多同时拿几张会话卡（超了先扔最久没动的；**磁盘上那份留着**） |
| `members.enabled` | `true` | 是否在 @ 到"群里还没名字的人"时按需问一次实现端（关掉就继续显示 `@用户123`） |
| `members.cooldownMs` | `21600000` | 同一个 (群, 人) 的冷却：6 小时内只问一次（**失败也记账**，落 `<storageDir>/members/attempts.json`） |
| `members.maxPerMessage` | `5` | 一条消息最多为几个人去问（超出的直接丢，不排队） |
| `members.maxQueue` | `50` | 待问队列上限（满了丢新来的，宁可少知道一个名字也不积压） |
| `vision.mode` | `describe` | 图片怎么看：`off`（只留 `[图片]` 占位）/ `segment`（把图片作为内容段交给 agent，需模型支持图片输入）/ `describe`（hub 自己叫一次视觉模型写描述，再拼进文本）/ `both`（两条都走）。识图默认模型由 `agent.defaultVisionModel` 决定（留空 = 系统默认模型），会话里用 `/vmodel` 换 |
| `vision.prompt` | 内置中文提示 | 看图给视觉模型的用户侧提示词 |
| `vision.maxTokens` | `0` | `0` = **不传** `maxTokens` 给上游，描述不做长度控制（`m24155`：不希望再看到任何因为字数被截断的事情）；填 `>0` 才给单次生成加 token 上限 |
| `vision.timeoutMs` | `30000` | 看图单次超时；超时就当没看见（不猜内容） |
| `vision.cacheLimit` | `500` | `<storageDir>/vision/cache.json` 最多缓存几张图的描述（键是字节的 sha256） |
| `persona.enabled` | `true` | 是否启用人设/预设层（关掉 = 不注入人设段，命令面也答"人设未启用"）。**预设库本身没有配置项**（`m24027` 删了 `persona.defaultName` / `persona.presets`）：唯一权威是 `<storageDir>/persona/presets.json`，改法见设置页那块面板、`/set_preset`、`/set_role` |
| `chatCommands.enabled` | `true` | 是否启用聊天管理命令层 |
| `chatCommands.prefix` | `/` | 命令前缀（`/help`）。只认**句首**前缀 |
| `chatCommands.bypassPrefix` | `!!` | 让路前缀：`!!/help` 连枢纽那条回话都不要（消息本身一直都会照常转发） |
| `chatCommands.superUsers` | `'[]'` | **JSON 数组**，超管 QQ 列表（`["10001"]`，支持 `"*"` 全开）。**留空 = 整条命令链沉默**：不拦任何消息，也不回任何话 |
| `chatCommands.maxReplyChars` | `1500` | 单条命令回话的字符上限（超了截断，避免把群刷屏） |
| `memes.enabled` | `true` | 是否启用表情包库（关掉 = 不注入清单、`onebot_reply` 的 memes 一律被丢） |
| `memes.topK` | `50` | 注入上下文的候选条数（最近用过的会强制入列） |
| `memes.maxSend` | `3` | 一轮最多发几张表情（超出的按顺序丢） |
| `memes.autoCollect` | `true` | **是否允许收录**：`false` = 完全不收集（`onebot_memes{action:'add'}` 直接拒绝，库只读）；`true` = **只有 agent 能收录**（判断值不值得、写 brief 都由它做，hub 不再自动收纯表情） |
| `anime.backend` | `off` | 角色识别后端：`off` / `anime-recognize`（自建接口）/ `animetrace`（公共 API）/ `both`（本地优先，未命中或报错才回落）。**默认关**：识别会发图给第三方 |
| `anime.recognizeUrl` | `''` | `anime-recognize` 后端的地址 |
| `anime.recognizeToken` | `''` | 上面那个后端的 Bearer token |
| `anime.animetraceUrl` | `https://api.animetrace.com` | AnimeTrace 地址（可自建反代） |
| `anime.minConfidence` | `0.85` | 低于此置信度的候选不渲染（宁缺毋滥）。只对**自建 `anime-recognize`** 有效——AnimeTrace 公共 API 不给数字分，它用每框的布尔 `not_confident` 说"我拿不准"，那种框**一律不采纳** |
| `anime.maxCharacters` | `1` | 一条消息最多报几个角色（默认只报置信度最高的那一个，m30282 定案） |
| `anime.nsfwThreshold` | `0.5` | 判定 NSFW 的阈值；命中后只写 `[角色识别: 已识别但标记为 NSFW]`，**不输出角色名** |
| `anime.timeoutMs` | `15000` | 本地后端超时（ms） |
| `anime.cacheLimit` | `500` | `<storageDir>/vision/anime-cache.json` 最多缓存几张的识别结果（键是 `sha256:backend`） |
| `imageGen.enabled` | `false` | 是否启用生图（**默认关**：要配了自己的接口才会工作） |
| `imageGen.model` | `''` | 生图模型名 |
| `imageGen.baseUrl` | `''` | OpenAI 兼容生图接口的 base URL |
| `imageGen.apiKey` | `''` | 接口密钥（只进 `Authorization` 头；`stats`/回显里一律替换成 `***`） |
| `imageGen.maxSize` | `2560x1440` | 尺寸上限：请求的 `size` 会**等比内缩**进这个框（不拉变形）。宽高比保持 |
| `imageGen.minSize` | `''` | 尺寸下限（按面积向上放大）；与上限冲突时下限优先 |
| `imageGen.watermark` | `false` | 是否让实现端打水印 |
| `imageGen.timeoutMs` | `120000` | 生图超时（ms）——生图本来就慢，默认给两分钟 |
| `imageGen.maxPerTurn` | `1` | 一轮最多生成几张（防止模型把生图当聊天用） |
| `code.scopes` | `'[]'` | **下游源码在哪，可多条**（可能有多个下游），形状 `[{"name":"下游A","path":"D:/somewhere"}]`（设置页有行编辑器：备注 + 路径，加/删随意；也认一行一个路径的纯文本，`备注 = 路径` 也行）。**这些路径不写进 prompt**：agent 需要位置时调 `onebot_code_scopes`（逐条 stat，缺的如实报 `missing`），读文件用它自己的 `read`/`grep`/`glob`——枢纽不代读、不给扫描工具，**权限由超管在自己的会话里给**（或 `/perm`，见 §17.4 与 §9）。留空 = 问位置时如实说"没配" |
| `capability.writeAllow` | `'[]'` | **JSON 数组**：允许 agent 调用的 write 级 action（有副作用），支持 `*` 通配，如 `["send_like","set_group_card","delete_msg"]`。默认空 = 全拒 |
| `capability.dangerAllow` | `'[]'` | **JSON 数组**：允许的 danger 级 action（踢人/禁言/改名/重启/隐藏 API）。**默认空 = 全拒**；它**不能**由 `writeAllow` 顺带放行 |
| `capability.exposeSensitive` | `false` | 是否允许读凭证类接口（`get_cookies`/`get_csrf_token`/`get_credentials`）。默认关 |
| `capability.cache` | `true` | 只读结果 TTL 缓存（"这人是谁""这群多少人"会被反复问） |
| `capability.probe` | `true` | 每次上游**连上**探一次实现端身份（`get_version_info`/`get_login_info`/`get_status`），同一条连接只探一次 |
| `capability.callTimeoutMs` | `15000` | `onebot_call` 单次请求超时（ms） |
| `capability.probeTimeoutMs` | `8000` | 能力探测单次请求超时（ms） |
| `capability.downstreamReads` | `true` | `bot-app` 型下游发来的**只读**请求也走能力面（真实现端 + 与 agent 共享的缓存），答不了才退回虚拟世界；关掉则完全交给虚拟世界 |
| `probe.isolation` | `off` | **探针隔离档位**（§19）：agent 用 `onebot_invoke` 试探下游时，它的产物怎么不跟真人消息搅在一起。`off`＝不隔离（**默认**，旧行为：注入与真人消息混在同一条链路上）；`time`＝时间隔离（**无需额外配置**）：注入后开一个窗口，窗口内该会话的真人消息先攒着、到点按原序补发；`link`＝链路隔离：给某条下游目标写一个 `probeSelfId`（＝同一下游的**另一个 bot 账号**，地址不变），hub 会展开成第二条 `probeOnly` 链路，真人消息**一条都不投它**，注入只走它，归属退化成"从哪条链路回来的"；**`link` 离了 `probeSelfId` 不生效**——一条探针链路都没有时**自动回退到 `off`**，状态里的 `isolation` 报生效档、`requested` 报配置档、`note` 说明回退原因。**链路隔离启用时，prompt 与 `onebot_invoke` 的返回体都会告诉 agent：探针的执行结果可能与用户触发时不同**（同一下游的另一个账号，那条链路上收不到群里的真人消息） |
| `probe.windowMs` | `8000` | 时间隔离窗口长度（ms）：注入之后多久内暂缓该会话的真人消息。窗口内又有注入会顺延 |
| `probe.maxQueued` | `50` | 时间隔离的**安全阀**：单个窗口最多攒多少条，超了立刻按原序全部补发（记 `forcedReleases`，**绝不吞消息**） |
| `probe.capture` | `true` | 探针链路（`probeOnly`）上的下游 `send_*` **只捕获不转发上游**：产物先进时间线给 agent 看，由它决定要不要真发（§19） |
| `retention.days` | `7` | **原始报文与媒体的保留期**（`m03091`）：收到的每条消息都缓存原文 + 索引（含 hub 解析不了的段、**不展开**的聊天记录），超过这么多天自动清掉——落盘的原始报文日文件、索引里的旧行、以及媒体 blob。`0` = 不清理 |
| `retention.cleanupIntervalMs` | `21600000`（6h） | 保留期清理的间隔。启动时也会先跑一次；清理结果在 `onebot_hub_status` 的 `raw.lastPrune` 里 |

> **两点刻意的"没有默认值"**：`upstreamListen` 与 `downstreamTargets` 的 schema 里**不写 `.default(...)`**，所以没配过的 profile 里这两项**根本不存在**（不是空串、不是 `[]`）。运行时不猜：`resolveConfig` 把它们兜底成"不监听 / 没有下游目标"，`normalizeTargets('')` 与 `normalizeTargets('[]')`（老 profile 的旧默认值）也都读成空列表。设置页靠 `lib/client.js` 的 `ALWAYS_FIELDS` 给这两项补一行空行，否则用户没法把它们配回来；同时这两行**不给「恢复默认」按钮**（`NO_RESET_KEYS`）—— 它们本来就没有"默认"可恢复，只有「撤销」。

## 5. 策略：预设、投递模式、动作模式

**预设**（`preset`，可用 `actionPolicy` 逐条覆盖）：

| 预设 | 事件 | 动作 | 具体是什么行为 |
| --- | --- | --- | --- |
| `relay`（默认） | 透传 + 广播 | `send_*` → `relay`，`get_*` / `fetch_*` → `local`，其余 `capture` | **管理者+透传**：下游说"发这条消息"→ 真发给 QQ 并把真 `message_id` 回填；只读类请求先走能力面（真实现端），答不了退虚拟世界；其它动作只记账 |
| `bridge` | 透传 + 广播 | `*` → `both` | **双向桥**：下游 `send_msg` **既**真发上游（回真 `message_id`）**又**并发广播给除来源外的其它下游，应答里附 `mirrored`/`mirroredTotal` 两个计数 |
| `fabric` | 透传 + 广播 | `send_*` → `mirror`，`*` → `capture` | **多下游织网**：下游 `send_msg` **不惊动 QQ**，只在其它下游之间互播（同样附镜像计数） |
| `shadow` | 透传 + 广播 + **只读** | `*` → `capture` | **影子观察**：下游照旧看得见全部事件，但 hub 自己绝不动手——不叫模型、不代答命令、不发消息（命中命令只记时间线） |
| `solo` | 透传，**不广播** | `*` → `capture` | 只把 hub 当一个普通 bot 用：事件不下发给别的链路（只有同号链路拿得到），下游动作全部只记账 |

**投递模式**（`deliveryMode`）：`transparent`（原样搬运，**默认**）、`replay`（重放）、`synthesize`（合成事件，非默认——会退回 master 的老问题）。

**动作模式**（`actionPolicy` 的取值）：`local`（hub 作为实现端自己回答）、`capture`（只记账、回**带虚拟 `message_id`** 的空壳成功）、`relay`（转发上游并回填下游）、`mirror`（并发投给其它链路，回镜像计数）、`both`（relay + mirror）、`drop`（静默丢弃：只记账，回成功空壳且**连虚拟 `message_id` 都不给**）、`deny`（回 retcode 1403）。

匹配优先级：**精确键 > 通配键（去掉 `*` 后最长者）> 预设默认**。键支持 `send_*` 这样的 glob。

**探针隔离**（`probe.isolation`，§19）：agent 学下游用法时会用 `onebot_invoke` 往下游**注入消息事件**试探（"这命令会不会触发它"）。注入不是真人在说话，但它引发的回复会跟真人消息混在同一条链路上——事后没有确定性证据能分清哪条是被探针引出来的。三档应对：

- **`time`（无需额外配置）**：注入时给**这个会话**开一个窗口（`probe.windowMs`，默认 8s），窗口内该会话的真人消息**先攒着**、到点按原序补发（时间线里记 `held:probe-window` 与 `probeReleased`/`probeHeldMs`，晚到多少毫秒可查）。窗口内又有注入就顺延；攒到 `probe.maxQueued` 立刻全量按原序补发（安全阀）。窗口按会话开：探针在 A 群，B 群不受影响。
- **`link`**：给下游目标的配置项里加 `probeSelfId`（**同一下游的另一个 bot 账号**，比如 `30001999`）——hub 会把这条目标**展开成两条链路**：主链路照旧，另加一条 `probeOnly` 的探针链路，**地址与主链路完全相同，只有 `selfId` 不同**，口令与 `downstreamId` 也共用（**一个下游写一条配置**，不必写两条必须互相对齐、写岔了就会把注入打到真链路上的条目）。探针那条的 `id` 是 `<id>~probe`（没写 `id` 就用主链路的键）；`probeSelfId` 与主链路 `selfId` 相同或留空都**不展开**——所以 `link` 档**离了它不生效**，一条探针链路都没有时自动**回退到 `off`**（状态里 `isolation` 报生效档、`requested` 报配置档、`note` 说明回退）。也可以不要 `probeSelfId`、直接另写一条标 `probeOnly: true` 的目标——两种写法等价。真人消息**一条都不投**探针链路（`decideEvent` 返回 `probe-only-link`），注入不给 `linkId` 时默认走它；它上面的下游 `send_*` 默认只捕获、不转发上游（`probe.capture`），产物先进时间线给 agent 看。归属退化成"从哪条链路回来的"，零推断。**代价要认**：下游把探针那条当成**另一个 bot 账号**（同进程的 NoneBot 就是同一个插件实例、同一份状态——冷却/缓存/定时任务共享），所以**探针的执行结果可能与用户触发时不同**；prompt 与 `onebot_invoke` 的返回体都会这么告诉 agent，别把探针结果当成群里真实发生过的对话。
- **`off`（默认）**：不隔离，注入与真人消息混在一起（旧行为）。

**路由权在枢纽，不在调用方**（`m02768` 真机事故后定案）：早期版本把**物理链路**（`linkId`）做成工具参数，而"显式点名就照发"——结果 agent 顺手填了一条真实链路，隔离被静默绕过：一次注入的图直接进了群。现在 `onebot_invoke` / `onebot_relay_probe` 只接受 **`downstream`**（逻辑下游名 / 备注名 / 对方账号 / 目标键；缺省 = 只有一条下游就用它，多条必须点名），探针链路还是真实链路由 `probe.isolation` 决定；给了物理链路键也只会被当成"要问哪个下游"。真要故意打真实链路得显式 `allow_real_link: true`，返回体里会带 `notIsolated` 告警（"本次未隔离，产物可能直接进群"）。选不中下游时报中文错误并列出有哪些下游（`describeDownstreams()`），绝不静默挑一条。

**多下游的记录都带人话名字**（`labelOf`）：`linkId`/`downstreamId` 常常只是 `host:port`，真实链路与探针链路只差一个 `~probe`，agent 分不出"这是哪个 bot"——所以时间线条目带 `linkLabel`、捕获与回合带 `downstreamLabel` / `responderLabels`、状态里每条链路带 `label`（备注名优先，探针链路加"（探针）"）。想在记录里看到有意义的名字，就在设置页给那条目标填**备注名**。

**下游发出的媒体也会被解析**（`m02768`）：上游进来的图早就有落地 + 看图 + 识番的旁路，下游 `send_*` 里的图/语音/文件原来只显示 `[图片]`，而捕获账本里塞着**完整的 base64**（真机上见过一次 101KB 的结果）。现在下游媒体走同一条路：落地成 durable ref、把 `（已存为 hub-media:xxx）` 写回文本、按需交给视觉模型看一次，并把捕获账本里的内联数据换成一行占位说明。**转发帧一个字节都不动**（`params` 原样转上游/其它下游），也不把 bot 产物收进表情包库。

判不出的情况一律**不扣**：宁可漏扣，不可误扣（把群友应得的回复吞掉比多转一条更糟）。

## 6. 工具（DSH agent 可用）

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `onebot_tools` | `list?` `enable?` `disable?` `all?` `slim?` | **按需取回 DSH 的其它工具**（`m02675`/`m02678`）：枢纽默认只放开本插件与 `read`/`grep`/`glob`/`read_image`/`pwsh`/`job_*`/`web_*`/`todo_write`，其余（`task_board_*`、`subagent`、`workflow`、`skill`、`plugin_manager`、`compress`…）默认不给——工具目录是**每次请求都在**的缓存前缀，76 个工具约 69K 字符。`list:true` 看"已放开/可放开"，`enable`/`disable` 点名增减，`all` 解除限制，`slim` 回默认；**只对本次激活有效** |
| `onebot_hub_status` | 无 | 上下游链路、每条链路的 selfId/role/连接状态（含 `downstreamId` 逻辑下游名与 `probeOnly`）、策略摘要、agent 池与记忆统计、隔离级别、`probe` 段（档位、窗口、`probeLink`、窗口计数与 `held`/`released`/`forcedReleases`） |
| `onebot_timeline` | `limit?` `sessionKey?` `linkId?` `direction?` `kind?` | 全知时间线：`upstream-in` / `downstream-in` / `downstream-out` / `hub-out` / `hub-in` |
| `onebot_context` | `sessionKey` `actorId?` `windowLimit?` `text?` | 某个会话此刻装配进 prompt 的上下文段（指导/来源/人设/表情包/能力/待办/人物/群/记忆——**v4：会话卡与最近窗口不再进快照**，只在重启恢复时例外注入一张卡）+ 会话卡/窗口的**旁路数据**（`digest`、`window`，排查重复注入时看这里）+ 隔离审计。时间**不在这段里**：`【现在】` 跟着每批新消息走（见 §6.1），否则整份快照每分钟都会被宿主重注一遍 |
| `onebot_memory_audit` | `limit?` `sessionKey?` | 跨会话记忆的放行/拦截留痕（谁、为什么、哪个级别） |
| `onebot_capture` | `limit?` `action?` `linkId?` | 下游发过的每一个 action 请求（`action`、`params`、`decision`）——**学习下游用法的原始证据** |
| `onebot_invoke` | `downstream?` `allow_real_link?` `mode?` `text?` `message?` `group_id?` `user_id?` `quote_message_id?` `action?` `params?` `linkId?`（仅 `mode=action`）`session_key?` | **控制下游**。默认 `mode=event`：向下游注入一条消息事件（= 以某个身份向下游说一句话/发一条命令），真实触发它的 matcher。`mode=action` 只对**实现端型**链路有效（那时 `linkId` 才是"投哪条链路"）。填了 `session_key` 只是把"这次代调属于哪个会话"讲清楚（不参与任何准入判定）。**注入走哪条链路由枢纽决定，不由调用方选**（`m02768`）：`downstream` 只说"要问哪个**下游**"（逻辑下游名/备注名/账号；缺省 = 只有一条就用它，多条必须点名）；`probe.isolation: 'link'` 时一律走那条下游的探针链路（返回体带 `probeLink{caveat}`——**这次的结果可能与用户触发时不同**）；`time` 档会给该会话开窗口并暂缓真人消息（返回体带 `probeWindow`）。**点名物理链路也不好使**：给了只会被当成"要问哪个下游"，隔离不会被顺手绕过；真要故意打真实链路得显式 `allow_real_link: true`，结果里会带 `notIsolated` 告警。以谁的身份说由 `user_id` 决定（默认 hub 的上游账号）——**换 `user_id` 常常就是换结果**（下游按说话人判权限/冷却/用户级状态），所以"这条命令行不行"只对你用的那个账号成立，要验证某人就用他的账号再试一次 |
| `onebot_reply` | `text?` `images?` `memes?` `parts?` `message_type?` `group_id?` `user_id?` `quote_message_id?` | 用 hub 自己的身份经上游发言（会话 agent 用的是同名的会话作用域版本，只写候选、本轮结束时统一发出）。**一次调用可以发多条消息（m32420）**：`text` 里的**空行**断条、**每张图各成一条**、连续的『文字/`@`』合成一条；`parts`（段数组，`{type:'text'|'at'|'image'|'break'}`）可以精确控制穿插与 `@` 归属（`break` 强制断开）。上限只限**文字条数**（`agent.replyMaxText`，图另算），超出的如实告知。`memes` 只能填**上下文里列出的 id**，编造的会被丢掉并明确告知（不静默变成空回复） |
| `onebot_call` | `action` `params?` `refresh?` `timeoutMs?` | **通用 action 通道**：直接问上游真实现端任何 OneBot v11 action（协议层原语，不经过下游）。只读走缓存 + 中文 retcode 说明；write/danger 级默认被策略拒绝，见 §6.2 |
| `onebot_admin` | `op` `params?` `confirm?` | **群管理动作**（踢人/禁言/全员禁言/管理员/退群/改名片/改群名/撤回/点赞/头衔/处理加好友与加群请求）：先把人话 op 翻成 OneBot action，**不带 `confirm` 只预演**（不下发任何字节，并告诉你当前策略会不会拦），`confirm=true` 才真发。它不能绕过闸门 |
| `onebot_caps` | `refresh?` | 上游实现端身份（名称/版本/协议/账号）+ **实测**可用性（`supported`/`unsupported`/`unknown`）+ 缓存命中与闸门设置 |
| `onebot_profile` | `user_id?` `friends?` `self?` `refresh?` | 看"人"：hub 自己是谁（`get_login_info`）、陌生人资料（`get_stranger_info`）、好友列表（`get_friend_list`） |
| `onebot_group` | `group_id?` `list?` `honor?` `notices?` `refresh?` | 看"群"：群资料、群荣誉、群公告（`_get_group_notice`，扩展接口，不支持时给 note）、已加入的群列表 |
| `onebot_members` | `group_id` `user_id?` `limit?` `refresh?` | 看"群里的人"：成员列表（默认截断到 `limit` 并给出 `total`）或单人资料 |
| `onebot_avatar` | `user_id?` `group_id?` `size?` | 头像 URL。规范里**没有**头像接口：用户头像用社区惯例（`provenance: community`），群头像有实现端文档出处（`provenance: impl-doc`） |
| `onebot_media` | `messageId?` `type?` `link?` `name?` `list?` `limit?` `durable?` `describe?` `action?` `file?` `message_id?` `timeoutMs?` | **两种用法**：① 落地成 durable ref（M14）——给 `messageId` 或 `link`，把图/语音/文件存进 `<storageDir>/media/blobs` 并登记宿主 attachments（上游 URL 会过期，ref 不会；语音会试实现端转写，拿不到就写"我听不了"，不猜内容），`list: true` 看最近落地过什么，`describe: true` 顺带把图片交给视觉模型看一次并把描述写进 ref（按字节 sha256 缓存，同一张图不会问第二次）；② 问实现端——`get_image` / `get_record` / `get_forward_msg`（这类结果不缓存，URL 会过期） |
| `onebot_memes` | `action?` `id?` `messageId?` `link?` `keywords?` `brief?` `description?` `limit?` | **表情包库**（④）：**是否收藏由 agent 判断**（prompt 里有 aigf 式的"值得才收"三条），hub 不再自动收纯表情。`action` = `list`/`add`/`update`/`remove`/`stats`/`get`；`add` **必须给 `brief`**（一句话简介，会进 prompt 清单），`description` 可省（兜底用已生成的图片描述，`get` 才看得到全文）；`add` 走同一条媒体落地链（`messageId` / `link` 认 URL、本地路径、`hub-media:<id>`），按 sha256 去重；库有硬容量（默认 200 张，超了自动淘汰少用/久未用的） |
| `onebot_imagegen` | `prompt` `size?` `reference?` `message_type?` `group_id?` `user_id?` `session_key?` | **生图**（⑦）：按 `imageGen` 配置调绘图后端，出图后经上游直接发出去。**没配置就说清缺什么**（`imageGen.enabled/model/baseUrl/apiKey`），不发空图；每轮有硬上限 `imageGen.maxPerTurn`（默认 1），超了明确说"这轮画完了" |
| `onebot_memory` | `ops` `sessionKey?` `actorId?` | **写记忆**（M16）：模型给结构化指令（`short_term`/`long_term` 的 `add`/`modify`/`delete`、`persons`、`groups`、`topics`、`self`），代码只校验、应用、落盘。`modify` 的 `index` 就是上下文里渲染出的序号；越界/未知字段会进回执的 `rejected`，**不静默** |
| `onebot_person` | `userId` `name?` `sessionKey?` `raw?` | 看**人物档案**：名字（跟着群走）、群名片与角色、我知道的事实、答应过没做的、纠正过我的、印象、亲近度，以及**曾用名**（`pastNames`，改名之后还认得出是同一个人）。事实按隔离过滤，`denied` 给出被挡条数；一无所知时回 `empty: true`。给 `name` 则反过来查"这个名字是谁"（当前名优先于曾用名） |
| `onebot_sessions` | `limit?` | **会话清单**：每个会话最后热闹的时间、我最后说话的时间、未读与是否被静音 |
| `onebot_topic` | `id?` `status?` `limit?` | 只查**当前会话的话题卡**。不填 `id` 按最近活动列出；填 `id` 查看当前结论、未决事项与历史阶段 |
| `onebot_raw` | `ref?` `sessionKey?` `kind?` `direction?` `since?` `until?` `limit?` | **原始报文缓存与索引**（§16 L1，`m03065`）：**收到的每一条消息/动作都留了原文与索引**——包括 hub 认不出的段类型、以及**故意不展开**的聊天记录（合并转发 / 多消息卡片）。hub 只做"能自动做的那点解析"，更深的语义由 agent 自己处理：先不带 `ref` 看索引挑出要哪条，再带 `ref`（时间线条目 id，就是 `onebot_timeline` 每条里的 `rawRef`；或 OneBot 消息 id）取回**完整原始报文**与这条已落地的媒体（`media[].blob` 是本地路径），然后用它自己的工具读（换格式、OCR、解包转发节点…）。原文里的内联 base64 已换成占位说明（字节都在媒体 blob 里）。按 `retention.days` 自动清理 |
| `onebot_recall` | `query?` `person?` `worldKey?` `since?` `until?` `kinds?` `groupBy?` `openOnly?` `sources?` `scope?` `confirm?` `includeWeak?` `limit?` | **翻聊天记录**（M17）：一个工具多种问法——中文两字词也搜得到（两侧都切 bigram）、按人/时间窗/段类型（`image`/`file`…）/按人分组/只看没结的话题。检索**只给当前会话看得见的东西**，被挡下的条数在 `denied` 里；`scope: "all"` 是越界检索，默认降级并带 `note`，配置要求审批时需 `confirm: true` |

| `onebot_turns` | `since?` `sessionKey?` `onlyResponsive?` `withOutcomes?` `linkId?` `reset?` `limit?` | **回合配对**（M6）：看"哪条消息触发了下游什么"——每条入站消息开一个回合，把窗口内下游真正发出的 `send_*` 归到它名下，给出响应者、延迟（`latencyMs`）与"没人响应"的沉默回合。挂不到任何触发上的下游动作单列在 `unsolicited`（定时任务、自发消息不会被硬塞给最近那条）。纯协议层观测，不需要下游配合；`reset: true` 只清内存，落盘的 `turns/<linkId>.jsonl` 不动。`linkId?`（§16.6）本实例只接一条上游链路，给的值必须对得上（`upstreamLinkId`/`upstreamSelfId`/后缀匹配），**对不上回 `ok: false` 并说明本实例接的是哪条**——这个参数不是被忽略，是明确不匹配；多上游请起多实例 |
| `onebot_capabilities` | `query?` `kind?` `status?` `limit?` `linkId?` `upsert?` `forget?` `stale?` `prefixCandidates?` `reset?` `flush?` | **下游会吃什么消息**（M7-①，§17.1）：一张 "Downstream Capability Map"。hub 只负责客观事实——从 `onebot_turns` 里 `silent: false` 的回合机械地攒候选（前缀命令/带 @/回复依赖/关键词）、推断各家真实前缀、数观测次数；**"这是不是命令、怎么用"由 agent 用 `upsert` 写回来**（可写 `name`/`aliases`/`args`/`usage`/`examples`/`notes`，给纯名字就新建或按名字/别名复用已有记录）。`confidence` 的语义就是**观测次数**，到 `learn.threshold`（默认 3）才转 `active`；连续没复现先标 `stale` 降置信、再久才删。全程静默：不发往 QQ、也不发往下游。落盘与实测结论共用同一个 `capabilities/<linkId>.json` 的 `commands` 字段 |
| `onebot_relay_probe` | `downstream?` `allow_real_link?` `linkId?` `text` `hasAt?` `hasReply?` `dryRun?` `confirm?` `group_id?` `user_id?` | **先预测再动手**（M7-③，§10）：`dryRun` 默认 true —— 只回答"这句话按现有用法知识库会不会触发下游、会被谁触发、匹配到哪条形状、参数是什么"，**不发送任何东西**（在群里瞎试命令的代价是真的发出消息）。判定用同一张表：精确命中命令名/别名 > 句首命令 > 关键词包含 > 正则命中；"需要 @/需要回复"的前提不满足会降级成"像但不算命中"；证据不足（candidate）打八折、已过时（stale）打四折并明说把握不足。真发必须 `dryRun: false` **且** `confirm: true`，否则拒绝且一个字节都不发。**真发时走哪条链路同样由枢纽决定**（`m02768`）：`downstream` 只说"问哪个下游"，探针/真实按 `probe.isolation` 选，`allow_real_link: true` 才允许故意打真实链路（结果带 `notIsolated`）。**`downstream` 与 `linkId` 是两件事**：前者是**下游**（消费方），后者指**上游**链路——预测查的那张表按上游链路分（同 `onebot_turns`，对不上回 `ok: false`；拿下游名去滤上游表只会静默滤空） |
| `onebot_code_scopes` | 无 | **下游源码在哪**（`m14477`）：读 `code.scopes`（可多条，一条一个下游），逐条 `stat` 后回 `{name, path, exists, kind}`——`kind` 是 `dir`/`file`/`other`，路径不存在如实报 `missing`（带 `error` 里的错误码），**不编造、不代读**。地址**不常驻 prompt**：agent 需要位置时才调这个工具；读文件仍用自己的 `read`/`grep`/`glob`，权限不够就如实说。没配就回 `count: 0` + "去问超管，别猜路径" |

另外插件会往 system prompt 注入 `plugin:dsh-onebot-hub`（order 160）的指导文本。

## 6.1 编排：记忆、上下文与唤醒（M15 最小闭环）

数据流是单向的一条管道，每一级都能单独观察与重放：

```text
上游事件 → 段语义化(segments.js: 人话文本) → L0/L1 时间线(hub.timeline) → 媒体落地(media.js: durable ref) → 看图/识番(hub.#enrichImages: 描述写回文本、识番并进同一句人话；**不再自动收藏表情包**——收不收由 agent 判断) → L1′ 回合配对(turns.js: 谁触发了谁) → 用法学习(learn.js：只从观测里学"下游吃什么") → 试探先预测(relay_probe: 会不会触发，不发) → L2 会话卡(digest，同时增量落盘 cards.js) → 上下文装配（人设/表情包 + L3 能力注入）
        → 睡/醒状态机 + 被叫到判定(policy) → 会话 agent(pool) → onebot_reply 候选 → send_msg 出站
```

- **时间线是事实层**：`hub.timeline` 记录每一条 `upstream-in` / `downstream-in` / `downstream-out` / `hub-out`。它是"得知所有消息"的来源，也是会话卡、学习与翻记录的唯一底层。同一条消息在时间线里有**两个视角**（上游收到 + 我们转发给下游），事实层两个都留；但**进 prompt 之前必须去重**（`canonicalEvents`，见 §9 事故 #3），否则模型会以为用户把同一句话说成了两遍。
- **会话卡是记忆层，但不再默认进快照**（v4）：`lib/memory/digest.js` 机械压缩出参与者、最近 N 条、下游是否已应答、消息量——不调模型；计数与最近条目都先过 `canonicalEvents`，所以"最近 N 条"是**真实发生过的条数**，不把转发镜像算成两条。它继续作为 `onebot_context` 的旁路数据与重启恢复的例外注入（见下条），日常装配只靠开局快照与批次。
- **会话卡也落盘**（`lib/memory/cards.js`，§24.10）：L1 是**只追加**的，启动时不回放进内存环——所以重启之后检索索引还能搜到过去，而**每一轮都注入的会话卡会变成"最近 0 条消息"**（它认得出人、翻得到历史，却不知道刚才在聊什么）。卡片因此单独增量落一份到 `<storageDir>/cards/<safeName(sessionKey)>.json`（防抖合并写、失败只记日志、坏文件跳过）；环里没有这一会话时退回落盘的那份，并且**一路标注 `resumed: true`**——卡头上写"（重启前留下的那一份，MM-DD HH:MM 为止）"、末尾再说明"这是从磁盘读回来的，现在实时窗口是空的"。**刻意不做回放**（把 jsonl 重新灌回内存环）：那会把整条历史重新变成"现在"，模型会以为几天前的话是刚说的。"记住多少"可以少一点，"以为刚发生过"是错。
- **上下文段（v4，`lib/memory/assembler.js`，order 升序 = 变化频率升序，利于 prompt cache）**：全局指导 0 → 来源头 10 → **人设 15** → **表情包 18** → 能力 30 → 待办 32 → 人物卡 33 → 群档案 34 → 记忆 35。**默认没有任何字符预算**（`DEFAULT_BUDGET` 全 `Infinity`，`m24155`：不希望再看到任何因为字数被截断的事情）——`clip()` 机制保留，只有调用方显式传预算才会截；长度在写入侧管（writer 超限 rejected、条数限制），渲染侧只管放与排序。人物卡与群档案来自 `Profiles`（跨会话），所以进 prompt 前会**再过一次** `filterForScope`。**会话卡 20 与最近窗口 40 已移出快照**（用户定案 m24409）：宿主的 runtime-context 快照**只追加不替换**，而卡与窗口每来一条消息就变 ⇒ 整份快照重注，实测同一批消息被注入 3 次（批次/卡明细/窗口）；会话卡只剩一个例外——重启恢复（`digest.resumed`）时注入一次（窗口空着期间文本恒定，不会反复触发重注），最近窗口改随**每段会话第一批**的【开局快照】注入一次。
- **隔离只作用于装配**（`lib/memory/isolation.js`）：写入永远全量，`memory.isolation.level` 决定装配/检索时能看见什么；跨群条目**不带来源**进 prompt，放行与拦截都进审计账本。
- **会话白名单是最先判的闸**（`m31030`，`lib/agent/policy.js` 的 `sessionOverrideOf`）：`agent.groups` / `agent.privates` 两张名单（JSON 数组，设置页行编辑器），**名单没出现的群/私聊一律不喂模型**——`observe()` 在建批量窗口之前就返回 `reason:'unlisted'`（`@` 也不理，`stats.unlisted` 计数，`agents.lastObserve.reason` 写明原因），下游出站记账与 `active` 节拍同样过闸。条目可写 `mode` 只覆盖那一档（observer/assist/active），其余节奏参数用全局；**两张名单都没配 = 功能未启用**（不过滤，兼容老配置），配了任意一张就是严格白名单制。判断顺序：白名单 → observer → 自己的消息 → 元事件 → 被叫到。
- **唤醒是显式决策**（`lib/agent/policy.js`）：每个会话有一个"休眠/激活"状态（`Mind.#wakeStates`）。**硬闸（与状态无关，先判）** = `observer` 档 → 自己的消息 → 元事件 → 非消息类（未开 `wakeOnNotice`）。**被叫到优先**：`@` 我 / 引用我的话 / 私聊每条 → 立刻醒（`m02678` 用户定案：**纯文本昵称不再唤醒**——上游账号昵称就是 `test`，`latest`/`contest`/`npm test` 里都含它，就算加词边界，"npm test"这种独立词照样唤醒，而误唤醒的代价是整轮模型被叫起来说话；昵称只留在 `agents.identity` 里做展示）（**连"下游已应答"这道静默闸都不挡**，见 §9 事故 #10）；非被叫到的消息才看静默闸——它的回看起点取"窗口开启时间"与"最近一个 `batchMs`"里更晚的那个，免得休眠期那个永不 flush 的旧窗口把会话永久压死。"在叫我"的比对材料（账号与一组名字）是**实时**的：`Mind.liveSelfId` 按"配置 `upstreamSelfId` → hub 学到的账号"兜底，昵称是**一组**（配置备注名 + `get_login_info` 学的真昵称），at 段认 `qq`/`user_id` 两种写法且 `@all` 不算（见 §9 事故 #11）。**休眠态**：只记录、不入模型。`active` 档多一个出口——每 `activeTickMs` 由 `Mind.tick` 在**有新消息时**唤醒一次（`tick:active`）。**激活态**：按批量窗口（`batch:full` / `batch:timeout`）再唤醒；**连续 2 轮没开口**（`AWAKE_SILENT_TURNS`）或**最后一次"有人说话或它自己回话"之后 `awakeMs` 两边都没动静**就回休眠（`m34646` 用户定案：空转基准取 `max(最后一条入站消息, 最后一轮结束)`，`lastTurnAt` 在 `flush()` 结算处打，所以回话本身续期；否则 `active` 档下"消息→等窗口→等模型→才答完"会把额度烧光，表现为刚回完话就睡回去、会话被归档。`stats.awakened` / `stats.dormant` 记账，`onebot_hub_status` 的 `agents.wakeStates` 与 `agents.lastObserve` 看得到每个会话此刻的睡/醒、以及最近一条消息为什么没醒）。
- **agent 池**（`lib/agent/pool.js`）：每个 `agentKey`（默认 = 会话键）一个 DSH 会话，同一 key 串行、LRU 回收、空闲 dispose。宿主 API（`agents` / `sessionPersistence` / `agentDefaultModel` / `workspaceRegistry`）通过 `ctx.inject` 动态获取；**拿不到宿主时枢纽照常转发，只是不唤醒**。唤醒前会先 `unarchiveSession` 把会话从宿主的归档集合里摘出来（否则每一轮都会被 `archived-session-gate` 静默拒成 `blocked`，见 §9 事故 #2）。
- **激活期插话 = `steer`/next-step（`m31311` 用户定案，默认开，`agent.steer`）**：回合在飞时到来的新消息**不排下一轮**，直接递进正在进行的回合——宿主两个收件箱不同：`followup()` 排 `next-turn`（只能等回合结束），`steer()` 排 `next-step`（下一个步骤边界认领、拼进同一回合，且运行时上下文每步重新投影，插话那步模型就看得见最新窗口）。`Mind.flush` 在 `#flushing`（回合在飞）时不再返回 `batch:in-flight` 干等，而是走 `#trySteer`：把整批新消息渲染成 `【插话 N 条】会话 …｜现在 …`（**不带**【开局快照】，那是每段会话一次的东西）递进去，成功才排水。**结算只归主 flush**——`whenIdle()` 会覆盖插话延长的那几步，所以回复缓冲的 take/deliver、发言记账（`#noteSpokeOutcome`）、`turnSeq` 都还是主 flush 一次做完，插话路径不碰它们（否则会双计"沉默轮"把激活误打回休眠）。一轮里多次 `onebot_reply` **后写覆盖**（最后一次生效），想改口就再调一次。**回落路径一条都不丢消息**：会话不在飞 / 宿主没有 `steer` / 递送失败 → 返回 `batch:in-flight` 照旧排队；下游刚答过（静默闸）→ 根本不插也不排水，留给下一轮正常结算。插话会把回合**延长**，所以激活空转的计时以"最后一条新消息"为准（`#expireAwake` 里 `steering` 在飞的会话不过期）。prompt 指导段里也明写一句：思考时可能有新消息送到，自己判断要不要改口。
- **一次 `onebot_reply` 可以发多条（`m32420` 用户定案，`agent.replyGapMs/replyMaxText/replyMaxImages`）**：拆条规则与 `nonebot-plugin-aigf-master` 一致（用户点名参考）——**每张图各自一条消息；连续的『文字/@』合成一条；空行或 `{"type":"break"}` 段强制断开**。几个容易踩的点：①**`@` 永远并进相邻文字那条**（用户裁决"@ 的字段不应该单独拆出来"），只有"前面没攒到文字、后面紧跟图"时才单独成一条，否则这个 `@` 就丢了；`@` 归哪一条由 agent 自己用 `break` 决定；②简写参数是"文字全在前、图全在后"，要**穿插**（图夹在两段话中间）就用 `parts` 段数组；③`at` 段只认 QQ 号，填昵称丢掉并在回执里说"@ 段认不出账号"。组内相邻原子之间插**恰好一个空格**（`@` 后面尤其需要），头尾不插。发送端按 `replyGapMs` 逐条发，**每条各记一条时间线**（`refs.part/of`），`stats.sent` 逐条累加；**第 k 条失败即停**，剩下不发，`lastTurn.failedAt` 记下停在哪一条，下一批开头如实告知"第 k/N 条没发出去，后面 M 条也因此没发"。上限**只限文字条数**（用户裁决），图另算，`0` = 不限；超出丢**尾部**并在工具回执里说清少发了几条（`describePlanIssues`），编造的表情包 id 也**从静默丢改成回执明说**。会话缓冲版与直发版两条路径共用同一个 `composeReply`/`deliver`，行为一致（此前"一次一调只发一条、调 N 次真发 N 条"的不一致已消除）。
- **每轮的"状态"与"新消息"是分开的两条路**（用户定案，见 §9）：**易变上下文**（人设/表情包/能力/待办/人物/群/记忆——v4 起**不含**会话卡与最近窗口，它们每条消息都变，进快照必致整份重注）走**会话级 live section**——`setup` 里注册 `systemPrompt.context({ name:'onebot-hub:context', order:100, text: () => mind.liveContext(sessionKey) })`，宿主的 `text` 支持函数，于是**每次装配 prompt 时现算**，永远最新且**不进会话记录**；**用户消息只写本批新消息**（`Mind.#batchText`，形如 `【新消息 N 条】会话 group:…` 加几行 `MM-DD HH:MM 谁：内容`，下游回应也入批——`noteDownstreamSend` 不再有 awake 门槛）。**每段会话的第一批**前面还会缀一次【开局快照】：本段开始之前的时间线窗口 + 参与者统计（`Mind.#openingText`），按条目 id 与归一化正文两道去重，已进过批次的话不再重复。以前是把整份上下文当用户消息发出去，于是转录里堆 N 份、滑动窗口互相重叠、旧上下文还会排到 system prompt 的"最近窗口"**前面**（模型拿很久以前的话当上下文）。
- **会话按群名 + 时间命名，旧会话直接归档**（用户定案，见 §9）：`hostRef.create` 建完会话就调 `sessions.rename(sessionId, title)` 起个人话名字，形如 `群 示例群（123456789） · 2026-10-07 13:24`（群名/人物名取自枢纽自己的档案，取不到就退群号；命名失败只留痕 `onebot_hub_status` 的 `host.lastTitle`，不挡唤醒）。交还会话时 `hostRef.retire` 调 `workspaceRegistry.archiveSession(id, { stopActivity: true })` 把旧会话**归档**（宿主自己那条通路：收进归档、不再占活跃位）——归档成了就把 id 从缓存里清掉，下一次激活现生成一个新 id。
- **激活结束 = 落盘 + 交还会话**（用户定案）：回休眠（连续 2 轮没说话 / `awakeMs` 超时）时 `Mind.#retireAfterDormant` 先 `hub.flushStorage()` 把卡片与观察条目冲盘，再 `pool.retire(agentKey)`——① dispose 那个 agent（**必须先 dispose**，否则它握着会话写句柄，下一轮 create 会撞 `already owned by an active write handle`）；② **每次激活都是新会话 id**（`onebot-hub:<key>.a<时间戳><随机>`），`hasSession` **恒为 false**（从不 resume 旧转录）：`hostRef.retire` 归档旧会话（宿主没暴露归档接口时退而试一下 `delete`/`remove`/`deleteSession`），然后**无论成没成**都清掉缓存里的 id，下一次激活 create 出来的一定是空转录的新会话。同时把该 agentKey 的会话账本（`#feed`，按 `seq` 去重）与回复缓冲清掉：新会话的 `seq` 从 1 重新开始，不清会把新一轮的事件全当"旧序号"丢掉。
- **回合配对是事后解释，不是唤醒判定**（`lib/turns.js`，M6）：这一层回答的是最初那个问题——"**什么样的消息能触发下游 bot 的反应**"——而且只用协议层观测，不掺 LLM 判断、不要求下游配合上报。每条入站消息开一个回合，窗口（`turns.windowMs`，默认 8s）内下游发出的 `send_*` 归到它名下；窗口内又来了新的用户消息就**提前封口**（否则后续消息的响应会错配到上一条上）；归属不明的下游动作单列 `unsolicited`，**绝不硬塞给最近的那条**（自发的整点播报不是对谁的回应）。它给的是 `Turn{trigger, outcomes, responders, silent, latencyMs}`：`responders` 说明"这条消息谁接得住"，`latencyMs` 是"这家的响应有多慢"的原始证据，`silent` 是"这条消息没人理"——这正是 §17.2 用法学习的候选来源。**它与 `Mind` 的静默判定共用同一组事实但职责不同**：`mind.isDownstreamResponded` 要的是"此刻该不该唤醒"（挡在唤醒前），`turns` 要的是"事后怎么解释"（可以慢慢算、可以重放）。未封口的回合也在查询结果里（否则"刚发完消息想看看触发了什么"永远查不到）；落盘的只有封口的那些，一行一个回合，落在 `turns/<linkId>.jsonl`。
- **用法学习只算客观事实，语义判断由 agent 做**（`lib/learn.js`，M7-①，§17.1–§17.5）：这一层要回答的是第二个问题——"**下游这个 bot 会吃什么消息**"。分工是硬的：hub 拿得出的是**可以数的东西**（哪些回合 `silent: false`、各家真实前缀的频次、同一个形状出现过几次、带了 @ 还是 reply、下游用了什么 action、响应多慢），而"这是不是一条命令、它叫什么名字、参数怎么给、有没有别名"是**语义判断**，由 agent 用 `onebot_capabilities` 的 `upsert` 写回来（`notes` + `evidence` 一起落，可以复核、可以重放）。所以 `confidence` 的语义就是**观测次数**而不是一个模型给的分数：到 `learn.threshold`（默认 3）才 `candidate → active`。**观测优先**：agent 写过的条目若后来又被真实观测到，`source` 并成 `both`，而且**观测到的参数形态不被静态声明覆盖**（§17.4 的合并规则）；反过来「没复现」只会先标 `stale` 降置信，`learn.forgetAfter` 次连续未复现才真删。**学习全程静默**——不发往 QQ、也不发往下游（§17.2⑤），候选只从既有回合里读，绝不为了学习去打扰群。落盘沿用**同一份** `capabilities/<linkId>.json`（M13-③ 用来存实测结论与只读缓存的那份），新增 `commands` 字段——"花一次超时换来的结论"和"看了几天看出来的用法"是同一类东西，没理由分两个文件。
- **源码在哪由工具给，不常驻 prompt**（`code.scopes`，`m14112` → `m14477`）：位置这件事**不需要**插件提供扫描工具（自带的 `onebot_scan_code` 已于 2026-10-08 按用户要求整体移除）——但"位置"本身也不必一直占 prompt：当初的做法是把路径写进全局指导（`buildCodeRootsPrompt()`），`m14477` 之后改成**多条范围 + 按需取**——`code.scopes` 是 JSON 数组（`[{"name":"下游A","path":"D:/x"}]`，设置页有行编辑器；也认一行一个路径的纯文本，`备注 = 路径` 也行），**路径不进 prompt**，指导段只说一句"要知道下游源码在哪就调 `onebot_code_scopes`（可能有多个下游）"。agent 拿到位置后，读文件用的是 DSH **自带的** `read`/`grep`/`glob`，权限是**超管给自己会话**的（`/perm` 能改的是枢纽自建的那个 agent 会话；插件本身拿不到建会话时的权限字段——`agents.create()/resume()` 没有这个选项）。好处有三：多条下游不再互相挤、prompt 不因路径长短而变、模型想读哪部分自己决定。自带的静态面（下一条）因此**默认关**（`scan.enabled: false`，工具都不注册），留着是因为它**只读、不执行、省 token**，有些场景仍更好用。
- **先预测再动手**（`lib/learn.js` 的 `matchCapability`/`predict`，M7-③，§10）：agent 学到一条用法之后，最容易犯的错是"觉得它会吃这句话就直接发"——在群里试错的代价是**真的发了一条消息**。所以 `onebot_relay_probe` 默认 `dryRun`：只按现有表回答会不会触发、被哪条形状接住、参数会是什么，一个字节都不发；要让预测变准，它跟学习的输入必须是同一张表（连 `stale` 也只降分不隐藏，因为"这条以前能触发、现在可能不行了"本身就是要看到的信息）。
- **@换称呼缺的那一半自己补上**（`lib/members.js`，§23.6）：段语义化把 `at` 里的 QQ 换成称呼，靠的是档案里已有的名字——可**被 @ 的人常常一句话都没说过**（事件里只有他的 QQ，`sender` 是说话人的），于是第一条提到他的消息永远渲成 `@用户10002`。这一层补的就是最后一步：看到"这群里还没名字"的 QQ，就按需问一次实现端 `get_group_member_info`（走 `hub.callAction`，因此照旧过闸门、吃缓存、并由 `observeActionResult` 写进档案）。三条自律全为"别把上游问烦"：**只问缺的**（已有名字不问）、**冷却 + 限流**（同一个 (群, 人) 默认 6 小时内只问一次、失败也记账并落 `members/attempts.json`，一条消息最多问 5 个人、队列满了就丢）、**实测不支持就停机**（`1404`/`code 100`/注册表结论 → 整层停手，否则每次都是白等一次超时）。三条刻意不做：不猜名字（拿不到就继续显示 QQ）、不问没被提到的陌生人（那会变成群体画像采集）、**不改写已经渲染好的那条消息**（下一句自然就叫对了）。
- **拟人化不进代码**（§23 原则）：代码不做打字延迟、不做分条硬上限、不做计时停顿——说不说、说什么由模型按 prompt 判断；代码只守硬边界（@全体、可见性、下游已应答时静默）。

## 6.2 能力面：把"实现端能提供的信息"做成稳定接口（M13）

OneBot 标准只有 39 个 action，各家实现端各有扩展，**而且规范里没有 retcode 取值表**（原文只说响应里有 `status`/`retcode`）。所以能力面不靠猜，靠实测：

- **通用通道 + 类型化封装并存**：`onebot_call` 能问任何 action（agent 未被封装的新能力不会被挡住）；`onebot_profile`/`onebot_group`/`onebot_members`/`onebot_avatar`/`onebot_media` 是常用查询的封装，省掉参数猜测。
- **三分法分级（`lib/capability.js` 的 `tierOf`）**：`read` 只读（默认放行）/ `write` 有副作用（`send_*`、`set_*`、`delete_msg`…，默认拒绝）/ `danger` 默认禁用（`set_restart`、`set_group_kick`/`set_group_ban`/`set_group_admin`/`set_group_leave`、`.handle_quick_operation` 等隐藏 API、`send_packet`）。默认值是**只读是安全侧**：把写误判成只读比反过来危险得多，所以写/危险全部显式列举。凭证类只读（`get_cookies`/`get_csrf_token`/`get_credentials`/`get_online_clients`）标记为敏感，需 `capability.exposeSensitive` 才外露。
- **闸门顺序**：`danger → write → 敏感 → 已实测不支持 → 缓存 → 上游`。被拒绝的 action **一个字节都不会发到上游**（`source: 'policy'`，`retcode: 1403`），拒绝理由用中文写清怎么放行。
- **探测而不是猜（`CapabilityRegistry`）**：每次上游连上探一次实现端身份；每个 action 的可用性来自**实测调用记录**——成功记 `supported`，只有 `retcode 100/102/1400` 或实现端原文含"不支持/unsupported/not implement"才记 `unsupported`（**`1404` 目标不存在不算**：那是"这次对象不对"，不是"这个接口没有"）。一旦记下 `unsupported`，后续调用直接短路返回结论，不再白等一次超时；`refresh: true` 是逃生口（实现端升级后重试真链路）。`unknown` 只表示还没调用过，不代表不支持。
- **只读结果 TTL 缓存（`CapabilityCache`）**：`get_login_info`/`get_version_info` 会话期、`get_group_member_list` 60s、成员/好友/群信息 5min、群荣誉 10min、`can_send_*` 10min；`get_msg`/`get_forward_msg`/`get_image`/`get_record` **不缓存**（内容会变、URL 会过期）。返回里的 `source: 'upstream'`（实时）与 `source: 'cache'`（带 `ageMs` 年龄）是给拟人化用的——"我刚看了下"和"我记得"不是一回事。
- **retcode 翻人话**：`explainRetcode` 给常见取值配中文（`1200` 超时、`1201` 链路未连接、`1403` 枢纽策略拒绝、`1404` 目标不存在…），**未知码不硬猜**，一律把实现端 `msg` 原文带进 `note`。这张表是"常见实现端通行取值、可被实测推翻"，权威永远是响应里的 `msg`。
- **面向两个消费者**（§22.2）：agent 问走上游真答；`bot-app` 型下游（NoneBot 这类 bot 应用）发来的**只读**请求也走同一条路径（**同一份缓存两侧共享**），上游不可用时降级用缓存答。只读以外的 action 不走这里——下游 bot 的写入是它自己的职责，该由 relay/local 策略说了算。
- **答不了才回退虚拟世界**：能力面说"没这个接口/上游断了/实现端没见过这条消息"时，退回 `VirtualWorld`（它只看得见 hub 转发过的东西，是近似的第二选择）；但正因如此，**hub 自己注入的事件**（实现端根本没有那条消息）它反而答得上——而 `get_msg` 正是下游 `_check_reply` 每次都会问的。**策略拒绝绝不回退**（回退就等于敏感闸门形同虚设），世界答不了就照实把能力面的结论回给下游。
- **两种返回形状别混**（`lib/capability.js`）：`shapeResult` 是给 agent 看的（带 `source`/`tier`/`note`，说明"这是缓存还是实时"）；回给下游 bot 的必须是协议信封 `toWireResponse`（只有 `status`/`retcode`/`data`/`echo`，失败再补 `msg`）。`status`/`retcode` **原样透传**，不许把实现端的 `async` 改写成 `failed`。
- **可移植性提示**：`onebot_avatar` 返回 `provenance`（`spec` / `impl-doc` / `community`）——用户头像规范里没有，`q1.qlogo.cn` 是社区惯例；群头像有 go-cqhttp 文档出处。
- **结论要落盘**（`lib/storage.js`，M13-③）：实测能力结论与只读缓存写在 `<storageDir>/capabilities/<linkId>.json`（默认 `~/.dsh/onebot-hub`，`capability` 之外的 `persist`/`storageDir` 控制）。价值不在于省一次网络往返，而在于"这个实现端没有 `_get_group_notice`"这种结论是**花一次超时换来的**，不该因为重启就重新花一次：重启后 `unsupported` 直接短路、缓存过的只读查询直接答，一个请求都不发。写盘三条原则——先写 `.tmp` 再 `rename`（原子）、防抖合并写（1.5s）、**落盘失败只记日志不抛**（插件不能因为磁盘写不了就停止转发）；文件坏了改名 `.bad` 保留而不是扔掉。缓存里的时间戳存**绝对时间**，所以重启后仍知道自己多旧。`onebot_caps({ reset: true })` 清空实测结论（实现端换人或升级时用），`flush: true` 立刻落盘。
- **记什么由模型决定，能不能跨会话说由代码决定**（`lib/memory/writer.js` + `lib/profile.js`，M16）。这条线是拟人化记忆唯一容易做错的地方：代码替模型判断"什么值得记"会记满"用户说了你好"；模型自己决定"这条能不能说给别人听"会让私聊里的话第二天出现在群里。所以边界划在：模型给结构化指令（`onebot_memory`），代码只做四件事——校验形状、丢掉越界字段、按 **`modify → delete → add`** 的顺序应用（`modify` 先于 `add`：否则"改上一条"会错位到刚加的那条）、给回执。两条**代码侧硬边界**：① 可见性由代码按会话推断，模型声明 `visibility` 会记一条 `rejected` 但**仍按代码推断落盘**（升格不生效）；② 纠错必须落 `corrections`，不当普通事实收下。系统字段（`names`/`card`/`role`）只由代码写。
- **档案分层**（`persons/<userId>.json`、`groups/<worldKey>.json`、`topic-cards/<scope hash>/<id hash>.json`（`topics/` 是旧档案）、`self.json`、`sessions.json`，都在 `<storageDir>` 下）：**名字跟着群走、档案跟着人走**——同一个人在不同群有不同名片（`names[{name,scope}]`，`nameIn` 取该 scope 的**最后一条**，所以他改了群名片你就不会再叫他三天前的昵称），而事实、承诺、印象、纠正跟着人。群档案里"看到的"（群名、人数、群主、公告）只由代码从能力调用里观测写入（`hub.observeActionResult`：`get_group_info`/`get_group_notice`/`get_group_member_list`/`get_group_member_info`/`get_stranger_info`），模型只能写 `culture`/`highlights` 这类**提炼**——否则它能凭印象编出一条不存在的群规。人物资料（性别/年龄/等级）带 30 天 TTL，过期就不再当事实讲。
- **短期/长期不是模型声明的**：代码按"这条记忆是在哪个会话学到的"分块——本会话/本群学到的是**短期**，从别处带过来的才是**长期**。装配时两段分别渲染，序号与写入侧**同一份列表**（`offset + i`），模型照着序号改才改得准。
- **曾用名由代码记，不是模型管**（§24.11 的 `past_nicknames`）：`names[{name,scope,at}]` 本来就是一份历史，`nameIn` 只取最后一条——于是"小明"把群名片改成"明哥"之后，再有人提"小明"，它就不认识这是同一个人了，甚至会把一个人记成两个。`pastNamesIn`/`profiles.pastNames` 把这份历史翻出来（去重、排除当前名、同 scope 优先），人物卡里多一行"也曾叫过：小明"，`onebot_person({ name: '小明' })` 还能反查这是谁的号——**当前名优先于曾用名**，否则改回旧名的人会被旧记录抓住。
- **找回话题与归入证据是两回事**：本批标题、别名与上下文可用于回忆，不会因此改卡。自动归入只认本会话里唯一匹配的 `reply` 消息号；模型也可用 `onebot_memory.topics[id].evidenceIds` 明确指定当前会话中可验证的入站消息。详见末尾「同会话话题卡」。
- **记忆条目也落盘**（`<storageDir>/memory/store.json`，§24.10）：以前只有档案/L1/能力结论/用法/提醒账本落盘，**记忆条目本身在内存**——重启一次，模型刚教它记住的事就全没了。现在 `MemoryStore` 直接接上同一个 `JsonStore`（`lib/storage.js`）：`add`/`modify`/`remove` 只把改动排进防抖队列（1.5s 合并写，一次对话不会敲很多次盘），落盘失败只记日志不抛（插件不能因为磁盘写不了就停止转发），重启时逐条 hydrate —— **id 一并读回**，否则模型下一轮就没法 `modify` 昨天那条；时间戳、来源消息 id、以及代码判定的 `scope`/`visibility`/`sensitive` 都原样留住。没有 `id` 或 `text` 的坏行跳过而不是废掉整份文件（真相是可重建的派生数据，不是账本）。`storageDir: ''` 或 `persist: false` 时它自动退回纯内存——测试与"不留痕"部署就走这条路。
- **同一条记忆只留一条**（`lib/memory/store.js`，§24.11）：`add` 的语义是"也许该记一条"，不是"追加一行"。不去重的话记忆库会随轮数线性膨胀——**代码自己每轮都在重喂观测**（`Mind.flush` → `buildObservedEntries` 把身份条目重新产出一次），真机上同一个人的身份条目因此堆过 3 条，模型也会反复说同一件事。去重键是 `kind + scope + worldKey + 说话人 + 归一化文本`（空白折叠后才比较，**存进去的仍是原文**）：`scope` 必须进键（同一句话在另一个群学会的是另一条，可见性边界不同），说话人也必须进键（"他说他喜欢辣"和"她说她喜欢辣"不是一条）。命中已有条目时 `add` **返回那一条**（`id`/`ts`/原文都不动，只补上原来缺的 `refs`/`sensitive`）——调用方与模型都不会以为自己写失败了，要改内容仍然走 `modify`；`onebot_memory` 的写入报告里另给 `blocks.*.deduped`（模型同一批把同一句写进短期与长期时如实说"去重了 1 条"，而不是谎报 `add: 2`）。读回时会顺带折掉历史文件里的重复并**留一行日志**（不静默删数据）；索引按"先到的那条占键"整表重建（`modify` 可能把两条改成同一句话，增量维护会让键指向已经不存在的条目，于是下一次 `add` 又写出一个重复）。这条纪律不新鲜：master 的 `memory_store.py` 里 `add` 就是 `if item not in items`——当年它对、我们漏了。
- **检索层就是隔离的执行点**（`lib/memory/recall.js`，M17）：翻记录是最容易绕过隔离的动作——模型不必"记得"，它直接搜就行。所以每条命中都要过 `isVisible`，被挡的条数照实回在 `denied` 里（**不静默变空**）；`scope: "all"` 的越界检索在 `recallEscape: false` 时降级为当前可见范围并带一句 `note`（不静默改语义），在开启且 `recallEscapeNeedsApproval: true` 时**必须 `confirm: true`** 才给内容。落盘的真相是 `timeline/<linkId>/<yyyymmdd>.jsonl`（L1 原始层），`index.sqlite` 只是索引——删了能重建，`node:sqlite` 不可用时自动降级成内存倒排索引，两种模式检索结果一致。
- **中文检索要人工切 bigram**：FTS5 的 `unicode61` 分词器会把"今天天气不错"整段当成**一个** token（于是搜"今天"查不到它），`trigram` 又要求查询至少 3 个字符（"梗图"这类两字词查不到）。所以写入与查询**两侧都切滑动 bigram**（`今天天气` → `今天 天天 天气 气不 不错`），英文数字仍按整词小写——实测 SQLite 3.51.2 已编译 FTS5，这是可选路线里唯一能用的。
- **遗忘是降权不是删除**（`lib/memory/decay.js`，M18 的地基）：`strength = 0.4·提及次数 + 0.4·最近度(半衰期 14 天) + 0.2·重要度 − 0.3·被纠正次数`，低强度条目**默认不出现在检索里**但数据一个字节都没少（`includeWeak: true` 能翻出来，`onebot_timeline` 与 L1 原文也还在）。`impression` 与群文化这类提炼结果永不衰减。
- **主动回忆只交事实，不做判断**（`lib/memory/cues.js`，M18）：代码**不**判断"现在该提醒他了"——原设计里的规则化触发 + 指数退避定时器已经删掉，那种判断只会变成每二十分钟复读一遍的催命机器人。它只交两样东西：从人物档案里挑出**还没兑现的承诺**（带上"当时说大约什么时候""多久没动了""他上次露面是什么时候"），渲染成**陈述句**（`renderCues`，措辞里不出现"该提醒/必须/别忘了"），提不提、什么时候提由模型自己定；以及一个纯防骚扰的安全阀——**同一条承诺 24 小时内最多进一次 prompt**（`memory.reminders.windowHours`，`<storageDir>/reminders.json` 记冷却账本，重启后仍记得），**唤醒失败不算提过**（否则宿主抖一次就让这条承诺沉默一整天）。隔离在这一步**再生效一次**：某个群/私聊里答应的事，不会在另一个群被"想起来"。
- **转发保真与文本人话是两件事**（`lib/segments.js` + `lib/media.js`，M14）。下游收到的是**原封不动的段数组**（一个字节都不改，§7 铁律），而时间线/进 prompt 的 `text` 是 `describeSegments` 渲染的人话：`at` 换称呼、`reply` 带上被引原文、`image`/`file` 给出语义、`record` 尽量给转写。这条分工的原因是两者要求相反——保真是给下游适配器的，人话是给模型的，谁也别迁就谁。落地几条硬规矩：① `humanText()` **同步、不碰 I/O**，下载媒体是另一条 `#resolveMedia` 异步旁路（`entry.refs.media` 回填 + 重渲染文本），所以取图慢不会拖住转发；② 媒体字节落 `<storageDir>/media/blobs/<sha256>`（真相留在我们手里，上游 URL 会过期），同时登记宿主 `attachments` 换回 durable `attachmentId`（服务拿不到也照常跑）；③ 语音转写依次试 `fetch_ptt_text`（NapCat）与 `voice_msg_to_text`（LLOneBot），**都拿不到就写"[语音 12s]（我听不了语音，别猜内容）"**——宁可说听不了，也不猜内容；④ 给不出证据的地方不装作有：段找不到时 `onebot_media` 回"段不在手边"，不编造一个假 ref。
- **图片：两条路，都不猜**（`lib/vision.js` + `lib/hub.js`，M14-V）。看不见图就没有共同话题可言，但"看图"有两种完全不同的做法，所以两条都做、由 `vision.mode` 选：① **`segment`：把图作为内容段交给 agent**——`Pool.wake` 的 `content` 变成 `[{type:'text'}, {type:'image', attachment}]`，模型自己看（前提是路由模型 `inputModalities` 含 `image`，`vision.imageCapable()` 查不到就**降级成只用文本**并记一行日志，不静默丢图）；② **`describe`：hub 自己叫一次视觉模型**（`ctx.llm.stream`，**一次直接模型调用，不是新开 subagent 会话**——省开销也不往宿主里塞会话垃圾），把 `[图片：一只橘猫趴在窗台上。]` 写进 L1 文本与图片 ref，于是**任何模型都读得到**。三条自律：① **同一张图只花一次钱**——缓存键是字节的 sha256（`<storageDir>/vision/cache.json`），第二次直接命中，重启也还在；② **不猜内容**——描述 prompt 明写"看不清的地方就说看不清，不要猜"，模型一句话没说时 `text` 是 `null` 且带 `error`（宁可没描述，也不要编一段），超时就当没看见；③ **段保真不因看图而变**：`segment` 手段只影响**发给 agent 的内容段**，下游收到的仍是一字节不改的段数组；`describe` 手段只改渲染出来的 `text`，并且会顺手 `cards.patch(entry)` 把会话卡里那一行也改成带描述的版本（否则窗口是新的、卡是旧的，模型会读到两个版本）。**看图失败不影响转发**：整条旁路在 `#resolveMedia` 的 `.then` 里，出任何错只记日志。
- **管理动作面是两段式的**（`onebot_admin` + `lib/admin.js`）：群管理（踢人、禁言、全员禁言、设/撤管理员、退群、改名片、改群名、撤回、点赞、头衔、处理加好友/加群请求）这类**有副作用**的事，先说人话再做。人话 `op` 只从每个 op 的**字段白名单**里收集参数（其余字段一律忽略，免得把幻觉出来的参数透传出去）并翻成标准 action；**不带 `confirm` 只预演**——返回 `dryRun: true`、`willDo`（"在群 55555 禁言 10001 600 秒"这种人话）、`irreversible`，以及闸门结论 `gate { allowed, reason, note, known, cacheable }`，**一个字节都不下发**；`confirm: true` 才真发。它**不能绕过闸门**：权限判断只有 `hub.callAction` 一处（`lib/admin.js` 不做第二道闸门，两处判断必然漂移），所以预演说会被拦的操作，确认了也会被拦。`writeAllow` 与 `dangerAllow` 是**两条独立白名单**：`writeAllow: ['*']` 撑不开 danger 级（`set_group_kick` 仍被拦），danger 级也可以单独列进 `dangerAllow` 而不必同时写进 `writeAllow`。
- **人设是"会话私有分叉"，不是全局开关**（`lib/persona/store.js`，①）：预设库一份（`<storageDir>/persona/presets.json`），会话与预设的绑定另一份（`bindings.json`）。`/set_role` 改的不是共用预设，而是把当前预设**复制成 `@session/<sessionKey>` 的私有副本**再让这个群绑过去——只覆盖显式传的字段（`name`/`role`/`knowledges`），所以"在这个群多一句口癖"不会泄漏给共用同一预设的其他群。落盘内容永远是唯一权威（`m24027` 之后连"配置种子"这条岔路都删了）；`load()` 会丢弃指向已删预设的失效绑定。渲染降级有序：name+role → `你是 X，Y`；只有 name → `你是 X。`；只有 role → 只输出 role；都没有 → 空段（不硬凑一句"你是助手"）。
- **命令前缀是公共前缀，枢纽不"替下游决定"这条命令该由谁处理**（`lib/chat-commands.js`，②）：`/help` 这类命令**照样投给下游**，枢纽只是**额外**回一条，被动过手脚的只有"喂给模型"这一步（钩子上带 `silent: 'chat-command'`）——同一个账号不该对同一句话答两遍（枢纽答一次、人格 agent 再答一次）。**早期版本是"超管命令同步吞掉、一个字节都不转发"，那是错的**：下游完全可能也有 `/status`（NoneBot 生态里 `COMMAND_START` 默认就是 `/`），枢纽没有资格替下游判断这条命令不该送达；撞车就撞车，两个都触发，各自回答自己的那一部分。`!!` 因此从"逃生通道"改名"**让路前缀**"：它只压掉**枢纽那条回话**，消息一直在路上。判定同步（`classify`）、回话异步旁路（`run`）——转发主链路不能为了等一句回话而变异步。
- **配置 UI：一半在宿主（可写字段），一半必须自带（页面）**（`lib/index.js` 的 `markEditable` + `client.js`）。
  - **宿主侧：`volatile` 就是"这个字段可写"的开关。** `@deepseek-ai/dsh-settings` 只把标了 `volatile` 的字段投影给客户端（`volatileForm()`），标记方式是**遍历 schema 树、给每个叶子字段就地写 `meta.volatile`**——三件事都不能反着来：① 不给**对象节点或根节点**标（schemastery 的 volatile 同时改变取值语义，根节点标了会把整份配置包成一个 `.get()` 壳，`resolveConfig()` 一个字段都读不到；它的 `validateVolatileSchema` 也禁止 volatile 被 volatile 包住）；② 必须**就地改 `node.meta`**（`.volatile()`/`.extra()` 都走 `Schema(this)` 复制节点，标在副本上等于没标）；③ 遍历的"是不是节点"判据要认 **`typeof node === 'function'`**——schemastery 的 schema 节点是可调用对象，用 `typeof !== 'object'` 会一个节点都遍历不到。凭据另标 `role('secret')`，表单只收到"设过没设过"。
  - **客户端侧：页面必须自己注册，宿主不会替你生成。** `@deepseek-ai/dsh-settings` 的 README 写着「`autoGenerate` … for clients that build pages from the schema; **no shipped client does so yet**」；`ui-plugin-manager` 那边也只有当某个 `plugins.row.config` 注册者点名这一行时，行详情页才存在。**只标 volatile 而不自带页面，表现就是设置里安安静静什么都没有**（本插件真的这么错过一次）。所以 `client.js` 用模块加载器声明（`package.json` 的 `dsh.client` + `exports['./client']`，不经构建、不能有 ESM `export`），注册进 `settings.section` 得到左侧 **OneBot 枢纽** 一页，读值写值全走 `ctx.configForms`（`getSnapshot()` 的 `{status,value,user,secrets,revision,writable}` + `mutate(ops, expectedRevision)`），只拿主题 token 上色。
  - **保存后的落地方式也要自己接**：只改 volatile 字段的保存走 Loader 热更新（提交新值 + `loader/volatile-update`），**不重挂插件**，而本插件配置大多是"建时生效"的，所以 `apply()` 里监听这个事件、延后一拍调 `fiber.restart()` 把热更新转成正常重挂（拿不到重挂入口就记一条日志说明"要等下次重启"，绝不假装生效）。这个监听**注册在 `enabled` 判断之前**——否则用户在设置页把开关打开时，没有任何东西能把插件叫回来。
- **表情包在协议上就是一张图**（`lib/memes/store.js`，④）：`onebot_reply` 的 `memes` 段产出的是标准 `{type:'image', data:{file}}`——OneBot v11 **没有** meme 段，自己发明一个段类型下游只会当未知段扔掉。库里存的是字节（`memes/mN.<ext>`），索引 `memes/index.json` 的 `seq` 保证 id 跨进程单调；`collect` 按 sha256 去重；超 `maxCount`（默认 200）**自动淘汰**——淘汰序是"少用 → 久未用 → 建得早 → id 小"，只有**用过**的条目受 `recentShown` 保护（否则库收满一次就集体免疫，容量永远兑现不了）。清单文本里逐字写着"只能使用下面列出的 id，不要编造 id"，而**执行侧也真的会丢**不存在的 id 并回一句"这些表情包 id 不存在"——prompt 里的自律与代码里的硬边界是两件事，只有前者的话模型编一个 id 就会静默变成一条空回复。
- **一张图只读一次字节，做三件事**（`lib/hub.js` 的 `#enrichImages`，⑤⑥⑦）：邮件/消息里的图落地之后走同一条链——① `vision.describeImage` 写回人话文本（`vision.mode` 含 describe）；② **三道门之后**才 `anime.recognize` 出角色名并**并进同一句话**（`一只橘猫。角色识别: 猫猫`）：门①是看图结构化输出的「二次元：是/否」行（真实照片/截图/界面/文字图都算否，判否直接跳过识别；判定缺失宁可多问不漏判；`m30282` 定案），门②是置信度过滤（低于 `anime.minConfidence` 的候选不渲染），门③是没认出渲染**空串**（不再出 `[角色识别: 未能识别]`）且只显示 top-1；③ 纯表情消息的**表情包判定**（看图模型按结构化输出给的「表情包/图片 + 情绪词」，协议 `sub_type=1` 并进请求当强信号）写进描述与段渲染，给 agent 收录时当依据——**hub 不自动收**，收不收由 agent 调 `onebot_memes{action:'add'}` 判断。GIF 不额外引解码器：`lib/media/gif.js` 自己解析，取关键帧拼成长图再交给视觉模型。`#shrinkImage` 缩小只在 **PNG/GIF** 上做（PNG 解-缩-重编、GIF 转 sprite sheet），JPEG 返回 null——不为它引一个解码器。
- **生图的边界在"缺什么"和"画几张"**（`lib/vision/imagegen.js`，⑦）：没配置（`imageGen.enabled/model/baseUrl/apiKey` 任一缺）就返回 `ok:false` 并**逐项说清缺什么**，绝不发一张空图；出图后经上游真发出去（`base64://`）。每轮的硬上限 `imageGen.maxPerTurn`（默认 1）由 `claimImageQuota` 记账，超了回"本轮生图额度用完了（imageGen.maxPerTurn=1）；下一轮再画"——**明确失败好过静默变成一张图**，生图又慢又贵，模型不该把它当聊天用。
- **`lib/vision.js` 与 `lib/vision/` 是两个东西**：前者是**看图**（把图变描述/内容段），后者是**额外视觉能力**的目录（`anime.js` 识番、`imagegen.js` 生图）。同名共存是历史原因，功能上分属 M14-V 与 §26 的 ⑥⑦。

## 7. 保真铁律（实现依据）

这些不是风格问题，是**实测出来的协议约束**（方案文档 §19）：

1. **绝不写 `to_me` / `is_tome`**——下游适配器会自己重算（`bot.py:64-145`）。hub 在下发前调用 `stripDerivedFields()` 主动剥掉。
2. **必须实现 `get_msg`**——下游 `_check_reply` 遇到 `reply` 段会主动调它（`bot.py:22-61`），这是**适配器本体**的需求，不是下游插件的。`virtual-world.js` 用 hub 缓存的消息记录回答，缓存命中不到回 1404。
3. **`self_id` 必须是该下游链路自己的账号**——`_check_at_me` 用它比对 at 段，`_check_nickname` 用下游自己的 `bot.config.nickname`。
4. **at / reply 段原样保留**——下游自己会弹掉 at 段、删掉 reply 段并 `lstrip` 文本；hub 提前处理只会双重改写。
5. **空白与段序零改写**——下游命令解析对空白敏感（`message_builder.py:50-52` 记录了"双空格会让参数解析失败"）。`parseCq`/`renderCq` 保空白往返。
6. **`raw_message` 有就原样搬，没有再自己渲染**——实测适配器**不会**从段数组反推 `raw_message`。
7. **下游回复只用 `send_msg`**（`bot.py:148-190` 把 `user_id`/`group_id`/`message_type` 摊平进 params），所以 `get_msg`/`send_msg`/`get_login_info`/`get_group_member_list`/`get_status` 是最小必答集，且 **`echo` 必须原样回填**。

**防环**（`trace.js` 四道闸）：`loop:origin`（带本 hub `dsh_trace` 回流）→ `loop:hop`（`hop >= maxHop`）→ `echo:duplicate`（含 `message_id` 的重传去重）→ `echo:sent`（hub 出站账本，抓"换 id 的回声"）。判据用**出站账本**而不是纯内容比对，避免误杀用户连打两条相同消息。

**工具参数的 schema DSL**（DSH `@deepseek-ai/dsh-tools` 的 `assertSupportedJsonSchema` / `runSchemaCompiler`）：工具 `parameters` 不是随便什么 JSON Schema 都能写，**写错是在 `defineTool` 里抛 `JsonSchemaError`，整个插件 `apply` 挂掉**（设置页一直转圈、上下游都不连、插件行挂红标，而本地测试可能一路绿灯）。规则：

- 注解键 `description` / `title` / `default` / `examples` 到处可写（`description`/`title` 必须是字符串）；
- 对象节点**必须显式写 `additionalProperties: true|false`**（漏了就报 `must be explicitly true or false`）；
- `required` **只在对象属性节点上合法**，且只能是 `true` 标记——父级的 `required` 数组是宿主编译期生成的；数组 `items` 里、`oneOf` 分支里写了直接 `is not supported by the value schema DSL`；
- `oneOf` 不能同时声明 `type`，至少两项；标量节点可加 `enum`/`const`；`type` 只认 `string/number/integer/boolean/null/array/object/json`。

`test/stubs/dsh-tools.mjs` **照抄了这套校验**（`load-check` 挂载），`test/tool-schema.mjs` 又测了一遍门卫本身——所以写错 schema 在本地就会红。

**启动轨迹**：apply 每次装配都会往 `<storageDir>/startup.log` 追加阶段标记（`config:ready` / `hub:ready` / `mind:ready` / `links:connecting` / `tools:ready` / `apply:done`），抛异常时把 `stack` 也写进去。插件起不来（设置页转圈/链路不连）先看这个文件，它能直接告诉你死在哪一步；`persist: false` 时不写。

## 8. 验证（可复现）

### 8.1 纯逻辑冒烟（不需要网络、不需要 DSH）

```powershell
cd dsh-onebot-hub
node test/smoke-core.mjs
node test/patch-media.mjs
```

覆盖（`patch-media.mjs` 5 项单测 L1 原始层的**媒体回填**：append 那一刻 `mediaRefs` 就是 null（P9 的现场）、`patchMedia` 同时改内存行与落盘那份 jsonl、之后 `rawOf` 拿得到、未知 id 与关闭落盘都不抛）：CQ 码转义往返、空白保留、重签不改段序/`raw_message`/`sender`、剥 `to_me`/`is_tome`、`segmentsOf` 兼容字符串、`eventKind`/`sessionKey`/`conversationKey`、信封 `makeResult`/`makeError`、四道防环闸（含"不误杀用户重复发言"与"自送账本判回声"）、转发镜像判定与"会话卡/最近窗口里一句话只出现一次"（真机事故 #3）、以及能力面的纯逻辑（分级三分法、敏感只读、retcode 中文映射、TTL 三档、缓存键与命中率、注册表"1404 不下不支持结论"、统一返回形状、**回下游的协议信封 `toWireResponse` 只含 `status`/`retcode`/`data`/`echo` 且 `async` 不被改写**、缓存与注册表的序列化往返（过期条目丢弃、`ageMs` 按绝对时间算、`reset` 返回条数））、管理动作面（op→action 映射与只收集白名单字段、`required ⊆ fields`、`describe` 的中文措辞、缺参数/取值非法/未知 op 的错误文案）、落盘底座（`JsonStore` 原子写往返、坏文件改名 `.bad` 后兜底、`dir: ''` 即关闭、`schedule` 防抖合并同名待写、`safeName` 把 `up:listen:…` 这类键折成安全文件名、**中文键逐字转义**（以前所有中文话题会一起塌成同一个 `_.json`，读谁都是最后写的那个））、记忆写入（`modify` 先于 `add`、越界序号报"当前 N 条"、未知字段不静默、模型声明 `visibility` 不生效）、档案层（`noteName` 同名同 scope 只更新时间、`noteGroupCard` 让 `nameIn` 回群名片、`upsertPerson` 改不了 `names`/`groups`、`closeness` 夹到 ±5、facts 按 `text` 去重、`touchSession` 同 worldKey 只一条、`enabled === false` 时仍能读写）、检索分词（中文滑动 bigram 让"天气"搜得到"今天天气不错"、英文数字整词小写、标点即分隔）与衰减（新的比旧的高、旧的被判"弱"、弱记忆只降检索权重而不是被删）、主动回忆（只挑"还没兑现"的承诺且过一遍隔离、渲染成陈述句而不出现"该提醒/必须/别忘了"这类命令、"已兑现"与别会话的承诺都不算、24 小时安全阀内不再进 prompt 而满 24 小时可以、`windowMs: 0` 是"每次都提"而不是"永远不提"、账本有上限）、段语义化（@ 换称呼与 @全体、引用带原文或诚实说"内容不在手边"、图片/语音/文件/表情/卡片/合并转发的渲染、未知段不炸、`notice` 翻成人话）、字节嗅探（PNG/JPEG/AMR 按 magic 认类型，认不出来就是 `application/octet-stream`）、媒体落地（内联字节写成自己的 blob 并登记宿主 `attachments`、`resolveEvent` 不改写段数组、`detach` 后不再登记、`maxBytes` 超限只记元信息、`keepBytes: false` 不存副本、语音转写两个扩展都试且都失败时诚实说"我听不了"）、回合配对（谁能开回合/谁算下游说话/中继镜像不算 hub 发言、新消息提前封口上一条、窗口到期惰性封口、挂不上触发的动作进 `unsolicited`、hub 说话不算下游响应、响应者按链路去重与 `latencyMs` 取首条、统计与保留上限、只落封口的回合）、用法学习（前缀只在**被响应过**的触发里统计、`splitCommand` 拆前缀与命令名、`candidateFromTurn` 认命令/@/回复/关键词四种形状、`capabilityId` 归一化大小写、观测到阈值才升 `active`、静态清单并入后 `source: 'both'` 且**观测到的参数不被覆盖**、连续未复现先 `stale` 再 `forgotten`、agent `upsert` 建 `manual` 条目、`toJSON`/`load` 往返、`renderCapabilities` 用学到的真实前缀而不是硬编码 `/`）、代码静态面（`langOf` 认后缀、字面量提取、`on_command` 的别名与 `COMMAND_START` 前缀、`on_keyword`/`on_regex` 的形状、拼出来的命令名不进表而进 `skipped`、`on_message` 只记"存在"、AST 的 JSON 面坏输出返回 `null` 好让调用方退回正则、目录遍历只认源码后缀且跳过依赖目录与到量即停）、试运行探针（精确命中/别名/句首命令的分数、带前缀的用法不吃没前缀的说法、关键词包含、正则捕获组当参数、坏正则不炸、缺 @ 或缺回复只算"像"、`message` 型最低分、状态折扣（candidate 0.64 < 阈值、stale 0.4 不够说"会触发"）、空预测的措辞与"不发送"）、记忆条目落盘（改动只排队不逐次落盘、重启后 id/时间/来源消息/可见性都读得回、`modify` 与 `remove` 也落盘、没有 `id`/`text` 的坏行跳过而好行照读、不接存储即纯内存且 `stats.file` 为 `null`）、记忆去重（同 `kind`/`scope`/`worldKey`/说话人/文本只留一条，空白折叠后才比较、原文照存；换群或换说话人是**另外的条**；空文本不参与合并；`{dedupe: false}` 仍能刻意造重复；读回时折掉历史重复并留一行日志而不静默删数据；`modify`/`remove`/`clear` 之后索引不会指向已经不存在的条目，也就不会"删了又加出重复"；模型把同一句同时写进短期与长期时报告是 `deduped: 1` 而不是 `add: 2`）、曾用名（排除当前名、同 scope 优先、反查时当前名排在曾用名前、没有档案不乱认）、话题关联（引用话题里的消息才接线、补 `worldKeys`/`members` 且不冲掉已有标题、没有证据就返回 `null`）、会话卡落盘（消息一来就地更新而**转发镜像/重复条目/元事件都不计数**、`maxLines` 截断、写盘走防抖排队、`flush` 后新实例读得回且 `digestFor` 标 `resumed: true`、坏文件跳过、关存储时退化成纯内存）、成员名解析（`atTargets` 剔掉自己/@全体/非数字、认识的与没被提到的都不问、一条消息最多问几个、冷却期内跳过并计数、冷却账本落盘后新实例不重问、实现端"不支持"就停机并丢掉队列、"查无此人"只是失败不算不支持、关掉开关一个请求都不发）、看图（模式归一四档、没有 llm 不算可用、`imageCapable` 按 provider/model 记忆而换模型旧结论作废、描述按字节 sha256 缓存所以同一张图只问一次、带 durable `attachment` 就不重复登记、`segmentParts` 只挑图片并按 attachmentId 去重、描述渲染优先于上游 summary 且保留空白、`storage.flush()` 后新实例仍命中缓存、`mode: 'off'` 既不看不给内容段、无 llm 回"未接入"、只收文本的模型 `imageCapable() === false`、模型一句话没说时回错误而不是编一句）、下游心跳（只给 `implementation` 型链路发、`meta_event`/`self_id`/`interval`/`status` 都对、`intervalMs: 0` 一个字节不发、`stopHeartbeat`/`close` 之后都不再发）。预期 **55/55 通过**（输出 `{"passed":55,"failed":0}`）。

### 8.2 端到端验收（真下游 + 伪上游）

准备一个真下游：`D:\DSH-workspace\DSH-QQ\test` 是一个 NoneBot 2.5.0 项目（`bot.py` 注册 OneBot V11 适配器、加载 `src/plugins/hub_probe.py` 探针插件），监听 `127.0.0.1:8080`，反向 WS 路由 `/onebot/v11/ws`。

```powershell
# 终端 1：启动下游
cd D:\DSH-workspace\DSH-QQ\test
.\.venv\Scripts\python.exe bot.py

# 终端 2：跑验收（脚本自己起伪上游实现端 ws://127.0.0.1:8798）
cd D:\DSH-workspace\DSH-QQ\dsh-onebot-hub
node test/hub-e2e.mjs
```

脚本断言 19 项，结果同时写入 `e2e-report.json`：

| # | 断言 | 依据 |
| --- | --- | --- |
| A | 下发帧**不含** `to_me`/`is_tome`；段序与空白零改写；`sender` 全字段保真；`self_id` 重签为下游账号；`raw_message` 原样 | §19.2 |
| B | 下游 `on_command` 真被触发，且下游重算出 `to_me: true` | §19.2 |
| C | 下游回复走 `send_msg`（不是 `send_group_msg`）并被转发回上游 | §19.3 |
| D | 下游 `_check_reply` 主动调 `get_msg`，hub 真答；带 `reply` 的消息仍能触发命令 | §19.2 |
| E | `dsh_trace` 扩展字段被下游原样保留；下游收到的 `raw_message` 非空 | §19.1 |
| F | 回流内容被自送闸丢弃（`guard.stats.droppedSent >= 1`） | §19.4 |
| G | `onebot_invoke(event)` 注入的事件真能触发下游并回程；`onebot_invoke(action)` 对 bot-app 型链路**快速拒绝**而不是挂到超时 | 本实现 |
| H | **§18.4-1**：需要 `SUPERUSER` 的下游命令，经真事件透传后**真的被执行**（下游用真 `user_id` 判权限） | §18.2 |

实测结果：**19/19 通过**（连跑多次结果一致）。报告见 `e2e-report.json`。

### 8.3 M15 最小闭环验收（不需要网络、不需要 DSH）

```powershell
cd dsh-onebot-hub
node test/m15-e2e.mjs
```

用**真实的** `Hub` + `Mind` + `MemoryStore` + `AgentPool`，只把两端换成假的（假上游 `hub.upstream`、假宿主 `agents`，agent 的 `whenIdle` 里调用 `onebot_reply`），因此整条链路——批量窗口 → 上下文装配 → 唤醒 → 回复候选 → `send_msg` 出站 → 时间线记账——都是真代码。断言 **171 项**，其中能力面一段（`scenarioCapability`）覆盖：只读真答与 `source: upstream`、TTL 缓存命中后不再打上游、`refresh` 强制实时、消息类不缓存、write/danger/凭证三类默认拒绝且**一个字节都不发上游**、白名单精确到 action 且撑不开 danger、`dangerAllow`/`exposeSensitive` 显式放行、不支持结论短路与 `refresh` 重试、上游断线的 `1201`、探测去重（同连接一次 / `connects` 变化才重探）、快照内容；下游方向一段（`scenarioCapabilityDownstream`，起一个本地伪 `bot-app` 下游真拨号）覆盖：只读真答且回给下游的是**协议信封**（`echo` 原样、键恰为四个）、下游问过的 agent 再问直接吃缓存（**两侧共享一份缓存**）、`get_msg`（ttl=0）每次都问上游并在实现端答不了时**回退虚拟世界**、敏感只读拒绝且**不回退**、上游断线时缓存作答而没缓存的回 `1201`、时间线里 `cache`/`denied`/`offline` 都带 `capabilitySource: downstream`、`capability.downstreamReads: false` 时完全不碰上游；管理动作一段（`scenarioAdminGate`，真 Hub + 假上游账本）覆盖：预演说会被拦且**一个字节都没发**、danger 默认拒绝（`1403`/`source: policy`）、`writeAllow` 精确到 action 后真发到上游且时间线留痕（`capabilitySource: 'agent:admin'`）、`writeAllow: ['*']` 撑不开 danger、`dangerAllow` 单独列上就放行；能力落盘一段（`scenarioCapabilityPersistence`，两个真 Hub 共用同一个临时 `storageDir`，等于"重启一次"）覆盖：结论与缓存落成 `capabilities/<linkId>.json`、新进程读回（`storageMeta.loaded/registryEntries/cacheEntries`、`unsupported` 保留、缓存值读得回）、重启后 `unsupported` 走 `source: registry` 短路且缓存命中 `source: cache`（**一个请求都没发**）、`storageDir: ''` 即整个关闭；媒体与段语义化一段（`scenarioMedia`，起一个真 `bot-app` 下游 + 临时 `storageDir` + 假上游转写）覆盖：**转发保真**（下游收到的 `message` 里图片/语音的 `file` 与原来逐字相同）、**文本人话**（`@称呼`、`[图片]（已存为 hub-media:…）`、`[语音 3s]“转写文本”`、`[表情：惊讶]`、`↩回复「小明：我发了个图」`）、durable ref（`<dir>/media/blobs` 有字节、索引 jsonl 落到 `<dir>/media/<linkId>/<yyyymmdd>.jsonl`、宿主 `attachments.saveImage` 收到真字节并回 `attachmentId`）、`stats.blobs/attached/transcribed`、以及 `media.enabled: false` 时**只做文本语义化、不落地**（段照旧转发）；回合配对一段（`scenarioTurns`，起一个真 `bot-app` 下游 + 临时 `storageDir` + 250ms 窗口）覆盖：下游的 `send_msg` 归到触发它的那条消息上（`responders: ['down:30001000']`、`latencyMs` 是数字）、新消息把上一条封成 `superseded` 且它的响应仍归它、挂不上触发的下游动作进 `unsolicited` 而不硬塞给最近那条、没人响应的回合 `silent: true` 且 `latencyMs: null`、hub 自己发言记 `hubSpoke` 而中继镜像（带 `refs.fromLink`）不算、`stats`（responsive/silent/avgLatencyMs/responders）与 `onlyResponsive`/`sessionKey` 筛选、封口回合落 `turns/<linkId>.jsonl` 且一行一条、`clear()` 只清内存不动文件；用法学习一段（`scenarioLearn`，真 `bot-app` 下游 + 150ms 窗口 + `learn.threshold: 3`）覆盖：开局表是空的（不编造）、一次响应只到 `candidate`、同一命令响应三次 → `active` 且 `confidence === 3` 与三条证据 message_id、L3 注入里拿到命令名/真实前缀 `/`/参数形态 `10`、落盘进 `capabilities/<linkId>.json` 的 `commands`（含 `prefixCounts: [['/', 3]]` 与 `evidence.observations === 3`）、已知用法没人响应只记一次未复现而不减证据、没人响应的闲聊既不建条目也不算 miss、`mergeCode` 并入后 `source: 'both'`、`flushStorage()` 后新建 Hub 能读回（`storageMeta.commands === 1`）；会话卡落盘一段（`scenarioCards`，两个真 Hub 共用同一个临时 `storageDir`）覆盖：消息一来就地更新且转发镜像/元事件都不计数、落成 `cards/<safeName(sessionKey)>.json` 且坏文件不废整份目录、新进程读回（`cards.stats.loaded`、`skipped`）而内存环确实为空、`Mind.snapshot` 真的用了它（卡头写"重启前留下的那一份"、末尾说明"从磁盘读回来"）、`storageDir: ''` 时退化成纯内存但仍可用；成员名解析一段（`scenarioMembers`，真 Hub + 假上游转成员资料）覆盖：@ 到没名字的人真的去问一次 `get_group_member_info`（**只问缺的那个**）、问回来的群名片写进档案、下一句渲染成人话时已经叫得出名字**且不再打上游**、问过的（哪怕没问出名字）进冷却、实现端回"未知 action"只问一次就停机、`members.enabled: false` 时一个请求都不发；看图一段（`scenarioVision`，真 Hub + 假上游 + 假 `attachments`/假 `llm.stream`，图片走内联 base64 字节、不碰网络）覆盖：图片描述写回 L1 文本（`[图片：一只橘猫趴在窗台上。]`）与图片 ref、会话卡里那一行同步被 `patch` 成带描述的版本（不然窗口新、卡旧）、同一张图第二次不再问模型（`streams` 不涨而 `cached` 涨）、`segment` 手段给得出内容段（**只挑图片**）而纯语音时不给、路由模型不支持图片输入时降级回纯文本、`vision.mode: 'off'` 时既不问模型也只留 `[图片]` 占位：

| 组 | 断言 |
| --- | --- |
| 出站形态 | 会话键解析（群/私聊/非法）、`send_msg` 参数按会话摊平且 `reply` 段在首位、候选后写覆盖先写、空文本被忽略、摘要长度上限 |
| 唤醒与静默 | **休眠/激活状态机**：`assist` 休眠时普通群消息只记录（进窗口）**不**唤醒、窗口到期也不唤醒；被 `@` 立刻唤醒并进激活；激活期窗口到期再唤醒一次；**连续 2 轮没开口**或**激活空转超过 `awakeMs`** 回休眠，之后再被叫到能重新进激活；`active` 休眠时**不**因普通消息唤醒，到 `activeTickMs` 节拍且窗口里有新消息才唤醒一次（`tick:active`），没有新消息则不动，且不因节拍反复唤醒；**私聊每条都算被叫到**；无候选**不凭空发言**；**被叫到时"下游已应答"不许挡**（真机事故 #10：休眠窗口的旧 `openedAt` 曾把会话永久静默），非被叫到才看静默闸、且回看只看最近一个 `batchMs`（十分钟前的下游应答不压 `tick:active`、刚发生的压得住）、有 @ 的那一批 `flush` 也不被静默；旧应答不永久静默（按 `openedAt` 判定）；**"在叫我"的材料是实时的**（真机事故 #11：配置没写 `upstreamSelfId` 时用学到的账号兜底、昵称是一组且含真昵称、at 段认 `qq`/`user_id`、`@all` 不算）；被归档的会话唤醒前先 `unarchive`；`unarchive` 抛错不挡唤醒；**会话级 `onebot_reply` 的候选跨轮存活**（同一个会话第二次唤醒仍发工具内容，而不是退化成 assistant 收尾旁白） |
| 上下文 | 含【会话卡】【来源】（身份条目自 `m16530` 起不再由代码产出，只可能来自存量/导入）；**不含** `dsh_trace` 等下游内部字段；窗口按说话人标"我"；**转发镜像不重复注入**（同一条消息的 `upstream-in` / `downstream-out` 两个视角在 prompt 里只算一条，会话卡里出现一次、窗口里出现一次） |
| 记忆隔离 | `strict` 跨会话一律不可见；`scoped` 身份可见、他人群里的私事与私聊不可见；`balanced` 同批人 shareable 可见、private 仍不可见；跨群引用**不带来源**（prompt 里不出现别的群号）；审计账本记下放行与拦截原因；写入全量（scope/visibility 只是标记，不丢条目） |
| 池 | 超出 `maxActive` 按 LRU 回收；空闲回收；宿主缺位时给出可诊断错误而不是静默失败 |
| 下游只读（M13-①） | 只读请求先问真实现端（响应只含 `status`/`retcode`/`data`/`echo`）、agent 与其**共享缓存**、`get_msg` 不缓存且答不了时回退虚拟世界、敏感只读拒绝**不回退**、上游断线走缓存/`1201`、账本留痕、`downstreamReads:false` 即完全本地 |
| 管理动作（M13-②） | 预演不下发任何字节并给出 `willDo`/`irreversible`/闸门结论、danger 默认拒绝且未碰上游、`writeAllow` 精确放行后真发、`writeAllow:['*']` 撑不开 danger、`dangerAllow` 单独列上即放行 |
| 能力落盘（M13-③） | 实测结论与只读缓存写成 `capabilities/<linkId>.json`、新 Hub 读回后 `unsupported` 直接短路且缓存命中（一个请求都不发）、`storageDir:''` 即关闭 |
| 档案层（M16） | 观测写档案（名字/群名片/角色/会话活跃时间由代码记下）、能力调用的观测结果也进档案（群名/人数/群主/公告/活跃人物**只能**从这条路进来）、人物卡与短期/长期分块进 prompt 且序号与写入侧同一份列表、私聊学到的事实不在群上下文出现、**曾用名进人物卡（"也曾叫过：小明"）且按当前名优先反查**、**话题关联只认引用了话题内消息的那一条（光是"话题像"不接）**、`persons/<userId>.json` 落盘后新进程读得回、`storageDir:''` 时观测仍可用（只是不落盘） |
| 聊天记录检索（M17） | 中文两字词搜得到四字句、别群的记录被挡下且 `denied` 报数、私聊里的话群视角翻不出来而私聊视角看得见、按人分组/按段类型（`image`）/按人/`limit`+`total`/`openOnly` 多种问法、`scope:'all'` 默认降级并带 `note`、要求审批时无 `confirm` 一条不给而确认后翻得到别群、L1 落 `timeline/<linkId>/<yyyymmdd>.jsonl` 且删掉 `index.sqlite` 后重开结果一致、淡忘的旧事默认不出现但 `includeWeak` 还取得到原文 |
| 主动回忆（M18） | 未兑现承诺带时间与"他上次露面"渲染成陈述句、`cues` 段进 prompt、冷却期内**这一段为空**（人物卡的常驻承诺不受冷却影响）、满 24 小时可以再来、别的群/私聊里答应的事不会跑到这个群（私聊视角看得见自己的）、**唤醒失败不算提过**（`ok:false` 时冷却账本不落、`injected` 为 0）、`<storageDir>/reminders.json` 重启后仍记得、`reminders.enabled: false` 即"每次都提" |
| 记忆落盘（§24.10） | 改动只排进防抖队列（`storage.stats.pending >= 1`，不逐次落盘）、flush 后新 `MemoryStore` 读回原条数且 **id 对得上**（否则模型没法 `modify` 昨天那条）、`ts`/`kind`/`actor`/`refs`/`sensitive` 原样留住、`modify` 与 `remove` 也落盘、手写一份含 `{nope:true}` 的 `memory/store.json` 只读回好行、`new MemoryStore({})` 的 `persistent:false`/`file:null` 且纯内存仍可用、**同一个人的身份条目连唤醒两轮仍只有一条**（观测写入每轮都会重喂一遍，去重后记在 `stats.deduped` 上）、模型把同一句同时写进短期与长期时报告里是 `deduped: 1` 而非 `add: 2` |
| 媒体与段语义化（M14） | 下游收到的段数组逐字保真（图片/语音的 `file` 原样）、时间线里是同一条消息的**人话**（@换称呼、引用带原文、`[图片]（已存为 hub-media:…）`、语音带转写、表情有名字）、字节落 `<storageDir>/media/blobs` 且索引落 `<storageDir>/media/<linkId>/<yyyymmdd>.jsonl`、宿主 `attachments` 拿到真字节（`attachmentId`）、语音转写走实现端扩展、`media.enabled: false` 时不落地但转发照旧 |
| 回合配对（M6） | 下游 `send_msg` 归到触发它的那条消息（响应者/延迟）、新消息提前封口上一条且响应不错配、挂不上触发的动作进 `unsolicited`、没人响应的回合 `silent`、hub 自己说话算 `hubSpoke` 而中继镜像不算、统计与筛选、封口回合落 `turns/<linkId>.jsonl` |
| 用法学习（M7-①②③） | 开局空表不编造、一次响应只到 `candidate`、同一命令响应三次 → `active` 且 `confidence === 3`、L3 注入拿到命令名/真实前缀/参数形态/证据量、落盘进 `capabilities/<linkId>.json` 的 `commands`（含 `prefixCounts`）、已知用法没人响应只记一次未复现而不减证据、没人响应的闲聊既不建条目也不算 miss、静态清单并入后 `source: 'both'`、重启后从磁盘恢复不用重新学；**试运行探针的预测与真实一致**（预测"会触发"的那句真发出去下游真答了、预测"看不出"的那句真沉默，且两次预测本身 `sent: false`） |
| 会话卡落盘（§24.10） | 消息一来就地更新（转发镜像/重复条目/元事件都不计数、`maxLines` 截断）、落成 `cards/<safeName(sessionKey)>.json`、新进程读得回而**内存环确实是空的**、`Mind.snapshot` 退回落盘那份并标注"重启前留下的那一份/从磁盘读回来"、坏文件跳过不废整份目录、`storageDir: ''` 时退化成纯内存但仍可用 |
| 成员名解析（§23.6） | @ 到"这群里还没名字"的人才去问一次 `get_group_member_info`（认识的、自己、@全体、没被提到的都不问）、问回来写进档案且下一句就叫得出名字、问过就冷却（失败也记账、落盘、重启不重问）、实现端"不支持"只问一次就停机、`members.enabled: false` 时一个请求都不发、不改写已经渲染好的那条消息 |
| 看图（§23.6 / M14-V） | `describe`：描述写进 L1 文本与会话卡那一行、按字节 sha256 缓存所以同一张图只问一次、模型不说话时留 `error` 不编内容、`mode: 'off'` 完全不看；`segment`：把图片作为内容段交给 agent、只挑图片、路由模型不支持图片输入就降级回纯文本；看图全程在异步旁路，失败不挡转发、**识番与看图并进同一条人话**（`一只橘猫。角色识别: 猫猫`，不是两条消息） |
| 人设 / 表情包 / 命令（§26 ①②④） | 超管命令枢纽**自己回一条**（首段 `reply` 指向原消息），但**不吞消息**：同一条命令**照样投给下游**（测试里挂了真下游链路，断言它确实收到 `/help`——下游有同名命令就两个都触发）；唯一被静音的是**模型**（钩子上带 `silent: 'chat-command'`，同一个账号不该对同一句话答两遍）；非超管 / `!!` 前缀 / 未知命令**都不回话**（照常当普通消息走，`stats.denied`/`stats.bypassed` 各自记账）；`/set_role` **只落本群**（`group:55555` 的渲染变了、`persona.render('group:66666')` 不变、两者的 `boundName` 不同）；表情包**只有 agent 的 add 才入库**（群里单发一张不入库、缺 `brief` 拒绝、`savedBy:'agent'`、老条目载入即清但 seq 保留）、`renderForPrompt()` 含真实 id 与"不要编造 id"；被 @ 走完一轮后 `stats.lastTurn` 的 `{ok, hadReply, spokeFrom:'tool'}` 都对 |

新增能力的单元测试（都在 `test/` 下，`node test/<name>.mjs` 即可，不需要网络与 DSH）：

| 脚本 | 断言 | 覆盖 |
| --- | --- | --- |
| `test/persona.mjs` | 14 | `normalizePreset` 的兜底与字段清洗、`default` 不允许删、隐藏预设不出现在 `list()`、绑定落盘后新实例读得回、**`setRole` 是会话私有分叉**（共用同一预设的另一个群不受影响）、失效绑定在 `load()` 时被丢弃、`render` 的四级降级 |
| `test/memes.mjs` | 15 | `normalizeKeywords` 的全部拆分方式与截断去重、`describeMeme` 四种形状、`collect` 落盘字节一致 + id 跨进程单调 + 按 sha256 去重、`renderForPrompt` 空库/全列/"不要编造 id"/最近使用强制入列、`noteUse` 持久化、`rotate` 的淘汰序与**最近用过的不淘汰**、`remove`、`matchByKeywords`、`storage: null` 降级、坏索引不崩且 `seq` 续上 |
| `test/chat-commands.mjs` | 31 | 前缀与 `!!` 让路前缀、超管闸门（空 `superUsers` 时**整条链沉默**）、未知命令不拦、各命令的实际效果（`/status` `/presets` `/set_role` `/memes`…）、`run()` 的 `{ok, reply}` 形状与失败回执（`reason: 'error'`）、回复长度上限、`/perm`（无参走 `describe`、带预设名走 `setPreset`、中文别名 `/权限`、**会话键原样交给权限服务**）、`/model` 与 `/vmodel`（无参列清单并 `→` 标当前、`provider/model`、编号、`default` 清回、中文别名、识图与聊天互不影响、编号越界说"共几个"、认不出的写法只报错不写任何东西、宿主没 llm 通道时如实说）、**前缀可配**（每条 `usage` 都不带前缀、`usageLine(spec,'/')`/`(spec,'!!')` 拼得对；把前缀配成 `!` 后 `/help` 与 `/model` 的回话里全是 `!`、`/status` 不再是命令、让路前缀也能配成别的） |
| `test/models.mjs` | 11 | 会话级模型选择（`lib/models.js`）：参数解析三写法与 `a/b/c` 报错、清单摊平编号连续、渲染分组与 `→` 标当前与每组截断与整段截断、`SessionModels` 按会话隔离与"两类都清掉就不占行"、空会话键/未知类型不许静默、`JsonStore` 落盘往返（等于重启一次）与坏文件改名 `.bad`、注入时钟记 `at` |
| `test/media-gif.mjs` | 17 | 自写 PNG 编解码（5 种 filter、`crc32` 标准向量）、自写 GIF 解析（disposal 0-3、透明索引、**交错**、NETSCAPE 循环、真实 LZW 码长增长与清空码）、`keyFrames` 三条判据、`spriteSheet` 宽度与 gap；并用仓库 `test/.venv` 的 **Pillow 12.3.0** 交叉验证（渐变 PNG 逐字节 0 处不符、256 色噪声 GIF 逐像素 0 处不符） |
| `test/anime.mjs` | 28 | 后端归一化（`off` 即停机）、AnimeTrace 与自建接口两种返回形状、置信度与 NSFW 阈值过滤、`maxCharacters` 截断、缓存命中（同字节 sha256 只问一次）、超时与坏响应不抛、拿不到字节时**不编角色名**；**模型名取自 `id` 而不是展示名 `name`**（`/v1/model/list` 的项形如 `{id:'animetrace-yuri-4.2', name:'AnimeTrace Yuri 4.2', enabled:true, default:true}`，把展示名发出去会吃 500「未找到选择的模型」；没有 `default` 时退到第一个 `enabled`）、**服务端原话要出现在错误串里**（限流的"请求过于频繁"、模型列表 500 的"未找到选择的模型"）、**作品名一起认**（真机形状 `data[{box, box_id, not_confident, character:[{work, character}]}]` → `[角色识别: 名字（作品）]`，作品名**一个字都不截**；没带 `work` 就只写名字；缓存里也带 `work`，**老缓存没有这个键照样读**、不失效不重问）、**`not_confident: true` 的整框不采纳**（公共 API 不给数字分，这个布尔就是它的"我拿不准"；全框都拿不准 → **空串**（`m30282` 定案：没认出就不渲染，不再出"未能识别"）且 `error` 为空——"没认出"不是"问不到"；混合时只留正常那框）、**置信度降序后取 top-1**（`maxCharacters` 默认 1） |
| `test/imagegen.mjs` | 20 | 尺寸解析与 `maxSize` 上限、未配置时逐项说缺什么、后端报错原样带回、超时、返回的字节与 `mediaType`、`watermark` 参数、`reference` 图透传（字节 → `body.image` 是 data URI）、**给了参考图却拿不出字节（URL/路径字符串）→ 明确失败且一个请求都不发**（绝不静默退化成文生图） |
| `test/policy-modes.mjs` | 18 | **策略模式的真行为**（每个预设说出口的每句话都要能验）：纯函数面——`bridge` 的 `*` 真的是 `both`（不是悄悄退化成 relay）、`shadow` 的 `readonly` 打开且配置写 `false` **关不掉**、任何预设都能用 `readonly:true` 打开只读、`describePolicy` 报出 `readonly` 且不再有那两个从来不是配置项的 `captureAll`/`deliverToSelf`；端到端（真 ws 假上游 + 假下游）——`bridge` 下游 `send_msg` **既**真发上游（真 `message_id` 回填）**又**广播给其它下游（应答带 `mirrored:1`/`mirroredTotal:1`，来源链路不重复收）；`drop` 上游零字节、回成功空壳且**连虚拟 `message_id` 都不给**（与 `capture` 的对照就在这个句柄上）、timeline 仍记一笔 `decision:drop`；`shadow` 只读——事件照旧广播给下游、观测计数照记但不叫模型（`reason:'readonly'`、`readonly` 计数 +1）、`deliver()` 最后一闸直接放弃（上游零字节）、命中命令**不代替作答**但命令消息照旧转发下游、且**不是**被当成"已答"静默（`silent` 为 `null`）；对照组 `relay` 同一条命令真的回话 + 模型被 `chat-command` 静默 |
| `test/load-check.mjs` | 69 | 真 `lib/index.js` + 假 ctx 的装配（`node --import ./test/register-stubs.mjs test/load-check.mjs`）。**`test/stubs/dsh-tools.mjs` 挂载的是宿主那套真校验**，所以每个工具的参数 schema 在这里就过一遍 DSL（见 §7「工具参数的 schema DSL」）：28 个工具都注册得上且参数形状正确（`onebot_invoke` 必须暴露 `user_id`，说明里要写清"换账号就是换结果"）、`onebot_reply` 空内容/编造 id 的报错文案、`onebot_memes` 与 `onebot_imagegen` 的"缺什么说什么"、`claimImageQuota` 的每轮硬上限（`limit=0` 当 1）、`ChatCommands` 没配超管时**一个消息都不吞**、disposer 全释放后唤醒退化而不崩、**会话级模型选择已装配**（`hub.models` 是 `SessionModels`、默认配置下 `hub.vision.provider/model` 是空即系统默认模型、`set`/`visionFor` 按会话隔离、命令表里有 `model`/`vmodel`）、**`/perm` 改到的是本次激活那个会话**（`m33779` 真机 bug：假 `sessions.get()` **只认带 `.a<时间戳>` 后缀的 id**、问无后缀 id 一律 null——修好之后命令仍要成功，且断言它**一次都没问过那个无后缀 id**；同时钉住"没唤醒过的会话 `ensureAgent` 建起来也改得到"、"认不出的预设名只列可选项不瞎设"、回话里必须写出"只对这一次激活有效"）、**自建 agent 会加入 Agent 预设**（宿主在 `system-prompt/assemble` 上有不变量：没加入任何预设的 agent 一喊模型就判失败，表现是"唤醒了但不开口"；断言 `create` 的 `meta.agentPreset` 与 setup 里那次 `agentPresets.mount` 都到位）、**写句柄被占时的兜底**（`resume` 抛 `already owned by an active write handle` 时改用「原 id + `.r<时间戳>`」另起一个会话照常回话，并记进 `host.lastFork`；**别的错误照旧抛出，不许吞**）、**设置页可编辑面**（配置字段带 `volatile`、凭据带 `secret`、对象节点不带）、**设置页文字对账**（拿真 schema 的**每一个叶子字段**（124 个）去比 `lib/client.js` 的 `FIELD_TEXT`：少一条、多一条 schema 里不存在的键、或者哪条没写中文，都直接红）、**多下游目标解析**（`normalizeTargets` 四种类型与别名、统一地址写法 `host:port/path`（scheme 可省、按类型补）、保留 `enabled:false`、同 `selfId` 的 id 去重成 `#2`、每种目标自己的 `reconnectInterval`、缺地址/缺端口/拨号型缺 selfId/坏 JSON/非数组全部不抛且不静默编造）、**下游接入端不再挂宿主 webServer**（`Config.dict.downstreamPath` 已删、解析后的配置里没有它、不再往宿主注册下游 upgrade 路由）、**`clientModules` 体检**（拿不到服务时不编、拿得到时报出浏览器半侧的路径与行）、**浏览器自诊断通道**（上报路由是精确路径且只此一条、监听 `webserver/index-inject` 往表里 push 一条 head 内联脚本、脚本不含 `</script`、收报归一化与计数、无 `webServer`/无 `register` 时如实报不可用）、**两项刻意的"没有默认值"**（`Config.dict.upstreamListen` / `downstreamTargets` 的 `meta.default` 是 `undefined`，而对照组 `upstreamUrl`/`preset` 仍带默认值；`resolveConfig({})` 兜底成 `upstreamListen: null` + `downstreamTargets: []`；`normalizeTargets('')` 与 `('[]')`（老 profile 的旧默认值）都读成空列表）、**下游账号的默认值**（不写 `selfId` 时取 `defaultSelfId`（= `upstreamSelfId`）：五条目标里三条没写账号的都填成上游账号、`id` 只认显式 `selfId`（没写就落地址，避免几条"默认账号"撞成 `#2`）、监听型允许 0 端口；`defaultSelfId` 为空时拨号型**不再被丢弃**（条目留着、标 `pendingAccount`、`selfId` 是空串，等学到上游账号再补建）而监听型照旧；`resolveConfig` 真的把 `upstreamSelfId` 传下去）、**只读开关是真的配置项**（`Config.dict.readonly` 默认 `false` 且带 `volatile`、`resolveConfig({readonly:true}).readonly === true`、`shadow` 自带只读且 `false` 关不掉、`relay` 也能显式打开、`bridge`/`relay` 的 action 兜底分别是 `both`/`capture`、`describePolicy` 报出 `readonly` 且不再报那两个幽灵字段）、**下游源码范围（可多条）与位置不进 prompt**（`resolveConfig({}).codeScopes` 是空数组；`parseCodeScopes` 认 JSON 对象数组（`{name,path}`，缺 name 就是空串）、字符串数组、纯文本一行一个（`备注 = 路径`），按路径去重且留先出现的备注，**坏 JSON 也救得回来**（`'[{"path":"D:/a"'` → `[{name:'',path:'D:/a'}]`），空行/空对象一律丢；`describeCodeScopes` 拼成「名字（路径）」；指导段在没配范围时**一个字都不提**工具，配了则含 `onebot_code_scopes` 而**不含路径与备注**；`onebot_code_scopes` 逐条 `stat`：真目录报 `dir`、不存在报 `missing` 带错误码、没起名的 `name` 是 `null` **不是空串**、没配 `code.scopes` 时 `count: 0` 并让你去问超管；另装一个**默认配置**的实例：工具是 **27** 个（与主实例一致：自带扫描器已移除）、没有 `onebot_scan_code`，那条不存在的路径也如实报 `missing`） |
| `test/reply.mjs` | 21 | **出站拆条**（`lib/reply.js` 纯函数，`m32420` 定案）：单条文本/单换行不拆、空行断条且逐段 strip、**每张图各自一条**且不与文字混条、表情按图算、`@` 不单独拆出来（与相邻文字同条、组内插**恰好一个空格**）、`{"type":"break"}` 决定 `@` 归哪一条、图片把 `@` 挤成独立条（否则这个 `@` 就丢了）、引用只挂第一条、给 `parts` 时以 `parts` 为准；**上限只限文字条数**（4 张图一张不少、文字砍到 2 条且丢的是尾部、`dropped` 分开记账、上限 0 = 不限、`describePlanIssues` 明说"另有 N 条超出上限未发"）；`@` 填昵称丢掉但进 `skipped`、图片段没有来源也丢掉、纯空白/空 `parts`/光一个 `break` 排不出消息；`ReplyBuffer` 后写覆盖、构造参数钉上限、保留 `segments/text/images/memes` 旧字段供诊断与旧调用点、`describeReply` 多条时标"共 N 条" |
| `test/tool-schema.mjs` | 15 | **工具参数 schema 的门卫自己**（真机事故 #11 的看门狗）：11 种非法写法必被拒——`items` 里写 `required`、对象节点漏 `additionalProperties`、属性节点把 `required` 写成数组、`oneOf` 与 `type` 同时出现、`oneOf` 只给一项、类型不认识、只写注解不写 `type`、`items`/`properties` 类型配错、标量加 `items`、`enum: []`、`description` 不是字符串、深层路径逐字匹配；合法组合必过（string/number/integer/boolean/enum/array/object/oneOf/json）；`REPLY_TOOL_PARAMS` 与 `REPLY_PART_ITEM` 本身必过（`additionalProperties: false`、不得有 `required`） |
| `test/client-probe.mjs` | 5 | **注入到 `<head>` 的那段探针脚本**放进假 DOM（`vm`）里真跑：不含 `</script`、语法可解析；能抓到资源加载失败（`<script src="plugins/??…">` 的 error）、未捕获异常、未处理拒绝、`console.error` 原文（非字符串参数要序列化，`componentStack` 不能丢）；按 `CLIENT_PROBE_PATH` + `location.search` 批量 POST（`keepalive`）、探针自己不往 console 里写东西（不自我放大）、重复装载只装一次（console 不被套两层）、`fetch` 同步抛也不影响页面；收报侧畸形/超大负载只丢弃不抛、单条文本被截断 |
| `test/multi-downstream.mjs` | 30 | **一个 hub 同时连多条下游 + 四种连接形态**（像 LLBot 的 `ob11.connect[]`），全在本地进程里。第一段（拨号型 × N）：假上游 + 假下游 A/B/C/D（C 配了但 `enabled:false`，D 与 A 同 `selfId`、换一个地址）——验 `normalizeTargets` 把四条都留着且 id 去重成 `30001000`/`30001000#2`、`connectDownstreams()` 只启用 3 条（禁用那条**一个连接都没收到**）、上游一条群消息**广播给三条下游**且各自 `self_id` 重签成自己的账号、`downstreamLinks` 把"配了没连"的也列出来、按 id 精确注入（`down:30002000` 只投 B；裸 `30001000#2` 也能寻址）、**单条断线只影响它自己**并按自己的 `reconnectInterval` 重连。第二段（其余三种形态）：`ws-listen`（对方拨进来，真在 0 端口上听、状态里给出真实 url）、`http-api`（`POST /onebot/v11/send_msg` 走**和 ws 下游同一条 action 管线**并按策略转发上游；token 不对直接 401；请求/拒绝计数进状态）、`http-post`（事件被 POST 出去，带 `X-Self-ID` 与 JSON 体，计数与失败数进状态）、类型别名 `ws-reverse`/`ws`/`http`/`http_post` 都认。第三段：**不写"对方账号"= 与上游相同**——一条只有地址的目标经 `normalizeTargets(..., { defaultSelfId: '40004000' })` 后真的拨得出去，握手头 `X-Self-ID` 与收到事件的 `self_id` 都是 `40004000`（这才是"透传"该有的样子）。第四段：**账号晚到**——配置既没写 `upstreamSelfId`、下游也没写账号时，这条链一开始**不建**（状态里 `pendingAccount: true`、`selfId: ''`，`connectDownstreams()` 返回 0），上游连上后一条带着 `self_id` 的事件让 hub 学到账号，那条"在等账号"的链被**自动补建**出来，补建后的握手头与事件 `self_id` 都是学到的账号，状态里 `upstreamAccount.source` 变成 `learned`；同一段还钉住"显式配置优先"（配置了 `77777` 时观测到 `88888` 只回 `config-wins`，`upstreamAccount` 仍是 `77777`）与"空账号不学"（`reason: 'empty'`） |
| `test/client-render.mjs` | 16 | **把 `lib/client.js` 在假 React + 假 `configForms` 里真跑一遍**（`vm`，不用浏览器）：每个字段都渲染出**中文名 + 完整配置键 + 一句说明**（少于 4 个字符的"说明"不算说明）、枚举字段渲染成下拉且选中当前值（9 个枚举键逐一比对选项）、下拉改值再点保存 → `form.mutate` 收到的 op 是 `[{op:'set',path:['agent','mode'],value:'active'}]`、当前值不在预设里时**如实列出"当前值 X 不在预设里"且不静默改写**、能切到"自定义…"文本框再切回来（且不写任何东西）、**多下游行编辑器**（一条一行、**类型下拉四种**、地址用 `host:port/path` 统一样式、加/删/逐条停用、保存写回的是同一个 JSON 字符串且写 `type`+`address`、坏 JSON 退回文本框并说明原因、`以 JSON 编辑` 能切出去再切回来）、过滤框按中文名（"看图"）与配置键都能过滤、**读 `configForms` 抛错时安静降级**（页面出文字、上报 `kind:'configForms'`、`apply` 不抛）。这是"设置页崩过两次"留下的回归网；另外钉住**两项没有默认值的字段**：从配置值里删掉 `upstreamListen`/`downstreamTargets` 后这两行**仍然渲染**（上游那行补空串控件、下游那行补一条空行，否则用户再也配不回来），而 `user` 配置里它们**不给「恢复默认」按钮**、同一次渲染里别的字段（如 `vision.mode`）照旧有；**源码范围行编辑器**：`code.scopes` 一条一行（备注 + 路径），「添加一个范围」加一行、删除第一行回退到两条、改完保存写回的是同一个 JSON 字符串（`[{name:'',path:'D:/b'},{name:'',path:'D:/c'}]`），数组为空时渲染 0 条并只留「添加一个范围」；**凭据行按宿主给的 `secrets` 自己补出来**：宿主脱敏后 `imageGen.apiKey` 这类叶子在 `value` 里**根本不存在**，行会整行消失（用户就没地方填 key）——断言它仍渲染成密码框、徽章按 `secret.set` 说"已设置/未设置"（不能信被脱敏的 `user`）、填了新值保存写回 `[{op:'set',path:['imageGen','apiKey'],value:'sk-test'}]`、**留空不写回**（留空 = 不改）；另有一条钉住**三个落点都认**：`describe()` 里**命名空间条目那层**（真宿主形状 `{namespaces:[{ns,value,secrets}]}`）、表单快照那层（`snap.secrets`）、`view` 顶层（老写法），而宿主一句都没说时**不许凭空造行**（那才是编） |
| `test/patch-media.mjs` | 5 | **L1 原始层的媒体回填**（`m02432` P9）：`append` 那一刻 `mediaRefs` 就是 `null`（复现现场）、`patchMedia(id, ids)` 同时改内存行与落盘那份 jsonl（`refs.media` 与 `mediaRefs` 一致）、之后 `rawOf(id)` 拿得到回填后的引用、未知 id / 空清单 / 关闭落盘（`dir:''`）都不抛 |
| `test/isolation.mjs` | 38 | **探针隔离三档的真行为**（本地进程：假上游 + 假下游，不需要 NoneBot）。纯函数面：`decideEvent(..., {probeOnly:true})` → `{deliver:false, reason:'probe-only-link'}`、它比 `not:broadcast` 更强、没标 `probeOnly` 不误伤；`normalizeTargets` 把 `probeOnly`/`downstreamId` 带出来（缺省 = 该目标自己的键），**`probeSelfId` 展开成第二条 `probeOnly` 链路**（`id` 为 `<id>~probe`、共用 `downstreamId`/账号/口令/**地址**，只有 `selfId` 不同；与主账号相同或留空**不展开**，没写 `id` 时用主链路的键加 `~probe`；只有写了 `probeSelfId` 的那条目标展开），`resolveConfig({})` 的默认档是 **`off`**。`link` 档：两条链路各自 `selfId`、**互不覆盖**、状态里有 `probeLink`/`probeOnly`/`downstreamId`、上游真人消息**一条都不投**探针链路、不给 `linkId` 时注入默认走探针链路且帧里 `dsh_trace.extra.injected`、`self_id` 重签成探针账号、返回体带 `probeLink{caveat}`（"可能与用户触发时不同"）、**注入帧的 `user_id` 与 `sender.user_id` 就是调用方给的账号**（换一个 `user_id` 就换一个说话人——同一句话不同账号可能不同结果，所以工具层要能指定）、探针链路的 `send_msg` 变 `capture`（不转发上游，refs 带 `probe`/`downstreamId`）而普通链路照旧转发；**一条探针链路都没有时生效档回退 `off`**（`requested` 仍报 `link`、`note` 说明回退），回退后的注入照走普通链路、不假装用了探针链路。`time` 档：注入返回 `probeWindow{isolation,until,windowMs,note}`、窗口内暂缓且**换群不隔离**、`held:probe-window` 留痕带 `upstreamMessageId`/`heldFor`（会话卡不会把它当成两件事）、到点**按原序**补发并记 `probeReleased`/`probeHeldMs`、安全阀超限立刻补发且 `forcedReleases` 计数 + 日志。`off` 档：不开窗口、不暂缓（旧行为）。**路由权在枢纽**（`m02768`）：点名真实链路也照样走探针链路、只有 `allowRealLink` 才能打真实链路且结果带 `notIsolated`、点错下游名报错并列出现有下游、`labelOf` 把主链路与探针链路分得清（`down-a` / `down-probe（探针）`）。**下游媒体解析**：下游 `send_msg` 里的 base64 图片会落地成 `hub-media:xxx`、文本补 `（已存为 …）`、捕获账本里的内联数据换成一行占位说明（不再把 base64 塞给 agent） |
| `test/client-manifest.mjs` | 13 | 浏览器半侧的打包契约：`dsh.client`（`platform: web` / **不许标 `immediately`** / `inject`）与 `exports['./client']`（→ `lib/client.js`）、**位置与形状照既有客户端插件**（放 `lib/client.js`、factory 自建 `module/exports`、末尾 `return module.exports`）、加载器声明的 `id` **等于包名**、没有 ESM `export`、注册进 `settings.section` 且写入只走 `configForms.mutate`、颜色只用主题 token；**只用宿主保证暴露的 React 面**（`createElement`/`useState`/`useEffect`，`useMemo` 必须先判断存在）、**任何失败都要变成页面上的文字**（`safeCall` + `try/catch` + 渲染出错误文案），不能让它 throw 出去、**`apply` 绝不许抛**（抛一次条目就是 FAILED，`web boot: 1 entry did not activate` 会把整个桌面壳拒在门外）、**读到的服务必须都写在 `inject` 里**（`ctx.configForms` 少 inject 一个就直接抛 `cannot get property "configForms" without inject`）、**错误必须自己送回宿主**（复用 `__ONEBOT_HUB_PROBE__`，没有就装兜底版，路径 `/onebot-hub/client-report`）、**枚举下拉的取值与宿主的单一出处一致**（把 `ENUM_OPTIONS` 当严格 JSON 抠出来 `JSON.parse`，再与 `AGENT_MODES`/`VISION_MODES`/`PROBE_ISOLATIONS`/`ISOLATION_LEVELS`/`CROSS_GROUP_FACTS`/`PRIVATE_FACTS`/`ANIME_BACKENDS`/`PRESETS`/`DELIVERY_MODES` 逐一比对；键集本身也被钉住）、**列表编辑器的列名必须是宿主 `normalizeTargets` 认的字段**（写一个它不认识的键 = 静默丢失，所以拿 `LIST_EDITORS` 的列去比白名单）。**这几处任意一处写错的表现都是"设置里静悄悄什么都不出现"、"入口在、里面没东西"，或者干脆整个应用起不来**，所以要钉死 |



### 8.4 真宿主联调（下游 NoneBot 实跑，2026-10-06）

前置：把下游 NoneBot 起在 `127.0.0.1:8080`（工程 `D:\DSH-workspace\DSH-QQ\test`）：

```powershell
cd D:\DSH-workspace\DSH-QQ\test
nb run   # 全局 nb 会自动选中工程 .venv；.env.dev 里 DRIVER=~fastapi、PORT=8080
```

profile 侧（`~/.dsh/profiles/<profile>/cordis.patch.yml`）给 `onebot-hub` 条目配 `downstreamTargets`：

```yaml
- id: onebot-hub
  disabled: false
  config:
    # 多条就多写几个对象；type 四种（ws-dial/ws-listen/http-api/http-post），地址统一 host:port/path
    # enabled:false = 配着但先不连；id 可省（默认用 selfId）
    downstreamTargets: '[{"type":"ws-dial","address":"127.0.0.1:8080/onebot/v11/ws","selfId":"30001000","nickname":"hub-bot"},{"type":"ws-listen","address":"127.0.0.1:8654/onebot/v11/ws","nickname":"我的另一半"}]'
```

实测：`nb run` 起来后 1 秒内日志出现 `OneBot V11 | Bot 30001000 connected`（hub 拨号成功），随后

```text
onebot_invoke(mode=event, linkId=down:30001000, group_id=55555, user_id=10001, text='/probe hi')
→ delivered: true, messageId: 900000001
onebot_capture → decision: "relay", action: send_msg, text: "pong-probe"
```

即"注入事件 → 下游 matcher 触发 → 它的 `send_msg` 被 hub 捕获/记账"整段真通。上游侧可用自建伪实现端 `test/fake-upstream.mjs`（`node test/fake-upstream.mjs 14515`，日志 `test/fake-upstream.log`）：握手头实测 `x-self-id: 30001000` + `x-client-role: Universal`，事件进时间线，并且**真宿主里真的建出了会话**（`~/.dsh/sessions/…/onebot-hub~003Agroup~00253A55555/session.v4.jsonl.zstd`）。

群里整圈也实测通了（2026-10-06，群 `123456789`，下游装了 `nonebot_plugin_rollpig_plus` 0.14.3）：用户发 `/今日小猪` → 枢纽按 `relay` 透明转发给下游 → 下游 matcher 触发并回卡片（`rollpig card rendered: renderer=pillow format=png image_found=True bytes=94017`）→ 枢纽把这条 `send_msg` 中继回上游（`message_id=900426435`）。时间线完整四段：`upstream-in → downstream-out → downstream-in(action) → hub-out(action)`；中继帧只多一个 `dsh_trace = {origin:'dsh-onebot-hub', hop:1, link:'down:30001000'}`，引用段/群号/消息类型都保真。**注意**：下游能收到消息的前提是 `bot.py` 用 `nonebot.load_from_toml("pyproject.toml")` 而不是 `load_plugins("src/plugins")`——后者只扫目录、**完全忽略** `[tool.nonebot].plugins` 列表（症状：插件既不加载也不报错，静默缺席）。

### 8.5 重启 DSH 后的复验清单（一次跑完）

因为改本地插件代码必须重启 DSH 才生效（见 §9 第一条），重启后按顺序做：

```powershell
# 1) 下游 NoneBot（在工程里跑，全局 nb 会自动选 .venv）
cd D:\DSH-workspace\DSH-QQ\test; nb run

# 2) 看链路：upstream.connected 是否为 true、events 是否在涨
#    （用 onebot_hub_status 工具；真实现端没起时会是 ECONNREFUSED）

# 3) 真实现端没起时，用伪上游复验"agent 会不会真的说话"
node D:\DSH-workspace\DSH-QQ\dsh-onebot-hub\test\fake-upstream.mjs 14515
#    临时把 profile 里 onebot-hub 的 upstreamUrl 指到 ws://127.0.0.1:14515/onebot/v11/ws
#    （该文件改动会即时 reload 插件；验证完记得改回 14514）
```

判定标准（伪上游那条事件 `[CQ:at,qq=30001000] 你好 hub，在吗？` 推过来之后）：

| 观察点 | 期望 |
| --- | --- |
| `onebot_hub_status` → `agents.pool.created` | 1（或复用已有会话时 `resumed` 1） |
| `agents.pool.turns` | ≥ 1（`createUserMessage` 契约修好后才会涨；turns 为 0 且 `errors` 涨 = 老问题复发） |
| `agents.pool.lastError` | 为空；有值时直接给出了失败原因 |
| `agents.lastSetup.toolRegistered` | `true`（`false` = 宿主没给 `agentCtx.tools`，模型压根没出口，看 `toolError`） |
| `agents.lastSetup.feedSubscribed` | `true` = 会话作用域那条 `session/event` 订阅挂上了（root 级那条是另一个入口，二者按 seq 去重） |
| `agents.lastTurn.spokeFrom` | `tool` / `assistant-text` / `none`（`none` 才需要解释：看下一行的 `diag`） |
| `agents.wakeStates` / `agents.awakened` / `agents.dormant` | 每个会话此刻是睡是醒：`state`（`dormant`/`awake`）、`since`（进入这个状态的时间）、`lastMsgAt`（最后一条新消息）、`silentTurns`（激活期连着几轮没开口）；`awakened`/`dormant` 是进入激活/回休眠的累计次数 |
| `agents.lastObserve` | 最近一条消息的判定明细：`{sessionKey, text, mentions, selfId, nicknames, atTargets, wake, reason, state, pending, downstreamResponded}`——**"它为什么不醒"看这一行**（`reason: dormant` 就是没被叫到；`silent:downstream-responded` 是下游刚答过；`mentioned:at` 是被叫到）。`mentions` 空但 `atTargets` 有值 = 账号对不上；`atTargets` 也空 = 这条根本没有 at 段（人是手打的文本）。**配置了 `agent.groups`/`agent.privates` 后**：没列出的群/私聊发消息 `reason` 应是 `unlisted`、`wakeStates` 里不出现该会话（`onebot_context` 里 `statsSnapshot.whitelist` 给出两张名单的规模）；把名单里某群条目的 `mode` 改成 `observer`，@ 它也不醒且 `reason` 是 `mode:observer` |
| `agents.identity` | 判定"我叫什么"的材料：`{selfId, nickname, nicknames[]}`（`selfId` 是配置或学到的账号，`nicknames` 是备注名与真昵称的合集）。被 @ 了不醒时先拿它跟 `lastObserve.atTargets` 对一眼 |
| `agents.lastTurn.wakeState` / `silentTurns` | 这一轮结束时该会话的睡/醒状态与沉默轮数（连续 2 轮 → 回休眠，见 §9 的 `agent.mode` 条目） |
| `agents.steered` / `agents.lastSteer` / `agents.steering` | 插话记账（`m31311`）：`steered` 是累计插进去的消息条数，`lastSteer` 是最近一次 `{at, sessionKey, reason, count}`（`reason` = 触发它的那次唤醒理由，如 `mentioned:at`/`batch:timeout`），`steering` 是**此刻在飞**的插话会话清单（空 = 这次 flush 之后没有插话还在延长回合；非空说明有个回合正被新消息拖着跑，别急着判它卡住） |
| `agents.lastTurn.diag` | `{turn, turnEnd, turnError, assistantText, toolCalls, toolResults}`——`turnEnd: 'error'` 带 `turnError` = 模型那一轮真报错了（`whenIdle()` 会把它吞掉）；`assistantText` 有内容却没发 = 整句括号旁白被当成"不想说话"；**`turnEnd: 'blocked'` = 会话被归档了**（看下一行，模型根本没被请求） |
| `agents.lastTurn.unarchive` / `host.lastUnarchive` | `archived: true` = 这个会话曾被归档、枢纽在唤醒前把它摘了出来（见 §9 真机事故 #2） |
| `onebot_caps` → `storage` | `enabled: true`、`loaded: true`（重启后确实读回了上次的结论）、`cacheEntries` > 0 表示只读缓存也活着；`file` 给出了落盘路径 |
| `onebot_context` 的 `text` | 同一条消息在会话卡与最近窗口里**各出现一次**（各再出现一次 = 转发镜像没过滤，见 §9 真机事故 #3；`digest.messageCount` 也应当是真实条数，不是两倍） |
| `onebot_caps` → `impl` | 非空（`app_name`/`app_version`/`self_id`）= 上游连上后的自动探测生效了；`unsupported` 里应是真不支持的扩展接口，`unknown` 只表示还没调用过 |
| `onebot_call` 调一条写操作 | 默认应回 `ok:false` + `retcode:1403` + 中文说明（`source: 'policy'`）；能调通说明白名单被放开了 |
| 下游发来的只读请求（NoneBot 的 `_check_reply` 会问 `get_msg`） | 走能力面：先问真实现端，答不了回退虚拟世界（hub 注入过的消息世界答得上）；敏感只读回 `1403` 且**不回退**。时间线 `hub-out` 里能看到 `capabilitySource: 'downstream'` 与 `decision: cache/call/denied/offline` |
| `onebot_admin` 不带 `confirm` | 应回 `dryRun: true` + `willDo` 人话 + `gate.allowed`：这是**预演**，上游不该看到任何字节（`onebot_timeline` 里没有对应的 `hub-out`）。想真做要显式 `confirm: true`，且仍受 `writeAllow`/`dangerAllow` 约束 |
| `~/.dsh/sessions/…/onebot-hub~003Agroup~00253A55555/session.v4.jsonl.zstd` | 不再只有 session 头，能看到 user 消息 + 助手回合 |
| `onebot_person`（对刚发过言的人）/ `onebot_sessions` | 名字与群名片是**代码观测**记下的（`names[].scope` 应是所在群而不是别的群）；`onebot_memory` 写一条 `persons` 后再 `onebot_person` 应看到 `facts`/`impression`；换一个群问同一个人，别的群 / 私聊学到的事实应不出现且 `denied` 有数 |
| 让某人改一次群名片再问 (`onebot_person({ name: '旧名' })`) | 应反查到同一个 QQ 且 `past: true`、`current` 是现在这个名字；人物卡里能看到"也曾叫过：旧名"。话题关联则要**先引用**那条消息才接得上：随便闲聊一句"话题像"的话，`onebot_topic` 里 `events` 不该变多 |
| `<storageDir>/persons/<userId>.json`、`groups/<worldKey>.json` | 落盘存在（默认 `~/.dsh/onebot-hub`）；`onebot_topic` 能列出一小时前记下的话题（说明中文话题名没有互相覆盖） |
| `onebot_recall`（先随便聊几句再问） | 用**两字**的中文词（如"天气"）就能搜到含它的长句（两侧都切了 bigram）；别群/私聊里的事搜不出来且 `denied` 给了条数；`scope: 'all'` 默认降级并带 `note`，要求审批时加 `confirm: true` 才给内容。落盘看 `<storageDir>/timeline/<linkId>/<yyyymmdd>.jsonl`（删掉 `index.sqlite` 重启，同样的搜索结果应当还在） |
| `onebot_caps` → `reminders` | `enabled: true`、`windowHours: 24`；`onebot_memory` 给某人写一条带 `due` 的 `commitments` 后，`onebot_context` 的 `sections` 里应出现 `cues` 段（措辞是"你答应过…"，没有"该提醒"这类命令词），再过一条消息看同一段是否**变空**（冷却生效）；冷却账本落盘在 `<storageDir>/reminders.json` |
| `onebot_turns`（先让下游真的答一句） | `turns` 里能看到刚那条消息的回合：`responders` 含 `down:<下游账号>`、`latencyMs` 是数字、`silent: false`；没人理的那条应 `silent: true`。落盘看 `<storageDir>/turns/<linkId>.jsonl`（封口的回合一行一条；`reset: true` 只清内存，文件不动） |
| 重启后先别说话，直接 `onebot_context` | `onebot_caps` → `cards.loaded` ≥ 1、`<storageDir>/cards/<safeName(sessionKey)>.json` 存在；会话卡里应写着**重启前**那几句，且卡头有"（重启前留下的那一份，MM-DD HH:MM 为止）"、末尾有"这条卡是从磁盘读回来的"——**没有这句标注就是 bug**（模型会把前天的话当成刚说的） |
| 有人在群里 `@` 一个从没说过话的人 | 第一条消息里他还是 `@用户123`（这是对的，别伪造），紧接着 `onebot_caps` → `members.asked/learned` 涨 1、`<storageDir>/members/attempts.json` 出现这个 `群:人`；**下一条**提到他时应当已经叫得出群名片，并且 `members.asked` 不再涨。若实现端回"不支持"，`members.supported` 应变 `false` 且此后不再问 |
| `onebot_capabilities`（先连发同一命令 3 次，每次下游都答得上） | 第三次后该条 `confidence` 到 `3`、`status: 'active'`、`evidence.observations >= 3`；`prefixHints` 里能看到这家真实前缀的频次。接着让 agent 用 `upsert` 写一次用法（名字/参数/别名），再 `flush: true`，然后看 `<storageDir>/capabilities/<linkId>.json` 的 `commands` 字段里两条来源是否并成 `source: 'both'`。`stats.enabled` 为 false 表示 `storageDir: ''`（学习仍能跑，只是不落盘） |
| `onebot_relay_probe`（先 `dryRun`，再用一句表里没有的闲聊对照） | 已知命令那句的 `prediction.wouldTrigger` 为 true、`best.name`/`best.prefix`/`best.args` 跟学到的用法一致、`prediction.sent` 为 false；闲聊那句 `wouldTrigger` false 且 `matches` 为空。**故意 `dryRun: false` 但不给 `confirm`**，应回 `refused: true`、`sent: false`（一个字节都没发）——这一条就是"先预测再动手"的立身之本 |
| `code.scopes` 配好路径（默认这条路） | 直接问 agent"下游有哪些命令、怎么触发"：它应当**先**调 `onebot_code_scopes` 拿位置（多条都列出来），再**自己**用 `read`/`grep`/`glob` 去读那些路径，然后 `onebot_capabilities` 写回用法（`source` 为 `agent`）、再 `flush: true`。`onebot_hub_status` 的 `code` 段应回 `scopes` 是解析后的列表、`scanTool: false`。**prompt 里不该出现路径**（`onebot_context` 看指导段能核对）。权限不够时它应当**如实说没权限读**，而不是绕路或编内容；路径写错的那些，工具里应如实标 `missing` |
| 群里发一张图（或语音/文件） | 下游收到的段数组**逐字保真**（`file` 原样）；`onebot_timeline` 里这条是**人话**（`[图片：一只橘猫趴在窗台上。]（已存为 hub-media:…）`、`[语音 12s]“转写”`）；`onebot_media({ list: true })` 的 `stats.blobs`/`attached` 应涨；`<storageDir>/media/blobs` 里能看到 sha256 命名的字节；宿主没给 `attachments` 时 `attached` 保持 0 但转发与落地照旧 |
| 看图（`vision.mode` 默认 `describe`，所以发图就会触发） | `onebot_caps` 的 `vision` 段：`mode: 'describe'`、`llm`/`attachments` 应为 true，发第一张图后 `described` 涨 1、`cache` 里多一条；**再发同一张图**（同一个字节）应是 `cached` 涨而 `streams`/`described` 不再涨；`<storageDir>/vision/cache.json` 里有以 sha256 为键的描述；`onebot_timeline` 与 `onebot_context` 里那句话带 `[图片：…]`。想看 `segment` 手段就把 `vision.mode` 改成 `both`（或 `segment`），此时 agent 收到的是**带图片内容段**的消息（路由模型不支持图片输入时会自动退回纯文本并记一行日志——这一条要在 `onebot_hub_status` 的日志里看） |
| 下游心跳（只有 `implementation` 型链路会收到） | `onebot_hub_status` 的日志里能看见下游连上；`downstreamHeartbeatMs` 默认 30s，所以对端等半分钟多一点应拿到 `post_type: meta_event`/`meta_event_type: heartbeat`/`self_id` 是自己/`interval` 是 30000/`status.online` 取上游连接状态。NoneBot 那条 `bot-app` 链路**永远收不到心跳**（这正是不发的证明）；想立刻验就把 `downstreamHeartbeatMs` 调成 5000。`0` 关掉后对端一个字节都收不到 |
| 记忆条目的落盘（让 agent 用 `onebot_memory` 记一条事实，再重启 DSH） | `<storageDir>/memory/store.json` 里应出现那条；重启后问 agent"你记得我刚说过什么"，它还能照着 **modify** 改（id 读不回来就改不了昨天那条）。想知道有没有在写盘，看 `onebot_caps` 的 `memory.stats`：`persistent` 为 true、`loaded` 是本次读回条数 |
| 记忆去重（同一个群里连着让它回两轮，再翻记忆） | `onebot_context` 的短期记忆里**不再出现身份条目**（`capability.memory.byKind.identity` 应保持 0 且不随轮数增长——`m16530` 起身份观测只进人物档案；老库里已有的那些仍会在，属存量）；`memory.stats.deduped` 涨说明重复写入被折掉了。手工改一份带重复行的 `memory/store.json` 再重启，`loaded` 应比文件里的行数少、`collapsed` 与日志里"折叠了 N 条"对得上 |
| `test/fake-upstream.log` | 出现 hub 发来的 `send_msg`（= `onebot_reply` 出站）或 `get_*` |
| 人设 / 命令（配好 `chatCommands.superUsers` 后，用你自己的账号在群里敲 `/status`） | 枢纽**自己回一条**（首段是 `reply`，指向你那条消息），但**消息照样转发给下游**——`onebot_timeline` 里**同时**有 `upstream-in` 与对应的 `downstream-out`；`onebot_caps` 的 `chatCommands.seen/handled` 涨。**这一条是设计取舍，不是漏拦**：`/` 是公共前缀，下游有同名命令就两个都触发，枢纽不替下游决定什么命令该由谁处理；只有"喂给模型"那一步被跳过（所以不会出现同一个人格再答一遍）。换成**非超管**账号敲同一条命令：枢纽不回复（`denied` 涨、`handled` 不涨），消息照常转发；`!!/status` 同样只转发、连枢纽那条回话都不要。`/presets` 看得到预设清单，`/set_role 名字 设定` 之后 `onebot_context` 里【人设】段落应该变了——而**另一个群**的会话说同样的话，它的【人设】不该跟着变 |
| 表情包（agent 判断值得，调 `onebot_memes({action:'add'})` 收一张） | 该图进库且**带它写的 brief**：`onebot_memes({action:'list'})` 能看到新 id 与简介，`onebot_context` 的【表情包】清单里出现这一行；`action:'get'` 能看全文（description 没写时用已生成的图片描述）；缺 `brief` 时 add 直接拒绝；让 agent 用 `onebot_reply` 的 `memes:['m1']` 发出去时，下游/群里收到的是一张**图**（协议上没有 meme 段）；故意给一个库里没有的 id，应回"这些表情包 id 不存在"而**不是**静默发一条空消息。群里只发一张表情（不调 add）时**不入库** |
| 识番（`anime.backend` 配成 `animetrace` 后发一张二次元图） | `onebot_caps` 的 `anime` 段 `calls` 涨；`onebot_timeline` 里那条人话**同时**含看图描述与 `角色识别: …`（同一句，不是两条）；同一个字节再发一次走缓存（`cached` 涨、`calls` 不涨）；`anime.backend: 'off'` 时一个请求都不发 |
| 生图（配好 `imageGen.enabled/model/baseUrl/apiKey` 后让 agent 画一张） | 群里真收到图（`onebot_timeline` 的 `hub-out` 里有 `send_msg` 且是 image 段）；同一轮再要一张应回"本轮生图额度用完了（imageGen.maxPerTurn=1）"；**没配置**时（把 `enabled` 关掉）回的是"生图未启用：请先配置 …"而**不是**一张空图 |
| 让 agent 回一句话（**同一个会话连聊两轮**） | 群里收到的应当是**模型调 `onebot_reply` 写下的内容**（`agents.lastTurn.spokeFrom: 'tool'`），不是它收尾时那句 `（已回：…）` 旁白——第二轮尤其要看（旧代码下会话级回复候选只活一轮，第二轮就退化成发旁白，见 §9 真机事故 #4）。旁白本身也不该被当成发言：整句被括号包住且以"已回/已回复/已发…"开头的，一律按"没打算说话"处理 |
| 设置页改配置（「设置 → **OneBot 枢纽**」，改一项并保存） | 页面里应当按配置族列出 §4 的各字段（**每个字段都该有中文名 + 一句说明，并并列显示完整配置键**；凭据显示"凭据已设置/未设置"、可留空不改；过滤框敲「看图」也能过滤）；保存后日志出现 `配置已更新 → 重新装配插件（<改动的字段路径>）`，且新值**当场生效**（例如改 `downstreamHeartbeatMs`，`onebot_hub_status` 里对应数值变了；改 `upstreamListen` 会重新监听——链路会断一下再回来）；`cordis.patch.yml` 里出现你刚写的值。**页面空白 / 没有入口**时按这个顺序分诊：① `onebot_hub_status.host.clientReports`——**刷新一次页面**（探针在 `<head>` 里，装好后要一次页面加载才会干活）再看这里：`kind:'apply'` 出现（文案形如 `客户端装配抛出…cannot get property "configForms" without inject`）= 浏览器半侧的 `apply` 抛过（条目 FAILED，桌面壳会报 `web boot: N entry did not activate` 拒绝启动），照 §9 的 inject 契约修；`kind:'register'` = 座位没声明或 id 撞了，原文会带 `slot "settings.section" is not declared …`；`kind:'page'` = 页面真的渲染了（会带上宿主给的命名空间清单，"入口在、里面没东西"就看它）；`counts` 里若出现 `resource`（形如 `SCRIPT plugins/??…/client.js&rev=…`）= 浏览器**没取到**那个 bundle 脚本（combo 里任何一个包都会连坐报 `import failed`），`console.error` 里则是 React/渲染侧的真报错原文；② `host.clientModules`——`available:false` 或 `path:null` = 宿主没扫到浏览器半侧（查 `dsh.client`/`exports['./client']`/加载器声明的 `id` 是否等于包名）；③ `install.available:false` = 这个组合没有可注册路由的 `webServer`，这条通道本来就不存在。三个读数都为空、页面依旧空白时，再让用户开一次控制台（`Ctrl+Shift+I`）把红字发来 |

### CI 与发布

> 2026-10-10 从 README 搬来（用户定案：README 只放使用者需要的，开发约定归 design-notes）。

- **CI**：`.github/workflows/ci.yml`。push 到 `main`、提 PR 或手动触发时跑 `npm test`，矩阵是 Node 22/24 × Ubuntu/Windows。装依赖用 `npm install --omit=peer --legacy-peer-deps`：宿主那几个 `@deepseek-ai/dsh-*` 是 peer 依赖（测试用 `test/register-stubs.mjs` 打桩），而 registry 上它们自己的 peer 区间互相冲突，不加 `--legacy-peer-deps` 会直接 ERESOLVE。`devDependencies` 里的 `@deepseek-ai/schemastery` 才是 `test/load-check.mjs` 用的**真** Config schema 校验器，不能省。
- **发到 npm**：`.github/workflows/publish.yml`，走 **npm Trusted Publishing**（OIDC 免 token，provenance 自动附带，仓库里不需要任何 npm secret）。`git push origin vX.Y.Z` 触发——先校验 tag 与 `package.json` 版本一致，再跑一遍测试，然后 `npm publish`；发布成功后自动建同名 GitHub Release（自动生成 notes，附上与 npm 同一内容的 tarball）。前置条件：包已在 npmjs.com 上存在，并且在 npmjs.com → 包 → Settings → Trusted publishing 里登记本仓库为 trusted publisher（repository `Funny1Potato/dsh-onebot-hub`，workflow 文件名填 `publish.yml`；2026-09 之后新建的配置默认只允许 `npm stage publish`，要手动勾上直接 `npm publish` 的许可）。**首发例外**：包还不存在时 OIDC 无处落地，先用本地登录的 npm 把 0.1.0 发出去（或 `npm stage publish`），登记好配置后，之后的版本才由 CI 发。手动触发默认只 dry-run，只跑测试和 `npm pack --dry-run`。
- 本机 `npm publish` 如果报 `DEPTH_ZERO_SELF_SIGNED_CERT`（公司/杀软 TLS 拦截），加 `NODE_OPTIONS=--use-system-ca`；CI 上不受影响。

- **版本号规则：`x.y.z`（用户定案，2026-10-17）**。`x` = 大版本，只在**重大功能改动**时才加，**目前长期保持 `0`**；`y` = 小版本，有**新功能、较大的修复或调整**时加；`z` = 补丁，用于**小改动与小 bug 修复**。三条铁律：`y` 涨了 `z` 归零、`x` 涨了 `y` 与 `z` 一起归零；**发版前先问用户要哪个号，不许自己拍**（2026-10-17 的教训：自作主张把 `0.1.10` 推上 tag，被叫停）。`publish.yml` 的「tag 与 `package.json` 版本一致」校验照旧，tag 写成 `v<version>`（例：`v0.10.0`）。顺带记两条 npm 事实：裸安装 `dsh plugin add dsh-onebot-hub` 解析的是 **dist-tag `latest`**，而 `npm publish` 默认就把 `latest` 指到刚发的版本（预发布号也一样，`libnpmpublish` 里就是 `const tag = manifest.tag || defaultTag`）；要「留一部分人先试、默认仍装旧的」必须显式 `--tag next`。发完用 `npm view dsh-onebot-hub dist-tags` 确认 `latest` 指对了。


### 示例值约定

文档、注释、设置页提示和工具描述里的示例值**一律用编造的占位**：群号 `123456789`、QQ 号 `10001`、下游账号 `30001000`、上游反连端口 `8765`、下游地址 `127.0.0.1:8080`。真机上用的群号、QQ 号、端口、密钥不要写进来（`docs/design-notes.md` 里的真机复盘记录除外——那是事故日志，改动前先问）。

## 9. 已知限制与未实现

- **每条消息都带日期和时间（`m34049`）**：用户原话"所有消息都加上日期和时间吧"。之前消息行只有 `HH:MM`——群里攒批常常跨好几分钟，更糟的是**跨天**：`08:12 你还在吗` 可能是昨天早上，模型按刚发生接话就接出一条不存在的时间线；从磁盘读回的**旧会话卡**更明显（卡尾明写"这些是重启之前说的"，却只给时分，看不出隔了几天）。现在新增 `lib/stamp.js`（`mdhm` / `full`），三条渲染路径统一升级：新消息批行与插话行（`Mind.#batchLines`）、live context 的最近窗口与开局快照（`renderWindow`、`Mind` 里读回落盘卡那几行）、落盘会话卡（`renderDigest` 的行与"重启前留下的那一份，… 为止"）。格式分工：**行内 `MM-DD HH:MM`**，批头继续用 `full` 给绝对锚点（`【新消息 N 条】…｜现在 YYYY-MM-DD HH:MM`）——行里再写一遍年份只是每条多 5 个字符。没有时间戳的占位从 `--:--` 改成 `--`（一眼就不像时间）。回归：`test/smoke-core.mjs` 新用例锁住三条路径的精确行格式与坏值不抛；`test/m15-e2e.mjs` 钉住批行带时间、批头带完整日期。

- **下游链路分两种 `kind`**，`onebot_hub_status` 会列出来：
  - `bot-app`（hub 拨号过去，对端是 NoneBot 这类 bot 应用）：OneBot v11 里它**只发** action 请求、**不收** action 请求，所以只能靠**注入事件**驱动它（`onebot_invoke` 默认的 event 模式）。
  - `implementation`（对端拨进 hub，它以为 hub 是 bot 应用）：hub 可以合法地向它发 action 请求（`onebot_invoke` 的 action 模式）。
  对 `bot-app` 链路调 action 模式会被**立即拒绝**（否则会静默挂到超时）。
- **M16 档案层已落地**（§24.2/§24.11，见 §6.2）：人物/群/话题/self/会话五档档案 + 模型驱动写入（`onebot_memory`）+ 只读入口（`onebot_person`/`onebot_sessions`/`onebot_topic`）；**曾用名**由代码从 `names[]` 历史翻出（进人物卡、可反查），**话题关联**只接明写的引用（`reply` 指到话题里已有消息）。**仍未实现的部分**：话题的**语义**归属仍只由模型显式维护——代码不猜"这几句像在聊同一件事"，那属于 §23.5 的判定，猜错一次就把无关的事塞进同一条线。
- **记忆条目落盘已落地**（§24.10，见 §6.2）：`MemoryStore` 接上同一个 `JsonStore`，落 `<storageDir>/memory/store.json`；`add`/`modify`/`remove` 只排进防抖队列（1.5s 合并写），落盘失败只记日志不抛，重启后逐条 hydrate 且 **id/时间戳/来源/可见性都读得回**（id 读不回模型就没法 `modify` 昨天那条），坏行跳过而不废整份文件。`storageDir: ''` 或 `persist: false` 时自动退回纯内存。**至此**档案、L1 聊天记录、能力结论与缓存、用法表、提醒账本、记忆条目、**L2 会话卡**七样都落盘。
- **M18 主动回忆已落地**（§24.6/§24.7，见 §6.2）：代码只把**还没兑现的承诺**连同时间线索当事实交出去（`lib/memory/cues.js` 挑、`renderCues` 渲染成陈述句），提不提由模型判断；原设计里的规则化触发与指数退避定时器**已删除**，只留一个防骚扰安全阀——同一条承诺 24 小时内最多进一次 prompt（`memory.reminders.*`，账本落 `<storageDir>/reminders.json`），唤醒失败不算提过。隔离在挑选时再生效一次，衰减（`lib/memory/decay.js`）只影响检索排序与去留、不删数据。
- **M17 聊天记录检索已落地**（§24.9，见 §6.2）：`onebot_recall` 一个工具多种问法（关键词/按人/时间窗/段类型/按人分组/只看没结的话题），中文按滑动 bigram 索引与切词（两字词搜得到长句），检索**逐条过 `isVisible`** 并把被挡条数回在 `denied` 里，`scope: 'all'` 越界检索默认降级（带 `note`）或按配置要求 `confirm`。L1 原始层落 `timeline/<linkId>/<yyyymmdd>.jsonl`，`index.sqlite`（FTS5）只是可重建的索引，`node:sqlite` 不可用时降级为内存倒排索引。淡忘用 `lib/memory/decay.js` 的强度公式**降检索权重而不是删数据**（`includeWeak: true` 仍翻得到）。
- **M15 已落地最小闭环**（§6.1）：时间线 → 会话卡 → **十二段**上下文装配 → 批量唤醒 → 会话 agent → `onebot_reply` → 出站，以及隔离级别与审计。档案、会话清单、L1 聊天记录、能力结论、用法表、提醒账本、**记忆条目**与 **L2 会话卡**都已落盘。L3 Capability 注入**已生效**（见 M7-① 条）。**仍未实现的部分**：L1 只追加、启动时**不回放进内存环**（这是刻意的：回放会把整条历史重新变成"现在"），所以重启后"最近窗口"这一段是从空开始的——会话卡有落盘那份兜底，但逐条窗口没有；真要让窗口也跨重启，得引入"从 jsonl 取尾部 N 条并标注时间"的机制，目前没做。
- **§26 若干聊天能力已落地**（人设 / 聊天管理命令 / 表情包库 / 图片增强 / 二次元识别 / 生图，见 §4 配置表与 §6.2）：
  - **①人设**：预设库 + 会话绑定落盘；`/set_role` 走**会话私有分叉**，改一个群不会泄漏给共用同一预设的其他群。**未实现**：预设的继承/组合（现在是一次性复制，父预设后续改动不会自动跟到分叉上——这是有意的，否则"这个群的特殊设定"会被别人的编辑悄悄改掉）。
  - **②聊天管理命令**：`/help` `/status` `/presets` `/set_preset` `/set_role` `/preset_role` `/memes` `/reload_meme` `/perm` `/model` `/vmodel` `/reset`（**这里写的是默认前缀 `/`**；回话里的命令一律按 `chatCommands.prefix` 渲染——改成 `!` 就回 `!model …`、`!status …`，见 §9），全部走 `chatCommands.superUsers` 超管闸门。**枢纽不吞消息**：命中时它自己回一条，同一条消息**照常投给下游**（`/` 是公共前缀，下游有同名命令就两个都触发——不替下游决定什么命令"该由谁处理"），被跳过的只有"喂给模型"这一步；`!!` 是"连枢纽那条回话都不要"的让路前缀（消息照常转发）。**未实现**：命令表不可自定义（想加命令得改代码）；没配 `superUsers` 时整条链**沉默**（不猜谁是管理员）。`/perm` 是 `m14477` 加的：看或改**枢纽自建的那个 agent 会话**的权限预设——会话 id 是 `onebot-hub:<会话键>.a<时间戳><随机>`，也就是**本次激活**那一个（`m33779` 之前这里写的是无后缀 id，而 `964ddcf` 之后真正在跑的会话早就带后缀了，于是命令永远"找不到会话"）。宿主里权限只能设在**已存在**的 `Session` 上，所以命令会先把会话建起来（用与唤醒同一套 setup，`onebot_reply` 工具一个不少），再经 `ctx.sessions.get(id)` + `ctx.permissionPresets.set(session, name)` 设上去。**权限故意不持久**（`m33800` 用户定案："每次会话给一次权限才安全"）：权限挂在 `Session` 对象上，而每次激活都是全新会话，所以下次唤醒自然回到部署默认——`describe` 与成功回话里都要把这条说出来。它**不动超管自己会话的权限**（插件做不到：`agents.create()/resume()` 的选项里根本没有 permission 字段），预设名不是部署里有的就**不改**并把可选项列出来。
  - **③社交能量（已移除，2026-10-08 用户要求"把社交能量系统移除吧"）**：原形态是每会话一个 `[0,1]` 的值，进 prompt、给 `onebot_invoke` 当代调闸门。**未实现**：没有跨会话的"整体作息"（每个会话独立，所以"它今天心情不好"其实只是这个会话被聊累了）、没有长期情绪曲线（只有回归基线 + 噪声）。
  - **④表情包库**：**agent 决定收不收、agent 自己写简介**（aigf 式"值得才收"判断进 prompt；`add` 必须带 `brief`，清单只显示一行简介、`get` 看全文）、`onebot_reply` 按 id 发、容量硬上限自动淘汰、`onebot_memes` 可整理。**未实现**：不做**自动**按关键词配图（发不发、发哪张由模型判断——代码替它决定"这句话配这张图"是拟人化最容易翻车的地方）。
  - **⑤图片增强 / ⑥二次元识别 / ⑦生图**：看图链一次读字节、描述写回人话文本、识番并进同一句、GIF 转 sprite sheet 再交给视觉模型、`anime.backend: 'off'` 即停机；生图按 `imageGen` 配置调后端并**每轮硬上限**。**未实现 / 依赖外部**：识番与生图都要外部服务（AnimeTrace / 自建接口 / 绘图后端），没配就明确说"未启用"；`#shrinkImage` 只处理 PNG/GIF（JPEG 不为它引解码器，返回 null 走原图）；生图只出图，**不能编辑已有图片**（`reference` 只是透传给后端的一个参数，能力取决于后端）。
- **配置 UI 已落地：宿主侧标 `volatile` + 自带浏览器半侧页面**（见 §4 表头与 §6.2「配置 UI」）：`Config` 的每个叶子字段标 `volatile`（凭据另标 `role('secret')`），`client.js` 注册进 `settings.section`，在「设置 → **OneBot 枢纽**」里按配置族分组列出全部字段，**每个字段都有人话**：中文名 + 下方一句说明（`lib/client.js` 的 `FIELD_TEXT`，键是**完整配置路径**——按最后一段查表会撞车，`enabled`/`limit`/`timeoutMs` 在好几族里含义完全不同），同时并列显示完整配置键（用户要拿它去 `cordis.patch.yml` 里对照），过滤框同时认配置键与中文名；**取值封闭的字段是下拉列表**（`preset`/`deliveryMode`/`agent.mode`/`vision.mode`/`anime.backend`/`memory.isolation.*` 共 8 个键，选项与标签写在 `lib/client.js` 的 `ENUM_OPTIONS` 里，另有"自定义…"逃生口：当前值不在预设里就如实列出、不静默改写），过滤框 + 未保存计数 + 逐字段"撤销/恢复默认"（**例外**：`upstreamListen`/`downstreamTargets` 没有默认值，只有"撤销"，见 §9 的对应条目），保存经 `ctx.configForms.mutate()` 写进 profile 的 `cordis.patch.yml` 并经 `fiber.restart()` 即时重挂。**`FIELD_TEXT` 与 schema 的对账由 `test/load-check.mjs` 钉住**（真 schema 的 135 个叶子 → 少一条 / 多一条 / 哪条没中文都红），因为客户端半侧不能 import 宿主代码，这两份只能靠测试保持一致。**已知粗糙 / 未实现**：JSON 字符串字段（`actionPolicy`/`chatCommands.superUsers`/`capability.writeAllow|dangerAllow`/`memory.isolation.overrides|trustedGroups`/`scan.extensions`）是多行文本框，要照 JSON 写——**没有**拆成结构化表单（那要先改 Config 类型，而现有 profile 里已经存着 JSON 字符串，拆型会牵动兼容）；**唯一的例外是 `downstreamTargets`**（"连多个下游"的入口，见 §19）——它是行编辑器，但底层仍写回同一个 JSON 字符串；没有把 41 个分组折叠/搜索之外的导航优化（没有"常用项"提炼）。改插件的 `lib/*.js` 之后要重启 DSH 才会加载新代码（进程内 ESM 缓存），但 **`client.js` 有热更新**（宿主 `fs.watchFile`）——刷新页面即可；设置页改的是**配置值**，不需要重启。
- **扫描下游源码不再靠插件工具：位置交给 agent 自带工具（2026-10-07，`m14112` → `m14477`；2026-10-08 用户要求"插件的扫描下游的工具也可以移除了"，`lib/scan.js` 与 `onebot_scan_code`、`scan.*` 配置已整体删除）**：用户的要求是"不需要配置工具给它，只需要在 prompt 中告知下游 bot 位置并给权限即可，agent 可以用 dsh 自带的工具进行分析，权限由 superuser 授权"；后来（`m14477`）追加三条：**允许设置多个范围**、**超管能用指令给会话权限**、**下游地址不必一直在 prompt 里，agent 需要时用工具取**。当前形态：配置族 `code` 只有一项 `code.scopes`（JSON 数组 `[{"name":"下游A","path":"D:/x"}]`，设置页是行编辑器；也认一行一个路径的纯文本，`备注 = 路径` 也行），`parseCodeScopes()` 三种写法都认、按路径去重、**坏 JSON 不丢配置**（正则抠出 `"path"` 值救回来）；**路径一个字都不进 prompt**——`buildHubGuidance(hub.config)` 只在配了范围时加一句"要知道位置就调 `onebot_code_scopes`（可能有多个下游）"，没配就一个字都不写（不花 token），也不再拼 `agent.guidance`（原 `buildCodeRootsPrompt()` 已删）。新工具 `onebot_code_scopes`：无参数、**始终注册**（不受 `scan.enabled` 影响），逐条 `stat` 后回 `{name, path, exists, kind}`——`kind` 是 `dir`/`file`/`other`，不存在就 `missing` + `error` 里的错误码，没配就回 `count: 0` + "去问超管，别猜路径"；**它只回答位置，不读文件**。`/perm [预设名]` 是给"给权限"那句话的入口：宿主里权限只能设在**已存在的 `Session`** 上，所以命令先用 `Mind.ensureAgent()`（与唤醒同一套 setup，`onebot_reply` 工具一个不少）把本次激活那个会话（`onebot-hub:<会话键>.a<时间戳><随机>`）找出来（或用 `Mind.ensureAgent()` 建起来），再 `ctx.sessions.get(id)` → `ctx.permissionPresets.set(session, name)`；**权限只对这一次激活有效**——下次唤醒是全新会话、自动回到部署默认，这是 `m33800` 用户要的（"每次会话给一次权限才安全"），所以命令的回话里会明写这一点。`m33779` 修的真机 bug：它以前按**无后缀** id 去 `sessions.get()`，而 `964ddcf` 之后在跑的会话 id 每次激活都带 `.a…` 后缀 —— 命令只会回"找不到它，改不了权限"；`test/load-check.mjs` 现在用"只认带后缀 id"的假 `sessions` 钉住这个回归（并断言它一次都没问过无后缀 id）；没给名字就只报现状（`catalog().options` 列可选项、`current(session)` 报当前值），名字不在部署里就**不改**并列出可用项，服务缺了就直说。**"给权限"的边界要说清**：实测宿主 `agents.create()/resume()` 的选项里**没有** permission/sandbox 字段（只有 `meta.agentPreset`/`meta.cwd` 与 `agentOptions`），所以插件**只能**改自己建的那个会话，**动不了超管本人会话的权限**——与用户"权限由 superuser 授权"一致。自带的静态扫描器因此**默认关**：`scan.enabled: false` 时 `onebot_scan_code` **根本不注册**（工具数 27 → 26）。设置页：`FIELD_TEXT` 的 `code.roots` → `code.scopes`（改由行编辑器渲染，`LIST_EDITORS` 加 `code.scopes`，列 = 备注 + 路径；`renderListEditor` 按 `kind` 分派清洗/新增/空文案/标题，`downstreamTargets` 也补了 `kind: 'targets'`），`FAMILY_LABELS.code` 改成「下游源码范围（多条；agent 需要时取）」，`onebot_hub_status` 的 `code` 段键名改为 `scopes`；schema 叶子与 `FIELD_TEXT` 键**都还是 131**（重命名，不增不减）。回归：`test/load-check.mjs` 56 项（范围解析三种写法/去重/坏 JSON 救援、指导段含工具名但**不含路径与备注**、`onebot_code_scopes` 对 dir/不存在路径分别报 `dir`/`missing`、默认配置实例工具 26 个且无 `onebot_scan_code`）、`test/chat-commands.mjs` 29 项（`/perm` 的会话键透传与中文别名、服务缺失降级）、`test/client-render.mjs` 14 项（范围行编辑器的加/删/写回 JSON、空数组渲染成"0 条 + 添加"）、`test/client-manifest.mjs` 13 项（`code.scopes` 列只认 `name`/`path`）。
- **策略模式补齐：`both` / `drop` / `readonly` 真的按说的做（2026-10-07）**：自查（用户问"这五个 preset 到底怎么处理消息"逼出来的）发现四处**文案跑在实现前面**：① `both` 在 `#handleDownstreamAction` 与 `#routeOutbound` 里都和 `relay` 落进同一个分支——`bridge` 预设**实际等于 `relay`**，从不广播；② `drop` 根本没有 `case`，落进 `default` 后**行为等同 `capture`**（还照样给虚拟 `message_id`）；③ `shadow` 的 `event.readonly` **全 lib 无人读**，配置里的 `readonly` 又根本不在 schema 里（`config.readonly` 恒为 `undefined`）；④ `describePolicy` 报出的 `captureAll`/`deliverToSelf` **不是配置项**（永远 `undefined`，后者是真实字段 `deliverMessageSent` 的重复名字）。用户「补齐吧」后的改法：`Hub` 新增 `get readonly()`（读 `policy.event.readonly === true`），`config.readonly` 变成**真配置项**（schema `z.boolean().default(false)` + `resolveConfig` 透传），语义是"**只能打开、关不掉预设自带的那份**"（`shadow` 的定义就是只读，让配置把它关掉会造出"影子观察却能说话"的矛盾状态；想不只看就换预设）；`Mind` 加三道闸（`observe()` 里记一条 `reason:'readonly'` 就返回、`flush()` 里批次照轮转但不往下走、`deliver()` 最后一道闸一个字节都不发）与 `stats.readonly` 计数；`#routeOutbound` 的 `both` 与 `mirror` 通过 `extra` 把镜像条数交还下游（`virtual-world` 只透 `extra` 下的字段，出站路由的内部标记不外漏），`drop` 回 `__silent` 哨兵让 world 回**连虚拟 `message_id` 都没有**的成功空壳（与 `capture` 的分界就在这个句柄上）；命中命令时只读只记时间线不代答，且钩子的 `silent` 保持 `null`（不冒充"已回话"）。回归：新增 `test/policy-modes.mjs`（18 项，纯函数 + 真 ws 上下游端到端），`test/load-check.mjs` 55 项（`readonly` 是真字段、`shadow` 关不掉、`describePolicy` 不再报那两个幽灵名），README §5 的预设表从"用途"改成**"具体是什么行为"**。
- **监听地址与路径合并（2026-10-07）**：删掉 `upstreamListenPath`，`upstreamListen` 一项写完整——`127.0.0.1:14514/onebot/v11/ws`（也认 `ws://127.0.0.1:14514/…` 这种完整 URL；**不写路径 = 只接受根路径 `/`**）。理由：路径本来就是"这个监听地址的一部分"，拆成两项只会让人改了地址忘了路径，然后对着 `close(1008)` 发呆。**刻意不补默认路径**：偷偷补一个 `/onebot/v11/ws`，就会出现"我明明写的是 `127.0.0.1:14514`，它却只接受 `/onebot/v11/ws`"这种查不出来的错配——比不监听更难排查；写什么就是什么，错配时日志里会直接打出"期望路径"。兼容：老 profile 里残留的 `upstreamListenPath` 会被 schemastery 原样留着（不报错、不进设置页、不再参与解析），`test/load-check.mjs` 把"解析认各种写法"与"旧键不再生效"都钉住了。
- **两项刻意的"没有默认值" + 这两行不给「恢复默认」（2026-10-07）**：`upstreamListen` 与 `downstreamTargets` 的 schema 里**不写 `.default(...)`**——没配过的 profile 里这两项**根本不存在**（不是 `''`、不是 `'[]'`），因为"默认监听某个端口"或"默认连某条下游"都是替用户猜他想要什么，而这两项天生就是要显式填的。运行时不猜：`resolveConfig` 兜底成"不监听 / 没有下游目标"，老 profile 里残留的 `''` / `'[]'`（旧默认值）也照样读成空。代价是设置页会失去这两行（schemastery 解析后键直接消失，`lib/client.js` 就渲染不出来），所以页面侧用 `ALWAYS_FIELDS` 给它们补空行（`upstreamListen` 空串控件、`downstreamTargets` 一条 `ws-dial` 空行），并且用 `NO_RESET_KEYS` **去掉这两行的「恢复默认」按钮**（本来就没有默认可恢复，只留「撤销」）；其余字段照旧。回归：`test/load-check.mjs` 拿 `Config.dict.<key>.meta.default === undefined` 断言并以 `upstreamUrl`/`preset` 当对照；`test/client-render.mjs` 断言"把这两个键从值里删掉后两行仍然渲染"以及"`user` 里它们没有恢复默认按钮、同一次渲染里别的字段有"。
- **下游目标不写"对方账号" = 与上游相同（2026-10-07）**：`downstreamTargets` 里每条目标的 `selfId` 现在可以留空——留空就取 `upstreamSelfId`（用户要求）。这条链路上"对方（app）是谁"因此默认与上游同一个账号：`X-Self-ID` 用手上游账号握手（`ws-dial`/`http-post`）、事件重签 `self_id` 也变成**原样透传**（`transparent` 投递模式的常见诉求）。`normalizeTargets(raw, { defaultSelfId })` 是唯一入口，`resolveConfig` 把 `upstreamSelfId` 传下去；**上游账号也没配**时没有身份可报 → 这条目标**不丢**、先标 `pendingAccount` 不建链，等 hub 学到账号再补建（见下一条；不猜一个账号出来），监听型（`ws-listen`/`http-api`）本来就不需要，照常保留。`id` 只认**显式**写的 `selfId`：没写就用 `host:port`——否则几条都走默认账号的目标会互相挤成 `#2`/`#3`，寻址时根本分不清谁是谁（顺带修了旧代码 `entry.id ?? selfId ?? …` 的空串漏洞：以前监听型不写 selfId 会得到 `id: ''`）。回归见 `test/load-check.mjs`（解析规则）与 `test/multi-downstream.mjs` 的 T9（真拨号 + 真透传）。
- **上游账号自动学 + 下游"等账号"的链自动补建（2026-10-07）**：原来的顺序问题是死的——下游默认账号在 `resolveConfig`（**解析配置那一刻**）就算好，而那时上游通常还没连上，`ws-dial` 的 `X-Self-ID` 又是**握手时**就要发出去的；于是"上游账号没配"会让"不写对方账号"的下游目标一起失效。现在 `Hub` 自己学账号（`learnUpstreamAccount(selfId, source)`）：三条路——监听模式下对方握手头里的 `X-Self-ID`（`UpstreamListener` 新增 `onIdentity` 回调，`lib/link.js` 的 `#attach` 里上报）、**上游每条事件的 `self_id`**（最省事的一条，不发额外请求）、`index.js` 的身份探测 `get_login_info`（探测门槛顺势放宽成"没写账号、或没写昵称"）。账号从"未知"变"已知"那一刻，`#adoptUpstreamAccount()` 把那些 `needsUpstreamAccount()` 的目标——`ws-dial`/`http-post` 型且 `selfId` 为空——真建起来（**只补建还没建过的**，所以不会打断已有连接；id 用地址，`down:…` 寻址不变）。**配置优先**：显式写了 `upstreamSelfId` 就绝不被观测推翻，不一致只回一条 `reason: 'config-wins'`；账号**变了**（重连换号）只记日志，不重建已建的链路。状态里新增 `upstreamAccount: { selfId, source: 'configured'|'learned'|'unknown' }`，目标那条在等账号时带 `pendingAccount: true` 与一句 `note`——"在等账号"和"连不上"必须分得清（后者才是故障）。回归：`test/multi-downstream.mjs` T10（不建 → 学 → 补建 → 握手头/事件 `self_id` 都是学到的账号 → 状态变 `learned` → 配置优先），`test/load-check.mjs` 的 `normalizeTargets` 用例改成"账号未知时**不丢条目**、标 `pendingAccount`、不编造账号"。
- **下游连接面：四种形态 + 统一地址（2026-10-07，§19）**：一个 hub 可以同时挂 N 条下游，每条一个 `type`——`ws-dial`（默认，我们拨过去）｜`ws-listen`（我们监听、对方拨进来）｜`http-api`（我们提供 HTTP API）｜`http-post`（我们把事件 POST 给对方），别名 `ws-reverse`/`ws`/`http` 也认（LLBot 的词汇）。**地址一律 `host:port/path`**（scheme 可省，按类型补 `ws://`/`http://`；`wss://`/`https://` 走 TLS；不写路径 = 根路径 `/`），**写什么就是什么**。`ws-listen`/`http-api` 由 hub **自己在那个端口上监听**（`lib/link.js` 新增 `DownstreamHttpListener`：一个目标一个 http 服务器，upgrade 交给该目标专属的 `DownstreamEndpoint`，HTTP 请求按 `POST <path>/<action>` 灌进**和 ws 下游同一条 action 管线**）；因此删掉了 `downstreamPath` 与"挂在 DSH webServer 上的下游端点"——配置里写的端口必须真在听。`http-post` 用 `fetch` + 自己的 AbortController（超时定时器 unref 并清掉，不留活 handle）。状态里每条目标都报 `type`/`url`/`listening`/`upgrades`/`requests`/`rejected`/`posts`/`failures`/`lastError`。测试见 `test/multi-downstream.mjs`（23 项：广播、按 id 寻址、断线重连、三种新形态与 token 拒绝）。
- **多下游（§19，2026-10-07）**：一个 hub 可以**同时连多条**下游，像 LLBot 的 `ob11.connect[]`。配置仍是 `downstreamTargets` 这个 JSON 字符串（**schema 没动**，profile 里已存的值兼容），每条目标：`id`（唯一键，缺省 = 显式写的 `selfId`；没写 selfId 就用 `host:port`，同 key 自动 `#2`）、`type`（四种形态，见上一条）、`address`（统一 `host:port/path`，旧的 `url` 仍然认）、`selfId`（**不写 = 与上游账号相同**，见 §4 该行；上游账号也还不知道时先留着、等学到账号自动补建，见上上条）、`nickname`、`accessToken`、`enabled`（配好但先不连）、`reconnectInterval`（这条自己的重连间隔）。运行时改动：`#dialers` 从"按 selfId"改成**按 id**（同 selfId 两条不再互相覆盖/泄漏），`#attachDownstream` 把算好的 `linkId` 写进 `session.linkId` 并贯穿上下游帧处理与 `#resolveDownstream`（`down:<id>` / 裸 `<id>` / 裸 `<selfId>` 三种写法都认），`downstreamLinks` 现在**把配了没拨、没连上的也列出来**（带 `connected/enabled/url/connects/reconnects/lastError`）——多下游最容易踩的坑就是"状态里空空如也，分不清是没配还是连不上"。上游事件照旧**广播给所有已连上的链路**（`#dispatchUpstream` 的循环，逐条 `retagEvent` 重签 self_id）。设置页里是**行编辑器**（加/删/逐条停用/逐字段填 + 「以 JSON 编辑」逃生口）。测试：`test/multi-downstream.mjs`（15 项，自足、不需要 NoneBot）+ `test/load-check.mjs` 的 `normalizeTargets` 用例 + `test/client-render.mjs` 的行编辑器用例。
- **M13 能力面：agent 侧 + 下游只读侧 + 管理动作侧已落地**（§6.2）：`onebot_call` 通用通道 + `onebot_caps`/`onebot_profile`/`onebot_group`/`onebot_members`/`onebot_avatar`/`onebot_media` 类型化封装、三分法闸门、实测能力注册表、只读 TTL 缓存、retcode 中文映射、连接后自动探测实现端身份；`bot-app` 型下游的只读请求也走同一条能力面（与 agent **共享一份缓存**，答不了才回退虚拟世界，策略拒绝不回退，开关 `capability.downstreamReads`）；群管理有类型化入口 `onebot_admin`（13 个 op，**两段式**：先预演给出人话 `willDo` 与闸门结论、不下发字节，`confirm: true` 才真发，且不能绕过闸门）。L3 Capability 注入已随 M7-① 落地（能力段按学到的用法渲染，见 §6.2）。
- **M14 媒体与段语义化已落地**（§23.6/§22.6，见 §6.2）：`lib/segments.js` 把段结构渲染成人话（@换称呼、引用带被引原文、图片/语音/文件/表情/卡片/合并转发各有语义、未知段给占位），`lib/media.js` 把会过期的上游 URL 换成 durable ref（字节落 `<storageDir>/media/blobs/<sha256>`，同时登记宿主 `attachments` 拿 `attachmentId`；语音试 `fetch_ptt_text`/`voice_msg_to_text` 转写，取不到就诚实标注"听不了"）。**转发保真与文本人话是两条并行的线**：下游收到的一直是原封不动的段数组。看图（`lib/vision.js`）两种手段都已落地：`segment` 把图作为内容段交给 agent（模型不支持图片输入就降级），`describe` 由 hub 直接叫一次视觉模型写描述、按字节 sha256 缓存、写进 L1 文本与会话卡，`vision.mode: 'off'` 可整体关掉。
- **M6 回合配对已落地**（§16.4/§16.5，见 §6.1/§6.2）：`lib/turns.js` 把"哪条消息触发了下游什么"配成 `Turn{trigger, outcomes, responders, silent, latencyMs}`，`onebot_turns` 是只读入口（`onlyResponsive` 直接给 §17.2 的候选来源）。窗口内新消息**提前封口**、挂不上触发的动作进 `unsolicited`、只落封口的回合到 `turns/<linkId>.jsonl`。**仍未实现的部分**：M10 的 Turn 级判定仍由 `lib/mind.js` 的 `isDownstreamResponded`（按 `sessionKey` + `openedAt`）负责——两处共用事实但职责不同（一个挡在唤醒前，一个事后解释）；§16.6 里 `onebot_turns` 的 `linkId?` 参数已落地为**单链路诚实版**（给的值对得上才作数，对不上回 `ok: false` 并说明本实例接的是哪条——不是静默忽略；跨链路筛选得等真有第二条上游，那时起多实例或多链路路由才有意义）。
- **M7-①②③ 用法学习已落地**（§17.1–§17.5，见 §6.1/§6.2）：`lib/learn.js` 维护一张 Downstream Capability Map——hub 从回合配对里机械地攒候选、推断各家真实前缀、数观测次数，语义判断（这是不是命令、怎么用）由 agent 用 `onebot_capabilities` 写回来；到 `learn.threshold` 才 `active`，没复现先 `stale` 再 `forgotten`（**降置信而不是直接删**）。第二类证据是**代码声明**：`onebot_scan_code` 只读扫下游源码（**`scan.enabled: true` 才挂**；默认这条路是"把源码位置写进 prompt，让 agent 用自带文件工具读"，见 §9 首条）（Python 走 `ast.parse`，拿不到就退回正则面），把 `on_command`/别名/`COMMAND_START` 并进同一张表，冲突时观测优先（`source: 'both'`）。落盘沿用 M13-③ 那份 `capabilities/<linkId>.json`（新增 `commands` 字段），并且**已接进上下文装配**（L3 注入不再是空的）。第三件是**先预测再动手**：`onebot_relay_probe` 默认只按这张表回答"这句话会不会触发下游"，不发任何东西。**仍未实现的部分**：`linkId?` 已落地（与 `onebot_turns` 同一套：对不上就明确报不匹配；`onebot_relay_probe` 的 `link` 只决定真发投给谁、`linkId` 才用来限定上游），跨链路查表仍要等多上游实例。
- **下游心跳已落地**（§19）：`DownstreamSession.startHeartbeat()` 每隔 `downstreamHeartbeatMs`（默认 30s）推一条 `meta_event: heartbeat`（`self_id`/`interval`/`time`/`status.online`，`status.online` 取上游是否连着）。**只发给 `implementation` 型**链路——对端把 hub 当 bot 应用、按协议它在等心跳；`bot-app` 型（NoneBot 这类）实测不认也没必要，一个字节都不发。`downstreamHeartbeatMs: 0` 即整体关掉；`close()` 里先停表再关 socket（否则心跳会往死链路上打）。心跳检测（对上游）仍是原来的 `heartbeatTimeout`，两者互不干扰。
- `synthesize` 投递模式保留了配置项，但按方案定位是非默认的危险路径。
- `virtualizeMessageId` 默认关闭：同一 `message_id` 广播给多个下游时可能相互冲突，需要时再打开。
- **改本地插件代码必须重启 DSH（实测）**：DSH 进程内对插件模块走 Node ESM 模块缓存——改 `lib/*.js` 后，即使把 profile 条目 `disabled` 切 `true→false`（或直接改 `cordis.patch.yml` 触发重新 apply），跑的还是缓存里的旧模块；用工具 touch 文件也不会触发重载。只有重启进程（或走会清缓存的重载入口）才加载新代码。排查时可看 `onebot_hub_status` 里 `agents.pool.stats` 的 `lastError` 判断跑的是不是新代码。
- **`createUserMessage` 契约（踩过坑）**：`@deepseek-ai/dsh-llm` 的 `createUserMessage({content, source})` 要求 `content` 是**内容段数组**（`[{type:'text', text}]`）且 `source.kind` 必填；传裸字符串会直接抛（症状：会话文件只有 174 字节的 session 头、`pool.created` 有值但 `turns` 为 0、`pool.errors` 递增）。`lib/agent/pool.js` 已按官方用法（`dsh-onebot`）修正；`test/stubs/dsh-llm.mjs` 与 `test/m15-e2e.mjs` 的假宿主都会校验这个形状。
- **`ctx.agents.create/resume` 返回的是句柄，不是会话（踩过坑）**：宿主返回 `{ agent, dispose, … }`——`followup` / `whenIdle` 在 `handle.agent` 上，`dispose` 在句柄上（官方用法是 `const { agent } = entry.handle`）。我们一开始把返回值当会话用，症状是 `agent.followup is not a function`。`lib/agent/pool.js` 的 `ensure()` 已做 `handle.agent ?? handle` 兼容、`dispose()` 优先调句柄；两个测试的假宿主现在都**照真形状返回句柄**，这类错不会再漏过测试。
- **上游方向不是想当然的（实测纠正）**：`ws://127.0.0.1:14514/onebot/v11/ws` 并不是"实现端的正向 WS 服务端"，而是 **LLBot-Desktop 的反向 WS 拨号目标**——`D:\LLBot-Desktop-win-x64\bin\llbot\data\config_3371846367.json` 里 `ob11.connect[]` 唯一 `enable:true` 的一项是 `{"type":"ws-reverse","url":"ws://127.0.0.1:14514/onebot/v11/ws"}`，正向 WS（3001）与 HTTP（3000）全是 `false`，3080 只是它的 WebUI（`/onebot/v11/ws` 返回 404）。这种实现端**主动拨出来**，所以必须用 `upstreamListen`（hub 监听 14514）而不是 `upstreamUrl`（hub 拨号）。判断口诀：`type: "ws-reverse"` = 它拨出来 = 我们监听；`type: "ws"` = 它监听 = 我们拨号。
- **心跳会把模型白白叫醒（已修）**：`meta_event` 这类非消息事件以前也会 `batch.push()`，窗口（`batchMs`，默认 8s）到期后由 `scanDue` → `flush` 照常唤醒 agent——实测线上每条 60s 心跳都跑了一个模型回合（`onebot-hub:other%3Ameta_event` 会话 `turns` 一直涨）。现在 `Mind.observe` 先做一次"值不值得叫人"的前置判定：`self` / `mode:observer` / `kind:*`（心跳、未开 `wakeOnNotice` 的通知）**不入批量窗口**，时间线照记。`test/m15-e2e.mjs` 有对应断言。
- **最近窗口的"我"判错了（已修）**：`lib/memory/assembler.js` 的 `renderWindow` 曾用 `e.selfId` 判"是不是我说的"，而**入站事件的 `selfId` 是事件里的 `self_id`（= 本 bot 账号）**，于是自己收到的每条消息都被渲染成 `我：…`（实测把用户私聊的 "111" 写成 `我：111`，模型很可能因此当成自己的回声而不回复）。现在改为按**说话人** `e.actor.user_id` 判定，只有 `direction === 'hub-out'` 或说话人就是自己才标"我"。
- **诊断用 `agents.lastTurn` + 会话账本（§21.8）**：真宿主的 `session.v4.jsonl.zstd` 要等会话关闭才落盘（实测跑完一轮仍是 174~313 字节、只有 session 头），所以光看 `sent: 0` 分不清"模型没调 `onebot_reply`"还是"调了没发出去"。`mind.stats.lastTurn` 记 `{sessionKey, at, reason, ok, error, hadReply, spokeFrom, reply, sent, retcode, diag}`。`diag` 来自**宿主自己的会话账本**：插件订阅 `ctx.on('session/event', (session, event) => …)`（post-commit 的追加 feed），按 `session.id` 前缀 `onebot-hub:` 认领并反解 agentKey，记下 `assistant/message` 的正文、`tool/call`、`tool/result` 的错误、`turn/end` 的原因。订阅挂了**两条**：root 级一条（依赖事件是否冒泡到插件根作用域），会话作用域一条（`setup(agentCtx)` 里的 `agentCtx.on`，并用 `agentCtx.effect` 随会话释放）——`lastSetup.feedSubscribed` 就是后者的落地情况；两条同时收到同一事件时按 `event.seq` 去重（同一会话内 seq 单调，不去重那句话会被发两遍）。为什么非有它不可：`Agent.kick()` 是 `try { while (await this.turn()); } catch (_error) {}`，**回合内的模型/工具错误被静默吞掉**，`whenIdle()` 解析 ≠ 回合健康（DSH 文档原话："`whenIdle()` does not mean one follow-up finished"）。`test/m15-e2e.mjs` 覆盖"回合以 error 结束时原因留在账本里""工具调用与结果留痕"，`test/load-check.mjs` 覆盖两条订阅与 seq 去重。
- **发言兜底 `agent.speakAssistantText`（默认开）**：宿主 agent 的**最终回复文本就是它的发言**——模型没调 `onebot_reply` 并不等于"它选择沉默"，上一轮的真机现象（`toolRegistered: true` 却 `hadReply: false`）就是被当成沉默处理的。现在 `Mind.flush` 在"没有工具候选 + 唤醒成功 + 本轮账本里有 `assistantText`"时用 `reply.capture({text})` 把这段话发出去，`spokeFrom` 记为 `assistant-text`；工具候选仍优先（`tool`）。不想说话的表达方式：整句括号旁白（`（不回复）` / `（沉默）`，或"（已回：…）"这类自述收尾，见 `isSilentMarker`——只认整句被括号包住，长度上限 24 字符，自述收尾不受此限），或把 `agent.speakAssistantText` 关掉退回"只有工具能发言"。提示词随之改成诚实的说法：`onebot_reply` 的 description 明确"你写在普通回复文本里的内容**同样**会发出去，这个工具是为了精确控制（附图/引用）"，会话作用域提示词（`systemPrompt.context`，name `onebot-hub:reply`，order 110）同理，并说明"不该开口就只写一句括号旁白或干脆不写"。`test/m15-e2e.mjs` 覆盖文本兜底、工具优先、括号旁白静默、开关关闭四种情形。
- **诊断用 `agents.lastSetup`**：`agentCtx` 作用域里的回复工具是通过 `agentCtx.tools?.register?.(...)` 注册的，**注册失败是静默的**——真宿主若不暴露 `agentCtx.tools`，模型就没有任何出口，只能写普通回复文本，症状和"它自己决定沉默"完全一样（都是 `hadReply: false`）。现在 `setup` 把结果写进 `mind.stats.lastSetup`：`{sessionKey, hasToolsApi, hasPromptApi, promptOk, toolRegistered, toolError, feedSubscribed}`，`onebot_hub_status` 的 `agents` 段可读；注册失败会记 `toolError` 并打日志。`test/load-check.mjs` 有两条断言分别覆盖注册成功与"没有 tools 时必须留痕"。
- **`source.kind: 'plugin'` 会让整轮在写会话日志时就死掉（已修，真机事故）**：唤醒 agent 时 `createUserMessage({content, source})` 的 `source` 原本写成 V3 时代的 `{kind:'plugin', plugin:'dsh-onebot-hub', form:'notice', summary}`。`createUserMessage` 本身不校验形状，**到事件被写入 v4 会话日志时才拒**：`lib/types/message-sources.js` 的 `source()` 明文 `if (… || source.kind === 'plugin') throw new SessionFormatError('format v4 message requires a producer-owned source kind')`。症状极具迷惑性——`whenIdle()` 照常解析、`pool.errors` 为 0、`spokeFrom: 'none'`，只有 `lastTurn.diag.turnEnd === 'error'` 配 `turnError` 才看得出来（模型压根没跑）。现在 `source` 是 `{kind:'onebot-hub', form:'chat', summary}`（生产者自己的 kind，元数据字段随意）；`test/stubs/dsh-llm.mjs` 与 `test/m15-e2e.mjs` 的假 `createUserMessage` 都照真规则拒绝 `kind: 'plugin'`，这条回归不会再溜过去。
- **会话被归档会让每一轮都静默地 `blocked`（已修，真机事故 #2）**：症状与事故 #1 几乎一样——`spokeFrom: 'none'`、`pool.errors: 0`、`lastSetup` 全好，只是 `diag.turnEnd` 从 `'error'` 变成 `'blocked'`。机制在 `@deepseek-ai/dsh-agent` 的 `AgentLoop.turn()`：`const decision = await this.preStep(target, { turn, step }); if (decision.kind === 'reject') { turnEnds = { kind: 'blocked' }; return false; }`——**blocked 就等于 `agent/pre-step` 被某个监听器拒绝**；而 `preStep` 里 `this.inbox.claim(...)` 已经先把消息领走，所以被拒时输入被**丢弃**（`accountsForClaim` 认为 blocked 也算消费）。拒它的插件是宿主的 `archived-session-gate`：会话只要在 `workspaceRegistry.archivedSessionIds` 里，每一步都 reject，模型请求从未发出。会话日志的样子极具辨识度（用 `test/_read-session.mjs` 解 `session.v4.jsonl.zstd`）：`turn/start` → `agent/inbox/spliced {removedCount: 1, inserted: []}` → `turn/end {reason: {kind: 'blocked'}}`，中间**没有** `step/start`、没有 `assistant/message`、没有 `request/header`。枢纽的对策不是"请用户别归档"，而是唤醒前自己 `unarchiveSession`：`AgentPool.wake` 的第一步就是 `await this.#unarchive(agentKey)`（`lib/agent/pool.js`），`lib/index.js` 从 `sctx` 取 `workspaceRegistry` 并**先查 `archivedSessionIds` 再决定要不要写盘**（未归档时 `unarchiveSession` 不写盘，所以常态零成本、幂等）；摘归档失败**不挡唤醒**（记进 `lastTurn.unarchive.ok === false`，这一轮照走）。`test/m15-e2e.mjs` 的 `scenarioArchivedSessionGate` 覆盖三种情形：被归档（`unarchive` 必须早于 `followup`）、未归档（`archived: false`、不写盘、不多算 `pool.stats.unarchived`）、`unarchive` 抛错（照常发言，错误留痕）。

- **模型调了工具、群里却收到它的收尾旁白（已修，真机事故 #4）**：真宿主里用户敲 `/status`，模型用 `onebot_reply` 排队了「在。`/status` 没动静不是我装死……」，群里收到的却是它收尾时写的「（已回：说明 `/status` 沉默的原因是超管名单为空，需要配置才生效。）」。根因是**回复候选只活了一轮**：会话级 `onebot_reply` 工具是在 `setup`（`lib/index.js` 的 `agentCtx.tools.register(makeReplyTool(reply, hub, log))`）注册的，而 `AgentPool.ensure()` 命中已有会话时**直接返回缓存、不再跑 `setup`**——工具因此永远握着**第一次唤醒那一轮**的 `ReplyBuffer`；偏偏 `Mind.flush` 每轮都 `new ReplyBuffer()` 并把它换进 `#replies`，于是工具写进旧缓冲、flush 读新缓冲，`reply.take()` 恒为 `null`，兜底逻辑（`agent.speakAssistantText`）就顶上来替它发言了。修法是让缓冲**跨轮稳定**：`Mind` 新增私有 `#replyFor(agentKey)`（没有就建、有就复用，工具拿到的引用从此不变）与公开 `releaseReply(agentKey)`，flush 改成 `const reply = this.#replyFor(agentKey); reply.clear();`（开轮前清掉上一轮没取走的候选，代价仅此），删掉原来的 `this.#replies.delete(agentKey)`。同时把 `isSilentMarker` 收紧：整句被括号包住**且以"已回/已回复/已发/已发送/已告知…"开头**的旁白一律按"不打算说话"处理（不再受 24 字符上限约束——真机发出去的那句有 30 多字）。回归用例：`test/m15-e2e.mjs` 的 `scenarioReplyBufferSurvivesSecondWake` 用同一个会话连唤醒两轮，断言 `pool.stats.created === 1`、`resumed === 0`、两轮都发工具内容且 `spokeFrom === 'tool'`（**先在旧代码下确认它会红**：把 `#replyFor` 换回 `new ReplyBuffer()` 后该用例 FAIL、142/143，改回来 143/143）。**操作教训**：用 `(Get-Content -Raw).Replace(...)` 做这种"临时改回旧代码"的实验时，必须先确认替换真的命中（`$raw.Contains($old)`——文件是 LF 而旧串写成 `` `r`n `` 时 `Replace` 静默无操作，测试照旧 PASS，结论完全不可信）；另外 `[System.IO.File]::ReadAllText("lib\\mind.js")` 按**进程 cwd** 解析相对路径，`cd` 到子目录后必须用绝对路径。

- **同一条消息被数成两条，模型以为用户说了两遍（已修，真机事故 #3）**：症状不在枢纽的日志里，而在**模型说的话**上——群里用户只发了 1 条 `/今日小猪`，模型却回"你连着发了两次 /今日小猪"（并且下游 bot 也只回了一次，说明上游确实只收到一条）。根因是**时间线的双视角**：`Hub.#deliver` 把上游事件转发给下游时，会以 `direction: 'downstream-out'` 再记一条同内容条目（带 `refs.upstreamLinkId` / `refs.upstreamMessageId`），它的 `sessionKey`、`actor.user_id`、`text` 与那条 `upstream-in` **完全相同**；而 `Mind.snapshot` 把 `timeline.bySession(sessionKey)` 的**全部方向**都喂给了会话卡（`buildDigest`）与最近窗口（`renderWindow`），于是同一句话被渲染两次、参与者计数也翻倍（实测会话卡"最近 4 条消息"里的两条用户消息各出现两遍）。修法是加一层**规范化**：`lib/capture.js` 导出 `isForwardMirror(entry)`（`direction === 'downstream-out'` 且带 `refs.upstreamLinkId` / `refs.upstreamMessageId`）与 `canonicalEvents(entries)`，`buildDigest` 与 `renderWindow` **入口处**各自过滤一次——纯渲染函数自我保护，不依赖调用方记得去重；时间线本身（`onebot_timeline`、`hub.timeline`）仍保留两个视角供追溯。注意判定只认"转发出去的上游消息"：下游自己推来的 `downstream-in` `send_*`（下游 bot 真的在说话）不是镜像，不能一起杀掉。`test/smoke-core.mjs` 覆盖判定与"卡/窗口各一次"，`test/m15-e2e.mjs` 的 `scenarioReply` 手工补上镜像条目，断言 prompt 里那句话出现 2 次而不是 3 次（卡一次 + 窗口一次）。

- **浏览器半侧的 inject 契约（真事故，2026-10-07）**：cordis 的 `ctx` 是反射代理，`vendor\cordis\src\reflect.ts:144` 对**没在 `inject` 里声明过的**服务属性直接抛 `cannot get property "<name>" without inject`（连 `!!(ctx && ctx.configForms)` 这种"只探一下"的读法也照抛不误）。而 `exports.inject` 是**唯一的声明处**，`packages\client\AGENTS.md:144` 也写明 `dsh.client.inject` 只是展示用的依赖边、不决定激活顺序——顺序由 `ctx.slots.inject(座位, 回调)` 这种"等座位出现再注册"的机制负责。当初 `inject` 里只写了 `['slots']`，`apply` 里读 `configForms` → 抛 → 条目状态 FAILED → `packages\client\web\src\boot-client.ts:83` 的 `assertEntriesActive` 报 `web boot: 1 entry did not activate / dsh-onebot-hub: failed`，桌面壳据此**拒绝启动**（`crash-2026-10-06T17-25-03-215Z-web-boot.log`）。两条硬规矩由此而来：**① `apply` 整体包 try/catch，绝不外抛**（注册失败只上报，`slots.inject` 回调里自带 try/catch 并回 no-op）；**② 读到的每个服务都要列进 `exports.inject`**——`test/client-manifest.mjs` 会扫源码把没声明的 `ctx.<服务名>` 揪出来。另外 `immediately: true` 只许基础设施行用（`packages\client\AGENTS.md:144`），普通功能行标了会被塞进 stage-one 共享批次。
- **浏览器自诊断通道（`lib/client-probe.js`，只为分诊"设置页空白"而存在）**：宿主**不落盘**渲染进程日志（实测 `%APPDATA%\@deepseek-ai\dsh-desktop\logs\` 里只有崩溃转储，正常启动什么都没有），而"设置页空白"的全部证据都在浏览器控制台里——所以枢纽自己把它接回来：① 监听 `webserver/index-inject` 往 index 的 `<head>` 注入一段**内联探针脚本**（`kind:'script', placement:'head'`，在任何模块 bundle **之前**执行）；② 探针把 `error`（捕获阶段，能拿到资源错误的 `target`）/`unhandledrejection`/`console.error`/`console.warn` 与几个里程碑防抖批量 POST 到精确路径 `/onebot-hub/client-report`（同源、`keepalive: true`）；③ 枢纽把内容存进**内存环形缓冲**（`MAX_BATCHES=40` / `MAX_TOTAL_ITEMS=400` / 单条 1200 字符 / 请求体 64KB），经 `onebot_hub_status.host.clientReports` 读出来。`kind: 'resource'` 是最有用的一类：宿主把多个包的 `client.js` 拼成一个 combo 脚本（`plugins/??a/client.js,b/client.js&rev=…`），**只要那个 bundle 脚本没取到，这批里每个包都报 `import failed`**（旧崩溃日志里 222KB 全是这种级联），而探针能直接说出是哪个 URL。`client.js` 里另有一份**兜底探针**（`globalThis.__ONEBOT_HUB_PROBE__` 不在时自己装一个最小的），保证注入没生效时仍有回传路径。**边界**：纯诊断，不落盘、不外发、不改行为；进程重启缓冲即空；注入要**一次页面加载**才生效（改完代码后刷新页面再看）；宿主没有 `webServer` 时不装，并如实回 `install.available: false`。
- **唤醒了却不开口（已修，真机事故 #5）：心跳把模型叫起来 + 聊天会话的写句柄被占着就整轮失败**：用户报"改之前还能回消息，现在没回复了，而且还在一直对 heartbeat 事件做出反应"。现场两条独立症状：①`other:meta_event` 会话以 `reason: 'batch:timeout'` 连唤了 3 轮（每轮模型都回"不回复：heartbeat 元事件"，`hadReply: true`、`sent: true`），而 group/private 三条真聊天消息 `hub-out` 一条都没有；②`agents.pool { created: 1, resumed: 0, errors: 4, lastError: {agentKey:'private:10001', message:'session "onebot-hub:private%3A10001" is already owned by an active write handle'} }`。**心跳那半**：profile 里 `agent.wakeOnNotice: true`，而 `shouldWake` 的 notice 分支只看 `entry.text` 有没有内容（`[元事件 heartbeat]` 恰好有），于是元事件混进批量窗口，窗口到期就被 `scanDue` 唤醒——修法是 `lib/agent/policy.js` 的 `shouldWake()` 在 `isSelf` 判定之后直接 `if (kind === 'meta_event') return { wake: false, reason: 'kind:meta_event' };`（`kind = event?.post_type ?? entry?.kind ?? 'unknown'`）：心跳不是聊天内容，连批量窗口都不该进（`mind.observe()` 见到 `reason` 以 `kind:` 开头就不入批）。**写句柄那半**：asar 取证——`session "<id>" is already owned by an active write handle` 的唯一来源是 `SessionAlreadyOwnedError`，只在 `claimWrite(id)` 里抛，而 `open(id, "write")` 正是走 `this.tracker.claimWrite(id)`，所以 `agents.resume()`（内部 `persistence.open(id, "write")`）撞上"本进程已持有该会话写句柄"就整轮失败；`create(header)` 则在 `hasPending || findLog(id) !== void 0` 时抛 `SessionAlreadyExistsError`、**抛之前不取所有权**（注释称其发布是 rollback-covered）。三层修法（`lib/agent/pool.js` + `lib/index.js`）：**先领养**——`ensure()` 第一步 `#adoptLive()`，用宿主 `agents.get(sessionId)`（文档原话 "Look up a live agent."）把**已经活着的 agent** 直接接管（`stats.adopted`、记录标 `adopted: true`、`handle: null`，`dispose()` 仍尽量走 `agent.dispose()`）；`resume` / `create` 抛错时也先试领养再决定要不要抛（`create` 撞号仍回退 `resume`）。**再兜底换 id**——`hostRef.resume` 的 catch 里只认这一条错误：命中且宿主给了 `agents.create` 就用 `chosenSessionIds` 把该 `agentKey` 换到「原 id + `.r<时间戳>`」的**新会话**上照常回话，并记 `host.lastFork = {agentKey, from, to, at, error}`（`hasSession`/`create`/`getLive`/`unarchive` 一律经 `sessionIdOf()` 取当前 id）；**别的错误照旧抛，不许吞**——"宁可换一个会话 id 也不静默不回话"，而枢纽自己的上下文（会话卡/记忆/最近窗口）本来就不依赖宿主那份转录。诊断上新增 `pool.stats.lastErrors`（环形 5 条）：一个会话占住写句柄后 `lastError` 只剩最后一条，看不到**第一手**错误，而第一手错误正是判断"是不是 `wrapSetup` 里新加的 `agentPresets.mount` 让 create 中途失败留下 claim"的关键（重启后 `onebot_hub_status` 的 `agents.pool.lastErrors` 可读）。回归：`test/m15-e2e.mjs` 146 项（领养成功即 `ok === true`、`adopted === 1`、`errors === 0`；元事件开着 `wakeOnNotice` 也不叫模型，同时**反向**钉住一条 `notice` 在窗口到期时仍会唤醒，别把通知一起误杀）、`test/load-check.mjs` 58 项（`host.lastFork` 指向 `.r…` 新会话；换个别的错误必须照旧 reject）。
- **凭据字段在设置页整行消失（已修，真机事故 #6）**：用户问"生图功能的 key 怎么在设置里面没有配置的地方？"——页面上确实**没有那一行**。根因在宿主：`settings.describe({ redactSecrets: true })` 会把 schema 里标了 `role('secret')` 的字段**从 value 里删掉**（不是清空；`redact.js` 的函数注释原话 "Remove every `role('secret')` field a schema declares from a value"，walker 里 `if (stripped !== void 0) rebuilt[key] = stripped;`），而 `lib/client.js` 的页面行来自 `flatten(snap.value)` → `imageGen.apiKey` / `anime.recognizeToken` / `upstreamAccessToken` / `downstreamAccessToken` 四行**整行不存在**（用户已经手改过 `imageGen.enabled/model/baseUrl`，却永远没法在页面上填 key）。宿主其实给了替代信息：**secrets**（`[{ path, set }]`，只报"设过没设过"，不回显明文；宿主类型 `SettingsSecretView`），插件以前只拿它把输入框变密码框。修法（`lib/client.js`）：① 由它建 `secretMap`，`ALWAYS_FIELDS` 之后再补一轮——`fields` 里没有的凭据键**自己补一行**（`kind: 'string'`、`value: undefined`、`secret: true`），`secretKeys` 由它派生；② 徽章不再用 `userKeys.has(key)`（`snap.user` 同样被脱敏，已设的凭据会被显示成"未设置"），改成 `secretSet = secretMap.get(key)?.set === true` 或本次输入非空；③「恢复默认」按钮对凭据行改看 `secretSet`。保存语义不变：**留空 = 不改**。回归在 `test/client-render.mjs`（补行、密码框、徽章说真话、保存 op、留空不写回）。**这个修法第一次上真机时又没生效（同一事故的第二次）**：补行是补了，但读的是 `view.secrets`——真宿主的形状是 `describe()` → `{ writable, hasDocument, namespaces: [namespaceView…] }`，而 `namespaceView(descriptor)` 返回的 `{ ns, schema, value, base?, user?, applies, secrets, revision }` 里**才有 `secrets`**（宿主注释："Project one redacted descriptor onto its wire view, field by field"），`view` 顶层根本没有这个键 → `secretMap` 是空的，一行也没补出来。改成**三个落点都认**（`snap.secrets` → 命名空间条目的 `secrets` → `view.secrets`，哪个有就用哪个），并加了一条回归钉住这三处，同时钉住"宿主一句都没说时不许凭空造行"。教训：宿主给的数据要先在源码里看清它挂在**哪一层**，别照着名字猜。
- **二次元识图配了却不工作（已修，真机事故 #7）：把"展示名"当模型名发给了 AnimeTrace**：用户报"二次元识图的功能我配置了为什么没能工作"。先排除了两个假象：`anime.attempts: 0` 不等于识别器坏——那张图（07:10）是**重启前**处理的（`cordis.patch.yml` 的 mtime 15:12:47 晚于它），且 `vision/cache.json` 证明那次只走了描述。真正的原因在模型名：`GET /v1/model/list` 的项是 `{ id: 'animetrace-yuri-4.2', name: 'AnimeTrace Yuri 4.2', provider: 'amt', enabled: true, default: true }`，`pickModelName()` 原来取 **`name`（给人看的展示名）** 塞进 multipart 的 `model` 字段，服务端于是回 **HTTP 500 + `{"code":17729,"zh_message":"未找到选择的模型"}`**；而插件只报 `AnimeTrace HTTP 500`，现场完全看不出原因（限流时是另一回事：`code:17737`"请求过于频繁，请稍后再试"，429）。修法（`lib/vision/anime.js`）：① `pickModelName()` 的字段优先级改成 **`id` → `model` → `model_name` → `model_id` → `name`**，数组分支按 `default` → `enabled` → 首个挑；② 新增 `detailOf(payload, raw)`，把服务端的 `zh_message`/`message`/`detail` 压平截断后拼进错误串（`AnimeTrace HTTP 500（未找到选择的模型）`），**识图失败时宁可多说一句**。真机复验：用修好后的插件代码打同一张图 → `[角色识别: エルウェシィ, 呉羽, ロキシー・ミグルディア・グレイラット]`（`attempts:1, hits:0, misses:1, failed:0`）。回归在 `test/anime.mjs`（`id` 优先于展示名、无 `default` 时挑 `enabled`、限流与"模型找不到"的原话都要出现在错误串里）。
- **认得出人了，但只给名字、还可能是瞎猜（已修，真机事故 #8）：AnimeTrace 的作品名与"我拿不准"**：用户问"这是谁"时模型只拿到 `[角色识别: エルウェシィ, 呉羽, ロキシー…]` 三个光名字（同名角色满天飞，模型也认不出是哪个作品），而公共 API **不给数字置信度**——`POST /v1/search` 的真机返回是 `data:[{ box, box_id, not_confident: false, character: [{ work: 'ハミダシクリエイティブ', character: '和泉妃愛' }] }]`，那个 `not_confident` 布尔就是服务端在说"我拿不准"。旧代码只取 `character[].character`（`readTraceNames`）、把 `work` 整个丢掉，也从不看 `not_confident`。用户定案（原话）："**可以，不要截断。模型报可信度低的识别结果不要采用，显示识别失败即可**"。修法（`lib/vision/anime.js`）：① `readTraceNames` → `readTraceCharacters(data)`，返回 `[{ name, work, confidence: null }]`，渲染成 **`[角色识别: 名字（作品）]`**，作品名一个字都不截（去重键是 `名字\u0000作品`，同名的不同作品各算一条）；② **`not_confident === true` 的整个框丢掉**，全框都拿不准就渲染 `[角色识别: 未能识别]`（与"后端挂了"的空串区分开：这是"看过了，认不出"）；③ 缓存里也存 `work`，并容忍**老缓存没有这个键**（读成 `work: null`，既不失效也不重问）。回归在 `test/anime.mjs`（真机形状 + 超长作品名不截断、`not_confident` 整框丢弃、混合时只留正常框、缓存带上 `work` 且老条目照样读）。
- **"图生图"悄悄变成"文生图"（已修，真机事故 #9）：参考图字符串被静默丢掉**：用户报"生图功能貌似没法正常传参考图"（模型自己复盘："它是把整张画重来了一遍"）。现场看**请求本身是成功的**（`imageGen.requests:3 / ok:3`），所以不像报错；证据在那一轮的工具调用上——模型传的是 `onebot_imagegen{prompt:'严格保持参考图中的卡通猪脸造型…', reference:'<storageDir>\\media\\blobs\\8d8f….jpg'}`，即**一个本地路径字符串**，而 `lib/index.js` 把 `args.reference` **原样透传**给 `lib/vision/imagegen.js`，后者只有 `if (reference && reference.bytes)` 才写 `body.image`——**字符串没有 `.bytes`，参考图就此消失**，请求退化成纯文生图（也就没有报错可看）。修法三处，核心是"**要传就真传，传不了就明说**"：① `lib/media.js` 新增公共方法 `readRef(link, {kind})`，把参考图写法（`data:` / `base64://` / `http(s)://` / `file://` / 本地路径 / `hub-media:<id>`）统一读成 `{bytes, mediaType, provenance}`，读不出来返回 `{error}`；它**不落盘、不登记、不改状态**（与 `resolve()` 的分工就在这里）；② `lib/index.js` 的 `onebot_imagegen` 在**领每轮额度之前**先 `readRef` 把参考图读成字节，读不出来就直接把原因回给模型（这一轮根本没画，不该扣额度），参数说明也补上 `hub-media:<id>`；③ `lib/vision/imagegen.js` 的 `generate()` 遇到"传了参考图却拿不出字节"（字符串、没有 `bytes` 的对象）**直接 `#refusal` 失败、一个请求都不发**，错误串写明"参考图要传字节（{bytes, mediaType}）…"，杜绝这类静默降级再发生。回归在 `test/imagegen.mjs`（字符串参考图 → 明确失败且不请求、没有 `bytes` 的对象同样失败、字节参考图照旧是 data URI）与 `test/smoke-core.mjs`（`readRef` 的五种写法 + 认不出时的文案 + "不许登记新 ref"）。**顺带一条给用户的实话**：这类接口的图生图是"按参考图重画"，做到像素级只擦掉一行字不现实，要精确改图得用带 mask 的编辑接口。
- **`agent.mode` 从"三档唤醒规则"改成"每会话休眠/激活状态机"（`m01733` 用户定案）**：旧语义里 `assist` 是"攒够 `batchSize` 条或窗口到 `batchMs` 就唤醒"——也就是**群里没人叫我，我也会被窗口叫起来**；`active` 更直接，**每条消息都唤醒**。用户要的是"平时别说话，被叫到才参与一会儿，参与完自己睡回去"，于是改成一套**每会话的 `dormant`/`awake` 状态**（状态存在 `Mind.#wakeStates`，判定仍集中在 `lib/agent/policy.js`，所以测试可以只喂状态、不搭整套编排）：① **休眠态**只记录（进窗口、时间线照记），唯一出口是**被叫到**——`@` 我 / 引用我说过的话 / 文本里有我昵称 / **私聊的每一条**（`resolveCalled()`，私聊"每条都算叫到"是用户明确要的）；`active` 档多一个出口：`Mind.tick` 里每 `activeTickMs`（默认 5 分钟）**看一眼该会话有没有新消息**，有就唤醒一次并进激活（`tick:active`），没有就什么都不做。② **激活态**：被叫到照样立刻醒，其余按批量窗口（`batch:full` / `batch:timeout`）再唤醒一次；窗口从**进入激活/上次唤醒之后的第一条新消息**算起（沿用 `BatchWindow.openedAt`，所以没人说话不会空转唤醒）。③ **退出激活**（任一命中）：**连续 `AWAKE_SILENT_TURNS`(=2) 轮没开口**（`#noteSpokeOutcome`：有候选就清零，没候选就 +1，够 2 就回休眠——"agent 认为无需回复"就是这么表达的：写一句括号旁白（`（不回复）`）或干脆不写）、**激活后 `awakeMs`（默认 5 分钟）没有新消息**（`#expireAwake`，由 `Mind.tick` 检查；没有这条就会永远挂着"激活"）。硬闸与状态无关、先判：`observer` 档 / 自己的消息 / `meta_event` / 未开 `wakeOnNotice` 的非消息类 / **下游已应答的硬静默**。可观测性：`stats.awakened`/`stats.dormant` 计数，`onebot_hub_status` 的 `agents.wakeStates` 列出每个会话的 `state/since/lastMsgAt/silentTurns`，`lastTurn.wakeState`/`silentTurns` 记这一轮结束时睡还是醒；会话作用域提示词（`systemPrompt.context`，name `onebot-hub:reply`）也如实告诉模型"连续 2 轮不开口或 N 分钟没新消息我就会回休眠，所以沉默是结束一段对话的正常手段"。回归：`test/m15-e2e.mjs` 的 `scenarioBatchTimeout`（休眠只记录/窗口到期也不醒/被 @ 立刻醒并进激活/激活期窗口再唤醒/连续 2 轮沉默回休眠/再被叫到重新进激活）与 `scenarioActiveTick`（active 不每条都醒、没到节拍不醒、到节拍且有新消息唤醒一次、无新消息不唤醒、空转超时回休眠、被叫到同 assist、私聊每条都算叫到），另有一条纯函数断言"激活态的通知按窗口唤醒、休眠态的通知不唤醒"。
- **识图模型不再是配置项：默认系统默认模型，要换在会话里用 `/vmodel`；聊天模型同理用 `/model`（`m01993` 用户定案）**：原来 `vision.provider`/`vision.model` 两个配置项把"看图用哪个模型"钉死在 profile 里——全部署只有一个看图模型，换一次要改配置、重挂插件甚至重启；而"用哪张模型看这张图"本来就是**会话级**的选择。现在：① **删掉这两个配置项**（`vision.mode/prompt/system/maxTokens/timeoutMs/cacheLimit` 保留），看图请求**不指定 provider/model** → 宿主 `llm` 走系统默认模型；② 新增会话级选择（`lib/models.js` 的 `SessionModels`，落 `<storageDir>/sessions/models.json`，**只存选择、不碰调用**）：`chat` 与 `vision` 两类，按会话键（`group:…`/`private:…`）分开存，重启后仍在；③ 两个超管命令 `/model`（聊天模型）与 `/vmodel`（识图模型），中文别名 `/模型`、`/视觉模型`，参数只认三种写法——`provider/model`、**清单编号**（无参列表里的序号）、`default`（或 `默认`/`reset`/`清空`）回系统默认；**故意不支持只写模型名**（`a/b/c` 这种斜杠歧义也直接报错），因为"沿用哪个 provider"猜错比让人多打几个字更贵；无参时列出 `llm.listProviders()`+`llm.listModels(id)` 给的清单（每组最多 12 条、整段最多 700 字，`→` 标当前），宿主没给清单就如实说；④ **聊天模型立即生效**：每个 agent 有一个可变 selection 对象交给宿主 `installModelSelection(agentCtx, selection)`（宿主每轮装配 prompt 时读 `selection.current`），`/model` 改的就是它——宿主自己会追加一条 `[model changed: …]` 的会话通知；会话还没建（休眠中）时只落盘，建的时候 `selectionFor()` 带上覆盖，`agentOptions` 也随之取覆盖值；⑤ **识图模型的调用路径**：`hub.models.visionFor(sessionKey)` 由 `hub.js` 的 `#enrichImages` 与 `onebot_media(describe:true)` 作为 `override` 传给 `Vision.describeImage()`，只作用于那一次调用、不动模块默认值；⑥ **已知取舍**：描述缓存键**只按图片 sha256**（用户明确选的）——换了识图模型，同一张图**不会**重新看，仍吃旧模型的描述；想强制重看就换一张图或删 `vision/cache.json`。⑦ `/reset` 顺手把本会话的模型选择也清回系统默认（它本来就管"本会话的设定"）。回归：`test/models.mjs`（11 项）、`test/chat-commands.mjs`（两条命令的全部写法与失败形态）、`test/smoke-core.mjs`（`override` 只作用于单次调用）、`test/m15-e2e.mjs` 的 `scenarioVision`（覆盖真的进了 `llm.stream`、且别的会话不继承）、`test/load-check.mjs`（装配层面 `hub.models` 在、`hub.vision` 默认必须为空、命令表里有这两条）。
- **命令文案不许写死 `/` 前缀（`m02289` 用户指出）**：`chatCommands.prefix` 是可配的（默认 `/`，也可以配 `!`、`#`、`。`…），但回话文案里曾经处处写死斜杠——`/help` 会回"用 /status"、`/model` 的清单提示写"例如 `/model 3`"、`/perm` 的提示写"敲 /perm <预设名>"。用户把前缀改成 `!` 之后，照回话敲的命令全都不是命令（被当普通聊天走）。改法：① `COMMAND_SPECS` 的 `usage` **去掉前缀**（写 `energy [0~1]` 而不是 `/energy [0~1]`），新增导出的 `usageLine(spec, prefix)` 负责拼当前前缀，help 逐条渲染它；② 每条命令的 `run(ctx)` 里凡是要提命令的地方一律用 `ctx.prefix`（`/energy` 的"比如 {prefix}energy 0.6"、`/set_preset`/`/set_role`/`/preset_role`/`/memes del` 的用法回话）；③ `renderModelList()` 改成接收 `command` + `prefix`（不传就只给通用提示，**不编一个 `/model` 出来**），清单末尾的"发编号就能切"用配置前缀；④ `/perm` 的提示在 `lib/index.js` 里读 `config.chatCommands.prefix` 拼（它属于 `services.perms`，拿不到 `ctx.prefix`）；⑤ 设置页 `vision.mode` 的说明也改成"按下面的命令前缀（默认 /vmodel）"，不写死。回归：`test/chat-commands.mjs` 的"命令表"用例断言每条 `usage` 都不带前缀、`usageLine(spec,'/')`/`usageLine(spec,'!!')` 拼得对，另一条用例把前缀配成 `!` 跑完 `/help`、`/model`（清单与报错文案都是 `!model`）、并断言 `/status` 在这套配置下**不再是命令**、让路前缀也可以配成别的；`test/models.mjs` 断言 `renderModelList` 用调用方给的前缀且不给命令名时不编。
- **被叫到了却没反应（已修，真机事故 #10）：休眠窗口 + 陈旧"下游已应答"把会话永久静默**：用户报"为什么会话被叫到了没反应"。现场很干净也很误导——`agents.woken: 0`、`pool.created / resumed: 0`、`wakeStates` 里那个群是 `dormant`、`batches.pending: 7`，也就是说**模型一次都没被叫**；时间线上的关键两条是 08:59:27 的 `@test  帮我查一下今日小猪`（at 段指向机器人的账号）和 08:58:26 / 08:59:01 的两条 `downstream-in send_msg`（NoneBot 的今日小猪插件在答别人）。根因是我上一轮状态机改造引入的回归：`shouldWake()` 把**"下游已应答 → 硬静默"排在"被叫到"之前**，而 `Mind.observe` 喂给它的回看起点是 `batch.openedAt`——**休眠窗口永远不会 flush**，于是 `openedAt` 停在几十分钟前，只要那之后有过任何一次下游应答，这个会话就被**永久静默**（连 @ 都压得住）。旧代码每 `batchMs` flush 一次，`openedAt` 会刷新，所以这个坑是新挖的。修法三处：① `shouldWake()` 把 `resolveCalled()` 提到静默闸**之前**——被叫到（@我 / 引用 / 昵称 / 私聊）直接醒，静默闸只压"没人叫我"的消息；② `Mind` 新增 `#silenceSince(batch, now)` = `max(窗口开启时间, now - max(1000, batchMs||8000))`，`observe`/`scanDue`/`flush` 全部改用它（**回看有界**：同一轮里的应答照样压得住，陈年老账不算）；③ `Mind.flush` 用 `#calledIn(batchEntries, sessionKey)` 判断这一批里有没有人在叫我，有就跳过静默闸。顺手补上**诊断闭环**：`Mind.lastObserve`（`{sessionKey, text, mentions, wake, reason, state, pending, downstreamResponded}`）进 `agents.lastObserve`——下次"它为什么不醒"不用再靠猜，`reason` 直接写清楚（`dormant`＝没被叫到、`silent:downstream-responded`＝下游刚答过、`mentioned:at`＝被叫到）。回归在 `test/m15-e2e.mjs` 的 `scenarioSilenceLookback`（纯函数层优先级、端到端的真机复现、普通消息仍被静默、`active` 节拍下陈年应答不压 / 刚刚的应答压住）与 `test/chat-commands.mjs` 无关的既有静默用例。
- **"我是谁"必须实时兜底**（真机事故 #11）：@ 我 的判定要拿**账号**去比对 at 段、拿**名字**去比对文本，而这两个值都可能是"配置没写、要等上游告诉我们"的。所以 `Mind.liveSelfId` 按 **配置 `upstreamSelfId` → hub 学到的上游账号**兜底，`hub.learnUpstreamAccount()` 一学到就通过 `onUpstreamAccount` 钩子同步给 `Mind`；名字是**一组**（配置里的备注名 + `get_login_info` 学来的真昵称，`setIdentity` 累加），因为群里人 @ 的是真昵称、不是我们内部起的备注名。`onebot_hub_status` 的 `agents.identity` 直接显示这两个值，`agents.lastObserve` 还带 `atTargets`/`mentions`/`selfId`/`nicknames`。
- **被叫到了还是没反应（已修，真机事故 #11）：@ 我 的账号取自空配置、真昵称又被备注名挡住**：事故 #10 修完重启，用户再说"还是没反应"，而这次现场换了一副面孔——`batches.pending: 1`、`wakeStates.state: 'dormant'`、`downstreamResponded: false`，看着"什么都对，就是没醒"。真正说话的是新加的诊断：`agents.lastObserve.mentions: []`——**群里那条 `@test  帮我查一下今日小猪` 根本没被认成"在叫我"**（at 段指向机器人，却既没匹配上 `at`、也没匹配上 `nickname`）。两个独立原因叠在一起：① 配置里 `upstreamSelfId` 是空的（账号本来就能从握手/事件里学到，所以配不配都该能用），而 `Mind.selfId` 只认配置 → `String(qq) === String('')` 恒假；② 配置里写了 `upstreamNickname: 'dsh-hub'`（内部备注名），于是 `get_login_info` 学到的**真昵称 `test`** 被 `if (!config.upstreamNickname)` 挡在门外 → 手打的 `@test` 也匹配不上。修法：① `Mind.liveSelfId`（配置 → hub 学到的账号兜底）替掉所有判定点的裸 `this.selfId`；② 新增 `hub.hooks.onUpstreamAccount`，`learnUpstreamAccount()` 一学到账号就同步给 `Mind`（此前只存在 hub 里，判定层不知道）；③ 名字改成**一组**（`Mind.#nicknames` + `setIdentity` 累加），`detectMention` 收 `nicknames` 列表、在 `raw_message` 与各 text 段上做包含匹配；④ `detectMention` 的 at 段同时认 `qq` 与 `user_id` 两种写法（不同实现端字段不同），`@全体成员`（`all`）不算叫我；⑤ `get_login_info` 那一路**无条件**喂给 `Mind`（不再因为"配置写了备注名"就不学真昵称）。诊断也补齐：`agents.lastObserve` 增加 `selfId`/`nicknames`/`atTargets`，`statsSnapshot` 增加 `agents.identity`——下次"@ 了不醒"能一眼分清是**没有 at 段**（`atTargets: []`，人是手打的文本）还是**账号对不上**（`atTargets` 有值但 `mentions` 空）。回归在 `test/m15-e2e.mjs` 的 `scenarioMentionIdentity`（账号兜底、昵称累加、`user_id` 写法的 at 段、`@all` 不认、手打 `@真昵称`、以及"空配置 + @ 我 必须唤醒"的真机复现）。
- **探针隔离：注入产物别跟真人消息搅在一起（§19 M7-④，`m19607` 用户定案"做①和③、默认时间隔离、时间隔离做重版"）**：agent 学下游用法要**注入事件**试探（`onebot_invoke` 的 event 模式），而注入引发的下游回复会跟真人消息混在同一条链路上——**事后没有确定性证据**能分清哪条是被探针引出来的（`reply` 引用、目标会话不同能判，同群同窗口无引用则不能：NoneBot 每个事件一个 task **并发**，回包顺序与触发顺序没有契约）。所以不在事后猜，而在**结构上隔离**。配置族 `probe`（**刻意不叫 `isolation`**——那个键已经被记忆隔离占了）：`probe.isolation`（`off` 默认 / `time` / `link`）、`probe.windowMs`（8000）、`probe.maxQueued`（50）、`probe.capture`（true）。① **时间隔离（配 `time` 启用，无需额外配置，"重版"）**：`sendMessageToDownstream` 成功后给该会话开窗口，窗口内该会话的真人消息**暂缓入队**而不是照投（时间线照记 `decision: 'held:probe-window'`，并带上与正常转发相同的镜像 refs，所以会话卡不会把同一句话说成两件事）；到点用 `#releaseProbeWindow()` **按原序**补发（refs 带 `probeReleased`/`probeHeldMs`/`probeSessionKey`，后写 `#armProbeTimer()` 用 200ms `setTimeout` + `unref()` 自续）；窗口内又有注入就顺延；**安全阀**：攒到 `maxQueued` 立刻全量按原序补发并记 `forcedReleases` + 一条日志（**绝不吞消息**）。② **链路隔离**：`downstreamTargets` 每条可加 `probeSelfId`（＝**同一下游的另一个 bot 账号**；hub 展开成第二条 `probeOnly` 链路，**地址与主链路完全相同、只有 `selfId` 不同**，`id` 为 `<id>~probe`，口令/`downstreamId` 与主链路共用——**一个下游一条配置**，不用写两条互相对齐的条目；与主账号相同或留空**不展开**），也可以干脆另写一条 `probeOnly: true` 的目标（两种写法等价），再加 `downstreamId`（逻辑下游名——`selfId` 是"枢纽替对方扮演的账号"，不是身份证据，agent 不该靠它分辨"两条链路是不是同一个下游"）。真人消息**一条都不投** `probeOnly` 链路（`decideEvent` 的 `probeOnly` 分支，返回 `{deliver:false, reason:'probe-only-link'}`，**比 `not:broadcast` 更强**）；注入走哪条链路**由枢纽决定**（`hub.pickInjectLink`，见下一条 `m02768` 记录）：`link` 档一律走探针链路、其它档走真实链路；**调用方点物理链路也绕不过去**（`linkId` 只当"要问哪个下游"解释），要故意打真实链路得显式 `allowRealLink`（结果带 `notIsolated`）；选不中下游时**抛中文指路错误**并列出有哪些，不静默乱投）；它上面的下游 `send_*` 默认 `capture`（只记账不转发上游），时间线 refs 标 `probe: true`。**同端口不同 `selfId` 是可行的**（`nonebot/adapters/onebot/v11/adapter.py:255-258`：同一个 `self_id` 的第二条连接会被 `close(1008, "Duplicate X-Self-ID")`，换一个账号就各是各的 bot）——所以不必再开端口；**代价**是下游把探针那条当成另一个 bot 账号（同一个进程 = 同一份插件状态：冷却/缓存/定时任务共享），**探针的执行结果可能与用户触发时不同**。`probe.isolation` 的默认值是 **`off`**（隔离是"用户决定要不要"的事）；`link` 档**离了 `probeSelfId` 不生效**：`get probeIsolation()` 在配了 `link` 却一条探针链路都没有时回 **`off`**，状态里 `isolation` 报生效档、`requested` 报配置档、`note` 说明回退（配置有误不静默）；`link` 生效时 `buildHubGuidance()` 往 prompt 里写一段"探针的执行结果可能与用户触发时不同"，`sendMessageToDownstream` 的返回体也带 `probeLink{caveat}`。③ **`off`**：旧行为。四种档位共用的口径：判不出一律**不扣**（宁可漏扣不可误扣）。可观测：`onebot_hub_status` 的 `probe` 段（档位/note/windowMs/maxQueued/capture/`probeLink`/活动窗口数/`stats{windowsOpened, held, released, forcedReleases, injections}`），每条链路的 `downstreamId`/`probeOnly` 也在状态里。回归：`test/isolation.mjs`（**30 项**，见 §8.1 表，含"默认 `off`""`link` 无 `probeSelfId` 回退""注入返回体带 caveat"三类）、`test/client-manifest.mjs` 的枚举单一出处新增 `PROBE_ISOLATIONS`、`test/client-render.mjs` 的枚举键比对 8 → 9。用户后续定案（`m20346`）：**改走"同端口不同 `selfId`"**——`probeAddress` 换成 `probeSelfId`（不设默认值）、隔离默认 `off`、`link` 没配 id 时回退 `off`、并在 prompt 里告知"探针结果可能与用户触发时不同"。
- **工具层允许 agent 指定说话人账号，并明说"换账号就是换结果"（`m20730` 用户要求）**：`onebot_invoke` 早就有 `user_id`（注入事件的说话人，不写 = hub 的上游账号），但说明里只写"默认用 hub 的上游账号"——使用者很容易把它当装饰，以为"这条命令到底行不行"是全局结论。现在把后果写进工具说明与参数说明：下游大多按说话人做**权限判断**（超管/管理员/黑名单）、**冷却**、以及**用户级状态**（积分、开关、绑定、好感度、进行中的对话），同一句话这个账号能触发、那个账号可能被拒、或者干脆被当成另一个人；所以结论只对**你用的那个账号**成立，要验证某人的体验就用**他的账号**再试一次。`onebot_relay_probe` 的 `user_id` 参数与 hub 指导段的能力面一行也补了同一句。**行为侧没改**（`sendMessageToDownstream` 原本就是 `const speaker = user_id ?? upstreamSelfId ?? session.selfId`，同时写进事件的 `user_id` 与 `sender.user_id`）——`test/isolation.mjs` 新增两条断言把"注入帧的说话人就是调用方给的账号、换一个 `user_id` 就换一个说话人"钉住（30 → **32**），`test/load-check.mjs` 加一条工具面断言（`user_id` 必须声明、说明里必须出现"换 `user_id`"与"换结果"、参数说明要写"不写 = 默认"）（59 → **60**）。
- **注入的链路由枢纽决定，不再让调用方点物理链路（`m02768` 用户定案"不应该只给 agent 一个工具，实际走的链路由程序决定"）**：真机事故——`onebot_relay_probe` 真发那次，调用方**顺手填了** `link: "down:127.0.0.1:8080"`（真实链路），而老代码 `#pickProbeLink` 是"显式点名就原样照发"，于是链路隔离被**静默绕过**：注入的 `/今日小猪（message_id 900000001）` 记在主链路上、下游回的图被 `relay` 转进真群（`onebot_timeline` 12:07:49/12:07:50/12:07:52、`onebot_capture` 那条 `decision: relay`）。三处修法：① **工具面只暴露"哪个下游"**——`onebot_invoke` 的 `linkId` 收窄成 `mode=action` 专用，新增 `downstream`（逻辑下游名/备注名/账号/目标键）与 `allow_real_link`；`onebot_relay_probe` 的 `link` 参数删除，同样换成 `downstream` + `allow_real_link`；② **路由归枢纽**——新增 `hub.pickInjectLink({downstream, allowRealLink})`：名字命中后先展开到该下游的**全部物理链路**（真实链路与探针链路共用 `downstreamId`，只按命中的那一条走会漏掉探针链路），再按 `probeIsolation` 挑：`link` 档一律探针链路、其它档真实链路；`#pickInjectLink` 把老参数 `linkId` 也只当"下游名"解释（非 `link` 档才允许按链路键精确投递，测试与高级用法用）；`allowRealLink: true` 是唯一能打真实链路的入口，结果里必带 `notIsolated` 告警；选不中下游时抛中文错并列出有哪些（`describeDownstreams()`）；③ **多下游记录带人话名字**——新增 `hub.labelOf(linkId)`（备注名 → 逻辑下游名 → 目标键，探针链路加"（探针）"），时间线条目带 `linkLabel`、捕获/回合带 `downstreamLabel`/`responderLabels`、`onebot_hub_status` 每条链路带 `label`；原来的 `linkId`/`downstreamId` 原样保留（过滤、对账要用）。顺带修了**下游媒体不解析**：下游 `send_*` 里的图/语音/文件走 `#resolveDownstreamMedia()` 落地成 durable ref（文本补 `（已存为 hub-media:xxx）`、按需交给视觉模型看一次、**不收进表情包库**），捕获账本里的内联数据用 `stripInlineMedia()` 换成一行占位说明——真机上见过一次 101KB 的捕获结果（整段 base64），现在看到的是引用。**转发帧一个字节都不动**。回归：`test/isolation.mjs` 32 → **38**（点名真实链路仍走探针链路、`allowRealLink` 才打真实链路且带告警、点错下游名报错、`labelOf` 分得清主/探针、下游 base64 图片落地 + 捕获账本不再塞 base64），`test/load-check.mjs` 60 → **63**（工具面：`downstream`/`allow_real_link` 必须在、`linkId` 必须注明只对 `mode=action`、旧的 `link` 必须删掉、`hub.labelOf`/`pickInjectLink` 必须在、指导段要提记录里的名字与媒体引用）。
- **原始报文全量缓存 + 索引、聊天记录不展开、超期自动清理（`m03065` / `m03091` 用户要求）**：用户原话（`m03065`）："收到的所有消息（包括解析不了的）都应缓存下来并记录索引，并允许agent在需要时尝试使用自己的工具进行解析。聊天记录也应当缓存下来但不展开也不解析，当agent需要解析时再由agent操作。" 追加一句（`m03091`）："缓存超过一定天数自动清理即可"。做法：① **L1 行里直接带原文**——`RecallStore.rowOf()` 现在存 `payload`（整条事件/action 的原始报文）与 `mediaRefs`，内联 base64 用 `stripInlineMedia()` 换成一行占位（字节本来就在 `media/blobs` 里），所以"认不出的段类型"不再只有一个 `[type]` 占位：**原文、字节、索引三样都在**；② **索引与取件号**——`onebot_timeline` 每条带 `rawRef`（= L1 条目 id），新工具 `onebot_raw` 不带 `ref` 时给索引视图（可按会话/类型/方向/时间窗过滤，报出 `segmentTypes` 与 `mediaRefs`），带 `ref`（条目 id 或 OneBot 消息 id）时回**完整原文 + 这条已落地的媒体（含 `media[].blob` 本地路径）**，agent 拿自己的工具读它（换格式、OCR、解包转发节点…）；③ **聊天记录不展开也不解析**——合并转发段只留 `[合并转发 N 条（id …）：内容未展开]`（原来会给前 5 条节点摘要，那本身就是替 agent 做了解析），`com.tencent.multimsg` 多消息卡片同样只留 `[聊天记录卡片：内容未展开]`；要里面的内容由 agent 取原文或调 `get_forward_msg`；④ **保留期**——新配置族 `retention`（`days` 默认 7、`cleanupIntervalMs` 默认 6h）：启动时跑一次、之后周期跑 `hub.pruneOld()`，删掉超期的**日文件 + 内存/索引里的旧行 + 媒体 blob**（三样一起动，免得"重启前还查得到、重启后就没了"）。`days: 0` = 不清理，最近一次结果记在 `onebot_hub_status` 的 `raw.lastPrune`。回归：`test/smoke-core.mjs` 56 → **59**（原文缓存与按 ref/消息 id 取回 + jsonl 里也有原文、聊天记录不展开、保留期清理三样），`test/load-check.mjs` 工具数 27 → **28**（默认配置实例 26 → **27**）、schema 叶子 135 → **137**。代价说清：原文进 jsonl 会让时间线文件变大（内联数据已剥离），默认只留 7 天——要留证据就当场处理，或把 `retention.days` 调大。
- **上下文不再随每轮用户消息重复注入；激活结束清空会话转录（用户定案）**：用户问"每次唤醒会不会把上一次唤醒时的上下文重复注入一遍"。查证结论：**system prompt 侧不会重复**——`AgentPool.ensure()` 命中 `#agents` 里已有条目就直接返回（`lib/agent/pool.js:57-62`），`setup` 只在会话首次建立/领养时跑一次，`onebot-hub:reply` 那段是静态字符串；**但每轮的用户消息原本就是整份装配结果**（`mind.js` 的 `pool.wake({ text: snapshot.text })`，而 `snapshot.text` = guidance/persona/energy/memes/来源头/摘要/能力/**最近 40 条窗口**/记忆/人物/群/cues），宿主又把历史用户消息全留着 → 滑动窗口跨轮重叠、摘要与窗口重合、旧上下文还会排到 system prompt 那个"最近窗口"**前面**。三处修法（用户定案"其它部分按你说的改" + "每次激活状态结束后直接落盘记忆并清除会话记录"）：① **易变上下文改走会话级 live section**——`setup` 里注册 `systemPrompt.context({ name: 'onebot-hub:context', order: 100, text: () => mind.liveContext(sessionKey, { actorId }) })`；宿主的 `text` **支持函数**（asar 里 `sandbox:policy` 就是 `text: (context) => …`），于是每次装配 prompt 时现算、永远最新，且**不进会话记录**；`mind.liveContext` 走 `snapshot(..., { audit: false })`（一次回合可能装配多次，全记审计会把账本刷满）。② **用户消息只放本批新消息**（`Mind.#batchText`：`【新消息 N 条】会话 …` + 几行 `谁：内容`），转录里因此只剩真实对话。③ **激活结束交还会话**——`#backToDormant` → `#retireAfterDormant`：先 `hub.flushStorage()`（卡片与观察条目冲盘），再 `pool.retire(agentKey)`——**先 dispose**（否则它握着会话写句柄，下一轮 create 会撞 `already owned by an active write handle`），再 `hostRef.retire`：依次试 `sessions`/`sessionPersistence`/`agents` 上的 `delete`/`remove`/`deleteSession`（能删就删、会话 id 保持稳定），**删不掉就换一个会话 id**（`.a<时间戳>`）让下一次激活 create 出空转录的新会话（宿主没暴露删除接口时旧会话文件会留着）；同时把该 agentKey 的 `#feed` 与回复缓冲清掉——新会话的事件 `seq` 从 1 重新开始，不清会被 `noteSessionEvent` 的 seq 去重当成旧序号全丢。回归：`test/m15-e2e.mjs` 171 → **173**（上下文改从 `mind.liveContext()` 断言、用户消息只含本批、激活结束 `pool.stats.retired`/`disposed` 记账、**新会话仍能被重新叫醒**），`test/load-check.mjs` 63 → **64**（setup 必须注册 `onebot-hub:context` 且它的 `text` 是函数、`hub.pool.retire` 必须存在）。
- **真机复验上一条改动：新装配生效了，顺手抓出两个老 bug（用户"试了一下，你看看情况"）**：① **生效的证据**——`agents.retired: 2`、`pool.lastRetire: { sessionId: 'onebot-hub:group%3A123456789', removed: false, rotated: true }`（宿主没暴露删除接口，走了**换会话 id** 那条路；新 id 在 `lastTurn.unarchive.sessionId` 里看得见，形如 `…amuy56any`），而 `lastTurn.reason: 'mentioned:at'`、`spokeFrom: 'assistant-text'`、`sent: true` —— **交还之后新会话照样被叫醒、照样回话**；`raw.rows: 769`、`retentionDays: 7`、`lastPrune` 真跑了；agent 也确实用上了 `onebot_raw`（取回了 `tk7av5` 的原文）。② **bug：真昵称永远学不到**——现场 `agents.identity.nicknames: []` 而 `capability.impl.nickname: 'test'`。两个原因叠在一起：(a) `index.js` 的身份探测读的是**信封**（`hub.callUpstream()` 返回 `{status, retcode, data, echo}`）却写 `info.user_id` → 恒 `undefined` → 整段被跳过；(b) 账号早已在握手里学到，于是 `learnUpstreamAccount` 走 `reason: 'known'` 直接返回，**昵称根本不会通知编排层**。后果很具体：at 段能叫醒、**手打 `@真昵称` 叫不醒**（事故 #11 要修的就是这条，当时只改了条件、没拆信封）。修法：解包 `callUpstream().data`；`learnUpstreamAccount(selfId, source, nickname)` 让**昵称单独同步**（新增 `#notifyIdentity`，账号与昵称分开给，任一后到都要传下去）；`probeImplementation()` 的身份探测也把 `login.nickname` 喂给编排层；`index.js` 的 hook 改成 `({ selfId, nickname }) => mind.setIdentity({ … })`。③ **bug：聊天记录（合并转发）取回太难用**——`lastTurn.diag.toolCalls` 里 agent 为了一坨聊天记录**试了四次才成功**（`onebot_media{file}` → `1200` 超时、`onebot_call{message_id}` → `1200`、`onebot_call{id}` → `1400`、最后 `onebot_call{id, timeoutMs: 90000, refresh: true}` 才 OK）：各家实现端参数名不同（LLOneBot 只认 `id`），而 `onebot_media` 只传 `message_id`、默认超时 30s 又比这种大请求的实际耗时短。修法：`get_forward_msg` **同时给 `id`/`file`/`message_id`**（实现端会忽略多余的键）、默认超时提到 **60s**、说明里写明"可能几十秒、30s 会 1200"；`onebot_raw` 找不到时对**长串不透明 id** 补一句"这像合并转发/媒体的 id，聊天记录用 `onebot_media(get_forward_msg)` 取"（agent 当时正是这么白试了一轮）。回归：`test/m15-e2e.mjs` 173 → **174**（"账号已在、昵称后到"必须经 hook 传到判定层；后又在 177 里加了"下游消息进上下文/进本批"两条），`test/smoke-core.mjs` 59 里加了一条断言（长串 id 的提示语，不开新用例），`test/load-check.mjs` 64 → **65**（`onebot_media` 必须收三个参数名 + 说明里的 60s）。**另记一笔（未修，待观察）**：这次重启后 `vision.failed: 1`、`lastError: "视觉模型没有回任何文字"`（此前缓存里已有 9 条成功描述），像一次偶发空回复；再出现就按它查。
- **重启之后新消息又被塞进旧会话（用户实测，已修）**：用户报"重启以后新消息会被放到旧的会话里面"。根因是**会话 id 的缓存只是进程内的一张表**：`chosenSessionIds`（`lib/index.js`）在重启后是空的，于是 `sessionIdOf(agentKey)` 回退到默认 id `onebot-hub:<key>`，而 `hostRef.hasSession()` 拿这个 id 去 `sessionPersistence.list()` 一查——**上一轮那个会话还在**，于是 `resume` 把**旧转录**读了回来（"激活结束清转录"这件事只在本进程内成立）。修法：① `sessionIdOf` 第一次用到就生成**带时间戳 + 随机后缀**的新 id（`onebot-hub:<key>.a<时间戳><随机>`）并缓存，同一激活内复用；② `hostRef.hasSession` 改成**恒 false**——既然每次激活的 id 都是新的，"查到旧会话"就只可能是误用，直接 create 空转录的新会话（撞 id 的概率可忽略，万一撞了 `ensure()` 里还有"create 抛 already exists 就回退 resume"那条兜底）；③ `hostRef.retire` 无论删没删掉会话都**清掉缓存项**，下一次激活现生成新 id（顺手试的 `delete`/`remove`/`deleteSession` 保留：宿主哪天暴露了就用上）。代价如实说：宿主会话库里会攒下"每个激活一个会话"，且**没有删除接口**，它们可能出现在宿主的会话列表里（枢纽侧不再读回它们，只占磁盘）。回归：`test/load-check.mjs` 里"唤醒一次 agent"那条断言改成"会话 id 必须是每次激活现生成的新 id（`/^onebot-hub:group%3A55555\.a[0-9a-z]+$/`）且 `resumed` 必须为 0"。
- **会话按群名 + 时间命名、旧会话直接归档（用户定案）**：用户要求"会话按群名+时间命个名吧，然后旧的会话直接归档即可"。① **命名**：`hostRef.create` 建完会话即调 `sessions.rename(sessionId, title)`（宿主里那条 "Rename a Session and update its title projection without opening its history"，已从 asar 里确认：一个 `rename(sessionId, title)` 返回 `{ok, value:{title, seq}}` 的 cordis 服务），标题形如 `群 示例群（123456789） · 2026-10-07 13:24`——名字取自枢纽自己的**档案**（`hub.profiles.group(key).name` / `person(uid).name`，都是观测来的），取不到就退群号/QQ 号；**改名叫不 await、失败只留痕**（`onebot_hub_status` 的 `host.lastTitle`），绝不因此挡住唤醒。② **归档**：`hostRef.retire` 改成调 `workspaceRegistry.archiveSession(id, { stopActivity: true })`（宿主自己的归档通路：收进归档集合、不再占活跃位），成了就清掉会话 id 缓存，下一次激活现生成新 id；归档接口拿不到时才退而试 `delete`/`remove`/`deleteSession`（现在宿主没暴露删除）。相比上一版"删不掉就把旧会话留在列表里"，现在旧会话会被**归档**，列表干净得多。回归：`test/load-check.mjs` 65 → **66**（假 `sessions`/`workspaceRegistry` 记录调用：`rename` 必须是本次激活的会话 id + 标题含人话名字与时间；`archiveSession` 必须带 `stopActivity: true` 且目标就是刚才那个会话）。
- **下游 bot 的消息没进会话 / 窗口里出现空的"下游 bot："（用户实测，已修）**：用户报"下游bot发的消息没能进入会话"。查现场发现两处：① **枢纽自己的账被当聊天渲染**——`onebot_memory` 这类动作在时间线里是 `direction: hub-in, linkId: agent:memory`（没有文本），`renderWindow` 以前照单全收，于是窗口里出现 `22:51 下游 bot：`、`22:59 下游 bot：` 这种**空行**（用户看到的"下游 bot 发言"全是空的，真正的下游消息反而被淹没）；② 下游条目的说话人一律写成泛称"下游 bot"，多下游/探针链路时分不清是谁。修法（`lib/memory/assembler.js` 的 `renderWindow`）：**只渲染"这个会话里真实发生过的话"**——跳过 `linkId` 以 `agent:` / `hub:` 开头的内部条目（工具调用、探针窗口、记忆写入…）与**没有文本**的条目；下游条目的说话人改用 `refs.downstreamLabel`（带"（探针）"后缀）。顺带修了 `mind.snapshot()` 的**来源头**：它以前取"窗口最后一条条目的 `linkId`"，最后一条恰好是 `agent:memory` 时就写出 `【来源】… 链路 agent:memory` 这种莫名其妙的东西——现在取"最近一条**真实会话**条目"的链路，取不到退 `hub.upstreamLinkId`。此外让下游消息**进本批**（`Mind.noteDownstreamSend`：激活态下推进批量窗口，下一次唤醒的"本批新消息"里带 `下游→<名字>：…`；**不叫醒**——"下游已应答 → 保持沉默"不变；休眠态不入批，反正它已经在上下文窗口里）。回归：`test/smoke-core.mjs` 里 `renderWindow` 那条加了"内部账不进窗口、不许有空行、下游消息带人话名字"三条断言；`test/m15-e2e.mjs` 174 → **177**（"下游消息进会话上下文且带名字不空行"、"下游消息进本批但不自己叫醒模型"、以及来源头不再出现 `agent:memory`）。
- **移除社交能量与自带扫描器（用户要求）**：用户原话"把社交能量系统移除吧，还有插件的扫描下游的工具也可以移除了"。删掉的：`lib/energy.js` 整个模块（含"每会话一个 `[0,1]` 值、按会话语义漂移/回归/被 @ 加成/代调成本"的整套机制）、配置族 `energy.*`（8 个键）、prompt 里的【社交能量】段（装配器的 `energy` 槽位与 `DEFAULT_BUDGET.energy`）、`/energy` 命令与 `/status` 里的那行、`/reset` 的"社交能量回初值"、`onebot_invoke` 的**代调能量闸**（`hub.energy.tryInvoke`，失败时"拒绝代调"的分支）、`lastTurn.energy` 诊断字段；以及 `lib/scan.js` 整个模块与 `onebot_scan_code` 工具、配置族 `scan.*`（7 个键）、`buildHubGuidance()` 里"自带扫描器"那一段、`onebot_hub_status` 的 `code.scanTool`。留下的：`code.scopes` + `onebot_code_scopes`（源码**位置**照旧按需取，读文件用 agent 自己的工具）。`onebot_relay_probe` 的说明里"依据 `onebot_capabilities` / `onebot_scan_code` 那张表"改成只提前者。测试：删掉 `test/energy.mjs`；`test/smoke-core.mjs` 删掉"代码静态面"整个用例（59 → **58**）；`test/m15-e2e.mjs` 删掉社交能量的三项断言（177 → **176**，被 @ 那一轮改成只断言"唤醒 → 调 onebot_reply → 真发出去"）；`test/chat-commands.mjs` 删掉 `/energy` 用例与相关断言；`test/load-check.mjs` 删掉"自带扫描器"用例、`Config.dict.energy`/`scan` 的抽查与 `scan` 配置，工具数 28 → **27**（两个实例现在都是 27），schema 叶子 137 → **122**。旧的 `energy/state.json` 留在 `<storageDir>/` 下没人读了（可自行删）。
- **注入上下文自查与修复（`m02432` 用户要求"看一下会话日志，我感觉注入的上下文有很多问题"，`m02678` 定案）**：拿真实会话日志（`session.v4.jsonl.zstd`，`test/_dump-session.mjs` 解）逐条对账，改掉十处：① **时钟搬出 live 段**——`buildSourceHeader` 原来带一行 `【现在】YYYY-MM-DD HH:mm`，而宿主只在**整份文本变了**的时候才追加一份 runtime-context 快照（`RuntimeContextProjection.project`：`if (this.retained?.text === snapshot) return;`），分钟精度的时间戳于是让每次回话都把 3613 字符的快照重注一遍（实测 3 分钟一轮 = 4 份，`surfaceOp` 全是 `append`、没有一次 `replace`）。现在时间进每批新消息的头（`Mind.#batchText`：`【新消息 N 条】会话 …｜现在 …`），live 段只在真变时才追加。② **记忆/表情包预算**：`DEFAULT_BUDGET` 的 `memes` 500→700、`person` 800→1000、`memory` 1200→2000，且 `renderMemoryBlocks` **逐条**截到 200 字符——以前整段切会把长期记忆/人物卡整段挤没（实测 `truncated:[{memes,644},{memory,676}]`）。③ **下游说话人用人话名**：`renderWindow` 对 `direction === 'downstream-in'` 优先 `refs.downstreamLabel`（含"（探针）"），不再显示 `127.0.0.1:8080`。④ **来源头的链路只认上游**：`linkId` 取最近一条 `upstream-in`（以前取"最近一条真实条目"，下游一发言来源就写成 `down:…`）。⑤ **`onebot_raw` 看得到媒体**：`RecallStore.rowOf()` 在 `append()` 那一刻就把 `mediaRefs` 冻住了，而图/语音是**之后**才异步落地的 → 新增 `patchMedia(id, ids)`（改内存行 + 重写当天那份 jsonl），`hub.#resolveMedia`/`#resolveDownstreamMedia` 落地后回填；回归 `test/patch-media.mjs`（5 项）。⑥ **`onebot_media{list:true}` 逐条截到 160 字符**（实测一次回 49933 字符，够顶爆一轮上下文）。⑦ **`onebot_memory` 的 `ops` 收对象/字符串/双重编码**（新增 `coerceOps()`，最多连解三层并剥 ```json 围栏），`writer.js` 的拒绝理由改成"收到的是什么"——真机上模型把对象 stringify 了两遍，只回一句"指令必须是对象"它下一轮还是照样错。⑧ **会话改名走 `workspaceRegistry.rename(sessionId, title)`**（认 id 的那条，回 `{ok, value:{title, seq}}`）；`sessions`/`sessionTitle` 的 `rename()` 要一个**活着的 Session 对象**，拿 id 调会抛 `session "undefined" is not live in this store`——真机就是这条把会话名一直卡住的。⑨ **工具面默认精简**（用户定案"保持现有预设 + `tools.restrict({allow})` 白名单，第三方插件的工具都不要加"）：新增 `onebot_tools`（`list`/`enable`/`disable`/`all`/`slim`，**只对本次激活有效**），`wrapSetup` 在 `presetsSvc.mount()` 与逐会话 `setup()` **之后**挂白名单——此时预设带来的工具才都在 `agentCtx.tools.schemas()`（省略 scope ＝ 全局视图）里；默认放开本插件全部工具（**`onebot_reply` 除外**：它是 setup 里注册在 agent 作用域 own 层的，写进 `allow` 会让 `restrict` 直接抛"scope-local 名字"）＋ 11 个 DSH 原生工具（`read`/`grep`/`glob`/`read_image`/`pwsh`/`job_list`/`job_kill`/`job_output`/`web_search`/`web_fetch`/`todo_write`），第三方（`task_board_*` 17 个＝`@linxin666/dsh-web-all/task-board`(+github)、bili 的 `acp_cache`/`acp_status`/`compress`/`decompress`/`search_context`）与一批重型原生工具（`subagent*`/`workflow`/`plugin_manager`/`write`/`edit`/`create_goal`…）改为按需。账：工具数 76 → 38，`request/header` 69592 → 约 24500 字符（那 69592 里 99.7% 就是工具目录：description 23718 + parameters 41250）。诊断进 `agents.lastSetup.toolFace`（`slim`/`keep`/`universe`/`allow` 或 `error`——精简失败**不挡这一轮**，模型看到全部工具也能聊）。⑩ **纯文本昵称不再唤醒**：`detectMention` 只剩 `at`/`reply`（`visibleText`/`matchesName` 一并删掉），`nickname`/`nicknames` 仍接收但只做展示；回归 `test/m15-e2e.mjs` 改为断言 `[]` 且 `@` 仍然唤醒。
- **记忆/人物去截断 + 表情包改成 agent 自管（`m22950`/`m22989`/`m23141` 用户定案，方案 v2，`m23230`"开干吧"）**：用户原话"直接把截断去掉。表情包的保存方式不对，应该参考 nonebot-plugin-aigf 让 agent 决定是否保存并让 agent 自己写表情包的简要介绍。可以给工具让 agent 管理表情包，允许 agent 根据对话内容更新表情包介绍、新增、删除表情包，prompt 默认只显示表情包简介，当 agent 需要时可以查看单个表情包的完整描述。"四步落地：① **渲染侧截断全删**——`assembler.js` 的 `renderMemoryBlocks` 去掉逐行 200 截断与"每块只渲最后 12 条"，`renderPerson` 的 facts/commitments/corrections 不再 slice，整段也不再被 `clip()` 砍尾（短期在前长期在后的排布下，原来的 `slice(0,2000)` 永远先腰斩长期记忆）；写入侧改成**超限 rejected 让模型改短**（`MAX_MEMORY_TEXT` 400 / `MAX_FACT_TEXT` 300，不再静默 clip），条数不设限；`memes` 行仍一行式（`describeMeme`），段预算 700→400。② **图片打标**——`vision.js` 走结构化输出（首行"表情包/图片"判定 + 表情包时给 3 个情绪词），协议 `sub_type=1` 并进请求当强信号，按 sha256 惰性重判；`segments.js` 按判定渲染 `[可能是表情包｜情感：…｜内容：…]`。③ **表情包 agent 自管**——`MemeStore` 条目增 `brief`（进清单的一句话，agent 必填）、`description`（完整描述，不再截 200，`get` 才看得到）、`savedBy`（老条目无此字段**载入即清**、图片文件删掉、seq 保留 id 不复用）；`onebot_memes` 增 `action:'get'` 与 `brief` 参数，`add` 缺 brief 直接拒绝、description 兜底链 `agent 填的 → 消息已生成的图片描述 → 空`、`hub-media:<id>` 走 `readRef()` 取字节；`update` 可改 brief。④ **删自动收集**——`hub.#enrichImages` 的纯表情判断（`#isStickerLike`/`minBytes`）整块移除，配置 `memes.minBytes` 删除，`memes.autoCollect` 语义改成**总闸**（false = 连 agent 也不许收录；true = 只有 agent 能收录），`onebot_media{save:true}` **废弃**（schema 与分支删除），prompt 静态层加 aigf 式"值得才收"收藏判断（值得反复用的梗图/语气图 + 库里没有类似的才 `add`；随手截图、风景照、bot 自己生的图不收；正文里绝不出现 id），guidance 的 `memes.*` 一行与空库文案同步改。回归：`test/memes.mjs` 16（+老条目清理、seq 保留）、`test/m15-e2e.mjs` 177（自动收集两用例改成 agent 语义）、`test/load-check.mjs` 65（add 缺 brief 拒绝、`get` 无 id 报错），全部套件绿。
- **下游 bot 的合并转发应答进得了批次，但内容不展开（`m28267` / `m29922` 用户定案"下游bot的消息的处理和群友的消息用相同的方法"）**：真机事故——下游回 `send_group_forward_msg` 时内容在 `params.messages`（node 数组）里，而动作路径只认 `params.message`，整条提不出文本，空 body 被 Mind 的挡批闸吃掉，【新消息】里永远看不到下游应答过。修法：① `protocol.js` 新增 `segmentsFromParams()` 共享入口——`send_msg` 形状走 `params.message`（数组/CQ 字符串），`send_*_forward_msg` 形状只包一个 forward 占位段（`[合并转发 N 条：内容未展开]`，**与群友聊天记录同待遇**；节点原文挂在 `data.nodes` 上，agent 要看就自己 `onebot_raw` 取原文或调 `get_forward_msg`）；② `stripInlineMedia()` 抽出 `stripSegments()` 并跟到 `params.messages` 这层（节点里同样可能带几百 KB 的 base64）；③ `#resolveDownstreamMedia` 按需摊平节点内容**只用于媒体落地**——字节进了 blob，`stripInlineMedia` 占位里"已落地成媒体引用"才是真话，文本重渲染仍走占位段不会把内容摊回正文（`renderCq` 不吃 forward 占位段：nodes 会被序列化成 `[object Object]`）。同一批的显示层卫生：下游动作发言人不再亮 `downstream-plugin`（优先 `downstreamLabel`）、会话卡滤空文本行、开局快照的存量卡分支同步滤空、"重启前的旧事"措辞改准确。回归：`test/smoke-core.mjs`（segmentsFromParams 两种形状 + strip 跟进转发节点 + 卡片滤空，61 不变）、`test/m15-e2e.mjs`（scenarioDownstreamForward：时间线/批次里是占位、`岀猪车` 不出现、params.messages 原文留在时间线，181 不变）。
- **会话白名单：不同群/私聊各自能用不能用（`m31030` 用户定案）**：`agent.groups`（群号）/`agent.privates`（QQ 号）两张 JSON 数组名单，**白名单制**——没列出的会话一律不调模型（`@` 也不理）；条目只认 `id` 与 `mode`（可省 = 跟随全局 `agent.mode`，写了就只覆盖那一档，批量节奏等仍用全局）。闸在 `observe()` 最前面：`stats.unlisted` 计数、`agents.lastObserve.reason:'unlisted'` 写明为什么不理、不建批量窗口不进唤醒状态；`noteDownstreamSend` 与 `active` 节拍同闸；`scanDue` 对已移出名单的会话顺手清窗。**两张名单都没配 = 功能未启用**（不过滤），配了任意一张即严格白名单（另一类没配 = 那一类全拦）；设置页两键都是**行编辑器**（加行/模式下拉/取消勾选=这条不生效），与 `downstreamTargets` 同一套交互。部署配置已顺手把群 `123456789` 加入名单（跟随全局）。回归：`test/smoke-core.mjs` 纯函数与 Mind 闸两例、`test/m15-e2e.mjs` 新增 `scenarioWhitelistGate` 五连（未列出群/私聊 @ 不理、observer 覆盖压过 @、名单内照常唤醒）。
- **激活收尾防误杀：agent 手头有活时空转超时顺延（`m30055` 会话取证后定案，只做方案 1+2）**：实测 4 个被归档截断的激活会话全是两类"自证行为"——**链路取证癖**（`onebot_timeline`/`onebot_capture`/`onebot_turns` 连环查"下游到底收到没"，一个激活 30 次调用）与**看图不信任**（`onebot_tools` 把被工具面精简裁掉的 `read_image` 自己开回来，甚至起 subagent 读 blob 文件）；回合被拖过 `awakeMs`（激活空转上限，默认 5 分钟）后照常归档，宿主 `stopActivity` 把在飞回合连同 subagent 一起掐掉（真机见到 `Error: subagent run was cancelled`）。两层修法：① **防误杀**——`AgentPool` 新增 `isBusy()`（排队中与在飞的都算忙；`#pending` 计数在 `enqueue` 进、`finally` 出，自清；`rec.busy` 只盖得住已开跑的，盖不住排队的），`mind.#expireAwake` 对手头有活的 agent **顺延**到下一拍再判，活干完自然超时回休眠——守卫只顺延、不放飞；② **指导段对着掐点行为下药**——"排查类问题要快出结论"（`onebot_turns` 带 `withOutcomes` 一轮就能回答，只有解释不了才补一次 `onebot_timeline`/`onebot_capture`，两三次调用内必须给结论，别连环追，群友还在等回复）**不限识图档**；"更不要绕道看图"（禁用 `onebot_tools` 把 `read_image`/`read` 开回来、禁为看图另起 subagent）**仅在 `vision.mode` 为 `describe`/`off` 时**进指导段（`segment` 档模型看得见图，禁令不该出现）。回归：`test/m15-e2e.mjs` 新增防误杀四连断言（忙时顺延不归档、忙完超时正常回休眠，181 → **185**），`test/load-check.mjs` 补指导段两档断言（排查纪律恒在、绕道禁令只在 describe/off）。
- **发言只走工具 + hub-media 图片解析 + 发送失败要交代 + 二次元三道门（2026-10-09，真机事故 #9/#10，`m30282`/`m30383`）**：真机当晚三件事——`onebot_reply` 带的 `hub-media:` 图片引用被**原样**发给上游，LLOneBot 认不得 → `send_msg` `failed -1935986436`，而工具早回了「已排队回复」，模型以为自己发出去了；`/status` 的截图（真实照片）也被跑角色识别，渲染出 `[角色识别: 未能识别]`；还有一句 35 字旁白「（不回复——探针那条就是我刚刚已经转发进群的内容，下游已应答，不重复）」漏进了群。修法四件：① **`onebot_reply` 的 `images` 先解析再排队**：`hub-media:` 引用查媒体库换成 blob 本地路径（与 memes 同待遇），查不到就**当场报错**（`图片引用不可用：…`）——"已排队"必须是真话；② **发言只有一条出口（用户定案，原话："收尾发送的文字不要进对话，改成仅能通过工具发送消息吧。在prompt中说明清楚这一点。"）**：`agent.speakAssistantText` 默认 `false`，普通回复文本只是内部草稿，`isSilentMarker` 保留只服务显式开兜底的逃生门；`onebot_reply` 的描述与 hub 指导段、默认指导词三处都写明"不调工具就是沉默"；③ **发送失败要交代**：`deliver` 失败记一次性 `#sendFailures`，下一批的开头先插一行 `【系统提示】你上一轮排队的回复没有发出去（status=… retcode=… error）：「摘要」…`，取走即清——模型必须知道"没发出去"，才能选择重试或沉默；④ **二次元三道门（用户定案）**：看图结构化输出加「二次元：是/否」行（真实照片/截图/界面/文字图都算否），判否**不问**角色识别（判定缺失照旧问，宁可多问不漏判）；渲染侧置信度降序后只取 top-1（`anime.maxCharacters` 默认 3→**1**），没认出渲染**空串**（不再 `[角色识别: 未能识别]`）；"答了但没认出"也落缓存防重问；门①上线前的老缓存条目缺 `anime` 字段 → 惰性重判一次再落缓存。回归：`test/anime.mjs`（没认出=空串、置信度排序截取、`maxCharacters` 默认 1、没认出落缓存）、`test/m15-e2e.mjs`（门①判否不问后端/判是照常、失败提示一次性且详情齐全、默认策略文本兜底不发言+显式开兜底照旧）、`test/smoke-core.mjs`（「二次元」行解析：全角冒号/括号说明容忍、缺行 null、认不出的值不给假判定、惰性重判+重判落缓存）、`test/load-check.mjs`（hub-media 解析成 blob 路径、失效引用当场报错）。
- **发送失败的消息不算聊天记录（`m30859` 用户报"之前发送失败的消息也进聊天记录里了"）**：修3 让模型知道失败之后，反过来暴露了记账面的问题——`mind.deliver` 照旧把失败条目记进时间线（这层**保留**，排查要用），但 `timeline.onRecord` 四路分发里三个消费面把它当成了"我说过的话"：① `renderWindow` 渲染成 `我：…`，下一轮窗口里模型看到自己"说过"这句话，与【系统提示】的"没发出去"自相矛盾；② `cards.isCardWorthy` 的 `action.startsWith('send')` 把 failed 的 send_msg 收进会话卡并**落盘**，重启都还在；③ `onebot_recall` 把它当聊天记录搜出来。修法：三个消费面按 `direction === 'hub-out' && decision === 'failed'` 过滤（时间线与 `onebot_raw` 原文不动）；`RecallStore` 新增 `verdictOf(id)` 反查一条的裁决、`search` 跳过失败行并在 `failedHidden` 里报数（note 注明"原文用 onebot_timeline / onebot_raw 查"）；`Cards` 新增 `pruneLinesWhere(fn)`，启动时（`hub.purgeFailedSends()`，boot 里 fire-and-forget）按裁决把存量卡里的失败行清掉——这些行是老代码写进卡并落了盘的。回归：`test/smoke-core.mjs`（检索跳过/原文仍在/裁决反查/窗口不渲染 + 不入卡/存量可清/messageCount 下修，61 → **63**）、`test/m15-e2e.mjs` scenarioSendFailureNotice（窗口与会话卡都不含失败的话）。
- **激活期插话：新消息直接递进正在进行的回合（`m31311` 用户定案，默认开）**：用户原话"我觉得应该允许新消息插话才对，激活后批量窗口触发下一轮后直接插话，在prompt中告诉agent，在思考时可能会有新消息发来，可以根据情况判断。"实现走宿主两个收件箱的区别（asar 实测）：`followup()` 排 `next-turn`（**只能等回合结束**），`steer()` 排 `next-step`（下一个步骤边界被认领、拼进**同一回合**；运行时上下文每步重新投影，插话那步模型就看得见最新窗口与记忆；官方示例 `handle.agent.steer({content, source})`）。四处改法：① **`AgentPool.steer(agentKey, {text, summary, parts})`**——只对**在飞**会话生效（`rec.busy` 由 `wake()` 置位/`finally` 清位，两者之间无异步间隙，所以"刚好收尾的瞬间"这种竞态不存在），宿主没有 `steer` 或递送抛错一律返回 `null`；成功返回 waiter（`() => agent.whenIdle()`），`wake()` 与 `steer` **共用同一条 `#userMessage()` 构造路径**（内容段数组 + `source.kind:'onebot-hub'`——传裸字符串模型那边就是收到一坨没头没尾的东西）；② **`Mind.#trySteer()`**——`flush()` 在 `#flushing`（回合在飞）时不再返回 `batch:in-flight` 干等，而是把整批渲染成 `【插话 N 条】会话 …｜现在 …` 递进去，**成功才 `batch.flush()` 排水**（递不进去消息留在窗口里，一条都不丢）；③ **结算只归主 flush**——`whenIdle()` 覆盖插话延长的那几步，所以 `reply.take()`/`deliver`/`#noteSpokeOutcome`/`turnSeq` 仍由主 flush 一次做完，插话路径**不碰**回复缓冲与账本（否则会双计"沉默轮"把激活误打回休眠）；一轮里多次 `onebot_reply` **后写覆盖**（想改口就再调一次，最后一次生效）；④ **激活空转不误杀**——`#expireAwake` 对 `steering` 在飞的会话这一拍先不过期（回合被新消息拖着跑不算空转），`stats.steered`/`lastSteer`/`statsSnapshot.steering` 记账可观测。静默闸口径与主 flush 一致：下游刚答过就**不插也不排水**，留给下一轮正常结算。指导段新增一句"思考时可能有新消息送到，自己判断要不要改口"。回归：`test/m15-e2e.mjs` 新增 `scenarioSteerInterject`（假宿主用"账本 + 游标 + 单飞行驱动器"复刻认领语义：脚本卡在第一步 → 第二批走插话 → 断言**首批候选没提前出站**、驱动器按 `['turn','steer']` 顺序认领、整轮只出站一次且是插话后的回复、窗口与时间线不丢账，199/199）、`test/load-check.mjs`（`agent.steer` 默认 `true`）。
- **一次 `onebot_reply` 发多条（`m32388` 用户提问 → `m32420` 四问定案 → `m32513` 补充）**：用户原话"调用一次onebot_reply时应该可以发多条消息吧"——现状是会话缓冲版**一调只排一条**（一条消息内可以塞引用+文字+多图+多表情，但发不出多条独立气泡），一轮调多次则是**后写覆盖**；另有个直发版调 N 次真发 N 条，两条路径行为还不一致。四问裁决：表达方式"**参考一下aigf-master**"（取证：`nonebot_plugin_aigf_master/unimsg.py:398-449` `compose_unimsg_list` 把段数组拆成消息列表——连续 text/at 合成一条、**每张图独立成一条**、`__init__.py:392-417` 连发无间隔无上限且整个 for 包在一个 try 里；**aigf 的"多条"只由图片切分产生，纯文字永远一条**）、节奏"固定小间隔、可配"、上限"默认 3、可配"、失败"**第 k 条失败即停**，剩下不发，下一批开头如实告知"）；追加两问：文字拆不拆 → "**拆吧，不过@的字段不应该单独拆出来**"，上限口径 → "**只限文字条数（图另算）**"；`@` 归哪一条由 agent 自己用 `parts` 里的 `{"type":"break"}` 决定（已向用户说明并举例）。实现：`lib/reply.js` 重写并新增导出 `composeReply({text,images,memes,parts,quote,maxText,maxImages})`（返回 `{messages:[{segments,text,kind}],dropped,skipped,usedParts,…}`）与 `describePlanIssues(plan)`，`ReplyBuffer` 改为构造时钉上限（`{maxText,maxImages}`）并保留 `segments/text/images/memes` 旧字段供旧调用点；拆条实现是"原子 → 分组"：`pushText(atoms,value)` 把空行分段**之间插 `{kind:'break'}`**（不插 break 就会被"连续文字合成一条"合回去——这是写测试时真踩到的第一个 bug），组内相邻原子之间插**恰好一个空格** `SPACE_SEG`（头尾不插，防两个 text 段渲染端黏成一坨、`@` 后不接空格粘文字），图先 flush 再单开一条（否则图前的文字会被甩成两条、且开头没攒到文字的 `@` 会丢）。发送端 `Mind.deliver` 改成循环：`gapMs` 由 `agent.replyGapMs` 钉（`i>0` 才等）、**每条各记一条时间线**（`refs:{part:i+1,of:n}`）、`ok` 才 `stats.sent += 1`、失败 `break` 并把 `part/of/rest` 写进 `#sendFailures`（下一批开头的提示升级为"第 k/N 条没发出去，后面 M 条也因此没发"），返回 `{sentCount,total,failedAt,results}`，`lastTurn` 同步记 `sentCount/totalMessages/failedAt`（`sent` 改为 `sentCount > 0`——发出去一条就算这轮说过话）。工具侧：两个 `onebot_reply`（会话缓冲版 + 直发版）现在**共用同一个 `composeReply`**，行为一致；`REPLY_TOOL_PARAMS` 加 `parts`，回执多行讲清"拆成 N 条消息（1.文字 2.图 …），按顺序隔一小段发"、超出上限的部分、以及**编造的表情包 id（从静默丢改成明说）**，只有**完全排不上任何消息**才 throw。配置三个新键 `agent.replyGapMs`(400)/`replyMaxText`(3)/`replyMaxImages`(9)，设置页有中文名与说明。回归：新增 `test/reply.mjs` **21/21**（纯函数：拆条规则、上限只限文字、超限丢尾部并如实告知、`@` 昵称丢掉且 skipped、`ReplyBuffer` 后写覆盖、`describeReply` 共 N 条）、`test/m15-e2e.mjs` 新增 `scenarioMultiMessageReply`（4 条顺序出站且每条只装自己那段、间隔真的等了、逐条 timeline `refs.part`、`failAt=2` 时只发 2 条且 `sentCount=1/failedAt=2`、下一批提示含"第 2/4 条没发出去/后面 2 条也因此没发"，204/204）、`test/load-check.mjs`（直发版"文字一条+图一条 = 2 次 send_msg"、`需要 text、parts、images 或 memes`、三个新键默认值，68/68）。
- **一次 `onebot_reply` 的参数 schema 让整个插件起不来（真机事故 #11，2026-10-09）**：用户重启 DSH 后设置页永远停在"正在读取本插件的配置…"、上下游都没连、插件行挂红标，而**本地 68 项 `load-check` 全绿**。取證路径（DSH 不落盘日志，GUI 的红标文字取不到，所以先给插件加了自取证据的手段）：① 排查掉配置/patch 坏值、语法/import、存储文件损坏（43 个 json/jsonl 全可解析）、`lib/index.js` 单独 import 正常，并确认"14514 没监听"= apply 挂在 `connectUpstream()`（`lib/hub.js:1335-1353`）之前，而工具注册（`lib/index.js:2206` 的直发版 `onebot_reply`）**就在它前面**；② 新增 `lib/startup-log.js`：apply 每次装配往 `<storageDir>/startup.log` 追加阶段标记（`config:ready`/`hub:ready`/`mind:ready`/`links:connecting`/`tools:registered`/`apply:done`），抛异常时把 `stack` 写进去，`persist:false` 时不写（测试不污染用户目录）；③ 用户重启后日志直接给出答案——`JsonSchemaError: unsupported JSON schema: parameters.parts.items.required is not supported by the value schema DSL`，栈顶是 `@deepseek-ai/dsh-tools` 的 `assertAuthorKeys`。根因：`0820720` 给 `parts` 元素写了 `required: ['type']`，而宿主 DSL 里 **`required` 只在对象属性节点合法**（`allowRequired: true` 只在 property-map 的子节点传入，数组 `items` 与 `oneOf` 分支都是 `false`），属性节点上的 `required` 还只能是 `true` 标记（真数组由宿主编译期生成）。asar 实测的完整规则（`runSchemaCompiler`）：注解键 `description/title/default/examples` 到处可写；**对象节点必须显式写 `additionalProperties: true|false`**；数组节点 `type/items`；`oneOf` 不能同时声明 `type`、至少两项；标量可加 `enum`/`const`；`type` 只认 `string/number/integer/boolean/null/array/object/json`。修法：① `lib/reply.js` 删掉 `REPLY_PART_ITEM.required`、补上 `additionalProperties: false`（必填性改由说明文字与运行时容错承担，并在 `normalizeParts` 里把"写了别的 type 又没内容"的段也说出来，不再静默丢）；② **`test/stubs/dsh-tools.mjs` 照抄宿主校验**（`defineTool` 里真调 `assertSupportedJsonSchema(definition.parameters)`），这类事故从此在本地就会红；③ 新增 `test/tool-schema.mjs` **15 项**专测门卫本身（11 种非法写法必被拒、常见合法组合必过、插件自己的参数表必过）。写桩时踩到的坑值得记一笔：`authorError` 一开始写成"返回错误"，漏一个 `throw` 就等于整套校验静默放行——现在它自己抛。回归：`test/load-check.mjs` **68/68**、`test/reply.mjs` 21/21、`test/tool-schema.mjs` 15/15、其余 18 套件全 exit 0（`test/hub-e2e.mjs` 需真 NoneBot，不在本地验收面）。
- **`/perm` 一直找不到会话（`m33779` 问答带出来的真机 bug，2026-10-09）**：用户问"改完权限下一次激活会恢复默认吗"，顺着这个问题查下去发现两个问题。①**不持久**：宿主把权限设在 `Session` 对象上，而 `964ddcf` 之后每次激活都开全新会话——所以"改一次长期有效"本来就做不到；`m33800` 用户裁决**就这样、而且要的就是这个**（原话："会话的权限不应该持久给，每次会话给一次权限才安全"），于是把语义写进回话（`describe` 与设置成功都明写"只对这一次激活有效，下次唤醒自动回到部署默认"）。②**根本改不到**：`perms.sessionFor()` 按**无后缀** id（`onebot-hub:group%3A123456789`）去 `sessions.get()`，而真正在跑的会话 id 每次激活都带 `.a<时间戳><随机>` 后缀 ⇒ 命令只会回"会话建起来了，但在宿主的 sessions 里找不到它，改不了权限"。根因是两张 `chosenSessionIds` 表各建各的：一张在 `perms` 旁边、一张在 agent 装配块里（后者才是真正被写入的那张）。修法（`m33800` 选方案 C：**只修 id 不一致，不做持久化**）：把 `chosenSessionIds` 提到外层、`liveSessionIdOf()` 两边共用，`sessionFor` 先查本次激活的 id、没有就 `ensureAgent()` 建起来再查、还是没有就说人话。`test/load-check.mjs` 新增一条（68 → **69**）：假 `sessions.get()` **只认带 `.a` 后缀的 id**（问无后缀 id 一律 null，正是真机的形状），断言命令仍然成功、**一次都没问过那个无后缀 id**、`presets.set` 拿到的是带后缀的会话对象、没唤醒过的会话经 `ensureAgent` 也改得到、认不出的预设名只列可选项。回归：load-check 69/69，其余 18 套件全 exit 0。
- **把"权限不够就开口要"写进指导段（`m33950` 用户要求）**：用户原话"另外在prompt中可以说若出现权限不够时可以跟superuser要一下权限"。DSH 的权限是**超管给的**、而且**一次授权只管这一次唤醒**（`m33800`），所以模型侧正确的动作既不是绕路、也不是假装能做，而是**说清缺什么权限、要它干什么，让超管敲命令**。`buildHubGuidance()` 新增一段，两个分支：①**配了 `chatCommands.superUsers`**——教 `<前缀>perm <预设名>`，并给出"只读资料 → `read-only`、要改文件或跑命令 → `workspace-write`"的对应关系，同时写明"授权只对这一次唤醒有效，别指望上次给过"，外加"别用 `onebot_tools` 给自己开后门"（与已有的看图绕道禁令同一条纪律）；②**名单为空**——整条命令链沉默（不猜谁是管理员），改成"如实说缺什么权限、要它干什么"，**一个字都不提命令**（教模型引导群友敲一条没人能执行的命令是净负资产）。顺带修了两处同源的老问题：①那段命令表原来写死 `/help /status … /perm`，用户把前缀改成 `.` 之后就在教模型敲错命令（`m02289` 那条纪律漏了指导段）——现在命令名从 `COMMAND_SPECS` 生成、前缀按 `chatCommands.prefix` 插值，让路前缀那句也从 `!!` 改成"`!!`（可配）"并用实际前缀举例；② `code.scopes` 那段原来让 agent 权限不够就"如实说没权限读"就完事，现在指向"开口要权限"。回归：`test/load-check.mjs` 指导段用例加 8 条断言（`.` 前缀下不许出现 `/perm`、两个分支各写什么、`read-only`/`workspace-write` 要给出、读源码那条必须指向开口要），仍是 **69/69**；其余 19 套件全 exit 0。
- **示例值体检 + CI/发布流水线（`m34284`）**：用户要求查一遍"默认值和配置举例是不是都是编造的值、有没有混进真机上用的值"。全仓体检结论与取舍：①**zod 默认值全干净**（149 处 `.default()` 逐条看过，没有一个真值）；②**真值混进 4 处会外发的 lib 代码**——`lib/client.js:437` 设置页群白名单的 placeholder 写的是真群号、`lib/client.js:177` `upstreamListen` 的说明举的是真上游反连端口、`lib/index.js:2384`/`2412` 两个工具描述（**进 prompt**）举的 `params` 里含真群号与用户本人 QQ、`lib/index.js:170/686/690/3738` 与 `lib/link.js:801-802` 注释里带着真群号/真 QQ（LLBot 的 `config_3371846367.json`）/真端口/真安装路径——全部换成占位（群 `123456789`、QQ `10001`、反连端口 `8765`、路径 `D:\LLBot-Desktop\data\config_<QQ号>.json`）；③`README.md:47` 同样换成 `127.0.0.1:8765/onebot/v11/ws`；④**`127.0.0.1:8080` 保留**（下游地址占位与两个工具描述里的例子）——它既是真机上的 NoneBot 端口，也是社区里最通用的例子，换掉只会让文档更难抄；⑤`docs/design-notes.md` 这类**真机复盘日志保留真值**（叙事要能对上现场），只把**配置表里的举例**（`:129` `agent.groups` 那行）换成占位，README 里新增「示例值约定」一节把规则写死。CI：新增 `.github/workflows/ci.yml`（push/PR/手动触发，矩阵 Node 22/24 × Ubuntu/Windows，跑 `npm test`）与 `.github/workflows/publish.yml`（打 `v*` tag 触发，先校验 tag 与 `package.json` 版本一致、再跑测试、`npm publish --provenance`，需要 `NPM_TOKEN`；手动触发默认 dry-run）。`package.json` 的 `test` 脚本从 10 个套件补齐到**全部 20 个**（此前漏掉 reply/chat-commands/models/memes/persona/anime/media-gif/imagegen/patch-media/tool-schema），并为每个套件补 `test:*` 快捷方式。装依赖必须 `npm install --omit=peer`：`@deepseek-ai/*` 是宿主提供的 peer 依赖，不 omit 的话 npm 会去 registry 拉一整套宿主包。回归：`npm test` 全绿（20 个套件，exit 0；smoke-core 66、reply 21、chat-commands 31、m15-e2e、load-check 69/69）。
- **CI 首跑两红，抓出两个只在干净环境里才成立的隐式依赖（`m34284` 加 CI 后的连着两次失败）**：本地 `npm test` 一直全绿，CI 一上去就连炸两次，两次都是"本地不可能发生"的那类问题。①**第一次红在 `npm install`**：`ERESOLVE unable to resolve dependency tree`——registry 上那几个宿主包（`@deepseek-ai/dsh-tools@0.0.1-rc.1` 要 `dsh-agent@^0.0.1-rc.1`，而 `@deepseek-ai/dsh-agent-default-model@0.1.0-rc.6` 要 `^0.1.0-rc.6`）**自己的 peer 区间互相冲突**；`--omit=peer` 只决定"要不要装"，不阻止"解析"，所以四个矩阵作业全死在 Install。换 `--legacy-peer-deps`（npm 彻底不管 peerDependencies 的开关）才过。②**第二次红在 `load-check`（61/69）**：`Config is not a function` ⇒ `lib/index.js:26` 那个 `await import('@deepseek-ai/schemastery')` 静默降级成 `null`（这正是它故意写的降级路径），于是所有依赖 Config schema 的对账检查集体失明。根因是 **`@deepseek-ai/schemastery` 从来没被声明进 `package.json`**——本地能用是因为 DSH 装依赖时把它连同 `@deepseek-ai/cosmokit` 一起塞进了插件目录的 `node_modules`，而 `test/stub-hooks.mjs:8-9` 的注释明写"schemastery 仍走真包（Config schema 因此是真校验）"，也就是**整套装配测试的立身之本是一个没声明的依赖**。修法：把 `@deepseek-ai/schemastery@3.18.4` 补进 `devDependencies`（它 `publishConfig.access: public`，registry 上有），CI 装完复跑 `load-check: 69/69`。教训记在这里：**"本地绿"不等于"依赖是声明过的"**，`node --import` 打桩能掩盖缺包，干净环境一跑就现形。
- **CI 第三次红：一个写死的本机路径（同一件事的第三次现身）**：这次只剩 1 条 `load-check` 断言红：「下游源码范围」那套把 `code.scopes` 配成 `D:/LLBot-Desktop-win-x64/bin/llbot`（**本机 LLBot 安装目录**）并断言 `exists === true`——本地当然成立，CI 上四个作业全红。改用**仓库自己**（`process.cwd()`，统一成正斜杠）当"确实存在的目录"，不存在的那条照旧；顺带把 `test/hub-e2e.mjs` 里写死的 `D:\DSH-workspace\DSH-QQ\test\probe_out.jsonl` 改成 `HUB_E2E_PROBE_LOG` 环境变量（默认系统临时目录），把 `test/stub-hooks.mjs` 注释里的 `<安装目录>\…` 改成 `<安装目录>`。**这正是本次"示例值体检"没做完的那一半**——当时只查了默认值、设置页与工具描述，`test/` 里写的机器路径属于"不会外发但会跑到别人机器上"的另一类真值。
- `get_group_member_list` 等只读 action 在 `relay` 预设下会转发上游；上游不可用时返回 1201 而非降级到缓存。
- **回复决策清单进提示词（参考 aigf-master，用户要求）**：用户要求"参考aigf-master在prompt中加上'对哪些消息不要回复'的判断，如果已有就告诉我"。盘点结论：**没有**成体系的判断——只有三条散落的窄规则（`lib/mind.js:87` DEFAULT_GUIDANCE 的"下游 bot 已经应答过的话题，不要重复应答"、`onebot_reply` 工具说明与 `onebot-hub:reply` 会话段里那句"纯灌水、只有表情、下游 bot 已经应答过"），而 aigf-master 有一张完整的回复决策表（取证：`.recon/new/prompt_builder.py.txt:438-450`，old/ 同：@你→回；回复你之前的消息→回；对所有人说的→通常不回；话题无关/不感兴趣→不回；不确定是否在和你说话→不回；群友不感兴趣别继续发言；不要点评图片除非被@；合并聊天记录→不回；小程序/卡片→不回；语音/视频/文件内容不可见→不主动回；QQ表情/链接/位置/音乐可识别→通常不是发给你的；[系统]通知→一般静默（迎新/被戳例外）；另有 `:182`/`:226`"插件/bot 已响应→不要回复"）。补法：`lib/index.js` setup 的 `onebot-hub:reply` 会话段把那句窄规则扩成七条"要不要回"清单——①被@/被引用/私聊要回、不确定就不回；②对所有人喊话（含@全体成员）/话题无关/纯灌水/纯表情通常不回，群友不感兴趣别硬续；③[合并转发]/[卡片]占位与系统通知一般不回（迎新、回应被戳例外）；④不主动点评群友发的图；⑤内容拿不到的（语音转写失败/文件/视频）不主动回、别装看过；⑥可识别的分享类小卡片通常不是发给你的；⑦下游已应答不重复应答（与 DEFAULT_GUIDANCE 口径一致）。**没移植的**：社交能量措辞（该系统已删，见上面"移除社交能量与自带扫描器"一条）；"@你/回复你→回"的正面判定已由 `policy.js` 的 `resolveCalled` 结构化承担（不叫醒就轮不到提示词说话）。回归：`test/load-check.mjs` replySpec 断言补四条（决策清单入口"要不要回"、"合并转发"+"系统通知"两词、"不确定是不是在和你说话"+"别硬续"、"下游 bot 已经应答过"仍在），69/69。
- **发布流水线改走 npm Trusted Publishing（用户要求"发版0.1.0吧，npm用trust publisher来发"）**：`.github/workflows/publish.yml` 从 NPM_TOKEN secret 改为 OIDC——`permissions: id-token: write` 保留、Publish 步骤裸 `npm publish`（provenance 自动附带，删掉 `--provenance --access public` 与 `env.NODE_AUTH_TOKEN`）、setup-node 去掉 `registry-url`（免得往 .npmrc 写一行 `${NODE_AUTH_TOKEN}` 占位符）、新增 Upgrade npm 步骤（Trusted Publishing 要求 npm ≥ 11.5.1，node 22 自带的是 10.x）。关键机制（npm 官方文档 2026-10 取证）：①**包必须先在 npmjs.com 上存在**，trusted publisher 配置挂在包的 Settings → Trusted publishing 下——首发无法走 OIDC（新包只能本地登录发布或 `npm stage publish`）；②配置三要素：org/user、repo、workflow 文件名（精确、区分大小写）；③2026-09-03 之后新建的配置默认只允许 `npm stage publish`，要手动勾上直接 `npm publish` 的许可；④新配置须在 **2 天内**完成首次成功发布，否则作废重建。README「CI 与发布」同步改写并写明首发例外：0.1.0 先本地发，登记配置后 CI 接管。本机实测：registry.npmjs.org 从 Node 侧被 TLS 拦截（`DEPTH_ZERO_SELF_SIGNED_CERT`），`NODE_OPTIONS=--use-system-ca` 当下无效、ping 直接挂起——README:117 记过的老毛病，当下更严重；本地首发能否走通取决于用户当时的网络环境。
- **0.1.1 验证 Trusted Publishing 链路 + tag 自动建 GitHub Release（用户指出"只打 tag 没发 release"）**：0.1.1 只改版本号，用于真刀真枪验证 OIDC 链路——`git push origin v0.1.1` → CI 发布成功（`+ dsh-onebot-hub@0.1.1`，provenance 签进 sigstore 透明日志），注意刚发完 `npm view` 有几分钟延迟。**缺了 release 这步**：publish.yml 只发 npm 不建 GitHub Release，用户点出来后补两件事——①v0.1.1 的 release 手动补建（`gh release create v0.1.1 --verify-tag`，附件用 `npm pack dsh-onebot-hub@0.1.1` 拉下来的与 npm 同内容的 tarball）；②把建 release 固化进 workflow：`permissions.contents: read → write`（`gh release create` 用 `github.token`），Publish 成功后新增 GitHub Release 步骤——`npm pack --pack-destination dist` 出 tarball，`gh release create "$GITHUB_REF_NAME" --verify-tag --title "$GITHUB_REF_NAME" --generate-notes dist/*.tgz`，release 已存在（重跑）时 `|| gh release upload --clobber` 重新挂资产；只在 tag + 非 dry-run 时跑。**没给 0.1.0 补 release**：GitHub 上没有 v0.1.0 这个 tag（首发是手动 publish 的），现在补 tag 会触发 publish workflow 然后 npm 409 撞版本号报红——要补就在 GitHub 网页上手动建 release 指向当时的 commit。
- **识图三连修：空回复重试、失败构成统计、晚到补描（服务器实测"图片全是裸 [图片]"，用户 2026-10-10 报）**：用户在服务器上发现"agent 收到的聊天记录里完全没有图片描述"，并给了会话日志（开局快照里 09:25–10:21 的六张图全是裸 `[图片]（已存为 hub-media:…）`，56 分钟前的也没描述）。排查分三层：①**媒体落地没问题**（引用都在）——排除落地失败；②**门禁全开**（`onebot_hub_status` 的 vision 段：mode=describe、enabled/llm/attachments 全 true）——排除配置没开；③**真凶是模型**：`described: 21 / failed: 77`（≈78% 失败），`lastError: "视觉模型没有回任何文字"`——mimo-v2.6-flash（xiaomi-token-plan-cn）对图片经常"跑完了但一个字不回"，成功样例（lastText，推特截图描述）质量完全正常，所以手动调 `onebot_media` "有时正常"（22% 成功率试几次总碰上）。三处修：①**空回复重试一次**（`lib/vision.js` describeImage 的请求块改成最多两 attempts 的循环，只在"模型没回字"时重试；超时/网络错误不重试——最坏延迟翻倍不值当，交给失败日志与补描兜底）；②**失败构成进 stats**（`errorCounts`：错误文本→次数，上限 16 键、满了挤最冷的；lastError 只留最后一条，分布才能看出"是空回多还是超时多"，`onebot_hub_status` 直接看）；③**晚到补描**（`lib/hub.js` 看图写回后调 `mind.noteLateDescribe(entry, descriptions)`；`lib/mind.js` 用"已渲染 id"表（`#renderedIds`，#batchLines 渲染时逐条登记，400 条上限）判断这条裸 `[图片]` 是否已经跟着某一批发走过了——发过才进一次性队列 `#lateDescribes`，下一轮唤醒在批次行之后追加一块【图片补描 N 条】按说话人对上（`#batchText` 与插话消息 `#steerMessage` 共用 `#takeLateDescribeLines`，取走即清；段会话成功结算时随 `#openingPresented` 一起清空——卡片补丁已把描述写进卡片行，再留着就是重复）。回归：`test/load-check.mjs` 70/70（新增补描行为用例：首轮裸图→补描块带描述与说话人→下一轮不再出现→没渲染过的不补；顺带记一个坑——`resolveConfig` 恒产出两张空名单，`sessionOverrideOf` 据此判"白名单已启用"，测试会话要临时进名单），smoke-core 66/66（抓到一个真 bug：重试循环初版漏了"成功即 break"，每次看图都白跑两次请求——测试的 `streams===1` 断言当场拦下）。

- **生图三件套：引擎可切换（内置/第三方插件）、发送时机可配（直发/agent 决定）、生成的图也要有描述（用户 2026-10-10 定案）**：用户三条决策——`m01427`"在hub的配置项里加个选项，可选择hub自带的openai格式兼容的生图，也可选择调用第三方插件的生图功能"；`m01453`"加一个配置项，可选择生图完成后是由agent决定是否发群聊还是直接发。生成的图还应该能够describe出来"；对接方式选 **B agent 直用**（否决了"hub 后台转调第三方工具"——取证结论：dsh-image-gen 的工具结果里 `savedTo` 只在 `exec.agent?.session.header.cwd` 存在时才有，后台转调拿不到文件，只有 agent 直用才能落文件）。①**配置族扩展**：`imageGen.engine`（`builtin` 默认 / `plugin`）、`imageGen.delivery`（`direct` / `agent` **默认**，用户拍板接受改变老行为）、`imageGen.plugin.tool`（工具名或逗号分隔数组）、`imageGen.plugin.timeoutMs`（180000，min 1000 钳位）。②**`engine=plugin`**：`onebot_imagegen` 不注册；`defaultToolAllow` 并入第三方生图工具（显式配置 → 已知名单 `PLUGIN_IMAGE_TOOL_KNOWN=['generate_image','generate_images','edit_image','image_generate','animate_image']` → `/image/i` 模糊排除 `onebot_*`/`read_image`，结果 log 一次）；setup 加 `onebot-hub:imagegen`（order 112）引导段——有工具教"直接调用，结果含 Attachment ID 与本地路径，hub 会自动落地+补描述，发 QQ 用 onebot_reply images"，没工具明说"别假装生成"；**`tools/post-execute` 瀑布监听**（`ctx.on`，宿主 API `packages/core/tools/src/index.ts:1787-1826`）：对生图工具 `await next()` 拿 decision，从 value/content 里提取 `*.png|jpe?g|webp|gif` 路径（`extractGeneratedImage`），`readFile` 后 `media.saveBytes` 落地成 `hub-media:` 引用 + `vision.describeImage` 补描述，追加 `[hub] 图片已落地/描述/要发到 QQ 用 onebot_reply` 文本块进 content；非生图工具与 isError 原样透传，全程 try/catch 失败不影响原工具调用。③**`onebot_imagegen`（builtin）**：成功后先 `landGeneratedImage`（`media.saveBytes` kind:image 落成 `hub-media:` 引用 + 宿主 attachments 登记），再 `describeGeneratedImage`（vision 开着就描述，`override: hub.models.visionFor(sessionKey)` 跟随识图模型会话化），`delivery=agent` 时**不发送**——返回 `{mode:'agent', hubMedia, description, note:"要发就调 onebot_reply images:[…]，不想发就不发"}`（落地失败退回直发 `mode:'direct-fallback'`）；`delivery=direct` 照旧直发但返回里带 `hubMedia`/`description`。④**`media.saveBytes` 补宿主 attachments 登记**（kind=image 时 `saveImage`，失败不挡落地）。额度逻辑不变。回归：`test/load-check.mjs` 70 → **76**（config 归一、agent 模式不发送+描述齐、direct 模式直发+描述、落地失败退直发、plugin 引擎不注册 onebot_imagegen+post-execute 三例+setup 引导段与 allow 名单），client.js 设置页四键中文名对账。调试教训：load-check 必须带 `--import ./test/register-stubs.mjs` 裸跑会把 agent 通道动态 import 全打断（见下一条），一次 12 条"失败"里 10 条是这么来的。
- **调试事故：裸跑 load-check 的 12 条假失败（2026-10-10）**：`node test/load-check.mjs` 直接跑报 64/76、9 条 wake 路径全挂（`pool.host.create 非 function`、缺 `onebot-hub:context` 等），日志根因 `Cannot find package '@deepseek-ai/dsh-llm'`——`package.json` 的 test 脚本是 `node --import ./test/register-stubs.mjs test/load-check.mjs`，`test/register-stubs.mjs` 把 `@deepseek-ai/dsh-*` peer 包注册成 stub；裸跑没有 stub → agent 通道动态 import 全挂 → hostRef 永不接线。**教训：本地跑 load-check 必须带 `--import ./test/register-stubs.mjs`，或直接 `npm.cmd test`**（`node_modules` 里只有 `@deepseek-ai/{cosmokit,schemastery}`+ws，peer 依赖不落盘）。真正的 bug 只有两条且都在测试侧：`plugin.timeoutMs: 999` 期望 999 但 normalize 按 min 1000 钳位（改成 1500 并补钳位断言）；post-execute isError 分支 handler 原样返回无 content 的 decision，断言对 undefined 取 `.length` 崩（改 `content?.length ?? 0`）。
- **内置生图对齐 OpenAI 官方规范；不做厂商适配（用户定案，2026-10-10）**：用户问内置生图有没有做百炼/智谱/千帆适配，取证（官方 OpenAPI 规范 openai/openai-openapi，全文存 `.recon/openai-openapi.yaml`，CreateImageRequest :46615）后用户拍板："按openai官方的格式来就好了，不兼容的直接用第三方插件就行了。"——**不加** qwen/zhipu/qianfan 协议选项。官方要点：必填只有 model+prompt；`response_format` 已标 deprecated（"Unsupported for GPT image models, which always return base64-encoded images"，`url` 只服务已退役的 dall-e）；gpt-image-2 起任意宽高**必须能被 16 整除**（宽高比 1:3~3:1，上限 3840x2160）；错误走 HTTP 状态码 + `{error:{...}}`。据此两处收紧：①**`watermark` 默认不发**（不是官方参数面里的键，严格实现可能 400；显式配置 `imageGen.watermark:true` 才透传给支持它的中转），`client.js` 设置页说明同步改；②**size 对齐 16 步进**（`generate()` 里 `normalizeSize(..., {align: 16})`——16 的倍数必是偶数，对只要求偶数的老网关安全）。保留 `response_format:'b64_json'`（deprecated 但仍在官方 schema 里，保底让兼容网关直接回 base64，省一次下载往返；url 分支本来就能接）。已知的非官方形状：参考图走 JSON `image:[dataURI]`（官方 /v1/images/edits 是 multipart）——**有意保留**：真机中转站验证过的是这条 JSON 路，改成 multipart 反而会弄坏现网。回归：`test/imagegen.mjs` 20 → **21**（新增"默认无 watermark 键 + size 16 步进 + 显式开启才透传"），全量 npm test 绿。


- **生图实弹演练揪出双料类型谎报；onebot_media 的 link 落地也补上 describe（2026-10-10）**：用户"用我现在配置的模型参数生成一张图看看"。实弹结果：豆包 Seedream 正常出图（请求 1024x576 被 minSize 面积顶成 2560x1440——normalizeSize 里 minSize 优先于 maxSize 的既定行为），但 describe 报 "Declared image type does not match its bytes."，media 统计 blobs:1/attached:0。查魔数：**字节是 JPEG（FF D8 FF E0 JFIF），却带着 image/png 的声明**——两层都错：① `lib/vision/imagegen.js` 的 `decodeB64` 对裸 base64（b64_json 最常见形态，不带类型信息）一律兜底成 `image/png`（`DEFAULT_MEDIA_TYPE`）；② `lib/media.js` `saveBytes` 里声明类型赢过字节嗅探（`mediaType ?? sniffed.mediaType`）。修法：① imagegen 加 `sniffImageType`（PNG/JPEG/GIF/WebP 魔数，与 media.js 同表），**嗅探优先**、data: 前缀声明只当兜底；② saveBytes 只在"两边都是 image/* 且嗅探确定命中且不一致"时改判信字节，其余场景保留声明（嗅探没命中 ≠ 声明错了）。顺手发现 `onebot_media` 的 `describe:true` 只在"按消息 id"那条路生效，直接给 link 落地的图悄悄跳过（与工具说明不符）——把 describe/anime 块抽成 `describeImageRefs` 两条路共用，link 路补上 `descriptions` 返回。回归：imagegen 21→**22**、load-check 76→**77**、smoke-core +1（saveBytes 类型打架改判用例），全量绿。教训同事故 #9：**上游/调用方给的类型声明只是主张，字节魔数才是事实**。

- **识图失败要亮出来 + 没有描述就不做角色识别（用户定案，2026-10-11）**：用户在服务器会话日志里发现"识图没描述但有二次元识别"。机制（`lib/hub.js` `#enrichImages`）：describe 与 anime 是同一次字节后的两步，旧门②"判定缺失宁可多问不漏判"（`judged?.anime !== false`）——describe 挂了（判定拿不到）时 anime 照跑，就出现"孤零零一个角色名、没有任何画面描述"的状态。用户两步定案："按b改吧，再加上一个判断：无描述时不给角色识别的结果。"修法：①**失败亮进上下文**——describe 最终失败（空回重试后仍空/超时/报错）时，`ref.text` 写 `（识图失败：原因）`（原因截 160 字），agent 知道"没描述"是失败不是没内容，hub 日志的 `看图失败（不影响转发）` 行保留；②**门②收窄**——`animeOn && bytes && parts.length && judged?.anime !== false`：没有描述（含 vision.mode 配置上就没 describe 的情况）一律不问角色识别；判定缺失（描述在、模型没按格式答）仍照问。行为变化：anime-only 配置（describe 关、只开识番）从此不再出角色名——这是用户要的"宁缺毋滥"。**枚举下拉补齐**：`imageGen.engine`/`imageGen.delivery` 之前在设置页渲染成文本框（用户："新增的几个配置项怎么没有下拉选择，补一下"）——单一出处定为 `lib/vision/imagegen.js` 导出的 `IMAGEGEN_ENGINES`/`IMAGEGEN_DELIVERIES`，宿主归一化（`lib/index.js`）与设置页 `ENUM_OPTIONS`（`lib/client.js`）都改引它，`test/client-manifest.mjs` 的键集断言同步。回归：`test/m15-e2e.mjs` 210→**211**（新增门②断言：描述失败不问后端、上下文带失败原因；写测试时踩到空回重试会吃第二个队列项——`describeQueue.push('')` 只够一次尝试，重试会 fallback 到默认描述，必须 push 两个空串），client-manifest 15/15，全量 npm test 绿。
- **表情包积极性：正向引导三处 + 库容量配置化（用户定案，2026-10-11）**：用户"表情包发送的积极性不是很强"，点名对比 `nonebot-plugin-aigf-master` 的 prompt。取证结论（`.recon/new/prompt_builder.py.txt` / `meme_store.py.txt`）：两边的**硬规则几乎同构**（不编造 id / 正文不带 id / 结构化字段发送），差异全在**语言取向**——aigf 的清单标题点明用途"## 可用的表情包（用于发送）"、每条带"适用场景"标签、还有能量<20% 时"用几个字或表情包打发"的软提示；我方清单从头到尾全是禁令措辞（不要编造/只能用列出的），**零正向引导**，模型自然把清单当约束读而不是当弹药库用。修三处：①清单头加用途与正向引导——"表情包库（**用于发送**，共 N 个；…；**气氛合适就发一个，别让库白攒着**）"（`lib/memes/store.js` renderForPrompt）；②关键词标签对齐 aigf——`describeMeme` 的 `m3（开心、得意）…` 改成 `m3（**适用场景**：开心、得意）…`，告诉模型"遇到这个气氛就可以发"而不是干巴巴的检索词；③回复决策清单（`lib/index.js`）补一条正向场合："一句话就够、或气氛正好的场合，可以用一个表情包代替文字回……这也是'开口'，不算沉默"——原清单九条全是"通常不回"，没有一处"什么时候可以花小钱开口"。**库容量配置化**：`maxCount=200` 一直是 MemeStore 构造参数硬编码，配置面没有它（用户："配置项里面没有，可以加上"）——`memes.maxCount`（schema/归一化/构造三处接线 + 设置页 label，重启生效）。**清理逻辑对比结论：不重写**——aigf `_cleanup_score = oldness*seldom`（归一化加权，分数大先删、recent 软保护垫底、只清自动收集）；我方淘汰序"少用 → 久未用 → 建得早 → id 小"+ 最近用过受 `recentShown` 保护，意图等价且保护更明确，保持现状。回归：`test/memes.mjs` 格式断言同步（describeMeme/清单行），renderForPrompt 新增"用于发送 + 气氛合适就发一个"断言，全量 npm test 绿。
- **README 瘦身：CI/发布与示例值约定搬进本文（`m02693` 用户定案"应该写到design-note里面，而不是readme"）**：README 的定位是"使用者只需要看根目录的 README"——安装、配置、行为约定、工具清单；而「CI 与发布」（ci.yml 矩阵与 `--legacy-peer-deps` 的缘由、publish.yml 的 Trusted Publishing 流程、`DEPTH_ZERO_SELF_SIGNED_CERT` 的本地解法）与「示例值约定」（文档/注释/设置页/工具描述里的占位值规范）是**开发者的仓库约定**，读者是改这个仓库的人。两节原文搬进 §8 末尾（「CI 与发布」「示例值约定」），README 删去并保留指向 design-notes 的那一行；内容一字未改（0.1.2 起的 Trusted Publishing 流程以这版为准，§9 里 `m34284` 那条"需要 NPM_TOKEN"是当时的历史记录）。纯文档移动，无行为改动、无回归需要跑。
- **aigf-master 表情包数据迁移（`m02597` 用户要求"帮我把aigf-master的表情包数据转换成hub的数据吧"，`m02635` 定"先发版0.1.3，发完再转"）**：数据勘察——`nonebot_plugin_aigf_master/memes/` 下 137 个图片文件、`memes.json` 29 条管理员收录（`{id, path, keywords, description}`）、`collected.json` 100 条自动收集（多 `usage_count` 与 `saved_at`（epoch 秒 float）），`path` 是相对数据目录的裸文件名；129 条有元数据、8 个孤儿文件。落点：`MemeStore.importAigf(dir)` + `scripts/import-aigf-memes.mjs` CLI（`scripts/` 进 `files` 清单，npm 安装的服务器也能用）。**为什么不做 `onebot_memes` 工具 action**：运行中的 hub 进程没有新代码，工具路会踩"活进程内存态之后落盘盖掉导入"的坑；脚本离线跑，先停 DSH 或确认没有表情包变更再执行，重启后随装配载入。**为什么不走 `collect()` 逐条收**：aigf 的 `usage_count`/`saved_at` 会被 collect 抹成 0/now——迁移要保真（usage 决定清单排序与淘汰次序），且上百条逐条落盘浪费；importAigf 一次读、批量收、**一次落盘**。映射：description → brief+description（aigf 描述就是一句话简介，两用）、keywords 原样、usage_count → uses、saved_at → createdAt、lastUsedAt=null（迁移来的"用过"不是这个 bot 用过，不进保护池）、savedBy='import:aigf-master'（载入侧凭它认正身）、source='aigf-master'、aigf 侧 id 存 messageId 便于回溯。收编次序：管理员收录优先、自动收集按 usage_count 降序——容量不够先保人工挑的；容量是硬约束，装不下**不淘汰现有条目**，如实计入 skippedOverCap。去重 sha256 批内互查+对已有库；媒体类型魔数嗅探优先（`sniffMemeImage`，PNG/JPEG/GIF/WebP）、扩展名兜底、都认不出跳过——**嗅探与扩展名都认不出才跳**（.jpg 里装文本这种病态文件按扩展名收，真迁移里不存在；本测试用 `.dat` 锁"都认不出才拒"的语义）。回归：`test/memes.mjs` 新增 5 条（保真映射+真落盘、批内/对库双去重、缺文件+认不出+空/不存在目录、容量硬约束不淘汰现有、savedBy 重建存活+seq 续上）。

- **工具面 allow 白名单改 deny 遮罩：预设工具晚到不再永久失踪（实测 bug，`m03069` 定要求"不管 default 是谁都该顺利加载 default 预设里的工具"）**：现象——hub 建的会话（本机 desktop 档 + 服务器）工具面里 `web_search`/`web_fetch` 为 0、连系统提示都没有，桌面 GUI 新会话却有。根因：`wrapSetup` 在 `presetsSvc.mount` 返回后立刻按 allow 白名单遮工具，而 mount 返回 ≠ 预设子插件都注册完（web 工具来自 effect-scoped 的 `@deepseek-ai/dsh-tool-web`，晚到）——allow 取"当下视图"的交集，晚注册的名字被丢出名单；`restrict({allow})` 按名字遮 global 层 → **永久**不可见。修法取 fail-open 方向（deny 化，参考梁神 tool-catalog 的 deny 分页 + 先解除再读 schemas 的套路）：`defaultToolDeny` 只遮"当下真实存在"的名字——keep = `SLIM_KEEP_EXTRA`（`vision.mode` 无 `segment` 时去 `read_image`）∪ `onebot_*`（排 `onebot_reply`）∪ `pluginImageTools`，deny = known − keep，晚到的预设工具天然不在名单里=可见；`applyToolDeny` **先解除旧限制、再求值**（惰性 fn 形式：限制挂着读 `schemas()` 是遮后视图，被遮的名字缺席，照抄进新名单等于焊死"恢复可见"的路），求值/apply 抛错一律降级"不遮"并 log。`onebot_tools` 语义随之翻转：enable=从 deny 删、disable=加入、all=解除、slim=回默认名单；纯查询也借"解除→抓全景→挂回"窗口抓真实全景（全景视图只在旧限制已解除、新限制还没挂的窗口里抓得到）。**新用例当场拦下第二层 bug**：`applyToolDeny` 先原地清空 `rec`（`rec.deny=null`）再求值惰性 fn，而 `onebot_tools` 闭包读的 `rec0` 与 `rec` 是**同一个对象**——任何一次 `onebot_tools` 调用都会把遮罩名单静默清空（查询分支永远读到已清空的 null → 重挂空名单 → 遮罩悄悄解除）。修法：进门前把 `rec0.deny` 拍成快照，闭包只读快照。调试插曲：探针一度显示"set 写入 deny 非空、随后 get 读到 null、中间无写入"，加 mapId 才发现是三个 hub 实例三个 Map 的假象，真因就是上面的原地突变。回归：load-check 76→**78**（pg 用例断言翻转到 deny 语义 + 新用例"onebot_tools：遮罩语义"覆盖 list/enable/disable/all/slim 五路），全量 npm test EXIT=0。
- **预设切换：遮罩管不到的预设工具只能"整档换预设"（`m04436` 服务器日志 → `m04657`/`m04664` 用户定案）**：0.1.4 服务器实测推翻了"deny 遮罩能收走预设大件"的预期——服务器会话请求头里 subagent/workflow/goal/task_board 全都在，`onebot_tools{list:true}` 的"全世界"只有 29 个工具，`enable:"subagent,web_search"` 一律 unknown。挖宿主源码定性：`tools.restrict()` 的文档原文 "**Restrictions intersect; scoped registrations remain visible**"——它只遮 **global 层**；而 `agentPresets.mountPreset` 源码自带 `scopeOf(ctx) === undefined` 抛错，预设插件（tool-web/tool-fs/subagent/goal…）全部注册进 **agent 作用域层**，每会话一份。遮罩规则只看挂载途径不看官方与否：经预设挂载的（含第三方预设插件）谁都遮不到，profile 直装不走预设的才是遮罩管辖范围（梁神 `tool-catalog.mjs:572` 的注释亲口承认同一件事）。顺带解开两个悬案：①服务器请求里 `load_workspace_dependencies` 缺席 = deny 遮罩在真实干活（它是 profile 直装的全局工具）；②`onebot_reply` 在遮罩名单里却被防御性剔除（`:1900` 的 `n !== 'onebot_reply'`），行为对、注释前提（"own 层"）与服务器现实不符。修法定案（用户 `m04657`："把hub默认的预设指定为精简后的，取回工具时直接切换到dsh的默认预设，进入休眠后切回精简预设"；`m04664`："切换后需要在prompt中说明一下开放了工具使用"）：新增 `agent.preset` 配置（精简预设 id，空=profile 默认）+ `onebot_tools` 新 `preset` 参数（default/slim 两档排队）。实现走**建会话时换装**而不是 select：预设挂在会话上、resume 会断言预设没变（`assertPresetUnchanged`）、`agentPresets.select` 首回合后锁死（agent-preset/locked）——好在枢纽会话本来就"每次激活一个全新的"，换预设 = 唤醒前把当前会话 retire（`applyPresetSwitch`，挂在 `presetPool` 转发代理的 wake/retire 里：wake 前检查换装、retire=休眠回切时清三张表），下一次 `ensure` 自然 create 进新预设（`meta.agentPreset` + setup 里 `mount(agentCtx, pid)`，`presetForAgent` 每次 create 现算并按**意图**记 `presetApplied`，解析失败退回 profile 默认也不空转）；新会话 setup 从 `presetNotice` 取一次性说明段 `onebot-hub:preset`（order 108）告诉模型"工具面变了、休眠会切回、提前切回用 preset 参数"。`onebot_tools` 响应加 `preset:{config,current,queued,note}`，描述写明"预设作用域工具遮罩管不到，enable/disable 报 unknown 属正常，大件开关用 preset 整档换"。fork 复制会话换预设的提案（用户 `m04628`）核实后否掉：child 继承源预设且带历史，select 必锁。回归：load-check 78→**79**（新用例"agent.preset：精简预设建会话 + 整档切换 + 休眠回切 + 未知预设退回"），stub `fakePresets.resolve` 改为带 id 按名解析、未知抛 agent-preset/not-found。


- **预设定稿：插件自带精简预设、点名一次性+强制回程票、点名后立即重开激活（用户 m04972 三点反馈推翻首版）**：首版（上一条）让用户填 `agent.preset`、点名排队到"下一次激活"才生效——用户三点推翻：①"精简预设由插件直接定义一个啊，为什么还要手动定义？？？"（配置删了，装配时 `agentPresets.register({ id: 'onebot-hub-slim', plugins: [] })` 自带一个空插件预设，重复注册 try/catch 退默认；`agent.preset` 配置族整体删除）；②"切换预设后应该在下一次激活时强制切回来，而不是由 agent 决定"（换到 default 的那一刻就排**回程票** `presetChoice.set(key,'__config__')`，下次 create 必回 slim；休眠不清票所以跨休眠也生效，agent 想续留就再点名一次）；③"排队制是什么意思？agent需要工具时还得等下一次激活才能切预设？"（真 bug：点名走工具调用，回复末尾就休眠 retire 了，排队永远不落地——修法=`mind.reawake(sessionKey)` 裸唤醒（跳过批次门/静默闸/快照），工具里 fire-and-forget 排队（池子按 agentKey 串行天然排在本回合后，**await 会死锁**），本回合结束立刻交还旧会话、以目标预设建新会话并从 `presetNotice` 注入 `onebot-hub:preset` 说明段（order 108，m04664"切换后需要在prompt中说明"））。状态机要点：**create 就是点名的落地时刻**（`presetForAgent` 里消费 `__dsh_default__`、记 `presetApplied` 意图账与 `presetSessionPid` 活会话账）；`presetFormOf` = choice 优先、否则沿用 applied（否则换装当轮又被 create 建回 slim，换装蒸发）；`__config__` 回程票只在 applySwitch 的"已是目标形态防空转"与"真换装"两处消费；resume 一律用 `presetForResume`（活会话建会话时的那份——宿主断言 resume 不能换预设，把待落地点名算进 resume 会被真宿主直接拒）。调试揪出的两个低级坑：①`mind.reawake` 的 IIFE 同步段引用自己 `const task`（TDZ "Cannot access 'task' before initialization"）——首行 `await Promise.resolve()` 让赋值先落地；②编辑冲突留下两行 `presetChoice.delete(key)`（条件行+无条件残留行），回程票落地即被误删——`grep presetChoice` 全量数引用才抓到。回归：load-check **79**/79（内置预设 meta+mount、点名→lastReawake→standard+说明段、round(2) 强制回 slim、跨休眠点名仍生效、unknown 拒收），stub `fakePresets` 加 `register`。后续打磨（m05515"切回精简不需要说明"）：说明段只开全量时设（回精简=回到常态，没什么可交代），`presetNoticeText` 收成单文案、两处 set 加 `desired === 'default'` 门，测试断言翻转为"回切不再新增说明段"；`onebot_tools` 工具描述同期重写（默认面有什么→全局工具开关→预设大件只能整档换→一次性语义，去掉过时的"45K 字符"数字）。
- **识图 8MB 上限不再掐图片（用户 m04935"识图功能是不是有8MB的大小限制？有的话把限制去掉"）**：`media.maxBytes` 默认 8MiB 本是"超限只记元信息"，但对图片这条链成了变相识图上限——blob 不落盘→`#enrichImages` 拿不到字节→"没有图片字节"→`[图片]（识图失败）`。三处修：①`lib/media.js` blob 落盘门改 `kind === 'image' || bytes.length <= maxBytes`（图片放行落盘），超限对图片**不标 error**（识图环节见 error 会直接放弃）、也不登记宿主 attachments（主请求别被巨图撑爆——segment 模式仍然瘦身）；`#readLocal` 的 4×maxBytes 早退同样豁免图片；②`lib/hub.js #enrichImages` describe 前压小：`#shrinkImage` 循环至多 3 次直到 ≤ maxBytes（PNG 解码等比缩 60% 重编码 / GIF 关键帧拼图，产物都是 PNG → `describeType='image/png'`；第三参 typeOverride 处理"第二轮迭代字节已是 PNG 而 ref.mediaType 还是旧值"的分支错位；JPEG 无解码器解不了就原样交模型，上游拒了如实报失败），sha256 仍传全图哈希（描述缓存稳定）；anime 路径拿全尺寸字节+自己的 shrink 回调，不受影响；③配置文案同步（`media.maxBytes` note 改"图片不受此限…看图前会先压小"）。测试坑：MediaStore 的 blob 门挂在 `#log`（JsonlLog，仅 `keepBytes` 时存在）上——测试造 oversized 图不能传 `keepBytes:false`，否则blob 门整体关闭，跟图片放行无关。回归：smoke-core 新用例"超大图放行落盘且不标 error（识图要看字节），非图片照旧拒绝"，全量 npm test 绿。


- **slim 预设补 11 个原生工具（用户 m05750"常用 11 个原生工具也放到 slim 预设里吧"）**：动机——本机 slim 会话实测 `onebot_tools{list:true}` allowedCount:28（只有 onebot_*），read/grep/pwsh/web 等原生工具一个都没有。定性：**原生工具不是 core 全局注册，而是预设插件提供的**（standard 会话请求头 54 工具里它们全在预设作用域层，`SLIM_KEEP_EXTRA` 留不住不存在的名字）。权威组成的出处：`@deepseek-ai/dsh-web-app` 的 bundle patch 注册 `agent-preset-registry`（`default: standard`）后注明 "shipped preset declarations follow as separate patch files under `presets/`"——`presets/standard.patch.yml` 就是 standard 预设的 authoritative 插件清单。改法：新增 `SLIM_PRESET_PLUGINS`，逐行照抄其中属于这 11 个工具的 6 行——`tool-fs`（read/write/edit/read_image）、`tool-fs-search`（grep/glob，`config.sampleOverCapGlobResults:false`）、`tool-pwsh`（非 win32 `disabled`，同官方）、`tool-jobs`（job_*）、`tool-web`（web_search/web_fetch，`config.fetch:true` + `searchTimeoutMs:60000`）、`tool-todo`（todo_write，`config.allowParallelInProgress:true`）。两个已知前提与官方预设同款、不另设防：①fs/web/attachments 等 provider 服务（dsh-fs-sandbox、dsh-web、dsh-attachment…）由 dsh-base 全局层提供，profile 没有 dsh-base 时这些行挂不上——registry 对激活失败**不抛**（吞进 record.broken 只 warn），但挂载失败的预设在 mount 时抛 agent-preset/invalid、每个会话创建都得撞一次，所以 register 后立刻 `resolve(SLIM_PRESET_ID)` 体检一次，broken 就当没注册过退回 profile 默认；②`dsh-tool-fs` 的 Config 只有 read 限流四项、没有 per-tool 开关，write/edit 随包一起进（官方 standard 也这样）。测试：stub `fakePresets.register` 把 definition 记进 `recorded.presetRegisters`，预设用例加断言（slim 清单正好 6 行、包名齐全、tool-web config 照抄、tool-pwsh disabled 跟平台走），load-check 79/79、全量 npm test EXIT=0。

- **一轮多次 onebot_reply 只有最后一次发出的机制与 14:22 消息不全事故（用户问"onebot_reply只有最后一次调用才发出的约束还在吗？"）**：约束**还在**，三层：①工具描述明说"一轮里后一次调用覆盖前一次"（lib/index.js makeReplyTool）；②代码层面 `ReplyQueue` 只持**一个**候选（lib/reply.js capture 直接覆盖 `#candidate`），唤醒结束后 mind.js 只 `take()` 这一个候选投递——前几次排队的内容**静默蒸发**；③设计动机是"agent 改口重发"，但实测 agent 的真实用法是**分批发长报告**，覆盖语义正好把前面的批次吃掉。14:22 会话（amv6anseisd2t）实锤：一个回合里 3 次 onebot_reply（6/4/1 段），每次回执都说"已排队回复…拆成 N 条…按顺序隔一小段发"——**回执撒谎**（前两次根本没发出）；再叠加每次调用的文字条数上限（`replyMaxText` 默认 3，m32420）丢了 3+1 段，而丢段的回执写"超出上限（undefined）"——capture 没把 plan.maxText 抄进候选、describePlanIssues 只拿到 {dropped}，上限显示成了 undefined（显示 bug，实际是 3）。模型于是相信"报告已发完"（下一轮原话"报告已发完，保持沉默"）。**已改**（用户点名）："点名 onebot_tools 切换预设后直接结束本轮即可自动切换、不要做额外动作"四处落位（onebot_tools 描述、preset 参数描述、点名即时 note 两分支、presetNoticeText）。**待用户定案**的语义修复选项：A. 新排队时把上一条未发的候选**立即发出**（分批全到达，改口场景会草稿+终稿都发）；B. 累积到回合末一起发；C. 只改诚实回执+放宽上限。两处无论如何都该修的小项：覆盖回执警示、"（undefined）"→实际上限。

- **reply 多次调用语义定案 A：新排队时先把上一条未发的立即发出（m06083 用户定案，推翻"后写覆盖"）**：14:22 事故（上一条）的语义修复。定案原话（意译）："感觉还是新排队时把上一条未发的立即发出好一点，再在 onebot_reply 工具的说明中写清楚调用后会直接发出消息，并且允许多次调用。"（讨论中用户先提议过 B+撤回（m06019），我动手后喊停（m06078），最终选 A、撤回手段不再要求）。实现：`makeReplyTool` 加第 4 参 `{ deliverNow }`——execute 先做**全部校验**（图片/表情包解析、空内容检查；新调用自身有错时上一批原封不动留给回合末，不会被白 flush），然后 `reply.take()` 上一批经 `deliverNow(candidate)` 立即发出（接线=`mind.deliver(sessionKey, candidate)`，与回合末同一条出站链；只读模式 deliver 内部返 null，回执如实说"没有发出（只读模式）"），再 capture 本批。回执口径：冲正成功"上一条回复已直接发出（N/M 条）"、失败"发送失败（第 X/Y 条没发出去，retcode …）；本次内容照常排队"（deliver 的 failedAt 是 1 起数，别再 +1）；本批"已排队回复（下一次调用或回合结束时发出）"。顺带修两小项：①capture 候选带上 `limits:{maxText,maxImages}` 与 `skipped`——"超出上限（undefined）"显示 bug 的根治；②`describePlanIssues` 拿到实际上限。缓冲层不变（同刻最多一批，最后一批回合末发出），mind.js 零改动。工具描述按定案重写："调用后会**直接发出消息**——一轮里**允许多次调用**，长报告分多次调用发正是推荐用法：每次新调用都会先把上一次已排队、还没发出的内容立即发出去"。测试：m15 插话场景（scenarioSteerInterject）改用**真** makeReplyTool（setup 里 `{ reply, mind: mindRef, sessionKey }` 接线），断言翻转为两批按序出站（第一批被第二次调用冲正、插话回复回合末出站）；load-check 新用例"onebot_reply（会话缓冲版）：新排队先把上一条立即发出"覆盖冲正成功/失败回执与描述断言，78→**80**。坑：lib/index.js 里有**两个同名 onebot_reply**——top-level 直发版（hub 自己发言，`ctx.tools.register`）与会话缓冲版（agentCtx setup），load-check 的 `recorded.tools.find` 拿到的是直发版，描述断言必须对缓冲版真例化来做。

- **插话闸门从"每回合一次"改为"每批次一次"：长回合里每一批消息都插得进去（m08218 用户定案）**：用户发现"每过 `agent.batchMs` 就提交一批，如果一回合只能插一次，后面的批次不就一直堆着？"——机制确认（lib/mind.js）：回合在飞时 `scanDue` 每 `tickMs` 挑中到期批次（`BatchWindow.shouldFlush`：攒满 `batchSize` 或 `openedAt + batchMs`，lib/agent/policy.js），`flush()` 进门转 `#trySteer`；旧代码 `#steering` 是"单会话单飞行"（`Map<sessionKey, task>`，要等 `whenIdle()` 整轮空闲才清），第二批起一律返回 `steer:pending`**且不排水**（只有成功递给宿主才 `batch.flush()`），于是每一拍都重试、每一拍都 pending，全堆到回合结束当**一整坨**进下一轮——批与批的边界、与回合内已发生对话的时序都丢了。改为每会话一组任务（`Map<sessionKey, Set<task>>` + `#steerInFlight()`）：**闸门降为"每批次一次"**，批次自身就是节流器（一批最多 `batchMs` 一次）；同一批不会被插两次，因为 `pool.steer()` 成功后**同步** `batch.flush()`（中间没有 await，单线程下不会被重入）。连带改动：`#expireAwake` 的"手头有活就不睡"改判 `#steerInFlight(sessionKey) > 0`；状态输出 `steering` 从 `[sessionKey]` 改成 `[{sessionKey, count}]`。**已知代价**（用户接受，不加 `steerMaxPerTurn` 阀）：`batchMs` 默认 8s，一个长回合最多能插进约"回合秒数/8"次 → 模型多跑几步、多烧 token；"递给宿主但还没被认领时回合就结束"的窗口随批次数放大（现在就是"递给宿主即排水"，宿主没有可靠的"已认领"信号，真丢消息再考虑未认领回灌）。**插话注入位置**（顺带查清，`@deepseek-ai/dsh-agent-loop/lib/index.js`）：hub `pool.steer` → 宿主 `steer(input) = send(input, "next-step", true)` 进 **next-step 收件箱**（不是 next-turn），每个**步骤边界**由 `preStep` 的 `inbox.claim()` 认领成这一步的 user 消息（上一段工具结果之后、本次模型调用之前）；回合收尾判定会看 `inbox.nextStep.length === 0`，插话还在就再跑一步、不丢；动态上下文只在**真的变了**时才附一条快照消息（`RuntimeContextProjection.project`，`retained?.text === snapshot` 就跳过）。插话正文按 `#steerMessage` 渲染=【插话 N 条】头 + 与 `#batchText` 同一套条目渲染，**不带开局快照**（本段已给过）。测试：m15 新场景 `scenarioMultiSteerInterject`——一个回合卡住时连插三批，断言步骤序列 `['turn','steer','steer','steer']`、三批按序认领（正文各含自己的内容）、首批+三批回复共四次按序出站、飞行中 `steering[0].count === 3`、收尾后 `steering` 归零、四条都在窗口里；主套件 211→**214**。

- **记忆的"提升为长期"与"积极删短期"（`m08521` 用户定案，点名参考 aigf-master）**：用户要求"加上及时删除过时短期记忆和将重要记忆转化为长期的引导"。取证（`D:\DSH-workspace\nonebot-plugin-aigf-master\nonebot_plugin_aigf_master\prompt_builder.py:293-317`）：aigf 的短期块写着"对话有新进展→修改；话题结束或被取代→删除；重要且长期有效的信息→**提升到长期记忆**（群友的个人信息写入群友信息，群规/重大事件写入长期记忆），写入后从短期记忆删除"、"保留当前话题的要点即可（建议不超过 8 条）"，长期块写着"被证伪、过时、不再适用→delete（积极使用）"、"值得记：群规、群内重大事件、长期有效的事实"。**在 aigf 里"提升"能成立，是因为短期/长期是两个独立数组**（`memory_store.py`），写 `long_term.add` 就是往另一个数组写；我们这边只有一份库、块由 `scope` 推，模型把同一句话写进 `long_term` 只会撞上"已有同一条"——库里什么都没变，光加引导会变成骗人的话。所以两处一起改：①**引导**——`lib/mind.js` 的 `DEFAULT_GUIDANCE`（`m08521` 后在"每次回复前都评估一遍记忆"那条后面新增两条）+"`lib/index.js` 的 `onebot_memory` 工具描述"写明"短期是临时的：话题结束/被取代/已解决或过期的用 delete 及时清掉"与"重要且长期有效的写 `long_term.add` 就是提升：同文本会**就地提升**成长期并移到长期块，别先删短期里那条（删了就等于把这条删掉）"。②**让提升真能生效**——条目新增存储位 `term`（`'short'|'long'`，**不进去重键**，所以提升不会造出第二条）；`memoryBlocks` 的分块口径变成"长期＝提升过的（`term:'long'`）**或**别处学来的（`scope` 不是本会话/本世界），其余是短期"；`applyMemoryOps` 的 add 命中同文本（可见列表里就有，或 `store.add` 的 `deduped` 认出"其实早有这条"——后者覆盖"同一批里前面几行刚写进去"）且块为 `long_term` 时走 `tryPromote` → `store.promote(id,{visibility})`，回执里记 `promoted`；升不动时在 `rejected` 里说清是哪种（"这条已经是长期记忆"/"同文本的条目是在别的会话里学到的"/"私聊里学到的不能跨会话说"/"内容被判为敏感，连代码也不升格"）。**硬边界没动**：能不能升格仍由 `inferWriteVisibility` 判（私聊来源一律 `private`、敏感内容一票否决），模型给的 `visibility` 照旧被忽略并记 rejected。**兼容**：老落盘文件没有 `term`，读回一律当 `short`，改前行为不变。验收：`test/smoke-core.mjs`（同一批先 short 再 long 同一句话＝`promoted:1`、条目 `term:'long'` + `visibility:'shareable'`、渲染上离开短期块进长期块；私聊里同文本提升被拒且条目仍是 `short`/`private`）、`test/m15-e2e.mjs`（M16 新增"提升：同文本写进 long_term 会就地升格并移到长期块"，含"第二次再写如实拒绝"）、`test/load-check.mjs`（工具级 `promoted:1` + 二次写拒绝）。**没做的**：没给 `modify` 开"改 `scope`/`visibility`"口子（那正是硬边界），也没做"自动降级回短期"——提升只单向。**渲染（`m08663` 用户指出）**：`renderMemoryBlocks` 原来把短期/长期两块直接 `.join('\n')` 拍平，长期标题紧贴在短期最后一条记忆下面，看着像同一段里的下一行而不是另起一块；现已改成**两块之间空一行**，并把标题里的"序号同上"改成"序号可用于 modify/delete"（每块序号都从 0 起、各自对各自的列表，"同上"会被读成"接着上面的号数往下数"）。验收加在 `test/smoke-core.mjs` 的提升场景之后（渲染形状断言：两块之间一个空行、各自从 0 起、只有一块时不留多余空行、空库渲染为空串）。

- **注入文本的换行统一渲染成 `⏎`，能力清单补上标题（`m08893` 用户报"注入的内容还有不少换行问题" → `m08997` 用户"改吧"）**：真机现场（11:29 那轮私聊）开局快照里，模型自己发出去的那条"完整清单（可见 28 个）：\n【消息与会话】…\n【本体】…"变成了**一条 200 多字的单行**，五个分组标题全被挤没。回 `recall/…/20261013.jsonl` 核对原文：**入库存的是带换行的真身**（`recall` 检索也确实能搜到换行内容），丢失发生在渲染层。根因是**五个渲染点各写各的**：`#batchLines`（`Mind`，【新消息 N 条】/【插话 N 条】）用 `replace(/\s*\n\s*/g,' ⏎ ')`——**只有它是对的**；`#openingText` 卡行（`Mind`，重启后回退那条分支）、`renderWindow`（`memory/assembler.js`，开局快照另一分支 + `onebot_context` 工具结果）、`renderDigest`（`memory/digest.js`，恢复卡）、`noteDownstreamSend`（下游 bot 说的话进批次）都是 `replace(/\s+/g,' ')`——**换行直接被吃掉**；另有 `noteLateDescribe`（图片描述补注）把换行换成普通空格。修法：新增 `lib/text.js` 的 `flatBreaks(text)`（换行含 `\r\n` → ` ⏎ `，行内连续空白仍压一格），上述**六处统一改调它**。**为什么是 `⏎` 而不是还原真换行**：一条消息在注入文本里裂成多行，就能伪造 `- ` 列表项、`【短期记忆】` 这类段标题——那是实打实的注入面（`flatBreaks` 的输出 `split('\n').length === 1` 有断言守着）；`⏎` 保住"这里断过行"的信息，又不改变注入文本的结构，一行还是那条消息。**顺带**：①`renderCapabilities` 以前只吐光秃秃几行 `- /今日小猪 → send_msg ~522ms（置信度 6）`，夹在表情包清单后面看不出是什么，现在带标题 `【下游会吃的命令（观测 N 条，置信度＝真被触发过的次数）】：`（无观测时仍返空串不占段）；②验收在 `test/smoke-core.mjs`（`flatBreaks` 五条断言 + `renderWindow` 断言"一条消息一行且断行留痕" + 能力段三条形状断言），smoke-core 68→**69**，主套件与 load-check 80/80 全绿。**没做的**：表情包标题仍写"共 N 个"却只列 `memes.topK`（默认 8，`lib/memes/store.js` + `lib/mind.js` 调用点），用户在批准范围外，没改；回合中改记忆会触发宿主把整份 runtime 快照重注一遍（`RuntimeContextProjection.project`，只差一行也整份追加），属宿主侧机制，只能少触发。

- **表情包清单标题把"列出的条数"和"全库总数"分开写（`m09114` 用户指出）**：真机上是 128 个表情包、`memes.topK` 默认 8，标题却写"共 128 个"而清单只有 8~13 行，读起来像漏注入了一百多个。`MemeStore.renderForPrompt` 的标题改成 `表情包库（用于发送；下面列出常用的 N 个，全库共 M 个；…）`——`N` 取实际渲染行数（`limit` 高频项 + `recentShown` 最近用过，去重后），`M` 才是 `total`。**为什么两个数都要写**：只写一个必然在某种配置下撒谎（写 total 就与清单对不上，写列出的又让人以为库里就这些），而这类"数字对不上"的标题会让模型以为清单不可信、去猜 id。验收在 `test/memes.mjs` 那条"最近使用过的必须出现"里加两行断言（标题形如匹配 + 标题里的 N 等于实际 `- m` 行数）。

- **live 上下文在一轮之内冻结：回合中改记忆不再把整份上下文重注一遍（`m09285` 用户定案方案 A）**：上一条留下的尾巴（表情包标题那次的"没做的②"）查清了根因。宿主 `@deepseek-ai/dsh-agent-loop` 的 `preStep` 在**每个步骤边界**都做 `assemble → project`，而 `RuntimeContextProjection.project` 的判据只有 `if (this.retained?.text === snapshot) return;` ——**文本变一个字节就把整份上下文 append 成一条 user message（追加，不替换）**。真机日志实锤（11:29 那轮私聊 `%TEMP%\snap.txt`，转录 seq 9 与 seq 19 两份快照，3649/3619 字符，相隔 10.4 秒）：两份**唯一**的差异是模型自己删掉短期记忆 `4. 某个用户 是 QQ 10001`（已同文本提升到长期）——为了这一行，重注了整份 3.6KB。修法：`Mind` 加 `#liveCache`（sessionKey → `{text, at, hits, composed}`），`liveContext()` 命中缓存就返回同一份，`invalidateLiveContext()` 在**投递前**调（`pool.wake` 的两处：正常 flush 与 `reawake` 换预设）；插话走 `pool.steer` 不重新投递，故同一轮内插话也不刷新——语义正好是"一轮之内文本稳定"。代价：模型本回合看不到自己刚写的记忆（`onebot_memory` 的回执照常拿得到），下一轮解冻就能看到。**为什么没走"把 live 快照从 `systemPrompt.context` 改成 `.section`"那条路**：那条确实永不进转录，内容也一字不变（`section.text` 同样是函数、同样每步现算），但**系统提示是前缀**，记忆一改就整段前缀失效、整段对话历史重新计费——比追加在末尾贵得多，等于拿缓存换转录整洁。**顺带查清并更正一条误判**：`memory/assembler.js` 的 `renderCues`（【还没兑现的事】段，`ago()` 输出"42 分钟前/5 小时前"这类相对时间）曾被怀疑是"每分钟重注"的元凶——实机那两份快照里**根本没有这一段**（`collectCues` 没选出可见的 open 承诺），之前的计数是匹配到了指导语里「上下文里的「还没兑现的事」…」那一行，属误报。冻结落地后这个隐患也随之无害（同一轮文本不动，跨轮才重算，正是想要的）。验收：`test/m15-e2e.mjs` v4 场景里加两条——"回合中改记忆不会让 live 上下文变"（改完再取必须逐字相等，且冻结的那份不含刚写的）与"投递前解冻后拿到新记忆、`composed === 1`"；`statsSnapshot` 新增 `liveContext` 诊断行（`chars/at/ageMs/hits/composed`，真机上 `composed` 应远小于 `hits`）。主套件 217/217、load-check 80/80 全绿。

- **【本群认识的人】：上下文里不再只有当前对话者那一张卡（`m09409` 用户批准"可以，不用限死 10 个，加个配置项"）**）：用户问"agent 能不能看到记忆里全部本群群友的信息"——取证结论是**不能**：`lib/mind.js` snapshot 只传 `person: profiles.person(actorId)`（单数），`renderPerson` 渲染的就是那一张卡；别人的档案不进上下文。**唯一扫到所有人的地方**是主动回忆（`collectCues` 拿 `profiles.persons()`），所以上下文里可能出现"谁欠了什么"，但不涉及 facts。机器上 9 份档案（`~/.dsh/onebot-hub/persons/*.json`，全在 `group:123456789`）里只有本人有 facts=3，其余 8 个是拉成员表建档的空壳——**即使注入也没内容**，这正是"群友记忆其实几乎不存在"的事实。改法：新增 `renderPeopleRoster`（`lib/memory/assembler.js`）＋新段 `people`（order 34，在人物卡 33 之后、群档案 35 之前；group/memory 两条 order 顺延），数据来自 `profiles.persons()`，条数走**新配置项 `memory.peopleRoster`**（默认 20，`0`＝整段不注入；用户明确否掉"写死 10"）。四条取舍：①**只列本群**——判据是档案里有 `groups[worldKey]` 这条记录（`noteGroupCard` 写的），不按群过滤等于跨群名单泄漏；②**排除当前对话者与 bot 自己**（前者有完整卡片，后者不是"认识的人"）；③**不展开别人的 facts 正文**，只给条数——facts 必须逐条过 `filterForScope`（§24.5）才准进 prompt，在名单里展开等于绕过隔离，正文是 `onebot_person` 的活；④**不渲染相对时间**——宿主 `RuntimeContextProjection.project` 按 `this.retained?.text === snapshot` 逐字节判重，"3 小时前"这种一变就把整份快照 append 一遍（这正是 `renderCues` 会抖的坑），排序用 `g.lastSentAt ?? relationship.lastInteractAt ?? updatedAt` 但**只排不渲染**。额外两处细节：名片/角色与名字重复的要去重（真机上一半人名片＝昵称，否则渲染成"某个助手（10002）｜某个助手"）；`impression` 逐条不过滤，与人物卡保持一致（人物卡里它本来就是原样渲染的），真正带可见性标记的只有 facts 而 facts 只出条数。**私聊不注入这一段**（`assembleContext` 判 worldKey 前缀）。回归：`test/smoke-core.mjs` 新增一条 12 项断言（一行一人／只列本群／排除当前对话者与 bot／不展开 facts／无相对时间／上限走配置且超列时明说"还有 N 人"／`0` 关闭／私聊为空／assembleContext 里人物卡在名单之前），`test/m15-e2e.mjs` 新增一条真链路断言（`noteGroupCard`+`upsertPerson` → `liveContext` 里出现本群人、不含他群人、不含 facts 正文），`test/load-check.mjs` 断言默认 20，并给 `lib/client.js` 的 FIELD_TEXT 补中文名与说明（否则"每个配置项都有中文名"的用例会红）。全量 npm test 绿、load-check 80/80、m15-e2e 218/218。
- **清掉 guidance 里"同一轮里多次调用只有最后一次会发出去"的旧覆盖语义（`m09597` 用户点名）**：用户问 prompt 里那条规则还在不在。取证：`grep '只有最后一次|最后一次会发|多次调用'` 全仓 8 处，**唯一还写着旧语义的地方是 `lib/mind.js` 的 `DEFAULT_GUIDANCE`**（硬边界里那条插话指引的尾部："…想改口就再调一次 onebot_reply——同一轮里多次调用只有最后一次会发出去。"），而它与 `m06083` 定案 A（每次新调用先 `reply.take()` 上一批经 `deliverNow` 立即发出，再排本次）**直接矛盾**；工具描述（`lib/index.js` `makeReplyTool`）、`lib/reply.js` 头注释都已是正确口径，`docs/design-notes.md` 里那条是历史记录（照旧不动）。**为什么必须删而不是留**：这句不只是过时——它正好教模型"前几批会蒸发"，于是分批发长报告时它以为说完了；`14:22` 事故里模型"报告已发完，保持沉默"的根因就是这条（当时配套的覆盖回执一起骗了它）。改法：换成"每多调一次，上一批排队的会立刻发出去，一轮里多次调用的内容都会按顺序到达，不会只剩最后一次"，并在上方留注释写明旧版是定案 A 之前的覆盖语义、留着会诱发 14:22 那种误判。锁死：`test/load-check.mjs` 在"回复指令/prompt 三处一致"那组用例里加两条——`DEFAULT_GUIDANCE` **不得**包含"只有最后一次"，且必须含"多调一次|多次调用的内容都会按顺序到达"（为此在 load-check 里 `import { DEFAULT_GUIDANCE } from '../lib/mind.js'`）。全量 npm test exit 0（load-check 80/80、m15-e2e 218/218）。

- **上下文快照的"逐字节判重"与段内易变字段：roster 排序改天粒度、cues 改绝对日期（`m09699` 用户定案 A）**：用户看日志发现"每批次进来都会再给会话加一段 Current runtime context"，问是不是应该只加一次。**机制先查清**（app.asar `@deepseek-ai/dsh-agent-loop`）：`RuntimeContextProjection.project()` 里 `if (this.retained?.text === snapshot) return;` ——**不是每回合无条件追加**，内容逐字节相同就不加；而且 `retained` 跨回合保留（构造时从 session 历史里回放自己那条 user/message 恢复，之后随 owned 事件更新），所以"整场会话只加一次"在机制上成立，前提是文本真的不变。**真机取证**（群 123456789，14:21–14:28，`amv7q24t9qykx`）：2 回合 → 2 段，逐行 diff（6040 vs 6038 字符）**只差【本群认识的人】这一行的顺序**。**根因三跳**：`lib/hub.js` `noteGroupCard(…, { lastSentAt: at })` **每条群消息**都刷新发言人时间戳 → `lib/memory/assembler.js` `renderPeopleRoster` 的主排序键就是 `g.lastSentAt` → 有人说话就重排 → 6KB 快照变一个字节 → 整份重注。回合之间至少一条新消息，于是"每批次必变"。**教训**：`m09409` 只做到"不渲染相对时间"，漏了"排序键本身每条消息都在动"。修法（定案 A）：① roster 主排序键改成"最近露面**所在的那一天**"（复用文件内 `day()`，本地时区 YYYY-MM-DD），同一天按 QQ 兜底 → 一天最多重排一次，标题同步改成"按最近露面的先后排，同一天内按 QQ 排"；② `renderCues` 的"3 小时前/2 天前提过"改成**绝对日期**（`day()`），`ago()` 整个删掉——同一类抖动，cues 当时漏了 roster 那条规矩。文件头新增**硬约束 3**：段内不许出现每回合都在变的东西（时间写绝对日期、排序键取天粒度）。**回归**：`test/smoke-core.mjs` 新增一条（同一天 +10 分钟重渲染必须逐字相同；跨天重排顺序 老张/小王/小李），并给 cues 那条补两条断言（不出现"X 分钟/小时/天前"＋一小时后重渲染逐字相同）。**真机验证**：直接读 `~/.dsh/onebot-hub/persons/*.json`（9 份）跑渲染器，把所有人 `lastSentAt` 往后推 10 分钟 → 文本 IDENTICAL。代价：名单不再精确到"谁刚刚说了话"（模型从对话本身就能知道谁在说），换来每回合少 6KB 重注。全量 npm test exit 0（smoke-core 71/71、m15-e2e 218/218、load-check 80/80）。

- **README 补全 12 条聊天命令 + 新增 `docs/config.md` 配置全表（`m09841` 用户："给readme加上所有的指令列表及其用法，在docs中加上一个所有的配置项及其作用的介绍文档"）**：两块交付。①README 新增「聊天里的命令（12 条）」一节（命令／别名／作用三列 + 三条语义：命令不吞消息、前缀撞车两个都触发、只在开头认前缀；另点明 `/perm` 只管本次激活），并把「常用配置」表降级为"真正需要手改的那些"、指向 `docs/config.md`。②`docs/config.md` 覆盖 **137 项**配置（= schema 叶子数，与 `lib/client.js` 的 FIELD_TEXT 条数一一对应），每项给「键／类型／默认／作用」，按 20 个族分组（上游、下游、事件投递、链路维护、探针隔离、证据与保留、agent、能力闸门、媒体、回合配对、用法学习、代码与群资料、识图、人设、聊天命令、表情包、番剧识别、生图、记忆、总开关），每族开头一句"这族管什么"，结尾附落盘物与排查入口。**生成方式是一次性脚本**（`tmp-logscan/gen-config-doc.mjs`，不入库）：`import` 真 schema 走一遍 `dict` 拿到叶子路径 + `meta.default`/`Config({})` 拿到默认值，浏览器半侧那份 `FIELD_TEXT`（`label`+`note`）用括号配对抠出来 `JSON.parse` 合并——**说明文字只有一份来源**（设置页的中文名），所以文档和设置页天然一致。**默认值的坑**：schemastery 的默认值不住在 `node.default`，得读 `node.meta.default`，且 volatile 字段要用 `.get()` 解包；两者取不到才显示 `—`（`upstreamListen` / `downstreamTargets` 这类"不配就是空"的键）。**防漂移**：`test/load-check.mjs` 新增一条「配置文档：docs/config.md 里每个 schema 叶子都有一行，且没有多余的键」——正则抠表格第一列的反引号键，与 schema 叶子清单对账，少一行（加了配置忘了写文档）多一行（文档里留着已删的键）都红，和 FIELD_TEXT 那条对账同一个思路。load-check 80→**81**。

- **枢纽工具与指导段只挂"会话装配"，非枢纽会话与子代理都看不见（用户 m10822"能否让 subagent 和非 hub 会话全都看不见这些工具？" → m10863"动手吧"）**：背景——28 个 `onebot_*` 与 `plugin:dsh-onebot-hub` 指导段原先都注册在**插件 apply 的 profile ctx**（global 层），于是同一 profile 里手动开的普通 DSH 会话也看得见 28 个 `onebot_*` 以及"你在 QQ 群里、发言走 `onebot_reply`"那段规矩（对它是误导），agent 派生的**子代理同样看得见**。机制取证（宿主 `@deepseek-ai/dsh-scope`）：工具视图 = `merge(scope, pick)`（:177-181）= global 层 + `chainLayers(scope)`，而 chain 只沿 `scopeParents` 走（`scopeChainOf` :276-280），**不看 cordis ctx 继承**；agent 的 scope 由 `dsh-agent-loop` 的 `createScope(loopCtx, this)`（:778）建，**不传 `options.parent`**，全仓 `bindScopeParent` 零调用者 ⇒ agent scope 没有父链 ⇒ 子代理即便 `composeFrom` 了父预设也拿不到父 agent 的 scoped 注册；而 `tools.restrict` 按宿主文档只遮 global（"scoped registrations remain visible"），遮不掉 scoped 注册。于是**把注册从 global 搬进 agent 作用域 = 同时满足"非枢纽会话看不见"与"子代理看不见"**。改法三处：①新增 `registerHubTools(toolCtx)`，28 个注册全改走 `toolCtx.tools.register`，由 `setup(agentCtx)` 调用——宿主 `agents.create`/`resume` **都**带 setup（`lib/agent/pool.js:159`/`:181` 的 `host.resume({ agentKey, setup })`、`lib/index.js` 里 `setup: wrapSetup(agentKey, setup, pid)` 三处、`lib/mind.js:1220`/`:1352` 的包装），所以恢复路径不会丢工具面；②指导段从全局 `ctx.inject(['systemPrompt'])` 段改成 setup 里 `agentCtx.systemPrompt.section({ name: 'plugin:dsh-onebot-hub', order: 160, text: buildHubGuidance(hub.config) })`；③启动轨迹阶段标记 `tools:registered` → **`tools:ready`**（注册挪到会话建立时，坏 schema 的表现从"插件起不来"变成"插件起得来、会话建不起来"，名字别再承诺"已注册"）。**已知代价并接受**：普通 DSH 会话里不能再手动调这些工具排查（要调就在枢纽自己的会话里调）。回归：load-check 新增一条断言（`recorded.globalTools` 必须为空 + 会话装配里 28 个齐全 + 指导段只出现在 agent 作用域），并给 harness 加了 `probeHub()`（用假 agentCtx 调一次 `mind.setup`，前后复原 `mind.stats.lastSetup`）——apply 阶段已经取不到工具定义了，用例只能从"会话装配"这条路取。load-check 81→**82**。

- **同一作用域里重名注册会抛错、还会连坐：会话版与直发版 `onebot_reply` 必须有一个主动让位（真机事故，用户 m11154"看看最新的日志，hub 创建的会话工具不全"）**：现象——真机会话 `onebot-hub:private%3A10001` 的 `request/header` 里只有 **19 个工具**（13 个原生 + **只有 6 个 `onebot_*`**：`onebot_hub_status` / `onebot_code_scopes` / `onebot_timeline` / `onebot_capture` / `onebot_invoke` / `onebot_reply`），而这 6 个正好是 `registerHubTools` 注册顺序的**前 5 个 + setup 里那条会话缓冲版**——模型自己在会话里报"工具面被收窄了"。根因：m10863 把 28 个工具搬进 `setup(agentCtx)` 后，**同一个作用域**里出现了重名——setup 先挂会话缓冲版 `onebot_reply`（绑这一轮的 reply 句柄，`lib/index.js:1956`），`registerHubTools` 的第 6 个又是**直发版** `onebot_reply`；宿主 `@deepseek-ai/dsh-tools`（`lib/types/index.js:179-180`）遇同层重名直接抛 `tool "${name}" is already registered in this scope`，而抛错会**中断同一批剩下的注册** ⇒ 后面 22 个工具一个都没挂上。m10863 之前不出事，是因为两者分处 scoped / global 两层（作用域层覆盖全局层，同名合法）；搬进同一层后这条"分层豁免"就没了。改法两处（`lib/index.js`）：①**让位**——`registerHubTools(toolCtx, options)` 新增 `skipNames`，会话版注册成功时（`toolRegistered === true`）直发版按名字**刻意不注册**（不算事故、不进 `toolError`）；会话版挂不上时 `skipNames` 为空、直发版照挂，回复能力不会整个丢。②**逐个兜底**——`registerCtx` 包装 `toolCtx.tools.register` 逐个 try/catch，任何单个工具注册失败只丢它自己、其余照挂，丢掉的经 `onSkipped` 回给 setup 写进 `toolError` 与日志（"部分工具没挂上：…"），不再有静默残缺也不再连坐。回归：load-check 82→**83**——①假 agentCtx 的 `register` 改成**和真宿主一样凶**（同层重名抛错），否则这类"一个重名带走 22 个"的事故测不出来；②正常探针断言占住 `onebot_reply` 的必须是会话缓冲版（无 `group_id` 参数）；③新增用例走 `failFirstRegister` 探针（`hubDirectProbe` / `hubDirectReply()`）复现"会话版挂不上"的场景，断言直发版顶位且 28 个工具齐全。

- **换装出来的裸激活要自己递开局快照：只递"预设刚切换"这一句，模型判"本轮无新对话内容"直接沉默（真机事故，用户 m12385"看一下最新的两个日志，为什么 agent 切换完预设后没有注入消息内容"）**：现象——旧会话 turn 3 里 agent 用 `onebot_tools{preset:'default'}` 点名换档，回给用户「已排到 default 档，**下次你喊我一声**我就把完整清单发给你」；紧接着的重开是**新会话**（转录是空的），它唯一的 user 消息只有 49 字的「（hub：agent 预设刚切换，这次激活让新工具面生效。若无正在进行的对话，无需回复任何内容。）」，模型 reasoning 是「预设切换已生效，本轮无新对话内容，保持沉默」——**用户什么都没收到**，旧会话的承诺随旧转录一起消失。两处根因都在 lib/：①`mind.reawake()`（lib/mind.js:1335）注释里写死了"不做开局快照"，只递那句 49 字；而换预设**必开新会话**，"这段之前聊到哪"只能由这次激活自己交代。②`#openingPresented`（按 sessionKey 记账的"每段只给一次"，lib/mind.js:1010）唯一的清理点是 `#retireAfterDormant`，而换装走 `applyPresetSwitch` 自己的 `pool.retire(key,'preset-switch')`（lib/index.js:1783，**真实 pool、绕过 presetPool 代理**）→ 那条清理路径根本不跑 → 新会话之后的第一批自然消息**也不会**带快照，整段会话持续失忆。改法两处：`#openingText(..., { force })` 加 force（先把"已给过"的账清掉，再走原去重）；`reawake(..., { snapshot })` 为真时把 `text` 拼成「开局快照 ＋ 换装说明句」（`this.snapshot(sessionKey)` 是只读公开方法，喂不出内容就是空串，不算错也不编）。调用方 `hub.preset.armReawake`（lib/index.js:4983）按**换装条件**判：活形态≠目标形态（`presetApplied` 对点名）才带快照——已是目标形态时唤醒的是同一段会话，那里的快照早就给过，再递一遍就是重复注入。**提示词一字未改**：通知句里的"若无正在进行的对话"在有快照之后才站得住。回归：load-check 里那条预设用例补三点断言——裸激活的 user 文本必须含 `【开局快照】`、必须保留换装说明句、必须含换装前这段说过的话（`/下游A|m1/`），再加一条**负向**：同一段会话里第二次裸激活不许重复递快照（总数仍 83 条）。**测试里踩的两个坑**（各花了一轮）：①harness 的 `round()` 只调 `noteDownstreamSend`，而它只进**批次窗口**、不落时间线，开局快照读的是 `snapshot().events`＝`timeline.bySession()` → 快照恒为空、断言必红；要照真机先 `hub.timeline.record({ direction:'downstream-in', refs:{ sessionKey } })`，再把 `entry.id` 当 `timelineId` 传给 `noteDownstreamSend`（去重才对得上）。②改断言时把 `reawakeFollowup` / `reawakeText` 一半手写成了 `rewake…`（少一个 a），node 报 `rewakeFollowup is not defined`；而按同形去 ripgrep、用 `IndexOf` 找原文都只找得到"用错的那个"，两边看上去都像"声明根本不存在"，实际是**两个不同的标识符**。教训：改完断言先逐行把标识符抠出来对一遍码点，再跑整套。

- **切到 default 后"那一次真实激活"才兑现全量工具面，回程段也得带开局快照（真机事故，用户 `m12699`"为何切换到default预设后新消息一进入就切回了slim预设，还不带消息记录"）**：现象——20:19 点名 `onebot_tools{preset:'default'}`，20:20 确实开出 default 形态的新会话（带【开局快照】829B，上一条 m12385 的修复生效），但那条会话被用户 abort；20:27 下一条真实消息「行」进来的那一段**又是 slim（system 8952 vs 10044）、且没有开局快照**——用户体感是"一进入就被切回去、上下文全丢"。两处根因：①m04972 定案②的"切 default 的那一刻就排回程票 `__config__`"，**回程票被切换自身那次裸激活吃掉**（`armReawake` → `reawake` 也走 `applyPresetSwitch`，命中"没点名 → 原样唤醒"分支却照样把回程票消费掉），于是全量工具面只剩切换那一激活，下一条真实消息直接建回 slim；②上一条 m12385 的快照修复只覆盖**出发**方向（`armReawake`→`reawake`），**回程**方向的换装发生在 `Mind.#flush` 主路径里——`#openingText` 先跑、`pool.wake` 内部的 `applyPresetSwitch` 后换装，而主路径那次调用**没有 force**，`#openingPresented` 里由上一段 force 记账加上的旧账挡住 → 返回空串，整段持续失忆。改法：①新增窗口票 `PRESET_WINDOW='__window__'`（语义＝"全量窗口还没被兑现"），`applyPresetSwitch` 开头加路径 0（窗口未交付 → 原样唤醒，不消费），排票点从"点名那一刻"挪到"换装成功那一刻"（:1790 那行原排 `'__config__'`），`presetFormOf` 把窗口票也算成 `'default'`（否则跨休眠时 `presetApplied` 被清、窗口被当成已消费，整档白切）；②新纯函数 `presetSwapPlan(agentKey)` 返回 `{wanted,live,desired,swap,freshSession,window}`，`applyPresetSwitch`/`armReawake`/`Mind` 组文本前**三处共用同一判定口径**；`Mind.#flush` 与 `reawake` 都先问 `pool.presetSwapPlan(agentKey).freshSession` 再决定 `#openingText(..., {force})`（pool 未实现该方法时回落旧行为）；③`pool.wake` 载荷带 `realTurn` 标记，`presetPool.wake` 的 proxy **读后抹掉**（不漏进宿主），并在 `finally` 里才把窗口票兑现成 `'__config__'`——**放在 finally 是必须的**：放开头会让"跨休眠那一次 create"按"已回程"建回精简。语义按用户拍板＝**严格模式**——那一次真实对话（带新消息的激活）用全量面，用完无条件自动回精简，不给 agent 自主续期；`presetForAgent` 在 create 路径把点名票**升级**成窗口票（create 这条路没有换装动作，不排窗口 default 会一直留着）；说明段 `presetNoticeText`、`onebot_tools` 描述、preset 参数描述、点名即时 note、config :171 注释全部同步成"按真实对话计"，删掉旧语义"只持续一次激活"。回归：load-check 那条预设用例重排为 ①-⑥（新增"窗口覆盖那一次真实激活"与"回程段带【开局快照】且含换装前说过的话"两条断言）→ 83/83；全量 npm test 218/218、EXIT=0。

- **切到 default 后整段会话保持全量工具面，回程交给休眠（真机事故，用户 `m12945`"切到default后第二次新消息进来时还是弹回了，我的要求应该是等回到休眠后下一次激活再弹回"）**：现象——21:12:57 切 default 后的那一段（`amv9k703178yb`，system 10044）带着【开局快照】971B；21:14:44 第一条真实消息「点一下名看看，然后试试subagent能不能用」也在同一段里跑完（system 重投影到 10695，仍是 default）；可 21:16:35 第二条消息开出来的是**新会话 `amv9kboeme03v`（system 8952 = slim）**——只隔 35 秒，`awakeMs` 默认 300000 根本没到，所以不是超时休眠，是被换装交还的。根因＝上一条 m12699 的**兑现方式**错了：窗口交付时（`presetPool.wake` 的 finally）排的是**回程票 `'__config__'`**，而那张票是 truthy，`applyPresetSwitch` 开头那道 `if (!wanted) return false` 拦不住它——它会一路算成 `desired='slim'`、`live='default'` → 直接命中**换装分支**（`lib/index.js:1818-1838`，`await pool.retire(key,'preset-switch')`）。于是"全量窗口"实际只活一条消息：切换自身那次裸激活不吃（m12699 修掉了），第一条真实消息交付并排票，第二条消息把这张票当成"点名切回精简"兑现掉 → 弹回精简。改法（就一行语义）：代理 wake 的 finally 里窗口**交付＝删票**（`presetChoice.delete(key)`），不再排 `'__config__'`——回程交给**休眠**本身：代理 retire（休眠语义）本来就清 `presetApplied`/`presetSessionPid`，下一次 create 时 `presetFormOf` 自然算出 slim，正好是用户要的"等回到休眠后下一次激活再弹回"；同段会话里再发多少条消息都不动（`wanted` 为空 → `applyPresetSwitch` 路径 1 原样唤醒 → resume 同一段 default 会话，`applied` 仍是 'default' 所以 `presetFormOf` 也还是 default）。连带清理：账本注释里"'__config__' ＝ 回程票"删掉（它现在只表示 agent 主动点名切回精简）、`PRESET_WINDOW` 常量注释补上 m12814→m12945 的来龙去脉、`presetNoticeText`/`onebot_tools` 描述/`preset` 参数描述/点名即时 note/config :171 注释统一改成"整段会话保持全量工具面，回到休眠后的下一次激活才切回精简"。回归：load-check 那条预设用例重排 ③/③'/③''/④——③ 断言窗口交付后票是 `undefined`（不是 `'__config__'`）、③' 是**同段第二条消息不许换出新会话**（这条就是 m12945 真机那条，之前根本没断言，所以上一版能全绿）、③'' 模拟休眠 retire 后下一次激活才建 slim 新会话且带【开局快照】、④ 跨休眠点名＋窗口跨休眠不被清＋交付后同段继续 default＋再休眠才回精简；load-check 83/83、全量 npm test 218/218 EXIT=0。

- **分群额度/限额（用户 m13333 问"有没有办法按 token 计算额度" → m13404 定案，第一期**只记不拦**）**：先更正一个此前的错误说法——**宿主把 usage 给了 hub**（hub 会话日志里 `assistant/message` 带 `usage`，样本 `{"inputTokens":226,"outputTokens":…,"cacheReadTokens":…}`），所以"按 token 记账"是做得到的，只是需要自己累计。设计取舍：①**额度是跨会话的账**，同一个群今天换过几次会话、枢纽重启过几次账都得连着，所以账本吃**根作用域**那条 `session/event`（不是会话作用域那条），键就是 `agentKey`（`group:<群号>`/`private:<QQ号>`，会话 id 前缀里本来就编码着它，归因零成本）；归因白名单只放枢纽主会话，subagent/子会话与旁路 LLM（识图 describe 等）**不计入**。②账本**只存输入/缓存/输出三元组原值**，钱在读取时现算——改单价、换口径自动重算、不丢数据（`quotaValue`）。③两条口径（用户定）：`unit:'token'` = 三元组合算、**不区分输入输出**；`unit:'cost'` = 按本群自填的 `price.{input,cache,output}`（每百万 token，币种 `currency`，默认 CNY）折算。④**限额 0 = 不限**，示例默认全 0（用户定："默认示例为 0 即可"），开了 `enabled` 但数值全 0 视为没配（`quotaConfigured`）——连报数行都不出，免得"以为限了其实没限"。⑤去重：同一事件可能被 root 级与会话作用域两条订阅同时送到，按 `(sessionId, seq)` 记水位防额度凭空翻倍；轮次按 `data.turn` 去重（一个回合好几条 `assistant/message`），token 该笔该笔记。⑥**解限不清零**：`waivers` 单列一条，`剩余 = 限额 − 已用 + 解限额`，账本对得上也留审计。⑦第一期**不拦**：超限照常回话，只在每批末尾给模型加一行 `[额度] …` 报数（`detail` 已用/限额/剩余%、`percent` 只给剩余%、`off` 不出声；默认带"仅内部参考，勿向群友播报"），超管 @ 也**不**绕过（用户定）。新文件 `lib/quota.js`（`QuotaLedger` + `normalizeQuota/mergeQuota/quotaLimit/quotaValue/formatQuotaValue`）；接线三处：`lib/index.js` 会话账本订阅里 `quotaLedger.note(agentKey, event, id)`、`commandServices.quota.{view,reset}` 供新命令 `/quota`（`lib/chat-commands.js`，别名「额度」，`reset` 可带数字追加额度）、`lib/mind.js` `#batchText` 末尾问 `pool.presetSwapPlan` 之外的 `quota.render` 拼报数行；落盘 `<storageDir>/quota/ledger.json`（走同一个 JsonStore），历史裁剪日行 90 天/月行 24 个月。配置面 16 个键全部落进 `docs/config.md` 与 `lib/client.js` FIELD_TEXT（有两条漂移测试盯着：`load-check.mjs` 的"设置页文字"与"配置文档"）。测试：新 `test/quota.mjs` 24 例（纯函数、去重、折算、解限、三种报数口径、落盘往返、坏文件、裁剪），全量 npm test 绿。**第二期（m13831 已做）**：`onExhaust`/`exhaustedReply`/`superuserBypass`/`noticeCooldownMs` 四个键从"只落配置"转为真生效。

- **分群额度第二期：用尽退成 observer + 恢复补最近 20 条（用户 m13831 在四个选项里选 "A吧"＝补最近 20 条原话）**：设计取舍五点。①**闸门放在 `flush()` 里、readonly 早退之后、静默闸之前**：`const batchEntries = batch.flush()` 早就把这批取出来了，任何早退都等于"消费掉这批"，所以用尽时必须先 `store.addMany(buildObservedEntries(batchEntries))` 再返回 `{woke:false, reason:'quota:exhausted', scope, held}`——**只存≠丢掉**，否则这段群聊连长期记忆分块都没有，模型将来想回忆也回忆不起来。②**额度是硬闸，静默闸是省电策略**，所以额度在前：省电只是"这会儿不必说话"，欠费是真的不能再调模型。③**消息不能留在批量窗口里**：窗口是"下一批"，额度用尽期间没人会去消费它，`#quotaHeld`（sessionKey→`{entries,dropped}`，上限 `QUOTA_HOLD_MAX=60`，超了从最旧丢并计数）另存；`#retireAfterDormant` 里一并清掉（新段开局快照已覆盖这些消息，留着就是重复注入）。④**恢复时补 `QUOTA_CATCHUP=20` 条**，拼 `【额度恢复：这期间攒下的 N 条（M 条已丢弃）】以下是我没在场的群聊原文，不是此刻在跟我说话：` + `#batchLines`，**排在 open 段之前当背景**（open 段才是"此刻在跟我说话"），只发生一次（取走即清）；走 `#batchLines` 所以会 `#markRendered`，晚到的图片描述仍能补进下一轮。⑤**冷却有例外**：`noticeCooldownMs` 挡住话痨群每批刷一行，但**快用完（`left <= limit*NOTICE_URGENT=10%`）或已用完时豁免**——那正是模型最该知道、最该收着回话的时候；`#sayQuotaExhausted` 兜底话术同样受冷却限流。`superuserBypass` 真生效：默认关（账对全群一视同仁，用户 m13404 定），开 true 后超管 @ 照常跑模型但**账照记**。接线：`lib/quota.js` 新增 `state(agentKey, quota, at)`（`{configured, day, month, exhausted, scope}`，`used` 已减解限额、`over = limit>0 && used>=limit`）与常量 `QUOTA_CATCHUP/QUOTA_HOLD_MAX/NOTICE_URGENT`；`lib/mind.js` 新增 `#quotaFor/#quotaVerdict/#superUserIn/#holdQuotaEntries/#takeQuotaCatchUp/#sayQuotaExhausted` 与 `#quotaHeld/#quotaSaid` 两个私有 Map。测试：`test/quota.mjs` 27 例（+冷却豁免、state 如实、解限后立刻不算超）；`test/m15-e2e.mjs` 新场景 `scenarioQuotaGate()` 8 条（含用尽仍进记忆、@ 兜话术、silent 不发声、超管豁免开/关、enabled:false 无闸门）。写测试踩到的四个坑都记在那一段代码注释旁：`@` 是 OneBot **段**不是文本（`policy.js:164 detectMention` 只认 `{type:'at',data:{qq}}`）、假 hub 不 `setIdentity` 则 @ 永不成立、`check(name, async fn)` 不阻塞 `main()`、被 @ 时 `observe()` 自己就 `void this.flush(...)`（测试不能再手动 flush）。

- **额度从全局块搬进白名单逐行：判定与记账一行不动，只改"额度从哪来"这一处（用户 m14190"额度应该按群分别设置，改成在群白名单那里填写计算方法（按 token 还是按钱）、单价以及报数口径"）**：原设计是全局 `agent.quota`（16 个 schema 叶子）＋ 条目级 `quota` 字段级覆盖（`mergeQuota(global, override)`），用户要的是"就在名单那一行里把口径/单价/报数口径一次填完"。决策：①**删掉全局块**而不是留作默认（m14190 选定）——留两套来源就得回答"A 没配 B 配了算谁的"，删掉只剩一个来源，`quotaOfEntry(entry)` 三行取 `entry.quota` 并 `normalizeQuota` 归一，写坏了/没写都降级成"不限"；`parseWhitelist` 存**归一后的完整一份**（不是原样透传），设置页读回来才能显示现值。②**群与私聊同一套**（名单是同一份 `sessionOverrideOf` 通路），不另开 `agent.quota` 的私聊版。③设置页**不平铺 16 列**：在白名单每行 columns 之后挂一张「额度」折叠面板（展开态用组件内 `useState` 记，**不进配置**），行标题旁挂徽标 `按 token · 每日 1000`，省得为了看口径去翻 JSON。写面板时踩到三个坑：①`writeQuotaField` 对 `select` 类字段套了数字转换，`unit:'cost'` 被 `Number('cost')`→`NaN`→`0` 再被 `normalizeQuota` 默认吞掉，**切口径永远切不动**（按 `kind` 分派 check/select/number）；②`cooldownSec` 是面板侧的扁平键，真键是 `noticeCooldownMs`，`quotaSlot` 漏了 `field.slot` 映射 → 冷却秒数**永远显示 0**；③"要不要把 quota 写进 JSON"原先判 `enabled && 限额>0`，用户刚勾上启用还没填限额时面板会被收起来、**弹回未勾选**（要判 enabled 或限额任一有值）。另外两条行为是**特意保留**的：切口径不清另一条（`tokensPerDay` 留着，改回去还在，只是 `unit` 决定实际看哪两个）；`readQuotaField` 对未设值返回 `''` 而非 `0`，所以切到按钱时那个输入框是空的而不是刺眼的 0。回归：`test/client-render.mjs` +3 例（群行面板现值回填并写回同一串 JSON、改限额+冷却秒→`agent.groups` 是字符串且没勾的行不带 quota、从零勾启用+填上限+切按钱、私聊行同样有徽标）；`test/load-check.mjs` 加一条**负向**断言 `plainConfig(filled.agent.quota) === undefined`（"别把全局额度块加回来"），配置文档漂移测试靠 `agent.groups[].quota.*` 这种带方括号的键名躲开 `^\|\s*\`([A-Za-z][\w.]*)\`` 的解析。

- **文本框清空不许变成数字 0："不填"和"清空"都得回默认话术（用户 m14469"用尽时的回话若不填是按默认的来吗"）**：用户问"不填会不会用默认"，答案是会——`normalizeQuota` 里 `String(src.exhaustedReply ?? base?.exhaustedReply ?? DEFAULT_QUOTA.exhaustedReply)`，`??` 只在 null/undefined 时回退。但顺着这个问题往下查，发现**主动清空**是另一条路、而且当时是坏的：面板里 `exhaustedReply` 声明成 `kind:'text'`，而 `writeQuotaField` 只分派了 check / select / 数字三档，**text 落进 `quotaNumber`** → 清空得到 `''` → `Number('')=0` → 写进 JSON 的是 `0` → 归一时 `String(0)`＝字面量 `"0"`（`|| ` 兜不住，0 是真值）→ 额度用尽时替模型真往群里发一个字面量「0」。同一处 `currency` 也走这条岔路，幸而它的 `|| 'CNY'` 兜住了（**一个字段的防御救了另一个**，这种"恰好没出事"不能当通过）。改法两处：①`writeQuotaField` 改成 `check ? Boolean(raw) : kind==='number' ? quotaNumber(raw) : String(raw)`——**只有 `kind:'number'` 才做数字转换**，select 与 text 一律按字符串存；②`normalizeQuota` 的 `exhaustedReply` 补空值兜底：非字符串、或 trim 后为空，一律回 `DEFAULT_QUOTA.exhaustedReply`，顺带 trim 前后空格、超长仍截 300。语义定成**「空 = 默认，silent = 闭嘴」**（两个意思不该挤在一个字段里），并写进 `docs/config.md` 那一行与面板 hint。回归：`test/quota.mjs` +1 例 8 条断言（不填 / 空串 / 纯空白 / 数字 0 / null 都回默认；写了就 trim；超长截 300；`onExhaust:'silent'` 照旧），`test/client-render.mjs` 在面板例里加"清空话术写回空串而不是 0"，并顺手钉住一条容易被忽略的事实：**设置页不替用户补默认值**（框里保持空，归一是重载配置那一步的事）。

- **额度提示的措辞从"硬禁令"降成"看场合"（用户 m14543"给 agent 播报额度时的'勿向群友播报额度'改成'不要轻易播报额度'"）**：`noticeHint` 那句提示原文是 `（仅内部参考，勿向群友播报额度）`，改成 `（仅内部参考，不要轻易播报额度）`，只动这一句（`lib/quota.js` 的 `render()`）。理由：额度**该不该说、什么时候说本来就是模型看场合的判断**——被直接问"今天花了多少"、或者需要为"我得省着点回话"找理由时，说出来恰恰是对的；"勿"这个字读起来像外部禁令，模型可能因此在该说的时候也不敢说（"不轻易"≠"禁止"）。前半句"仅内部参考"保持不变——那半句才是硬信息（这行是给你看的参考，不是要你复述给群友），后半句负责留出判断余地。`test/quota.mjs` 那两条正则（断言出现 / `noticeHint:false` 时不出现）跟着改文案，没变语义。

- **账键从"会话"归一成"群/私聊"：额度按群设，账也必须按群记（用户 m14570"看新日志，已用额度并没有统计进去"）**：真机现象是报数行连着 4 次都写「已用 0 token / 1,000,000 token（剩余 100.0%）」，而 `/quota` 也查不到。取证发现**记账本身没丢**——同一个群 123456789 在 `quota/ledger.json` 里躺着两份账 `group:123456789.amvb5sjddkj1z` 与 `group:123456789.amvb6582p0npd`，把日志里 4 条带 `usage` 的 `assistant/message` 求和（input 8531 / cache 89152 / output 642 / turns 2）跟其中一份**逐项吻合**。根因在**键形有两套**：`lib/index.js` 的 `sessionIdOf()` 给每次激活的 sessionId 追加 `.a<base36><rand>` 后缀（为了"每次激活一个全新会话、永不 resume 旧转录"，见其 `:4647-4649`），`quotaLedger.note()` 拿宿主会话 id 反解出来的 agentKey 就带着这个后缀；而读侧（`lib/mind.js` 的报数行与额度闸门、`commandServices.quota` 的 view/reset）拿的是批次侧的裸键 `group:123`（`lib/protocol.js` 的 `sessionKey()`）。于是同群每换一次会话（预设切换、休眠退役、active/observer 并行）就是一份全新的空账，用户看两个入口都只看得见当前那一小段。修法：新增导出 `quotaKey(sessionKey)`（截掉第一个点号之后的会话短 id），在 `#entry/usage/waived/waiversOf/render/describe` **与 `note()` 落键**六处统一归一；`load()` 顺带做**旧账迁移**——按归一键落盘、已存在则 `mergeEntry` 相加（days/months 逐期 `mergeRow` 相加、firstAt 取早、lastAt 取晚，waivers 跟着并），`migrated` 时立刻 `#scheduleSave()` 落回磁盘，免得每晚都并一次同一份历史。三条边界：①**配置匹配一律不动**——`quotaConfigFor` 走 `sessionOverrideOf(完整 sessionKey)`，白名单条目 id 是群号/QQ 号，那条路的键形跟账本不是一回事，跟着归一会把白名单匹配也弄坏；②`note()` 的**去重水位必须按 `sessionId` 分桶**（不是按群）：账归一之后若水位还按群，同群两个会话各数各的 seq，B 会话的事件会被当成 A 的旧事件丢掉；③`lib/mind.js` 的 `#quotaHeld`（用尽期间攒的原话）与 `#quotaSaid`（兜底话术冷却）也一并改成按 `quotaKey` 存——额度按群设，会话中途换一次时攒下的原话不该跟着会话丢（换会话后新会话的开局快照已覆盖这段群聊，所以 `#retireAfterDormant` 里的 `delete` 也照旧要留，只是键换了）。回归：`test/quota.mjs` +5 例（`quotaKey` 各种形态含 null/空串、同群换会话账接着走且落盘只剩一个键、水位按 sid 分桶、迁移时两旧键相加且 waivers 跟着并、裸键已存在时并入不覆盖）。排查期写的两个临时脚本 `test/_quota-log.mjs`（解 `session.v4.jsonl.zstd` 逐帧 `zstdDecompressSync` 后 grep `[额度]`／usage）与 `test/_quota-repro.mjs`（用真 ledger + 假 storage 直接渲染）已删；顺带记一条它们的教训：`JsonStore.read` 是**同步**的（`lib/storage.js`），假 storage 要同步返回**已 parse 的对象**，`async` 或返回原始字符串都会让 `load()` 静默当成"没有历史"。

- **安装方式从 Git 源改成 npm 源（用户 m15174"把readme中的安装方法改成用npm安装吧"）**：README 的「安装」与本文 §3 原先都写 `pnpm add github:Funny1Potato/dsh-onebot-hub`，卖点是"Git 源直接可用"。改成首选 npm 包名 `dsh plugin --profile <你的 profile> add dsh-onebot-hub`（`dsh plugin` 只是把参数转给该 profile 目录下的 pnpm——实测 `dsh plugin --profile desktop --help` 直接吐出 pnpm 自己的帮助；等价的手写形式是 `cd ~/.dsh/profiles/<profile> && pnpm add dsh-onebot-hub`）。理由两条：①**npm 包里已经带了编译产物**（`files` 里有 `lib/**/*.js`，包本身无构建步骤），装完即用；Git 源拿到的是源码，要自带可跑的 `prepare` 脚本、还要用户 profile 的 `pnpm-workspace.yaml` 里 `allowBuilds` 放行，多两道坎；②npm 发布走 Trusted Publishing，带 provenance 签名，来得可核。**装配那一步的性质也变了**：包内声明了 `dsh.bundle.patch: ./cordis.patch.yml`（内容就是插入 `- id: onebot-hub / name: 'dsh-onebot-hub'`），`dsh plugin add` 跑完 profile 的 `dsh.profile.bundles` 会把带 `dsh.bundle` 的依赖并进插件层，所以**手改 `cordis.patch.yml` 从"必做"降级为"兜底"**（文档里仍留着那三行，写明"万一个别版本没自动并入"）。真机 profile `desktop` 正好是同一条路的两半：`dependencies` 里是 `dsh-onebot-hub: link:D:/DSH-workspace/DSH-QQ/dsh-onebot-hub`（本地开发版），`dsh.profile.bundles` 里有 `dsh-onebot-hub`，而实例配置写在 profile 自己的 `cordis.patch.yml`（覆盖 bundle 补丁插进来的默认行）。开发版两条路（`file:` 本地路径、Git 源）在 README 里保留成一句话提示，没删——自测插件的人还是得走它们。

- **显示名归一成"昵称(QQ号)"，群名片降级成同群附注（用户 m15264①："按实际 QQ 昵称 + QQ 号渲染，不用群名片或其它"）**：根因有两处，都把**群名片当成了身份**——`lib/hub.js` 收到群消息时 `sender.card || sender.nickname`，以及 `profile.js` 的 `noteGroupCard` 里 `noteName(key, g.card, world, at)`（把名片并进 `names[]`，注释还写着"群名片也是名字跟着群走的一种"）。而 OneBot 的 `card` 是**每个群各一份**的观测：同一个人 A 群叫"明哥"、B 群叫"老王"，于是模型上下文里"这个人是谁"跨群来回飘，`@` 出来也对不上号。改法：新建 `lib/names.js` 的 `displayActor(actor, fallback)`（`昵称(QQ号)`；名片与昵称不同时追加 `·名片：X`；两个都没有就只报 QQ 号——`用户12345(12345)` 又长又不多给信息），五个渲染点统一走它：新消息批行与迟到描述（`mind.js`）、最近窗口与本群名单（`memory/assembler.js`）、会话卡（`memory/digest.js` 的 `actorName`）、枢纽自己查名字的兜底（`hub.js` 的 `nameOf`/`quoteOf`，去掉 `card` 优先），而 `noteGroupCard` 不再并进 `names`（名片仍完整存在 `groups[world].card`，同群要显示时挂成附注）。用户拍板的两条边界都守住了：**群名片在同一个群里作为附注保留**（`小明(10002)·名片：明哥`），**@别人保持 `@名字` 原样**（@ 只用来指人，不必把 QQ 号也塞进去）。连带修掉三处真实回退：①本群名单原来把名片当成名字写进 `who` 段，于是昵称一出现就变成"名字｜名字"；②昵称取不到时**用本群名片顶上**而不是退化成 QQ 号；③`MemberResolver.knownName` 只查 `names[]`，名片不再并进去之后，同一个人每条消息都会被重新排队问一次上游——名片仍然是"这个群里可以直接叫出口的名字"，所以兜底也算已知。读档案那侧顺势补上：`get_group_member_info` / `get_group_member_list` 的观测路以前只写名片、**昵称根本没进 `names[]`**（也就是说被问到的人此后在别的群里是没有名字的），现在两边各记各的。回归：`test/smoke-core.mjs` 三条（窗口行带 `小明(10001)`、档案里 `names.length` 是 2 且名片仍在 `groups` 里、名单行 `- 老张(10002)｜印象：…` 与 `- 10003`），`test/m15-e2e.mjs` 三条（批次行 `小明(10001)(member)：`、名单行、成员解析写档案的昵称/名片分工与 `@小刚`）。

- **@自己用 agent 的名字，@别人仍用群昵称（用户 m15264③）**：`describeSegments`（`lib/segments.js`）渲染 `at` 段时走 `callName(qq)` → `nameOf(qq)`，模型给自己发消息会得到 `@小明(10002)`，跟它"我就是那个助手"的身份打架。改法：`describeEvent` 的 opts 加 `selfId`/`selfName`，`callName` 里命中自己是就直接返回 agent 名，**排在 `nameOf` 之前**；`hub.js` 的 `humanText` 传 `selfId: this.mind?.liveSelfId ?? this.selfId ?? null`（`selfId` 挂在 `Mind` 上，枢纽自身没有这个字段，名字取 `mind.nickname`）。没有自己名字时回落成"我"，不写死成空。

- **长期记忆按"讲的是谁"放行：A 群记住小张，B 群就答不出来（用户 m15264②）**：原来的盖章逻辑是 `if (block === 'long_term') return 'shareable'`——长期记忆一律跨群可见，于是"小张下周离职"在 B 群被原样念出来，**长期库反而成了跨群泄密的通道**（用户真机配置是 `memory.isolation.level: balanced`，`crossGroupFacts` 默认 `'shareable'`，这条必走）。用户给的定案是：**agent 写每条长期记忆时填写"这条记忆的相关群友列表"，读取时相关的人在群内就放行、都不在就拦截；记忆不涉及任何具体的人就不用填**。于是新增 `related_users`（QQ 号数组，只认纯数字）这条数据：写入侧 `inferWriteVisibility` 多一个参数，带了人就把可见性收敛回本会话 scope（**私聊来源与敏感内容的一票否决排在它前面**，照旧升不动）；人物档案的 facts 自动带上当事人（`normalizeFact` 传 `[ctx.userId]`）——那条旁路以前同样被盖成 `shareable`。读取侧 `isVisible` 在"同 scope / 同 world / 同群事实"三个早退之后、`level:open` 放行之前插一道 `relatedUsersGate`：跨群且记忆点了人时，问**当前群的成员表**，人不在就拒。判据是"**查不到就拦**"（fail-closed，最早写过放行，后来改严了——见下面 m16688 那条）——没有完整成员表（没拉过、传了 `limit` 只拿到第一页、人数与 `get_group_info` 对不上、超过 7 天）一律**拦**，半截名单被读成"人都在"就是泄密，这个方向比少记一句更贵，所以 hub 侧 `noteGroupMembers` 只在"没传 limit 且人数对得上"时才标 `complete`；`onebot_person` 查人时同理，**确认不在群**才拒（返回 `notInGroup`），查不到照常给档案（那是档案查询，不是记忆放行）。用户的另一条拍板也照做了：**群本身的事记到群档案**，不扩 `groups` 字段，而是在 `DEFAULT_GUIDANCE` 里加约束——群规/氛围/常驻活动/上次发生的事 → `groups`（culture/highlights）或 `topics`，记忆是"人"的事；顺带把原来那条"重要且长期有效的（群规、群内重大事件、群友的长期事实）"改成"**人**的长期事实"，否则两句提示自己打架。回归：`test/load-check.mjs` 新增用例「记忆的『讲的是谁』」（写入盖章 / 名字被拒 / 人物 fact 自动带人名 + 读取侧 `level:open` 下无成员表只放行不点人的、同群不受影响、完整成员表人在则放行 / 人不在则拦 / 不完整则拦 + 成员表三态与 8 天过期），load-check 83 → 84。

- **设置页布局改成"宽按比例、窄叠起来"（用户 m16116"左侧的介绍占的比例太大，右侧填空太小，尤其是二级菜单内的空间还要再分成两份"）**：根因是标签列写死 `flex: '0 0 260px'`——**窗口多宽都先扣掉 260，剩下的才轮到输入框**；而这一页经常被塞进更窄的一栏（额度子面板、行编辑器里那一圈 `0 0 148px` / `0 0 72px` 的列头），那一栏里还要再分一次，输入框就被挤成一条缝。三处改法：①**行内那一份是兜底**——标签列从写死 260 改成 `flex: '0 1 30%'` 封顶 `maxWidth:240`、控件 `1 1 auto` 吃掉其余全部（腾出的几十像素全归输入框，且窗口越宽占比越小）；子面板的列标签从写死 148/72 改成 `0 1 auto`＋上下限（**要多少占多少**，标签右边全归输入框）。②**窄的那一份靠 CSS 容器查询**：页面根挂 `.oh-page`（`container-type:inline-size`）并注入一张 `<style>`，容器窄过 `NARROW_AT`(620px) 时把「标签 / 控件 / 按钮」竖排、子面板同样竖排，输入框因此拿到**整栏宽度**——这是二级菜单里唯一真正装得下的办法。内联样式里写不了媒体查询，宿主客户端源码又读不到（`resources\app.asar` 是文件），所以走"自带一张表 + 容器查询"而不是去猜宿主的列宽约定。③**渐进增强是硬要求**：容器查询不认的宿主**只丢叠加功能**，宽版比例布局写在行内样式里、不依赖那张表；窄模式用 `!important` 压行内（行内优先级高于类，不压压不住），`!important` 只出现在 `@container` 块里、逐条写了理由。顺带把三处按钮行（行编辑器头部、额度面板头部、加行那排）加上 `flexWrap:'wrap'`，窄栏下不再把按钮挤出框。回归：`test/client-render.mjs` 新增「布局自适应」一条（页面根带 `oh-page` 且注入了含 `@container` 的样式表 / 窄版三类规则齐全 / 每一行的标签列都不是写死像素且封顶 ≤240 / 子面板列标签同理），client-render 21 → 22，全量 `npm test` 绿。

- **身份观测只进人物档案，不再进记忆库（用户 m16530："观测学习产出的身份条目为什么会进记忆？不应该是在群友信息里吗？"）**：`lib\memory\digest.js` 的 `buildObservedEntries` 以前每轮唤醒都把"谁说过话"机械地产成 `kind:'identity'`、`visibility:'shareable'` 的记忆条目（`lib\mind.js` 两处 `store.addMany`：正常唤醒前 + 额度用尽的"只存不发"路径），理由写在注释里——"内容事实不由代码推断（§24.11），所以这里只产出身份类条目"。问题有三：①**与人物档案完全重复**——同一条群消息，`hub.observeProfiles`（`lib\hub.js:1448`）已经写了 `persons\<QQ>.json` 的 `names[]` 与 `groups["group:x"]`（名片/角色/头衔），覆盖面还更大（协议层每条消息 vs 只写进过窗口的批次）；②**占记忆块的序号**——短期/长期两块是带序号注入的，`modify`/`delete` 按序号定位，身份条目插在中间（用户那批 111 条里 40 条是它们，三分之一的槽位被"谁是谁"占着）；③**它是跨群泄漏的主要载体**——`visibility` 硬编码 `shareable`（私聊守卫、敏感守卫、点名守卫都在它之后才生效），可见性又走 `kind:'identity'` 那条独立分支（只读 `crossGroupIdentity`、不读 `visibility`），而 `writer.memoryBlocks` 的 `longTerm = isLong || !here` 让它**在别的群以"长期记忆"的形态出现**——看起来像"我记住的事"，其实是身份绑定。改法：删掉 `buildObservedEntries` 与两处调用（`import` 一并收紧），身份观测只留人物档案；`isVisible` 的 identity 分支、`crossGroupIdentity` 配置、`decay.js` 的 identity 权重**全部保留**——那是给存量与导入数据的兼容路径（现在没有代码产出 identity 条目，已在分支处标注）。行为变化要知情：记忆块里不再出现「X 是 QQ Y」、跨群不再被动认得别群的人（本群仍有【本群认识的人】，跨群要 `onebot_person` 主动查）、长期块里"别处学来的"那部分显著缩小。**额度用尽那条路径顺带纠正了一处注释与实现不符**：原注释承诺"这些消息仍然要进记忆存储，否则用尽期间群里的事会被整段抹掉"，但 `buildObservedEntries` 只产身份条目，它从来没存过"群里的事"——现在如实写成"只保留 L1 时间线，不写记忆条目"（消息本身仍可用 `onebot_recall` 翻出来，有既有用例守着）。存量数据默认**不清理**：已落库的 identity 条目继续按旧规则注入、不再新增，等 5000 条上限自然滚出（真要清理按 `kind==='identity' && source==='observe'` 精确匹配，避免误删导入数据）。没做配置开关——一个已知有副作用的行为没必要留复活入口。回归：`test\m15-e2e.mjs` 把原来"身份条目只留一条"的去重用例改成三条（身份条目数为 0、记忆库整个为空、昵称与本群名片仍写进档案），再补一条"同文本写两次只留一条"守住去重契约；额度用尽那条断言从"进了记忆存储"改成"不写记忆条目"。m15-e2e 228 → 230，全量 `npm test` 绿（load-check 84/84）。

- **跨群事实 `shareable` 档也放"点了名且人在本群"的记忆（用户 m16688："我的意思就是让 memory.isolation.crossGroupFacts=shareable 的时候点名的记忆也能加载"）**：先前的行为容易误读——`crossGroupFacts` 只作用于 `visibility === 'shareable'` 那一支，而**点了名的条目在写入时被强制落回 `group:<原群>`**（`lib/memory/writer.js:120`，为的是"讲的是谁"这道闸门不被 shareable 顺手绕过），于是它走的是"群内事实"分支，那一支只有 `all` 才放。结果就是：用户设着默认的 `shareable`（看起来比 `never` 松、比 `all` 紧，最像"按人放行"），点名条目却一条都出不去，而不点名、被模型标成 shareable 的反而能出去——档位名和实际行为对不上。改法只有一处判据，在 `lib/memory/isolation.js` 的群内事实分支里补第三种放行：`level==='balanced' && crossGroupFacts==='shareable' && relIdsOf(entry).length` → 放行，`reason` 记成 `crossGroupFacts:shareable|relatedUsers:in-group`（审计里能跟 `all` 分开看）。**为什么这个条件本身就够**：能走到这一支说明 `relatedUsersGate` 已经放过了它——点的人此刻都在本群、成员表完整且没过期；人一散、表一过期，闸门立刻改判拦，所以"按人放行"是每一轮重新核对的，不是写入时盖章。三条边界：①**没点名的群内事实照旧不出去**（条件要求 `relatedUsers` 非空），否则 `shareable` 就等价于 `all`，档位又没了意义；②`never` 档不成立（条件写死 `==='shareable'`），用户显式关跨群时不能偷偷按人放行；③`scoped` / `strict` 不受影响（这一支只对 `balanced` 开）。`all` 档语义不变（含没点名的也跨）、`open` 档照旧全放。设置页两处文案跟着改准（"shareable 标记过的，以及点了名、人都在本群的，可跨群"），免得下次又按字面理解成"只有显式标 shareable 的"。回归：`test/load-check.mjs` 新增「跨群事实 shareable 档」一条（点名且人在本群→放行且审计理由是 `|relatedUsers:in-group` / 没点名的不能搭便车 / 人不在→拦 / 表不完整→拦 / `never` 档点名也不放 / `all` 档照旧全放 / 敏感条目不看档位），load-check 84 → 85。**顺带修正了本文档 m15264② 条目里一处与代码不符的表述**：那道闸门对"查不到成员表"是**拦**（fail-closed），不是最初写的"放行"。

- **短期记忆改造成"活跃层"＋长期记忆明确成"索引层"，顺手删掉 highlights（用户 m17909："短期记忆记录群/私聊目前正在进行的话题，以及 agent 当前正在做的事，允许所有已配置的群和私聊共享，注入时写清楚在哪个群或和谁的私聊；正在做的事应在事情结束之后及时转存或删除；群档案和 highlight 有点意义不明"）**：先把三件旧事的底说清，再谈改法。①**短期记忆以前是"每会话一份的事实"**——`memoryBlocks()` 的短期块＝`可见 ∧ 未提升 ∧ scope∈{本会话,本世界}`，于是 A 群永远看不到 B 群"正在聊什么"，而模型换个群就失忆；`m15264②` 又把长期记忆收成"关于人的事实"，两头都不管"这件事还没做完"。②**highlights 一直是半成品**：只有模型能写（`GROUP_PATCH_KEYS=['culture','highlights']`）、只留最后 20 条、每轮只读成一行"之前出过的事：A；B；C"，**没有时间、没有参与人、不进检索**，实况里它是空的（唯一一份群档案 `highlights: []`）——判"意义不明"是对的，原因是它从来没长成"一件事"。③**topics/ 目录至今不存在**：话题层是只写不入的死代码（assembler 里没有话题段），模型写完永远看不见，除非自己主动调 `onebot_topic`。改法分四块。**（一）活跃层 `lib/memory/active.js`**（独立存储 `memory/active.json`，不塞进 MemoryStore——它的可见性规则与记忆条目完全不同）：条目 `{id, kind:'topic'|'task', text(≤200), originScope, participants, status:'open', startedAt, updatedAt, settledAs}`；只允许写 `originScope = 当前会话`（模型不能替别的群写），同来源同文本去重、每来源最多 20 条（`maxPerOrigin`，超出淘汰最旧——只防"忘了结算就一路 add"，不代替结算）。**（二）共享矩阵**（跟全局 `memory.isolation.level`，不另设旋钮——用户 m17922 在 A/B 两案里选了 A，代价是"想开共享必须动全局 level，而全局 level 同时放松长期事实的跨群放行"，已在 `docs/config.md` 与设置页写明）：先过**白名单**（`agent.groups` ∪ `agent.privates`，来源与目标都得在名单里；两张都没配＝名单功能未启用＝不限，与 `sessionOverrideOf` 同口径）→ `strict` 拦 → 私聊来源按 `privateFacts`（never / sameActor / all）→ `scoped` 拦（群来源不出群）→ `open` 全放 → `balanced`：**群来源要求两边至少有一个"共同活跃群友"**（候选＝person 档案里两边都见过的人 ∪ 两边完整成员表交集，再滤掉 30 天没在本群露过面的僵尸；目标是私聊时判据换成"对方本人是来源群的活跃成员"），**判据取不到一律 fail-closed**。敏感条目永远只在本会话——`sensitivityAlwaysLocal` 在活跃层同样生效。**群档案不进共享**（用户 m18092④）：culture/观测字段只在本群，不参与活跃层跨群。**（三）注入与结算**：assembler 新增 `active` 段（order 37，排在 memory 36 之后＝最易变），两段小标题【进行中的话题】【我正在做的事】+ 可选【待结算】，**序号跨两段连续**（模型靠它写 `update`/`settle`），每行行首永远带出处（`[群 55555]` / `[与 10001 的私聊]`）；结算唯一出口是模型调 `active.settle`：`keep` **必须给 summary** → 写一行长期记忆**索引**（带 `related_users`，让"讲的是谁"这道闸门继续管跨群），再按 `keep_as` 把细节落档案（`topic`：`profiles.upsertTopic` 标 `status:'closed'` + conclusion + events + members，复活话题归档；`person`：人物档案 facts；`group`：群档案 culture），一件事可以同时落两处（用户 m18092③ 允许）；`drop` 直接删、不留痕。**结算后条目离开活跃层**——活跃层不留"已完成"。`short_term.add` 同时退役（改为回一条"用 active.add / active.settle"），短期块仍可读可渲染，历史条目照样能 `modify`/`delete`。**（四）删 highlights、修两处观测**：`GROUP_PATCH_KEYS` → `['culture']`、`emptyGroup` 去字段、`group()` 读到旧文件里的 `highlights` 直接删、`upsertGroup` 不再写、`renderGroupProfile` 删掉"之前出过的事"那一行（**旧数据零损失**：实况里它本来就是空的）；`noteGroupCard` 的 `lastSentAt` 从"直接覆盖"改成**只接受更晚的值**——`get_group_member_list` 回来的是快照值，会把"最近露面"往回拨，而它正是"共同活跃群友"的判据。**每天一次待结算提醒**复用 `Reminders` 那张 24 小时冷却账本（key `settle:active:<sessionKey>`，按会话各记一份——全局一个 key 的话一天只有一个会话会被提醒，等于没提醒），只在下一次有会话活动时插一行陈述句，不另起闹钟（hub 没有入站消息时没法主动开口）。**默认档位 scoped → balanced**（用户 m18072 选"默认改 balanced"）：这是**隐私默认变更**——没点名的 `shareable` 长期记忆从此跨群可见，发版说明要写清，设置页可改回 scoped。新增 5 个配置键 `memory.active.enabled/activeWindowDays(30，0=不过滤)/injectLimit(8)/maxPerOrigin(20)/dailySettleReminder`，`lib/client.js` 与 `docs/config.md` 同步（有漂移测试盯着）。回归：`test/smoke-core.mjs` 新增「活跃层」一条（同群两条都看得见 / balanced + 有共同活跃群友才跨群 / 不在白名单一条都拿不到 / 私聊来源默认只在本私聊 / scoped 全拦 / 没有 share 上下文 fail-closed / 渲染序号跨两段连续与出处 / 24 小时内不催结算、超过一天才催 / 过了活跃窗口不注入而 `activeWindowDays:0` 保留），`test/load-check.mjs` 的 `onebot_memory` 用例整段重写成 active 协议（add → short_term 退役提示 → settle keep 落长期索引+话题归档+活跃层移除 → drop → 越界与非对象回执 → highlights 被当未知字段拒），`test/m15-e2e.mjs` 里造历史短期条目改用 `store.add(...)`（退役的是写入入口，读老数据这条路必须还在）。踩到的两个坑：`filterActive` 不传 `now` 会用真实时钟，测试里 2023 年的时间戳会被 30 天窗口直接丢掉（表现成"条目凭空消失"）；`asArray()` 对单个对象会报"必须是数组"，`keep_as` 要先判 `isPlain` 再包一层。

- **活跃层自审后的加固（用户 m19768「你自己检查一遍有没有什么 bug 吧」）**：活跃层第一版能跑通，但自己复查出几处会"让模型改错条目"或"让条目凭空消失"的地方，逐条修掉并补了断言（`test/smoke-core.mjs` 新增一条、`test/load-check.mjs` 补三条）。①**序号稳定性**——原来按 `updatedAt` 倒序排，同类里任何一次"又提了同一句"都会把整段号顶掉，模型照着屏幕上的号写 `update`/`settle` 就会改错条目。改成 `sortActive()`：**种类优先（话题在前、任务在后）、组内保持加入顺序**——改正文完全不换位，同类新增只能往后排，只有结算/删除才会让后面的号前移；再配一条**回执回最新序号**（`onebot_memory` 写完重取一次活跃层，回执里给 `active.list`＝`{index,id,kind,origin,text}`），模型下一句不会照着旧号改。②**只准写当前会话**——`onebot_memory` 之前拿 `args.sessionKey` 当归属，而模型能自己传 `sessionKey`，等于能替别的群开话题。补硬边界 `currentSessionKey`（`mind.activeSessionKey`，即**这一轮所在的会话**）：不一致直接拒（"不能替别的会话写"），长期记忆/人物档案不受此限（那是"记住某个人"，与会话无关）。③**非法的 kind 拒掉且不落盘**——原来只往 `rejected` 里塞了句话，条目照样按 `topic` 写进库（模型同时拿到"只认 topic/task"和一条被写成 topic 的记录）；现在 `continue` 掉并计数。空正文的 `update` 也拒（原来会当成"清空正文"）。④**时间统一**——`snapshot()` 里算一个 `now`，`buildShareContext`/`filterActive`/`renderActive` 全用它（原来 `filterActive` 用真实时钟，测试里 2023 年的时间戳会被 30 天窗口直接丢掉，看着像"条目凭空消失"）。⑤**过期要说原因**——过了活跃窗口的条目现在也记进 `denied`（reason `window:expired`），查得到它去哪了。⑥**"从没露过面"不算活跃**——`aliveIn()` 原来用 `lastSentAt >= since`，窗口关掉（`activeWindowDays=0`）时 `since=0`，`0 >= 0` 成立，于是从没说过话的人被算成"共同活跃群友"；现在额外要求 `lastSentAt > 0`。⑦**「待结算」按"多久没人提"算**，不是"开了多久"（用 `updatedAt`）——长跑的任务不该天天被催。

- **三处「只写不入」补齐 ＋ 长期记忆也回最新序号（用户 m20216 问"这些条目允许修改吗"，m20580"做吧"）**：查完四层可改性，顺手摸到三个跟当初 highlights／topics 一模一样的毛病——**写进去了，但没有任何读者**。①**人物档案的 `interests` 只写不读**：`upsertPerson` 收、落盘、`onebot_person` 读得到，可装配层渲染人物卡只渲染 facts／未兑现的承诺／纠正／印象／亲疏，兴趣从来没进过上下文。现在 `renderPerson` 补一行「爱聊：显卡、机械键盘」（前 8 条、同条去重、不展开）——它是"这个人爱聊什么"的索引，不是清单。②**整个 `self` 档案只写不读**：`self.json` 有 `profiles.self()`、有 `upsertSelf`、`onebot_memory` 也收 `self{myStatements,mistakes,preferences,myNames}`，但装配层没有 self 段、也没有任何工具暴露它——模型写完"我说过什么、我犯过什么错"自己看不见，等于往黑洞里记。现在新增 `renderSelf()` 与 `push('self', 16, …)`（排在 persona 15 之后——"我扮演谁"在"我记过我什么"前面更自然），只渲染稳定的一小撮：`myNames` 只取**本会话**那一个（别的群昵称不串会话）、`preferences` 全量、`myStatements`／`mistakes` 各留最后 3 条（前者是"别自相矛盾"的锚，后者是"同一条错别犯第二次"）。③**长期索引行没有指向档案的指针**：`settle keep` 把细节落进话题归档后，长期记忆那一行只有 summary——模型以后看见「换显卡定了 850W」，知道发生过，却不知道该 `onebot_topic` 查哪个 id。现在索引行带 `archive:[{target,id}]`（只带**真落成**的目标），渲染成「〔详见 话题：显卡选购〕」；写入顺序也调了——**先落档案、再写索引行**，否则只能回去改那一行，而 modify 是按序号寻址的，脆。`lib/memory/store.js` 的 `#hydrate`／`normalize` 两处白名单都补了 `archive`（漏一处，重启后指针就没了）。④**长期记忆同样会漂号**：`onebot_memory` 以前只在回执里回 `active.list`（活跃层的最新序号），可长期块的号取自"这一轮渲染出来的可见条目"——别的会话新写一条、或某条被过滤掉，后面的号就前移。现在回执里一并回 `long_term_list`（`{index,id,text前80字,archive?}`），模型接着改之前先看一眼。工具描述同步说清"两个列表都会因为别人写入而前移"。
- **记忆每一行都带出处、日期与相关群友（用户 m20892："补一下，时间和出处也补上"）**：长期记忆的行以前只有正文，模型读到的是一句没有坐标的话——「群里最后定了磨豆机」，是哪个群、什么时候的事、跟谁有关，一概不知道。三样一起补：**出处**用活跃层同一个格式化器（`[群 55555]`／`[与 小张 的私聊]`，私聊那头能解析出名字就用名字），**日期**取**天粒度**（`day(ts)`，不取时分——取时分等于让快照每回合变一个字节，整份 6KB 上下文重注，`m09699` 的坑），**相关群友**把 `related_users` 里的 QQ 号解析成名字（解析不到退回号，至少让人知道"跟这个人有关"）。这**推翻了文件头原第 2 条硬约束**「跨群引用不带来源，来源只进审计账本」——推翻的理由写进注释：能渲染出来的条目已经过了隔离，出处对未放行的信息不构成泄露；活跃层行首一直带出处，长期层不带反而让模型分不清"这是这个群的事还是别的群的"；没有日期就分不清"三天前定的"和"三个月前定的"。`renderMemoryBlocks` 因此多了 `{people, sessionKey, worldKey}` 入参（只用于把号解析成名字），`assembleContext` 把 `people` 透传下来。
- **敏感标记交给模型自己判断，但只能加不能去（用户 m20991："敏感的标记 agent 写记忆的时候应该也能由 agent 标吧"）**：以前 `sensitive` 完全由代码按词表判（住址／身份证／银行卡／工资／病历／离婚这类正则），模型既看不见也标不上，而词表永远是事后补的——模型明知道"这句话是哥们私下说的"，却没有办法把它圈住。现在两条路：写入时带 `sensitive:true`（`long_term.add`），或事后按序号补标（`long_term.sensitive:[序号]`，走 `MemoryStore.markSensitive()`，独立于 `modify`——`modify` 是"整条重写"，而这是个单向开关）。**方向是刻意单向的**：标敏感只会收窄（锁进本会话，任何档位都不跨群），所以放心让模型标；反过来 `sensitive:false` 一律拒绝并回一句"只能标成 true"，否则词表命中的内容被一句话就放出去了。`store.normalize` 里模型标的值与词表结果是取「或」，不存在"标了 false 就解锁"。顺带在提示词里再堵一次身份重复：`kind:'identity'` 的产线在 `m16530` 已经删了（观测层不再产），但模型手写的"昵称↔QQ"照样是跟人物档案重复，提示词现在明说"别把谁是谁写进记忆"。

- **活跃层第三轮自审：五处会“悄悄出错”的地方（用户 m21098“你再详细检查一下看看吧”）**：这一轮不看功能是否跑通，只看**出错时会不会静默**。①**参与者只认 QQ 号，写名字会被悄悄丢掉**——而“没参与者”会让结算出的索引行变成不点名的 `shareable`（跨所有群），正好和大家想要的“跟这些人有关才跨”相反，是 fail-open。现在写入时把被丢掉的条目点名拒绝（“这几个被忽略”），并说清后果。②**同一批里重复结算同一个序号没有守卫**：`visible` 是批开始时的快照，`active.remove()` 不改它，第二次 `pick(0)` 还是同一条——会重复写索引行、重复计数；现在按 id 记 `settledIds`，第二次直接拒。③**`update` 顺手“摸一下”就能续命**：以前只要调用就把 `updatedAt` 推到现在，于是 30 天窗口永远不过期、「待结算」也催不到；现在只有正文或参与者真的变了才动它（`add` 的“同文本再提一次”是唯一的心跳，注释已对齐）。④**被 `injectLimit` 挤出视野的条目是个黑箱**：序号只覆盖看得见的那几条，挤掉的既看不见也结算不掉，模型却以为活跃层就这些；现在渲染时补一行「（还有 N 条没显示出来；结算掉前面这些，后面就会露出来。）」。⑤**活跃条目也能标敏感**：与长期记忆同一口径（`sensitive:true`，只能加不能去），`isActiveVisible` 先看这个标记再看档位——标了就不出本会话。

- **启动变慢不是新版本引入的，是同步 IO 爬在启动路径上（用户 m21641"又能启动了，只是时间非常久"、m21653 给了 startup.log）**：按 `startup.log` 的块内耗时算，`links:connecting → tools:ready` 从 10-09 的 6–70 ms 单调涨到 10-23 的 2.4–2.9 s，`config:ready → hub:ready` 同步涨（2–30 ms → 100–186 ms）。涨的和数据量成正比，与版本无关。三处元凶全是"启动时同步扫全量历史"：①`connectUpstream()` → `#startRetention()` → `pruneOld()` 同步跑 recall/media 两头的 `readdirSync+statSync+rmSync`；②`purgeFailedSends()` 排在启动路径上，它 `await recall.ensure()`——那是"把全部 jsonl 读进内存"；③`ensure()` 回填 sqlite 索引时逐条 `INSERT`，而 `node:sqlite` 默认**自动提交**：实测 3000 条 12.8 秒（4.3 ms/条，一次 fsync 一条），放进一个事务只要 18 ms。修法：三处 IO 全改 `fs.promises` 并分批让出事件循环；`pruneOld()` 改 `async`、首次清理推迟到启动后 20 s（`retention.firstRunDelayMs`）；`purgeFailedSends()` 推迟 30 s；回填索引包进一个事务；`prune` 删行在过期行占多数时改走"清表重灌"（fts5 逐行 `DELETE` 实测 3000 条 0.7–2 s，重灌是毫秒级）。实测 30 个日文件 / 12000 行 / 300 个 blob：`ensure` 47.7 s → **0.24 s**，`prune` 12.7 s → **0.11 s**，二次启动 37 ms。顺带把 `links:connected` 单独记一笔，以后日志里"连线"与"工具注册"不再混成一段。

- **会话归属：默认什么都不改，只留两个显式开关（issue #1，用户 m22855 定案）**：外部用户报"枢纽建的会话在 DSH Web 里全在「未分类」、切到工作区找不到"。根因查实是两条：① `hostRef.create` 只给 `meta.cwd`，**从不调 `workspace.attachSession`**——宿主的 `session.create` 只有带 `workspaceId` 那条路才会 attach，所以 cwd 再对也不会出现在任何工作区的 `sessionIds` 里；② `hostRef.retire` 结束就 `archiveSession`，会话进归档集。用户的定案是"都做，但默认保持现状"：`agent.workspace`（空＝宿主进程 cwd 且不挂；填了＝用它当 cwd，并在建完会话后按路径找已登记工作区 `attachSession`，排三次重试——header 落盘需要时间）＋ `agent.archiveOnRetire`（默认 true；false 时不归档也不走删除退路，会话留在列表里，代价是每次激活多留一条）。两条都失败静默、不挡唤醒，结果写进 `onebot_hub_status` 的 `host.workspaceAttach`。

- **自查抓到的"旧值残影"与三处薄弱点（用户 m23417"再详细自查一遍吧"）**：把最近这批改动（六项默认值、默认预设改名、issue #1 的会话归属、`privateFacts` 新语义）按"同一个数字/名字还出现在哪儿"扫了一遍，捞到一类不报错、但会**慢慢骗人**的东西——代码里三处、文档与设置页里八处还是旧值。①`lib/chat-commands.js` 的 `DEFAULT_MAX_REPLY_CHARS` 还是 800：配置层已传 1500，可任何直接 `clipReply(text)`（不给上限）的地方仍按 800 截。②`lib/agent/policy.js` 的 `BatchWindow` 构造默认值还是 `size:6, ms:8000`：上层总会传值，但"这个类的默认"本身也是一句话，留着旧值等于给下一个人埋坑。③`lib/mind.js` 的 `#silenceSince` 兜底 `|| 8000`——拿不到 `policy.batchMs` 时按 8 秒算"最近有没有人说话"，与 20 秒的攒批窗口错位。④`docs/design-notes.md` 配置表七行（`agent.batchSize` 6、`agent.batchMs` 8000、`memory.isolation.level` scoped、`privateFacts` never、`maxReplyChars` 800、`memes.topK` 8、`imageGen.maxSize` 1024x1024）全是旧值，还写着"`default` 不允许删"。⑤设置页下拉里 `sameActor` 的说明是"同一个人在哪都可见"、`scoped` 还标着"（默认）"——语义与默认都变了，选项标签停在旧世界。⑥README 的隔离表写着"只有跟同一个人的私聊能看见"，那正是 `m22465` 推翻的旧语义。另有三处薄弱点：`hostRef.title` 与识图取 `llm` 仍在用 `sctx.get?.(x) ?? sctx.x`（服务没挂载时那次属性访问会抛，而它跑在唤醒路径上——与 `serviceOf` 的存在理由自相矛盾）；`hostRef.attach` 在"宿主没暴露 workspaceRegistry"与"`create` 抛错"这两种**确定性失败**上仍按 1.5s/4s 重试两轮，白等 5.5 秒；重试期间会话可能已经退役换了 id，晚到的那次 attach 会把一个已归档的旧会话重新挂回工作区（现已按 `sessionIdOf(agentKey) !== id` 提前收工）。

- **人设库从"配置项里手打 JSON"搬到设置页（用户 m23678："给人设部分的设置页加上下拉选择人设以及 json 编辑的窗口"）**：以前改默认人设只有两条路——在设置页那个单行输入框里手打 `persona.defaultName`（改的是**种子**，重启才有意义），或者进群敲 `/set_preset`（改的是**当前会话**）。而真正决定"没人绑定的会话用什么角色"的那本运行时库（`persona/presets.json`）在界面上根本看不见：`persona.presets` 是 `z.string().default('[]')`，一整个 JSON 数组塞在单行输入框里。现在设置页「人设与预设」多一块面板：**下拉选默认人设**（调 `setDefault`，写进 `presets.json` 的 `defaultName`）、**「编辑 JSON」**打开一个蒙层窗口编辑**选中的那一条**（`{name, role, knowledges}`，就地校验、坏 JSON 不发请求）。数据走一条新路由 `GET/POST /onebot-hub/persona`（`lib/persona/route.js`，形状照 `installModelListRoute`），三种写操作（`set-default` / `save` / `remove`）都**回改完后的最新快照**，页面一次刷新。三个刻意的取舍：①`setDefault` 对不存在的名字返回 `false` 而**不顺手新建**——名字拼错时悄悄造一个空预设比直接报错难查得多；②删除按钮在"选中的就是默认"时禁用（`remove` 本来也拒删默认名）；③面板放在配置行**之前**——它才是入口。另一个坑：`personaCache` 是模块级缓存（同一页反复进出不该每次都问宿主），所以测试里**降级那条必须排在成功那条之前**，否则成功那份一缓存下来就再也读不到失败态。

- **删掉 `persona.defaultName` 与 `persona.presets`（用户 m24027："还有什么用吗？没有用的话就去掉吧"）**：答"没有用"，而且是**有害**的没用。两条都只在**第一次启动**有意义——`defaultName` 传进构造器后立刻被 `presets.json` 里的同名字段盖掉，`presets` 只是往空库里灌一次；但灌原始种子的那段是**每次启动都跑**的：`persona.load()` 之后紧跟 `for (const preset of config.persona.presets) persona.save(preset)`，而 `save()` 按名字 upsert → 用户在设置页里改过的同名预设，重启一次就被配置文件打回去。两个来源互相打架、且配置那头赢，这正是 m23678 那块面板要解决的"改完没效果"。现在只剩 `persona.enabled` 一个开关，预设库的唯一权威是 `<storageDir>/persona/presets.json`；旧配置里留着那两个键不会报错，`resolveConfig` 把它们记进 `cfg.persona.legacyKeys`，`apply` 里打一行日志告诉用户"现在改人设请用设置页那块面板"。撤掉种子不会丢数据：任何跑过的实例都已经把种子写进 `presets.json` 了。

- **自带人设「蓝色大肥鱼」怎么进库（用户 m24158 给了整份 JSON，要求"加到自带的人设库里面，默认还是小助手"）**：做法不是往 `makeDefaultPreset()` 里塞，而是新增 `makeWhalePreset()` + `makeBuiltinPresets()`（`lib/persona/store.js`），`load()` 遍历它**只补缺的那几条**。三个取舍：①**不覆盖同名**——用户改过角色就该按他改的来，否则又是一个"重启就把我的改动打回去"（这正是刚删掉的 `persona.presets` 那个坑，不能再挖一遍）；②**删掉的不复活**——`presets.json` 多存一个 `seeded: [...]` 记"这些自带预设已经处理过了"，`remove()` 之后重启不会再被补回来，否则"删了又回来"比没有更烦人；③`role` 里那个开头的"我是"被去掉了，因为 `render()` 拼的是 `你是 {名字}，{role}`，留着会变成"你是 蓝色大肥鱼，我是 DeepSeek 的鲸鱼娘形象……"——像两个人在说话。默认人设仍是「小助手」，`DEFAULT_PRESET_NAME` 没动。

- **会话名一直是空的：不是没写，是三个候选接口全都不成立（用户 m24294"hub创建的会话全都还是未命名"）**：`hostRef.title` 早就写好了漂亮的标题（`群 <群名>（<群号>） · YYYY-MM-DD HH:mm`），失败只记 `lastTitle`，所以没人注意到它从来没成功过。用 `cordis_inspect_query` 查宿主 0.2.1-rc.2 的真实契约后真相很清楚：①`workspaceRegistry` **没有 `rename`**（`rename` 在 `workspaceController` 上、走 `@Remote`）；②`sessions` **也没有 `rename`**，只有 `get/list/create/prepare/enter/announce/flush/fork`；③唯一能改名的是 `sessionTitle.rename(session, title)`，**第一个参数必须是活着的 Session 对象**——拿 id 去调会抛 `session "undefined" is not live in this store`。以前三条候选都是"拿 id 硬试"，于是要么 `typeof rename !== 'function'` 被跳过、要么抛错被吞掉，标题永远为空。现在改成：用 `sessions.get(id)` 取到 Session 再 `sessionTitle.rename(session, title)`，取不到就等 400ms 再试一次（会话刚从 `create` 回来时偶尔还没进 live 表），**绝不拿 id 冒充 Session**。顺带补上 `resume`/换 id 两条路的改名——老会话升级后第一次被领养时也会补一个名字，而归档里的旧会话改不了（改名只认活着的会话）。另一个副作用是好的：`source.kind === 'user'` 会把标题**钉住**，后面灌多少群消息都不会被自动生成的标题盖掉。

- **识图来不及：回合开始前等一次，等不到就给工具再等一次（用户 m24435 / m24484）**：图片消息进窗口是即时的，正文先渲成 `[图片]`；识图是另一条 `void` 旁路（下载字节 → 视觉模型 → 回来就地改写 `entry.text`）。攒批到点就 flush，flush 里 `snapshot()` 读的是**那一刻**的正文——描述没回来，模型手上就只有四个字，于是答"我看不到图"。这不是模型懒，是它真没有内容。三段修：①**占位说人话**：识图在跑时渲成 `[图片（还在看）]`（`lib/segments.js` 的 `describing`），否则模型没有理由等；②**回合前等一次**（`vision.waitBeforeTurnMs` 默认 4000，0＝关）：`lib/mind.js` 的 `flush()` 在三道闸（只读/额度/静默）**之后**、`snapshot()` **之前**调 `hub.awaitVisionPending`——放闸后等，所以"这轮本来不发言"一毫秒都不多等；只等**这一批**消息的图（`message_id` 点名），有上限，`allSettled` 让失败立刻放行；③**工具补等**：`onebot_image_wait`（第 29 个工具）给"等过头了图还在跑"的情况，返回每张图现在的正文，拿不到就如实说没看清。采样在 `onebot_hub_status` 的 `visionWait`（pending/turns/settled/timedOut/avgMs）——"等了但总超时"说明该调大 `waitBeforeTurnMs` 或者识图模型太慢。为什么不是"让模型自己等"（方案 B 单独用）：它不知道那张图要多久，只能瞎猜要不要等；为什么不是"等完再落盘"：描述本来就就地改写正文，等到就自然带进去，不需要第二套通路。

- **一张新图被读成"上一条的补描"、那张图一个字没回（用户 m24656：「看私聊 945126014 · 16:04 这个会话的日志，我感觉不太对劲」）**：16:06:47 用户发了张**新**图，agent 没回，私有思考里写着"这是同一条消息的补描重复送达，不重复应答"。复盘完整会话落盘（`.dsh/sessions/…/session.v4.jsonl.zstd`；**多帧 zstd**——node 的流式解压只出第一帧，得按 magic `28 b5 2f fd` 切帧逐帧 `zstdDecompressSync`）后，三个原因叠在一起：①**批次行没有消息身份**——`- 10-24 16:06 某人(945126014)：[图片]`，同一分钟的两张不同图逐字相同，模型无从判断"这条我回过了没有"；②**`onebot_image_wait` 在"没有 pending"时直接短路**——描述是在 prompt 装配**之后**才回填 `entry.text` 的，等模型调工具时 pending 早空了，工具回 `images: []` 加一句"没有正在跑的识图"（当次回执 `waitedMs:0, settled:0`），模型手上只剩四个字 `[图片]`；③**补描紧跟新消息**，正好把"新行 + 补描"读成"一条消息 + 它的迟到描述"。三处都改了：**媒体消息的批行挂短标识**（`message_id` 末六位，`mediaTag()`；只给带图的消息挂——文字消息靠内容就能区分，每行挂 id 只是噪声）；**工具在没 pending 时退一步回读最近三张图的当前正文**（`hub.recentMediaIds()`），让"已经看完了"也有可见结果；**补描与工具结果去重**（`mind.markDescribed(sessionKey, ids)`，工具读完就把队里那条划掉）。教训：一个"等待型"接口只在有活可等时返回内容，等于在最需要它的那道边界上给空白。
- **自带预设的文案要能跟着插件升级（用户 m25104 改「蓝色大肥鱼」）**：`seeded` 只记"这个名字处理过"，记不住"这条自带预设的文案变过"。改文案的那一刻才看出洞——所有已经启动过的实例都停在老文案上，表现成"我明明改了，怎么还是那段"。补法三件：`BUILTIN_REV`（自带内容版本，改文案时 +1）、每条自带预设落库时记 `builtinRev`、用户动过的条目打 `edited`（只由 `save()` 打，种子路径直接 `#presets.set` 不打）。`load()` 只在「`edited !== true` 且已记版本 < 当前版本」时覆盖 role 与 knowledges，`hidden` 这类用户偏好保留。**没有版本记录的老库**再分两种：鲸鱼那条用开场句（`DeepSeek 的鲸鱼娘形象`）认出来才升级，其余一律不动——老库里 `default` 被改成"改名前的人设"就是这情形，宁可少更新一次也不能把用户改过的人设冲掉。

- **发送失败当场回执：不让模型等到"下一轮"才知道自己没发出去（用户 m25376）**：老行为是"失败存起来，等下一批开头再告知"——可失败常常就是本轮的最后一件事，之后群里没人说话，那条告知就永远递不出去（19:10 那次图片就是这样：模型直到一分钟后才被系统提示"第 2/3 条没发出去"）。现在失败当场排一次**裸唤醒**（`reawake`：不带批次、不认新消息，正文就是这条回执），模型几秒内看到失败，当轮就能重试；重试那条走正常投递路径。回执文案与"下一批开头告知"共用 `#failureNotice()`，两处口径必须一样（写清第几条没发、后面几条也没发、status/retcode）。三道闸：只读不发；`agent.replyOnSendFailure=false` 不发；同一会话在 `sendFailureNudgeWindowMs`（默认 5 分钟）内最多 `sendFailureNudgeMax`（默认 2）次——否则"重试→又失败→又收到回执"会自己转圈。撞上限退回老行为，失败不丢。当场回执成功后立刻删掉待告知条目，免得下一批再念一遍。**守卫写错一次**：一开始用 `pool.reawake` 判"池子支不支持"，可这里调的是 **Mind 自己**的 `reawake`（不是池子的），守卫该看 `pool.wake`——测试里表现为"回执永远不触发"，靠一条独立用例（smoke-core「发送失败当场回执」）才逮住。

- **会话间转达：内容由枢纽搬、模型只写字条（用户 m25983"在一个群聊中发现有意思的东西，然后主动转发到别的群"，m26026 定稿）**：最初的设计是枢纽先把内容发到目标群、再给那边的 agent 递一张"我已经放进去了"的字条——用户当场指出这会**让 B 以为消息已经发出去**，而 B 才是发送方。改成"东西在我这儿，是个包"，于是链路变成三段：A 判断值得搬 → 枢纽用 `get_msg` 取原始段、归一化、打包成 `pkg_xxx`（内存、30 分钟、**单次使用**）→ 把字条与包 id 递给目标会话并唤醒它，发不发、加不加话全由那边决定。三个取舍值得记：①**透传能力不给模型**——小程序卡（`json` 段）与合并转发（`forward`/`node` 段）是整段原样的东西，让模型能自己构造就等于给了它伪造一张"官方通知"卡片的能力，所以模型只拿得到一个短 id，真实段只在枢纽展开包的那一刻出现；②**`as` 必填**（用户 m26026：每次转都要 A 自己判断）——`message`＝原样一条（图、卡片、现成的合并转发这类"东西本身就是分享物"），`forward`＝合并转发（几条消息凑成的一件事，拆开就散了），代码不给默认值；③**node 段要换动作**——`send_msg` 认不得 `node`，合并转发在 OneBot v11 里是 `send_group_forward_msg` / `send_private_forward_msg`，这一步放在 `buildSendParams`（唯一把 plan 变成 action 的地方）。防护上是三档：发起方身份只认宿主给的 `exec.agent.id`（不采信参数自报）、私聊→群默认禁止、同内容 10 分钟指纹去重 + 时间窗限流。**它同时是唯一一个注册在全局层的枢纽工具**（`m10863` 那条"一个都不留"的例外）——用户要求"别的插件拉起的会话也能用"，所以它默认关闭、未开启时调用直接被拒，靠开关而不是靠"看不见"来保护。

- **会话间转达从"快递"改成"对讲机"，私聊→群只禁原文不禁转述（用户 m26268）**：v1 是单向的——A 递一个包，B 要么回一张字条要么不回，线就散了。用户要的是传话筒：A 说一句、B 能问一句、A 再答一句。于是把"一次投递"换成**有寿命的通道**（`lib/cross/channels.js`）：`relay` 开一条线并返回 `ch_xxx`，两头都能用 `op:"say"` 接着说，`op:"close"` 提前收线。三条上限缺一条都会变成两条群互相客气到天亮——**每方 6 句**（硬上限，每句注入都写"还剩 N 句"，比突然被拒体面）、**30 分钟 TTL**（跨天的"对话"没意义，上下文早丢了）、**10 分钟沉默冷掉**（比 TTL 短，所以"沉默"比"过期"更早生效，谁都不许用僵尸线反复唤醒对方）。递送仍走 `mind.reawake`（裸唤醒，不夹带群里新消息），外部会话走活着的 agent 的 `followup`。另一半是**隐私口径的拆分**：用户指出"私聊到群聊的限制可以只限制消息原文的传递，可由 agent 转写并注意隐私信息"——所以 `refs`（整段原封搬运，进了群撤不回来）**默认仍然禁止**；`text`（模型自己写的转述）**放行**，但代码要过一遍 `isSensitive` 那张词表（住址/证件/工资/病历/离婚…），命中直接拒并让它改写。字条里明写"这段话是那边的 agent 用自己的话转述的，不是原文"，让 B 知道自己听的是二手话。**一处实现上的顺序讲究**：`say` 先确认三道闸（线还活着 / 这一方还有额度 / 跨私聊有没有隐私）再过轮次，递送失败还要把额度还回去——先记后发会让一次网络抖动白吃一句。
- **私聊来源的原文，往哪儿搬都不行（用户 m26439）**：上一版只拦"私聊→群"，理由是群里人多、搬进去撤不回来；用户当场指出这个理由对**另一个私聊**同样成立——一句私聊里的话被搬进别人的私聊，扩散面一点不小。所以判定从"目标是群"收紧成"来源是私聊"：`crossing = fromScope.startsWith('private:')`，`refs`/包一律不许搬（给 `text` 转述留路，转述照样过隐私词表），群来源的内容不受影响。配置项随之从 `cross.allowPrivateToGroup` 改名 `cross.allowPrivateRefs`（旧名当别名读，老配置不报错）——名字得跟着语义走，否则下一个人会照着名字把口子开错。

- **跨会话转达的第二轮自查（用户 m26473「再详细自查一遍」）**：六处，全是"看起来在、其实没生效"的那种。① **`note` 也是转述**——它是模型写给对面看的一整段话，和 `text` 一样原样递过去，只查 `text` 等于留了个后门（把内容挪进 `note` 就能绕过隐私词表），改成查 `note + text` 合并文本。② **`Timeline` 上压根没有 `byId`**——`#fetchOne` 写的是 `timeline?.byId?.()`，永远 undefined，于是每条转达都白问一次上游 `get_msg`；而且本地条目根本没有 `segments`（段在 `payload.message` 里），两个坑叠在一起，这条"先问本地"从来没走过。补上 `Timeline.byId`（内部 `t_xxx` 与 OneBot 的 `refs.message_id` 都认）并改用 `segmentsOf(payload)`。③ **只能搬自己这个会话里看见的消息**——顺带发现的越界口：A 在群 1 里凭一个 id 就能把群 2 的话搬走（`byId` 是全时间的、`get_msg` 也不看调用者）。本地命中要核对 `sessionKey`，走上游要核对 `group_id` / `user_id`，对不上就明说"这条不在你现在的会话里（它在 group:2）"。④ **不归枢纽管的会话不去叫醒**——`to` 原来是自由的，模型（或被注入的群友）写一句"转给 group:999999"，枢纽就会去叫醒一个根本没配的群，那边真回复了就成"机器人在没人管的群里说话"。加 `#addressable()`，与 `sessionOverrideOf` 同一口径（名单恒存在，空就是"一个都不服务"，只有宿主编名单都没给时才不拦）。⑤ **递送失败不吃额度也不记指纹**——`#sends.set(fp)` 原来在成功判定之前，一次抖动就让同样的内容十分钟内重试不了；频率名额同理，加了 `#rateRefund()`。⑥ **`@全体成员` 不跟着搬**——它在新会话里会变成一次真通知，把一整个群的人叫一遍，降级成普通文字。另有两处顺手：`onebot_session` 的调用者身份在宿主没给 `exec.agent.id` 时退到 `inferSessionKey()`（只信 exec 会让这条路在那种环境下整条静默失效）；`relay` 失败时也把 `degraded` 带回去，否则模型只知道"没内容"不知道为什么。

- **自己发出去的图，快照里得留个痕（用户 m26834 问、m26901 定案）**：AI 生图 → `onebot_reply({images})` 发出去了，下一轮的会话卡与最近窗口里**什么都没有**。原因是一条链上的三个"合理"叠出来的：`lib/reply.js` 拆条时**每张图单独成一条**、那一条的 `text` 是空字符串（正文只从 `text` 原子拼）；`lib/mind.js` 把 `msg.text` 原样记进时间线；而 `cards.js` 与 `assembler.js` 都写着"没有文本就不渲染"——那条就整行蒸发。后果是模型以为自己只说了配文、没发图，会重复画一张，或者群友回"这张好看"时接不上话（表情包同一条路，一样没有痕迹）。修法是分层补：**空文本才补占位符**（`[图片]` / `[语音]` / `[表情包 <id>]`，走 `messageToText`，与下游插件发送那条路共用一个投影函数）；**占位符后面挂时间线编号**（`我：[图片]〔t_k3x8a91〕`）——编号得在写入**之前**就有，所以 `Timeline` 多了 `mintId()`、`record()` 接受 `id`，领了不用只是跳号；**表情包的 id 要单独带出来**（图片段里只剩本地路径，`memeId` 在 `composeReply` 那一层就得挂到消息上）。有字的消息**不挂编号**：内容本来就在眼前，每行都挂只会是噪声。另一个细节：`refs.carrier:true` 标出"这是占位符"，免得以后有人把它当成"我真的说过这四个字"。

- **跨会话转达的第三轮自查（`m27100`）**：六处，都是"能用，但代价下错了地方"的那种。① **重复内容不该占频率名额**——`#rateOk` 原来排在去重之前，同一段内容连按三次就把五分钟的三个名额吃光，真想转点别的反而被"太频繁"挡住；去重是本地判断一分钱不花，没理由排在限流后面，顺序对调。② **失败那几次也要还名额**——"取不到消息 / 包太大 / 打包失败"三条返回都在 `#rateOk` 之后，占着额度却没送出去；四条出口统一补 `#rateRefund()`。③ **`reply` 段是噪声**——"这条是在回某某那句"搬过去指向根本不成立，原来会被降级成"那边还有一段 reply 转不过来"念给模型听，改成静默跳过；顺手把 `poke/dice/shake` 补上中文标签。④ **包 id 原来能枚举**——包是全局的、`onebot_reply` 只凭 id 就能把段展开到**任何**会话，而 id 是"序号 + 0..4095 随机"拼的四位 base36，跑一阵后全落在 1..4000，任何会话的模型顺着念一遍就可能把别的群的内容发到自己群里。隔离不该依赖"模型不会乱试"，换成 32 位随机十六进制（仍然单次使用、30 分钟过期）。⑤ **沉默时钟要跟着退**——递送失败只退了句数额度，`lastAt` 还停在失败那一刻，等于一句话没送出去却把线推老；`refund()` 收 `prevLastAt` 一并拨回。⑥ **去重表只长不消**——`#sends` 每成功一次多一条、永远不清，攒到 256 条顺手清掉过期的。另两处顺手：`list` 里算"还剩多久过期"用 `cross.now()` 而不是裸 `Date.now()`（测试注入假表时两个钟对不上）；`stats.degraded` 计数移到"私聊省了几条"之后，回执与实际一致。**一处刻意不做的**：包只按 id 认领、不绑定会话——`onebot_reply` 的 execute 拿不到会话身份，凭 `mind.activeSessionKey` 去绑反而会在并发唤醒时绑错；靠 32 位随机已经让枚举不可行。

- **给模型的说明书补三处（用户 m27441「都加上吧…这个工具设计时是有考虑给非hub会话使用的」）**：`onebot_session` 是全局工具，**非枢纽会话的模型也在读它的描述**——所以那段文字不能带内部编号（原来开头就是 `（m26268：…）`，等于把设计记录念给模型听）、不能张口就是"枢纽"（别的会话里没有这个词）、也不该教它去改 `cross.*`（配置键名对模型没意义，它根本改不了）。改写时补了一条原来没说的话：**任何会话都能调用，但默认只有枢纽拉起的会话能发起，被拒时会给理由、不要反复重试**——不然非枢纽会话的模型会被"工具在、调不动"困住。另两处：**`DEFAULT_GUIDANCE` 里原来一个字都没有它**，模型对这个工具的全部知识就是那 513 字描述，于是补两条"什么时候想到它"（别的会话里有你要的东西就开线问；递一句就是真把对面叫醒一次，别当广播、别替对面写发言、开完不用等）；**字条终于报包里有什么**——原来只说"东西在我这儿，是个包（pkg_xxx）"，B 看不见包里是什么，要么闭眼发、要么白开一次通道问。现在补一行 `包里有：1 张图片、1 段文字。`，且**只报形状不抄内容**（归类只认图片/卡片/文字/表情/@ 五类 + 聊天记录，超过四项写"等 N 项"）；转不过来的（语音/文件/@全体成员）跟在后面 `注意：…`，不能让 B 以为收齐了。清单存在包记录上（`packages.put({summary})`），以后要展示包里有什么不用重新解析段。

- **枢纽自己的会话被当成"外人"：`exec.agent.id` 不是会话键（用户 m27603 真机报「转达被拒（只有枢纽自己拉起的会话能发起）」，日志 `dsh-session-onebot-hub_private_3A945126014…`）**：目标群在白名单、发起方确实是枢纽拉起的私聊会话，却吃到 `allowFrom: 'hub'` 那句拒绝，而同一会话里的 `list` 正常。根因不在权限逻辑，在**身份取错了字段的形态**：枢纽建会话用的是 `SessionId('onebot-hub:' + encodeURIComponent(sessionKey))`，宿主回头把**这一整个字符串**当 `exec.agent.id` 给回来，真机长这样 `onebot-hub:private%3A945126014.amvq0zx9vok64`（尾巴是本次激活的序号）。`relay()` 那道闸写的是 `/^(group|private):/`，对这个串**永远为假**，于是"我自己"被判成了"外部会话"。修法是加 `scopeOfAgentId()`：先认裸会话键，认不出就 `decodeURIComponent` 后再找 `(group|private):<数字>`，把这串解回 `private:945126014`。**一处刻意不退让**：解不出枢纽会话键时（普通工作区会话）保持空串、直接拒，**不**退回"枢纽最近活动的那个会话"——让外部会话借壳发言只差一次退让；只有宿主压根没给 id（老版本 / 嵌入场景）才用兜底。兜底也别写 `inferSessionKey`：它在注册工具的那层作用域里，`apply` 这一层够不到，直接引用会 `ReferenceError`（测试里表现为 load-check 一条 `inferSessionKey is not defined`），所以 `callerOf(exec, () => mind.activeSessionKey ?? …)` 用 thunk 延迟求值。教训：**凡是"宿主给的身份"，先拿真机日志核对它到底长什么样再写正则**——同一个字段在测试替身里是裸会话键、在真机上是包装过的 id，两边不可能同时成立的假设，只有真机日志能证伪。发 beta.3 前又收了两处边角：①裸会话键也按"截到号码为止"取（`private:10001.a<序号>` 若整串返回，和来源作用域比对永远不等）；②解转义最多两轮（`%253A` → `%3A` → `:`），解不动就返回空串——坏转义**不许硬猜**，宁可拒一次也别把外部会话撮合进来（`test/smoke-core.mjs` 四个新断言守着）。

- **"转发到那个群"它先走了 `onebot_call`：拒绝话把模型引向了它改不了的东西（用户 m27848 "日志里一开始 agent 并没有调用 onebot_session"）**：那次的真机时间线很干净——09:48:20 用户说"把这个转发到 plus4+5 那个群试试"，09:48:27 它查完群列表，09:48:34 直接 `onebot_call · send_group_forward_msg`，被 write 闸拒绝，然后**翻了六次 glob / pwsh 去找配置文件**，直到 09:49:16 用户点名"你不能用 session 工具吗"才在 11 秒后 `op:"list"`。工具一直都在（31 个工具里就躺着它），它也没卡在能力上——是**"转发"在 OneBot 里就叫 `send_group_forward_msg`**，而 `onebot_call` 正是那个透传口，按字面意思走的第一条就是它。真正的坑在拒绝话：`策略拒绝：…要放行必须在插件配置 capability.writeAllow 里显式列出它`——这句话对**手里有配置文件的人**是对的，对 chat 里的模型是死路：它改不了配置（改了下一次启动才生效），于是去找插件源码。修法是在**拒绝点**和**工具描述**各补一句指路，而不是再往 guidance 里加道理：①`lib/hub.js` 的 write 拒绝对 `send_*_msg` 一类动作追加"若你只是想把这条内容递到别的会话，改用 `onebot_session`（`op:"relay"`）就行，不必为此放行 write 动作"（`send_like` 这种非消息动作不追加，多念一句反而误导）；②`onebot_session` 描述里正面写"要把手上的一条消息、一张图或一段合并转发原样发到别的群，也走这里——不要用 `onebot_call` 直接发 `send_*_msg`"；③用户随后自己给了第三句兜底（`m27996` 原文："工具被拒就直接放弃或向用户说明原因，不要自己去翻插件源码或改配置文件——在聊天里改不了，翻了也没用。"），进 `DEFAULT_GUIDANCE`，`test/load-check.mjs` 有断言锁住。教训：**给模型的拒绝话里出现的每一个"你可以去配置 X"，都要先问一句"它在这个位置真的能做到吗"**——做不到就是在指挥它空转。另一条被显式否掉的选项：把 `send_group_forward_msg` 加进默认 writeAllow，让它直接发。那会绕开"B 才是发送方"这条设计（`m26026` 定的），所以只作为用户自己的配置选择保留，代码里不默认开口。

- **读别处的消息要按"受众"判，不按"配了哪些群"判（用户 m28262 真机日志："agent 貌似绕过了 session 拿到了其它会话的消息"，`m28349` 拍板三条）**：真机时间线是 15:02 在 `private:945126014` 里，用户让它"看看现在…"，它依次调了 `onebot_sessions{limit:30}`（拿到 11 个会话）、`onebot_group{list:true}`（定位到群 451403506）、`onebot_timeline{sessionKey:"group:451403506"}` 两次（50 条 + 60 条原话），然后把群里的内容复述了出来。**它没有绕过任何东西**：`onebot_timeline`/`onebot_context`/`onebot_capture`/`onebot_raw` 从写下的那天起就只认传进来的 `sessionKey`、不校验调用者是谁——隔离一直只长在**注入侧**（`isVisible`/`relatedUsersGate`/活跃层的白名单），工具侧是裸露的。用户拍板的口径是**按受众判**：私聊的受众只有主人一个，群的受众是那群所有人，所以"私聊读群"是把一群人的话端给一个人看，"群读私聊"是更严重的反方向。于是新增 `lib/read-scope.js`（纯函数，无状态）：`canRead(caller, target, {trustedPrivates})` 五条规则——①**同会话**永远放行（会话读自己）；②**群永远读不到任何私聊**（硬边界，不设开关）；③私聊的受众是主人 → 同一个人可以读自己的所有私聊；④私聊读群要"被批准"：调用方在当前会话的作用域 ∈ `trustedPrivates`（`private:<号>`）；⑤除此之外一律拒。白名单**默认吃 `chatCommands.superUsers`**（超管名单），`memory.isolation.trustedPrivates` 配了就以它为准，**白名单为空 = 拒绝一切跨会话读取**（fail-closed，与 `relatedUsersGate` 同一条纪律：没有明确授权就不放行）。用户明确接受的两条代价：普通私聊只能读自己那条（想跨会话问就用 `onebot_session`），群里也看不到私聊（同样走 `onebot_session`）——**"读"与"转达"因此分了工**：跨受众的搬运必须经过 B 自己在场的判断，而不是 A 悄悄看一眼。接线六处都走同一个 `assertReadable`：`onebot_timeline`（给了 `sessionKey` 才校验；不给 = 本会话，放行）、`onebot_timeline` 的 `all`/`sort` 里逐条 `readable()` 过滤并回 `hidden` 计数（**不能只挡入口**：不筛就等于换了个名字的旁路）、`onebot_context`、`onebot_raw`（先 `peek` 出这条属于哪个会话再判，找不到行才报"查不到"、不因越界而谎称不存在）、`onebot_capture`（靠 `lib/hub.js` 新补的 `capture.sessionKey = outKey` 才判得了）、`onebot_memory` 的**写入侧**（`lib/memory/writer.js` 按块逐条 `assertReadable(block.scope)`——那条注释"长期记忆/人物档案不受这条限制"写的是**读取**不受隔离，不是写入不受越权）、`onebot_reply`（指定 `group_id/user_id` 而目标会话不可读时拒，回执点明"要递内容用 `onebot_session`"）。**一处刻意不做的**：不把闸门做成配置项给"群读私聊"开口子——那类需求一次都不该在工具层满足，真需要就走 B 自己上线的转达。回归：`test/load-check.mjs` 87 → **89**（`canRead` 五条规则 + 白名单回退到超管 / 空名单全拒 + `peek` 判定），`test/smoke-core.mjs` 91 → **96**（时间线越界被拒、`all` 过滤且 `hidden` 报数、`raw` 越界不谎称不存在、`capture` 按受众过滤、`reply` 指定越界目标被拒），全量 `npm test` 绿。

- **`onebot_reply` 补上语音段（用户 m28805「发语音的有吗」→ m28823「加上吧」）**：OneBot v11 里**没有"发语音"这个 action**——语音是消息里的 `record` 段，跟文字一样塞进 `send_msg`。所以这不是能力面的缺口（`writeAllow` 里也没有 `send_record` 这种名字可填，要放的是 `send_msg` 系；`can_send_record` 只是 LLOneBot 的**查询**扩展，read 级，用来问实现端支不支持），而是出站入口的缺口：`composeReply` 的 `parts` 只认 text / image / at / break / package 五种。补法就三处：`normalizeParts` 加一档（`record` 及别名 `voice`/`audio`/`ptt`，来源字段按 `source/file/url/path/record/voice/audio/content` 顺次取）、`composeReply` 把 `record` 归进"独立成条"那一组（跟图片同待遇——QQ 里语音是一整条，跟文字并排要么发不出去要么被实现端拆成两条，不如自己先断干净；也一并算进媒体条数上限）、`segmentsOf` 产 `{type:'record',data:{file}}`。**`resolvePartsMedia` 必须同步**：同一条 `hub-media:<id>` 引用，写成图片段有人解析、写成语音段却原样发给上游，就又是"同一件事两条入口两种行为"（`m25247` 那次 retcode 1200 的老坑），错误话也按类型分成"语音引用不可用/图片引用不可用"。回执侧补一句指路：语音发送失败几乎永远是"实现端不吃这个格式"或"根本不支持发语音"，而 retcode 里看不出来，所以 `lib/mind.js` 的失败回执**只对这种段**追加"多半只吃 silk/amr，可用 `onebot_caps` 确认 `can_send_record`"。时间线不用改——`messageToText` 早就把 `record` 映射成 `[语音]`，占位符与编号那条链（`m26901`）自动就生效。测试：`test/reply.mjs` 21 → **25**（独立成条且不混进 `images` 汇总、三个别名与各来源字段、没来源要说出来、`hub-media` 解析成功与当场报错），全量 `npm test` 绿（load-check 89/89、smoke-core 96/96、m15 230/230）。

- **语音合成：`{"type":"tts"}` 当场合成再发（用户 m28999「顺带再加上调用openai兼容api生成语音的功能吧，最好可以允许自定义音色或给参考音频」）**：`record` 段只解决"发得出去"，模型手上却**没有音频文件**——要发语音得先有声音，而它自己生成不出来。所以这条能力不是"再包一个发送入口"，而是**在出站前造素材**：`parts` 里写 `{"type":"tts","text":"今晚早点睡"}`，枢纽当场调 OpenAI 兼容的 `POST {baseUrl}/audio/speech` 拿到音频，再把它换成一个普通的 `record` 段——换完之后它与模型自己写的 `record` 段走**完全相同**的出站路（`buildSendParams` → `send_msg`），出站层面一行都不用改。三步都收在 `lib/audio/tts.js`（`Tts` 类）与 `lib/reply.js` 的 `resolvePartsSpeech(hub, parts)` 里，后者是**显式的一步**而不是塞进 `composeReply`：合成要 await、要联网、要落盘，而 `composeReply` 是纯函数，混进去会让"拆条规则"这类纯逻辑变得不可测（它只留一条兜底：`tts` 段到不了出站层，到了就说明调用方漏了那一步，`skipped` 里明说）。**四处取舍**：
  ① **音色不枚举、不校验**。"自定义音色"在兼容生态里根本没有统一名字（`alloy` 是 OpenAI 的，`zh_female_01` 是别家的，克隆出来的音色干脆是一串 id），所以 `tts.voice` 与单次 `voice` 都是自由字符串、原样进请求体——校验只会把本来能用的服务挡在门外，而错音色的代价只是上游报一次 400。
  ② **参考音频的字段名可配**（`refAudioField` / `refTextField`，默认 `ref_audio` / `ref_text`，**留空 = 这个字段根本不发**）。零样本克隆在各家的请求体里叫法不同（`ref_audio` / `ref_audio_path` / `prompt_audio`…），硬编码就是只服务一家；而"留空不发"这条比"发个空串"重要——有些服务见到空字段直接 400。
  ③ **参考音频四种来源统一成一种"交给上游的形态"**：http(s) URL **不下载、原样给**（让上游自己取，省一次搬运与带宽）；本地路径读成 `data:` URL（`  base64://` 剥前缀后原样、`data:` 原样）。读不到就**明确失败、不退化**成"没克隆就当普通音色合成"——那会让用户以为克隆生效了。
  ④ **失败只少这一条**。合成失败/超时/内容为空，都不该把整次回复打崩：`resolvePartsSpeech` 把原因折成一句 `note`，进 `composeReply` 的 `skipped` 回执，同一批里别的段照发。同理**超长不偷偷截断**（`tts.maxChars`，默认 1000 字）：读半句话比报错更糟，回执直接说"太长（N 字，上限 M）：分几句分别合成"。
  - 密钥纪律照搬 `imagegen`：`apiKey` **只进 `Authorization` 头**，既不进请求体、也从错误信息里抹掉（上游 401 回来的 body 里常把 key 回显一遍，`redact` 之后才进 `error`）；`stats` 里的 `endpoint` 只留 host。
  - 花钱的地方只有"发出去的那一次请求"，所以同句同音色走**磁盘缓存**（`tts.cacheLimit`，默认 200 条，按"地址 + 形状 + 句子 + 音色 + 格式 + 语速 + 参考音频"取指纹），第二次直接 `cached: true` 复用文件；`0` = 关缓存。
  - 接线三处：`lib/index.js` 两个 `onebot_reply`（会话缓冲版与直发版）都先 `resolvePartsSpeech` 再 `resolvePartsMedia`（**顺序不能反**：先合成出真文件，媒体解析才认得出它是本地路径）；`REPLY_PART_ITEM` 的 `type` 补 `tts`、并给 `text`/`voice`/`speed`/`ref_audio`/`ref_text` 五个字段说明（单次覆盖用 `ref_audio`，与配置里的 `tts.refAudio` 区分开）；设置页 `FAMILY_LABELS` 与 `docs/config.md` 各补一节。**没做的一件事**：不替模型自动判断"这句话该用语音说"——那是说话风格，交给 guidance 与它自己，代码里只提供手段。测试：新建 `test/tts.mjs`（16 例，全离线、假 fetch：请求体形状与密钥不外泄、参考音频四种来源与字段名/留空、缓存复用与换音色重发、401 脱敏、超时不外抛、两种 JSON 返回、`resolvePartsSpeech` 的替换与失败降级），并挂进 `npm test`；全量 `npm test` 绿（smoke-core 96/96、reply 25/25、tts 16/16、load-check 89/89、m15 230/230）。

- **地址改成"用户给全的 URL"、请求体分两种形状（用户 m29304 真机：小米 MiMo 的 TTS 在 `chat/completions` 上）**：上一版把路径写死成 `POST {baseUrl}/audio/speech`，等于替所有上游假定"OpenAI 那一套"。用户拿 curl 逐个试过：`api.xiaomimimo.com/v1/audio/speech` 与 `token-plan-cn.xiaomimimo.com/v1/audio/speech` **全是 404**（openresty 的默认页），而 `chat/completions` 回的是 400「messages must contain an assistant role for TTS model」——**路径不一样，请求体也不一样**。所以光把路径改成可配仍然不通，两件事得一起改：① `tts.url` 是**一整个 URL**，插件不再拼任何路径（拼路径等于替用户猜，猜错就是 404，而 404 的报错完全看不出是拼接错还是服务没有）；② 新增 `tts.shape`——`speech` 是原来那套（`input` + `voice` + `response_format`），`chat` 把要读的话放进 `messages` 里一条 `assistant`，`instructions` 则作为一条 `system`（`voicedesign` 这类"用文字描述音色"的模型正好需要它）。返回侧跟着多认三处：`choices[0].message.audio.data`（base64）、`choices[0].message.audio.url`、以及 `message.content` 里直接塞 base64 或 URL 的实现——`content` 里本来就是正常文字，所以用"长度 > 256 且整串都是 base64 字符"来区分，短字符串永远不当音频。**默认值一并清空**：`model` 与 `voice` 从 `tts-1`/`alloy` 改成空，空就不出现在请求体里（各家叫法不同，填一个 OpenAI 的名字给别家反而是噪声）；`format` 保留 `mp3`，但它现在只影响落盘扩展名与 `speech` 形状的 `response_format`。**形状猜错时不许让用户再猜一次**：找不到音频的错误里会列出实际收到的**顶层字段**（`顶层字段：id、object、choices…`），`speech` 形状收到 chat 的返回时再追加一句"把 `tts.shape` 改成 chat"。参考音频只在 `speech` 形状里带（`chat` 那套没有公认的克隆字段，硬塞多半 400），工具描述里明写这一点。测试：`test/tts.mjs` 16 → **20**（chat 的 `messages` 形状与 `system` 位置、没 instructions 时只有一条 assistant、`audio.url` 也能取、形状错时的指路、找不到音频时列出字段），全量 `npm test` 绿。

- **语音合成补服务商下拉 + "交给第三方插件"档（用户 m29544「每种功能的接口都加个服务商的下拉框吧」、m29571「再参考ai生图功能的设计，留一个调用第三方插件工具的选择」）**：上一版只有"地址 + 形状 + 模型"三个空，等于把"这家怎么填"的查询工作全部甩给用户（MiMo 那次就是逐个 curl 试出来的）。这次补 `tts.provider` 六选一 + plugin 档，**但刻意不引入适配器类**：这五家的差异几乎全在请求体与返回形状上，而形状本来就是可配项，所以预设只登记三样——地址、形状、默认模型，选了下拉就等于填好这三项。四处取舍：
  ① **地址继续是一整个 URL**，不拼任何路径。拼路径等于替用户猜，猜错的报错（404）完全看不出是拼接错还是服务没有。
  ② **新增三档形状**（`minimax` / `dashscope` / `ark`），返回侧跟着多认四种挂法：`data.audio` 的 **hex**（MiniMax 不是 base64，按 base64 解会得到一堆噪声字节，所以 `decodeAudio` 按形状选姿势、解出来是空的再换一种试）、`output.audio.data`/`b64_json`（百炼）、`data` 直接是串（方舟）、`output.audio.url`（只给 URL 的，枢纽再下载一次）。挑音频的顺序是"本体优先于 URL"——本体已经在手，没必要再取一次。
  ③ **plugin 档与生图的 `engine: plugin` 同构**：枢纽不合成，只把第三方语音工具（`voice_tts` 这类）放进模型工具面（`tts.plugin.tool` 可配，留空按已知名单 → 名字里带 tts/speech 自动探测，结果只 log 一次），模型自己调、再把文件按 `record` 段发。与生图唯一的不同在于"提醒"：`tts` 段在 plugin 档下的失败回执**直接写出下一步**——"用 `voice_tts` 生成音频文件，再按 `{"type":"record"}` 段发出去"。让模型猜"为什么说了没声音"是最贵的失败。
  ④ **形状写错时不许让用户再猜**：找不到音频的错误会列出实际收到的顶层字段，并点名"形状对不上就改 `tts.shape`，或者把 `tts.provider` 换成对应那一家"。旧的 `chat` 专用指路句换成这条通用版（`test/tts.mjs` 那条断言跟着改）。
  - 设置页：`tts.provider` / `tts.shape` 两个枚举进 `ENUM_OPTIONS`（带"自定义…"逃生口），`client-manifest` 的枚举键集与取值同时加两条，防两边漂移（`test/client-manifest.mjs` 16/16）。
  - 测试：`test/tts.mjs` 20 → **26**（minimax 的 hex 往返、dashscope 的两次请求与 `input.voice`、ark 的平铺体与 base64、SSE 返回、plugin 档"零请求 + 说出工具名与 record"、provider 预设表完整性），全量 `npm test` 绿（load-check 89/89、smoke-core 96/96、reply 25/25）。
  - 分诊经验：真机连不上时先看**状态码**再改代码——`404` 是路径不对、`400` 是请求体不对、`401` 才是密钥。这三者混在一起猜，会把"路径错"当成"密钥错"改上半小时。

- **选了服务商之后，那三格就不该再露出来（用户 m29830「既然提供了provider，那一些请求形状、请求地址之类的就不需要再手动填写/选择了，仅在选择自定义的时候修改即可」）**：上一版的规则是"显式写的永远优先"（`cfg.tts.url = 显式值 || 预设值`），本意是保住自建中转与改名后的模型，但和下拉摆在一起就变成了**看不见的配置在管事**：设置页为了少让人填而把三格藏起来之后，那三个藏在文件里的旧值照样生效——更糟的是用户在别家下面改过 `model`，切到 MiMo 时它还在，而界面上根本看不到这几个字。所以规则反过来：**选了谁就按谁，只有 `custom` 才用用户填的**（`resolveTtsTarget` 一处收口，`lib/index.js` 的 `cfg.tts` 三项都从它取）。三个决定：
  ① **藏掉而不是解释**。三格在非 `custom` 下不渲染（`lib/client.js` 的 `presetHidden`），判据跟着**正在编辑的值**走（`edits` 优先）——选完下拉当场消失，不等保存；否则"选完还要再保存一次才生效"又是一个要让人猜的状态。
  ② **旧值不清掉**。切回 `custom` 时原样回来（`test/client-render.mjs` 断言了这一点）：清掉才是不可逆的破坏，而"留着但不生效"既安全又能反悔。
  ③ **`plugin` 也藏**。那条命令根本不打请求，地址与形状对它没有意义；只有模型名在"给它一点提示"的意义上勉强有用，但一个半有用的空格比没有更让人困惑。
  - 顺手补的：OpenAI 官方那档的默认模型从空改成 `tts-1`——模型名一藏，用户就没地方填了，四家都带默认值、只有它空着，等于选了就报错。
  - 测试：`test/tts.mjs` 26 → **27**（预设盖过手填、custom 才听手填、认不出的服务商仍按 custom、plugin 形状、OpenAI 默认模型），`test/client-render.mjs` 24 → **25**（选了 mimo 三格消失、音色仍在、切回 custom 三格回来且旧值还在），全量 `npm test` 绿（load-check 89/89、client-render 25/25、tts 27/27）。

- **同一家的两种计费方式是两个选项（用户 m30030「一些服务商如小米、阿里云的token plan和按量付费的请求地址是不一样的，注意一下，可以分成多个选项」）**：这是"预设"这个设计第一次真正付账的地方——上一版把 `mimo` 与 `dashscope` 各当成"一家一条"，而它们的 **Token Plan 与按量付费根本是两个 host**：小米按量付费是 `api.xiaomimimo.com`、Token Plan 是 `token-plan-{cn,sgp,ams}.xiaomimimo.com`；百炼按量付费是 `dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer`，Token Plan 走 `token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer`（域名前缀是业务空间 ID，路径与形状完全相同）。两边官方文档都把"用错 Base URL"列为**配置错误**：请求会被路由到另一条计费通道，报出来的却是鉴权错或额度错——正好是用户看不出"我选错了计费方式"的那类失败。所以拆成 `mimo` / `mimo-pay` 等独立选项（百炼那两条已按用户 `m31611`「把百炼的支持去掉吧」下线），label 上直接写计费方式，`note` 里写清"和另一种不通用、混用报的是鉴权错"。两条配套纪律：
  ① **同一地址不许挂两个选项**（测试断言：`PROVIDER_IDS` 不重复、`url` 去重后数量不变）——两条一样的选项等于让用户再猜一次"这两条有什么区别"。
  ② 区域变体（`sgp`/`ams`）**不做选项**，只在 `note` 里说一句"换成它，或者切自定义"。理由：区域会跟着账号变，而"自定义"已经在手边；枚举一多，下拉本身就变成新的查询工作。
  - 测试：`test/tts.mjs` 27（新增两条计费方式地址不撞、id 与 url 去重）。

- **把"没验证过的预设"全部验一遍（用户 m30073「其它的提供商检查过了吗」）**：上一版五家预设里，只有小米与百炼是有真机证据的，其余是照文档抄的。这次用**无密钥 POST 看状态码**把每条路由先验一遍（`404` = 这条路径不存在、`401/400` = 存在但缺凭据或字段、`000` = 这台机器连不上），再对着 400 的原文把形状试出来。三处结论：
  ① **MiniMax 不是一个选项而是两个**：`api.minimax.chat` 与 `api.minimaxi.com` 都活着，但**Key 的域名必须与地址一致**（跨域回 HTTP 200 + `base_resp.status_code:1004 login fail`），所以拆成"国内站 / 海外站"两条；同时补 `tts.groupId`——老账号要把 `?GroupId=` 拼在地址上，不拼回的也是鉴权失败而且不告诉你少了什么。
  ② **火山方舟那条预设是错的**：`ark.cn-beijing.volces.com/api/v3/tts` 确实存在（401 而不是 404），但它的请求体与我们猜的 `model/text/voice` 平铺毫无关系；火山真正好接的是**豆包语音** `openspeech.bytedance.com/api/v1/tts`，形状靠真机 400 一句句试出来：`Missing required: app.appid → app.cluster → user.uid → audio → request.reqid`（文档只把这些写在示例里，不试就不知道哪些是硬的）。鉴权头是 `Authorization: Bearer; <token>`——**分号不是空格**，写成标准 Bearer 直接 401。于是 `ark` 换成 `doubao`，并补 `tts.appId` / `tts.cluster`（缺 appid 直接判"没配全"，不硬发一个空 appid 去撞 400）。
  ③ **OpenAI 那条没能验证**：这台机器对 `api.openai.com` 是 `000`（连不上），所以只能保持标准形态不动；百炼两个端点都探到 `401`（路由存在），按量付费那条按文档形态。
  - **顺手补的通用缺口**：上游在 **HTTP 200 里报错**是常态（MiniMax 的 `base_resp`、豆包的 `code`、方舟/兼容层的 `error`），以前一律落到"没返回音频（顶层字段：…）"——看起来像形状配错，实际是鉴权或参数错。现在这三种都单独认出来、把上游原话回给用户（`#upstreamError`）。同一个道理也适用于别处：**先看状态码再改代码**，404 是路径、400 是字段、401 才是密钥，三者混着猜能猜半小时。
  - 测试：`test/tts.mjs` 26 → **28**（doubao 的四段与 `Bearer;` 头、缺 appid 判没配全、200 里的 code=3001 要原样报、GroupId 拼与不拼、base_resp 1004 要认出来），全量 `npm test` EXIT=0（load-check 89/89、smoke-core 96/96、client-render 25/25）。

- **火山方舟按它自己的文档接（用户 m30320 给出 Agent Plan 文档）**：`ark` 从"照猜的东西"换成了真正按 [接入语音模型](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-voice-model) 实现的一套——它和豆包语音 V1 **不是同一个产品、不是同一套凭据**，所以两条预设各自独立（`doubao` 保留 V1，新增 `ark`）。三处跟别人不一样：
  ① **鉴权在头里，不在 body 里**：`X-Api-Key` + `X-Api-Resource-Id`（TTS 是 `seed-tts-2.0`），而且**不要**带 `Authorization: Bearer`——所以 `#headers()` 按形状分家，方舟那条根本不生成 authorization 头。
  ② **请求体是 `req_params:{ text, speaker, audio_params:{format,sample_rate} }`**：音色这一家叫 `speaker` 不叫 `voice`，语速叫 `speed_ratio` 在 `audio_params` 里，抽样率写死 24000（它只认这个）。
  ③ **返回是分块 JSON 流**，一行一个对象，音频在每行 `data`（base64 片段），`code:20000000` 是结束标记——所以既不能当二进制读（会拿到一堆 `{`），也不能当单个 JSON 解析（第一行就已经是完整 JSON 了）。`#arkAudio` 单独走这条：按行切、跳 `[DONE]`、拼 `data`、`code>0` 且不等于结束码就把上游 `message` 原样抛出来。这条最容易踩：**结束码 20000000 在通用解析里会被当成"上游报错"**（因为它不是 0），所以它必须在 `#upstreamError` 之前被截住。
  - `resourceId` 跟着预设走（`resolveTtsTarget` 也返回它），所以选「火山方舟」只需填 `apiKey` 和音色；`tts.resourceId` 只在要换资源（比如声音复刻的模型 id）时才填。
  - 测试：`test/tts.mjs` 28 → **29**（分块按序拼回、`x-api-key`/`x-api-resource-id` 且无 authorization、`speaker` 与 `sample_rate:24000`、resourceId 可覆盖、流里 `code:45000001` 原样报、只有结束码没有 data 时要指向 Resource-Id 与 speaker），全量 `npm test` EXIT=0（load-check 89/89、smoke-core 96/96、client-render 25/25、tts 29/29）。

- **百炼整个下线（用户 m31611「把百炼的支持去掉吧」）**：起因是真 key 实测——`compatible-mode/v1/audio/speech` 对它**任何 body** 都回 `400 url error, please check url`（兼容模式只服务 `chat/completions`；拿一个模型名去冒充才回 `Model not exist`，说明路径活着、只是那里没有 TTS）。换成业务路径 `/api/v1/services/audio/tts/SpeechSynthesizer` 后请求确实进到引擎了，但引擎回 `411 TTS speak operation failed`——三个音色、`mp3`/`wav`、SSE 全都一样，属于业务空间没开语音合成或音色不在授权范围，不是请求形状的问题。用户据此决定不再支持这家。
  - 移除范围：`lib/audio/providers.js` 两条预设（`dashscope` / `dashscope-plan`）与 `SHAPE_HINTS.dashscope`；`lib/audio/tts.js` 的 `dashscope` 形状（`#dashscopeBody`、`SHAPES` 集合、形状写错时的提示文案）；`lib/client.js` 的两个下拉项与 `PROVIDER_EXTRA` 两行；测试里对应的两条用例与预设断言；`docs/config.md` 的两行表格与形状列表。
  - 连带清理：`#audioIn` 里"百炼流式给 `base64`"的认法、注释里"百炼挂在 `multimodal-generation` 上"这类过期理由一并删掉——留下的注释若指向已删的代码，下一次改这块的人会照着它找半天。
  - 旧配置兼容：`tts.provider` 写成 `dashscope`/`dashscope-plan` 时 `providerOf` 认不出，按既有规则退回 `custom`（不报错、不改用户的值），设置页会显示成自定义、地址留空——**不会静默拿一个错地址去打**。
  - 测试：`test/tts.mjs` **40 → 38**（删两条百炼用例），新增一条反向断言「`PROVIDER_IDS` 里不许再有 `dashscope*`」，防止以后有人照着旧文档加回来。

- **外部会话也能来回说话：身份要留成地址（用户 m31772「非 hub 会话创建的通道好像无法双向沟通」）**：真机上，一个非枢纽会话（`session-4760fa3f-…`）用 `onebot_session` 开了通道，枢纽那头收到的字条写着「来自 **未知会话（未知会话）**」，它回话时报的是 `递不到 ：找不到这个会话`——冒号前面是空的。断在三处，是同一个错误的三个面：
  ① **身份被丢成空串**：`callerOf()` 的设计是"解不出枢纽会话键就返回空串，防止外部会话借壳冒充枢纽"。防的是**冒充**，代价却是把外部会话自己的地址也扔了——它不需要冒充谁，它就是它自己。于是通道被记成 `a.scope: ''`。修法：`callerScopeOf()` 返回三态 `{kind: hub|external|none, scope}`，`external` **保留宿主给的原始 id**（那本来就是宿主的 session id，拿回去就能 `agents.get`）。
  ② **`allowFrom: all` 把空身份也放行了**：原来那道闸写成 `allowFrom === 'hub' && !/^(group|private):/`——`all` 等于"不检查"，于是空身份畅通。修法：放行资格与身份完整性分开判，`none` **一律拒**（"开出来的通道没有回信地址"），`external` 才由 `allowFrom` 决定。
  ③ **查活会话时把外部 id 包了一层**：`hostRef.getLive()` 对所有键都套 `sessionIdOf()`，而它会现编 `onebot-hub:<编码>.a<序号>`——拿外部 id 查的是一个刚编出来、不存在的会话，所以永远查不到。修法：只有 `group:`/`private:` 才折算，其余原样查。这条同时也是 `list()` 里"活着的外部会话"一直列不出来的原因。
  - 字条文案：`labelOfScope()` 给外部会话生成 `另一个会话（4760fa3f）`，至少能对上是哪一条线，而不是「未知会话」。
  - 教训：**"防冒充"和"记不住自己"是两件事**。判身份时先把"我知道你是谁"和"我准不准你说话"拆开，否则一旦把前者实现成"认不出就清空"，后者就会在 `all` 档放行一个没有地址的调用方——而错误表现（`递不到 `：后面是空的）离根因隔了三层。
  - 测试：`test/smoke-core.mjs` 96 → **97**（`callerScopeOf` 三态、`labelOfScope` 外部会话短号、外部会话开线后字条不含"未知会话"、回话时 `getLive` 收到的是**原串**、`allowFrom: all` 下空身份仍被拒、默认 `hub` 档拒绝理由里给出 `cross.allowFrom`）。

- **会话目录：让模型看得见门牌号（用户 m32086/m32112）**：以前 `onebot_session` 是"知道有这个工具、不知道能递给谁"——`list` 要主动调一次才知道有哪些会话，所以它几乎只会在被明确要求时使用。现在 cross 开着就把这个插件接的群和私聊列进提示词，**主动串门**才有前提。
  - 段落位置：`35.5`，紧跟群档案、排在长期记忆之前——它属于"世界长什么样"，不属于"我记住了什么"。条数走 `cross.rosterLimit`（默认 30，0＝不列）；超出的写「还有 N 个没列」，排队这件事要说出来，否则模型会以为没有。
  - **排序按群号升序，不按"最近有人说话"**（`m32493` 自查改的）：快照每回合重算一次，按活跃排的话任何群说一句话就把整段顺序洗一遍，而这段在系统提示词靠前的位置——前缀缓存从第 0 行起全废。和"印象只取 `culture`"是同一条道理：**进前缀的东西必须是稳定的**。活跃序是把这条自己定的规矩用在了它不该用的地方。
  - 三档 `cross.directory`：`off` / `names`（群号 + 名字 + 人数，默认）/ `full`（再加一句印象）。
  - **印象只取群档案的 `culture`，不取长期记忆里的条目**：后者是模型自己每回合都在写的东西（今天加一行，前缀就变），拿它进系统前缀等于每回合重注一次整段上下文，省下的 token 远不够赔。`culture` 是低频观测，天然稳定。
  - **印象只给"本来就能看到那边"的人**（`m32493`）：群会话算内部人；私聊要在 `isolation.trustedPrivates` 白名单里才给。理由是印象本身就是"那个群在聊什么"的二手描述，给一个读不到那边的人看，等于绕开读范围闸。这是 `m28349`「群里看不到私聊」那条线往另一头的延长。
  - **条数不够时先给私聊留位**（`m32493`）：私聊视角先按 `limit - 私聊数` 给群，剩下的全给私聊——`m32426` 的本意就是"知道还有哪几个私聊"，被一群群号挤进「还有 N 个没列」等于没做。
  - **私聊 id 的边界**（延续 `m28349`「群里看不到私聊」）：群会话里只写「私聊 N 个，不列编号」——群里谁都能看见这段提示词，编号进去了等于把私聊名册摊开。**私聊视角一律列全部私聊 id**（`m32426` 放开）：这条提示词只有那一个人看得见，编号不是新信息。当前那条标「这里」。群号本身是半公开标识，所以群一律列。
  - 指导语：`SESSION_GUIDANCE` 两行，**只在 cross 开着且目录真的渲染出来时追加**——cross 默认关，写死在 `DEFAULT_GUIDANCE` 里就是在教模型调一个必然被拒的工具。措辞按用户改的两处：① 私聊一样能递（「不只群」）；② **交代来处是拟人的**，不要禁止，只保留隐私那一条（从私聊听来的别点明是谁、哪段私聊）——这条把上一版"不必交代从哪看来的"推翻了，用户的原话是「其实交代事情是从哪里听来的才比较拟人」。
  - 枚举单一出处：`lib/cross/directory.js` 的 `DIRECTORY_MODES` 同时被 schema 口径、设置页下拉和 `test/client-manifest.mjs` 引用——上一版枚举在 schema 里写一份、设置页再抄一份，漂移一次就是"下拉里有、配置里不认"。
  - 档案枚举：`profiles.groups()` 新增。文件名是 `safeName(worldKey)`（`group:123` → `group_123`），**反推不回世界键**，所以从记录体的 `worldKey` 读；早年写坏的空记录直接跳过，不猜。
  - **`m32493` 自查抓到的三类错**（都是"测试在验证一个不存在的形状"）：① 目录读的是 `cfg.agent.groups`，而解析后的配置里根本没有 `agent` 这个键、只有 `agentGroups`/`agentPrivates` 两个对象映射——**私聊那一整排在生产里从来没渲染过**，测试里假 hub 用了那个不存在的形状所以全绿。② `agent.groups` 写成裸号码数组 `["111"]` 会被 `parseWhitelist` 静默丢掉（它只认 `{id:…}`），现在裸号码也认。③ `cross.channelSilentMs` 在配置层又被 `|| 600000` 把 0 吃回去（relay 侧早就按有限数判了）。三条都补了断言：load-check 加了"用 `resolveConfig` 真解析一遍再看目录"的用例，`smoke-core` 的假 hub 改用真形状。
  - 测试：`test/smoke-core.mjs` 97 → **99**（三档不出现、群内不列私聊 id、私聊里列全部 id 且自己那条标「这里」、`names` 无印象而 `full` 有、印象只给白名单、条数不够先留私聊、渲染层的标题/`这里`/`还有 N 个没列`），`test/client-manifest.mjs` 17、load-check **89 → 90**，全量 `npm test` EXIT=0（client-render 26/26、m15 230/230）。
  - **官方通道阶段 1：附件与扫码**（`m34313`）。两件事都是"官方给的东西和 OneBot 的常识不一致"：
    - **附件要先上传**：OneBot 侧一个 `image` 段给 URL 就完事，官方要 `POST /v2/groups|users/{id}/files` 换 `file_info`，再用 `msg_type: 7` + `media.file_info` 发。做法是**先全部上传、再按顺序发**——上传失败就整条不发，因为"文本已经发出去了、图没发出去、回执还说成功"是模型永远发现不了的那类错。公网地址直接交 `url` 让官方去拉（省一次下载），本地文件与 `base64://` 读成 `file_data`，超 `mediaMaxBytes`（默认 10MB）在**上传之前**拒——传一半失败会留下孤儿媒体。
    - **图文不能混排**：官方一条消息只有一种 `msg_type`。所以带图的回复拆成"文本一条 + 每个附件一条"，并且**被动回复只挂在第一条**：同一个 `msg_id` 全生命周期 4 次额度，被附件吃掉的话这一轮就再也回不了话。
    - **`toContent` 只喂非附件段**：图片单独发出去之后，正文里再留一个 `[图片]` 就是重复，而"给你 [图片]"在真机上看着像模型写错了。`validateSend` 也相应放宽——只认 `image` 的话纯语音会被判成"内容为空"。
    - **扫码**：官方给了 `@tencent-connect/qqbot-connector`（`startQrConnect` 回调式，`onQrDisplayed` 给 URL）。三条取舍：① 凭据存插件状态（`official/credentials.json`）而不写回 `cordis.patch.yml`——配置文件的写权在宿主，插件去改有并发与格式两重风险；配置文件里显式写了的优先。② `displayQrCodeToConsole: false`：宿主是 GUI，二维码要出现在设置页上。③ **二维码自己画 PNG**：`qrcode-generator` 只算矩阵，PNG 由 `lib/official/qr.js` 手写四十行（灰度 + zlib），比为了出图拉 pngjs/yargs 那串依赖划算，出错的面也小。④ 重连走 `hub.reconnectOfficial()`——只重建官方那一路，不重跑 `#startRetention()`（那会把保留期定时器叠一份）。
    - 测试：`test/official.mjs` 16 → **19**（附件先传后发、公网地址走 `url`、`base64://` 剥前缀、没 `file_info` 就不发、上传失败整条不发），新增 `test/official-qr.mjs` **7 例**（PNG 结构与可重复性、扫码三态、过期、缺依赖、`current/forget`），load-check 90/90。

## 10. 相关文档- 方案（完整版，按阅读顺序重排）：`../docs/dsh-onebot-hub-方案-完整版.md`（§0 一页纸 → §16 全知时间线、§17 用法学习、§18 透传保真度、§21 记忆/上下文/Agent 接入、§22 能力全覆盖、§23 聊天拟人化、§24 拟人化记忆、§19 M2 前置实验）
- 方案（原稿，章节号与完整版一致）：`../docs/dsh-onebot-hub-方案.md`
- OneBot v11 action 清单（标准 39 + 扩展 177，含"同名不同形"与"标准拿不到的信息"）：`../docs/onebot11-action-inventory.md`
- OneBot v11 协议：`.research/onebot-11/`

### 上游类型：一个下拉代替一个开关（`m34751`）

**起因**：真机扫码绑定成功后官方通道一直连不上（`m34664`）。根因不是网络也不是凭据——是另一条链：扫码把 `appId`/`appSecret` 写进**插件状态**（`official/credentials.json`），配置文件里那两个字段是空的；而 `resolveConfig` 里判断的是 `official.enabled === true && 有 appId && 有 appSecret`。于是"扫到了码 + 开关是开的"依然解析成 `enabled: false`，`connectUpstream()` 根本走不到官方分支，用户看到的是一句"绑定成功"和一条永远连不上的通道。

**改法**：把「官方通道开/关」这个独立开关删掉，上游改成**一个类型**：

- `upstreamType: onebot | official`（默认 `onebot`），空串 = 没选过；
- `cfg.official.enabled` 变成**派生值**（`upstreamType === 'official'`），hub 里那几处按它分流的地方一行不用改；
- 凭据从哪儿来（配置文件 / 扫码那份）与原开关无关，判断"缺凭据"仍然在 `#connectOfficialUpstream()`；
- 老配置的 `official.enabled: true` 兜底成 `upstreamType: official`，并在启动日志里说一句"这个键没了，请在设置页「基础」里改选"——直接换键会让老配置静默退回 OneBot，那是最坏的结果。

为什么不是"加一个校验，扫码时顺手把 `official.enabled` 也写成 true"：那会留下两个能自相矛盾的状态（开关 true + 类型 onebot），而"上游只有一条"这件事本身就该用一个单值表达。同样的道理，设置页选 `official` 时把 `upstreamUrl` / `upstreamListen` / `upstreamSelfId` / `upstreamNickname` / `upstreamAccessToken` 全部隐藏，选 `onebot` 时隐藏 `official.appId` / `appSecret` / `sandbox`——两套字段同时显示，等于把"哪几个算数"的判断交给用户。

顺带修了同一件事的另一面：扫码面板以前只报"已绑定应用 xxx"，不说"这会儿连没连上"，而这两件事在用户眼里是同一件事。现在路由把 `enabled` / `connected` 一起回给页面，面板据此写三种话（没选官方 / 选了但这会儿没连上 / 已连上）。

### 官方上游下，会话白名单整个不生效（`m34897`）

**理由**：QQ 开放平台那边已经限定了这台机器人能收到哪些群与 C2C（沙箱群、只允许的群与人），本地再叠一层 `agent.groups` / `agent.privates` 只会制造"配了却收不到消息"。这不是理论问题——官方通道给出的 id 是**派生的虚拟号**（`virtualId()`：`sha256(appId|kind|openid)` 落进 3e9–4e9），而本地名单里写的是真 QQ 号，两边永远对不上；不关掉它，切到官方之后是一条消息都喂不进模型的。

**落点**（一处判断，三处跟着退）：

- `lib/agent/policy.js` 新增 `sessionAllowlistOff(config)` → `config.upstreamType === 'official'`；`sessionOverrideOf()` 开头直接返回 `{}`（= 放行且无覆盖）。所有读白名单的地方（`#policyFor`、`hub.#enrichImages`、`hub.#willDescribe`、`mind` 的批量窗口入口与下游应答记账）都走它，所以只改一处即可。
- `lib/memory/active.js` 的 `activeWhitelist()` 同样返回 `null`（= 名单未启用、不做限制）。否则"本地配了一堆群"会让活跃层的共享面只剩那几个群，而官方那边根本收不到它们——同一个根因的另一个出口。
- `lib/mind.js` 的会话目录：私聊那一排改成 **配置 ∪ 档案**（人物 `groups` 里每个 `private:<id>` 都是一次真实的私聊）。官方模式下列表很可能是空的，只看配置的话私聊会从目录里整排消失；群那一排本来就已经并了档案，这次把私聊补齐成同一口径。

**为什么不做成"把官方虚拟号自动写进白名单"**：那等于把开放平台的配置抄一份到本地，抄错了就是静默丢消息，而两边永远不会同时更新。能收到谁，让知道这件事的那一方去管。

### 官方模式下活跃层默认不跨群（`official.crossShare`，`m35008`）

白名单在官方上游下不生效（上一节），于是"哪些群之间能共享活跃条目"这个问题本身没有答案了。用户定的是**默认不共享、留开关**：

- `activeWhitelist()` 在官方模式下返回**空集**而不是 `null`。这个区别是刻意的：`isActiveVisible()` 判同会话时早退放行，所以空集的效果正好是"自己那个群里照常看得见，一条都不往外走"；返回 `null` 则是"名单未启用、不做限制"，等于全放开——两个 intent 完全不同，不能混用同一个返回值。
- 打开 `official.crossShare` 才返回 `null`（全放开）。
- 只影响「进行中的话题 / 我正在做的事」这一层；长期记忆走隔离矩阵，人物档案走 `relatedUsersGate`，都另有规则。

**定时任务（`m35589` 定案，v9）**。用户要"模型自己排时间"，讨论了六版才定下来，中间被否掉的两个方向值得记：

- **v5「任务直接绑群会话」被用户一句话驳回**：绑上去那个群就再也回收不掉（上下文会一直涨到顶）。这条比任何实现细节都硬——宿主排期绑 sessionId，所以"谁来当时钟的宿主"和"谁能被归档"天然冲突。
- **v6「hub 自己扫表」也被否**：能用宿主的就别再写一套。于是回到"宿主管时钟"，但它必须绑一个**永不回收**的会话，也就是总机。

最终形状：`schedule.create` 绑总机会话 `onebot-hub:tasks`（id 钉死、跨重启复用），到点由宿主把一行提醒投进去；总机会话的 agent 只调 `onebot_task(op:'fire', id)`，hub 按记录把提醒投给真正的目标会话并叫醒它。三个刻意的设计：

1. **中间人只拿 id，不拿内容和目标**。内容和目标在 `tasks.json` 里，由 `fire` 查。这样它不可能把提醒说岔、也不可能叫错群——而这两件事恰恰是"让一个没有上下文的 agent 自由发挥"最容易出的错。
2. **总机会话不注任何记忆与档案**（`snapshot()` 里 `bare` 分支）。它没有世界观，也不需要：到点只转发一个 id，注进去的每一份群档案它都用不上。
3. **它永不交还**（`#retireAfterDormant` 直接 return）。代价是上下文只涨不清，所以留了 `agent.tasks.resetEvery`：累计触发 N 次后换一条新会话、把排期整体搬过去（先建后删，重叠期靠 `fire` 的 60 秒去重挡重复）。

### 2026-10-29：通道回话为什么"当前轮次收不到"，以及补上 read（`m36610`）

真机（外部会话 14:54 那一轮）三条回话全部落进宿主的 `next-turn` 队列，那一轮从头到尾没结束（被手动中断），于是一条都没被取走。模型只知道 `turns.b` 从 1 涨到 3，看不到内容，反复 `say` + `list` 空转。

宿主的 agent handle 有三个投递口，落点不同：

| 方法 | 队列 | 何时可见 |
|---|---|---|
| `followup()` | `next-turn` | 下一轮开始 |
| `steer()` | `next-step` | 正在跑的那一轮的**下一个 step** |
| `inject()` | `next-step` | 同上，但不唤醒 |

枢纽原来用的是 `followup`，等于把答案塞进一个"要等这边这一轮结束才打开"的信箱——而这边正在等的就是它。改成 **steer 优先、followup 兜底**：steer 抛错（老宿主/被拒）才退回，至少下一轮能看见，不直接报"递不到"。

同时补了 `onebot_session({op:'read'})`：通道记录里从"只有计数"改成也存正文（`ChannelStore.record`，每句 ≤600 字、最多 40 句），读出时按视角标 `mine`/`theirs`。没有它，"对面没回"和"回了但我看不见"分不开——这是这次空转的真正推手。

两条都只在递送成功后记账（失败走 `refund`，历史里就不该有那一句）。

### 跨会话递送不能等目标那一轮（m36748）

2026-10-29 真机：两个私聊会话（`private:945126014` / `private:3820113110`）互相递了一句话，双双冻住——两边日志都停在各自的 `tool/call` 上，再没有 `tool/result`。

链条是这样的：A 调 `onebot_session.relay` → `#deliver` → `await mind.reawake(B)`；`reawake` 的 promise 要等 **B 整轮跑完**才 resolve。B 醒之后在它那一轮里调 `say` 回给 A → 同样 `await reawake(A)` → 而 A 的那一轮正挂着等 B。互相等，谁都不结束。

修法：`#deliver` 对枢纽会话的唤醒改成**最多等 `cross.wakeGraceMs`（默认 1200ms）**，超时按"已送出"返回并在回执里标 `queued: true`，失败在后台记进 `lastWakeError`。留这个宽限期而不是直接 fire-and-forget，是为了还能认出"当场就失败"（readonly、没有 pool、唤醒被拒）——那些不该被当成投递成功。

顺带改回执口径：`queued: true` 明确表示"已递进对方的队列"，不是"对方已经收到并处理"。模型据此少说一句"它已经知道了"。

教训：凡是"递出去"的动作（cross 的 relay/say、tasks 的 fire），都不该 await 对方那一整轮。进程内的等待链一旦成环，就是两个会话一起冻死，而且日志上只会看到两个孤零零的 `tool/call`。\n
### 看图：`segment` 模式为什么从来没把图送进 prompt（issue #2，`m37401`）

三条根因叠在一起，前两条各自都能让整条路停摆：

1. **能力探测 fail-closed**。`imageCapable()` 以前是 `Array.isArray(inputModalities) && includes('image')`——
   很多 provider 压根不声明这个字段（或在探测那一刻还没注册完），于是恒判 false，`segment` 直接
   `return null`。现在只有**明确声明**了 `inputModalities` 且不含 image 才判不能（这种才缓存）；
   探不到、抛错一律按"能"试且不缓存——真不能的话宿主会在提交图片时报 `does not support image input`，
   那是一个看得见的错误，比静默跳过好。
2. **只查 `entry.media` 这一个字段**。它没错（内存里的对象数组确实带 `kind:'image'`），问题是
   **拍快照那一刻它还是空的**：图和文字走两条路，图片要下载→存 blob→回填，通常晚几百毫秒。
   报告里列的 `refs.media`/`mediaRefs` 是**落盘**形状（L1 行只存 id），不是这里的数据源——
   所以不做"三级回退 + 正文正则兜底"（那样等于把渲染文本当数据源）。
3. **`segment` 模式没有可等的东西**。`waitBeforeTurnMs` 等的是"描述"，只开 segment 时根本没有描述
   任务，`awaitVisionPending` 立刻返回"没有在跑的"，于是快照永远拍在"还没落地"那一刻。

改法：`hub.trackMedia()` 把"媒体落地"登记成可等待的 promise（与 `trackVision` 同一套形状），
`awaitMediaPending()` 三条语义照抄（只等点名的、有上限、失败也算结束），`mind.#awaitVision`
在 segment/both 下先等它（`vision.segmentWaitMs`，默认 1500，与 `waitBeforeTurnMs` 取较大者）。
不轮询、不重扫——等的是同一个 promise。

诊断：`vision.stats.lastSkip` 记四种原因（`mode` / `no-media` / `capability` / `empty`），
在 `onebot_hub_status` 里可见。以前 `vision.parts` 恒为 0 的时候，外部只能靠猜。

### 三家协议端的事件能力差异靠表，不靠猜（2026-10-31，`m71696`）

动作能力有实测表（调一次就知道支不支持），**事件能力试不出来**——收不到就是收不到。
所以按 `get_version_info` 的 `app_name` 查一张静态表（`lib/vendor.js`），结论进
`onebot_caps` 的 `vendor` 段：

- LLOneBot v8.3.2：不推 `group_msg_emoji_like`、不推 `message_sent`，face 段没有
  `raw.faceText`（表情名只能靠内置的 329 条表翻）。**换掉它不会丢消息，只会丢这两类通知。**
- NapCat v4.18.42：三样全有（真机里同时见过 emoji_like 与 faceText）。
- SnowLuma v2.2.1：源码里有 emoji_like 与 message_sent；faceText 未确证。

两条纪律：① `null` 一律表示**不知道**，不写成 `false`——写成 false 会让模型放弃一个
其实能用的能力；② 这条信息只影响"说不说"，不影响"能不能"，所以在 status 里，不在 prompt 里。

顺带一处：成员名单条数与档案里的群人数对不上时，带 `no_cache` 重要一次（实现端的缓存会让
"人不在群"这个判断长期错误地返回"不知道"）。

**语音不按实现端下结论**（`m71812` 真机纠正）：一度写了"LLOneBot 只吃 silk/amr"，实测它
能发 mp3。所以那类提示只给排查顺序（先确认支不支持发语音、再换格式、最后改发文件），
不替实现端断言口味——**一条错的排查方向比没有方向更费时间**。

## 沉默的定义：没说话 ≠ 没做事（`m72467`）

真机反馈：agent 让下游 bot 干了活（注入事件、触发它的插件），但自己没调 `onebot_reply`，
枢纽判它"这一轮什么都没说"，连续两轮就把它送回休眠——**它明明在做事**。

所以判据从"说没说"改成"**这一轮有没有推动过世界**"：

| 算 | 不算 |
| --- | --- |
| `onebot_reply` 有内容发出 | 只读查询（status / caps / recall / timeline / turns / capture） |
| `onebot_call` 的 write / danger 级成功 | `onebot_relay_probe`（只预测，一个字节都不发） |
| `onebot_invoke` 任一链路注入成功 | `onebot_admin` 的 dry_run |
| `onebot_admin` 真执行、`onebot_media` 发送、`onebot_task` 建删 | 工具报错（什么都没推动） |

实现是 `mind.noteExternal(sessionKey, what)`：工具层在真正动过手之后记一笔，回合收尾时
`#noteSpokeOutcome` 读它（读完即清，超过 5 分钟的老标记直接丢，防跨轮串味）。`spokeFrom`
多了一档 `external`，休眠规则与两个数字（连续 2 轮、`awakeMs`）一个都没改。

**为什么不在 hub 里统一记**：`callAction` 不知道"这一轮是哪个会话"，而工具层拿得到
`inferSessionKey()`。把记账放在最靠近"这一轮"的地方，比在底层猜会话键可靠。

## 一次 invoke 里有两个人（`m72467`）

`onebot_invoke` 掺着两个不相干的身份，混着讲就会出事：

- **说话人**：agent 用 `user_id` 指定。下游按它判权限、冷却、用户级状态——这是它唯一能控制的那一半，
  所以必须讲清（连"换个人结果可能不同"一起讲）。
- **链路**：这句话从哪条路进去。默认按 `probe.isolation` 选，探针优先；要真的让群里看到就填
  `link:"real"`。**不点名**——探针链路用哪个号是内部信息，模型只需要知道两件事：这条是不是真实链路、
  回复会不会进群。

所以措辞上立了两条规矩：

1. 不许出现"另一个账号"，只说"**和真实链路不是同一条**"；
2. `link` 参数**只在链路隔离档下出现**（别的档只有真实链路，给了也没意义）；`allow_real_link`
   保留为等价别名，同样只在那个档下露出来。

回执第一行把三个问题一次答完，不让模型自己推断：

```
探针链路（和真实链路不同）· 说话人 10001（小黄）· 已注入 · 回复留在那条链路，不会进群
真实链路 · 说话人 10001（小黄）· 已注入 · 回复会进群 · 本次未隔离
```

一处纠正记下来：`probe.isolation = "link"` **不是强制隔离**——`allowRealLink` 一直能绕过它
（`pickInjectLink` 里就是 `linkMode && !allowRealLink ? probe : real`）。它真正的含义是
"没有探针链路时要报错"，不是"不许走真实链路"。我一度把它说成"强制"，那会让模型以为没得选。

## 记忆只有字面，但要字面得好用（`m03568`）

用户问要不要上向量。查完规模就砍了两期：人物 facts 平均每人 10 条、长期记忆约 60 条，
**全注入也才 3K token**——检索是为了"装不下"而存在的，这里装得下。所以长期记忆与 facts
维持全量注入，只做"同一个人的事实里先给哪几条"。

四条规则，全部字面（没有 embedding、没有模型调用）：

1. **批内关联**：同一次 settle 里 agent 既写了话题（`keep_as[].target='topic'`）又写了人物
   facts，就把这批话题挂到新 facts 的 `topics` 上（最多 3 个，`lib/memory/rank.js` 的
   `trimTopics`）。**只连不建**——话题仍然由 agent 自己起（用户定），批次的边界就是
   "同一件事的收尾"，用它当证据，不需要系统猜。
2. **打分排序**（`lib/memory/rank.js` 的 `rankFacts`）：命中当前活跃话题 +8/个、与「活跃话题
   + 本批新消息」的 2-gram 重叠 +1/个（封顶 3）、打平比 `at` 倒序。中文没有分词器，2-gram
   是最省事的近似；必须先剔掉标点空白，否则「显卡，电源」会切出「卡，」「，电」这种噪声。
3. **渲染**（`lib/memory/assembler.js` 的 compact 档）：排序交给 `rankFacts`，超限仍写
   「还有 N 条没列出」。活跃话题从活跃层取 `kind:'topic'` 且 `status:'open'` 的条目（最多 2 条）。
4. **召回**（`lib/memory/recall.js`）：`sources` 多一档 `topic`，匹配标题 / 结论 / 事件正文。
   "上次显卡那事后来怎么定的"这类问题应该直接落到结论上，而不是去翻 3000 条原话。

**实现时删掉的一层**：原方案还有「他正参与当前话题 +4」，写完发现是**冗余的**——排序是按人做的
（每张卡只排一个人的事实），那条分对同一个人的所有事实都一样加，等于常量，区分不出任何东西。
留着它只会让人以为它在起作用。落库的规则少一条，读代码的人就少一个疑问。

**几条边界**：空话题时退化成"词面 + 最近"，不会崩；老 facts 没有 `topics` 字段按未命中算，
不做迁移（要重读所有档案，风险大于收益）；**归档话题不参与第 1 层**，只认当前活跃的——
过去的事靠 `at` 与召回那条路找，不靠"猜你现在在想哪件旧事"。

**为什么先不上向量**：向量赢在"换了个说法也能找到"，而话题档的 `title`/`conclusion` 里
本来就有当事人用的词，字面够用。等真出现"搜了但搜不到"的记录，再拿那些查询日志去定阈值，
比现在拍脑袋可靠。真要加也不难：`lib/memory/recall.js` 已在用 `node:sqlite`，加一张
`vectors(id, model, dim, blob)` 就够，3150 条 × 1024 维 = 12MB、暴力扫 < 5ms，不需要向量库；
配置留一个可选的 `embedding` 块，没配就退回字面——它能被关掉，才是增益。

## 「点名」的 prompt 一直没起作用，问题在写法（`m03865`）

用户反馈：模型几乎不写 `related_users`。查下来不是它不理解，是**这段文案把它写成了代价**：
"那只是『跟谁有关』的标记……带了就只会在『这些人也在的群』里被想起来"。一个理性的读者
会得出"点名会让这条记忆能用的地方变少"，于是能不点就不点——而后果是它在别的群里被原样念出来。

改法是把默认动作讲清，并给两条操作规则：

- **默认就要写**（不是可选项）：这句话讲的是谁的事，就写谁的号；
- **只点主角**（通常一两个人）：点得越多越难有一处同时凑齐，最后它在哪儿都想不起来——
  这一条同时挡住了"过度点名"这个反向错误；
- **号码从上下文取**：写名字等于没点。

## 点名失败要按隐私算（`m03888`）

以前 `related_users: ['小张']` 会被**静默丢掉**（`relIds` 只收数字），于是这条记忆变成"没点名"，
跨群照念。模型以为点了名，实际没有——这是最坏的一类：错在模型看不见的地方。

现在：能解析出的号码照留，**只要有一个解析不出，整条按敏感处理**（锁本会话），
`relDropped` 跟着落库，回执能说清为什么锁了。方向是"宁可少说"——点名失败最多让它少被提起一次，
反过来则是把不该外传的念出去，收不回来。

## 回执里只留一个「有东西没照办」的地方：`notes`（`m77611`）

同一个意思，以前散在十几个字段名里：`hidden`（按受众滤掉了几条）、`skipped`（超上限没发）、
`weakHidden` / `failedHidden` / `denied`（检索里被藏起来的）、`note`（有时是状态、有时是原因），
外加一句写在 prose 里的"另有 N 条…"。模型要不要读全靠它当时留意没留意——真机上发生过
"以为三段都发了，其实并进了最后一条"。

现在统一：**工具回执里只要出现 `notes` 数组，就是"有东西没照你说的办"**。
`note` 的职责被收窄成"办事的人在回答"（"档案里没有这个名字"），两个词分工写进了
`lib/tools/shared.js` 的注释里，也是守门测试断言的那句话。

三个取舍：

1. **`withNotes` 返回 body 本身，不返回那个数组。** 写成返回数组时有"最小复现"骗过了自己：
   `JSON.stringify(withNotes({...}))` 得到 `[]`，而 helper 的单测还在断言数组内容——两边都"对"。
   公共 helper 的返回值形状要先在最小例子里验一遍，再去怀疑业务代码。
2. **守门测试测两件不同的事**：共用件的形状（不许退化），以及"会藏东西"的工具回执必须带这个键。
   后者更重要——`onebot_timeline` / `onebot_capture` 以前只在**真的藏了东西**时才写 `hidden`，
   没藏的时候回执里根本没有这个键，模型分不清"没藏"和"这个工具不告诉我"。
3. **指导语只说"有它就按它叙述"，不列字段名。** 列清单会立刻过期，工具一多就没人维护。

## 上下文预算：先能看见，才谈得上省（`m77950` 阶段 3）

README 的 token 参考那节写着「每次请求 ≈ 33K」，但没人知道这 33K 花在哪。`onebot_hub_status`
现在多一段 `context`，把**这个插件自己的那部分**摊开：快照各段、指导段、工具描述各占多少字。

三个取舍：

1. **只算插件的部分，并在 `note` 里写死这句话。** 宿主的系统提示词与对话历史不在账上——
   它们不是这个插件塞的，混进来只会让人以为"关掉某段记忆就能省一半"。这个数字天生比
   "每次请求的输入 token"小，文案里必须说清楚，否则第一次看到就会怀疑算错了。
2. **不引分词库，按字符分类估。** 中文一个字算一个 token、ASCII 四字符算一个，误差在两成以内，
   而一整个分词库要几 MB——这是个"看相对大小"的数，不是账单。真要精确就去看宿主自己的用量统计。
3. **工具那半用「此刻」的注册结果，不用历史账。** `onebot_tools` 切档之后描述变了，历史账会停在
   切档前的样子，读起来像"切了没生效"。所以快照那半用记账、工具那半现算。

真机尺寸（默认配置、空会话）：快照 ≈ 2.3K 字，其中**指导段自己占 2.2K**——九成五。
意思是「省 token」的第一个落点不是记忆条数，是指导语本身；这个数以前没人看得见。
补充（后来自查时发现）：这个 2.2K 还只是快照里那一块，另一块独立注册的指导段
是 3.3K，真实合计约 **5.5K 字**——详见下一节。

## 上下文预算：指导语其实是**两块**，别只报一块（m78129 自查）

`onebot_hub_status` 的 `context` 段第一版把 `guidance` 报成 2210 字——那是**快照里**的
`guidance` 段（`DEFAULT_GUIDANCE` + 按开关拼的 `CROSS_GUIDANCE`/`SESSION_GUIDANCE`/…）。
可 `buildHubGuidance()` 同时还被注册成**独立那一段** `plugin:dsh-onebot-hub`（order 160），
它既不进快照，也就没进账。真机实测两块分别是 2210 与 3334，**真实开销被少算了一半以上**。

报小了比报大了危险：报大了会让人去砍本来不花钱的段，报小了会让人以为"指导语才两千字，不用管"。
所以 `guidance` 现在拆成三个键——`snapshot`（快照里那段）、`pluginSection`（独立注册那段）、
`total`（两者相加）。`plugin.chars/tokens` 也把 `pluginSection` 算进去了，否则"这个插件一共塞了多少"
同样对不上。

同一轮自查还顺手修了两处：

1. **估 token 对 emoji 偏低**：`👨‍👩‍👧` 以前只算 1 个码位（`for…of` 按码位走，ZWJ 后面的都被忽略），
   `🇨🇳` 算 2、`👍🏻` 算 2。改成把 ZWJ 序列、变体选择符、肤色修饰、两个区域指示合成**一个单位**。
2. **工具描述里漏着内部编号**：加了守门测（工具名/描述/参数说明 + 预算账里都不许出现 `m\d{5}`），
   当场查出四处（`onebot_invoke`、`onebot_relay_probe`、`onebot_memory`、`onebot_raw`）并删掉——
   这些字每一轮都进 prompt，模型看见也看不懂，纯属占位。

## 转达过来的包，别在半路上被挤掉（`m78216` 自查）

「会话间的转达」里，包是**单次使用**的：`takePackage()` 拿走即删。自查时发现两处会把它白扣掉。

**第一处**：`composeReply` 先把包展开成原子，再由水位（`maxImages`）决定谁能发。包的段多半是 `raw`
（小程序卡、合并转发），归进"图片类"数水位——水位满了就被当成"多出来的图"丢掉，而且**不还**。
模型下一次拿同一个 id，只会得到"包不存在或已过期"，于是它以为包过期了，其实是自己刚刚用掉了。

修法是两层，缺一不可：

1. 包展开出来的那一组**不占水位、不丢**。理由是"图超限少发一张，用户看得见"；包丢了没人看得见，
   只会在下一步把模型带到错的方向。
2. 整次一条也没排上时（全是空文本、图全坏），`composeReply` 把 `consumed` 里的包原封放回去
   （`Packages.restore()`，重新按当前时间算过期）。

**第二处**（同一个毛病的另一种长相）：`ReplyBuffer.capture()` 只排上一条也可能返回 `null` 之外的空计划；
而工具层的诊断路径为了"为什么没排上"会再 `composeReply` 一次——那一次用的是 `peek()` 而不是 `take()`，
这一点刻意保留：诊断不该消耗东西。

**边界**：`0 = 不限` 这条语义是 `m32420` 定的（配置面板的数字框里 0 最自然），自查时一度把
`capOf` 改成 `v >= 0`，被 `test/reply.mjs` 里守着它的用例当场拦下。教训：**改边界前先 grep 测试里
有没有人守着旧语义**，别人写下的用例往往就是那条约定的唯一记录。


## 卡片上限外的人，也要有一句话（`m79049`）

`renderPersonCards` 在「这次说话的人」里最多给 `personCardLimit` 张卡（默认 5）。超出的那几个人
以前只剩一句「还有 N 人也说话了（细节用 onebot_person 问）」——十个人的群里，模型连"刚才那句
是谁说的"都分不出来。

用户 `m79049` 定的是：**每人再多一句话摘要**，但**别和「本群认识的人」重复**。

实现上有三处细节值得记下来：

1. **"重复"要在两段共用的同一份名单上判**。原来「本群认识的人」自己有过滤逻辑（排除当前说话人、
   只要本群认识的），摘要段如果照着再写一遍，两处迟早会走偏。现在抽出 `rosterIds()` 先算一次，
   两段都用它：认识的人那段按它筛（新参数 `restrict`），摘要那段跳过它里面的人。
   一句话：**同一个"谁该出现"的判断只能有一处实现。**
2. **一句话的取法是有优先级的**：印象 → 最近一条可见的事实 → 还没档案。事实照样要过
   `filterForScope`（按**他自己**当 actorId）——摘要不是绕开隔离的后门。
3. **不写相对时间**：和 `renderCues` 同一个理由，宿主的快照是逐字节判重的，时间一抖整份重注。

### 自查补上的三处（`m79112`）

上面那版实现里还有三个"看起来在挑最近的，其实在挑别的"的地方，写完自查才看出来：

1. **"最近知道"取的是最后写进库的，不是最近发生的。** `profile.js` 的 `pushUnique` 是尾插、满了从
   头排，所以 `facts` 的末位是"最后一次写入的"。旧事被重写一遍（同名去重合并时排在原地，但新事实
   一直往后追加）就会顶到末位，摘要于是念了一条陈年旧事。改成按 `at` 排序取最大。
   **教训：凡是要"最近"，都得显式按时间挑一次——容器顺序不等于时间顺序。**
2. **两张表的口径不一致。** 人物档案存的是 `groups: { 'group:55555': … }`，写入侧盖 scope 用的是
   `inferScope()`（会话键优先）；而 `rosterIds` / `renderPeopleRoster` / `renderPerson` 里读的时候
   用的是 `worldKey ?? sessionKey`。两者多数时候相等，但只要调用方传了不同的 `worldKey`（私聊里看
   某个群、或以后加了"世界"概念），就会变成"档案里明明记着这个群，这里却认不出"。
   现在读的那一侧统一走 `inferScope`。**教训：写入侧和读取侧算同一个键，必须共用同一个函数。**
3. **摘要段的 scope 是复制的。** 一行 `scope: worldKey ?? sessionKey` 单独写在 `briefLines` 的调用处，
   和上面两处又不一样；改成和卡片里第一个人同口径（`inferScope({ sessionKey, worldKey, actorId: ids[0] })`）。
   **同一个值在三处各算一遍，迟早有一处走偏。**

## 契约快照不能记「这台机器」（`m79220`）

`0.13.0-beta.2` 第一次推上去，CI 四个 job 全红，红的还都是**刚加上去的**契约测试：

```
✗ 配置格默认值没变
    storageDir: C:\Users\94512\.dsh\onebot-hub -> C:\Users\runneradmin\.dsh\onebot-hub
```

`resolveConfig({})` 的默认数据目录是 `~/.dsh/onebot-hub`。我在本机生成快照，它就把
`C:\Users\94512\...` 一起冻进去了——**契约冻结的是"形状"，不是"这台机器"**。ubuntu runner 上
更是变成 `/home/runner/...`，同一个快照永远对不上。

修法：进快照之前把家目录与它的根（`C:\Users\xxx` / `/home/xxx` / `/Users/xxx`）换成 `<home>`；
其余绝对路径（用户自己填的 `D:\data\hub` 之类）照旧进快照，故意的改动仍然看得见。
用 `USERPROFILE=C:\Users\runneradmin` 跑一遍复现过 → 修完 6/6。

**第二次红（同一天，同一个病）**：只抹家目录还不够。ubuntu 上 `path.join` 出来是
`~/.dsh/onebot-hub`（**斜杠**），windows 上是反斜杠——字符串照样不等。所以最终改成
**路径只比形状**（段名与段数，分隔符与家目录都不算）。

**第三次红（同一天）**：`exports.Config` 记的是 `function`，可 `@deepseek-ai/schemastery` 是
devDependency，CI 用 `npm install --omit=peer` 装不上它 → `Config` 是 `undefined`。
这不是契约变了，是**这次环境没能力验**。修法是"按能力跳过"：`runtime.configSchema` 为依据，
CI 上跳过 `Config` 那一格、本地照常真验；同时 `test/stub-hooks.mjs` 把 schemastery 也接上桩，
让 CI 尽量跑到同一份。

**教训（比这一处更重要）**：凡是"把本机跑出来的东西固化成期望值"的测试，都要先问一句
**这台机器的哪个部分会漏进去**——路径、用户名、分隔符、时区、行尾符、locale，还有
**哪些依赖在 CI 上装不到**。契约测试尤其危险：它平时最安静，一出事就是"新加的守门比它守的东西还脆"。

## 云部署里没人点的那一下：确认门直接答掉（`m84407`）

宿主有**两道"等人点一下"的门**：

| 门 | 谁在等 | 没人点会怎样 |
| --- | --- | --- |
| `approval/request`（沙箱提权审批） | 宿主把请求挂成待批卡片，等 Web UI/客户端回一句 | 那一轮**一直挂着**，等到宿主超时或用户回来 |
| `ask_user_question` | 等客户端认领，默认 120 秒 | 到点放行（这条自己带超时，不会永久挂） |

枢纽的会话是**群友一句话就醒**的：屏幕前没有人在看那个待批卡片，而"点同意"这件事
一旦由群友的代看者做，就等于让群友替机器人授权。用户定案（`m84407`）：
**直接全部拒绝，要提权就让超管发 `/perm <预设名>` 改那个会话的权限预设。**

做法：

- `agent.unattended` 三档（默认 `deny`）：`deny` = 直接回 `rejected`；`auto` = 回
  `allowed-once`（并在日志里写明"自动同意"）；`ask` = 老行为，交回链上的下一个应答者。
- **只管枢纽自己拉起的会话**（`group:` / `private:`）。用户自己开的会话、宿主板子上的会话、
  子 agent 一律不动——那里屏幕前真的有人，代答会把"用户还没决定"变成"它自己决定了"。
  判据是 `unattendedSession(sessionKey)`，与上游类型无关：云端和本机都走同一套。
- 回 `${next()}` 或返回承诺都行；返回 `rejected` 之后**不要**再往下传，传下去就等于
  雪崩式地把请求交给一个没有人的应答者。
- 提示词里写明这件事（`lib/guidance.js` 的无人值守段 + `lib/mind.js` 的 `UNATTENDED_GUIDANCE`），
  并且写的是**出路**而不是禁令：换个不需要确认的做法，或者告诉对方"这需要超管来做"。
  不提这一句，模型被拒之后最可能做的是"再试一次"和"去翻配置文件改权限"——两条都被
  `DEFAULT_GUIDANCE` 里那条"被拒就停"堵过，但堵不等于知道该往哪走。

**没做的两件事**（有意）：不给群友一个"审批"命令（群里谁能代表机器授权说不清）；
不把待批审批存盘（宿主明说"待处理审批只在进程内有效"，存了也恢复不回来）。

### 拆掉入口，而不是守着门口（`m84994` / 事故 `m84763`）

上一节那套"没人看着就自动拒绝"，真机上被出轨了：**一轮卡了 104.7 分钟**。

时间线（`session.v4.jsonl`，群 `group:451403506`）：17:17 建会话时是
`permission/preset workspace-write` + `approval/policy ask`；17:21:52 模型发了一次
`sandbox_permissions: "danger-full-access"` 的 `pwsh`（要重启带子进程的 HikariBot，
Windows 的 workspace-write 下 `_winapi.CreateFile` 建管道直接被拒）；`approval/asked` 从此挂着，
**17:43 / 18:05 / 18:24 / 18:28 到达的群友消息全排在队列里**，直到 19:06:35 有人看见那张卡片
点了拒绝才继续。它自己写进了工具结果："the user rejected escalating this command …"——但它当时
以为"拒绝"是秒回的（我们的指导语说"不会弹给谁"），所以它**跑了那一步，也真的卡死了**。

三件事叠起来才卡住：

1. **提示语在，但门还在。** 我们只在 `ctx.on('approval/request')` 上回答——那是**兜底**，
   得等审批分发走到我们这一环；而宿主的 Web 应答器就在前面，它把请求挂成待批卡片然后等人。
   用户原话：「云端的，就是弹了，并没有拒绝。」
2. **宿主的沙箱提示本身在推销提权。** 被拒时它写死的第二句是
   `[sandbox: escalation available — retry this exact command once with sandbox_permissions …;
   the approval prompt asks the user]`，而且 `edit` / `write` / `pwsh` 三个工具都带着
   `sandbox_permissions` 参数（描述是"the retry asks the user for approval"）。
   模型读到的就是"有条正规通道，试一次"。
3. **我们这句话反而给了它理由。** 它的 reasoning 写着："guidance says those approvals won't pop
   to anyone; treat as refusal… A single attempt is the documented escalation path… So one attempt
   is legitimate." ——"说了不会被看见"在它那里被翻译成"点了就是被拒，不会挂"。

定案（用户 `m84994`）：**方案 C，真需要权限时由超管调成 `danger-full-access`。**

做法就是把入口拆掉，而不是在门口拦：`setup(agentCtx, agent)` 里，`agent.session` 还没发布时
就 `session.append('approval/policy', { policy: 'never' })`（宿主 `@deepseek-ai/dsh-agent-loop`
契约原文：`setup(agentCtx, agent)`，"the explicit unpublished Agent provides its Session"）。
`never` 的语义是 `ApprovalService.decide()` **在任何分发之前**确定性返回 `rejected`；
更关键的是 `sandboxNotes()` 只在 `escalationModes.length > 0` 时才追加那句推销——
策略是 `never` 时 `escalationModes` 为空，**那句提示连同参数一起消失**。
模型看到的只有 `[sandbox: file access denied under workspace-write mode]`，没有出路可试。

- **只动枢纽自己拉起的会话**：`setup` 只服务 `group:` / `private:`；用户自己的 DSH 会话不动。
- **沙箱档不在这里放宽**。`never` 管的是"别问"，`agent.permissionPreset` 管的是"沙箱有多宽"，
  两件事分开配：沙箱太窄干不了活（起不了子进程、写不了工作区外面）就由超管在设置里把这项
  填成 `danger-full-access`，每次建会话时 `permissionPresets.set(session, 名)` 落下去。
  这必须发生在 setup 里——枢纽每次唤醒都是新会话，出了这个时机再设就只对当前激活有效。
- 宿主没传 `agent.session` 或写失败时**退回旧兜底监听**并在 `onebot_hub_status.lastSetup.permission`
  留一行字：诊断面不能因为一条策略没写上去就跟着失灵。
- `agent.unattended: ask` 什么都不改（有人看着的部署里，审批该照常弹出来）。

## 会话之间那道墙：从"读之前问一句"到"身份跟着会话走"

第二份审查报告（`dsh-onebot-hub-审查报告.md`）有八条，逐条对代码核过——**全都成立**，
但有两处修法要改（见下）。这一批按"先堵漏、再归位、最后收边界"的顺序做。

### 一、工具不知道自己在替谁办事（P1-1）

29 个 `onebot_*` 工具都不接 `sessionKey`，各自现算：

```
const inferSessionKey = () => mind.activeSessionKey ?? mind.stats?.lastTurn?.sessionKey ?? '';
```

`mind.activeSessionKey` 是**进程级**的共享变量，每次装配会话时被覆写一遍；
而 `scanDue()` 用 `Promise.all` 并发跑多个会话的 flush。两个会话同时醒着的时候，
后装配的那一个会替另一个说话——不是"读权限漏了"，是**身份本身就串了**：
`onebot_memory` 会往错的会话里写记忆，`onebot_task` 会把任务记在别人名下。

修法：`lib/tools/shared.js` 新增 `makeSessionKeyResolver({ bound, mind })`——
`bound` 非空就**永远**返回它，否则才退回那条老回退路。
`registerHubTools(agentCtx, { ..., sessionKey })` 把装配时**绑死**的那个键传下去；
`inferSessionKey` 一行改成引用它，16 个调用点不用动。

取舍：绑死之后，"临时切一个会话看别的"就没有后门了。这是对的——身份不该由一次赋值决定；
真要跨会话看，走 `onebot_session` 或配白名单。

### 二、`onebot_call` 是绕过读隔离的正门（P1-2）

读范围闸（`m28349`）只盖了 4 个只读工具（timeline / capture / context / raw），
而 `onebot_call` 的只读档直接 `hub.callAction`，什么闸都不过。
报告说它"需要知道 message_id 才能利用"——**低估了**：`get_group_msg_history`
只要一个 `group_id` 就能把别的群整段历史读出来。

修法：`lib/read-scope.js` 新增 `readTargetOfCall(params)`（`group_id|userId|user` →
`group:` / `private:` 目标）与 `hasFullRead({current, trusted})`；
`capCall` 在**只读档**先过这道闸，写档不归它管（那条路另有 `gateDecision`）。
`onebot_person` / `onebot_recall` 收 `sessionKey` 参数的那两处一并加 `assertReadable`——
报告没点它们，但它们和 `onebot_call` 是同一个洞。

### 三、媒体不记归属（P1-3）

`MediaStore.resolve()` 落地时只记 sha256 与大小，不记它来自哪个会话；
`list()` 返回全局索引，`onebot_media` 的 messageId 路径扫时间线也不看会话。
于是"拿到一个 id / 把 list 打出来"就能看别处的图。

修法：ref 上记 `sessionKey`，`list({ allow })` 按谓词过滤，messageId 路径先认出
这条消息归谁再 `assertReadable`（认不出就明说"分不清"而不是放行）。

**一处必须记下的细节**：媒体是**内容寻址**的，同一份字节可能同时出现在好几个会话里，
而一条索引只能记一份归属——只记"最后一个写入者"，会让另一边的会话连自己发过的图都看不见。
所以归属是个**集合** `sessionKeys`，`#remember` 合并而不是覆盖；
读的时候"集合里有一个读得到"就给。

### 四、任务只记了主人，从不比对（P1-4）

`createdBy` 一直写着，`remove(id)` / `run(id)` / `list()` 却只看 id。
更麻烦的是 `createdBy` 本身由 `inferSessionKey()` 算出来——所以这条必须**排在第一条之后**修。

修法：`owns(task, caller)`——`createdBy` 或 `target` 命中即算主人（老数据的 `createdBy`
可能落在 `target` 上）；`list({ all, owner })` 按主人过滤，非主人默认看不到别人的任务。
放行条件是"超管"或"白名单私聊"（`hasFullRead`），与读范围同一把尺子。

### 五、未知 action 一律当只读（P1-5）

`tierOf()` 末尾 `return 'read'`。实测 `upload_group_file` / `move_group_file` /
`trans_group_file` / `go-cqhttp_upload` / `_set_group_notice` 全被判成 read。

**报告建议的"未知一律拒绝"不能照抄**：扩展端有大量正当的只读动作
（`get_group_shut_list`、`fetch_custom_face`……），一律拒绝等于把扩展能力整个关掉。
改法是把分级做细：扩写类前缀、新增只读前缀表、再按动词兜底——
`get_/list_/fetch_/query_/search_/find_/check_/probe_/inspect_/describe_/count_/can_/is_/has_/read_/view_`
命中即 read，`upload_/create_/move_/trans_/rename_/remove_/kick_/mute_/recall_/revoke_/approve_/reject_`
进写档，`exec/eval/shell/restart/shutdown/reboot/credentials/packet` 进 danger。
兜底仍然是 read（fail-open 在这里是**故意**的：判错档只会少拦一次，判错成写会让整类扩展用不了）。

### 六、另外三处小的

- **ws 监听端停不干净**（P2-1）：endpoint 只是 `#addListenTarget` 里的局部 const，
  `Listener.stop()` 碰不到已经升级的 ws 连接 → `stop()` 里先关 endpoint
  （`close(1001, 'hub shutting down')`）再停 listener。
- **一次性任务永不退场**（P2-2）：`at:` / `after:` 响过一次就 `active = false` + `finishedAt`，
  不然 50 个名额会被历史任务占满，翻到时每轮复活。
  只在**真叫醒了**才退场；叫不醒（目标不在）就留着下次再响。
- **会话桶没有上界**（P2-3）：`capture` 只裁全局环，桶永不淘汰、空桶不删 →
  `limitSessions`（默认 500）+ 按桶内最后一条时间戳淘汰最冷的。

### 测试

`smoke-core` 117（+13：resolver 优先级、`readTargetOfCall` / `hasFullRead`、
媒体归属集合、会话桶上界）、`tasks` 26（+8：归属三种视角、一次性退场）、
`load-check` 101（探针不再靠 `mind.activeSessionKey` 指路——要别的会话就显式传。
这条差点漏掉：探针默认绑 `group:10000` 之后，十几个老用例变成"工具在替另一个会话办事"，
红得五花八门。探针现在默认**不绑**，绑定的语义由 `smoke-core` 那条 resolver 用例守）。

## 按会话盘账：一份数据散在六处，删起来得六处都动（`m85685`）

> 审查报告"按会话清理与导出数据"，用户 m85685「做吧」批准。

**为什么要专门做一块**：问"甲群的数据占多少、能不能搬走、能不能删干净"时，答案分散在六个地方，
各有各的键——

| 存的东西 | 落在哪 | 按什么认 |
| --- | --- | --- |
| 原文（消息、动作、决策） | `recall` 的日文件 `recall/<链路>/YYYYMMDD.jsonl` | 行上的 `sessionKey` |
| 媒体字节 | `media/blobs/<sha256><ext>` + 内存索引 | `sessionKeys`（**一个集合**，内容寻址下同一份字节可能属于好几个会话） |
| 记忆条目 | `memory/store.json` | 条目自带的 `scope` |
| 活跃层（进行中的话题） | `memory/active.json` | `originScope` |
| 定时任务 | `tasks` 文件 + 宿主排期 | `target`（到点叫醒谁）、`createdBy`（在哪儿建的） |
| 人物/群档案 | `persons/*.json`、`groups/*.json` | 人物的 `groups[<scope>]` 那一格、群档案本身 |

**四条口径**：

1. **先盘后删，删要两道**：`inventory()` 只数不删；`purge()` 的 `confirm` 必须**正好等于**
   会话键（不是 `true`、不是"确定"）——这一步不可逆，防手滑比防误用重要。
2. **媒体按"归属集合"处理**：只属于这个会话的，连 blob 一起删；多个会话共用的，
   只摘掉这个会话的归属（否则另一个会话连自己发过的图都看不见）。审计日志
   （`media/<链路>/<天>.jsonl`）也重写一遍，不然删掉的图名会一直躺在里面。
3. **删原文要动三处**：日文件里那些行（真身）、内存环与倒排索引、fts5 的文档行。
   文件走"读全文 → 过滤 → 写 `.tmp` → 改名"，中途崩了不会留半截；
   只有**真的删到行**的日文件才重写。坏行不动——删会话不该顺手毁掉一份读不懂的历史。
4. **导出不带字节**：包里是原文索引行（带 `ref`，全文可以再取）、媒体**元信息 + blob 路径**、
   记忆/活跃/任务、以及人物档案里的那一格。把 base64 塞进 JSON 会又大又没用；
   真要搬图就搬 `media/blobs` 目录。产物落 `<storageDir>/exports/`，回执只报路径与条数。

**权限预览**是同一块面板的另一半：它回答"这个会话现在能看多远、能写什么"——
读范围用的是 `describeReadScope()`（与工具那一侧同一个判定），写面报 `capability.writeAllow` /
`dangerAllow` 的实际值，再补一行无人值守时的审批口径与上游实现端。**不另存一份判断**，
否则设置页说"能读"而工具拒了，比不说更糟。

**没做的**：话题（`topics/*.json`）不按会话删——它挂在 `group:` 世界键上，跟着群档案那一格走；
跨会话的导出/导入（把 A 群的数据灌进 B 群）也不做：那是另一件事（可见性边界会跟着一起搬，很危险）。

### 任务台账上的「暂停」：只拆排期，不拆记录（`m85685`）

设置页里每条任务多了两个按钮（暂停/恢复、删除）。之前只有 `remove`——用户想的是"先别响，
过阵子再说"，删了就只剩重建一条（prompt 要重写一遍）。

- **暂停 = 删宿主排期 + 本地留记录**：`paused:true`、`scheduleId` 清空、`nextAt` 清空。
  删不掉宿主排期就**不标暂停**（标了照样会响，等于骗人）。
- **恢复 = 按原来那份 `when` 重新排一次**：`after:` 从恢复那一刻起算（不是从当初创建时）；
  `at:` 的定点已经过了就直接拒——"补响一条过期的提醒"没有意义。
  `encodeWhen()` → `parseWhen()` 走一遍是为了复用同一套校验（最短 60 秒、daily 带时区）。
- **权限**：设置页里的动作以 `caller:''`（操作者视角）执行——能打开设置页的人本来就能改配置；
  模型那一侧仍然按会话卡（`onebot_task` 的 `owns` 不变）。

### 投递失败队列：让它有一条能被人看见的痕迹（`m85685`）

以前发送失败的知识只活两处：`#sendFailures`（按会话，下一批开头口头告诉模型一次就清了）与
`stats.lastTurn`（只留最后一轮）。结果就是——**模型被告知过，用户与运营者什么都没看见**。

- **记什么**：一条失败就是"这一条消息"（不是整批），`action` + `params` + 段数组原样留着，
  重放才不会变样。文本与错误各截 300 字；**内联的 base64/`data:` 不存**——一条几百 KB，
  而且存下来也重放不了，所以老实标 `replayable:false` 并在重放时说清原因。
- **合并**：同目标 + 同动作 + 同 retcode + 同错误，60 秒内只留一条并计数（`×3`）。
  一个坏掉的通道会在几秒内刷满队列，把真正的第一条挤出去——那样这个队列就没用了。
- **上限 50 条**，新的在前，落 `ops/failures.json`（走 `storage.schedule` 合并写）。
- **重放不改内容**：当初是什么就发什么。发送失败大多是系统性的（被踢、禁言、权限、内容违规），
  改参数重试是另一件事；**也不自动重试**（对照 `m35050` 那次"失败后连醒三轮"）。
- 重放成功就出队；失败留在队列里，错误原样带回来。


## 复审（2026-11-14）：五处"参数说了算"的地方

这一批的共同点不是漏洞有多深，而是**边界靠调用方自觉**：判定读哪个会话、以谁的身份读、
图表发到哪儿，都先看参数。参数是模型给的，模型可能看错、也可能被对话说服。

- **F01 按 id 查的接口，归属以索引为准**：`resolveReadTarget()` 先查 `message_id`/`id`/
  纯数字的 `file` 属于哪个会话；调用方另外塞的 `group_id/user_id` 只是"我以为我在查这个"，
  对不上就按冲突拒（上游会忽略多余参数，放过去等于给"多带一个字段就能读私聊"开后门）。
  索引里没有的 id 记 `'?'`——**不许当"没有目标"放行**，一条瞎猜的 id 就是别人的私聊。
- **F02 授权身份跟着批次走**：`mind.actorOf(sessionKey)`（flush 时记、按会话分开）代替
  进程级的 `activeActorId`；`recall.search` 收 `authorizeAs`，`onebot_context`/`onebot_person`
  不再拿参数里的 `actorId`/`userId` 当"我是谁"。以前查谁就能看见谁的私聊事实。
- **F03 谁存的图算谁的**：`saveBytes` 带 `sessionKey`；参考图也要过读范围闸（知道一个私聊的
  `hub-media:` 就能把字节送进生图器，这条路绕开了 `onebot_media`）；同一份字节多处出现时
  按**能读的那一次**取文件名/消息号，不再整条覆盖。
- **F04 审批只答自己家的门**：`isHubOwnedAgent()` 认会话 id 前缀，认不出就 `next()`。
  监听挂在根上下文上，按全局最近活跃会话决策会替用户自己的会话做主。
- **F05 往外递东西的目标不由参数决定**：`resolveSendTarget()`，默认只能发本会话，
  白名单私聊可代发；被忽略时回执里必须说一句——**悄悄改目标比拒绝更糟**。
  额度键也随会话/轮次算，换个 `session_key` 不再是一桶新额度。

测试：`resolveReadTarget` / `resolveSendTarget` 两个纯函数进 smoke-core（122），
审批身份、生图目标、参数被忽略的回执各有用例；`load-check` 101/101。

## 复审（2026-11-14）第二批：删除这件事，失败要说得出口

前一批修的是"谁能读"，这一批修"删了到底删没删"。

- **F06 重写原文必须同步**：`append()` 是同步追加，`purgeSession()` 原来是
  `await readFile → 过滤 → await rename`。读完之后进来的那一行落在旧文件里，
  改名一覆盖就只活在内存——重启后它自己冒回来（"删过的东西自己长回来"）。
  现在 `ensure()` 之后整段同步做完，事件循环没有让出点。
- **F07 内存副本也算这份数据**：时间线环、捕获账本、每会话的批次窗口/唤醒状态/失败队列
  （`timeline.dropSession` / `capture.dropSession` / `mind.forgetSession`），以及人物档案里
  **带 `scope` 的结论**（`facts/commitments/corrections/interests`——只摘群名片等于把人在这儿
  说过的话留着）。盘算时一起数进去（`inventory().live`）。
- **F08 索引没了不等于数据没了**：媒体索引只在内存里，重启后 `purgeScope()` 数出 0 条、
  回一句"删了 0 条"，blob 原封不动。现在先 `ensureIndex()` 从审计日志重建。
  **顺带挖出一个一直没生效的东西**：`JsonlLog` 没有 `dir` getter，`this.#log?.dir` 恒为
  `undefined`，于是"重写审计日志"那段从上线起就没跑过——补了 getter，两处一起活。
- **F09 删不动要说**：三家 store 的清理都把异常收进 `failed[]` 并让 `ok:false`
  （附带"已经删掉多少"）——以前只写日志、回执照样成功，调用方以为干净了。

测试：`test/ops.mjs` 12/12（新增内存副本、重启后清媒体两条真件用例），全量 `npm test` EXIT=0。

## 复审（2026-11-14）第三批：暂停要真的停，试跑不该消费提醒

- **F11 暂停不是一个标记**：`pause()` 只拆了宿主排期，`active` 仍是 `true`——于是
  `fire()` 照样叫醒、`#rotateIfNeeded()` 还按 `encodeWhen()` 把它重建，等于"先别响"作废。
  现在 `fire()` 直接拒暂停的任务（回一句"要它继续响就先 resume"），轮换只搬 `active && !paused`。
- **F12 手动试跑不该消费一次性任务**：`run()` → `fire()` → `#retireIfOneShot()`，
  点一下"试跑"就把明天的提醒用掉了；`queued` 分支里的轮换还会把 `after:60` 的倒计时重置。
  `fire()` 新增 `manual`，`run()` 传 true：不退场、不轮换，两条分支都守住。
- **F13 去重键要带内容摘要**：键是 `scope|action|retcode|error`，注释却写"同一段内容"——
  同一条通道上"没发出去的两句不同的话"被合成一条，只留下第一句。现在键里加
  `sha1(正文 + 段 + 参数)` 前 12 位。
- **F14 截短的不许当原样重放**：展示截 300 字、`paramsOf` 也截 300，而 `replayable` 只看
  内联媒体——长消息会以"半条"重放出去。现在文字过长/参数过长/段数过多都进 `trimReasons`，
  `replayable:false`，重放时把原因说清楚（"别发半条出去"）。

测试：`test/tasks.mjs` 30/30（新增暂停不叫醒且不搬、试跑不退场两条）、`test/ops.mjs` 14/14
（新增同错不同文分开记、长文本不可重放两条），全量 `npm test` EXIT=0。

## 第三轮复审（2026-11-14）第一批：删干净，也不能删哑了

清理这件事上一轮只做到"盘上的原文与记忆没了"，这一轮补的是**另外两份副本**与**清完之后还能不能说话**。

- **T04 缓冲不许被删掉，只能清空**：会话级 `onebot_reply` 工具握着 `ReplyBuffer` 的引用，
  工具又只在会话建立时注册一次。`forgetSession` 以前 `#replies.delete(key)`，下一轮
  `#replyFor` 建了个新的，活着的工具继续往旧对象里写——真机现象是"清理完这个会话，
  它再也说不出话"（发送数不增，回执却是 woke=true）。现在原地 `clear()` 保住对象身份。
- **T04 在飞产物要丢掉**：清空之后，清理前那一轮还可能在收尾时投递。给每个会话记一个
  "代数"（`#gen`），回合开始时（`#beginTurn`）记下当时的代数，`deliver` 时对不上就丢弃并记日志。
  选择作废而不是中断：中断要动宿主的回合生命周期，代价大还容易留半截状态。
- **T04 活着的 agent 一并退役**：它的提示词里还装着刚被删掉的记忆，留着就是"删了还在嘴边"。
  退役失败只记日志——删除本身已经完成，不能因为退不动就报失败。
- **T10 补两份存着原话的副本**：会话卡（`Cards.forgetScope`，内存与落盘文件一起删，否则
  下次 `load()` 又读回来）与投递失败队列（`FailureStore.forgetScope`，队列里存着没发出去的正文）。
- **T10 边界**：话题是共用的，只摘掉这个会话贡献的条目（`originScope`），摘空了才整条没了；
  会话目录是从档案与最近活跃算出来的派生数据，档案清掉它自然消失，不单独维护一份。

测试：`test/m15-e2e.mjs` 新增"清理前能发 → 迟到产物被丢 → 清理后还能发"三问（235→238）；
`test/ops.mjs` 新增会话卡与失败队列一起清、落盘也删（14→15）。全量 `npm test` EXIT=0。

## 第三轮复审（2026-11-14）第二批：授权身份不许向两边借

两处借来的身份，都是"看起来更聪明"的做法：

1. **查不到归属，就拿请求里别的参数兜底**（T01）。`resolveReadTarget` 原来先看
   `group_id`/`user_id`，命中就直接认这个目标——于是 `get_msg{message_id:<私聊>,
   group_id:<本群>}` 里那个 id 的归属根本没被查。更隐蔽的是 `file`：只认"至少五位的
   纯数字"，`file:"private-forward-id"` 连查都不查。现在：请求里只要出现 id（含非数字的
   `file`，但路径与 URL 不算），**只认索引里的归属**；查不到就拒，附加参数只能制造冲突
   （`target:'?'` + `conflict`），不能授权。白名单私聊（本来就能读一切）例外。
2. **授权用哪个说话人**（T02）。`onebot_context` 以前取**被查会话**的说话人，于是 A 群用
   `sessionKey:B` 一查，就借到了 B 群说话人的身份，顺手把"跟他同一个人"的私聊事实一起看了。
   `liveContext` 更直接：`actorId ?? this.activeActorId`，而 `activeActorId` 是进程级共享的
   ——两个群交替唤醒时它记的是最后那个说话人。现在授权身份**永远来自调用者**（`mind.actorOf`），
   目标会话的说话人只用于展示（回执里的 `targetActor`），参数里给的 `actorId` 与调用者不符时
   回执 `notes` 说一句"没被采信"。

`mind.actorOf(sessionKey)` 是这两处的唯一入口：没有绑定就是空串，**不回退**任何全局字段。

测试：`test/smoke-core.mjs` 的 `resolveReadTarget` 追加四条（附加群号不再兜底、`full` 仍按参数、
非数字转发 ID 也算 id、URL 不算 id）；`test/load-check.mjs` 新增两条——`onebot_context` 拿的是
调用者身份且回执说明没采信、`liveContext` 在没人绑定时传空串。全量 `npm test` EXIT=0
（smoke-core 122、load-check 103、m15 238、ops 15）。

## 第三轮复审（2026-11-14）第三批：媒体的归属不能被“用过一次”改写

内容寻址（id 就是 sha256）让"同一份字节"天然只有一条记录，于是一个动作就能顺手改变它：

1. **拿私聊的引用当来源再落一次**（T03）。`onebot_media{link:'hub-media:私聊那张'}` 会走
   `media.resolve()` 重新登记一遍，并把 `sessionKey` 盖成当前群——归属就这么搬过去了。
   现在 `resolve()` 认出"来源本身就是已落地的 id"（`reusing`），这次**不新增归属**：
   字节还是同一份，谁能读只由真正收到它的那次决定。
2. **第三方生图落地没写归属**。`tools/post-execute` 捡到图后 `saveBytes` 不带 `sessionKey`，
   等于在索引里造了一条"谁都能读"的全局资源。补上（这一层在 apply 作用域，够不到工具那层的
   `inferSessionKey`，按同一条链 `mind.activeSessionKey ?? mind.stats.lastTurn.sessionKey` 现算）。
3. **列表把别人的文件名带出去**。`occurrences` 是为"同一份字节在多个会话出现"记的，命中
   自己那一次时 `{...item}` 把整份数组也序列化出去了（含别的会话的文件名与消息号）。现在
   一律不外带，只把命中那次的 `name`/`messageId` 提到顶层。

测试：`test/smoke-core.mjs` 新增一例——私聊落一张、群会话把它的 id 当来源再落一次，断言
`sessionKey` 为 `null`、`ownersOf` 仍只有私聊、群会话的可见列表里查不到它。全量 `npm test`
EXIT=0（smoke-core 123、load-check 103、m15 238、ops 15）。

## 第三轮复审（2026-11-14）第四批：删除这件事，只能往后追加

审计日志 `media/<linkId>/<day>.jsonl` 是 append-only 的（每次落地追加一行）。清理时"读全文 →
写 .tmp → rename"看着干净，实际上和同步 `appendFileSync` 抢同一个文件：重写窗口里新落地的那一行
会被整份盖掉——落地成功、索引里也没有，等于凭空丢一条。第三轮 T07 就是它。

改成**追加标记、读回时剔除**：

- `{op:'drop', ids:[…]}`：这几条整条不要了；
- `{op:'detach', id, sessionKey}`：只把某个会话的归属摘掉（内容寻址下别的会话还要看得见）。

`#loadIndex()` 按文件顺序（日期升序，同一天按追加顺序）先合并落地行，再应用标记，于是"重启后
删掉的自己回来""共用那条归属没了"这两类问题一起消失。

同一条链上还有三处：

1. **`ensureIndex()` 进门就置 `#hydrated`**（T06）。并发的两个清理任务，第二个看到置位就按空索引
   返回——第一个还在读盘，它已经开始删了。现在共享同一份 Promise，**成功之后**才置位（失败能重试）。
2. **blob 删失败照样删索引**（T08）。删不掉只记一笔日志，然后 `#index.delete(id)`——归属没了，
   以后连"这条残留在哪"都定位不到。现在删不掉就 `continue`，记录留着，下次清理还会再试。
3. **SQLite 删失败不进 `ok`**（T09）。原文删掉了、索引行没删干净，回执还说成功。现在算进
   `problems`，回执写"索引行没删干净：…"。

测试：`test/ops.mjs` 新增两例（14→17）——清理后日志里落地行还在、只有 `drop` 标记，重启后删掉的
不回来且共用那条只剩另一边的归属；两个 `ensureIndex()` 并发时都必须看到 1 条（不能有一边回 0）。
全量 `npm test` EXIT=0（smoke-core 123、load-check 103、m15 238、ops 17）。

## 第三轮复审（2026-11-14）第五批：两个"计数器"放错了地方

1. **额度按进程级的回合号划界**（T05）。`imageGen.maxPerTurn` 的键是
   `${session}#${mind.turnSeq}`，而 `turnSeq` 是**进程级**的：A 群这一轮画了一张、B 群这时被唤醒，
   全局号一跳，A 群再画一张就落进了新桶——限额等于不存在。现在 `mind.beginTurn()` 顺手给每个
   会话自己的回合号计数（`#turnNo`，按 agent 键），额度键改用 `mind.turnOf(sessionKey)`。
2. **试跑和"到点真的响了"共用一个去重账**（T11）。`#fired` 既记到点也记试跑，`run()` 还会先把它
   清掉——于是"人让我试一下"顺手把正式那次的占位吃掉（真到点时被当成"已经投过"）。现在两本账：
   `#fired` 记到点、`#trials` 记试跑，互不相干。另外一次性任务在被叫醒但目标还没空下来时打
   `inflight` 标记，`#rotateIfNeeded()` 见到就跳过——否则轮换会按 `encodeWhen()` 把它再排一遍。

测试：`test/tasks.mjs` 新增两例（30→32）——试跑紧接着到点还得真响、排队中的一次性任务不被轮换重建；
`test/load-check.mjs` 新增一例（103→104）——别的会话开轮不许改我这一轮的号，且各会话从 1 数起。
全量 `npm test` EXIT=0（smoke-core 123、load-check 104、m15 238、tasks 32、ops 17）。

## 第三轮复审（2026-11-14）第六批：队列说"能重放"，就得真能

`sanitizeSegments` 只认 `text/qq/id/file` 四个字段。这在纯文本消息上没问题，可 `json` 段的全部
内容是 `data`（整张卡片），只给 `data.url` 的图片也一样——它们被清空之后，条目上还挂着
`replayable: true`，点"重放"发出去的是一条空消息（第三轮 T12）。

改成**按段类型列白名单**（`SEGMENT_FIELDS`）：`json/xml` 留 `data`（上限放宽到 4K 字符，卡片
本来就长），`image/record/video/file` 留 `file/url/path/name/...`，`at` 留 `qq/name/user_id`，
`reply/forward` 留 `id`。规则是：

- 白名单内的字段原样保留；字符串超长就截短并记原因，`replayable` 跟着 false；
- **白名单外还有非空字段** → 记"段里有还原不了的字段：json(extra_blob)"，同样不可重放；
- 整个段类型都不认识 → 记"不认识的段：xxx"；
- 展示用的 `text` 截断（300 字）不算载荷损失，仍然可以重放。

顺带把 `paramsFor` 的拒重放文案从"存的是截短版"改成"存得不完整（原因）"——现在不止是截短。

测试：`test/ops.mjs` 新增一例（17→18）——卡片整份留着时 `paramsFor` 拼回原卡片，多一个
`extra_blob` 就把 `replayable` 打回 false 并写明原因。全量 `npm test` EXIT=0
（smoke-core 123、load-check 104、m15 238、tasks 32、ops 18）。

## 第三轮修复后的自查：把成功路径换成边界与故障路径

前六批的绿灯不代表边界已经闭合。这次从混合参数、跨会话并发、清理时在飞回复、重启加载、
写盘失败和任务同时到点入手，另建 `test/audit-boundaries.mjs`，不只验证“方法被调用过”。

- **授权要覆盖每个资源**：同一请求里一个已知 id 不能给另一个未知 id 背书。媒体引用复用先判
  调用方可读性，不读取或披露私聊 blob，也不添加归属。列表和按会话导出只选可读那次出现的元信息；
  第三方生图落地由 `tools/post-execute` 的 `exec.agent.id` 绑定，不读全局当前会话。
- **清理先停稳，再删盘**：加清理锁，先退役旧 agent 并等待旧轮结束；失败或五秒未停稳就拒绝删盘。
  回复工具与投递都持有不可变代数，跨异步等待重新检查；旧轮在上游等待时清理，已发出的请求无法
  撤销，但不再写回时间线或发第二条。缓冲原对象保留。定时/跨会话唤醒清空上一轮真人身份。
- **补齐话题贡献与派生目录**：独占话题退场，共享话题只摘本会话事件/引用和世界键；旧混合总结
  没有逐句来源，清空而不猜。群档案物理删除，取消待写项，避免 flush 复活派生目录。
- **失败仍能重试**：媒体索引全部读完才发布，读失败不置成功位。blob 删除、追加标记和内存提交
  之间不让出事件循环；标记写失败也返回失败、保留索引。重建时 detach 同步去掉对应出现记录。
  SQLite 删除先于原文和内存删除，事务失败保留原文与 id，使下一次还能找全并重试。
- **试跑与正式到点串行，不丢正式投递**：同一任务的在飞调用排队；任一任务在飞时不轮换总机。
  排队后失败退还去重占位，重启清除临时在飞标记；搬迁一次性任务保留绝对 `nextAt`，不重启倒计时。
- **不完整载荷不能重放**：递归检查转发节点内的内联媒体、限制结构大小；参数中的结构被丢弃也算
  损失。旧队列没有载荷版本，默认不可重放；加载和重放前再次检查，列表返回深拷贝。

回归共 16 项，包含真实临时目录、重建 store、注入 append/SQLite 错误及挂起唤醒的竞态测试。
不自动重试消息，不自动重建 SQLite；媒体审计日志仍是逻辑删除，旧行保留到日志保留期清理。

## 0.13.0-beta.5 稳定性回归

- **运维路由随插件卸载**：面板注册返回宿主的 `dispose`；注册冲突只报面板不可用，不中断
  消息链路启动。日志面板两条路由一起成功才保留，第二条失败时撤回本次挂上的第一条。
- **冷桶淘汰不等于丢消息**：热桶仍限 500 个，按写入顺序移到队尾，淘汰不再排序全部会话。
  全局环的会话索引只保存同一批条目的引用，随全局裁剪、按会话清理和清空同步摘除。
  会话窗口取热桶与全局索引中保留得较多的一份，并仍受每会话条数上限约束。
- **先封住旧唤醒，再清会话**：清理先让旧代的创建与投递失效，等在飞创建返回的句柄退出和
  旧批次收尾，再归档对应宿主会话，最后才清数据；若超时，下次清理仍等待同一个屏障。
- **已结算的一次性提醒不挡轮换**：核对宿主任务状态与在飞投递，确认已结束或已不存在才退场，
  不把本地过期时间当成送达凭据。任务管理和轮换串行，实际唤醒在队列之外；搬迁保留未触发任务的
  原截止时间。总机按真实宿主会话 ID 绑定，兼容单条和批量提醒；新绑定成功后才处理旧调度和归档。
- **旧媒体索引读坏不拖住新文件**：新落地只追加单次归属记录，历史回放独立加载，完成后合并
  同期新增记录。按会话读取、导出、清理仍要求索引完整，不用不完整的归属作权限判断。
  真实的再次收录会刷新相应会话的保留时间；单纯重用引用不会续期或增加归属。

## 同会话话题卡：回忆与证据分开

- **当前状态不是旧聊天拼接**。`scope + id` 是话题卡的身份。沿用 ID 更新 `conclusion`、`unresolved`、`status`；旧结论作废时可明确写 `conclusion: null`。改动和旧结论写入显式历史阶段，不参与默认话题回忆。已结话题仍可按标题、别名或证据引用查回。
- **先回忆，再进入模型**。只从这一批真正入站的消息选卡，不从转发镜像、命令或媒体描述猜。精确引用优先，文本线索不够时不猜；歧义只列候选标题和 ID。快照只放相关卡的当前状态，插话使用自己的回忆结果，不重建正在使用的快照；下一轮重新判定。
- **增量折叠只归档已确认的证据**。最近 40 条真实入站消息留在实时侧；明确归属的更早消息滚动保存出处和最多 240 字的摘句。单卡保留最近 24 条折叠摘句、32 个显式阶段和 48 个引用；原文仍按正常保留期清理。无须额外调用模型，不改原始时间线；写盘失败保留待处理证据供重试，不把失败当成已完成。
- **作用域由实际绑定判定**。自动回忆、话题工具、归档索引与按会话导出不跨会话；检索放宽不解除话题边界。旧档案不按标题、相同编号或单个 `worldKey` 自动迁移；只有能从证据核实归属的旧数据才可读。按会话清理同时清理新卡和能确定属于该会话的旧资料。
- **回归覆盖**：持久化后第一轮就按别名找回改期后的最新结论；无模型时长引用链仍能递进；插入无关消息不误归档；跨会话同编号不串；旧结论保留但不再注入；失败重试、导出和清理保持边界。

## 一份话题状态，原文附件另存

- 常驻活跃列表是本会话打开的话题卡的投影；当前批次已展开的卡不再重复。结束只改状态，不新增长期事件；独立待办、承诺提醒及旧归档索引不再注入，旧文件不自动清理，显式定时任务不变。
- 普通长期记忆优先用稳定 ID，旧序号只映射本轮冻结的可见列表，并再核验目标仍可见。人物事实、兴趣和纠正共用可见性投影，未归属旧数据不猜来源；群档案的约定与风格只能由实际绑定的本群修改，目录不取群档案内容。
- 逐字原文不从滚动摘句恢复，只走现有话题工具显式选择原始消息。附件分别核验目标会话和实际消息归属，单话题独立原子写入；话题详情仅报元信息，正文用单附件分页查看。附件不进入跨会话包、检索或提示词。正数保留天数按保存时间清理，零代表无自动过期，按会话运维仍能导出和清理。


## 防止发言、撤回和补救动作形成循环

- `onebot_reply` 每次只发送并等待自己的批次，不再暂存到下一次调用或回合末。并行调用在会话内串行执行。明确的沉默标记和旧 `cancel_pending` 调用均不发送、不撤回。回合末只汇总工具投递结果，不补发普通回复文本。
- 发送成功需要上游成功状态、零返回码和有效消息号。明确失败与结果未确认都停止后续投递，只保留诊断时间线与运维记录，不作为已说过的话注入。工具已给当次回执，不额外唤醒；只有非工具的兜底投递明确失败才走失败通知。丢失确认不等于投递失败，尤其不能因为没拿到消息号就改走官方主动消息重发。
- 自己操作的撤回保留观测与下游转发，只有 Agent 不再消费。群撤回以 `operator_id` 判断操作者，而不是被撤消息的作者。每个枢纽会话每轮最多尝试发送 16 条、撤回 6 个不同的 ID。按物理请求计数，失败也扣，避免重试打满链路。
- `whenIdle()` 不是完成信号；收到宿主的非 `completed` 终止事件就清未发候选。不要把已经发出的内容重放或承诺撤回。工具写入只回变更与拒绝，不回全量长期记忆；相同内容不重写证据与修改时间。
- 权限预设同时设置沙箱档和审批策略。包装层必须把宿主 `setup(agentCtx, agent)` 的第二参原样传下去；对不要求 `ask` 的 Hub 群/私聊，先应用预设，再把这条会话设为 `never`，`/perm` 也同序。没有放宽沙箱，也没有更改非枢纽会话。
