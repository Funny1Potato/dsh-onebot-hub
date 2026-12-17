/**
 * 浏览器半侧：在「设置」里长出一个 **OneBot 枢纽** 页，直接编辑本插件的全部配置项。
 *
 * 为什么要自己写页面（而不是等宿主自动生成表单）：
 *  宿主 `@deepseek-ai/dsh-settings` 只会把**带 `volatile` 的字段**做成"可写字段"
 *  （`volatileForm()`），并把它们经 `settings` 命名空间交给客户端；但它
 *  `README.md:39` 明说「no shipped client does so yet」——**没有任何已发布客户端
 *  会按 schema 自动生成表单**。`ui-plugin-manager` 那边同理：只有当某个
 *  `plugins.row.config` 注册者点名这一行时，行详情页才存在。所以页面必须自带，
 *  否则设置里什么都看不到（这正是本插件曾经"配置页没了"的原因）。
 *
 * 这个文件（`lib/client.js`，与 profile 里其它客户端插件同位置）由宿主
 * `dsh-client-modules` 按 `package.json` 的 `dsh.client` + `exports['./client']`
 * 挂在 Loader 那一行上，**不经构建**：它是普通的模块加载器声明，不能出现 ESM
 * `export`。React 从模块表里取（`require('react')`），样式只用宿主主题 token
 * （`--dsw-alias-*`），不 require 任何 Harness 客户端包。
 *
 * **写法约束（踩过的坑，都拿别的插件对齐过）**：
 *   · 模块形状照抄 profile 里的既有客户端插件：`factory: (require) => {...}` 里
 *     自建 `module/exports`，末尾 `exports.apply = apply; exports.inject = inject;
 *     return module.exports;`；
 *   · `apply` **绝对不许抛**——`boot-client.ts:83` 的门禁是逐条看 fiber 状态，
 *     非 `active` 就 `web boot: N entries did not activate`，桌面壳会直接放弃启动
 *     （这一次就是这样把整个 App 拖死的）。槽位注册失败必须是"上报 + no-op disposer"，
 *     照既有插件的写法 `() => { try { return ctx.slots.register(...) } catch { return () => {} } }`；
 *   · 宿主对动态客户端半侧公开的 React 面只保证 `createElement` / `useState` /
 *     `useEffect`：只用这三个 + 下面的 `safeMemo`（`useMemo` 在才用，不在就直接算）；
 *   · 订阅、快照、渲染任何一步出错都**必须变成页面上的文字**，
 *     绝不能让它 throw 出去——槽位条目一崩整页就是白的（`slot entry crashed in '<slot>'`）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-onebot-hub',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    /**
     * 自诊断：把浏览器侧的错误送回宿主（宿主侧见 `lib/client-probe.js`）。
     *
     * 正常情况宿主已经在 `<head>` 里装了探针（`globalThis.__ONEBOT_HUB_PROBE__`，
     * 它在任何模块 bundle 之前执行，能抓到"bundle script failed to load"这类最要命的错误）。
     * 这里只是**兜底**：探针不在（老宿主、注入没生效）时自己装一个最小的，
     * 保证"页面为什么是白的"这件事至少有一条回传路径，而不是只躺在用户的控制台里。
     */
    const diagnostics = (() => {
      try {
        const existing = globalThis.__ONEBOT_HUB_PROBE__;
        if (existing && existing.ok) return existing;
        const buf = [];
        let timer = null;
        const flush = () => {
          if (timer) return;
          timer = setTimeout(() => {
            timer = null;
            if (buf.length === 0) return;
            const items = buf.splice(0, buf.length);
            try {
              fetch('/onebot-hub/client-report' + location.search, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ source: 'client.js fallback', href: String(location.href).slice(0, 300), items }),
                keepalive: true,
              }).catch(() => {});
            } catch (err) {
              /* 上报失败绝不影响页面 */
            }
          }, 300);
        };
        const push = (kind, msg, extra) => {
          if (buf.length > 100) return;
          const item = { at: Date.now(), kind: String(kind).slice(0, 40), msg: String(msg == null ? '' : msg).slice(0, 1400) };
          if (extra) item.extra = String(extra).slice(0, 1400);
          buf.push(item);
          flush();
        };
        try {
          window.addEventListener('error', (ev) => {
            const target = ev && ev.target;
            if (target && target !== window && target !== document && (target.src || target.href)) {
              push('resource', `资源加载失败：${target.tagName || ''} ${target.src || target.href}`);
              return;
            }
            push('error', (ev && ev.message) || 'unknown', (ev && ev.error && ev.error.stack) || '');
          }, true);
          window.addEventListener('unhandledrejection', (ev) => {
            const reason = ev && ev.reason;
            push('rejection', (reason && reason.message) || reason, (reason && reason.stack) || '');
          });
          const origError = console.error;
          console.error = function (...args) {
            try {
              push(
                'console.error',
                args
                  .map((arg) => {
                    if (arg instanceof Error) return `${arg.message}\n${arg.stack || ''}`;
                    if (typeof arg === 'string') return arg;
                    try {
                      return JSON.stringify(arg);
                    } catch (err) {
                      return String(arg);
                    }
                  })
                  .join(' '),
              );
            } catch (err) {
              /* 忽略 */
            }
            return origError.apply(console, args);
          };
        } catch (err) {
          /* 忽略：监听器装不上也不该拖垮页面 */
        }
        const probe = { ok: true, report: push, dump: () => buf.slice() };
        globalThis.__ONEBOT_HUB_PROBE__ = probe;
        return probe;
      } catch (err) {
        return { ok: false, report: () => {}, dump: () => [] };
      }
    })();
    const report = (kind, msg, extra) => {
      try {
        diagnostics.report(kind, msg, extra);
      } catch (err) {
        /* 诊断通道本身绝不许抛 */
      }
    };
    let reportedOnce = false;
    report('client-half', `factory 已执行（探针来源：${diagnostics.ok ? 'globalThis' : '不可用'}）`);

    let React;
    try {
      React = require('react');
    } catch (err) {
      report('client-half', `require('react') 失败：${err?.message ?? err}`, err?.stack);
      React = undefined;
    }
    /** 没有 React 就没有页面：`h` 退化成空元素，apply 会在入口如实上报后安静退出。 */
    const h = React && typeof React.createElement === 'function' ? React.createElement : () => null;

    /** 配置路径保持不变；导航和组名只是显示层。 */
    const FAMILY_LABELS = {
      agent: 'Agent（会话代理）',
      capability: '能力面（只读 / 写 / 危险闸门）',
      media: '媒体落地（图片、语音、文件）',
      turns: '回合配对',
      learn: '用法学习（下游会吃什么消息）',
      code: '下游源码范围（多条；agent 需要时取）',
      cards: '会话卡落盘',
      members: '成员名解析',
      vision: '看图（M14-V：描述 / 内容段）',
      persona: '人设与预设',
      chatCommands: '聊天管理命令',
      memes: '表情包库',
      anime: '二次元识别',
      imageGen: '生图',
      tts: '语音合成（TTS）',
      memory: '记忆与隔离',
      official: '上游：QQ 官方接口',
      upstream: '上游连接', downstream: '下游连接', routing: '投递与路由',
      probe: '探针隔离', cross: '会话间转达', retention: '保留期', storage: '存储与诊断',
    };
    const SETTINGS_AREAS = [
      { id: 'connection', label: '连接', heads: ['upstream', 'official', 'downstream', 'routing'] },
      { id: 'agent', label: 'Agent 与权限', heads: ['agent', 'capability', 'chatCommands', 'code', 'cross', 'probe', 'turns', 'learn'] },
      { id: 'memory', label: '记忆与人设', heads: ['memory', 'persona', 'cards', 'members'] },
      { id: 'media', label: '媒体与扩展', heads: ['media', 'vision', 'imageGen', 'tts', 'memes', 'anime'] },
      { id: 'ops', label: '运维', heads: ['storage', 'retention'] },
    ];
    const settingHead = (field) => {
      if (field.path.length > 1) return field.path[0];
      if (field.key === 'enabled' || field.key.startsWith('upstream')) return 'upstream';
      if (field.key.startsWith('downstream')) return 'downstream';
      if (['persist', 'storageDir', 'logFrames'].includes(field.key)) return 'storage';
      return 'routing';
    };
    const UPSTREAM_ORDER = ['enabled', 'upstreamType', 'upstreamMode', 'upstreamAddress'];
    const upstreamRank = (key) => {
      const i = UPSTREAM_ORDER.indexOf(key);
      return i < 0 ? UPSTREAM_ORDER.length : i;
    };
    const settingArea = (head) => SETTINGS_AREAS.find((area) => area.heads.includes(head)) || SETTINGS_AREAS.at(-1);

    /**
     * **每一个**配置项的界面文字：`label` 是中文名，`note` 是一句话说明"这项到底管什么、
     * 改了会怎样"。键是**完整配置路径**（`agent.mode` 而不是 `mode`）——按最后一段查表会撞车
     * （`enabled` / `limit` / `timeoutMs` 在好几族里都有，含义完全不同）。
     *
     * **严格 JSON**（双引号、无注释、无尾逗号）：`test/load-check.mjs` 会用括号配对把它抠出来
     * `JSON.parse`，再和**真实 schema 的叶子清单**对账——少一个字段、多一个不存在的字段，
     * 或者哪条没写中文，测试都直接红。新增配置项时**必须同时在这里补一条**。
     *
     * 客户端半侧没法 import 宿主代码（combo 脚本是各包 `client.js` 的经典脚本拼接，不经打包器），
     * 所以这张表只能自己维护；靠上面的对账测试防漂移。
     */
    const FIELD_TEXT = {
      "enabled": { "label": "总开关", "note": "关掉后整条链静默：不连上下游、不喂模型。profile 里写 false 就等于停用本插件。" },
      "upstreamMode": { "label": "连接方式", "note": "正向 = 我们连到实现端给的地址；反向 = 我们开着端口等实现端连进来（LLOneBot / NapCat 默认是反向）。" },
      "upstreamAddress": { "label": "地址", "note": "反向写 host:port（可带路径），如 127.0.0.1:8765/onebot/v11/ws；正向写完整地址，如 ws://127.0.0.1:3001。" },
      "upstreamUrl": { "label": "上游地址（旧键）", "note": "旧配置里（我们拨出去）的那个地址。现在已经由「连接方式 + 地址」表达；这格只在自动迁移时会用到，改它不会生效。" },
      "upstreamSelfId": { "label": "上游账号", "note": "上游实现端登录的 QQ 号；用来认出\"哪条消息是我们自己发的\"。留空 = 连上后自动认（握手头 / 事件 / get_login_info），下游\"不写对方账号\"的目标也会自动跟着它。" },
      "upstreamNickname": { "label": "上游昵称", "note": "上游账号的昵称（备用，昵称识别时用）。" },
      "upstreamListen": { "label": "反向监听地址（旧键）", "note": "旧配置里（它拨进来）的那个地址。现在已经由「连接方式 + 地址」表达；这格只在自动迁移时会用到，改它不会生效。" },
      "upstreamAccessToken": { "label": "上游 access token（凭据）", "note": "留空 = 不校验；设了就要求 Bearer 或 ?access_token=。不回显明文。" },
      "downstreamAccessToken": { "label": "下游 access token（凭据）", "note": "校验下游拨入/推事件时的 token，留空 = 不校验。不回显明文。" },
      "upstreamType": { "label": "上游类型", "note": "这个插件从哪儿收消息：OneBot v11 实现端（LLOneBot / NapCat 这类）或 QQ 官方机器人开放平台。下游那条 OneBot 面两种都一样，不用改。" },
      "official.appId": { "label": "应用 appId", "note": "QQ 机器人开放平台的 AppID（纯数字）。开放平台只支持接一个机器人，所以这里只填一个。扫码绑定的话这格会自动填上（存在插件状态里，不回显）。" },
      "official.appSecret": { "label": "appSecret（凭据）", "note": "开放平台的 AppSecret，用来换 access token（有效期约 2 小时，自动续）。不回显明文。" },
      "official.sandbox": { "label": "沙箱环境", "note": "开 = 连 sandbox.api.sgroup.qq.com（只能在开放平台配置的沙箱群里测试）；关 = 正式环境。" },
      "official.intents": { "label": "订阅位（实验）", "note": "0 = 用内置的「群与私聊」位（正常情况别动）。开机器人后台的某些能力后如果收不到群消息，可以在这里填订阅位的十进制值试试；改完要重启宿主。" },
      "downstreamTargets": { "label": "下游目标（可多条）", "note": "一条 = 一个下游连接。类型四种：ws-dial（我们拨过去）｜ws-listen（我们监听、对方拨进来）｜http-api（我们提供 HTTP API）｜http-post（我们把事件 POST 给对方）。地址统一写 host:port/path（scheme 可省，按类型补 ws:// 或 http://）；对方账号留空 = 与上游账号相同；取消勾选 = 这条先不连（配置留着）。空 = 没有下游。可选字段：probeSelfId = 这条目标**自己的探针账号**——写了它就等于一次声明两条链路：主链路照旧，另加一条 probeOnly 的探针链路（**地址与本条相同、只有对方账号不同**，共用本条的地址/口令/下游组，id 是 `<id>~probe`），不用写两条必须互相对齐的条目；下游那侧要按这个账号再连一条（NoneBot 按 self_id 注册，同 id 第二条会被踢掉）；probeOnly=true 表示这条链路只收 onebot_invoke 的注入、不收上游真人消息（配合探针隔离的 link 档）；downstreamId 用来声明\"哪几条链路是同一个下游\"（缺省 = 对方账号），状态与时间线都带上它。" },
      "preset": { "label": "策略预设", "note": "决定谁管链路、事件怎么投：relay 管理者+透传 / solo（事件不给下游）｜shadow（只观察：hub 不叫模型、不代答、不发消息）｜bridge（下游 send_msg 真发上游，同时广播给其它下游）｜fabric（下游 send_msg 只广播给其它下游，不惊动 QQ）。" },
      "deliveryMode": { "label": "投递模式", "note": "事件投给下游的方式：transparent 原帧重签 / replay 按目标账号重放 / synthesize 合成事件。" },
      "broadcast": { "label": "广播到所有下游", "note": "一条入站消息是否投给每条下游链路（关掉只投给首个可用链路）。" },
      "readonly": { "label": "只读（hub 不动作）", "note": "打开后 hub 自己绝不动作：不唤醒 agent（不花 token）、不代答聊天命令、也不发消息；事件照旧广播给下游。shadow 预设自带打开；只能打开，关不掉预设自带的那份。" },
      "deliverMessageSent": { "label": "也投递 message_sent", "note": "打开后把\"自己发的消息\"也当事件投给下游（默认关，防回声）。" },
      "virtualizeMessageId": { "label": "虚拟化消息 id", "note": "关闭时安全整数尽量透传，不透明或撞号的编号转成数字；打开后每条下发消息都分配新号，回复、撤回、表情回应跟随原消息的下游编号。" },
      "reconnectInterval": { "label": "重连间隔（ms）", "note": "下游断线后多久重拨一次。" },
      "requestTimeout": { "label": "action 超时（ms）", "note": "等实现端回 echo 的上限，超时返回 1200 错误。" },
      "heartbeatTimeout": { "label": "心跳超时（ms）", "note": "监听端多久没收到任何帧就判定上游掉线并断开。" },
      "downstreamHeartbeatMs": { "label": "下游心跳间隔（ms）", "note": "枢纽主动向下游发心跳的频率。" },
      "echoWindowMs": { "label": "echo 配对窗口（ms）", "note": "回合配对时，在这段时间内找下游的应答。" },
      "maxHop": { "label": "最大跳数", "note": "防环：事件已带的跳数达到它就停止转发。" },
      "actionPolicy": { "label": "action 策略（JSON）", "note": "JSON：逐 action 的允许/拒绝规则（与 capability 白名单一起生效）。" },
      "logFrames": { "label": "打印帧日志", "note": "打开后每个 OneBot 帧都写日志，排查用（量很大）。" },
      "persist": { "label": "落盘", "note": "关掉后时间线/记忆/表情包都不写盘，重启即空（调试用）。" },
      "storageDir": { "label": "存储目录", "note": "留空 = 用宿主 profile 下的默认目录；所有 jsonl 与媒体 blob 都在这里。" },
      "agent.mode": { "label": "代理模式", "note": "assist 平时休眠、被叫到才醒（醒了就持续参与一会儿）/ observer 只看不说（不喂模型）/ active 休眠时每 5 分钟看一眼有没有新消息。" },
      "agent.batchSize": { "label": "一批最多几条", "note": "激活状态下攒够这么多条就唤醒一次；休眠时收到的话只是攒着（下次醒来一起看）。" },
      "agent.batchMs": { "label": "攒批等待（ms）", "note": "激活状态下从第一条新消息算起，等这么久就把这一批交给模型。" },
      "agent.maxActive": { "label": "同时活跃的会话数", "note": "超过就按最近活跃淘汰，防会话池无限涨。" },
      "agent.idleDisposeMs": { "label": "空闲回收（ms）", "note": "会话多久没动静就释放它的 agent（下次再建）。" },
      "agent.tickMs": { "label": "调度节拍（ms）", "note": "批量窗口、激活超时与社交能量的检查频率。" },
      "agent.silenceWhenDownstreamResponded": { "label": "下游答过就闭嘴", "note": "打开后下游 bot 已应答的消息不再喂模型（命令静默）。" },
      "agent.wakeOnPrivate": { "label": "私聊也唤醒", "note": "打开时私聊每条都算被叫到（立刻醒）；关掉后私聊只转发、不叫模型。" },
      "agent.wakeOnNotice": { "label": "通知类也唤醒", "note": "戳一戳、群名片变更等 notice 是否也叫模型（默认关）。" },
      "agent.speakAssistantText": { "label": "把回复文本当发言（老行为）", "note": "默认关：发言一律走 onebot_reply 工具，模型写在回复里的文字只是内部草稿、不发进聊天；打开才恢复『文本兜底＝发言』的老行为。" },
      "agent.awakeMs": { "label": "激活空转上限（ms）", "note": "最后一次有人说话或它自己回话之后，这么久两边都没动静就回到休眠；0 = 不超时（一直挂着激活状态）。" },
      "agent.activeTickMs": { "label": "active 判断间隔（ms）", "note": "active 档休眠时每隔这么久看一眼该会话有没有新消息，有就唤醒一次。" },
      "agent.unattended": { "label": "没人看着时", "note": "云端或无人值守时碰到需要人点一下的确认（权限审批、选择题）怎么办：deny / auto = 在建会话时把审批策略直接设成 never（模型拿不到 sandbox_permissions，提权这条路根本不存在），二者的区别只在 old 兜底监听上是拒绝还是自动同意；ask = 挂着等人（只在确定有人看着时用）。只对枢纽自己拉起的群/私聊会话生效。" },
      "agent.permissionPreset": { "label": "枢纽会话的权限预设", "note": "留空 = 用 DSH 的默认预设。填了就每次建会话时把这个预设设给枢纽会话（例如 danger-full-access），用来解决「沙箱太窄、干不了活」——注意这只是放宽沙箱，提权入口仍然被上面的 never 拆掉了。预设名以设置→权限里列出的为准，拼错只记日志、不影响聊天。" },
      "agent.guidance": { "label": "追加指导（每轮注入）", "note": "写在这里的话每轮都作为系统段进模型，用来调语气、加规矩。" },
      "agent.defaultModel": { "label": "默认聊天模型", "note": "留空跟 DSH 系统默认路由；从 DSH 的模型清单里选一个就以它为默认，会话里 /model default 也复位回它。清单取不到时退回手写。" },
      "agent.defaultVisionModel": { "label": "默认识图模型", "note": "留空用系统默认模型；选一个就以它为看图默认，会话里 /vmodel 仍然可以覆盖。" },
      "agent.defaultReasoningEffort": { "label": "聊天思考强度", "note": "留空时，跟随系统的聊天模型沿用 DSH 的强度；单独选的模型用自己的默认档。" },
      "agent.defaultVisionReasoningEffort": { "label": "识图思考强度", "note": "只用于生成图片描述。留空用识图模型的默认档，不影响聊天。" },
      "agent.groups": { "label": "群白名单", "note": "只有列出的群才会调模型（没列的群 @ 也不理）；每条可单独选模式，留「跟随全局」就用上面的代理模式。额度也在这张名单里逐行配：点开该行的「额度」填计算方法（按 token / 按钱）、单价、日月上限与报数口径；不填＝不限。**上游选「官方接口」时以下两张名单都不生效**——能收到哪些群由开放平台决定。" },
      "agent.privates": { "label": "私聊白名单", "note": "只有列出的 QQ 号才会调模型；同样可单独选模式，也能逐行填额度（同群白名单）。两张名单都是白名单制：清空 = 全部静音。上游是官方接口时这张名单不生效（开放平台那边已经限定了能私聊谁）。" },
      "agent.tasks.enabled": { "label": "定时任务", "note": "允许用 onebot_task 排提醒。关掉后不再叫醒目标会话，不删除已有排期。需要宿主 schedule 服务。" },
      "agent.tasks.resetEvery": { "label": "总机会话轮换", "note": "定时任务共用一个永不回收的总机会话，每次触发会让它的上下文增长。填 N（>0）表示累计触发 N 次后换一条新会话并把所有排期搬过去；0 = 永不轮换。" },
      "agent.steer": { "label": "激活期插话", "note": "打开时，回合没跑完就来的新消息会直接插进正在进行的回合（模型下一步就能看到）；关掉则排队等这一轮说完再看。" },
      "agent.replyGapMs": { "label": "多条消息的间隔（ms）", "note": "一次 onebot_reply 拆成多条时，条与条之间等这么久（像人在一句句打字）。0 = 连发不带停顿。" },
      "agent.replyMaxText": { "label": "一次回复最多几条文字", "note": "只限文字消息的条数——图片不占额度（图另有上限）。超出部分不发送，并在工具回执里如实告知模型。" },
      "agent.replyMaxImages": { "label": "一次回复最多几张图", "note": "图片/表情包的条数上限（每张各自发一条消息）。0 = 不限。" },
      "capability.writeAllow": { "label": "写操作白名单", "note": "勾上就放行（撤回、点赞、改群名片…）。也可以「手写 JSON」填 glob，比如 send_* 命中一切发送。空 = 全部拒绝。" },
      "capability.dangerAllow": { "label": "危险操作白名单", "note": "会直接作用到别人身上的动作（禁言、踢人、退群、重启实现端）。默认全拒，勾一个开一个。" },
      "capability.exposeSensitive": { "label": "回显敏感字段", "note": "打开后只读查询里带 token 之类字段（默认关，防泄漏）。" },
      "capability.cache": { "label": "只读查询缓存", "note": "打开后 get_group_info 之类有 TTL 缓存，返回里 source=cache。" },
      "capability.probe": { "label": "主动探测能力", "note": "启动后自测哪些 action 可用，结果进 onebot_caps。" },
      "capability.downstreamReads": { "label": "下游只读查询", "note": "允许把下游链路也当作实现端来查。" },
      "capability.callTimeoutMs": { "label": "只读查询超时（ms）", "note": "单次 action 调用的等待上限。" },
      "capability.probeTimeoutMs": { "label": "探测超时（ms）", "note": "能力自测里每个 action 的等待上限。" },
      "media.enabled": { "label": "媒体落地", "note": "关掉后图片/语音/文件都不落地，也就没有 durable ref。" },
      "media.keepBytes": { "label": "保留原始字节", "note": "打开后 blob 存字节，上游 URL 过期也不影响引用。" },
      "media.transcribe": { "label": "语音转写", "note": "试实现端的转写能力；拿不到就如实说\"听不了\"，不猜内容。" },
      "media.maxBytes": { "label": "单文件字节上限", "note": "超过就只记元信息不落地、不进宿主附件（语音/视频/文件走这条）。图片不受此限：大图总会落 blob（识图要原图，超大的图看图前会先压小），只是不进模型主请求。" },
      "media.fetchTimeoutMs": { "label": "取媒体超时（ms）", "note": "下载图片/语音的等待上限。" },
      "turns.windowMs": { "label": "配对窗口（ms）", "note": "入站消息之后多久内，下游的 send_* 才算它触发的。" },
      "turns.retain": { "label": "保留回合数", "note": "内存里最多留多少条回合记录。" },
      "probe.isolation": { "label": "探针隔离", "note": "off 不隔离；time 在探测窗口内暂缓投递该会话的真人消息，结束后按原序补发；link 默认走探针链路（配置 probeSelfId 或 probeOnly），也可显式选真实链路。完全没有探针时自动选路退回 off；显式指定的链路不存在则拒绝。" },
      "probe.windowMs": { "label": "探测窗口（ms）", "note": "time 档：注入之后多久算这个会话的独占窗口。窗口内的真人消息只是晚到，不会丢。" },
      "probe.maxQueued": { "label": "窗口排队上限", "note": "安全阀：排到这个数就立刻按原序补发，绝不吞消息。" },
      "probe.capture": { "label": "探针链路只捕获不转发", "note": "link 生效时，默认只记录探针链路的 send_*。关掉后走常规出站策略，回复可能发到 QQ。" },
      "retention.days": { "label": "原始报文保留天数", "note": "清理过期原文、索引、媒体、时间线和回合记录（含内存和落盘副本）。0 不自动清理这些数据。话题原文附件的保留期单独设置。" },
      "retention.cleanupIntervalMs": { "label": "清理间隔（ms）", "note": "多久跑一次保留期清理（默认 6 小时）。" },
      "retention.firstRunDelayMs": { "label": "首次清理延迟（ms）", "note": "启动后隔多久跑第一次清理（默认 20 秒）。清理是 O(数据量) 的 IO，别把它放回启动路径上。" },
      "learn.threshold": { "label": "几次观测算数", "note": "下游真响应过 N 次，才把这条用法升为 active。" },
      "learn.staleAfter": { "label": "几次没复现降级", "note": "连续 N 次未复现就标 stale、降置信。" },
      "learn.forgetAfter": { "label": "几次没复现删除", "note": "连续 N 次未复现才真正从表里删掉。" },
      "learn.maxEvidence": { "label": "每条最多留几条证据", "note": "证据是\"哪条消息触发了什么\"，用于回看。" },
      "code.scopes": { "label": "下游源码范围（可多条）", "note": "一条 = 一个下游的源码在哪（可能有多个下游）。备注可空。**这些路径不写进 prompt**：agent 需要时调 onebot_code_scopes 取位置，读文件用它自己带的工具（read/grep/glob）——枢纽不代读、也不需要配扫描器。权限由超管在会话里给（或 /perm）。空 = agent 问位置时如实说没配。" },
      "cards.maxLines": { "label": "会话卡最多几行", "note": "每张会话卡保留的行为条数。" },
      "cards.maxSessions": { "label": "最多几张会话卡", "note": "超过按最久没用的淘汰。" },
      "members.enabled": { "label": "按需解析成员名", "note": "at 到还没名字的人时问一次实现端（比一直叫\"用户10002\"强）。" },
      "members.cooldownMs": { "label": "同一人冷却（ms）", "note": "多久之内不再为同一个人问名字。" },
      "members.maxPerMessage": { "label": "每条最多问几个", "note": "一条消息里最多解析几个陌生人，防刷。" },
      "members.maxQueue": { "label": "排队上限", "note": "待解析队列满了就丢弃新的。" },
      "vision.mode": { "label": "看图模式", "note": "describe 给描述 / segment 把本批原图给聊天模型 / both 两者都做 / off 不看图。直投跟 /model，描述跟 /vmodel。" },
      "vision.prompt": { "label": "用户侧提示词", "note": "给视觉模型的图描述要求；留空用内置中文提示。" },
      "vision.system": { "label": "系统提示", "note": "视觉模型的 system 段。" },
      "vision.maxTokens": { "label": "单次最多输出 token", "note": "0 = 不传该参数（默认，描述不做长度控制）；填 >0 才给单次生成加上限。" },
      "vision.timeoutMs": { "label": "超时（ms）", "note": "等描述的上限，超时就放弃并如实说明。" },
      "vision.cacheLimit": { "label": "缓存张数", "note": "按 sha256 缓存描述，同一张图不重复问。" },
      "vision.segmentWaitMs": { "label": "直投等图片落地（ms）", "note": "默认 1500，0 = 不等。segment 和 both 的开轮与插话只等本批原图落地，不重发以前的图。" },
      "vision.waitBeforeTurnMs": { "label": "开轮等图片描述（ms）", "note": "默认 4000，0 = 不等。both 下与等原图并行计时；超时后可调 onebot_image_wait 补等描述。" },
      "agent.workspace": { "label": "会话工作区路径", "note": "留空 = 用宿主进程的 cwd，会话不进任何工作区（默认）。填绝对路径：把它当会话 cwd 并挂进该路径对应的工作区；没有对应工作区就自动建一个（标题取路径末段）。路径会先规范化再比对，目录不存在则退回进程 cwd 且不挂。" },
      "agent.archiveOnRetire": { "label": "结束后归档会话", "note": "默认开。关掉后激活结束不归档，会话留在 DSH 会话列表里（能 pin）；代价是每次激活都多留一条会话。" },
      "agent.hidePromptSections": { "label": "遮蔽的提示词段落", "note": "逗号分隔的段落名，默认空（谁都不遮蔽）。填进去的名字，在枢纽会话的提示词里会变成空段——用来去掉别的插件在全局层注入的、对 QQ 场景没用的内容（例如 raw-html-v2:vcp）。名字由对方插件定，它改名后这里会静默失效。" },
      "agent.keepTools": { "label": "额外放行的全局工具", "note": "按名称填写，逗号分隔。只对会话能列出的工具生效；不能启用未安装的插件，也不能逐项列出 PTC 的程序绑定。请谨慎向群聊开放命令或写文件工具。" },
      "agent.replyOnSendFailure": { "label": "兜底发送失败时唤醒", "note": "默认开。仅在回合末的兜底投递明确失败时唤醒。onebot_reply 直接返回本次回执，不重复唤醒；未确认的消息不自动重发。" },
      "agent.sendFailureNudgeMax": { "label": "失败回执最多几次", "note": "默认 2。同一会话在一个窗口里最多自动重开这么多次，撞上限就退回「下一批开头告知」，防止重试→又失败→又收到回执自我转圈。" },
      "agent.sendFailureNudgeWindowMs": { "label": "失败回执窗口（毫秒）", "note": "默认 300000（5 分钟）。上面那个次数按这个窗口计。" },
      "persona.enabled": { "label": "人设", "note": "关掉后没有角色设定段，模型按默认风格说话。预设库与默认人设不在这几行里改——用上面的「人设库」面板。" },
      "chatCommands.enabled": { "label": "聊天管理命令", "note": "关掉后 /status 一类命令不再由枢纽处理（消息照常转发给下游）。" },
      "chatCommands.prefix": { "label": "命令前缀", "note": "默认 /；它是公共前缀，下游有同名命令也照常触发，枢纽不抢。" },
      "chatCommands.bypassPrefix": { "label": "让路前缀", "note": "默认 !!：!!/reset 连枢纽那条回话都不要，当普通消息走。" },
      "chatCommands.superUsers": { "label": "超管名单（JSON）", "note": "JSON 数组，如 [\"10001\"]；空 = 整条链沉默（不猜谁是管理员）。" },
      "chatCommands.maxReplyChars": { "label": "回话长度上限", "note": "超长就截断，防刷屏。" },
      "memes.enabled": { "label": "表情包库", "note": "关掉后不收集也不发送表情。" },
      "memes.topK": { "label": "上下文里列几张", "note": "装配 prompt 时最多列几个候选 id。" },
      "memes.newShown": { "label": "新入库额外列几张", "note": "新收录、还没用过的表情包在清单里额外列几个（默认 10，0 = 不列）。它们单独排在最后并标【新入库】——否则新图永远排在“常用”后面，库一满就再也进不了清单。" },
      "memes.maxSend": { "label": "一次最多发几张", "note": "memes 和 parts 里的表情包 ID 遵守同一上限。上游确认发送后才增加使用次数。" },
      "memes.maxCount": { "label": "库容量上限（张）", "note": "超过后自动淘汰最少用、最久未用的；最近用过的几张受保护。改动重启后生效。" },
      "memes.autoCollect": { "label": "允许收录", "note": "关掉后 agent 也不许收录表情包（库只读）。收集本身由 agent 判断，不自动收。" },
      "memes.engine": { "label": "表情包来源", "note": "builtin＝用枢纽自带的库（清单进上下文、onebot_memes 管增删）；plugin＝整个交给第三方插件，自带库下线（不注入清单、不注册 onebot_memes、reply 的 memes 参数不可用）；both＝两套并存，各数各的。" },
      "memes.pluginTool": { "label": "第三方表情工具", "note": "plugin/both 下要放行的工具名，逗号分隔。留空则按关键词（meme/sticker/表情）从实时工具表里自动探测全部命中的。" },
      "anime.backend": { "label": "识番后端", "note": "off 关闭 / anime-recognize 本地 / animetrace 线上 / both 本地优先。纯直投只在需要时由 Agent 主动识别。" },
      "anime.recognizeUrl": { "label": "本地识别接口", "note": "anime-recognize 服务的地址。" },
      "anime.recognizeToken": { "label": "本地识别 token（凭据）", "note": "留空 = 不带鉴权头。不回显明文。" },
      "anime.animetraceUrl": { "label": "AnimeTrace 地址", "note": "默认官方接口，可换自建。" },
      "anime.minConfidence": { "label": "置信度下限", "note": "低于它不报角色名（宁缺毋滥）。" },
      "anime.maxCharacters": { "label": "最多报几个角色", "note": "超出按置信度截断。" },
      "anime.nsfwThreshold": { "label": "NSFW 阈值", "note": "超过就不发识别结果（防翻车）。" },
      "anime.timeoutMs": { "label": "超时（ms）", "note": "识别请求的等待上限。" },
      "anime.cacheLimit": { "label": "缓存张数", "note": "按 sha256 缓存识别结果。" },
      "imageGen.enabled": { "label": "生图", "note": "默认关；开了还要配 model/baseUrl/apiKey，缺一个仍是关。" },
      "imageGen.model": { "label": "模型名", "note": "OpenAI 兼容生图接口的模型 id。" },
      "imageGen.baseUrl": { "label": "接口地址", "note": "形如 https://…/v1（不要带 /images/generations）。" },
      "imageGen.apiKey": { "label": "API Key（凭据）", "note": "留空 = 不改。不回显明文。" },
      "imageGen.maxSize": { "label": "尺寸上限", "note": "形如 2560x1440；请求的 size 会等比内缩到它以内。" },
      "imageGen.minSize": { "label": "尺寸下限", "note": "留空 = 不设下限。" },
      "imageGen.watermark": { "label": "加水印", "note": "非 OpenAI 官方参数，默认不发；显式开启才透传 watermark 给支持它的中转接口。" },
      "imageGen.timeoutMs": { "label": "超时（ms）", "note": "生图等待上限（图确实慢，默认给得很宽）。" },
      "imageGen.maxPerTurn": { "label": "每轮最多几张", "note": "一轮对话里的硬上限，超了明确说\"这轮画完了\"。" },
      "imageGen.engine": { "label": "生图引擎", "note": "builtin＝hub 自带的 OpenAI 兼容生图（默认）；plugin＝不自己生图，把第三方插件的生图工具放进 agent 工具面。" },
      "imageGen.delivery": { "label": "生成后发送时机", "note": "内置生图默认由 Agent 决定是否发送，保存失败不会转为直发。direct 生成完立即发送，默认发当前会话，只有可信私聊可以代发。" },
      "imageGen.plugin.tool": { "label": "第三方生图工具名", "note": "engine=plugin 时用；逗号分隔或数组。留空＝自动探测（generate_image 等已知名单）。" },
      "imageGen.plugin.timeoutMs": { "label": "探测/后处理超时（ms）", "note": "预留的后处理等待上限，当前主要留作扩展。" },
      "tts.enabled": { "label": "语音合成", "note": "默认关；开了还要配地址与 API Key，缺一个仍然是关（provider 选 plugin 时不用地址）。开了之后 onebot_reply 的 {\"type\":\"tts\",\"text\":\"…\"} 段会当场合成语音再发。" },
      "tts.provider": { "label": "服务商", "note": "选一家，接口地址和请求形状就由它决定（这两格会藏起来），只有它用得上的参数才会显示；模型仍然可以换。同一家的不同计费方式（小米的 Token Plan / 按量付费、MiniMax 的国内 / 海外站）是**两个选项**，地址不通用，选错报的是鉴权错。要完全自己填就选 custom；plugin = 枢纽不合成，交给第三方插件的语音工具。" },
      "tts.plugin.tool": { "label": "插件工具名", "note": "provider=plugin 时用：填第三方插件的语音工具名（多个用逗号分隔，如 voice_tts）。留空 = 按已知名单 + 名字里带 tts/speech 自动探测。" },
      "tts.url": { "label": "接口地址（完整）", "note": "仅服务商 = custom 时显示。填完整 URL，不自动拼路径。OpenAI 官方是 https://api.openai.com/v1/audio/speech；小米 MiMo 填 https://token-plan-cn.xiaomimimo.com/v1/chat/completions。" },
      "tts.shape": { "label": "请求形状", "note": "仅服务商 = custom 时显示。speech = input/voice/response_format（OpenAI /audio/speech）；chat = 塞进 messages 的 assistant（MiMo）；minimax = text + voice_setting（返回 hex）；doubao = 豆包的 app/user/audio/request 四段（鉴权头是 Bearer; token）；plugin = 不打请求。选错只会拿到 400/404，回执里会写清上游怎么说的。" },
      "tts.apiKey": { "label": "API Key（凭据）", "note": "留空 = 不改。不回显明文；只进 Authorization 头，绝不进请求体（豆包例外：它的 token 文档要求 body 里也放一份）。" },
      "tts.appId": { "label": "AppID（豆包语音）", "note": "只有豆包语音要：填控制台里的 appid（请求体 app.appid）。缺了算没配全，不会硬发一个空 appid 去撞 400。" },
      "tts.cluster": { "label": "Cluster（豆包集群）", "note": "只有豆包语音要，留空按 volcano_tts。" },
      "tts.groupId": { "label": "GroupId（MiniMax 账号组）", "note": "只有老版 MiniMax 要：填了就拼成 ?GroupId=xxx，新版接口留空即可。" },
      "tts.resourceId": { "label": "Resource-Id（方舟）", "note": "只有火山方舟 Agent Plan 用：请求头 X-Api-Resource-Id，TTS 模型是 seed-tts-2.0。留空就按预设。" },
      "tts.model": { "label": "模型", "note": "每家都能换，手填即可（例：speech-02-turbo、mimo-v2.5-tts、qwen-tts、gpt-4o-mini-tts）。留空 = 用这家预设的默认模型。方舟 / 豆包的 TTS 不吃模型名——那两家的「型号」是 Resource-Id 与模型接入点。" },
      "tts.voice": { "label": "音色", "note": "没有默认值，填了才进请求体；不做枚举校验，写服务注册的音色名或 id（MiniMax 填 voice_id 这类）。小米 MiMo 分三种：普通模型填内置音色（冰糖、茉莉、mimo_default 之类）；voicedesign 模型这里要填**一段音色描述**，它会变成 user 消息；voiceclone 模型不用填这里，改填参考音频。" },
      "tts.format": { "label": "音频格式", "note": "mp3|opus|aac|flac|wav|pcm，默认 mp3（QQ 最稳）。只影响落盘扩展名与 speech 形状的 response_format。" },
      "tts.speed": { "label": "语速", "note": "1 = 原速；只在 ≠1 时才往请求体里带。" },
      "tts.instructions": { "label": "风格/音色提示", "note": "speech 形状里作 instructions 字段；chat 形状里作一条 system 消息（描述音色用）；留空 = 不发。" },
      "tts.refAudio": { "label": "参考音频", "note": "零样本克隆用：URL / 本地路径 / base64://… / data:… 都认；留空 = 不做克隆，只用默认音色。" },
      "tts.refText": { "label": "参考音频对应的文本", "note": "多数克隆接口要求同时给（音频里读的到底是什么字）。" },
      "tts.refAudioField": { "label": "参考音频的字段名", "note": "各家写法不同：ref_audio / ref_audio_path / prompt_audio…留空 = 这个字段根本不发（OpenAI 官方收到未知字段会报错）。" },
      "tts.refTextField": { "label": "参考文本的字段名", "note": "ref_text / prompt_text…留空 = 不发。" },
      "tts.timeoutMs": { "label": "超时（ms）", "note": "单次合成的等待上限。" },
      "tts.maxChars": { "label": "单次最多多少字", "note": "官方 input 上限 4096；超了明确说\"太长，分几句\"，不偷偷截断。" },
      "tts.cacheLimit": { "label": "缓存上限（条）", "note": "同一句话同一音色直接复用本地文件，不重复花钱；0 = 不缓存。" },
      "memory.limit": { "label": "记忆总条数上限", "note": "超过就按重要度与新旧淘汰。" },
      "memory.personCards": { "label": "这次说话的人（最多几张卡）", "note": "上下文里把这一批说过话的人逐个列出来（每人精简卡）。只有一个人说话时不受此限——那种情形给完整人物卡。0 = 回到只给当前说话人。" },
      "memory.personFactsShown": { "label": "每张卡列几条事实", "note": "默认 3 条，按最近提到的排；总共比这个多就在行尾标「还有 N 条没列出」，细节仍可用 onebot_person 现查。" },
      "memory.peopleRoster": { "label": "本群认识的人（最多几个）", "note": "上下文里列出本群我认识的人（按最近露面排序）；0 = 不列。细节仍可用 onebot_person 现查。" },
      "memory.isolation.level": { "label": "隔离级别", "note": "strict 只在本会话 / scoped 按会话可见 / balanced 折中（默认，活跃层能跨共享会话看见彼此进行中的话题）/ open 最松。注意：改松不只放活跃层，长期事实的跨群放行也会一起放松。" },
      "memory.isolation.crossGroupIdentity": { "label": "跨群认同一个人", "note": "打开后同一个人在不同群共用一个档案。" },
      "memory.isolation.crossGroupFacts": { "label": "跨群事实", "note": "shareable 标记过的，以及点了名、人都在本群的，可跨群（默认）/ never 永不 / all 全部（连没点名的也跨）。" },
      "memory.isolation.privateFacts": { "label": "私聊事实", "note": "never 私聊内容不出私聊 / sameActor 那个人自己在场时可见（默认）/ all 全部。敏感内容任何档位都不外传。" },
      "memory.isolation.sensitivityAlwaysLocal": { "label": "敏感内容永远本地", "note": "打开后敏感事实不参与跨会话装配（不看 level）。" },
      "memory.isolation.overrides": { "label": "逐项覆盖（JSON）", "note": "JSON 数组：给单条记忆指定可见范围。" },
      "memory.isolation.trustedGroups": { "label": "可信群（JSON）", "note": "JSON 数组：这些群之间可以互相看见（仍受 level 约束）。" },
      "memory.isolation.trustedPrivates": { "label": "白名单私聊（JSON）", "note": "这些人的私聊能读任何会话；留空则吃超管名单，超管也没配就谁都不能跨会话读。" },
      "memory.isolation.recallEscape": { "label": "允许越界检索", "note": "打开后 onebot_recall 能跨会话翻旧账（默认关）。" },
      "memory.isolation.recallEscapeNeedsApproval": { "label": "越界要确认", "note": "打开后越界检索要显式 confirm 才给。" },
      "memory.isolation.audit": { "label": "留审计", "note": "每次放行/拦截都记一条，可用 onebot_memory_audit 查。" },
      "memory.isolation.auditRetain": { "label": "审计保留条数", "note": "账本最多留多少条。" },
      "memory.active.enabled": { "label": "显示进行中的话题", "note": "只列本会话还开放的话题，关闭不影响历史查找。" },
      "cross.enabled": { "label": "会话间转达", "note": "打开后 agent 能把一个会话里的东西（图/链接/卡片/聊天记录）递给别的会话——由那边自己决定发不发。默认关：它会把一个群里的内容带到另一个群，属于要人显式打开的能力。" },
      "cross.allowFrom": { "label": "谁能发起", "note": "hub＝只有枢纽自己拉起的会话能发起（默认）；all＝任何会话都能调这个全局工具。" },
      "cross.allowTo": { "label": "可投递到", "note": "目标会话白名单（JSON 数组，如 [\"group:123456789\"]）。留空＝枢纽的全部会话都能当目标。" },
      "cross.allowPrivateRefs": { "label": "私聊原文可外搬", "note": "默认关。私聊里说的话，用户期待它留在那个私聊里——原样搬进群或另一个私聊都撤不回来。关着时只能用自己的话转述（转述会过隐私词表）。" },
      "cross.relayMaxPerWindow": { "label": "转达频率", "note": "时间窗内最多能发起几次转达（按\"发起会话 + 目标会话\"分别算）。" },
      "cross.windowMs": { "label": "频率窗口", "note": "上面那个次数的时间窗，单位毫秒；默认 5 分钟。" },
      "cross.packageTtlMs": { "label": "包存活时间", "note": "递过去的包多久内有效，单位毫秒；默认 30 分钟。过期后那边再发就会被告知\"包不存在或已过期\"。" },
      "cross.maxBytes": { "label": "单包上限", "note": "一次转达能打包多少内容（字节）；超了直接拒绝并说明，不会悄悄截断。" },
      "cross.channelTtlMs": { "label": "通道存活时间", "note": "一条会话间通道最长活多久（毫秒，默认 30 分钟）。两头可以在这段时间里来回说几句，过期就断。" },
      "cross.channelSilentMs": { "label": "通道冷掉时间", "note": "多久没人说话就把通道冷掉（毫秒，默认 10 分钟）。比存活时间短，所以「沉默」比「过期」更早生效。" },
      "cross.channelMaxPerSide": { "label": "每方句数", "note": "通道里每一方最多说几句（默认 6）。防两个会话互相客气到天亮。" },
      "cross.wakeGraceMs": { "label": "递送等待上限", "note": "递一条消息给另一个会话时，最多等它那一轮多久（毫秒）。默认 1200；调大没有好处——两个会话互相递话时，等太久会让两边一起卡住。" },
      "cross.peerListLimit": { "label": "外部会话条数", "note": "`list` 里最多报几个外部会话（别的插件拉起的会话）。只报跟枢纽来往过、且现在活着的；默认 10。" },
      "cross.directory": { "label": "会话目录", "note": "仅列会话名称、编号与已知人数；群里不列私聊编号，不带群档案内容。" },
      "cross.rosterLimit": { "label": "目录条数", "note": "目录最多列几行（默认 30，0＝不列）。按群号顺序排（固定顺序，不然每回合前缀都变），超出的写「还有 N 个没列」。" },
      "memory.active.injectLimit": { "label": "开放话题显示条数", "note": "最近更新的在前，0 = 不注入。" },
      "memory.topicTranscripts.retentionDays": { "label": "话题原文附件保留天数", "note": "0 = 长期保存，其他值从保存日起算；不改变普通聊天记录的保留期。" }
    };

    /**
     * 取值封闭的字段 → 下拉列表。**严格 JSON**（双引号、无注释、无尾逗号），
     * 因为 `test/client-manifest.mjs` 会用括号配对把它抠出来 `JSON.parse`，
     * 再和宿主的单一出处逐一对齐（`AGENT_MODES` / `VISION_MODES` /
     * `ISOLATION_LEVELS` / `CROSS_GROUP_FACTS` / `PRIVATE_FACTS` /
     * `ANIME_BACKENDS` / `PRESETS` / `DELIVERY_MODES`），防止两边漂移。
     *
     * 客户端半侧没法 import 宿主代码（combo 脚本是各包 `client.js` 的经典脚本拼接，
     * 不经打包器），所以只能在这里抄一份**取值**；标签是给人看的说明，
     * 不在测试比对范围内。默认值排在第一位。
     */
    const ENUM_OPTIONS = {
      "upstreamMode": [
        { "value": "reverse", "label": "反向 WebSocket（我们开端口，等实现端连进来）" },
        { "value": "forward", "label": "正向 WebSocket（我们连到实现端给的地址）" }
      ],
      "upstreamType": [
        { "value": "onebot", "label": "OneBot v11 实现端（LLOneBot / NapCat，默认）" },
        { "value": "official", "label": "QQ 官方机器人开放平台（appId + appSecret）" }
      ],
      "preset": [
        { "value": "relay", "label": "relay · 管理者+透传（默认）" },
        { "value": "solo", "label": "solo · 事件不给下游，只本地观察" },
        { "value": "shadow", "label": "shadow · 影子观察：全量转发，hub 不叫模型/不代答/不发消息" },
        { "value": "bridge", "label": "bridge · 双向桥：下游 send_msg 真发上游 + 广播其它下游" },
        { "value": "fabric", "label": "fabric · 织网：下游 send_msg 只广播其它下游，不惊动 QQ" }
      ],
      "deliveryMode": [
        { "value": "transparent", "label": "transparent · 原帧重签后照发（默认）" },
        { "value": "replay", "label": "replay · 按目标链路的账号重放" },
        { "value": "synthesize", "label": "synthesize · 合成事件（有系统性失效，慎用）" }
      ],
      "agent.mode": [
        { "value": "assist", "label": "assist · 助手：平时休眠，被叫到才醒（默认）" },
        { "value": "observer", "label": "observer · 只看不说（不喂模型）" },
        { "value": "active", "label": "active · 休眠时每 5 分钟看一眼新消息" }
      ],
      "vision.mode": [
        { "value": "describe", "label": "describe · 看图给描述（默认）" },
        { "value": "segment", "label": "segment · 只解析媒体段" },
        { "value": "both", "label": "both · 解析段 + 看图" },
        { "value": "off", "label": "off · 关" }
      ],
      "probe.isolation": [
        { "value": "off", "label": "off · 不隔离（默认，注入与真人消息走同一条链路）" },
        { "value": "time", "label": "time · 探测窗口内暂缓该会话的上游消息（不需要额外配置）" },
        { "value": "link", "label": "link · 默认经探针注入，真人消息不投探针链路" }
      ],
      "anime.backend": [
        { "value": "off", "label": "off · 关（默认）" },
        { "value": "anime-recognize", "label": "anime-recognize · 本地 anime-recognize" },
        { "value": "animetrace", "label": "animetrace · animetrace.com" },
        { "value": "both", "label": "both · 本地优先，失败再走线上" }
      ],
      "imageGen.engine": [
        { "value": "builtin", "label": "builtin · hub 自带生图（默认，OpenAI 兼容接口）" },
        { "value": "plugin", "label": "plugin · 委托第三方插件的生图工具" }
      ],
      "memes.engine": [
        { "value": "builtin", "label": "builtin · 枢纽自带的库（默认）" },
        { "value": "plugin", "label": "plugin · 交给第三方插件（自带库下线）" },
        { "value": "both", "label": "both · 两套并存" }
      ],
      "imageGen.delivery": [
        { "value": "agent", "label": "agent · 生成后由 agent 决定发不发群（默认）" },
        { "value": "direct", "label": "direct · 生成完立即发送" }
      ],
      "cross.directory": [
        { "value": "off", "label": "off · 不列" },
        { "value": "names", "label": "names · 只列群号和人数（默认，私聊只报几个）" },
        { "value": "full", "label": "full · 兼容旧设置，同 names" }
      ],
      "tts.provider": [
        { "value": "custom", "label": "custom · 自定义（下面自己填，默认）" },
        { "value": "openai", "label": "openai · OpenAI 官方" },
        { "value": "mimo", "label": "mimo · 小米 MiMo（Token Plan · 国内）" },
        { "value": "mimo-pay", "label": "mimo-pay · 小米 MiMo（按量付费）" },
        { "value": "minimax", "label": "minimax · MiniMax（t2a_v2，返回 hex）" },
        { "value": "minimaxi", "label": "minimaxi · MiniMax（海外站）" },
        { "value": "ark", "label": "ark · 火山方舟（Agent Plan，分块流）" },
        { "value": "doubao", "label": "doubao · 火山引擎（豆包语音 V1）" },
        { "value": "plugin", "label": "plugin · 第三方插件工具（枢纽不合成）" }
      ],
      "tts.shape": [
        { "value": "speech", "label": "speech · OpenAI /audio/speech 那一套" },
        { "value": "chat", "label": "chat · 塞进 messages 的 assistant" },
        { "value": "minimax", "label": "minimax · text + voice_setting/audio_setting" },
        { "value": "doubao", "label": "doubao · app/user/audio/request 四段" },
        { "value": "ark", "label": "ark · req_params + X-Api-Resource-Id（分块流）" },
        { "value": "plugin", "label": "plugin · 交给第三方工具，不打请求" }
      ],
      "memory.isolation.level": [
        { "value": "scoped", "label": "scoped · 按会话可见" },
        { "value": "strict", "label": "strict · 最严，只在本会话内" },
        { "value": "balanced", "label": "balanced · 折中（默认）" },
        { "value": "open", "label": "open · 最松" }
      ],
      "memory.isolation.crossGroupFacts": [
        { "value": "shareable", "label": "shareable · 标记为 shareable 的 + 点名且人在本群的，可跨群（默认）" },
        { "value": "never", "label": "never · 永不跨群" },
        { "value": "all", "label": "all · 全部跨群（连没点名的群内事实也跨）" }
      ],
      "memory.isolation.privateFacts": [
        { "value": "never", "label": "never · 私聊内容不出私聊" },
        { "value": "sameActor", "label": "sameActor · 那个人自己在场时可见（默认）" },
        { "value": "all", "label": "all · 全部可见" }
      ]
    };

    /**
     * 能力白名单的勾选项（`m38115` 用户要求：常用能力做成选项，不要再让人手写 glob）。
     *
     * 分组和取值抄自 `lib/capability.js` 的三分法——**write 与 danger 是两个字段**，
     * 不能混：`set_group_ban` 这类在 danger 里，勾进 writeAllow 一样会被拒，
     * 表现是"明明勾了却还是不让调"。`test/client-manifest.mjs` 逐项比对两张表，
     * 少一个、多一个都会红。
     *
     * `*` = 全部放行，单独一项；`send_*` 是前缀通配（一切发送动作）。
     */
    const CHECK_GROUPS = {
      "capability.writeAllow": [
        {
          "title": "消息",
          "items": [
            { "value": "delete_msg", "label": "撤回消息" },
            { "value": "send_like", "label": "点赞（拍一拍）" },
            { "value": "mark_msg_as_read", "label": "标记已读" },
            { "value": "set_msg_emoji_like", "label": "给消息贴表情" },
            { "value": "set_group_reaction", "label": "群表情回应" },
            { "value": "set_input_status", "label": "输入中状态" },
            { "value": "send_*", "label": "一切发送（send_ 开头，含合并转发）" }
          ]
        },
        {
          "title": "群资料",
          "items": [
            { "value": "set_group_card", "label": "改群名片" },
            { "value": "set_group_name", "label": "改群名" },
            { "value": "set_group_special_title", "label": "设专属头衔" },
            { "value": "set_group_anonymous", "label": "开/关匿名" }
          ]
        },
        {
          "title": "请求与账号",
          "items": [
            { "value": "set_friend_add_request", "label": "同意好友请求" },
            { "value": "set_group_add_request", "label": "同意加群请求" },
            { "value": "set_qq_profile", "label": "改自己的资料" },
            { "value": "set_qq_avatar", "label": "换头像" },
            { "value": "clean_cache", "label": "清实现端缓存" }
          ]
        }
      ],
      "capability.dangerAllow": [
        {
          "title": "群管理（会直接作用于别人）",
          "items": [
            { "value": "set_group_ban", "label": "禁言成员" },
            { "value": "set_group_whole_ban", "label": "全员禁言" },
            { "value": "set_group_kick", "label": "踢人" },
            { "value": "set_group_admin", "label": "设/撤管理员" },
            { "value": "set_group_anonymous_ban", "label": "匿名禁言" },
            { "value": "set_group_leave", "label": "让机器人退群" }
          ]
        },
        {
          "title": "实现端（会打断它自己）",
          "items": [
            { "value": "set_restart", "label": "重启实现端" },
            { "value": ".handle_quick_operation", "label": "隐藏接口 handle_quick_operation" }
          ]
        }
      ]
    };

    /**
     * 上游类型切换时要藏掉的对方专属字段（`m34751`）。
     *
     * 选 OneBot 就看不见官方那三格，选官方就看不见 OneBot 的连接方式——两边同时显示，
     * 等于让人自己判断"到底哪几个才算数"，而这恰好是最容易填错的地方。
     * `reconnectInterval` / `requestTimeout` / `heartbeatTimeout` **不藏**：两条路都用它们。
     */
    // `m71864`：连接方式与地址取代了旧的两个地址框——旧键不再显示（值还在，供自动迁移读）。
    const ONEBOT_UPSTREAM_KEYS = ['upstreamMode', 'upstreamAddress', 'upstreamSelfId', 'upstreamNickname', 'upstreamAccessToken'];
    const HIDDEN_UPSTREAM_KEYS = ['upstreamUrl', 'upstreamListen'];
    const OFFICIAL_UPSTREAM_KEYS = ['official.appId', 'official.appSecret', 'official.sandbox'];
    const upstreamHidden = (key, type) => {
      const official = String(type ?? '').trim().toLowerCase() === 'official';
      if (OFFICIAL_UPSTREAM_KEYS.includes(key)) return !official;
      if (ONEBOT_UPSTREAM_KEYS.includes(key)) return official;
      if (HIDDEN_UPSTREAM_KEYS.includes(key)) return true;
      return false;
    };

    /**
     * 选了服务商就不用再看见的字段（`m29830` / `m30480`）。
     *
     * 两档：**地址与形状**跟着服务商走，只有 `custom` 下才有意义（选了一家还显示这两格
     * = "看着碍事"且"改完不生效"）；**这一家不用的那几格**（appId/cluster/groupId/
     * resourceId）也藏起来——选了小米却看见"豆包 AppID"，是把选择成本又还给用户。
     *
     * `tts.model` **不藏**：每个服务商都要能选模型（同一家有 hd/turbo、voicedesign/tts
     * 这些档），下拉见 `ENUM_OPTIONS['tts.model']`。
     */
    const PRESET_KEYS = ['tts.url', 'tts.shape'];
    /** 每家用得上的"额外项"（与宿主 `lib/audio/providers.js` 的 `PROVIDER_FIELDS` 同一份，测试对齐）。 */
    const PROVIDER_EXTRA = {
      "custom": [],
      "openai": [],
      "mimo": [],
      "mimo-pay": [],
      "minimax": ["groupId"],
      "minimaxi": ["groupId"],
      "ark": ["resourceId"],
      "doubao": ["appId", "cluster"],
      "plugin": []
    };
    const EXTRA_KEYS = ['tts.appId', 'tts.cluster', 'tts.groupId', 'tts.resourceId'];
    const presetHidden = (key, provider) => {
      const id = String(provider ?? '').trim().toLowerCase();
      const chosen = id !== '' && id !== 'custom';
      if (PRESET_KEYS.includes(key)) return chosen;
      // 插件工具名只对 plugin 有意义（别的服务商看见它会以为"填了就能换工具"）。
      if (key === 'tts.plugin.tool') return id !== 'plugin';
      if (key === 'tts.plugin') return id !== 'plugin';
      if (!EXTRA_KEYS.includes(key)) return false;
      // 自定义 = 全给（手填的人得找得到地方填）；认不出的服务商也当自定义。
      if (!chosen || !PROVIDER_EXTRA[id]) return false;
      return !PROVIDER_EXTRA[id].includes(key.slice('tts.'.length));
    };

    /**
     * 「从 DSH 模型清单里选」的四个字段（m024193）。
     *
     * 为什么不在 `ENUM_OPTIONS` 里：那份是**静态**取值表（抄一份防漂移，测试逐一对齐），
     * 而模型清单只有宿主 `llm` 服务知道（设置页在浏览器半侧，拿不到服务），所以选项是
     * 运行时从 `lib/llm-models.js` 那条只读路由取回来的。
     *
     * **严格 JSON**（同 `ENUM_OPTIONS`/`LIST_EDITORS`，`test/client-manifest.mjs` 会
     * 括号配对抠出来 `JSON.parse`）：这里只声明"谁配对谁、为什么"，不抄任何模型 id。
     */
    const MODEL_FIELDS = {
      "agent.defaultModel": { "kind": "model" },
      "agent.defaultReasoningEffort": { "kind": "effort", "modelKey": "agent.defaultModel" },
      "agent.defaultVisionModel": { "kind": "model" },
      "agent.defaultVisionReasoningEffort": { "kind": "effort", "modelKey": "agent.defaultVisionModel" }
    };
    const modelKeys = Object.keys(MODEL_FIELDS);
    const modelPair = (key) => MODEL_FIELDS[key]?.modelKey || key;

    /**
     * 需要**结构化编辑**的 JSON 字符串字段：一行一条，能加、能删、能逐条停用。
     *
     * 为什么要有它：`downstreamTargets` 是"连接多个下游"的入口（§19），让人手写
     * `[{"url":"ws://…","selfId":"…"}]` 这种长 JSON 迟早会写错一个逗号。这里的行编辑只
     * 负责**拼/拆那个 JSON 字符串**（schema 仍是字符串，profile 里已存的值一字不动），
     * 所以老配置、手改配置文件、单条目标这些用法全都不受影响。
     *
     * **严格 JSON**（同 `ENUM_OPTIONS`/`FIELD_TEXT`，测试要用括号配对抠出来比对）。
     * `secret: true` 的列渲染成密码框；`numeric: true` 的列存成数字。
     */
    const LIST_EDITORS = {
      "downstreamTargets": {
        "label": "下游目标",
        "addLabel": "添加一个下游",
        "kind": "targets",
        "columns": [
          {
            "key": "type",
            "label": "类型",
            "options": [
              { "value": "ws-dial", "label": "ws-dial · 我们拨过去（默认）" },
              { "value": "ws-listen", "label": "ws-listen · 我们监听，对方拨进来" },
              { "value": "http-api", "label": "http-api · 我们提供 HTTP API" },
              { "value": "http-post", "label": "http-post · 我们把事件 POST 给对方" }
            ]
          },
          { "key": "address", "label": "地址", "placeholder": "127.0.0.1:8080/onebot/v11/ws（含路径）" },
          { "key": "selfId", "label": "对方账号", "placeholder": "留空 = 与上游账号相同" },
          { "key": "nickname", "label": "备注名", "placeholder": "probe-bot（可空）" },
          { "key": "accessToken", "label": "token", "placeholder": "留空 = 不校验", "secret": true },
          { "key": "probeSelfId", "label": "探针账号", "placeholder": "同一下游的另一个机器人账号（留空 = 不要探针链路）" },
          { "key": "downstreamId", "label": "下游组", "placeholder": "留空 = 按对方账号归组" },
          { "key": "reconnectInterval", "label": "重连(ms)", "placeholder": "5000（可空）", "numeric": true }
        ]
      },
      "code.scopes": {
        "label": "下游源码范围",
        "addLabel": "添加一个范围",
        "kind": "scopes",
        "columns": [
          { "key": "name", "label": "备注", "placeholder": "下游A（可空）" },
          { "key": "path", "label": "源码路径", "placeholder": "D:/somewhere/my-bot" }
        ]
      },
      "agent.groups": {
        "label": "群白名单",
        "addLabel": "添加一个群",
        "kind": "whitelist",
        "columns": [
          { "key": "id", "label": "群号", "placeholder": "123456789" },
          {
            "key": "mode",
            "label": "模式",
            "options": [
              { "value": "", "label": "跟随全局" },
              { "value": "observer", "label": "observer · 只看不说" },
              { "value": "assist", "label": "assist · 被叫到才醒" },
              { "value": "active", "label": "active · 常看新消息" }
            ]
          }
        ]
      },
      "agent.privates": {
        "label": "私聊白名单",
        "addLabel": "添加一个 QQ",
        "kind": "whitelist",
        "columns": [
          { "key": "id", "label": "QQ 号", "placeholder": "10001" },
          {
            "key": "mode",
            "label": "模式",
            "options": [
              { "value": "", "label": "跟随全局" },
              { "value": "observer", "label": "observer · 只看不说" },
              { "value": "assist", "label": "assist · 被叫到才醒" },
              { "value": "active", "label": "active · 常看新消息" }
            ]
          }
        ]
      }
    };

    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    /**
     * 模型清单只读路由（m024193，宿主侧实现见 `lib/llm-models.js` 的 `MODEL_LIST_PATH`）。
     * **两处字面量必须一致**：`test/client-manifest.mjs` 会抠出宿主那份来比对。
     * 拿不到（老宿主、路由没装、被反向代理挡了）时设置页退回手写，功能不受影响。
     */
    const HUB_MODEL_LIST_PATH = '/onebot-hub/llm-models';
    // 同时挂载的面板共用正在执行的请求。不能永久复用结果：系统路由和强度随时会变。
    let modelListCache = null;
    const fetchModelList = () => (modelListCache ??= readModelList().finally(() => { modelListCache = null; }));
    const modelRequest = () => ({
      headers: { accept: 'application/json' },
      ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(15000) } : {}),
    });

    /**
     * 人设库读写通道（`m23678`，宿主侧实现见 `lib/persona/route.js` 的 `PERSONA_PATH`）。
     * **两处字面量必须一致**：`test/client-manifest.mjs` 会抠出宿主那份来比对。
     *
     * 为什么这条是**可写**的：设置页要能"下拉选默认人设 + 直接改某一条的 JSON"。
     * 改的是**运行时那本库**（跟 `/presets`、`/set_preset` 同一份，改完立即生效、重启还在）。
     * 配置项那条路已经删了（`m24027`：原来 `persona.presets` 是每次启动重写一遍的种子，
     * 会把设置页里改过的同名预设打回去）——所以这块面板现在是**唯一**的库编辑器。
     */
    const HUB_PERSONA_PATH = '/onebot-hub/persona';
    /** 进程内缓存：进设置页只取一次，之后由每次写操作的回执就地刷新。 */
    const personaCache = { value: null };

    /** 统一形状：`{ ok, defaultName, presets:[{name,role,knowledges,hidden}], note }`。 */
    const normalizePersona = (body) => ({
      ok: body && body.ok === true,
      defaultName: String((body && body.defaultName) || ''),
      presets: (Array.isArray(body && body.presets) ? body.presets : [])
        .filter((preset) => preset && preset.name)
        .map((preset) => ({
          name: String(preset.name),
          role: String(preset.role || ''),
          knowledges: Array.isArray(preset.knowledges) ? preset.knowledges.map(String) : [],
          hidden: preset.hidden === true,
        })),
      note: String((body && body.note) || ''),
    });

    /** 取一次人设库。失败**不抛**：返回 `{ ok:false, presets:[], note }`，页面照旧渲染。 */
    const fetchPersona = async () => {
      if (personaCache.value) return personaCache.value;
      try {
        const res = await fetch(HUB_PERSONA_PATH + location.search, { headers: { accept: 'application/json' } });
        if (!res || !res.ok) return { ok: false, presets: [], note: `人设通道返回 ${res ? res.status : '（无响应）'}` };
        const next = normalizePersona(await res.json());
        // 只缓存成功的那一份：一次偶发失败不该把"取不到"钉住整个会话。
        if (next.ok) personaCache.value = next;
        return next;
      } catch (err) {
        return { ok: false, presets: [], note: `取人设库失败：${(err && err.message) || err}` };
      }
    };

    /** 写一次人设库：`{op, ...}`，回执是改完之后的**最新状态**（省掉一次往返）。 */
    const postPersona = async (payload) => {
      try {
        const res = await fetch(HUB_PERSONA_PATH + location.search, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res || !res.ok) return { ok: false, presets: [], note: `人设通道返回 ${res ? res.status : '（无响应）'}` };
        const next = normalizePersona(await res.json());
        if (next.ok) personaCache.value = next;
        return next;
      } catch (err) {
        return { ok: false, presets: [], note: `保存人设失败：${(err && err.message) || err}` };
      }
    };

    // ---- 官方通道扫码（`m34313`） -------------------------------------------------

    /**
     * 扫码绑定通道。宿主侧见 `lib/official/route.js`：GET 拿状态（带一张 PNG 的 data URL），
     * POST `{op:'start'|'cancel'|'forget'}` 改状态。
     *
     * 为什么不做缓存：这里的状态每一步都会变（等码、扫码中、成功），缓存一份只会让人看着
     * 一张过期的二维码扫到最后提示"已失效"。
     */
    const HUB_OFFICIAL_QR_PATH = '/onebot-hub/official/qr';
    const normalizeOfficialQr = (body) => ({
      ok: body && body.ok === true,
      status: String((body && body.status) || 'idle'),
      qr: String((body && body.qr) || ''),
      url: String((body && body.url) || ''),
      appId: String((body && body.appId) || ''),
      note: String((body && body.note) || ''),
      detail: String((body && body.detail) || ''),
    });
    /**
     * 运维一栏（`m85685`）：会话权限预览 + 按会话盘点/导出/清理。
     * 形状照扫码那一块：路径常量 + 两个 fetch 帮助函数 + 一个面板函数。
     * 区别是不轮询——这些数据只在用户点按钮时才会变。
     */
    const HUB_OPS_PATH = '/onebot-hub/ops';
    const normalizeOps = (body) => ({
      ok: body && body.ok === true,
      error: String((body && body.error) || ''),
      scope: String((body && body.scope) || ''),
      readScope: (body && body.readScope) || { current: '', text: '', trusted: [] },
      permissions: (body && body.permissions) || { writeAllow: [], dangerAllow: [], unattended: '', permissionPreset: '', vendor: null },
      inventory: (body && body.inventory) || null,
      tasks: Array.isArray(body && body.tasks) ? body.tasks : [],
      failures: Array.isArray(body && body.failures) ? body.failures : [],
      exports: Array.isArray(body && body.exports) ? body.exports : [],
      sessions: Array.isArray(body && body.sessions) ? body.sessions : [],
      result: (body && body.result) || null,
    });
    const fetchOps = async (scope) => {
      try {
        const q = scope ? `?scope=${encodeURIComponent(scope)}` : '';
        const res = await fetch(HUB_OPS_PATH + q, { headers: { accept: 'application/json' } });
        if (!res || !res.ok) return normalizeOps({ ok: false, error: `运维通道返回 ${res ? res.status : '（无响应）'}` });
        return normalizeOps(await res.json());
      } catch (err) {
        return normalizeOps({ ok: false, error: `取运维数据失败：${(err && err.message) || err}` });
      }
    };
    const postOps = async (body) => {
      try {
        const res = await fetch(HUB_OPS_PATH, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        if (!res || !res.ok) return normalizeOps({ ok: false, error: `运维通道返回 ${res ? res.status : '（无响应）'}` });
        return normalizeOps(await res.json());
      } catch (err) {
        return normalizeOps({ ok: false, error: `运维请求失败：${(err && err.message) || err}` });
      }
    };

    const fetchOfficialQr = async () => {
      try {
        const res = await fetch(HUB_OFFICIAL_QR_PATH + location.search, { headers: { accept: 'application/json' } });
        if (!res || !res.ok) return { ok: false, status: 'failed', qr: '', url: '', appId: '', note: `扫码通道返回 ${res ? res.status : '（无响应）'}`, detail: '' };
        return normalizeOfficialQr(await res.json());
      } catch (err) {
        return { ok: false, status: 'failed', qr: '', url: '', appId: '', note: `取扫码状态失败：${(err && err.message) || err}`, detail: '' };
      }
    };
    const postOfficialQr = async (op) => {
      try {
        const res = await fetch(HUB_OFFICIAL_QR_PATH + location.search, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ op }),
        });
        if (!res || !res.ok) return { ok: false, status: 'failed', qr: '', url: '', appId: '', note: `扫码通道返回 ${res ? res.status : '（无响应）'}`, detail: '' };
        return normalizeOfficialQr(await res.json());
      } catch (err) {
        return { ok: false, status: 'failed', qr: '', url: '', appId: '', note: `扫码请求失败：${(err && err.message) || err}`, detail: '' };
      }
    };

    /**
     * 取一次 DSH 模型清单。结果形状见 `lib/llm-models.js`：
     * `{ ok, providers: [{ id, name, models: [{ id, name, inputModalities }], note }], note }`。
     * 失败**不抛**：返回 `{ available: false, providers: [], note }`，页面照旧渲染。
     */
    const readModelList = async () => {
      try {
        const res = await fetch(HUB_MODEL_LIST_PATH + location.search, modelRequest());
        if (!res || !res.ok) {
          const body = await modelListText(res);
          return { available: false, providers: [], note: `模型清单路由返回 ${res ? res.status : '（无响应）'}${body ? `：${body}` : ''}` };
        }
        const body = await res.json();
        const providers = Array.isArray(body && body.providers) ? body.providers : [];
        return {
          available: body?.ok === true && providers.some((p) => p.models?.length),
          providers,
          defaultSelection: body?.defaultSelection ?? null,
          note: String((body && body.note) || ''),
        };
      } catch (err) {
        return { available: false, providers: [], note: `取模型清单失败：${(err && err.message) || err}` };
      }
    };
    const modelListText = async (res) => {
      try {
        const text = await res.text();
        return text ? String(text).slice(0, 200) : '';
      } catch {
        return '';
      }
    };

    /**
     * 某个模型的思考强度档位（**按需问**，不预取全部模型——那要 N 次 resolveModelInfo）。
     * 同一模型的并发查询合并；成功结果只存到当前页面，失败可以当场重试。
     */
    const pendingEfforts = new Map();
    const fetchEfforts = async ({ provider, model }) => {
      try {
        const query = `?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}` + (location.search || '').replace(/^\?/, '&');
        const res = await fetch(HUB_MODEL_LIST_PATH + query, modelRequest());
        if (!res || !res.ok) return { ok: false, efforts: [], note: `档位查询返回 ${res ? res.status : '（无响应）'}` };
        const body = await res.json();
        const efforts = (Array.isArray(body && body.efforts) ? body.efforts : [])
          .filter((effort) => effort && effort.id)
          .map((effort) => ({ value: String(effort.id), label: String(effort.name || effort.id), description: String(effort.description || '') }));
        return {
          ok: body && body.ok === true,
          efforts,
          defaultEffort: String((body && body.defaultEffort) || ''),
          note: String((body && body.note) || ''),
        };
      } catch (err) {
        return { ok: false, efforts: [], note: `取档位失败：${(err && err.message) || err}` };
      }
    };

    // 模型名本身可以带 /。没写 provider 时与实际请求一样用系统的，不猜同名模型的第一家。
    const effectiveModel = (raw, system) => {
      const text = String(raw ?? '').trim();
      const at = text.indexOf('/');
      const provider = (at < 0 ? '' : text.slice(0, at).trim()) || system?.provider || '';
      const model = text ? text.slice(at + 1).trim() : system?.model;
      if (!model || !provider) return null;
      return { provider, model, ref: `${provider}/${model}`, inherited: !text };
    };

    /** 从配置值里按点路径取一项（`pickPath(v, 'agent.defaultModel')`）。 */
    const pickPath = (value, dotted) => {
      let cur = value;
      for (const part of String(dotted).split('.')) {
        if (!isObject(cur)) return undefined;
        cur = cur[part];
      }
      return cur;
    };

    /** 配置值 → 叶子清单。数组按 JSON 文本处理（当前配置里不该出现，防御性保留）。 */
    const flatten = (value, path, out) => {
      if (isObject(value)) {
        for (const key of Object.keys(value)) flatten(value[key], path.concat(key), out);
        return out;
      }
      const kind = typeof value === 'boolean' ? 'boolean'
        : typeof value === 'number' ? 'number'
          : typeof value === 'string' ? 'string'
            : 'json';
      out.push({ path, key: path.join('.'), kind, value });
      return out;
    };

    /**
     * **天生没有默认值**的字段：schema 里不给 `default`，所以没配过的 profile 里这些键
     * 根本不存在（`resolveConfig` 只在运行时兜底），页面就得自己把它们补出来，否则
     * "没配"= 这一行消失 = 你永远没机会配它。补出来的是**空行**（值 undefined）。
     *
     * 为什么坚持不给默认值：用户要求这两项不要有"默认值"（例如下游列表曾经显示的
     * `[]`），清空就是清空，别让它回退到某个我们替他选的值。**严格 JSON**。
     */
    const ALWAYS_FIELDS = [
      { "path": ["upstreamMode"], "key": "upstreamMode", "kind": "enum" },
      { "path": ["upstreamAddress"], "key": "upstreamAddress", "kind": "string" },
      { "path": ["downstreamTargets"], "key": "downstreamTargets", "kind": "string" }
    ];

    /** 这些行不给「恢复默认」按钮：它们本来就没有"默认值"可恢复（用户明确要求）。 */
    const NO_RESET_KEYS = new Set(ALWAYS_FIELDS.map((field) => field.key));

    /** 宿主给的 store 一律当"可能会坏"来用：抛错就返回兜底值。 */
    const safeCall = (label, fn, fallback) => {
      try {
        return fn();
      } catch (err) {
        try {
          console.error(`[onebot-hub/settings] ${label} 失败：`, err);
        } catch {
          /* console 也可能是受限的 */
        }
        return fallback;
      }
    };
    /**
     * 异步版：`safeCall` 只接得住**同步**抛。`form.mutate()` 回的是 Promise，
     * 它 reject 时原来会一路穿出去（`void save()` 把它变成未处理拒绝），
     * `setBusy(false)` 永远不执行 → 保存按钮从此灰着，只能重开设置页才能再点。
     */
    const safeAwait = async (label, fn, fallback) => {
      try {
        return await fn();
      } catch (err) {
        try {
          console.error(`[onebot-hub/settings] ${label} 失败：`, err);
        } catch {
          /* console 也可能是受限的 */
        }
        return fallback;
      }
    };

    const S = {
      row: { display: 'flex', gap: 12, alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' },
      // 标签列不再写死 260px：改成**按比例分、封顶 240px**，剩下的全给右侧的输入框。
      label: { flex: '0 1 30%', maxWidth: 240, minWidth: 0, fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', fontSize: 12, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all' },
      labelZh: { fontFamily: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' },
      labelKey: { display: 'block', marginTop: 1, fontFamily: 'inherit', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' },
      note: { display: 'block', marginTop: 2, fontFamily: 'inherit', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      control: { flex: '1 1 auto', minWidth: 0 },
      input: { width: '100%', boxSizing: 'border-box', padding: '4px 8px', fontSize: 13, color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6 },
      mono: { fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', fontSize: 12 },
      button: { padding: '4px 10px', fontSize: 12, color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, cursor: 'pointer' },
      primary: { padding: '5px 14px', fontSize: 13, color: 'var(--dsw-alias-bg-base)', background: 'var(--dsw-alias-brand-primary)', border: 'none', borderRadius: 6, cursor: 'pointer' },
      badge: { marginLeft: 8, fontSize: 11, padding: '1px 6px', borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
      dirty: { color: 'var(--dsw-alias-state-warn-primary)' },
      ok: { color: 'var(--dsw-alias-state-success-primary)' },
      err: { color: 'var(--dsw-alias-state-error-primary)' },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: 13 },
      group: { margin: '14px 0 6px', padding: '8px 12px 2px', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8 },
      pre: { margin: '8px 0', padding: 10, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-state-error-primary)', borderRadius: 8, color: 'var(--dsw-alias-label-primary)' },
      // 人设库面板（`m23678`）：一块带边框的小卡片，嵌在「人设与预设」这一组里。
      card: { margin: '4px 0 10px', padding: '10px 12px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8 },
      cardTitle: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      // JSON 编辑窗口：盖住整页的蒙层 + 居中的白板（滚动交给 textarea，白板本身不滚）。
      overlay: { position: 'fixed', inset: 0, background: 'rgba(8, 12, 24, 0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, zIndex: 60 },
      dialog: { width: 'min(720px, 100%)', maxHeight: '86vh', overflow: 'auto', boxSizing: 'border-box', padding: 16, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 10, boxShadow: '0 12px 40px rgba(8, 12, 24, 0.28)' },
    };

    /**
     * 布局：**宽的时候按比例分，窄了叠起来**。
     *
     * 之前标签列写死 `0 0 260px`——窗口多宽都先扣掉 260，剩下的才轮到输入框；
     * 一旦这段设置被塞进更窄的一栏（额度子面板、行编辑器、窄窗口），
     * 这 260px 就把输入框挤成一条缝，而那一栏里还有自己的标签列要再分一次。
     * 现在分两步走：
     * ① 宽版：标签列 `0 1 30%` 封顶 240px，控件 `1 1 auto` 吃掉其余全部；
     * ② 窄版：容器窄过 `NARROW_AT`（CSS 容器查询）就把「标签 / 控件 / 按钮」
     *    三格竖排，输入框因此拿到**整栏宽度**——二级菜单里只有这样才装得下。
     *    竖排时必须同时给 `align-items:stretch`：列方向的主轴变成竖的，
     *    交叉轴就归 `align-items` 管，不拉满的话输入框会缩成内容宽。
     *
     * 容器查询是渐进增强：宿主浏览器不认 `@container` 时**只丢叠加功能**，
     * 宽版比例布局照旧（那份比例写在行内样式里，不依赖这张表）。
     * 窄模式里用 `!important` 压行内样式——行内优先级高于类，不压就压不住。
     */
    const NARROW_AT = 620;
    const CLS = {
      page: 'oh-page', row: 'oh-row', label: 'oh-label', control: 'oh-control', actions: 'oh-actions',
      sub: 'oh-sub', subLabel: 'oh-sub-label', subInput: 'oh-sub-input',
      // 顶栏（标题 + 过滤 + 保存）：设置项有几十行，保存按钮跟着滚走就得来回拖（`m31436`）。
      sticky: 'oh-sticky',
    };
    const SHEET = [
      `.${CLS.page}{container-type:inline-size;width:100%;box-sizing:border-box}`,
      // 吸顶：标题 + 过滤框 + 保存按钮钉在滚动区顶部。
      // 底色必须**不透明**（用页面底色的 token），否则滚上来的行会从字缝里透出来。
      `.${CLS.sticky}{position:sticky;top:0;z-index:6;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1));`
        + `padding-top:6px;border-bottom:1px solid var(--dsw-alias-border-l1);`
        + `box-shadow:0 6px 12px -10px rgba(8,12,24,.22)}`,
      `.oh-settings-layout{display:grid;grid-template-columns:160px minmax(0,1fr);gap:16px;align-items:start;margin-top:12px}`,
      `.oh-settings-nav{display:flex;flex-direction:column;gap:4px;min-width:0}`,
      `.oh-settings-nav button{width:100%;text-align:left}`,
      `.oh-settings-content{min-width:0}`,
      `@container (max-width:${NARROW_AT}px){`,
      `.oh-settings-layout{display:block}`,
      `.oh-settings-nav{flex-direction:row;overflow-x:auto;padding-bottom:6px}`,
      `.oh-settings-nav button{width:auto;flex:none;white-space:nowrap}`,
      `.${CLS.row}{flex-direction:column!important;align-items:stretch!important;gap:4px!important}`,
      `.${CLS.label}{flex:1 1 auto!important;max-width:none!important}`,
      `.${CLS.control}{width:100%!important}`,
      `.${CLS.actions}{align-self:flex-end!important}`,
      `.${CLS.sub}{flex-direction:column!important;align-items:stretch!important;gap:2px!important}`,
      `.${CLS.subLabel}{flex:0 0 auto!important;max-width:none!important;min-width:0!important}`,
      `.${CLS.subInput}{width:100%!important}`,
      `}`,
    ].join('');

    /** 注册进「设置 → OneBot 枢纽」。组件定义在 apply 内，闭包拿到 ctx。 */
    /**
     * 真正的装配体。外面包一层 `apply`：里面无论发生什么，**都不许抛出去**——
     * 条目状态一旦变成 `failed`，`packages\client\web\src\boot-client.ts:83` 的
     * 门禁就会 `web boot: 1 entry did not activate`，桌面壳直接放弃启动。
     */
    // ---------------------------------------------------------------- 日志终端
    const LOG_LIMIT = 500;
    const LOG_RECENT_URL = `/onebot-hub/log/recent?n=${LOG_LIMIT}`;
    const LOG_STREAM_URL = '/onebot-hub/log/stream';
    const LOG_TYPES = {
      upstream: '上游事件', downstream: '下游调用', agent: '枢纽调用', system: '系统状态', other: '其它',
    };
    const LOG_SHEET = `
      .oh-workbench{display:grid;grid-template-rows:minmax(0,1fr);height:100%;max-height:100dvh;min-width:0;min-height:0;box-sizing:border-box}
      .oh-workbench-pane{min-width:0;min-height:0;box-sizing:border-box}
      .oh-workbench-pane[hidden]{display:none}
      .oh-workbench-settings:not([hidden]){display:grid;grid-template-rows:auto minmax(0,1fr)}
      .oh-workbench-back{display:flex;align-items:center;gap:8px;min-height:0;padding:8px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
      .oh-workbench-form{min-width:0;min-height:0;overflow:auto;padding:0 16px}
      .oh-terminal{display:grid;grid-template-rows:auto auto auto minmax(0,1fr) auto;gap:8px;height:100%;min-height:0;min-width:0;padding:16px;box-sizing:border-box;color:var(--dsw-alias-label-primary);container-type:inline-size}
      .oh-terminal-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
      .oh-terminal-tools button,.oh-terminal-tools select{min-height:30px}
      .oh-terminal-input{flex:1 1 220px;min-width:0;min-height:30px}
      .oh-terminal-output{overflow:auto;min-height:0;min-width:0;overscroll-behavior:contain;scrollbar-gutter:stable;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
      .oh-terminal-output:focus-visible,.oh-terminal-row:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
      .oh-terminal-row{display:grid;grid-template-columns:8ch 5em minmax(0,1fr) 2.2em 7ch;align-items:center;gap:10px;width:100%;box-sizing:border-box;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;padding:6px 9px;text-align:left;cursor:pointer;font:inherit}
      .oh-terminal-row:hover,.oh-terminal-row[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2)}
      .oh-terminal-type{color:var(--dsw-alias-label-secondary)}
      .oh-terminal-type[data-error=true]{color:var(--dsw-alias-state-error-primary);font-weight:600}
      .oh-terminal-text{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .oh-terminal-detail{background:var(--dsw-alias-bg-layer-2);padding:8px 12px 12px;overflow-wrap:anywhere}
      .oh-terminal-detail pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0}
      @container (max-width:430px){.oh-terminal-row{grid-template-columns:8ch 4em minmax(0,1fr) 2.2em;gap:6px}.oh-terminal-ms{display:none}}
    `;

    const clockOf = (ts) => {
      const d = new Date(Number.isFinite(ts) ? ts : Date.now());
      const two = (n) => String(n).padStart(2, '0');
      return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
    };
    const logTarget = (row) => {
      const known = /^(group|private):[0-9]+$/.exec(row.sessionKey || '');
      if (known) return known[0];
      const params = row.detail?.params;
      const id = (value) => /^[1-9][0-9]*$/.test(String(value ?? '')) ? String(value) : '';
      if (params?.message_type !== 'private' && id(params?.group_id)) return `group:${id(params.group_id)}`;
      if (id(params?.user_id)) return `private:${id(params.user_id)}`;
      return '';
    };
    const logTargetLabel = (key) => key.startsWith('group:') ? `群 ${key.slice(6)}` : `私聊 ${key.slice(8)}`;
    const logLine = (row) => {
      const seq = Number(row?.seq);
      if (!Number.isSafeInteger(seq) || seq < 1) return null;
      const type = Object.prototype.hasOwnProperty.call(LOG_TYPES, row.kind) ? row.kind : 'other';
      const target = logTarget(row);
      const link = row.sessionKey && row.sessionKey !== target ? String(row.sessionKey) : '';
      const action = String(row.action || '');
      const summary = String(row.summary || '').replace(/\s+/g, ' ').trim();
      const text = [target && logTargetLabel(target), link, type === 'upstream' && summary ? summary : (
        summary === action || summary.startsWith(`${action} · `) ? summary : [action, summary].filter(Boolean).join(' · ')
      )].filter(Boolean).join(' · ');
      return {
        seq, type, target, link, row, text,
        search: [text, target, action, LOG_TYPES[type], row.retcode, row.ok === false ? '失败' : row.ok === true ? '成功' : '', row.detail?.message_id,
          row.detail?.params?.message_id, row.detail?.downstream].filter((v) => v != null).join(' ').toLowerCase(),
      };
    };

    function LogTerminal({ active, onSettings }) {
      const { useState, useEffect } = React;
      const [lines, setLines] = useState([]);
      const [filters, setFilters] = useState({ type: 'all', target: '', fail: false, query: '' });
      const [held, setHeld] = useState(null);
      const [open, setOpen] = useState(0);
      const [stream, setStream] = useState('正在连接日志…');
      const [notice, setNotice] = useState('');
      const [stats, setStats] = useState(null);
      const [view] = useState(() => {
        const state = { node: null, scroll: 0, restore: false, cleared: 0, last: 0, streamId: '' };
        state.attach = (node) => { state.node = node; };
        return state;
      });

      useEffect(() => {
        let alive = true;
        let es = null;
        let timer = null;
        let retry = null;
        let queued = [];
        const flush = () => {
          timer = null;
          if (!alive || queued.length === 0) return;
          const batch = queued;
          queued = [];
          setLines((prev) => prev.concat(batch.filter((line) => line.seq > view.cleared)).slice(-LOG_LIMIT));
        };
        const append = (row) => {
          const line = logLine(row);
          if (!line || line.seq <= view.last) return;
          view.last = line.seq;
          queued.push(line);
          if (queued.length > LOG_LIMIT) queued.shift();
          if (timer === null) timer = setTimeout(flush, 40);
        };
        const noteCursor = (ev) => {
          const match = /^([a-f0-9-]{36}):(\d+)$/.exec(ev.lastEventId || '');
          if (!match) return 0;
          view.streamId = match[1];
          return Number(match[2]);
        };
        const startStream = () => {
          if (!alive) return;
          if (typeof EventSource !== 'function') {
            setStream('只显示快照（当前环境不支持实时推送）');
            return;
          }
          let source;
          try {
            const stream = view.streamId ? `&stream=${encodeURIComponent(view.streamId)}` : '';
            source = new EventSource(`${LOG_STREAM_URL}?after=${view.last}${stream}`);
            es = source;
          } catch {
            setStream('无法打开实时日志流');
            return;
          }
          const current = () => alive && source === es;
          source.onopen = () => { if (current()) setStream('实时更新'); };
          source.onerror = () => {
            if (!current()) return;
            setStream('日志流重连中…');
            // 正常断开的自动重连由浏览器处理；热重载期间返回非 SSE 响应时，由页面再接一次。
            if (source.readyState === 2 && retry === null) {
              es = null;
              source.close();
              retry = setTimeout(() => { retry = null; startStream(); }, 3000);
            }
          };
          source.onmessage = (ev) => {
            if (!current()) return;
            try { append(JSON.parse(ev.data)); noteCursor(ev); } catch { /* 忽略不完整帧 */ }
          };
          source.addEventListener('stats', (ev) => {
            if (!current()) return;
            try { setStats(JSON.parse(ev.data)); } catch { /* 忽略不完整帧 */ }
          });
          source.addEventListener('reset', (ev) => {
            if (!current()) return;
            noteCursor(ev);
            if (timer !== null) clearTimeout(timer);
            timer = null;
            queued = [];
            view.last = 0;
            view.cleared = 0;
            setLines([]);
            setHeld(null);
            setOpen(0);
            setNotice('日志来源已重启或重载，正在显示新一轮记录。');
          });
          source.addEventListener('gap', (ev) => {
            if (!current()) return;
            view.last = Math.max(view.last, noteCursor(ev));
            setNotice('离线期间的部分日志已不在可回放窗口内。');
          });
        };
        view.last = 0;
        view.streamId = '';
        void (async () => {
          try {
            const res = await fetch(LOG_RECENT_URL);
            const body = await res.json();
            if (!res.ok || body?.ok !== true) throw new Error('无法读取最近日志');
            if (!alive) return;
            const initial = (Array.isArray(body.rows) ? body.rows : []).map(logLine).filter(Boolean).slice(-LOG_LIMIT);
            view.last = initial.at(-1)?.seq ?? Number(body.stats?.seq || 0);
            view.streamId = body.streamId || '';
            setLines(initial);
            setStats(body.stats || null);
          } catch {
            if (alive) setNotice('最近日志暂时取不到，正在尝试连接实时日志。');
          }
          startStream();
        })();
        return () => {
          alive = false;
          if (timer !== null) clearTimeout(timer);
          if (retry !== null) clearTimeout(retry);
          es?.close();
        };
      }, []);

      // 暂停的是视图，不是 SSE。冻结有界快照，底层缓冲滚动时也不会把旧行从脚下挤走。
      const shownLines = held?.lines ?? lines;
      const query = filters.query.trim().toLowerCase();
      const matches = (line) => (filters.type === 'all' || line.type === filters.type)
        && (!filters.target || line.target === filters.target)
        && (!filters.fail || line.row.ok === false) && (!query || line.search.includes(query));
      const shown = shownLines.filter(matches);
      const targets = [...new Set([filters.target, ...shownLines.map((line) => line.target), ...lines.map((line) => line.target)].filter(Boolean))].sort();
      const pending = held ? lines.filter((line) => line.seq > held.last && matches(line)).length : 0;
      useEffect(() => {
        if (!active || !view.node) return;
        if (held === null) view.node.scrollTop = view.node.scrollHeight;
        else if (view.restore) view.node.scrollTop = view.scroll;
        view.restore = false;
      }, [active, held, lines, filters]);
      const freeze = () => setHeld((prev) => prev ?? { lines, last: lines.at(-1)?.seq ?? view.cleared });
      const onScroll = (event) => {
        if (!active) return;
        const node = event.currentTarget;
        view.scroll = node.scrollTop;
        if (node.scrollHeight - node.clientHeight - node.scrollTop > 24) freeze();
      };
      const clear = () => {
        view.cleared = view.last;
        setLines([]);
        setHeld(null);
        setOpen(0);
        setNotice('已清空当前显示，宿主日志缓冲未删除。');
      };
      const button = (key, label, onClick, props = {}) => h('button', { key, type: 'button', style: S.button, onClick, ...props }, label);
      const filter = (key, value) => setFilters((prev) => ({ ...prev, [key]: value }));
      const option = (key, label) => h('option', { key, value: key }, label);
      const displayStats = typeof stats?.size === 'number' ? ` · 宿主缓冲 ${stats.size}/${stats.limit}` : '';

      return h('section', { className: 'oh-terminal', 'aria-label': 'OneBot 日志' }, [
        h('div', { key: 'head', className: 'oh-terminal-tools' }, [
          h('h2', { key: 'title', style: { margin: 0, fontSize: 18, flex: '1 1 140px' } }, 'OneBot 日志'),
          h('span', { key: 'status', role: 'status', style: stream === '实时更新' ? S.ok : S.muted }, stream),
          button('settings', '枢纽设置', (event) => {
            view.scroll = view.node?.scrollTop ?? 0;
            view.restore = true;
            onSettings(event);
          }),
        ]),
        h('div', { key: 'filters', className: 'oh-terminal-tools', role: 'group', 'aria-label': '筛选日志' }, [
          h('select', { key: 'type', value: filters.type, 'aria-label': '日志类型', style: S.button,
            onChange: (e) => filter('type', e.target.value) }, [option('all', '全部类型'), ...Object.entries(LOG_TYPES).map(([key, label]) => option(key, label))]),
          h('select', { key: 'scope', value: filters.target, 'aria-label': '日志会话', style: S.button,
            onChange: (e) => filter('target', e.target.value) }, [option('', '全部会话'), ...targets.map((key) => option(key, logTargetLabel(key)))]),
          h('label', { key: 'fail', style: { fontSize: 13, whiteSpace: 'nowrap' } }, [
            h('input', { key: 'check', type: 'checkbox', checked: filters.fail, onChange: (e) => filter('fail', e.target.checked) }), '只看失败',
          ]),
          h('input', { key: 'query', type: 'search', className: 'oh-terminal-input', style: S.input,
            'aria-label': '搜索日志', placeholder: '搜索关键词、会话号、消息 ID 或 action', value: filters.query,
            onChange: (e) => filter('query', e.target.value) }),
        ]),
        h('div', { key: 'buttons', className: 'oh-terminal-tools' }, [
          held ? button('follow', '回到最新', () => setHeld(null)) : button('pause', '暂停跟随', freeze),
          button('clear', '清空显示', clear, { title: '只清除当前页面的显示，不删除宿主缓冲' }),
          h('span', { key: 'count', style: S.muted }, held ? `已暂停跟随${pending ? ` · 缓冲中有 ${pending} 条新日志符合筛选` : ''}` : '跟随最新'),
        ]),
        h('div', { key: 'output', ref: view.attach, className: 'oh-terminal-output', onScroll,
          tabIndex: 0, role: 'region', 'aria-label': '日志输出（新日志在底部）', style: S.mono }, shown.length ? shown.map((line) => {
          const { row, seq } = line;
          const expanded = open === seq;
          const type = LOG_TYPES[line.type];
          const label = `${type}${row.ok === false ? ' · 失败' : row.ok === true ? ' · 成功' : ''}`;
          return h('div', { key: seq }, [
            h('button', { key: 'row', type: 'button', className: 'oh-terminal-row', 'aria-expanded': expanded,
              title: [clockOf(row.ts), label, line.text].filter(Boolean).join('  '),
              onClick: () => { if (!expanded) freeze(); setOpen(expanded ? 0 : seq); } }, [
              h('time', { key: 'time', className: 'oh-terminal-type' }, clockOf(row.ts)),
              h('span', { key: 'kind', className: 'oh-terminal-type oh-terminal-text' }, type),
              h('span', { key: 'text', className: 'oh-terminal-text' }, line.text || '（无摘要）'),
              h('span', { key: 'result', className: 'oh-terminal-type', 'data-error': row.ok === false }, row.ok === false ? '失败' : row.ok === true ? '成功' : ''),
              h('span', { key: 'ms', className: 'oh-terminal-type oh-terminal-ms' }, typeof row.ms === 'number' ? `${row.ms} ms` : ''),
            ]),
            expanded ? h('div', { key: 'detail', className: 'oh-terminal-detail' }, [
              h('div', { key: 'label' }, [label, line.target && logTargetLabel(line.target), line.link,
                row.retcode != null ? `返回码 ${row.retcode}` : '', typeof row.ms === 'number' ? `耗时 ${row.ms} ms` : '', `记录 #${seq}`].filter(Boolean).join(' · ')),
              row.summary ? h('div', { key: 'summary' }, String(row.summary)) : null,
              row.detail != null ? h('details', { key: 'raw' }, [
                h('summary', { key: 'toggle' }, '查看记录字段'), h('pre', { key: 'json' }, JSON.stringify(row.detail, null, 2)),
              ]) : null,
            ]) : null,
          ]);
        }) : h('div', { style: { ...S.muted, padding: 12 } }, shownLines.length ? '没有符合当前筛选的日志。' : '暂无日志，等待新事件。')),
        h('div', { key: 'footer', style: S.muted }, `显示 ${shown.length} / ${shownLines.length} 条${displayStats}${notice ? ` · ${notice}` : ''}`),
      ]);
    }

    /** 侧栏图标：一条连线的漏斗，语义是"这里在流过东西"。手绘 SVG，不用 emoji。 */
    function LogIcon() {
      if (!React) return null;
      return h('svg', {
        width: '18',
        height: '18',
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.8',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }, [
        h('path', { key: 'a', d: 'M3 12h5l2-4 3 8 2-4h6' }),
      ]);
    }

    const runApply = (ctx) => {
      /**
       * 读 `configForms`。**读服务属性必须先声明 inject**——cordis 的 ctx 是
       * 反射代理，`vendor\cordis\src\reflect.ts:144` 对没 inject 的属性直接抛
       * `cannot get property "configForms" without inject`；当初就是这一句把
       * `apply` 炸掉、条目变 FAILED、整个桌面壳起不来的。现在 `inject` 里已经
       * 声明了它，这里再兜一层 try/catch 只为了"读不到就少一页配置"。
       */
      const readFormService = () => {
        try {
          return ctx.configForms;
        } catch (err) {
          report('configForms', `读 configForms 失败：${(err && err.message) || err}`, err && err.stack);
          return undefined;
        }
      };
      const formService = readFormService();
      report('client-half', `apply 拿到 ctx（configForms=${formService ? '有' : '（没有）'}，slots=${ctx && ctx.slots ? '有' : '（没有）'}）`);
      if (!React || typeof React.createElement !== 'function') {
        report('client-half', '宿主没给可用的 React（require("react") 失败）：设置页没法建，安静跳过。');
        return;
      }
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
        report('client-half', `宿主没有 slots 服务（slots.inject 不是函数）：设置页没法注册，安静跳过。ctx 键=${ctx ? Object.keys(ctx).slice(0, 20).join(',') : '（没有 ctx）'}`);
        return;
      }
      const matchesHub = (ns) => {
        const v = String(ns ?? '').toLowerCase();
        return v === 'onebot-hub' || v.endsWith(':onebot-hub') || v.includes('onebot-hub');
      };

      const hooksReady = !!React && typeof React.useState === 'function' && typeof React.useEffect === 'function';
      /** `useMemo` 只是优化：宿主没暴露就直接算，绝不因为缺它而崩。 */
      const safeMemo = (fn, deps) => (React && typeof React.useMemo === 'function' ? React.useMemo(fn, deps) : fn());

      /** 订阅快照型 store；store 缺失、getSnapshot/subscribe 抛错都只返回 undefined。 */
      const useSnapshot = (store, label) => {
        const [snap, setSnap] = React.useState(() => safeCall(`${label}:getSnapshot`, () => (store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined), undefined));
        React.useEffect(() => {
          if (!store || typeof store.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined;
          safeCall(`${label}:getSnapshot`, () => setSnap(store.getSnapshot()), undefined);
          const off = safeCall(`${label}:subscribe`, () => store.subscribe(() => setSnap(safeCall(`${label}:getSnapshot`, () => store.getSnapshot(), undefined))), undefined);
          return typeof off === 'function' ? off : undefined;
        }, [store]);
        return snap;
      };

      const errorBox = (title, err) => h('div', { style: S.pre }, [
        h('div', { key: 't', style: { fontWeight: 600 } }, title),
        h('div', { key: 'm', style: { marginTop: 6 } }, String((err && err.message) || err)),
        h('div', { key: 'h', style: { marginTop: 6, ...S.muted } }, '把这段文字发给我就能修（不需要开控制台）。'),
      ]);

      /** 真正的页面主体：hooks 先全部调用，任何计算/渲染错误都落到页面上。 */
      function Page() {
        if (!hooksReady) {
          return h('div', { style: S.muted }, '这个宿主的 React 没有暴露 useState/useEffect，OneBot 枢纽页无法渲染。');
        }
        const forms = formService || readFormService();
        const mirror = forms && typeof forms.describe === 'function'
          ? safeCall('describe', () => forms.describe(), undefined)
          : undefined;
        React.useEffect(() => {
          if (mirror && typeof mirror.ensure === 'function') safeCall('ensure', () => mirror.ensure(), undefined);
        }, [mirror]);
        const mirrorSnap = useSnapshot(mirror, 'mirror');
        const view = mirrorSnap && mirrorSnap.view ? mirrorSnap.view : undefined;
        const namespaces = view && Array.isArray(view.namespaces) ? view.namespaces : [];
        const nsEntry = namespaces.find((entry) => matchesHub(entry && entry.ns)) || {};
        const ns = nsEntry.ns;
        // 一次性里程碑：页面真的渲染起来了（说明 slots 注册与组件树都没问题），
        // 顺便把宿主给的命名空间清单报回去——"入口在、里面没东西"时这就是分诊依据。
        if (!reportedOnce) {
          reportedOnce = true;
          report(
            'page',
            `Page 已渲染；命名空间=${namespaces.map((entry) => (entry && entry.ns) || '?').join(', ') || '（空）'}；命中=${ns || '（无）'}；hooksReady=${hooksReady}`,
          );
        }
        const form = safeMemo(() => (forms && ns && typeof forms.get === 'function' ? safeCall('get', () => forms.get(ns), undefined) : undefined), [forms, ns]);
        const snap = useSnapshot(form, 'form');

        // 本地暂存：{ 路径字符串: 输入框里的原始值 }；只在点保存时才写回宿主。
        const [edits, setEdits] = React.useState({});
        const [filter, setFilter] = React.useState('');
        const [areaId, setAreaId] = React.useState('connection');
        const [busy, setBusy] = React.useState(false);
        const [note, setNote] = React.useState(null);
        /** 哪些枚举字段被切到了"自定义…"（下拉里没有的值，走文本框写）。 */
        const [customKeys, setCustomKeys] = React.useState(() => new Set());
        /** 哪些列表型字段被切到了"以 JSON 编辑"（结构化编辑器之外的手工逃生口）。 */
        const [jsonKeys, setJsonKeys] = React.useState(() => new Set());
        /**
         * 哪些名单行的「额度」面板是展开的（m14190）：键是 `字段:行号`。
         * 展开状态**不进配置**——刷新页面就收起来，免得把"我刚才在看哪个群"存进 profile。
         */
        const [quotaOpen, setQuotaOpen] = React.useState({});
        // 目录在宿主短时缓存；重新打开面板时仍要读最新的系统选择。
        const [modelList, setModelList] = React.useState({ loading: true });
        const [catalogAttempt, retryCatalog] = React.useState(0);
        const [effortState, setEffortState] = React.useState({});
        React.useEffect(() => {
          let alive = true;
          void fetchModelList().then((next) => {
            if (!alive) return;
            setModelList(next);
            if (!next.available && next.note) report('model-list', next.note);
          });
          return () => { alive = false; };
        }, [catalogAttempt]);
        /**
         * 人设库（`m23678`）：设置页里的下拉与 JSON 窗口读的是**运行时那本库**，
         * 不是配置项。`personaEdit` 是那个弹窗的状态：
         * `{ name, text, error, isNew }`／`null`＝关着。
         */
        const [persona, setPersona] = React.useState(() => personaCache.value || { ok: false, presets: [], note: '还没取（正在取）' });
        const [personaEdit, setPersonaEdit] = React.useState(null);
        const [personaBusy, setPersonaBusy] = React.useState(false);
        /**
         * 官方通道扫码（`m34313`）：`{ ok, status, qr, url, appId, note, detail }`。
         * `status` 是 `idle / scanning / ok / failed / expired`——只有 `scanning` 才轮询；
         * 扫完立刻停，别对着一个死状态每秒打一次宿主。
         */
        const [officialQr, setOfficialQr] = React.useState(() => ({ ok: false, status: 'idle', qr: '', url: '', appId: '', note: '', detail: '' }));
        const [officialBusy, setOfficialBusy] = React.useState(false);
        // 运维一栏（`m85685`）：权限预览 + 按会话盘点/导出/清理。只在用户点的时候刷，
        // 不做轮询——这些数字变了也没有"正在发生"的观感。
        const [opsData, setOpsData] = React.useState(() => normalizeOps({ ok: false }));
        const [opsBusy, setOpsBusy] = React.useState(false);
        const [opsScope, setOpsScope] = React.useState('');
        const [opsConfirm, setOpsConfirm] = React.useState('');
        const [opsMsg, setOpsMsg] = React.useState(null);
        const [opsPages, setOpsPages] = React.useState({});
        const [opsRequest] = React.useState(() => ({ revision: 0 }));
        React.useEffect(() => {
          const revision = ++opsRequest.revision;
          void fetchOps('').then((next) => {
            if (revision === opsRequest.revision) setOpsData(next);
          });
          return () => { opsRequest.revision++; };
        }, []);
        React.useEffect(() => {
          let alive = true;
          void fetchOfficialQr().then((next) => {
            if (alive) setOfficialQr(next);
          });
          return () => { alive = false; };
        }, []);
        React.useEffect(() => {
          if (officialQr.status !== 'scanning') return undefined;
          let alive = true;
          const timer = setInterval(() => {
            void fetchOfficialQr().then((next) => {
              if (alive) setOfficialQr(next);
            });
          }, 2000);
          return () => { alive = false; clearInterval(timer); };
        }, [officialQr.status]);
        React.useEffect(() => {
          let alive = true;
          void fetchPersona().then((next) => {
            if (!alive) return;
            setPersona(next);
            if (!next.ok && next.note) report('persona', next.note);
          });
          return () => { alive = false; };
        }, []);
        /** 一次写操作：把回执就地当新状态，成功时在顶栏留一句人话。 */
        const applyPersona = async (payload, okText) => {
          setPersonaBusy(true);
          try {
            const next = await postPersona(payload);
            setPersona(next);
            if (next.ok) setNote({ kind: 'ok', text: okText });
            else setNote({ kind: 'err', text: next.note || '没改成' });
            return next;
          } finally {
            setPersonaBusy(false);
          }
        };
        const storedValue = (key) => (Object.prototype.hasOwnProperty.call(edits, key) ? edits[key] : pickPath(snap && snap.value, key));
        const system = modelList.defaultSelection;
        const pairedOf = (key) => effectiveModel(storedValue(modelPair(key)), system);
        const pending = new Map();
        for (const key of modelKeys) {
          if (MODEL_FIELDS[key].kind !== 'effort' || storedValue(key) === undefined) continue;
          const route = pairedOf(key);
          if (route && !effortState[route.ref]) pending.set(route.ref, route);
        }
        const pendingKey = JSON.stringify([...pending.keys()]);
        React.useEffect(() => {
          let alive = true;
          for (const [ref, route] of pending) {
            if (!pendingEfforts.has(ref)) {
              pendingEfforts.set(ref, fetchEfforts(route).finally(() => pendingEfforts.delete(ref)));
            }
            void pendingEfforts.get(ref).then((result) => {
              if (alive) setEffortState((old) => ({ ...old, [ref]: result }));
            });
          }
          return () => { alive = false; };
        }, [pendingKey]);

        try {
          const value = snap && snap.value !== undefined ? snap.value : undefined;
          const fields = isObject(value) ? flatten(value, [], []) : [];
          // 宿主读配置一律走 `redactSecrets`：`role('secret')` 的字段会被**从值里删掉**
          // （不是清空），所以凭据在 `value` 里根本不存在——不补行的话这些行整行消失，
          // 用户看到的就是"根本没地方填 key"。宿主另给了 secrets（`[{ path, set }]`，只报
          // "设过没设过"，不回显明文），补行与徽章都以它为准。
          // 注意它在**命名空间那一层**（`describe()` → `namespaces: [namespaceView…]` →
          // `namespaceView` 里才有 `secrets`），不是 `view` 顶层——真机上曾经因为读错层
          // 而一行都没补出来。三个可能的落点都看一遍，哪个有就用哪个。
          const secretSource = [snap && snap.secrets, nsEntry.secrets, view && view.secrets]
            .find((list) => Array.isArray(list) && list.length) || [];
          const secretMap = new Map(secretSource
            .filter((secret) => secret && Array.isArray(secret.path) && secret.path.length)
            .map((secret) => [secret.path.join('.'), { path: secret.path.map(String), set: secret.set === true }]));
          // 没默认值的字段（见 ALWAYS_FIELDS）在没配过的 profile 里根本不存在：补成空行，
          // 否则"这一项还没配"看起来就是"这一项不存在"。
          for (const spare of ALWAYS_FIELDS) {
            if (!fields.some((field) => field.key === spare.key)) fields.push({ ...spare, value: undefined });
          }
          for (const [key, secret] of secretMap) {
            if (fields.some((field) => field.key === key)) continue;
            fields.push({ path: secret.path, key, kind: 'string', value: undefined, secret: true });
          }
          const secretKeys = new Set(secretMap.keys());
          const userKeys = new Set(snap && isObject(snap.user) ? flatten(snap.user, [], []).map((field) => field.key) : []);

          const writable = !!(snap && snap.writable);
          const dirtyKeys = Object.keys(edits);

          const modelOptionsFor = () => {
            if (!modelList.available) return null;
            const options = [{ value: '', label: system ? `跟随 DSH · ${system.provider}/${system.model}` : '跟随 DSH 系统默认' }];
            for (const provider of modelList.providers || []) {
              const providerName = provider.name || provider.id;
              for (const model of provider.models || []) {
                const vision = (model.inputModalities || []).includes('image') ? ' · 可看图' : '';
                options.push({
                  value: `${provider.id}/${model.id}`,
                  label: `${providerName} · ${model.name || model.id}${vision}`,
                });
              }
            }
            return options.length > 1 ? options : null;
          };
          const effortFor = (key) => {
            const route = pairedOf(key);
            if (!route) return { pending: modelList.loading, hint: modelList.loading ? '正在读取系统默认模型…' : '无法确定系统路由，请先选择模型，或手填档位。' };
            const info = effortState[route.ref];
            if (!info) return { pending: true, hint: `正在查询 ${route.ref} 的思考档位…` };
            if (!info.ok) return { retry: route.ref, hint: `${route.ref}：${info.note || '档位查询失败'}，可重试或手填。` };
            const current = String(storedValue(key) ?? '').trim();
            const inherited = route.inherited && key === 'agent.defaultReasoningEffort' && system?.reasoningEffort;
            const fallback = inherited || info.defaultEffort;
            const find = (id) => info.efforts.find((item) => item.value === id);
            const defaultLabel = (inherited ? '跟随 DSH' : '模型默认') + (fallback ? ` · ${find(fallback)?.label || fallback}` : '');
            const selected = find(current || fallback);
            const invalid = !!current && !selected;
            const options = info.efforts.length ? [{ value: '', label: defaultLabel }, ...info.efforts] : null;
            const hint = invalid ? `${route.ref} 未声明「${current}」，请换档或使用默认。`
              : !options ? `${route.ref} 没声明思考档位，留空即可。`
              : [route.ref, selected?.value, selected?.description].filter(Boolean).join(' · ');
            return { options, hint, invalid, unsupported: !options };
          };

          const setEdit = (key, next) => setEdits((prev) => {
            const draft = { ...prev };
            if (next === undefined) delete draft[key];
            else draft[key] = next;
            return draft;
          });

          const revert = async (field) => {
            if (!form || !writable) return;
            setBusy(true);
            let ok = false;
            try {
              ok = await safeAwait('unset', () => form.mutate([{ op: 'unset', path: field.path }]), false) === true;
            } finally {
              setBusy(false);
            }
            setNote(ok
              ? { kind: 'ok', text: `已恢复默认：${field.key}` }
              : { kind: 'err', text: `恢复默认被拒绝：${field.key}` });
          };

          const save = async () => {
            if (!form || !writable || dirtyKeys.length === 0) return;
            // 只校验本次改过的组合；旧配置有问题也不拦其它字段保存。
            for (const key of modelKeys) {
              const spec = MODEL_FIELDS[key];
              if (!spec.modelKey || ![key, spec.modelKey].some((k) => dirtyKeys.includes(k))) continue;
              if (!String(storedValue(key) ?? '').trim()) continue;
              const check = effortFor(key);
              if (check.invalid || check.pending) {
                setNote({ kind: 'err', text: `${FIELD_TEXT[key].label}：${check.hint}` });
                return;
              }
            }
            const ops = [];
            const byKey = new Map(fields.map((field) => [field.key, field]));
            for (const key of dirtyKeys) {
              const field = byKey.get(key);
              if (!field) continue;
              const raw = edits[key];
              let next;
              if (field.kind === 'boolean') next = raw === true;
              else if (field.kind === 'number') {
                /**
                 * 留空**不能**变成 0：`Number('')` 是 0 且能过 `isFinite`，于是"我把这个框
                 * 清空"会静默写进一个 0——对上限类字段（`maxReplyChars`、`perDay`）
                 * 0 往往等于"不限"，正好和用户的意图相反。
                 */
                const blank = raw === undefined || raw === null || String(raw).trim() === '';
                if (blank) {
                  setNote({ kind: 'err', text: `${key} 留空了：数字框不会把它当成 0，想恢复默认请点「恢复默认」` });
                  return;
                }
                next = Number(raw);
                if (!Number.isFinite(next)) {
                  setNote({ kind: 'err', text: `${key} 不是合法数字：${String(raw)}` });
                  return;
                }
              } else if (field.kind === 'json') {
                try {
                  next = JSON.parse(String(raw));
                } catch (err) {
                  setNote({ kind: 'err', text: `${key} 不是合法 JSON：${(err && err.message) || err}` });
                  return;
                }
              } else next = String(raw ?? '');
              // 凭据留空 = 不改（宿主只显示"设过没设过"，不该把空串当成"清空"）。
              if (secretKeys.has(key) && field.kind === 'string' && next === '') continue;
              ops.push({ op: 'set', path: field.path, value: next });
            }
            if (ops.length === 0) {
              setEdits({});
              setNote({ kind: 'ok', text: '没有需要写回的改动' });
              return;
            }
            setBusy(true);
            let ok = false;
            try {
              ok = await safeAwait('mutate', () => form.mutate(ops), false) === true;
            } finally {
              setBusy(false);
            }
            if (ok) {
              setEdits({});
              setNote({ kind: 'ok', text: '已保存（写进 profile 的 cordis.patch.yml，插件会重新装配一遍）' });
            } else {
              setNote({ kind: 'err', text: '宿主拒绝了这次写入（多半是 revision 过期：已重新读取当前值，请再改一次）' });
            }
          };

          if (!forms) {
            return h('div', { style: S.muted }, '宿主没有提供配置表单服务（configForms）：本页需要 dsh-client-ui-settings。');
          }
          if (view === undefined) {
            return h('div', { style: S.muted }, '正在读取配置…（如果一直停在这里，把这句话发给我）');
          }
          if (snap === undefined) {
            return h('div', { style: S.muted }, '正在读取本插件的配置…（如果一直停在这里，把这句话发给我）');
          }
          if (ns === undefined || snap.status === 'unavailable') {
            return h('div', null, [
              h('div', { key: 'a' }, '宿主没有为 dsh-onebot-hub 提供可编辑的配置面。'),
              h('div', { key: 'b', style: { marginTop: 6, ...S.muted } }, '通常是：插件没加载，或它的配置里没有 volatile 字段（老版本代码）。'),
              h('pre', { key: 'c', style: S.pre }, `宿主当前提供的命名空间（${namespaces.length} 个）：\n${namespaces.map((entry) => `· ${entry && entry.ns}`).join('\n') || '（空）'}`),
            ]);
          }

          // 过滤同时认配置键与中文名/说明：记得住"看图"记不住 vision.mode 的人也能找到。
          const needle = filter.trim().toLowerCase();
          const matches = (key) => {
            const text = FIELD_TEXT[key] || {};
            return `${key} ${text.label || ''} ${text.note || ''}`.toLowerCase().includes(needle);
          };
          // 搜模型或强度时总能看到配对的另一行。
          const matchedPairs = new Set(modelKeys.filter(matches).map(modelPair));
          const filtered = needle === '' ? fields : fields.filter(({ key }) => matches(key) || matchedPairs.has(modelPair(key)));
          // 选了一家服务商，地址/形状/模型就由那家决定了（`m29830`）——这三格只剩"看着碍事"和
          // "改完还不生效"，所以直接不显示；想手填就把服务商切回「自定义」，那时它们才回来。
          // 判据要**跟着当前正在编辑的值**走（`edits` 优先），否则刚在下拉里选了一家、这一行
          // 还要等一次保存才消失。
          const effOf = (key) => {
            if (Object.prototype.hasOwnProperty.call(edits, key)) return edits[key];
            const field = fields.find((item) => item.key === key);
            return field ? field.value : undefined;
          };
          const visible = filtered
            .filter((field) => !presetHidden(field.key, effOf('tts.provider')))
            .filter((field) => !upstreamHidden(field.key, effOf('upstreamType')));
          const groups = new Map();
          for (const field of visible) {
            const head = settingHead(field);
            if (!groups.has(head)) groups.set(head, []);
            groups.get(head).push(field);
          }
          // 搜索从所有类别找，清除后仍回到原来那一栏。没有归类的新字段也能从运维找到。
          const navAreas = needle || areaId === 'all' ? SETTINGS_AREAS : SETTINGS_AREAS.filter((area) => area.id === areaId);
          const groupKeysFor = (area) => [
            ...area.heads.filter((head) => groups.has(head)),
            ...[...groups.keys()].filter((head) => !area.heads.includes(head) && settingArea(head).id === area.id).sort(),
          ];
          groups.get('upstream')?.sort((a, b) => upstreamRank(a.key) - upstreamRank(b.key));
          const modelRank = (key) => MODEL_FIELDS[key] ? modelKeys.indexOf(key) : modelKeys.length;
          groups.get('agent')?.sort((a, b) => modelRank(a.key) - modelRank(b.key));
          const fieldCount = navAreas.reduce((total, area) => total + groupKeysFor(area).length, 0);

          /**
           * 行 → 干净的配置对象：空值省略、`enabled: true` 省略（少写一个字节，profile 也更好读）。
           *
           * **从原行出发、只重写行编辑器管得着的键**。以前是从零重建，于是「以 JSON 编辑」里写的
           * `probeOnly` 一保存就被静默删掉——探针链路悄悄变回真链路，界面上完全看不出来。
           * 从原行复制也顺带保护了以后新增的键：行编辑器不认识它，不等于它该被删。
           */
          const cleanTarget = (row) => {
            const out = { ...row };
            delete out.url; // 规范成 address 一个键
            delete out.probe_only; // 归一成 probeOnly
            out.type = String(row.type || 'ws-dial');
            out.address = String(row.address ?? row.url ?? '');
            if (row.probeOnly === true || row.probe_only === true) out.probeOnly = true;
            else delete out.probeOnly;
            for (const key of ['id', 'selfId', 'nickname', 'accessToken', 'probeSelfId', 'downstreamId']) {
              const value = row[key];
              if (value === undefined || value === null || String(value).trim() === '') delete out[key];
              else out[key] = String(value);
            }
            if (row.reconnectInterval !== undefined && row.reconnectInterval !== null && String(row.reconnectInterval) !== '') {
              const n = Number(row.reconnectInterval);
              out.reconnectInterval = Number.isFinite(n) && n > 0 ? n : String(row.reconnectInterval);
            } else {
              delete out.reconnectInterval;
            }
            if (row.enabled === false) out.enabled = false;
            else delete out.enabled;
            if (!out.address) delete out.address;
            return out;
          };

          /** 行 → 一条源码范围：`{name, path}`。**空行不丢**，否则"添加"按钮刚按下去行就没了。 */
          const cleanScope = (row) => {
            const out = { name: String(row.name ?? ''), path: String(row.path ?? row.dir ?? '') };
            return out;
          };

          /**
           * 分群额度的**面板字段表**（m14190：额度按群逐行配，没有全局块）。
           * `unit` 决定「每日/每月上限」读写的是哪对键：token 口径落 `tokensPerDay/tokensPerMonth`，
           * cost 口径落 `costPerDay/costPerMonth`；单价三项永远写 `price.{input,cache,output}`
           * （每百万 token）——账本只存三元组原值，所以改单价是**自动重算历史账**，不用清账。
           */
          const QUOTA_FIELDS = [
            { key: 'enabled', kind: 'check', label: '启用额度', hint: '不勾＝这个群不限额（连报数都不出）。限额全 0 也算没配。' },
            { key: 'unit', kind: 'select', label: '计算方法', options: [
              { value: 'token', label: '按 token（输入+缓存+输出合算）' },
              { value: 'cost', label: '按钱（用下面自填的单价折算）' },
            ], hint: '口径是这个群自己的事：贵模型按 token 记，走额度包/内部结算的按钱记。' },
            { key: 'currency', kind: 'text', label: '币种', placeholder: 'CNY', hint: '按钱口径的计价币种；只影响账本显示与文字，不做换算。' },
            { key: 'perDay', kind: 'number', limit: true, label: '每日上限', hint: '按本地自然日 00:00 重置；0 = 不限。' },
            { key: 'perMonth', kind: 'number', limit: true, label: '每月上限', hint: '按本地自然月 1 日重置；0 = 不限。日与月谁先到听谁的。' },
            { key: 'priceInput', kind: 'number', price: 'input', label: '输入单价（每百万 token）', hint: '按钱口径才用得上；改了自动按新价重算历史账。' },
            { key: 'priceCache', kind: 'number', price: 'cache', label: '缓存单价（每百万 token）', hint: '命中缓存那部分；很多中转站比输入便宜一大截。' },
            { key: 'priceOutput', kind: 'number', price: 'output', label: '输出单价（每百万 token）', hint: '模型输出那部分，通常最贵。' },
            { key: 'notice', kind: 'select', label: '报数口径', options: [
              { value: 'detail', label: 'detail · 已用/限额/剩余' },
              { value: 'percent', label: 'percent · 只给剩余百分比' },
              { value: 'off', label: 'off · 不出声' },
            ], hint: '每批末尾给模型补一行报数，它自己心里有数；default 会叮嘱它别把账目播给群友。' },
            { key: 'noticeHint', kind: 'check', label: '顺带提醒模型省着点', hint: '剩余不足时在指导里提一句额度将尽，让它自己收着回话。' },
            { key: 'onExhaust', kind: 'select', label: '用尽后的行为', options: [
              { value: 'notice', label: 'notice · 被 @ 时替模型回一句' },
              { value: 'silent', label: 'silent · 一个字都不发' },
            ], hint: '用尽后那批只存记忆不调模型；恢复后会把期间的原话补给它（最多 20 条）。' },
            { key: 'exhaustedReply', kind: 'text', label: '用尽时的回话', hint: '额度用完又有人 @ 时，替模型发出去的那句固定话术。留空 = 用默认那句；要一个字都不发请把上面「用尽后的行为」选成 silent。' },
            { key: 'cooldownSec', kind: 'number', slot: 'noticeCooldownMs', label: '报数冷却（秒）', hint: '两次报数至少隔这么久，防话痨群刷屏；快用完/已用完时豁免。' },
            { key: 'superuserBypass', kind: 'check', label: '超管 @ 豁免额度', hint: '默认关：超管 @ 也不绕过，账对全群一视同仁。打开后超管 @ 照常调模型，账照记。' },
          ];

          /** 面板里的扁平键 → 额度对象里的真键（`limit` 两项要跟着 `unit` 变）。 */
          const quotaSlot = (field, unit) => {
            if (field.price) return ['price', field.price];
            if (!field.limit) return [field.slot ?? field.key];
            if (unit === 'cost') return [field.key === 'perDay' ? 'costPerDay' : 'costPerMonth'];
            return [field.key === 'perDay' ? 'tokensPerDay' : 'tokensPerMonth'];
          };

          /** 面板字段 → 读出行编辑器那一行上的现值（宽松：写坏的字符串也能读出来给人看）。 */
          const readQuotaField = (quota, field) => {
            const raw = isObject(quota) ? quota : {};
            const [head, tail] = quotaSlot(field, raw.unit === 'cost' ? 'cost' : 'token');
            const value = head === 'price' ? (isObject(raw.price) ? raw.price[tail] : 0) : raw[head];
            if (field.key === 'cooldownSec') return Math.max(0, Math.round(Number(value) || 0) / 1000);
            return value === undefined || value === null ? '' : value;
          };

          /** 写回：面板字段 → 额度对象（数字/布尔按真类型落，字符串数字交给 `normalizeQuota` 兜）。 */
          const writeQuotaField = (quota, field, rawValue) => {
            const next = { ...(isObject(quota) ? quota : {}) };
            const unit = next.unit === 'cost' ? 'cost' : 'token';
            const [head, tail] = quotaSlot(field, unit);
            if (field.key === 'cooldownSec') {
              const sec = Number(rawValue);
              next.noticeCooldownMs = Number.isFinite(sec) ? Math.max(0, Math.round(sec)) * 1000 : 0;
              return next;
            }
            if (head === 'price') {
              const price = { ...(isObject(next.price) ? next.price : {}) };
              price[tail] = quotaNumber(rawValue);
              next.price = price;
              return next;
            }
            next[head] = field.kind === 'check'
              ? Boolean(rawValue)
              : field.kind === 'number'
                ? quotaNumber(rawValue)
                : String(rawValue);   // select 与 text 都是字符串：套数字转换会让 `unit:'cost'` 变 0、把话术清成字面量 "0"
            return next;
          };

          /** 数字框的值落进 JSON 前先转真数字：空＝0（0 就是"不限"，也是它的自然默认）。 */
          const quotaNumber = (rawValue) => {
            if (rawValue === '' || rawValue === null || rawValue === undefined) return 0;
            const num = Number(rawValue);
            return Number.isFinite(num) ? num : 0;
          };

          /**
           * 这一行算不算"写过额度"：**勾了启用**或者**已经填了限额**就算。
           * 勾了启用但限额还没填也留着——那是"正在配"的中间态，存下来面板才不会弹回未勾选；
           * 而"没勾也没填"的行不写 `quota`，JSON 保持干净（也不会让人误以为限了）。
           */
          const quotaWritten = (quota) => {
            if (!isObject(quota)) return false;
            const cost = quota.unit === 'cost';
            const day = Number(cost ? quota.costPerDay : quota.tokensPerDay) || 0;
            const month = Number(cost ? quota.costPerMonth : quota.tokensPerMonth) || 0;
            return quota.enabled === true || day > 0 || month > 0;
          };

          /**
           * 行 → 白名单条目：`{id, mode?, quota?}`（m31030；m14190 起额度也挂在行上）。
           * **空行不丢**；mode 留空（"跟随全局"）不写；取消勾选保留 `enabled:false`。
           * `quota` 只在**真配了**的时候才写进去 —— 没配的群 JSON 里干干净净，不带一坨默认值。
           */
          const cleanWhitelist = (row) => {
            const out = { id: String(row.id ?? row.key ?? '').trim() };
            const mode = String(row.mode ?? '');
            if (mode) out.mode = mode;
            if (row.enabled === false) out.enabled = false;
            if (quotaWritten(row.quota)) {
              // 面板上碰过的字段逐个写回（`readQuotaField` 认宽松值，`writeQuotaField` 落真类型）。
              let quota = isObject(row.quota) ? { ...row.quota } : {};
              for (const field of QUOTA_FIELDS) {
                const value = readQuotaField(quota, field);
                if (value !== '' && value !== undefined) quota = writeQuotaField(quota, field, value);
              }
              out.quota = quota;
            }
            return out;
          };

          /** 行标题旁那颗小徽标：把"这个群按什么算、限多少"直接写在行上，不用点开面板。 */
          const quotaBadgeLimit = (quota) => {
            const cost = quota.unit === 'cost';
            const unit = cost ? (quota.currency || 'CNY') : 'token';
            const parts = [];
            const day = Number(cost ? quota.costPerDay : quota.tokensPerDay) || 0;
            const month = Number(cost ? quota.costPerMonth : quota.tokensPerMonth) || 0;
            if (day > 0) parts.push(`每日 ${cost ? `${day} ${unit}` : day}`);
            if (month > 0) parts.push(`每月 ${cost ? `${month} ${unit}` : month}`);
            return parts.length ? parts.join(' / ') : '限额未填（＝不限）';
          };

          /**
           * 每种列表**各是什么**（`LIST_EDITORS` 里只能放严格 JSON，所以函数放这儿）。
           * `kind` 缺省按 `targets` 走，老配置不受影响。
           */
          const LIST_KINDS = {
            targets: {
              clean: cleanTarget,
              add: () => ({ type: 'ws-dial', address: '' }),
              empty: '还没有下游目标（空 = 只接受下游主动拨入）。',
              title: (row) => row.nickname || row.selfId || row.address || row.url || '（未填地址）',
            },
            scopes: {
              clean: cleanScope,
              add: () => ({ name: '', path: '' }),
              empty: '还没有源码范围（空 = agent 问"源码在哪"时会如实说没配）。',
              title: (row) => row.name || row.path || '（未填路径）',
            },
            whitelist: {
              clean: cleanWhitelist,
              add: () => ({ id: '', mode: '' }),
              empty: '名单是空的：白名单制下一个会话都不喂模型。',
              title: (row) => row.id || '（未填）',
              /** 额度按行配（m14190）：这一行有额度就标一眼，省得翻 JSON 才知道配过没有。 */
              badge: (row) => (quotaWritten(row.quota)
                ? `${row.quota.unit === 'cost' ? '按钱' : '按 token'} · ${quotaBadgeLimit(row.quota)}`
                : ''),
              panel: true,
            },
          };

          /**
           * 列表型字段的行编辑器（`LIST_EDITORS` 里声明的那些）。
           *
           * 它只做一件事：把当前**字符串**解析成行、把每次改动立刻序列化回字符串塞进 `edits`。
           * 这样保存路径一个字都不用改（schema 仍是字符串，profile 里存的仍是同一个 JSON）。
           * 当前值不是合法 JSON 数组时**不猜**：原样给出文本框并说明原因。
           */
          const renderListEditor = (field, text) => {
            const spec = LIST_EDITORS[field.key];
            const raw = text === undefined || text === null ? '' : String(text);
            let rows = null;
            let parseError = '';
            try {
              const parsed = raw.trim() === '' ? [] : JSON.parse(raw);
              if (Array.isArray(parsed)) rows = parsed.map((row) => (isObject(row) ? row : {}));
              else parseError = '当前值不是 JSON 数组';
            } catch (err) {
              parseError = (err && err.message) || String(err);
            }
            if (rows === null) {
              return h('div', { key: 'bad' }, [
                h('div', { key: 'e', style: S.err }, `当前值不是合法 JSON 数组（${parseError}）：按 JSON 改，或者点「恢复默认」清空。`),
                h('textarea', {
                  key: 'ta', rows: 3, value: raw, disabled: !writable || busy, style: { ...S.input, ...S.mono },
                  onChange: (event) => setEdit(field.key, event.target.value),
                }),
              ]);
            }
            const kind = LIST_KINDS[spec.kind] ?? LIST_KINDS.targets;
            const commit = (next) => setEdit(field.key, JSON.stringify(next.map(kind.clean)));
            const update = (index, patch) => commit(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)));
            const remove = (index) => commit(rows.filter((_, at) => at !== index));
            const add = () => commit([...rows, kind.add()]);
            /**
             * 白名单行的「额度」折叠面板（m14190）：额度按群逐行配，计算方法/单价/报数口径都在这。
             * 面板值直接写回这一行的 `row.quota`——`commit` 会顺手跑 `cleanWhitelist`，
             * 没勾"启用"或限额全 0 的行**不写 quota**，所以 JSON 干净、也不误报"限了"。
             */
            const renderQuotaPanel = (row, index) => {
              const openKey = `${field.key}:${index}`;
              const quota = isObject(row.quota) ? row.quota : {};
              const cost = quota.unit === 'cost';
              const badge = kind.badge ? kind.badge(row) : '';
              return h('div', { key: 'q', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
                h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  h('button', {
                    key: 't', type: 'button', style: S.button, disabled: !writable || busy,
                    title: '额度按群逐行配：口径（按 token 还是按钱）、单价、日月上限、报数口径',
                    onClick: () => setQuotaOpen((prev) => {
                      const draft = { ...prev };
                      if (draft[openKey]) delete draft[openKey];
                      else draft[openKey] = true;
                      return draft;
                    }),
                  }, quotaOpen[openKey] ? '收起额度' : '额度'),
                  h('span', { key: 'b', style: { ...S.muted, fontSize: 12 } },
                    badge || '不限额（不勾「启用额度」就是不限）'),
                ]),
                quotaOpen[openKey]
                  ? h('div', {
                    key: 'p',
                    style: { display: 'flex', flexDirection: 'column', gap: 6, padding: 8, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6 },
                  }, [
                    h('div', { key: 'note', style: { ...S.muted, fontSize: 12 } },
                      `这是 ${kind.title(row)} 自己的账：口径、单价、限额、报数口径都在这儿，不跟别的群混算。`),
                    ...QUOTA_FIELDS.map((field) => {
                      const value = readQuotaField(quota, field);
                      const label = field.limit
                        ? `${field.label}（${cost ? (quota.currency || 'CNY') : 'token'}）`
                        : field.label;
                      return h('label', {
                        key: field.key,
                        className: CLS.sub,
                        style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 },
                        title: field.hint || '',
                      }, [
                        h('span', { key: 'l', className: CLS.subLabel, style: { flex: '0 1 auto', maxWidth: 168, minWidth: 72, color: 'var(--dsw-alias-label-secondary)' } }, label),
                        field.kind === 'check'
                          ? h('input', {
                            key: 'c', type: 'checkbox', checked: value === true, disabled: !writable || busy,
                            onChange: (event) => update(index, { quota: writeQuotaField(quota, field, event.target.checked) }),
                          })
                          : field.kind === 'select'
                            ? h('select', {
                              key: 's', value: String(value || field.options[0].value), disabled: !writable || busy,
                              className: CLS.subInput,
                              style: { ...S.input, ...S.mono, flex: '1 1 auto', minWidth: 0 },
                              onChange: (event) => update(index, { quota: writeQuotaField(quota, field, event.target.value) }),
                            }, field.options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
                            : h('input', {
                              key: 'i', type: field.kind === 'number' ? 'number' : 'text',
                              min: field.kind === 'number' ? 0 : undefined,
                              value: value === '' ? '' : String(value),
                              placeholder: field.placeholder,
                              disabled: !writable || busy,
                              className: CLS.subInput,
                              style: { ...S.input, ...S.mono, flex: '1 1 auto', minWidth: 0 },
                              onChange: (event) => update(index, { quota: writeQuotaField(quota, field, event.target.value) }),
                            }),
                      ]);
                    }),
                    h('div', { key: 'foot', style: { ...S.muted, fontSize: 12 } },
                      '用尽后那批只存记忆不调模型，被 @ 时按上面的话术兜一句；额度恢复后会把期间攒的原话补给它（最多 20 条）。账本只存输入/缓存/输出原值，改单价会自动重算历史账。'),
                  ])
                  : null,
              ]);
            };
            return h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
              rows.length === 0
                ? h('div', { key: 'empty', style: S.muted }, kind.empty)
                : null,
              ...rows.map((row, index) => h('div', {
                key: `t:${index}`,
                style: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 },
              }, [
                h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  h('input', {
                    key: 'on', type: 'checkbox', checked: row.enabled !== false, disabled: !writable || busy,
                    title: '取消勾选 = 这条不连接（配置留着，随时再开）',
                    onChange: (event) => update(index, { enabled: event.target.checked }),
                  }),
                  h('span', { key: 'n', style: S.mono }, `#${index + 1} ${kind.title(row)}`),
                  h('button', {
                    key: 'd', type: 'button', style: S.button, disabled: !writable || busy,
                    onClick: () => remove(index),
                  }, '删除'),
                ]),
                ...spec.columns.map((column) => h('label', {
                  key: column.key, className: CLS.sub,
                  style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 },
                }, [
                  h('span', { key: 'l', className: CLS.subLabel, style: { flex: '0 1 auto', maxWidth: 120, minWidth: 48, color: 'var(--dsw-alias-label-secondary)' } }, column.label),
                  Array.isArray(column.options)
                    ? h('select', {
                      key: 's',
                      value: String(row[column.key] ?? column.options[0].value),
                      disabled: !writable || busy,
                      className: CLS.subInput,
                      style: { ...S.input, ...S.mono, flex: '1 1 auto', minWidth: 0 },
                      onChange: (event) => update(index, { [column.key]: event.target.value }),
                    }, column.options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
                    : h('input', {
                      key: 'i',
                      type: column.secret ? 'password' : (column.numeric ? 'number' : 'text'),
                      value: row[column.key] === undefined || row[column.key] === null ? '' : String(row[column.key]),
                      placeholder: column.placeholder,
                      disabled: !writable || busy,
                      className: CLS.subInput,
                      style: { ...S.input, ...S.mono, flex: '1 1 auto', minWidth: 0 },
                      onChange: (event) => update(index, { [column.key]: event.target.value }),
                    }),
                ])),
                kind.panel ? renderQuotaPanel(row, index) : null,
              ])),
              h('div', { key: 'ops', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, [
                h('button', { key: 'add', type: 'button', style: S.button, disabled: !writable || busy, onClick: add }, spec.addLabel),
                h('button', {
                  key: 'raw', type: 'button', style: S.button, disabled: busy,
                  title: '直接改 JSON 字符串（粘贴、批量编辑用）',
                  onClick: () => setJsonKeys((prev) => { const draft = new Set(prev); draft.add(field.key); return draft; }),
                }, '以 JSON 编辑'),
                h('span', { key: 'count', style: S.muted }, `${rows.length} 条`),
              ]),
            ]);
          };

          // 能力白名单：勾选即写入（`m38115`）。值仍是那个 JSON 数组字符串，
          // 所以"手写 glob"这条路没被掐掉——勾选只是它的快捷方式。
          const renderCheckGroup = (field, current) => {
            const text = String(current === undefined || current === null ? '' : current);
            const dis = !writable || busy;
            let list = null;
            try {
              const parsed = JSON.parse(text || '[]');
              if (Array.isArray(parsed)) list = parsed.map((x) => String(x));
            } catch {
              list = null;
            }
            const toInput = (next) => setEdit(field.key, JSON.stringify([...new Set(next)]));
            if (list === null) {
              // 不是合法 JSON：不要猜，让人自己改。猜错了写回去等于把配置吃掉。
              return h('span', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, [
                h('textarea', {
                  key: 'ta', rows: 3, value: text, disabled: dis,
                  style: { ...S.input, ...S.mono },
                  onChange: (event) => setEdit(field.key, event.target.value),
                }),
                h('span', { key: 'h', style: S.muted }, '这一项不是合法的 JSON 数组（例如 ["delete_msg"]），先修好它。'),
              ]);
            }
            const has = (v) => list.includes(v);
            const toggle = (v) => toInput(has(v) ? list.filter((x) => x !== v) : [...list, v]);
            const row = (item) => h('label', {
              key: item.value,
              title: item.value,
              style: { display: 'flex', alignItems: 'center', gap: 6, ...(dis ? { opacity: 0.6 } : {}) },
            }, [
              h('input', {
                key: 'c', type: 'checkbox', checked: has(item.value), disabled: dis,
                onChange: () => toggle(item.value),
              }),
              h('span', { key: 'l' }, item.label),
            ]);
            return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
              h('label', {
                key: 'all',
                style: { display: 'flex', alignItems: 'center', gap: 6, ...(dis ? { opacity: 0.6 } : {}) },
              }, [
                h('input', {
                  key: 'c', type: 'checkbox', checked: has('*'), disabled: dis,
                  onChange: () => toggle('*'),
                }),
                h('strong', { key: 'l' }, '全部放行（*）'),
                h('span', { key: 'n', style: S.muted }, `当前 ${list.length} 项`),
              ]),
              ...(CHECK_GROUPS[field.key] || []).map((group) => h('div', {
                key: group.title, style: { display: 'flex', flexDirection: 'column', gap: 4 },
              }, [
                h('span', { key: 't', style: S.muted }, group.title),
                h('div', {
                  key: 'g',
                  style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '4px 12px' },
                }, group.items.map(row)),
              ])),
              h('button', {
                key: 'raw', type: 'button', style: S.button, disabled: busy,
                title: '直接写 glob（比如 send_* 或某个扩展 action），勾选表会跟着重算',
                onClick: () => setCustomKeys((prev) => { const draft = new Set(prev); draft.add(field.key); return draft; }),
              }, '手写 JSON'),
            ]);
          };

          const renderRow = (field) => {
            const dirty = Object.prototype.hasOwnProperty.call(edits, field.key);
            const current = dirty ? edits[field.key] : field.value;
            const isSecret = secretKeys.has(field.key);
            // 凭据的"设过没设过"只能问宿主的 `view.secrets`（`snap.user` 同样被脱敏，
            // 用 userKeys 判断会把已设好的凭据显示成"未设置"）。
            const secretSet = isSecret && secretMap.get(field.key)?.set === true;
            const secretFilled = secretSet || (dirty && String(edits[field.key] ?? '') !== '');
            const modelField = MODEL_FIELDS[field.key];
            const effort = modelField?.kind === 'effort' ? effortFor(field.key) : null;
            const options = ENUM_OPTIONS[field.key] || (modelField?.kind === 'model' ? modelOptionsFor() : effort?.options);
            const retryList = modelField?.kind === 'model' && !modelList.available && !modelList.loading;
            const hint = effort?.hint || (retryList ? `没取到 DSH 的模型清单：${modelList.note || '清单为空'}，可重试或手填。` : '');
            const onCustom = customKeys.has(field.key);
            let control;
            if (options && !onCustom) {
              const currentText = String(current === undefined || current === null ? '' : current);
              const known = options.some((option) => option.value === currentText);
              control = h('select', {
                value: known || modelField ? currentText : '',
                disabled: !writable || busy,
                style: { ...S.input, ...S.mono },
                onChange: (event) => {
                  const next = event.target.value;
                  if (next === '__custom__') {
                    setCustomKeys((prev) => { const draft = new Set(prev); draft.add(field.key); return draft; });
                    return;
                  }
                  setEdit(field.key, next);
                },
              }, [
                ...options.map((option) => h('option', { key: option.value, value: option.value, title: option.description }, option.label)),
                // 当前值不在预设里（手工写过、或是老配置）：如实显示，不要静默改掉它。
                known ? null : h('option', { key: '__unknown__', value: modelField ? currentText : '' }, `（当前值 ${currentText || '（空）'} 不在预设里）`),
                // 已知档位以宿主声明为准；仅在取不到声明时退回手填。
                effort ? null : h('option', { key: '__custom__', value: '__custom__' }, '自定义…'),
              ]);
            } else if (options && onCustom) {
              control = h('span', { style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
                h('input', {
                  key: 'i', type: 'text', value: String(current === undefined || current === null ? '' : current), disabled: !writable || busy,
                  style: { ...S.input, ...S.mono, flex: '1 1 auto' }, onChange: (event) => setEdit(field.key, event.target.value),
                }),
                h('button', {
                  key: 'b', type: 'button', style: S.button, disabled: busy,
                  title: '回到下拉列表（已改的值不会被丢掉）',
                  onClick: () => setCustomKeys((prev) => { const draft = new Set(prev); draft.delete(field.key); return draft; }),
                }, '回到下拉'),
              ]);
            } else if (effort?.unsupported || effort?.pending) {
              control = h('input', {
                type: 'text', value: String(current ?? ''), disabled: true, style: S.input,
                placeholder: effort.pending ? '正在查询…' : '模型默认',
              });
            } else if (CHECK_GROUPS[field.key] && onCustom) {
              control = h('span', { style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
                h('input', {
                  key: 'i', type: 'text', value: String(current === undefined || current === null ? '' : current), disabled: !writable || busy,
                  style: { ...S.input, ...S.mono, flex: '1 1 auto' }, onChange: (event) => setEdit(field.key, event.target.value),
                }),
                h('button', {
                  key: 'b', type: 'button', style: S.button, disabled: busy,
                  title: '回到勾选（已写的内容会按它重新勾好）',
                  onClick: () => setCustomKeys((prev) => { const draft = new Set(prev); draft.delete(field.key); return draft; }),
                }, '回到勾选'),
              ]);
            } else if (CHECK_GROUPS[field.key]) {
              control = renderCheckGroup(field, current);
            } else if (LIST_EDITORS[field.key] && jsonKeys.has(field.key)) {
              // 手工逃生口：粘贴/批量编辑长 JSON 时用，切回去不丢已改的值。
              control = h('span', { style: { display: 'flex', gap: 6, alignItems: 'flex-start' } }, [
                h('textarea', {
                  key: 'ta', rows: 4, value: String(current === undefined || current === null ? '' : current),
                  disabled: !writable || busy, style: { ...S.input, ...S.mono, flex: '1 1 auto' },
                  onChange: (event) => setEdit(field.key, event.target.value),
                }),
                h('button', {
                  key: 'b', type: 'button', style: S.button, disabled: busy,
                  title: '回到一条一条的列表编辑（已改的值不会被丢掉）',
                  onClick: () => setJsonKeys((prev) => { const draft = new Set(prev); draft.delete(field.key); return draft; }),
                }, '回到列表'),
              ]);
            } else if (LIST_EDITORS[field.key]) {
              control = renderListEditor(field, current);
            } else if (field.kind === 'boolean') {
              control = h('input', {
                type: 'checkbox', checked: current === true, disabled: !writable || busy,
                onChange: (event) => setEdit(field.key, event.target.checked),
              });
            } else if (field.kind === 'number') {
              control = h('input', {
                type: 'number', value: String(current === undefined || current === null ? '' : current), disabled: !writable || busy,
                style: { ...S.input, ...S.mono }, onChange: (event) => setEdit(field.key, event.target.value),
              });
            } else if (field.kind === 'json' || (typeof current === 'string' && (current.length > 48 || /(prompt|system|guidance|notes?|roots?)$/.test(field.key)))) {
              control = h('textarea', {
                rows: 3, value: String(current === undefined || current === null ? '' : current), disabled: !writable || busy,
                style: { ...S.input, ...S.mono }, onChange: (event) => setEdit(field.key, event.target.value),
              });
            } else {
              control = h('input', {
                type: isSecret ? 'password' : 'text',
                value: String(current === undefined || current === null ? '' : current), disabled: !writable || busy,
                placeholder: isSecret ? '（凭据：留空 = 不改）' : '',
                style: { ...S.input, ...S.mono }, onChange: (event) => setEdit(field.key, event.target.value),
              });
            }
            const text = FIELD_TEXT[field.key] || {};
            return h('div', { key: field.key, className: CLS.row, style: S.row }, [
              h('div', { key: 'l', className: CLS.label, style: S.label }, [
                h('div', { key: 'zh', style: S.labelZh }, text.label || field.key),
                h('code', { key: 'k', style: S.labelKey }, field.key),
                dirty ? h('span', { key: 'd', style: { ...S.badge, ...S.dirty } }, '已改，未保存') : null,
                isSecret ? h('span', { key: 's', style: S.badge }, secretFilled ? '凭据已设置' : '凭据未设置') : null,
                text.note ? h('span', { key: 'n', style: S.note }, text.note) : null,
              ]),
              h('div', { key: 'c', className: CLS.control, style: S.control }, [
                control,
                hint ? h('div', { key: 'hint', style: { ...S.note, overflowWrap: 'anywhere', ...(effort?.invalid ? S.dirty : {}) } }, hint) : null,
                effort && current ? h('button', {
                  key: 'auto', type: 'button', style: S.button, disabled: !writable || busy,
                  onClick: () => setEdit(field.key, ''),
                }, '使用默认档') : null,
                retryList || effort?.retry ? h('button', {
                  key: 'retry', type: 'button', style: S.button, disabled: busy,
                  onClick: () => {
                    if (retryList) {
                      setModelList({ loading: true });
                      retryCatalog((n) => n + 1);
                    } else {
                      setEffortState((prev) => { const next = { ...prev }; delete next[effort.retry]; return next; });
                    }
                  },
                }, retryList ? '重试模型清单' : '重试档位') : null,
              ]),
              h('div', { key: 'a', className: CLS.actions, style: { flex: '0 0 auto', display: 'flex', gap: 6 } }, [
                dirty ? h('button', {
                  key: 'undo', type: 'button', style: S.button, disabled: busy,
                  onClick: () => setEdit(field.key, undefined),
                }, '撤销') : null,
                (isSecret ? secretSet : userKeys.has(field.key)) && !NO_RESET_KEYS.has(field.key) ? h('button', {
                  key: 'reset', type: 'button', style: S.button, disabled: busy || !writable,
                  title: '删掉 profile 里这一条覆盖，恢复组成层的值',
                  onClick: () => { void revert(field); },
                }, '恢复默认') : null,
              ]),
            ]);
          };

          /**
           * 人设库面板（`m23678`）：下拉选默认人设、按钮打开 JSON 编辑窗口。
           *
           * 放在「人设与预设」这一组的配置行**上面**：预设库现在只有这一个入口
           * （`m24027` 把 `persona.defaultName` / `persona.presets` 两个种子配置项删了——
           * 那两项每次启动都会把设置页里改过的同名预设打回去）。
           */
          const personaPanel = () => {
            const rows = (persona.presets || []).filter((preset) => !preset.hidden);
            const current = persona.defaultName || (rows[0] ? rows[0].name : '');
            const selected = rows.find((preset) => preset.name === current) || null;
            const isDefault = !!current && current === persona.defaultName;
            const open = (preset) => setPersonaEdit({
              name: preset ? preset.name : '',
              isNew: !preset,
              error: '',
              text: JSON.stringify(preset
                ? { name: preset.name, role: preset.role, knowledges: preset.knowledges }
                : { name: '', role: '', knowledges: [] }, null, 2),
            });
            return h('div', { key: 'persona', style: S.card }, [
              h('div', { key: 't', style: S.cardTitle }, '人设库（运行时，改完立即生效）'),
              h('div', { key: 'n', style: S.muted },
                '没绑定过角色的会话都用「默认人设」。这块改的是插件运行时那本库（跟 /presets、/set_preset 同一份），'
                + '改完立即生效、重启还在；想给某个群单独换角色，用群里的 /set_preset 或 /set_role。'),
              h('div', { key: 'bar', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } }, [
                h('span', { key: 'l', style: S.muted }, '默认人设'),
                h('select', {
                  key: 's',
                  value: current,
                  disabled: personaBusy || !writable || !persona.ok || rows.length === 0,
                  style: { ...S.input, width: 'auto', minWidth: 140, maxWidth: 240 },
                  onChange: (event) => {
                    const name = event.target.value;
                    void applyPersona({ op: 'set-default', name }, `默认人设已改为「${name}」`);
                  },
                }, rows.length === 0
                  ? [h('option', { key: '-', value: '' }, '（库里还没有人设）')]
                  : rows.map((preset) => h('option', { key: preset.name, value: preset.name }, preset.name))),
                h('button', {
                  key: 'e',
                  type: 'button',
                  style: S.button,
                  disabled: personaBusy || !persona.ok || !selected,
                  title: '打开 JSON 窗口，直接改这一条的 name / role / knowledges',
                  onClick: () => open(selected),
                }, '编辑 JSON'),
                h('button', {
                  key: 'new',
                  type: 'button',
                  style: S.button,
                  disabled: personaBusy || !persona.ok || !writable,
                  onClick: () => open(null),
                }, '新建'),
                h('button', {
                  key: 'del',
                  type: 'button',
                  style: S.button,
                  disabled: personaBusy || !persona.ok || !current || isDefault || !writable,
                  title: isDefault ? '默认人设不能删：先把别的设成默认' : `删掉「${current}」（绑定到它的会话会回落默认）`,
                  onClick: () => {
                    void applyPersona({ op: 'remove', name: current }, `已删除人设「${current}」`);
                  },
                }, '删除'),
                personaBusy ? h('span', { key: 'b', style: S.muted }, '写入中…') : null,
              ]),
              persona.ok
                ? null
                : h('div', { key: 'err', style: { ...S.err, marginTop: 6 } },
                  `${persona.note || '人设通道不可用'}——但群里的 /presets 与 /set_role 仍然能用。`),
            ]);
          };

          /** JSON 编辑窗口（`m23678`）：改的是选中那一条，保存后回执就地刷新下拉与列表。 */
          /**
           * 官方通道的扫码面板（`m34313`）：一块二维码 + 三种状态。
           *
           * 只在 `official` 这一组出现——它是**这一组**的专属动作，混进别处会让人以为
           * 扫码能顺带配好别的通道。
           */
          const officialPanel = () => {
            const status = officialQr.status;
            const scanning = status === 'scanning';
            const apply = async (op) => {
              setOfficialBusy(true);
              try {
                const next = await postOfficialQr(op);
                setOfficialQr(next);
                if (next.status === 'ok' && next.appId) report('official-qr', `官方通道已绑定应用 ${next.appId}`);
                else if (!next.ok && next.note) report('official-qr', next.note);
              } finally {
                setOfficialBusy(false);
              }
            };
            const line = (text, style) => h('div', { key: `l:${text}`, style: style || S.muted }, text);
            return h('div', { key: 'official', style: S.card }, [
              h('div', { key: 't', style: S.cardTitle }, '扫码连接官方机器人'),
              h('div', { key: 'n', style: S.muted },
                '用手机 QQ 扫一下，自动拿回 appId / appSecret——不用手抄那串密钥。'
                + '凭据存在插件状态里；配置文件里显式写了 appId / appSecret 的话，以你写的为准。'
                + '扫完会立刻用新凭据重连，不用重启。'),
              status === 'ok' && officialQr.appId
                ? line(
                  `已绑定应用 ${officialQr.appId}。想换一个就重新扫码。`
                  + (officialQr.enabled === false
                    ? ' 不过上游类型还不是「官方接口」——在「基础」里选它才会真的连。'
                    : (officialQr.connected ? ' 当前已连上。' : ' 上游类型选的是官方接口，但这会儿没连上（看日志）。')),
                  officialQr.enabled === false || !officialQr.connected ? S.muted : S.ok,
                )
                : null,
              scanning && officialQr.qr
                ? h('img', {
                  key: 'qr',
                  src: officialQr.qr,
                  alt: '扫码绑定官方机器人',
                  style: { display: 'block', width: 200, height: 200, marginTop: 10, imageRendering: 'pixelated', borderRadius: 6 },
                })
                : null,
              scanning && !officialQr.qr && officialQr.url
                ? line(`二维码画不出来，复制这个链接去别处生成：${officialQr.url}`)
                : null,
              officialQr.note && officialQr.note !== '' ? line(officialQr.note, scanning ? S.muted : S.muted) : null,
              h('div', { key: 'bar', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 10 } }, [
                h('button', {
                  key: 'go',
                  type: 'button',
                  style: S.button,
                  disabled: officialBusy || scanning,
                  onClick: () => { void apply('start'); },
                }, scanning ? '正在等扫码…' : (status === 'ok' ? '重新扫码' : '扫码连接')),
                scanning
                  ? h('button', { key: 'no', type: 'button', style: S.button, disabled: officialBusy, onClick: () => { void apply('cancel'); } }, '取消')
                  : null,
                status === 'ok'
                  ? h('button', { key: 'fg', type: 'button', style: S.button, disabled: officialBusy, onClick: () => { void apply('forget'); } }, '清除凭据')
                  : null,
                officialBusy ? h('span', { key: 'b', style: S.muted }, '处理中…') : null,
              ]),
              officialQr.detail ? h('div', { key: 'd', style: { ...S.muted, marginTop: 6, fontSize: 12, opacity: 0.75 } }, officialQr.detail) : null,
            ]);
          };
          /**
           * 运维一栏（`m85685`）：三件事挤一块，因为它们回答的是同一个问题——
           * "这个会话手里有什么、谁能看、怎么搬走/怎么扔"。
           * 数据全部来自 `GET /onebot-hub/ops`（`lib/ops/route.js`），这里只做展示与动作。
           */
          const localTime = value => {
            const d = new Date(value);
            return Number.isFinite(d.getTime()) ? d.toLocaleString('zh-CN', { hour12: false }) : '时间未知';
          };
          const whenText = (when) => {
            if (!when) return '';
            if (typeof when === 'string') return when;
            const kind = when.kind;
            const seconds = Math.round(Number(when.seconds) || 0);
            const interval = seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
            if (kind === 'at') return `定点 ${localTime(Number(when.ts))}`;
            if (kind === 'after') return `${interval}后`;
            if (kind === 'every') return `每 ${interval}`;
            if (kind === 'daily') return `每天 ${when.time || ''}`;
            return '';
          };
          const opsPanel = () => {
            const perm = opsData.permissions || {};
            const readScope = opsData.readScope || {};
            // 输入中的会话和已经盘点的会话分开。列表操作不能顺手换到尚未提交的筛选条件。
            const scopeValue = opsScope.trim();
            const inv = scopeValue === opsData.scope ? opsData.inventory : null;
            const filter = opsData.scope || '全部会话';
            const audit = async scope => {
              const revision = ++opsRequest.revision;
              setOpsBusy(true);
              setOpsConfirm('');
              const next = await fetchOps(scope);
              if (revision !== opsRequest.revision) return;
              const error = next.error || next.inventory?.error;
              if (next.ok) {
                setOpsData(next);
                setOpsPages({});
              }
              setOpsMsg({ ok: next.ok && !error, text: error || (next.ok ? (scope ? '已按会话筛选' : '已刷新全部会话') : '盘点失败') });
              setOpsBusy(false);
            };
            const run = async (body) => {
              const revision = ++opsRequest.revision;
              setOpsBusy(true);
              try {
                const next = await postOps({ scope: opsData.scope, ...body });
                if (revision !== opsRequest.revision) return;
                if (next.ok) setOpsData(next);
                if (body.op === 'purge') setOpsConfirm('');
                const result = next.result || {};
                const ok = next.ok && result.ok === true && (body.op !== 'export' || !!result.file);
                const text = ok ? (result.file || '操作完成') : (result.error || next.error ||
                  (result.failed || []).map(f => f.error || f.where || f).join('；') || '操作失败，未获得成功回执');
                setOpsMsg({ ok, text });
                report('ops', `运维：${text}`);
                return result;
              } finally {
                if (revision === opsRequest.revision) setOpsBusy(false);
              }
            };
            const line = (text, style) => h('div', { key: `l:${text}`, style: style || S.muted }, text);
            const paginate = (key, label, size) => {
              const rows = opsData[key];
              const pages = Math.max(1, Math.ceil(rows.length / size));
              const page = Math.min(opsPages[key] || 0, pages - 1);
              const shift = (delta, title) => h('button', {
                key: title, type: 'button', style: S.button, 'aria-label': label + title,
                disabled: opsBusy || page + delta < 0 || page + delta >= pages,
                onClick: () => setOpsPages(prev => ({ ...prev, [key]: page + delta })),
              }, title);
              return {
                items: rows.slice(page * size, (page + 1) * size),
                bar: h('div', { key: `${key}-bar`, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  line(`${label}（${filter} · ${rows.length} 条）`),
                  pages > 1 ? shift(-1, '上一页') : null,
                  pages > 1 ? line(`${page + 1} / ${pages}`) : null,
                  pages > 1 ? shift(1, '下一页') : null,
                ]),
              };
            };
            const tasks = paginate('tasks', '定时任务', 12);
            const failures = paginate('failures', '发送失败或未确认', 8);
            const invRows = [
              ['原文（时间线 jsonl）', inv && inv.recall],
              ['媒体（blob）', inv && inv.media],
              ['记忆条目', inv && inv.memory],
              ['活跃层（进行中的话题）', inv && inv.active],
              ['定时任务', inv && inv.tasks],
              ['人物档案里那一格', inv && inv.persons],
              ['群档案', inv && inv.group],
              ['话题卡', inv && inv.topics],
              ['原文附件', inv && inv.transcripts],
            ];
            return h('div', { key: 'ops', style: S.card }, [
              h('div', { key: 't', style: S.cardTitle }, '权限与数据（按会话）'),
              h('div', { key: 'n', style: S.muted },
                '权限预览显示当前活跃会话。选择或输入会话键后点「盘点」，可筛选相关任务和发送记录。时间按本机时区显示。删除不可逆。'),
              // ---- 权限预览 ----
              line(`现在这个会话：${readScope.current || '（还没有活跃会话）'}`),
              line(String(readScope.text || ''), S.muted),
              line(`放行给 onebot_call 的写操作：${(perm.writeAllow || []).length ? perm.writeAllow.join('、') : '无（全部按拒绝处理）'}`),
              line(`放行给 onebot_call 的危险操作：${(perm.dangerAllow || []).length ? perm.dangerAllow.join('、') : '无'}`),
              line(
                `无人值守时的审批：${perm.unattended === 'deny' ? '直接拒绝（不会弹给人）' : (perm.unattended === 'auto' ? '自动放行' : '保持询问')}`
                + (perm.permissionPreset ? `　·　枢纽会话的权限预设：${perm.permissionPreset}` : '')
                + (perm.vendor && perm.vendor.label ? `　·　上游实现端：${perm.vendor.label}` : ''),
              ),
              // ---- 按会话数据 ----
              h('div', { key: 'sep', style: { height: 1, background: 'var(--dsw-alias-border-l1)', margin: '10px 0 8px' } }),
              h('div', { key: 'bar', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                opsData.sessions.length ? h('select', {
                  key: 'known', style: { ...S.input, maxWidth: 240 }, 'aria-label': '选择运维会话', disabled: opsBusy,
                  value: opsData.sessions.some(s => s.key === scopeValue) ? scopeValue : '',
                  onChange: e => { setOpsScope(e.target.value); setOpsConfirm(''); },
                }, [h('option', { key: 'none', value: '' }, '选择会话…'), ...opsData.sessions.map(s =>
                  h('option', { key: s.key, value: s.key }, s.label ? `${s.label} · ${s.key}` : s.key))]) : null,
                h('input', {
                  key: 'scope',
                  style: { ...S.input, maxWidth: 260 },
                  placeholder: 'group:123456789 或 private:10001',
                  value: opsScope, disabled: opsBusy, 'aria-label': '运维会话键',
                  onChange: e => { setOpsScope(e.target.value); setOpsConfirm(''); },
                }),
                h('button', {
                  key: 'audit',
                  type: 'button',
                  style: S.button,
                  disabled: opsBusy,
                  onClick: () => { void audit(scopeValue); },
                }, '盘点'),
                h('button', { key: 'all-scopes', type: 'button', style: S.button, disabled: opsBusy,
                  onClick: () => { setOpsScope(''); void audit(''); },
                }, '全部会话'),
                h('button', {
                  key: 'export',
                  type: 'button',
                  style: S.button,
                  disabled: opsBusy || !scopeValue || !inv?.ok,
                  onClick: () => { void run({ op: 'export', scope: scopeValue }); },
                }, '导出'),
                opsBusy ? h('span', { key: 'b', style: S.muted }, '处理中…') : null,
              ]),
              inv && inv.ok
                ? h('div', { key: 'inv', style: { marginTop: 8 } }, invRows.map(([label, n]) => line(
                  `${label}：${n === null || n === undefined ? '数不出来' : n}`,
                  S.muted,
                )))
                : (scopeValue && scopeValue !== opsData.scope ? line('点击「盘点」后应用筛选。') : null),
              // ---- 删除：两道 ----
              h('div', { key: 'danger', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8 } }, [
                h('span', { key: 't', style: S.muted }, '要整段删掉就把会话键原样再填一遍：'),
                h('input', {
                  key: 'confirm',
                  style: { ...S.input, maxWidth: 220 },
                  placeholder: '再填一遍会话键',
                  value: opsConfirm,
                  onChange: (e) => setOpsConfirm(String(e && e.target && e.target.value || '')),
                }),
                h('button', {
                  key: 'purge',
                  type: 'button',
                  style: { ...S.button, borderColor: 'var(--dsw-alias-state-error-primary)' },
                  disabled: opsBusy || !scopeValue || !inv?.ok || opsConfirm.trim() !== scopeValue,
                  onClick: () => { void run({ op: 'purge', scope: scopeValue, confirm: opsConfirm }); },
                }, '删掉这个会话的数据'),
              ]),
              opsMsg ? line(opsMsg.text, opsMsg.ok ? S.ok : S.err) : (opsData.error ? line(opsData.error, S.err) : null),
              // ---- 任务台账 ----
              h('div', { key: 'sep2', style: { height: 1, background: 'var(--dsw-alias-border-l1)', margin: '10px 0 8px' } }),
              tasks.bar,
              opsData.tasks.length === 0
                ? line('还没有任务。', S.muted)
                : h('div', { key: 'tasks', style: { marginTop: 4 } }, tasks.items.map((t) => h('div', {
                  key: `t:${t.id}`,
                  style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' },
                }, [
                  h('span', { key: 's', style: { ...S.muted, flex: '1 1 auto' } },
                    `${t.active === false ? '（已结束）' : (t.paused ? '（已暂停）' : '·')} ${t.id}　${t.title || '（没起名）'}`
                    + `　→ 叫醒 ${t.target || '?'}　${whenText(t.when) || t.every || ''}`
                    + `${t.fireCount ? `　响过 ${t.fireCount} 次` : ''}`
                    + `${t.nextAt ? `　下次 ${localTime(t.nextAt)}` : ''}`
                    + `${t.lastAt ? `　最近触发 ${localTime(t.lastAt)}` : ''}`
                    + (t.lastResult ? `　上次：${String(t.lastResult).slice(0, 40)}` : '')),
                  t.active === false ? null : h('button', {
                    key: 'p',
                    type: 'button',
                    style: S.button,
                    disabled: opsBusy,
                    onClick: () => { void run({ op: t.paused ? 'resume_task' : 'pause_task', id: t.id }); },
                  }, t.paused ? '恢复' : '暂停'),
                  h('button', {
                    key: 'x',
                    type: 'button',
                    style: { ...S.button, borderColor: 'var(--dsw-alias-state-error-primary)' },
                    disabled: opsBusy,
                    onClick: () => { void run({ op: 'remove_task', id: t.id }); },
                  }, '删除'),
                ]))),
              // ---- 投递失败 ----
              h('div', { key: 'sep3', style: { height: 1, background: 'var(--dsw-alias-border-l1)', margin: '10px 0 8px' } }),
              failures.bar,
              opsData.failures.length === 0
                ? line('没有。', S.muted)
                : h('div', { key: 'fails', style: { marginTop: 4 } }, failures.items.map((f) => h('div', {
                  key: `f:${f.id}`,
                  style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' },
                }, [
                  h('span', { key: 's', style: { ...S.muted, flex: '1 1 auto' } },
                    `${f.scope || '?'}　${String(f.text || '').slice(0, 40) || '（无正文）'}`
                    + `${f.at ? `　${localTime(f.at)}` : ''}`
                    + `${f.lastTriedAt ? `　上次重放 ${localTime(f.lastTriedAt)}` : ''}`
                    + `　${f.status === 'unconfirmed' ? '未确认，重放前先核对聊天记录' : f.status || ''}${f.retcode != null ? ` retcode=${f.retcode}` : ''}`
                    + `${f.error ? `　${String(f.error).slice(0, 60)}` : ''}`
                    + `${f.confirmedIds?.length ? `　已确认消息号：${f.confirmedIds.join('、')}` : ''}`
                    + `${Number(f.count) > 1 ? `　×${f.count}` : ''}`
                    + `${f.replayable === false ? `　不能重放：${(f.trimReasons || []).join('、') || '内容不完整'}` : ''}`),
                  h('button', {
                    key: 'r',
                    type: 'button',
                    style: S.button,
                    disabled: opsBusy || f.replayable === false,
                    onClick: () => { void run({ op: 'replay', id: f.id }); },
                  }, '重放'),
                  h('button', {
                    key: 'd',
                    type: 'button',
                    style: S.button,
                    disabled: opsBusy,
                    onClick: () => { void run({ op: 'forget_failure', id: f.id }); },
                  }, '移除'),
                ]))),
              // ---- 导出产物 ----
              opsData.exports.length
                ? h('div', { key: 'exp', style: { marginTop: 8 } }, [
                  line(`最近的导出（${opsData.exports.length} 份，在 <存储目录>/exports/ 下）：`),
                  ...opsData.exports.slice(0, 6).map((f) => line(`${f.name}　${Math.round((f.bytes || 0) / 1024)} KB`, S.muted)),
                ])
                : null,
            ]);
          };
          const personaDialog = () => {
            if (!personaEdit) return null;
            const close = () => setPersonaEdit(null);
            const fail = (text) => setPersonaEdit({ ...personaEdit, error: text });
            const commit = () => {
              let parsed = null;
              try {
                parsed = JSON.parse(personaEdit.text);
              } catch (err) {
                fail(`不是合法 JSON：${(err && err.message) || err}`);
                return;
              }
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                fail('要一个对象：{"name":"…","role":"…","knowledges":["…"]}');
                return;
              }
              const name = String((personaEdit.isNew ? (personaEdit.name || parsed.name) : personaEdit.name) ?? '').trim();
              if (!name) {
                fail('人设必须有名字（保存后改默认、绑定都靠它）');
                return;
              }
              void applyPersona(
                {
                  op: 'save',
                  preset: {
                    name,
                    role: String(parsed.role ?? ''),
                    knowledges: Array.isArray(parsed.knowledges) ? parsed.knowledges : [],
                  },
                },
                `已保存人设「${name}」`,
              ).then((next) => { if (next.ok) setPersonaEdit(null); });
            };
            return h('div', { key: 'overlay', style: S.overlay }, [
              h('div', { key: 'box', style: S.dialog }, [
                h('div', { key: 't', style: S.cardTitle },
                  personaEdit.isNew ? '新建人设' : `编辑人设：${personaEdit.name}`),
                personaEdit.isNew
                  ? h('input', {
                    key: 'name',
                    value: personaEdit.name,
                    placeholder: '人设名字（名字就是身份，保存后要换名只能新建一条）',
                    style: { ...S.input, marginTop: 8 },
                    onChange: (event) => setPersonaEdit({ ...personaEdit, name: event.target.value, error: '' }),
                  })
                  : null,
                h('div', { key: 'n', style: { ...S.muted, marginTop: 8, fontSize: 12 } },
                  'role 是注入 prompt 的第一句（「你是 X，<role>」），写"你是什么人、什么语气"；'
                  + 'knowledges 是一条一条的补充知识，最多 50 条。'),
                h('textarea', {
                  key: 'ta',
                  rows: 16,
                  value: personaEdit.text,
                  spellCheck: false,
                  style: { ...S.input, ...S.mono, marginTop: 6, width: '100%', resize: 'vertical' },
                  onChange: (event) => setPersonaEdit({ ...personaEdit, text: event.target.value, error: '' }),
                }),
                personaEdit.error ? h('div', { key: 'e', style: { ...S.err, marginTop: 6 } }, personaEdit.error) : null,
                h('div', { key: 'act', style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 } }, [
                  h('button', { key: 'c', type: 'button', style: S.button, disabled: personaBusy, onClick: close }, '取消'),
                  h('button', { key: 's', type: 'button', style: S.primary, disabled: personaBusy, onClick: commit }, '保存'),
                ]),
              ]),
            ]);
          };

          return h('div', { className: CLS.page, style: { padding: '4px 2px 40px' } }, [
            h('style', { key: 'css' }, SHEET),
            // 标题行 + 工具条包成一块吸顶（`m31436`）：几十行配置里保存按钮不用再上下找。
            h('div', { key: 'stick', className: CLS.sticky }, [
              h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } }, [
                h('div', { key: 't', style: { fontSize: 15, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, 'OneBot 枢纽'),
                h('div', { key: 'm', style: S.muted }, [
                  `命名空间 ${ns}`,
                  snap.revision === undefined ? '' : ` · revision ${snap.revision}`,
                  ` · ${fields.length} 个配置项`,
                  writable ? '' : ' · 当前 profile 不允许写入',
                ]),
              ]),
              h('div', { key: 'bar', style: { display: 'flex', alignItems: 'center', gap: 10, margin: '6px 0 8px', flexWrap: 'wrap' } }, [
                h('input', {
                  key: 'f', type: 'search', value: filter, placeholder: '过滤配置项（配置键或中文名，如 vision、看图、超管）',
                  style: { ...S.input, maxWidth: 320 }, onChange: (event) => setFilter(event.target.value),
                }),
                h('button', {
                  key: 'save', type: 'button', style: { ...S.primary, opacity: (!writable || busy || dirtyKeys.length === 0) ? 0.5 : 1 },
                  disabled: !writable || busy || dirtyKeys.length === 0, onClick: () => { void save(); },
                }, dirtyKeys.length === 0 ? '保存' : `保存 ${dirtyKeys.length} 项`),
                dirtyKeys.length === 0 ? null : h('button', {
                  key: 'drop', type: 'button', style: S.button, disabled: busy, onClick: () => { setEdits({}); setNote(null); },
                }, '放弃修改'),
                busy ? h('span', { key: 'b', style: S.muted }, '写入中…') : null,
                note ? h('span', { key: 'n', style: note.kind === 'ok' ? S.ok : S.err }, note.text) : null,
              ]),
            ]),
            h('div', { key: 'layout', className: 'oh-settings-layout' }, [
              h('nav', { key: 'nav', className: 'oh-settings-nav', 'aria-label': '枢纽设置分类' },
                [...SETTINGS_AREAS, { id: 'all', label: '全部设置' }].map(({ id, label }) => h('button', {
                  key: id, type: 'button', style: id === areaId && !needle ? S.primary : S.button,
                  'aria-pressed': id === areaId && !needle,
                  onClick: () => { setAreaId(id); setFilter(''); },
                }, label))),
              h('div', { key: 'content', className: 'oh-settings-content' }, [
                h('div', { key: 'hint', style: S.muted }, needle
                  ? '正在搜索所有分类。'
                  : '配置改动点保存后生效；凭据不回显，留空不更改。人设、扫码和运维操作按各自面板的提示执行。'),
                fieldCount === 0 && (needle || areaId !== 'ops')
                  ? h('div', { key: 'empty', style: { ...S.muted, marginTop: 12 } }, needle ? '没有匹配的配置键。' : '此分类没有可显示的配置项。') : null,
                ...navAreas.map((area) => {
                  const heads = groupKeysFor(area);
                  const showOps = area.id === 'ops' && !needle;
                  if (!heads.length && !showOps) return null;
                  return h('section', { key: area.id, 'aria-label': area.label }, [
                    h('h2', { key: 'title', style: { fontSize: 16, margin: '12px 0 6px' } }, area.label),
                    showOps ? h('div', { key: 'ops', style: S.group }, opsPanel()) : null,
                    ...heads.map((head) => h('div', { key: head, style: S.group }, [
                      h('h3', { key: 'heading', style: { fontSize: 13, fontWeight: 600, margin: '0 0 4px' } }, FAMILY_LABELS[head] || head),
                      !needle && head === 'persona' ? personaPanel() : null,
                      !needle && head === 'official' ? officialPanel() : null,
                      ...groups.get(head).map(renderRow),
                    ])),
                  ]);
                }),
              ]),
            ]),
            personaDialog(),
          ]);
        } catch (err) {
          report('render', `OneBot 枢纽页渲染出错：${(err && err.message) || err}`, err && err.stack);
          return errorBox('OneBot 枢纽页渲染出错', err);
        }
      }

      /**
       * 注册进设置侧栏。照既有客户端插件的写法：**回调里自带 try/catch 并回
       * 一个 no-op disposer**，注册失败只上报（`onebot_hub_status.host.clientReports`
       * 上能看到原因），绝不让异常穿回 `inject`/`apply`。
       * `id` 备一个候选：万一是 "同一 id 已被占用"（重复装配/HMR），第二个能顶上。
       */
      const registerSection = (id) => {
        try {
          const off = ctx.slots.register({
            name: 'settings.section',
            id,
            order: 200,
            label: 'OneBot 枢纽',
          }, Page);
          report('client-half', `settings.section 已注册（id=${id}）`);
          return typeof off === 'function' ? off : (() => {});
        } catch (err) {
          report('register', `settings.section 注册失败（id=${id}）：${(err && err.message) || err}`, err && err.stack);
          return null;
        }
      };

      try {
        ctx.slots.inject('settings.section', () => (
          registerSection('onebot-hub') || registerSection('onebot-hub-config') || (() => {})
        ));
        report('client-half', 'settings.section 注册请求已提交');
      } catch (err) {
        report('inject', `slots.inject("settings.section") 本身抛出：${(err && err.message) || err}`, err && err.stack);
      }

      /**
       * 「OneBot 日志」：侧栏一个图标 + 主区一块流水。
       * 两个座位用**同一个 id** 串起来——`sidebar.panellist` 是列表座位（可以挂多个图标），
       * `main` 是按键派发的座位（宿主用侧栏条目的 id 去选主区面板）。
       * 放在同一个回调里注册：侧栏座位不存在时，主区那块也没人打得开，没必要单独挂。
       */
      function LogWorkbench() {
        if (!hooksReady) return h('div', { style: S.muted }, '当前宿主不支持此日志面板。');
        const [showSettings, setShowSettings] = React.useState(false);
        const [opened, setOpened] = React.useState(false);
        return h('div', { className: 'oh-workbench' }, [
          h('style', { key: 'css' }, LOG_SHEET),
          h('div', { key: 'log', className: 'oh-workbench-pane', hidden: showSettings }, h(LogTerminal, {
            active: !showSettings,
            onSettings: () => { setOpened(true); setShowSettings(true); },
          })),
          opened ? h('div', { key: 'settings', className: 'oh-workbench-pane oh-workbench-settings', hidden: !showSettings }, [
            h('div', { key: 'back', className: 'oh-workbench-back' }, h('button', {
              type: 'button', style: S.button, onClick: () => setShowSettings(false),
            }, '返回日志')),
            h('div', { key: 'form', className: 'oh-workbench-form' }, h(Page)),
          ]) : null,
        ]);
      }
      const registerLogPanel = () => {
        const offs = [];
        try {
          offs.push(ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'onebot-log',
            order: 60,
            label: 'OneBot 日志',
          }, LogIcon));
          report('client-half', 'sidebar.panellist 已注册（id=onebot-log）');
        } catch (err) {
          report('register', `sidebar.panellist 注册失败：${(err && err.message) || err}`, err && err.stack);
        }
        try {
          offs.push(ctx.slots.register({ name: 'main', key: 'onebot-log' }, LogWorkbench));
          report('client-half', 'main 面板已注册（key=onebot-log）');
        } catch (err) {
          report('register', `main 面板注册失败：${(err && err.message) || err}`, err && err.stack);
        }
        const real = offs.filter((fn) => typeof fn === 'function');
        if (!real.length) return null;
        return () => {
          for (const fn of real) {
            try {
              fn();
            } catch {
              /* 退订失败不该冒泡 */
            }
          }
        };
      };
      try {
        ctx.slots.inject('sidebar.panellist', () => registerLogPanel() || (() => {}));
      } catch (err) {
        report('inject', `slots.inject("sidebar.panellist") 本身抛出：${(err && err.message) || err}`, err && err.stack);
      }
    };

    const apply = (ctx) => {
      try {
        runApply(ctx);
      } catch (err) {
        report('apply', `客户端装配抛出（已吞掉，避免 web boot 门禁把整个 App 拖死）：${(err && err.message) || err}`, err && err.stack);
      }
    };

    exports.apply = apply;
    /**
     * **必须是声明过的服务才能 `ctx.<服务名>` 读**（`vendor\cordis\src\reflect.ts:144`）。
     * `slots` 是注册座位用的；`configForms` 是读写配置用的（既有客户端插件同样
     * 把它列在 inject 里）。少写一个，读它的那一行就抛。
     */
    exports.inject = ['slots', 'configForms'];
    return module.exports;
  },
});
