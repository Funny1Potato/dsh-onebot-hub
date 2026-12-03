<div align="center">

# dsh-onebot-hub

**把 DeepSeek Harness 接到 QQ（OneBot v11）上，并让它看清整条链路发生了什么。**

<p>
<img src="https://img.shields.io/npm/v/dsh-onebot-hub?style=flat-square&logo=npm&logoColor=white" alt="npm">
<img src="https://img.shields.io/npm/l/dsh-onebot-hub?style=flat-square" alt="license">
<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" alt="powered by dsh"></a>
</p>

中文 | [English](#english)

</div>

> **已经有一个 NoneBot 机器人，又用不上 DSH？**
> 那这个插件解决不了你的问题——它自己不是聊天机器人，只是把 **DSH agent** 和一个看得见的
> OneBot 枢纽接在一起。想要一个能直接聊天的群友，装
> [nonebot-plugin-aigf-master](https://github.com/Funny1Potato/nonebot-plugin-aigf-master)
> 就行：记忆、人设、表情包、什么时候该开口，它都自带。
> 往下读的前提是这两个之一：**你想让 DSH 进群**，或者**你想看清群里到底发生了什么**。

## 📖 这是什么

一句话：**它是一个 OneBot v11 的"枢纽"**——上面接真正登录着 QQ 的实现端，下面接你的 NoneBot 插件，中间坐着 DSH 的 agent。

```
              QQ 客户端（真人在聊天）
                     │
                     ▼
        ┌──────────────────────────┐
        │  QQ 实现端                │   LLOneBot / NapCat / go-cqhttp
        └────────────┬─────────────┘
                     │ OneBot v11 WebSocket
                     ▼
        ┌────────────────────────────────────────┐
        │  dsh-onebot-hub                        │
        │  ① 上游：收全部事件，持有全部 action      │
        │  ② 观测：时间线 / 谁做了什么 / 原始报文   │
        │  ③ agent：记忆、人设、决定要不要说话      │
        │  ④ 下游：把事件原样转发给 N 个下游 bot    │
        └────────────────────────┬───────────────┘
                     │ OneBot v11（四种连法任选，可多条）
                     ▼
            NoneBot / 其它 OneBot bot（可多个）
```

### 为什么需要它 → 它能替你做什么

| 你想要 | 没有 hub | 有 hub |
| --- | --- | --- |
| 让 DSH 进群聊天 | DSH 不认 OneBot 协议，接不上 | agent 拿到全部消息与全部 action |
| 机器人到底在干什么 | 只能翻日志猜 | `onebot_timeline` 看消息、`onebot_turns` 看"谁引发了什么"、`onebot_raw` 看原始报文 |
| 想换/加一个下游 bot | 得把 QQ 实现端重新接一遍 | 加一条 `downstreamTargets`，现有插件**一行代码都不用改**（事件原样转发） |
| 试探下游插件又怕惊动群 | 真发消息试 | 探针走**另一个账号**，真人消息串不进去 |
| 一个群一个模型/一个角色 | 做不到 | 白名单 + 人设预设 + 分群额度，逐群配 |

> 只想让 DSH 在群里说话、不接任何下游 bot？完全可以：`downstreamTargets` 留空就行。

## ✅ 前置条件

开始之前，你至少需要：

1. **一个 QQ 实现端**（真正登录着 QQ 号的那一层）：LLOneBot、NapCat、go-cqhttp 等，且它支持 OneBot v11 的 WebSocket（反向或正向都行）。
2. **一个能跑的 DSH**（DeepSeek Harness），并且里面配好了可用的模型。
3. 可选：想路由给下游的 NoneBot 插件（没有也能用）。

> 插件本身**不需要** Python、不需要编译，运行时只依赖 `ws`，包里自带构建好的 `lib/`。

## 💿 安装

插件已发布到 npm：[`dsh-onebot-hub`](https://www.npmjs.com/package/dsh-onebot-hub)。

用 DSH 自带的插件管理器装进某个 profile（`<你的 profile>` 换成 profile 名，比如 `desktop`）：

```sh
dsh plugin --profile <你的 profile> add dsh-onebot-hub
```

这条命令只是把参数转给该 profile 目录下的 pnpm，所以等价写法是：

```sh
cd ~/.dsh/profiles/<你的 profile>
pnpm add dsh-onebot-hub
```

<details>
<summary>装完要不要手改 <code>cordis.patch.yml</code>？</summary>

**默认不需要**。包里声明了 `dsh.bundle`，装好会被自动并入 profile 的插件层。

万一个别版本的 DSH 没有自动并入，就在该 profile 的 `cordis.patch.yml` 里**追加**下面三行（别动已有条目）再重启：

```yaml
- insert:
  - id: onebot-hub
    name: 'dsh-onebot-hub'
```

</details>

<details>
<summary>想装开发版 / 自己改过的版本？</summary>

```sh
pnpm add github:Funny1Potato/dsh-onebot-hub     # Git 源：拉源码，需要 prepare 脚本并放行构建
pnpm add file:D:/path/to/dsh-onebot-hub         # 本地目录：改完重启即生效
```

</details>

装好后**重启 DSH**，设置页里会多出一个「OneBot 枢纽」分节。

## 🚀 五分钟上手

### 第 1 步：装好并重启

打开 DSH 设置页 →「OneBot 枢纽」，能看到一堆配置项就说明插件加载成功了。

### 第 2 步：把你的 QQ 实现端接上来

设置页里上游只有三格：**类型**（OneBot / QQ 官方机器人）、**连接方式**（反向 WS / 正向 WS）、**地址**。

推荐**让实现端反连 hub**（不用在 hub 里填上游地址，实现端换 IP 也不影响）：

1. 类型选 **OneBot**、连接方式选 **反向 WS**，地址填：

   ```
   127.0.0.1:8765/onebot/v11/ws
   ```

   > 这是"监听地址 + 路径"，写什么就监听什么，**不写路径只接受根路径 `/`**。

2. 在 LLOneBot（或 NapCat）里打开 **WebSocket 反向（反向 WS）**，地址填同一个：

   ```
   ws://127.0.0.1:8765/onebot/v11/ws
   ```

3. 保存 → 重启 DSH（或直接在设置页保存，效果一样）。

**怎么确认接上了**：在 hub 自己的会话里问它一句，让它调 `onebot_hub_status`；或者看设置页顶部状态。日志在 `<storageDir>/startup.log`（默认 `~/.dsh/onebot-hub/startup.log`）。

> 也可以反过来——hub 主动拨实现端：连接方式选 **正向 WS**，地址填 `ws://127.0.0.1:3001`。两种方式**二选一**。
>
> 老配置不用改：`upstreamListen` / `upstreamUrl` 照旧读，hub 会从它们推出「连接方式 + 地址」并记一行日志。想让上游换成 QQ 官方机器人，类型选那个即可（[实验性](#-上游换成-qq-官方机器人实验性)）。

### 第 3 步：告诉它"哪些群可以说话"

**默认它是全静音的**：不写白名单，任何群、任何人 @ 它都不响。

- `agent.groups`：允许调模型的群号，JSON 数组，如 `["123456789"]`
- `agent.privates`：允许调模型的 QQ 号，JSON 数组，如 `["10001"]`
- `chatCommands.superUsers`：谁能用聊天里的管理命令，如 `["10001"]`（**留空 = 整条命令链沉默**）

**怎么确认**：在群里敲 `/status`，超管应该能收到一条状态回执。

### 第 4 步：在群里 @ 它

被 `@`、被引用、或者私聊发消息，它才会醒——醒了会参与一会儿，之后没人理它就自己睡回去。

**至此最小可用配置就完成了**，剩下的都是按需打开。

## ⚙️ 配置

**全部配置项与默认值见 [docs/config.md](docs/config.md)**（设置页里每个字段的中文名和说明也来自那里，二者由测试对账，不会各说各话）。

### 最少要配的

| 键 | 说明 |
| --- | --- |
| `upstreamType` / `upstreamMode` / `upstreamAddress` | 接哪台 QQ 实现端：先选类型（`''` OneBot / `official` 官方），再选连接方式（反向 WS 让实现端反连，推荐；正向 WS 让 hub 拨过去），最后填地址。老键 `upstreamListen` / `upstreamUrl` 仍可用，hub 会自己推出这三格 |
| `downstreamTargets` | 下游列表，JSON 数组，可多条。**不接下游就留空** |
| `agent.groups` / `agent.privates` | 白名单：写了的群/QQ 才调模型。两张都空 = 全部静音 |
| `chatCommands.superUsers` | 谁能用管理命令。留空 = 命令链整条沉默 |

### 常改的

| 键 | 什么时候改它 |
| --- | --- |
| `agent.mode` | `assist`（默认，被叫到才醒）/ `observer`（只看不说）/ `active`（休眠时每 5 分钟看一眼有没有新消息） |
| `agent.batchSize` / `agent.batchMs` | 一批攒几条（默认 10）、等多久（默认 20000 ms） |
| `agent.unattended` | 没人看着时碰上权限审批怎么办：`deny` 直接拒绝（默认）、`auto` 自动同意、`ask` 挂着等人 |
| `agent.permissionPreset` | 枢纽会话的权限预设（留空 = 用 DSH 默认）。沙箱太窄干不了活时填 `danger-full-access` |
| `agent.speakAssistantText` | 默认 `false`：**普通回复文本只是内部草稿，只有调 `onebot_reply` 才会真发进群** |
| `agent.replyMaxText` / `replyMaxImages` / `replyGapMs` | 一次回复最多几条文字（3）、几张图（9）、条与条之间隔多久（400 ms） |
| `agent.replyOnSendFailure` | 发送失败当场告知模型（默认开）：立刻排一次唤醒让它知道第几条没发出去，能当场重试；`sendFailureNudgeMax`/`sendFailureNudgeWindowMs` 是刹车（2 次 / 5 分钟） |
| `chatCommands.prefix` / `bypassPrefix` | 命令前缀（默认 `/`）、让路前缀（默认 `!!`） |
| `vision.mode` | 看图方式：`describe`（默认，给描述）/ `segment`（本批原图直投）/ `both` / `off` |
| 人设预设 | 群里的角色设定（名字、性格、说话风格），可按群套用——在设置页「人设与预设」里改。库里自带「小助手」（默认）与「蓝色大肥鱼」两条，可改可删 |
| `memes.enabled` / `memes.maxSend` | 表情包库；收哪张由 agent 自己决定，`maxSend` 限一次发几张 |
| `imageGen.enabled` | 让 agent 自己生图（默认关，填 `model`/`baseUrl`/`apiKey` 才开） |
| `anime.backend` | 二次元角色识别（默认 `off`；[anime-recognize](https://github.com/Funny1Potato/aigfm-anime-recognize) 本地 / `animetrace` 公共 API / `both`） |
| `memory.isolation.level` | 记忆隔离：`strict` / `scoped` / `balanced`（默认）/ `open`，见[记忆系统](#-记忆系统) |
| `memory.isolation.trustedPrivates` | 哪些**私聊**能读别的会话的消息（QQ 号列表 `["10001"]`）。留空则吃 `chatCommands.superUsers`；两个都空 = 谁都不能跨会话读，要问别处的内容请用 `onebot_session` |
| `memory.peopleRoster` | 上下文里【本群认识的人】最多列几个（默认 20；`0` = 整段不注入） |
| `retention.days` | 原始报文与媒体保留天数（默认 7） |
| `probe.isolation` | 试探下游时怎么和真人消息隔开：`off`（默认）/ `time`（时间窗）/ `link`（另开探针账号），见[探针](#探针试探下游不惊动群) |
| `code.scopes` | 下游 bot 的源码目录。地址不写进 prompt，agent 需要时用 `onebot_code_scopes` 取 |
| `agent.groups` 行内的 `quota` | 分群额度，**逐行配**，见[额度](#额度分群记账) |

### 设置页

设置页里的每个字段都有中文名、配置键和一句说明；改动**先暂存**，点保存才落盘（个别字段标了 `volatile`，改了立刻生效）。宽屏是左右两栏，窄屏会自动堆叠成上下结构。

「能力」那一组顶上还有一块**权限与数据**：左边是"现在这个会话能看多远、能写什么"（读范围、放行的写操作、无人值守时的审批口径），右边可以填一个会话键，**盘点**它有多少原文/媒体/记忆/任务、**导出**成一份 JSON（落在 `<storageDir>/exports/`），或者整段**删掉**（要把会话键原样再填一遍才按得下去，不可逆）。再往下是**没发出去的消息**（失败队列：哪个会话、什么错误、retcode，能点「重放」再发一次或移除），
下面接着是全库的**定时任务台账**（到点叫醒谁、下次什么时候、响过几次），每条都能**暂停/恢复**或删除——暂停只拆掉宿主排期，记录与 prompt 都留着。

## 💬 聊天里的命令（13 条）

只有 `chatCommands.superUsers` 里的账号能用（**留空 = 整条命令链沉默**）。别人敲同样的字，枢纽一声不吭——回一句"你没权限"等于告诉全群这里有个能管事的 bot。

**下表省略前缀**：前缀由 `chatCommands.prefix` 定（默认 `/`）。配成 `!` 就敲 `!help`——命令名本身不变。

| 命令 | 别名 | 作用 |
| --- | --- | --- |
| `help` | `帮助` `?` | 列出这 13 条 |
| `status` | `状态` | 链路、模式、时间线、运行时长、人设、表情包一屏概览 |
| `presets` | `preset` `预设` | 列出可用人设预设（`→` 表示本会话在用） |
| `set_preset <预设名>` | `set_presets` `设置预设` | 把本会话切到某个预设 |
| `set_role <名字> <设定>` | `设置角色` | 临时给本会话换个角色名和设定 |
| `preset_role <设定>` | `设置设定` | 只改设定，不改角色名 |
| `memes` ｜ `memes del <id>` | `表情包` `meme` | 看最近 10 个；`del` 删掉某个 |
| `reload_meme` | `重载表情包` | 从磁盘重读一遍表情包索引 |
| `perm [预设名]` | `permission` `权限` | 看 / 换**本会话 agent** 的权限预设（只管本次激活） |
| `model [provider/model｜编号｜default]` | `模型` `聊天模型` | 看 / 换本会话的聊天模型 |
| `vmodel [provider/model｜编号｜default]` | `视觉模型` `识图模型` | 看 / 换本会话的识图模型 |
| `reset` | `重置` | 本会话的人设绑定与模型选择回初始（**不动长期记忆**） |
| `quota [reset [额度]]` | `额度` | 查今天/本月用量；`reset` 抹掉今天已用，带数字＝追加额度 |

三条要知道的语义：

1. **命令不吞消息**：命中后消息照常转发给下游、照常给模型看，只跳过"喂模型"这一步（枢纽已经用同一个账号答过这句话）。
2. **前缀撞车 = 两个都触发**，不是谁先谁赢。想让枢纽别管某一条，加让路前缀：`!!/help`。
3. **只在开头认前缀**：`你好 /status` 是聊天，不是命令。回话超 `chatCommands.maxReplyChars`（默认 1500 字）会截断。

预设库有三条改法：**设置页「人设与预设」**（最省事——下拉选默认人设、JSON 窗口改选中的那一条，改完立即生效）、`/set_preset`（把**当前会话**切过去）、`/set_role` 与 `/preset_role`（给当前会话复制一份私有分叉 `@session/<会话>`，不污染共享预设）。预设库只有一份权威：`<storageDir>/persona/presets.json`，**没有对应的配置项**。

## 🧠 记忆系统

| 记在哪 | 记什么 | 什么时候看 |
| --- | --- | --- |
| **话题卡** | 本会话同一件事的最新结论、未决点和历史 | 每轮简列本会话仍在进行的话题；聊到某一张时展开最新状态 |
| **长期记忆** | 不属于已有话题或人物档案的独立事件 | 按隔离规则注入；每条有稳定 ID、出处、日期和相关的人 |
| **人物档案** | 人物事实、兴趣、纠正，以及本会话里的印象 | 对方说话时看，或用 `onebot_person` 查询可见字段 |
| **群档案** | 群名、群长期约定和可选的交流风格 | 只在本群上下文里显示群约定和风格；群主、人数、公告等用 `onebot_group` 查 |

### 一张话题卡，两个视图

群里先约周五，后来改到周六，集合地点还没定。agent 把改期写回同一个话题 ID。接下来聊别的事时只列标题；再说起活动，就在回答前展开**周六、地点待定**，标题不再列第二遍。周五留在历史里，不跟当前结论争位置。

- **进行中的话题**只列本会话，通常最多 8 条，最近更新的先列。冷了不会自动关闭；结束后把同一张卡设为 `closed`，以后仍可回忆或分页查询，不另外写一条长期记忆。需要重新打开时显式设为 `open`。
- **当前状态与历史分开**：用 `onebot_memory` 的 `topics` 更新，用 `onebot_topic` 看列表和详细过程，或用 `onebot_recall` 的 `sources: ["topic"]` 搜当前话题。引用已归属的消息可接回原话题；标题、别名只触发回忆，不会自动把消息写进卡。无法确定时只列候选。
- **不再维护独立待办、承诺提醒或话题结算索引**。旧记录保留在磁盘，不自动合并、不再注入。用户显式创建的 `onebot_task` 定时任务不变。

### 需要逐字保留时，保存原文附件

agent 可以用 `onebot_topic` 的 `save_transcript` 选择本会话有价值的时间线 `refs`，或给出明确的 `start`、`end`。只存原始文字、时间、发言者与消息编号，媒体和合并转发不收入。每份最多 100 条、64 KiB，每卡最多 16 份；超限明确拒绝，不截断原文。

附件不自动注入，也不参加跨会话搜索或转达打包。话题详情只列附件元信息；用 `read_transcript` 按需分页，用 `delete_transcript` 删除。`memory.topicTranscripts.retentionDays` 默认 0（不自动过期）；设正数后按保存日期在清理时处理。它独立于普通原文的 `retention.days`，不会延长没保存的消息。

### 隔离：谁能看见什么

`memory.isolation` 仍决定**普通事实与身份**的跨会话可见性，`privateFacts` 默认 `sameActor`，`sensitive:true` 只能收窄。话题卡、原文附件、群约定与交流风格不受这些放宽选项影响：只在原会话里读写；目录不展示别处的群档案。

长期记忆修改与删除优先用稳定 ID；旧序号只对应本轮实际见到的条目。历史数据不因升级删除，也不会按标题猜测归属。普通消息回查的会话权限及显式跨会话转达规则保持不变。

`onebot_memory` 的写入回执只返回变更结果和相应 ID，不再重复附整份长期记忆列表。同一条记忆写入相同内容且未改变相关人时，不改时间或来源。要读记忆用 `onebot_recall` 或 `onebot_context`。

## 🔌 上游、下游与观测

### 上游：接哪台 QQ 实现端

设置页里就三格：**类型**（OneBot / QQ 官方）、**连接方式**（反向 WS / 正向 WS）、**地址**。反向 WS 让实现端反连（推荐，实现端换 IP 也不影响），正向 WS 让 hub 拨过去。老键 `upstreamListen` / `upstreamUrl` 照旧读，hub 会自己推出「连接方式 + 地址」。上游账号一般留空，连上后自动认（握手头 / 事件 / `get_login_info`）。

不想装协议端的话，也可以让 hub 直接连 QQ 官方机器人接口 —— 见下一节，**实验性**。

### 上游换成 QQ 官方机器人（实验性）

> **实验性功能。** 走的是另一套协议（openid + REST/WS），不是 OneBot。hub 把它装成一个"假的 OneBot 实现端"，所以下游、记忆、时间线、工具面全都不用改；但**它能做的事比协议端窄一大截**，缺陷逐条列在下面。稳定性取决于腾讯那头，本插件只负责转译。

需要：一个在 [QQ 开放平台](https://q.qq.com/) 建好的机器人（拿到 `appId` / `appSecret`），然后把设置页「基础 → 上游类型」改成「QQ 官方机器人」。

给凭据两条路：

| 办法 | 怎么做 |
| --- | --- |
| **扫码**（推荐） | 设置页「官方接口」那一组里出二维码，手机 QQ 扫一下授权。凭据落在 `~/.dsh/onebot-hub/official/credentials.json`，不用手抄 |
| **手填** | `official.appId` + `official.appSecret`，先在 `official.sandbox: true` 下试通，再关掉沙箱 |

只支持**一个**机器人：一个 AppID 只能维持一条网关连接，第二条会把第一条顶掉。

#### 能力对照

| | OneBot 实现端 | QQ 官方机器人 |
| --- | --- | --- |
| 收群消息 | 全部 | 默认**只有 @ 了 bot 的**；开放平台开启「接收全部群消息」后，别人的闲聊也会进时间线（但只有 @ 到它才会唤醒 agent） |
| 收私聊 | 全部 | 全部 |
| 用户标识 | QQ 号 | `openid`（hub 派生成稳定的虚拟号） |
| 回复时机 | 随时 | 被动窗口 5 分钟 / 同一个 `msg_id` 最多 5 次，超了降级成主动消息 |
| 昵称 | 有 | 群消息里有（`author.username`）、还能读到群角色；私聊没有 |
| 群名、成员列表 | 有 | **没有** |
| 历史消息 | `get_msg` | **没有** |
| 撤回自己刚发的 | `delete_msg` | 能撤（按发送时记下的目标还原端点）；重启后账本丢了就撤不了更早的 |
| 群管理 | 全套 | **没有** |
| 图片/语音/视频/文件 | 直接发 | 要先上传换 `file_info`；图文不能混排 |
| 表情包 / 合并转发 / 卡片 | 有 | **没有** |
| 事件种类 | 消息、通知、请求 | **只有消息** |

#### 缺陷清单

这些都是协议决定的，不是没做完：

1. **它默认听不全。** 群里不 @ 就不推事件，所以群档案的"印象"、活跃话题几乎长不出来。开「接收全部群消息」能补上这一块（群里别人的发言也进时间线），代价是流量与噪声都变大；**开不开都不改变"只有 @ 才唤醒"**——听得见和要不要搭话是两件事。
2. **它不认识人。** 官方只给 `openid`，没有昵称、群名、成员列表。行首显示的是派生的虚拟号，要让模型认人只能靠对话里自己记。
3. **它翻不了旧账。** 没有 `get_msg`，撤不回更早的消息，引用只能引用"这条触发消息"。
4. **它管不了群。** 禁言、踢人、设管理、改名片、改群名全部没有（统一回 `1404`，是失败不是静默成功）。
5. **它必须"接话"而不是"说话"。** 被动窗口 5 分钟内、同一个 `msg_id` 最多 5 次；超了就地降级成主动消息——主动消息有频控、**不能 @ 人**。这 5 次是 **agent 和下游共用的**，谁先用完谁后头就得转主动。回复默认引用最近那条进来的消息，否则每条都会变成主动消息。
6. **它只能给"见过的人"发消息。** 官方 REST 按 `openid` 寻址，没见过就只能等对方先发一条；hub 会明确报"还不认识这个对象"，不会装作发出去了。
7. **富媒体要先上传。** 上传失败就整条不发（不会出现"文字到了、图丢了"）。图文混排也不支持，会拆成"文字一条 + 每个附件一条"。
8. **没有表情包、合并转发、小程序卡。**
9. **没有通知事件。** 入群、退群、撤回、禁言这些 `notice` / `request` 事件一条都不会来。订阅位可以按平台文档改（`official.intents`，实验），没认出来的事件名会记进 `onebot_hub_status` 的 `unknownEvents`，方便照样本补。
10. **`message_id` 是官方那串长 id，不是数字。** 下游别拿 `parseInt` 去算，超过 2^53 会悄悄变形。

#### 接了官方通道之后

- **提示词里会多两段话**：超时会被降级成主动消息；以及看不到群成员、群名、更早的消息原文——免得它对着不存在的接口空转。
- **会话白名单不生效**（`agent.groups` / `agent.privates` 被忽略）：官方平台自己有一份白名单，在那边配。见 `m34897` 的定案。
- **话题卡只在原会话可见**，官方上游和 OneBot 上游一样。
- **下游照常工作**，但它的 `send_*` 走的是上面那套限制；调 `get_group_member_list`、`set_group_ban` 这类会明确回"官方接口没有这个能力"。能力表只在实现端明说"不支持这个 action"（retcode 100）时才把结论记成不支持——普通的参数错、目标不存在不会让一条能力被永久禁用。

### 下游：把事件交给别的 bot

一条 `downstreamTargets` = 一个下游连接，**四种连法**：

| 类型 | 谁连谁 | 用在哪 |
| --- | --- | --- |
| `ws-dial` | hub 拨给下游 | 下游开了正向 WS |
| `ws-listen` | 下游拨给 hub | NoneBot 配置反向 WS 最常见 |
| `http-api` | hub 提供 HTTP API | 下游用 HTTP 轮询/调用 |
| `http-post` | hub POST 给下游 | 下游开 HTTP 上报 |

一行还可以带：`selfId`（对方账号，留空同上游）、`probeSelfId`（这条目标自己的探针账号）、`probeOnly`（只收注入、不收真人消息）、`downstreamId`（声明哪几条是同一个下游）。

### 事件怎么投给下游

`preset` 决定"谁管链路、事件怎么投"：

| preset | 行为 |
| --- | --- |
| `relay`（默认） | hub 是管理者，事件原样透传 |
| `solo` | 事件不给下游，hub 自己聊 |
| `shadow` | 只观察：hub 不叫模型、不代答、不发消息 |
| `bridge` | 下游 `send_msg` 真发到 QQ，同时广播给其它下游 |
| `fabric` | 下游 `send_msg` 只广播给其它下游，不惊动 QQ |

`deliveryMode` 管"同一条事件以什么形式交给下游"：`transparent` 原帧重签（默认）/ `replay` 按目标账号重放 / `synthesize` 合成事件。

### 观测：出了事不用猜

| 想看什么 | 用什么 |
| --- | --- |
| 这条消息长什么样 | `onebot_timeline` |
| 谁引发了下游什么反应 | `onebot_turns`（回合配对、响应者、延迟、沉默回合） |
| 原始报文 | `onebot_raw` |
| 下游插件实际发过哪些 action | `onebot_capture` |
| 图片/语音/文件 | `onebot_media`（落地成 blob，用 `hub-media:<id>` 引用） |

几个常被问到的段落在时间线里长这样：

- **红包**：协议里它就是一条 `xml` 段（`serviceID="6"`）。枢纽把它标成 `[红包]`——**能看见，不能领**。领取要带号主登录态打开 h5，OneBot 没有这个能力；发红包同理，没有支付凭证发出去只会显示"消息已过期"。
- **小程序卡 / 分享**：挖出标题显示成 `[卡片：标题]`，挖不到就写 `[卡片]`——不装懂。
- **语音**：有转写就给转写，没有就诚实说听不了。

原始报文与媒体默认**保留 7 天**（`retention.days`），启动时不在启动路径上做清理，数据再多也不拖慢启动。

### 探针：试探下游，不惊动群

想验证"这句话会不会触发下游插件"，不用在群里真发一条——用探针：

| 工具 | 干什么 |
| --- | --- |
| `onebot_relay_probe` | **只预测不投递**：同一条事件如果现在给下游，会走到哪几个插件、命中什么命令 |
| `onebot_invoke` | **真投递**一次 action 给下游，看它怎么回 |

两种都会在结果里写明"这一次用的是哪一档隔离"，以及**结果可能与你亲自触发时不同**（隔离把真人消息挡在外面了）。

#### 怎么配

四个键都在 `probe.*` 下：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `probe.isolation` | `off` | 隔离方式，见下表 |
| `probe.windowMs` | `8000` | `time` 档的独占窗口时长 |
| `probe.maxQueued` | `50` | `time` 档的排队安全阀：排到这个数就立刻按原序补发，绝不吞消息 |
| `probe.capture` | 开 | `link` 档：探针链路的 `send_*` 只记进时间线与捕获账本，**不真发到 QQ** |

三档隔离：

| `probe.isolation` | 探针怎么走 | 适合 |
| --- | --- | --- |
| `off`（默认） | 不隔离：注入和真人消息走**同一条链路** | 先试水、下游插件本来就不敏感 |
| `time` | 注入之后 `windowMs` 内，这个会话的上游消息**暂缓投下游**，窗口一到按原序补发（晚到，不丢） | 不想多开账号，又怕探测期间真人插话 |
| `link` | 上游消息**一条都不投**给探针链路，注入只走那条 | 最干净：真人聊天完全不影响探测结果 |

#### `link` 档要多做一步

`link` 需要"同一个下游的**另一个 bot 账号**"来当探针——地址不用改，只在 `downstreamTargets` 那一行加 `probeSelfId`：

```json
[{
  "url": "ws://127.0.0.1:8080/onebot/v11/ws",
  "selfId": "30001000",
  "probeSelfId": "30001001"
}]
```

配套两个可选项：

- `probeOnly: true`：这条目标**只收注入、不收真人消息**——想专门留一条"实验室链路"时用。
- **一个 `probeSelfId` 都没配时，`link` 档会自动回退到 `off`**（不会静默变成"号称隔离了其实没隔"，回执里会说）。

> 探针最实用的场景是**改完下游插件之后**：先 `onebot_relay_probe` 看一眼这条消息会被谁接走，再决定要不要真发。

### 用法学习

`onebot_capabilities` 是"下游会吃什么命令"的知识库——从真实投递里学，证据够了才升到 `active`。

## 🎭 agent 行为

### 什么时候醒

`agent.mode` 决定"它怎么参与"，三种模式差别很大：

| 模式 | 被叫到时 | 没被叫到时 | 适合 |
| --- | --- | --- | --- |
| `observer` | **也不醒**（消息照常记账、照常转发，但**不叫模型、不发言**） | 不醒 | 只想观测、或者给配额用尽时兜底 |
| `assist`（默认） | 醒 | 不醒，一直等你叫它 | 群里有个正经用途的 bot：问它才答 |
| `active` | 醒 | **每 5 分钟自己看一眼**：这个会话有新消息就醒一次 | 想让它在群里"自然存在"：不 @ 也会偶尔接话 |

`active` 档具体是这么跑起来的（`agent.activeTickMs`，默认 300000 ms = 5 分钟）：

1. 定时器到点，**只看还睡着的会话**——已醒的不走这条路（那是攒批路径）。
2. 看这个会话的窗口里有没有东西（没被处理的新消息）。**没有就什么都不做**，等下一次节拍。
3. 有的话再看一眼下游：**如果下游 bot 这一轮已经答过了**，这批消息只记账、不进模型（防复读），本次节拍作废。
4. 否则**醒一次**，按正常流程攒批、装配、调模型——它可以选择说话，也可以选择不说话。

所以 `active` 不是"每 5 分钟说一句"，而是"每 5 分钟给一次**机会**"：醒了之后仍然要走完"该不该开口"的判断，连续两轮不开口照样睡回去。

其余规则：

- 醒了之后会**参与一段时间**（`agent.awakeMs`，默认 5 分钟）：期间群里继续说话它会接着看。
- **连续 2 轮都不开口**，或者两边都没动静到超时 → 睡回去；`assist` 下之后只在被点名时再叫，`active` 下靠下一次节拍。
- **模式可以按会话覆盖**：`agent.groups` 是 JSON 数组，每一行可以带 `mode`：

  ```json
  [{ "id": "123456789", "mode": "active" }, { "id": "987654321" }]
  ```

  这样第一个群用 `active`（不 @ 也会接话），第二个群仍是全局默认（`assist`：问它才答）——"某个群热闹、其它群安静"不用二选一。
- 节拍只对**白名单里的会话**生效，名单外连窗口都不建。

### 需要人点一下的事，它自己不会去等

工具想干的事超出权限时（比如往工作区外写文件、跑一条被沙箱拦住的命令），宿主会弹一个**审批**等人点。
枢纽的会话是"群里一句话就醒"的，**屏幕前没有人**——那个审批在云端会一直挂着，一轮就卡死在那里。

所以默认（`agent.unattended: "deny"`）时，枢纽在**建会话那一刻**就把这个会话的审批策略设成
`never`——不是"等它弹出来再拒绝"，而是**那条路根本不存在**：模型拿不到 `sandbox_permissions`
这个参数，沙箱被拒时也不会收到"可以重试提权"的提示（宿主的提示只在会话可升权时才追加）。
它看到的只有"这条命令被拒绝了"，能做的只有换个不需要确认的做法、或者跟你说这需要超管来做。

**真要放开权限，改的是沙箱有多宽，不是放开审批**：把 `agent.permissionPreset` 填成
`danger-full-access`（每次建会话时套上去），或者由超管对某一次唤醒发 `/perm <预设名>`
（只对那一次有效，下次醒又回到默认）。

`deny` 与 `auto` 都把宿主审批固定在 `never`；两者只在旧宿主的审批监听兜底上有区别。确定有人一直看着屏幕，可以设 `ask` 保留宿主审批；显式权限预设以及 `/perm` 不会覆盖无人值守策略。

### 攒批

不是每条消息都调一次模型：**攒够 10 条**（`agent.batchSize`）或**等够 20 秒**（`agent.batchMs`）才交给模型一批。回合没跑完就来的新消息会直接插进这一轮（`agent.steer`），不用等下一批。

### 发言只有一条出口

agent 写在普通回复里的字**不会**发进 QQ——**只有调 `onebot_reply` 才会发**。判断不该说话时它可以不调，**沉默是正常手段**（不是故障）。

一次 `onebot_reply` 可以发多条：文字里空行断条、每张图各成一条、连续的 `@` 与文字合成一条；条与条之间隔 400 ms（像在打字）。超过上限的部分不会静默丢弃，工具回执里会如实告诉它。语音也能发：`parts` 里写 `{"type":"record","source":"本地路径|URL|hub-media:xx"}`，它独立成一条（实现端多半只吃 silk/amr，发不出去会如实回报 retcode）。

回复先排队。误排队用 `onebot_reply({cancel_pending:true})` 丢弃，不会冲刷或撤回历史消息。独立的「（不接话）」之类占位不发，正常括号正文不受影响。回合报错或中止会丢弃尚未发送的回复。枢纽 Agent 每轮最多尝试发送 16 条、撤回 6 条，同一个消息 ID 不重复撤回；自己的撤回通知只留时间线，不再当作插话。

### 额度（分群记账）

额度不设全局块，直接写在 `agent.groups` / `agent.privates` 的**每一行**里：写了 `quota` 就按那行算，没写就不限。

- 计算口径：`unit:'token'`（输入+缓存+输出合算）或 `unit:'cost'`（按行内自填的每百万单价折钱）。
- 限额：日/月各一项（`tokensPerDay` / `costPerMonth` …），全是 `0` 或不写 = 不限。
- 用尽之后：**那一批只进记忆、不调模型**（群里照常看得见发生过什么），被 @ 就替模型回一句固定话术；恢复后下一轮会把期间攒下的最近 20 条原话补上。
- 随时可查：`/quota`；解限：`/quota reset` 或 `/quota reset 50000`。

## 🖼️ 看图、生图、表情包、番剧识别

| 能力 | 怎么开 | 说明 |
| --- | --- | --- |
| **看图** | `vision.mode`（默认 `describe`） | `describe` 给文字描述；`segment` 按消息顺序把本批原图交给支持视觉的聊天模型；`both` 两者都做；`off` 不看图。直投按 `/model` 的聊天模型判断，`/vmodel` 只换描述模型。混合模式并行等落地（默认 1.5 秒）和描述（默认 4 秒）；迟到的描述可以用 `onebot_image_wait` 补等。 |
| **生图** | `imageGen.enabled` + `model`/`baseUrl`/`apiKey` | 让 agent 自己画图发到群里；`engine: builtin` 用内置 OpenAI 兼容接口，`plugin` 接第三方生图工具；`maxPerTurn` 限每轮几张 |
| **表情包** | `memes.enabled`（默认开） | 群里发表情时自动收集，agent 自己决定发哪张（只能发上下文里列出的 id，编造的会被丢掉并如实告知）；`maxSend` 限一次几张 |
| **番剧识别** | `anime.backend`（默认 `off`） | 本地 [anime-recognize](https://github.com/Funny1Potato/aigfm-anime-recognize) 或公共 `animetrace`，`both` 本地优先。纯直投不自动识别；配置后端并保留媒体字节后，Agent 只在需要确认角色或作品时用 `onebot_media` 查。 |
| **语音合成** | 设置页「语音合成」选服务商再填 key（默认关） | agent 想让某句话"说出来"时，在 `onebot_reply` 里写 `{"type":"tts","text":"…"}`，枢纽当场合成再当语音发出去。服务商下拉会替你填**地址、请求形状、默认模型**——OpenAI 兼容 / 小米 MiMo（Token Plan、按量付费）/ MiniMax（国内站、海外站）/ 火山方舟 / 豆包语音 / 第三方插件的语音工具；选「自定义」才需要自己填 `url` 与 `shape`。音色各家叫法不同，手填；可给参考音频。同一句同音色只合成一次。**QQ 语音对编码挑剔**：mp3 可能发不出去，必要时换 `tts.format` |

语音转写也默认开着（`media.transcribe`）：实现端支持就转成文字，转不了会如实说明，不会假装听过。

## 🧰 agent 可用的工具

工具面 = **31 个 `onebot_*`**（本插件提供：30 个在枢纽会话里 + 1 个全局）+ **agent 预设自带的 DSH 原生工具**。

> 这 30 个工具、以及写给 agent 的指导文字，**只挂在枢纽自己那个会话里**（agent 作用域）——同一 profile 里另外开的普通 DSH 会话、以及 agent 派生的**子代理都看不见**它们。想在普通会话里手动排查是做不到的。
>
> 唯一的例外是 `onebot_session`（会话之间转达）：它是**全局**工具，同一 profile 的任何会话都能看见，见 [会话之间转达（实验性）](#-会话之间转达实验性)。

### 本插件提供的 31 个

| 用途 | 工具 |
| --- | --- |
| 发言 | `onebot_reply`（发消息，支持多条 / 图片 / 语音（可当场合成）/ 表情 / 引用 / 把收到的包原样转发） |
| 看链路与消息 | `onebot_hub_status` `onebot_timeline` `onebot_turns` `onebot_raw` `onebot_capture` `onebot_context` `onebot_image_wait` |
| 人与群 | `onebot_profile` `onebot_group` `onebot_members` `onebot_avatar` `onebot_sessions` `onebot_recall` |
| 记忆 | `onebot_memory` `onebot_person` `onebot_topic` `onebot_memory_audit` |
| 定时 | `onebot_task`（给群或私聊排个提醒：`create` / `list` / `remove` / `run`） |
| 控制下游 | `onebot_invoke` `onebot_relay_probe` `onebot_capabilities` `onebot_code_scopes` |
| 协议与能力 | `onebot_call` `onebot_caps` `onebot_admin` `onebot_media` `onebot_imagegen` `onebot_memes` |
| 其它 | `onebot_tools`（按需取回 DSH 的其它工具） |
| 全局 | `onebot_session`（会话之间转达，**实验性 + 默认关**；同一 profile 的任何会话都能看见） |

### 预设自带的原生工具

默认用精简预设 `onebot-hub-slim`（本插件注册），只给常用的一小撮：读文件、搜代码、跑命令、后台任务、上网、计划。`write` / `edit` / `read_image` 等要时才用 `onebot_tools` 取回——`read_image` 默认不给，是因为 `vision.mode: describe` 时图片只有"描述"这一条路，开了它 agent 会绕过描述自己去翻 blob。

两条容易误解的：

- **`onebot_tools` 的 enable/disable 管不到预设自带的那些**（宿主的工具限制只作用于全局层）。想换整档工具面就换预设：`onebot_tools { preset: 'default' }`。
- **`onebot_tools` 的增删只对本次激活有效**：会话退役后回到预设默认。

## ⏰ 定时任务

模型可以给自己排一个提醒，到点由枢纽把这件事交回给那个会话——说什么、还是只是想一想，由那边的它自己定。

```jsonc
// 每天八点在群里提醒，不给 target 就是叫醒它自己那个会话
onebot_task({ op: 'create', title: '交周报提醒',
  prompt: '提醒大家今晚交周报，语气随意，别催',
  when: 'every:daily@08:00', target: 'group:833194406' })
```

`when` 只认四种：`at:2026-11-01T08:00` / `after:3600`（秒） / `every:600`（秒，最少 60） / `every:daily@08:00`。另有三个动作：`list` 看排了哪些（带上次触发与结果）、`remove` 立刻取消（本地记录与宿主排期一起删）、`run` 马上试一次而不动排期。

实现上分两层：宿主的 `schedule` 服务管时钟，枢纽只记"叫醒谁"。

所有任务共用一条**永不回收**的总机会话（`onebot-hub::tasks`）——它只是一个**收件地址**：宿主的排期必须绑在某个 sessionId 上，绑在群会话上那个群就再也回收不掉。到点时宿主把提醒帧投进这条会话，枢纽在 `session/event` 里当场认出 `schedule_id`、取出目标会话、直接叫醒它，**不需要这条会话帮忙做任何决定**。它也没有人格、没有记忆、不看会话目录，因为一个"知道得越多越容易开始帮忙"的中间人正是之前出过事的地方。

代价只剩两笔：宿主仍会照例唤醒这条总机会话一次（内容近乎空——一行提醒帧，没有任何档案与记忆），以及目标会话自己那一轮。后者是本来就要花的；前者是真花钱但很便宜。它的上下文会随触发次数增长，`agent.tasks.resetEvery` 填 N（默认 0 不轮换）可以让它累计触发 N 次后换一条新的会话并把排期搬过去。

## 📡 会话之间转达（实验性）

> **实验性功能。** 它做的是"把一个会话里的东西搬到另一个会话"，能搬对、搬错、搬不动的边界都还在收；接口（`onebot_session` 的五个动作与几个上限）在大版本之前可能还会变。默认**关**，要自己打开。

一个会话里的 agent，把值得搬的东西递给**另一个会话的 agent**——由那边自己决定发不发——
递完之后两边还能在同一根线上来回说几句。默认**关**。

### 拿来干什么

| 场景 | 怎么走 |
| --- | --- |
| 群 A 有人问"上次那个活动什么时候"，答案在群 B | A 里的 agent `relay` 过去问一句，B 答，A 回群里说 |
| 群里的图、小程序卡、合并聊天记录，想搬给另一个群 | `relay` 带 `refs`（原文），枢纽替你搬 |
| 私聊里聊定的事，要在群里说一声 | 只能 `text` **转述**（原文默认不许搬），转述会过隐私词表 |

### 五个动作

| `op` | 干什么 |
| --- | --- |
| `list` | 有哪些会话可以递、手上还有哪几条活着的线 |
| `relay` | 开一条线并递东西（`refs` 原文 / `text` 话），返回通道号 `ch_xxx` |
| `say` | 在这条线上接着说一句，**两边都能用** |
| `read` | 把这条线上说过的话读回来（对面回了什么看这里，别靠 `list` 的句数猜） |
| `close` | 主动收线 |

`list` 还会单独报一档 `externalSessions`：**别的插件 / 别的工作区拉起的会话**（`session-xxxx-…`）。只报**和这个插件来往过、且现在活着**的（`cross.peerListLimit`，默认 10）——它们没法被唤醒，所以必须正在运行才递得进去。名册落盘在 `cross-peers`，只记时间和方向，不记内容。

### 三条上限，缺一条它就会没完没了

| 上限 | 默认 | 为什么 |
| --- | --- | --- |
| 每方 6 句 | `channelMaxPerSide` | 每句注入都写着"还剩 N 句"，比突然被拒体面 |
| 30 分钟 | `channelTtlMs` | 跨天的"对话"没意义，上下文早丢了 |
| 10 分钟没人说话就冷掉 | `channelSilentMs` | 比过期更早生效——谁都不许用僵尸线反复唤醒对方 |

### 它会看见哪些门牌号

`cross.enabled` 打开后，每个会话的提示词里多一段【会话目录】：这个插件接的几个群和私聊、群号、人数；目录不带各群的约定、交流风格或印象。

- **两种显示方式**：`off` 不列 / `names` 给名称、编号与已知人数（默认）；旧 `full` 等同 `names`。条数 `cross.rosterLimit`（默认 30），按群号排——**不按活跃度排**，那是每轮都在变的数字，会让整段前缀缓存作废。
- **私聊里列全部私聊编号；群里只写「私聊 N 个」**，永远不给编号。判断标准是"这段提示词谁会看见"：私聊只有那一个人，群里几十号人都看得见。
- 有了这段门牌号，它才谈得上主动串门。指导语同时允许它说一句"从哪儿听来的"——这句反而更像人，只保留隐私那条线：私聊里的人和话不能点名。

### 隐私：原文和转述分开算

- **原文**（整段搬运，进了群就撤不回来）：私聊 → 群**默认禁止**。要开得显式打开 `cross.allowPrivateRefs`。
- **转述**（agent 自己写的话）：放行，但代码会过一遍隐私词表（住址、证件、工资、病历……），命中直接拒并让它改写。
- 递过去的字条里会明写"这段话是那边的 agent 用自己的话转述的，不是原文"，让对面知道自己在听二手话。

### 打开

```yaml
cross:
  enabled: true
```

开了之后默认只有枢纽自己拉起的会话能发起（`allowFrom: hub`）；`allowTo` 留空＝枢纽的全部会话都能当目标。
完整 15 个配置项见 [docs/config.md](docs/config.md#会话间转达cross)。

### 版本与已知限制

- 这条能力随 **`0.12.0`** 一起进来（`dsh plugin --profile <profile> add dsh-onebot-hub@0.12.0`）。
- **真机只验过一半**：上游是否支持 `get_msg` 回完整消息段、`send_group_forward_msg` 发合并转发、`send_msg` 带 `json` 段，不同实现端差别很大。
- 通道只活在内存里，**重启就断**——这是有意的，跨重启的"对话"没有上下文可依。
- 每递一句话都是把对面**真的叫醒**一次，也就是一次真实的模型调用——随手试着玩也是真的花一次。
- **两个会话互相递话不会死锁**：递送最多等对面 1.2 秒（`cross.wakeGraceMs`）就按已送出返回，回执里 `queued: true` 表示进了对方队列、不是对方已经处理完。2026-10-29 真机上就是这里把两边一起冻住的。

## 🗂️ 数据存储

默认 `<storageDir>` = `~/.dsh/onebot-hub`：

```
~/.dsh/onebot-hub/
  startup.log                启动逐阶段标记与失败堆栈（起不来先看它）
  sessions.json              会话与唤醒状态
  self.json                  agent 自己的档案（偏好、纠错等）
  memory/
    store.json               长期记忆与短期残留
    active.json              历史活跃条目（保留旧数据，不再注入）
  persons/<QQ号>.json         人物档案（含每个群的昵称、名片、最近露面）
  groups/<群号>.json          群档案（观测信息、长期约定与交流风格）
  topic-cards/<会话哈希>/<ID哈希>.json  本会话话题卡、历史阶段与待归档证据
  topic-transcripts/         独立保存的同会话原文附件
  topics/                    旧版话题档案（不自动合并）
  timeline/                  全量消息时间线（按天一个 jsonl）
  media/                     图片/语音/文件 blob（用 hub-media:<id> 引用）
  turns/                     回合账本（谁引发了谁、延迟、沉默回合）
  quota/                     额度账本
  memes/                     表情包库
  cards/  energy/  members/  recall/  vision/  capabilities/
```

**想删干净一切**：停掉 DSH，删掉这个目录即可。想保留记忆只清时间线：只删 `timeline/` 与 `turns/`。

**枢纽的会话在 DSH 里为什么都在「未分类」**：枢纽建的是一条**一次性**会话——每次激活起一个新 id，激活结束就归档。这是刻意的，否则群里每说几轮就会在会话列表里堆一条。它不进任何工作区，所以 DSH Web 把它放在「未分类」。想让它们归位有两个开关：

| 需求 | 怎么配 |
| --- | --- |
| 想在某处能找到活跃中的会话 | `agent.workspace` = 那个工作区的绝对路径（会话 cwd 也用它，建完会挂进该工作区；没有对应工作区就自动建一个） |
| 想留住历史会话、能 pin | `agent.archiveOnRetire: false`（不归档；代价是每次激活多留一条） |

两个都不配就是默认行为：cwd 用宿主进程的目录、会话不进工作区、结束即归档。

**会话名**：每次建会话都会用「群 123456789 · 2026-10-24 15:31」这样的名字（取得到群名/昵称就写成「群 某某群（123456789）」），所以会话列表里一眼能认出来。名字是靠宿主的 `sessionTitle.rename` 写进去的，写成功之后这个标题就被**钉住**了——后面往会话里灌多少条群消息都不会把它改掉。升级前建的老会话不会被追认改名（宿主的改名接口只认活着的会话），它们停在归档里。

## 🔧 排查

| 症状 | 先看哪里 |
| --- | --- |
| 插件起不来 / 设置页一直转圈 | `<storageDir>/startup.log`，逐阶段标记 + 失败堆栈 |
| 上游连不上 | 设置页状态；反向 WS 的**路径要和实现端填的完全一致**（含 `/onebot/v11/ws`）；`onebot_hub_status` 里的 `upstream.mode` 会告出 hub 认成了哪种连接方式 |
| 它在群里不说话 | ① `agent.groups` 里有这个群吗 ② 是不是没被 @ / 没被引用 ③ 下游刚答过（命令静默）④ 额度用完了 ⑤ `agent.speakAssistantText` 没开时它写在正文里的话不算发言 |
| 命令没反应 | `chatCommands.superUsers` 空着 = 整条命令链沉默 |
| 下游收不到事件 | `preset` 是不是 `solo`；`downstreamTargets` 那一行是不是没勾"启用"；`broadcast` 关掉时只投第一条可用链路 |
| 想看它这轮为什么没说话 | `onebot_turns`（沉默回合也记） |

跑起来之后，状态、时间线、下游做了什么，用 `onebot_hub_status` / `onebot_timeline` / `onebot_turns` 查，不靠猜。

## 📜 日志面板

设置页以外，左侧边栏还多了一个 **OneBot 日志** 图标——点开是一块实时流水：

| 列 | 内容 |
| --- | --- |
| 时间 | 时:分:秒 |
| 方向 | ↑ 入（上游事件）/ ↓ 出（发往下游的动作）/ ⚙ 系统（连接、断开、重连） |
| 会话 | `group:123456789` / `private:10001` |
| 摘要 | 消息正文前 60 字（无文本时说 `[图片]` 这类段名）；动作则写 action 与参数摘要 |
| 结果 | 成功 / 失败 + retcode + 耗时 |

三个过滤（方向、只看失败、关键词），两个开关（暂停滚动、清屏）。点一行展开完整的 JSON。

**它和 `onebot_timeline` 不是一回事**：时间线是"这个会话里发生过什么"，会落盘、能回溯、当天之后还在；日志面板是"枢纽此刻在干什么"，纯内存 2000 条、重启即空。所以查历史用 `onebot_recall`，看当下用这块面板。

三条边界：**只读**（面板里没有任何会改变状态的操作）、**脱敏**（accessToken / apiKey / AppSecret / cookie 一律抹成 `<已隐去>`，正文默认截 120 字）、**不持久化**（不额外写盘）。

## 💰 token 消耗参考

以下数字来自一个真实的测试群：约 120 人的群，日常活跃 15 人左右，每天约 450 条消息，同时接了 2 个下游 bot。

| | 每天 | 每周 | 每月（30 天） |
| --- | --- | --- | --- |
| 输入 token | 15M | 105M | 450M |
| └ 命中缓存（约 85%） | 12.75M | 89.25M | 382.5M |
| └ 未命中 | 2.25M | 15.75M | 67.5M |
| 输出 token | 0.06M | 0.42M | 1.8M |
| 折合每次请求 | ≈ 33K | — | — |

> 测试时群友让它操作下游 bot 的次数偏多，还有几次「把今天所有消息总结一下」这类请求——那种请求会把整天的上下文一次性拉进来。所以实际用途下的用量会比这里**低一些**，这张表按参考上限看。

**为什么输入远大于输出**：枢纽每回合都会把记忆、群档案、会话目录和工具说明重新注一遍，这是「记得住」的代价；缓存命中率能到 85%，正是因为这一段前缀是稳定的——每回合都在变的东西（时间、条数、新消息）都放在后面。

**想压成本，砍这三处**：

- `memory.snapshotLimit` —— 每类记忆注入几条
- `cross.directory` —— 会话目录，30 行约 1K token
- `agent.hidePromptSections` —— 别的插件塞进提示词、对 QQ 场景没用的段落

**两个下游 bot 本身不额外烧 token**：它们只是接收转发。真正会显著增加用量的是「让 agent 操作下游 bot」，这会触发多轮工具调用。

**缓存命中率会掉的情形**：改配置、换人设、换模型、记忆里加了新条目——任何让前缀变化的事，都会让这一回合变成全价。所以 85% 是稳态，不是每天都能拿到。

## ❓ 常见问题

<details>
<summary>装完之后普通 DSH 会话里怎么调不到 onebot_* 工具？</summary>

这是设计如此：这 30 个工具注册在**枢纽自己的会话作用域**里，不是 profile 全局层。要在枢纽的会话里调，普通会话和子代理都看不见（唯一的全局工具是 `onebot_session`，而且默认关）。
</details>

<details>
<summary>能不能不接下游 bot，只让 DSH 在群里聊天？</summary>

能。`downstreamTargets` 留空即可，hub 就变成一个纯粹的"DSH ↔ OneBot"桥。
</details>

<details>
<summary>下游会不会因为我加了 hub 就坏掉？</summary>

默认 `preset: relay` + `deliveryMode: transparent`：事件**原样**转发，不改写、不合成，现有插件不需要任何改动。真正的风险只有两个：两侧账号没对齐（`selfId` 留空时默认跟随上游），以及 `virtualizeMessageId` 打开后 message_id 变了。
</details>

<details>
<summary>它会不会在群里刷屏？</summary>

默认很安静：没人叫它不插话、下游答过不插话、一次回复最多 3 条文字并且条间有间隔、同一个群里报数有冷却。要更安静就把 `agent.mode` 设成 `observer`（只看不说）。
</details>

<details>
<summary>记忆里的东西会不会被别的群看到？</summary>

由 `memory.isolation.level` 与白名单决定（见[记忆系统](#-记忆系统)）。默认 `balanced`：同群可见；私聊内容只在**那个人自己在场**时可见（`privateFacts: sameActor`，敏感内容除外的除外规则见下）；敏感内容任何档位都不外传；群档案不进共享。
</details>

<details>
<summary>数据都存在哪，怎么备份/迁移？</summary>

全部在 `<storageDir>`（默认 `~/.dsh/onebot-hub`）里，纯 JSON + jsonl。整个目录复制过去即可迁移。
</details>

## 🧪 开发

```powershell
cd dsh-onebot-hub
npm test                                    # 全部 20 个套件
node test/smoke-core.mjs                    # 纯逻辑
node test/reply.mjs                         # 出站拆条
node test/m15-e2e.mjs                       # 编排闭环（真 Hub + 假两端）
node --import ./test/register-stubs.mjs test/load-check.mjs   # 装配与工具注册（flag 必须放在脚本前面）
```

设计与验证记录（协议取证、每个测试断言覆盖什么、历次真机事故复盘）见 [docs/design-notes.md](docs/design-notes.md)；全部配置项见 [docs/config.md](docs/config.md)。

## 更新日志

| 版本 | 要点 |
| --- | --- |
| **`0.13.0-beta.8`** | **通知与引用**：戳一戳按实际目标判定，私聊通知不再归到 `group:0`；好友申请、加群申请、群邀请各有摘要。引用只查同一会话，群友发同文不会被误判为出站回声。**下游兼容**：回复、撤回和表情回应跟随该链路见过的消息号，数字撞号不会覆盖旧消息；探针先补发原消息，再投它的回应与撤回。配对的 HTTP 收发链路在上游查不到时，可用 `get_msg` 回放已投过的原文。 |
| **`0.13.0-beta.7`** | **阻断发言与撤回循环**：沉默占位不发，可丢弃待发回复，失败或中止的回合不发尾巴；自己的撤回不再唤醒 Agent，同轮发送与撤回设上限。**无人值守审批**：修正会话装配漏传参数，先应用权限预设，再按配置关闭审批，`/perm` 后同样生效。**记忆写入减负**：只回处理结果，不再附整份长期记忆列表；相同内容不重复落盘。 |
| **`0.13.0-beta.6`** | **记忆改成一张会话内话题卡**：相关话题按需带回当前结论和未决点，进行中列表与归档共用同一份记录；可按需保存选定消息的原文，默认不随普通聊天记录过期。旧数据不强制迁移，独立提醒记忆退役，显式定时任务不变。**图片直投**：只附本批原图，插话也带图，按当前聊天模型判断是否支持；纯直投下二次元识别由 Agent 按需调用。**稳定性**：修复插件重载后面板路由残留、会话清理与旧轮回写竞态、媒体索引归属和保留期、时间线查询及一次性定时任务退场。 |
| **`0.13.0-beta.5`** | **设置页新增运维面板**：按会话盘点、导出与确认清理，权限预览，任务暂停/恢复/删除，投递失败队列与人工重放。**会话边界加固**：工具身份绑定所属会话，读取消息、档案、媒体和任务校验归属，生图目标与额度不再借用别的会话身份；写类扩展动作补充分级。**清理与投递可靠性**：先停旧轮再删数据，迟到回复不回写，补齐话题贡献、会话卡与失败队列；媒体重启恢复、删除标记及 SQLite 失败可报错重试。修复暂停任务复活、试跑占用正式提醒、轮换重置倒计时与不完整载荷误重放；新增 16 项边界回归。 |
| **`0.13.0-beta.4`** | 修那条"云端卡 105 分钟"的漏：审批不再等它弹出来再拒绝，而是建会话时就把策略设成 `never`，提权参数与提示一起消失；新增 `agent.permissionPreset` 让超管给枢纽会话指定权限预设（例如 `danger-full-access`）。 |
| **`0.13.0-beta.3`** | 云部署里**没人点的那一下**：宿主弹的权限审批在群里没人看得到，默认（`agent.unattended: "deny"`）直接按拒绝处理，并把「找超管发 `/perm <预设名>`」告诉模型；只管枢纽自己拉起的群/私聊会话，你自己开的会话照旧。 |
| **`0.13.0-beta.2`** | **回执里只有一个地方说「没照办」**：工具回执统一带 `notes` 字段（丢弃、忽略、降级、被隔离、找不到，全写在这里），模型不再靠猜；`onebot_hub_status` 多出 `context` 段，能看见一次任务里**开销落在哪**——指导语两块合计约 5.5K 字、31 个工具描述约 1.4K token、快照各段各占多少；修了转达的包会被图片上限**白扣**、私聊自送闸从来认不出自己发的话、多人说话时当前说话人被人物卡上限截掉；人物卡上限外的人也有一条一句话摘要（印象 → 最近知道 → 还没档案）。 |
| **`0.13.0-beta.1`** | **记忆只有字面，但要字面得好用**：人物事实不再只按时间排——同一批里 agent 写的话题，会把相关事实挂上话题号，渲染时**正在聊的那件事相关的排前面**（话题命中 > 词面重叠 > 时间）；`onebot_recall` 多一档 `topic`，问「上次显卡那事后来怎么定的」能直接落到话题结论上，而不是翻三千条原话。**点名从“可选”改成“默认就要写”**：旧文案把点名讲成了代价（点了名就只在这些人也在的群出现），理性读者自然不点；现在说清这是默认动作，并补两条规则（只点主角、号码从上下文取）。**点名失败按隐私算**：以前写名字会被静默丢成“没点名”、跨群照念，现在整条锁进当前会话，回执还会明说为什么。**侧栏多了一块「OneBot 日志」面板**：实时看上下游在干什么（只读、脱敏、不落盘）。 |
| **`0.12.6`** | **上下文里看得见“谁在说话”了**：人物卡以前只认显式传进来的说话人，而唤醒路径从来不传——线上一条人物卡都没有，只有花名册。现在从批次里认出说话人，而且**把这一批说过话的人都列出来**（每人一张精简卡：身份、印象、最近 3 条事实、未兑现的承诺），超出 5 人写一句还有几个；只有一个人说话时仍给完整卡。**@ 别的机器人不再叫醒它**：官方 `mentions` 里的 `bot:true` 意思是“被 @ 的是个机器人”，不是“是我”——旧判定把这个当成自己被 @，还把那一段 at 映射成自己，时间线里凭空出现一条「@dsh-hub」，看起来就像你 @ 了它。**心跳不进时间线**：`meta_event` 只记一笔账，不再占内存环、不再落盘（真机 2644 条事件里 2579 条是心跳）。**只读请求不再被“礼貌地骗一下”**：relay 预设把 `fetch_*` 也当只读，下游插件拿得到数据，而不是收到一个 `captured: true` 的空壳。 |
| `0.12.6-beta.2` | **只读请求不再被“礼貌地骗一下”**：relay 预设把 `fetch_*` 也算只读（`fetch_emoji_like` 名字不带 `get_`，以前掉进 `capture`，hub 只记账不执行、还给下游回一个“成功但空壳”——下游拿不到数据，事后连日志都翻不出来）。现在不加任何配置就回真数据。 |
| `0.12.6-beta.1` | **心跳不再进时间线**：`meta_event`（30 秒一次的心跳与生命周期）以前和群消息走同一条路进内存环与落盘文件，真机上能占掉四分之一，把 `recent(N)` 这类按条数取的窗口挤成几分钟有效内容。现在只记一条账，`onebot_hub_status` 的 `meta.agoMs` 直接告诉你最后一条心跳在多久之前。 |
| **`0.12.5`** | **表情包可以交给第三方插件**：`memes.engine` 三档——`builtin`（自带库）/ `plugin`（整个交给外部插件：清单不注入、`onebot_memes` 不注册、`reply` 的 `memes` 不可用）/ `both`（两套并存、各数各的）。工具名可配可探测，指导语只列名字、不替别人的工具承诺能力。**自带库的清单多了「新入库」一块**（`memes.newShown`，默认 10）：新收的表情以前被 `topK` 挡在清单外，永远想不起来用。**`agent.keepTools`**：按名字放行额外的全局工具（默认空，拼错的名字会被忽略而不是让整轮挂掉）；**`agent.hidePromptSections`**：遮蔽别的插件塞进提示词的段落。另：README 补了 token 消耗参考（真实测试群的一组数）。 |
| **`0.12.4`** | **上游只剩三格**：类型（OneBot / QQ 官方机器人）、连接方式（反向 / 正向 WS）、地址——老键 `upstreamListen` / `upstreamUrl` 照旧读，hub 自己推出这三格。**「让下游干活」也算这一轮动过手**：注入下游、执行管理动作、发媒体、建删任务都不再被当成沉默（只读查询、预测、预演仍然算），连续两轮没留痕才回休眠。**一次 `onebot_invoke` 里的两个身份分开讲**：说话人（`user_id`，下游按它判权限）与链路（默认探针、可 `link:"real"`），回执第一行直接答「哪条链路 / 谁说的 / 回复进不进群」。**可以遮蔽别的插件塞进提示词的段落**（`agent.hidePromptSections`，默认空）：用来去掉对 QQ 场景没用的全局注入（例如 `raw-html-v2:vcp` 那套 HTML 渲染协议）。自带人设「蓝色大肥鱼」换成网友后来写的第二人称版（10 条知识）。另加：官方通道喂下游三修、表情表换成 QQ 客户端那份（329 条）、群通知进群会话、长回复不再被砍。 |
| `0.12.4-beta.2` | **「让下游干活」也算这一轮动过手**：注入下游、执行管理动作、发媒体、建删任务都不再被当成沉默（只读查询、预测、预演仍然算），连续两轮没留痕才回休眠——数字没动，只改了「留痕」的定义。**一次 `onebot_invoke` 里的两个身份分开讲**：说话人（`user_id`，下游按它判权限）与链路（默认探针、可 `link:"real"`）各自说清，回执第一行直接答「哪条链路 / 谁说的 / 回复进不进群」，措辞里不再出现「另一个账号」。 |
| `0.12.4-beta.1` | **上游配置收成三格**：一个类型（OneBot / QQ 官方）、一个连接方式（反向 / 正向 WebSocket）、一个地址——老配置照旧读，不用改。**官方通道开始能喂下游**：官方那种 `ROBOT1.0_…` 长 id 投给下游前换数字、补上 OneBot 必填的 `font`（少这一个字段下游会把整条事件静默丢掉）、「这个人是谁」三条查询（成员信息 / 陌生人 / 群信息）改由枢纽用档案本地答——下游插件解析 @ 不再失败。**表情表换成 QQ 客户端那份**（329 条），表情回应的编号按真机校准分开记。**群里的通知终于进群会话**（撤回、戳一戳、被禁言、进群退群、表情回应以前全落在 `other:notice`，一个都看不见）。**长回复不再被砍**：文字超过条数上限时并进上一条，而不是丢掉尾巴。另外快照里写明哪个工具放行了哪些动作，`cross` 关着时模型看不到 `onebot_session`。 |
| `0.12.3` | 官方接口这一轮全部是"真机撞出来的"：**全量群消息**能接了（群里别人聊的话也进时间线，但不会把 agent 叫醒——@ 的判定改用官方给的 `mentions`，不再靠正文里那个 `<@…>`），没见过的事件会留样本方便对名字；**回话不再被当成"主动消息"**（没写引用就自动引用最近那条进来消息，主动失败时把"为什么成了主动"写清）；**错误文案不再被吞**（官方只写 `message`，枢纽以前读 `msg`，模型只能看到"未知 retcode"）、HTTP 状态码不再直接当 retcode（404 会被读成"这能力不存在"）；**撤回**打对了端点并记住了消息发在谁身上；一次参数错（1400）不再把整条能力标成"不支持"，能力白名单在设置页改成了勾选项。 |
| `0.12.2` | 修 **`segment` 模式从来没把图送进 prompt**（issue #2）：图片能力探测以前探不到就当“不能看图”，`segment` 直接跳过；而且图和文字走两条路，快照常拍在图片落地之前。现在只有宿主**明确**声明不支持才跳过（探不到一律按“能”试，真不能由宿主在提交时报错），`segment` 会等图片落地（`vision.segmentWaitMs`，默认 1.5 秒），跳过原因记在 `vision.lastSkip` 里、`onebot_hub_status` 可见。另：`describe` 空回复的错误现在带模型名与流里的内容。 |
| `0.12.1` | 修 **QQ 官方通道在群里收不到消息**：官方不会把那个 @ 放进 `content`（正文可能只剩一个空格），枢纽据此判不出“在叫我”，群里一条都不唤醒——现在群消息一律补一个指向 `self_id` 的 at 段，并记住 `READY` 里的机器人 openid，正文里出现它时映射成 `self_id`。顺带修：两个会话互相递话会死锁（递送最多等对面 1.2 秒，`cross.wakeGraceMs`）、`onebot_session` 的 `list` 在官方通道下列不出任何会话（本地旧号残留 + 数组当对象取键）、README 里工具数与实验性标注。 |
| **`0.12.0`** | **正式版**。这一版把三样东西凑齐了：**会话之间转达**（含会话目录与外部会话名册，实验性、默认关）、**定时任务**（`onebot_task`，宿主管时钟，到点由枢纽叫醒目标会话）、**上游可换 QQ 官方机器人**（实验性，扫码绑定）。外加语音合成六种服务商、语音段、红包识别、跨会话读取按受众判、设置页吸顶与宽度自适应、按第三方审查报告修掉 70 处。三处实验性功能在文档里都标了出来——它们的边界还在收，接口可能变。 |
| `0.12.0-beta.7` | **定时任务**（`onebot_task`）：群或私聊里排一句话，到点由枢纽把提醒投回那个会话，由那边的它自己决定说什么——不是群发闹钟。四种写法 `at:` / `after:` / `every:` / `every:daily@08:00`；`target` 省略就是叫醒本会话。总机会话不注人格、不注记忆、不注目录，只收一行信号。**上游可换 QQ 官方机器人**（`upstreamType: official`，实验性）：扫码或手填 AppID/AppSecret，官方事件在枢纽里被装成一个假 OneBot 实现端，时间线、档案、记忆、策略一行没改。修：官方通道回复打的是虚拟号（真机上被判「用户已注销」）、总机会话 id 从没真正钉住导致排期指向空会话、`schedule` 服务在启动那一刻取不到、同一次到点被投两遍。 |
| `0.12.0-beta.6` | **按第三方审查报告全盘过了一遍**：修 3 个 P0、17 个 P1、38 个 P2、12 个 P3，驳回 6 处并写明理由（有报告自己看错的，也有"改严的代价反而更大"的）。集中在三类：跨会话可见性判定、资源预算（内存 / 文件 / 句柄 / 字节上限）、以及"判错一次就永久停机"的不对称代价。 |
| `0.12.0-beta.5` | **看得见门牌号**：`cross.enabled` 打开后，群和私聊的目录直接进提示词（`cross.directory` 三档：不列 / 群号人数 / 再加一句群印象），它才谈得上主动串门，而不是等你点名；私聊里能看到全部私聊编号，群里只报数量——群号是谁都看得见的半公开信息，私聊名册不是。指导语同时允许它说一句"从哪儿听来的"（这句反而更像人），只保留隐私那条边界。修：外部会话开线后地址被丢成空串（对面回话找不到人）、`agent.groups` 写裸号码被静默丢掉、`cross.channelSilentMs: 0` 被打回 10 分钟。 |
| `0.12.0-beta.4` | **出声**：`onebot_reply` 多了语音段（`record`，可给本地文件 / URL / `base64://`，发不出去会指路）；**语音合成**接 OpenAI 兼容、小米 MiMo（Token Plan / 按量付费）、MiniMax（国内 / 海外）、火山方舟、豆包语音，或交给第三方插件的语音工具——音色、语速、格式、参考音频都能配，服务商选了就替你填地址与形状。**跨会话读取按受众判**：群会话读不到私聊，私聊只能读自己那条，白名单默认吃超管名单。设置页标题与工具条吸顶，滚到哪都够得着保存。百炼试过但实测不通用，已下线（旧配置会退回自定义）。 |
| `0.12.0-beta.1` | **会话之间转达**（实验性）：一个会话的 agent 能把图片、小程序卡、合并记录递给另一个会话，两边在同一根线上来回说几句（每方 6 句 / 30 分钟 / 10 分钟沉默即冷）；私聊里的话只能转述、原文默认不许搬，转述过隐私词表。工具 `onebot_session` 是全局的，**默认关**。beta.2：说明改成非枢纽会话也读得懂的措辞，字条会先报一句包里有什么。beta.3：修 `onebot_session` 认不出"我自己"（宿主给的会话 id 是编码过的，被当成外部会话拒绝）；被 write 闸拒时多指一句"递内容走 `onebot_session`，不必放行"，并在提示词里要求被拒就停、不要翻插件源码找配置 |
| `0.11.0` | **启动提速**：把三处同步 IO 挪出启动路径（大库实测"读回历史"47.7 s → 0.24 s）；**记忆系统改为三层心智**（活跃层 / 长期记忆＝事件索引 / 档案带），删掉群档案里的 highlights，默认隔离档位 `scoped` → `balanced`；记忆每一行带出处、日期与相关群友 |
| `0.10.0` | 版本号规则改为 `x.y.z`；设置页布局自适应（窄容器自动堆叠）；记忆按人隔离 |
| 更早 | 见 [Releases](https://github.com/Funny1Potato/dsh-onebot-hub/releases) |

## English

A DeepSeek Harness plugin that puts DSH on an OneBot v11 bus: LLOneBot / NapCat / go-cqhttp on top, any number of NoneBot or other OneBot implementations below.

> **Already running a NoneBot bot and have no use for DSH?**
> Then this plugin won't solve your problem — it isn't a chatbot itself, it's the socket that puts a
> **DSH agent** and a visible OneBot bus together. If you just want a bot that chats, install
> [nonebot-plugin-aigf-master](https://github.com/Funny1Potato/nonebot-plugin-aigf-master):
> memory, persona, memes and when-to-speak are all built in.
> Read on only if you want **DSH in the group**, or want to **see what actually happens on the bus**.

- **Upstream** — dial or listen for the real implementation, so the agent sees every event and has every action available.
- **Downstream** — serve or dial downstream links and **relay events verbatim**, so existing bot plugins keep working unchanged.
- **Observer** — a full timeline of every message plus a ledger of what each downstream bot did, exposed to the agent as 31 `onebot_*` tools (30 in hub sessions + 1 global).
- **Agent** — wake logic, layered memory (active / long-term index / person / group / topic), persona presets, per-group quotas.
- **Cross-session relay** (off by default, stable since `0.12.0`; marked experimental) — one session's agent hands a picture, a mini-program card or a merged forward to *another* session, then both sides keep talking on the same short-lived channel; private-chat originals are never moved verbatim into a group, only paraphrased and filtered.

Install: `dsh plugin --profile <profile> add dsh-onebot-hub`. Configuration, commands and behavior notes are in Chinese above, and every config key is documented in [docs/config.md](docs/config.md).

## License

[MIT](LICENSE)
