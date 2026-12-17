/**
 * 编排层（§21 全局）：把"时间线 → 会话卡 → 上下文装配 → 唤醒 agent → 回复出站"串成一条线。
 *
 * 这一层刻意**不碰协议**（那是 hub.js）也**不碰宿主 API**（那是 lib/index.js 注入的 pool/setup），
 * 所以 `test/m15-e2e.mjs` 能用假 hub + 假 host 把整条链路跑通。
 */

import {
  AWAKE_SILENT_TURNS,
  BatchWindow,
  atTargetsOf,
  detectMention,
  initialWakeState,
  mergePolicyMode,
  resolveAgentPolicy,
  resolveCalled,
  sessionOverrideOf,
  shouldWake,
  unattendedSession,
} from './agent/policy.js';
import { buildDigest } from './memory/digest.js';
import { assembleContext, buildSourceHeader, describeSections, renderWindow } from './memory/assembler.js';
import { contextBudget, toolsOf } from './context-budget.js';
import { memoryBlocks } from './memory/writer.js';
import { topicInput, topicOwnerLookup } from './memory/topic-input.js';
import { matchTopicCards, renderTopicRecall } from './memory/topic-match.js';
import { ReplyBuffer, buildSendParams, describeReply, resolvePartsSpeech } from './reply.js';
import { sendWithReceipt } from './send-receipt.js';
import { isSuperUser } from './chat-commands.js';
import { QUOTA_CATCHUP, QUOTA_HOLD_MAX, quotaKey } from './quota.js';
import { ADMIN_OPS } from './admin.js';
import { full as fullStamp, mdhm } from './stamp.js';
import { flatBreaks } from './text.js';
import { messageToText, segmentsFromParams, segmentsOf } from './protocol.js';
import { TASK_SESSION_KEY } from './tasks.js';
import { displayActor } from './names.js';

export const SESSION_ID_PREFIX = 'onebot-hub:';

const truncate = (v, n = 160) => {
  const s = String(v ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** 多条消息之间的打字间隔（`agent.replyGapMs`）。0 = 连发。 */
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * 一条消息"没有字"时，它在快照里该被写成什么（`m26901` 用户要求）。
 *
 * 图片 / 语音 / 表情包 / 打包转达都是**各自单独成条**的，`text` 是空字符串；而会话卡
 * （`cards.js`）与最近窗口（`assembler.js`）都按"没有文本就不渲染"过滤，于是模型
 * 下一轮完全不知道自己发过这张图——真机上它会再发一遍，或者接不上"这张好看"。
 * 这里给一个占位符，并把时间线 id 一起写进去，下一轮想回看时用 `onebot_raw` 就能取。
 */
function carrierLabel(msg = {}) {
  const memes = (Array.isArray(msg.memeIds) ? msg.memeIds : []).filter(Boolean);
  if (memes.length) return `[表情包 ${memes.join('、')}]`;
  const segs = (Array.isArray(msg.segments) ? msg.segments : []).filter((s) => s?.type !== 'reply');
  const label = messageToText(segs).trim();
  return label.length > 80 ? `${label.slice(0, 80)}…` : label;
}

/** 从一条消息的**内容段数组**里取纯文本（宿主消息是 `[{type:'text',text}]`，不是裸字符串）。 */
export function textOfContent(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('');
}

/**
 * 整条文本只是括号旁白（`（不回复）` / `（沉默）` / `(no reply)`）时，视为"它不想说话"。
 *
 * 这是"文本兜底=发言"（`agent.speakAssistantText=true` 逃生门）里唯一的抑制方式：
 * 兜底默认已关（m30383：发言只走 onebot_reply 工具，回复文本只是内部草稿），
 * 打开逃生门后"这一轮我判断不该开口"仍靠整句括号旁白表达。刻意限制在短且整句被括号包住，
 * 免得把正常内容也吞掉。
 */
export function isSilentMarker(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  /**
   * 「（已回：…）」这类**旁白自述**不是发言。
   *
   * 真机上出现过：模型调完 `onebot_reply` 之后，把"我已经回了什么"写成收尾文本，
   * 而那段文本被当发言发进了群里。它通常整句在括号里、以"已回/已发送"开头，
   * 所以只在这个形状上收紧——正常括号内容（`（笑）`）与长正文都不受影响。
   */
  if (/^[（(]\s*已(回|回复|发|发送|告知|交代|处理|看过|查过)/.test(t) && /[)）]$/.test(t)) return true;
  if (t.length > 24) return false;
  return /^[（(][^（()）]{0,20}[)）]$/.test(t);
}

/**
 * 时间戳（`m02432`：时钟只写在 user message 里——每批都是新增内容，写多少次都只算一次；
 * live 上下文不带时钟，快照因此不会每分钟被整份重注）。
 *
 * 这里给的是**绝对锚点**（`YYYY-MM-DD HH:MM`）：一批消息的头把日期定死，行内再用
 * `MM-DD HH:MM`（`#batchLines`），跨天就不会把昨天的消息当成刚发生的（`m34049`）。
 */
function stampNow() {
  return fullStamp(Date.now());
}

/**
 * 带图消息的短标识（`m24656` 事故）：图消息渲染出来就四个字 `[图片]`，同一分钟的**两张不同图**
 * 在批里长得逐字一样，模型分不清"这条我回过了没有"——真机 16:06 它把一张新图判成"上一条的补描
 * 重复送达"，于是那张图一个字都没回。
 *
 * 只给媒体消息挂：文字消息靠内容本身就能区分，每行都挂 id 只是噪声。取 `message_id` 末六位——
 * 够区分同一分钟里的两条，又不至于把一行撑长。
 */
export const mediaTag = (entry) => {
  const live = entry?.live ?? entry;
  const media = live?.refs?.media;
  if (!Array.isArray(media) || !media.length) return '';
  const mid = String(live?.refs?.message_id ?? entry?.refs?.message_id ?? '');
  const short = mid.replace(/^-/, '').slice(-6);
  return short ? ` #${short}` : '';
};

export const DEFAULT_GUIDANCE = [
  '你挂在一个 QQ 聊天链路上：你的消息由 DSH 用 OneBot v11 协议发出去，聊天里还有别的 bot 和真人。',
  '规则（硬边界，必须遵守）：',
  '- 发言只有一条出口：调 onebot_reply 工具。你写在普通回复文本里的内容只是内部草稿，宿主不会替你发进聊天；不调工具就是沉默。**沉默就是"什么都不发"**——不要用「（看一眼，不接话）」这类括号旁白代替沉默：工具发出去的是字面文本，群里看到的就是这行字。',
  '- 激活期间可能收到【插话 N 条】，被 @ 的优先。一轮可多次调用 onebot_reply，每次立即发送并等待本批回执；下一次不会覆盖或撤销上一次。',
  // `m25796` 用户定案、`m25810` 给的行文：群聊里最常见的一种误读是**把别人的话题当成在跟自己说话**——
  // 上一条恰好是自己发的、下一条接上，就默认"他们在回我"，于是答非所问（16:06 那次把新图当成
  // 上一条的补描，是同一个错觉的另一种形态）。判据给的是**一个动作**（滤掉自己的发言再看），
  // 而不是一句"要仔细读"：动作能执行，形容词不能。
  '- 读上下文时先把**自己发过的消息**滤掉再看一遍：滤掉之后群友之间照样聊得通，说明他们在聊自己的事——这时既不该把它读成"大家在跟我说话"，也不该因为上一条是自己发的，就默认"他们在回我"。',
  '- 判断两条消息是否在接同一个话题，要同时看发送时间和内容。如果间隔较长，且没有明显关联，可以认为前一个话题已经结束，不要硬把后一句接到旧话题上。如果有明确引用或内容明显在接续，隔得久也可以接着聊。',
  '- 下游 bot 已经应答过的话题，不要重复应答。',
  '- 跨会话记忆里的内容，不要在群聊里说出它来自哪个会话。',
  '- 只交代你确实知道的事实；不确定就直说不知道，不要编。',
  '- 每轮都判断有没有值得记住的新结论，即使不回复也一样。需要接着聊的话题用 onebot_memory 的 topics，沿用同一 ID；聊完改成 closed，不用再抄成长期记忆。只有明确重新开始才改回 open。',
  '- 话题卡记当前结论和这件事本身的未决点；不要维护另一份承诺、待办或提醒。用户明确要求定时再用 onebot_task。',
  '- 长期记忆只写独立而值得长期记住的事件，不重复话题卡、人物档案或群档案；有关的人用 related_users 点名。人物的稳定事实进 persons。',
  '- 已确认的本群长期约定写 groups.agreements，日常风格写 groups.style，两者不用混写。',
  '- 只有值得保留逐字措辞时才给本会话话题保存原文附件，点选实际相关的消息；不要整段聊天都存。',
  '- 记什么由你决定，但"这条能不能在别的会话里说"由代码判定——不要自己声明可见性，也不要试图把私聊里的事拿到群里讲。',
  // `m27996` 用户给的原文。来由是 2026-10-27 真机：`send_group_forward_msg` 被 write 闸拒了，
  // 拒绝话里那句"要去 capability.writeAllow 里放行"把它引去翻文件系统找配置文件，翻了二十步
  // （`glob`/`pwsh`/`grep` 一路进到 node_modules 读插件源码）。拒绝话本身已经补了指路（`m27988`），
  // 这一条是兜底的止损：**被拒了就停**，别去找那个改不动的开关。
  '- 工具被拒就直接放弃或向用户说明原因，不要自己去翻插件源码或改配置文件——在聊天里改不了，翻了也没用。',
  // `m84407` 用户定案（云端一次性说明）：这类确认在群里没人点得到——群友一句话不等同于授权。
  // 写的是**下一步做什么**（找超管改权限 / 让用户换个办法），不是"别做"。
  // `m20991`：身份信息曾经被观测层机械地写成 `kind:"identity"` 条目灌进记忆库，和人物档案完全重复
  // （`m16530` 已把那段产线删掉，只剩存量）。提示词这里再堵一次：模型手写的"谁是谁"同样是重复。
  '- **别把"谁是谁"写进记忆**：昵称↔QQ 这类对应关系人物档案里已经有了（【本群认识的人】就是它），再写一条长期记忆只是重复。',
  // `m20991` 用户要求：敏感这件事模型也应该能说。它只会**收窄**（锁在本会话），所以交给模型判断是安全的。
  '- 某条记忆**涉及隐私**（钱、住址、身体、家庭、纠纷），写的时候就带 `sensitive:true`，事后才发现用 `long_term.sensitive:[记忆ID]` 补标。标了它只留在当前会话，任何档位都不跨群；这个标记**只能加不能去**，标错最多是不外传，所以宁可按敏感标。',
  // `m24484`：图要先被看一遍才有内容，而消息本身是即时可见的——所以会出现「还在看」。
  '- 看到「[图片（还在看）]」说明识图还没回来。**别急着说"我看不到图"**：先调 `onebot_image_wait` 等一下（它会把描述取回来）；还在跑就如实说"图还没看清，等下"，别猜图里是什么。',
  // `m38078` 真机：被问"刚才群里聊了什么"时，它凭"上下文里没有"就答"看不到"，可落盘的历史
  // 明明搜得回来。上下文会随重启清空，历史不会——这句话说的是**先搜再答**，不是"要记得"。
  '- 有人问起「刚才 / 昨天 / 之前」聊过什么，先拿 `onebot_recall` 搜一遍再回答；重启会把上下文清空，但落盘的历史还在，别凭"我这儿没有"就说看不到。',
  // 撤回测试的实测结论：官方实现只认 send_msg / get_login_info，回查历史是死路，所以
  // "撤哪一条"只能靠发送回执里的那个号——这里告诉它号在哪儿，撤不撤得掉是另一回事。
  '- 撤回用回执的 `sentMessageIds`。失败只处理没发的部分，未确认的不要重发，不要反复撤回与道歉。',
  // `m77611`：丢弃/合并/降级/截断都写在回执的 `notes` 里。从前它们散在 note/hidden/skipped
  // 十几个字段，模型读不读全凭运气——真机上发生过"以为全发了，其实三段被并进最后一条"。
  '- 回执里有 **`notes`** 就是「有东西没照你说的办」（少发了几条、几张图超了上限、某些内容被截断、参数没生效）。有它就按它叙述，别当成全做完了。',
].join('\n');

/**
 * 无人值守的那一条（`m84407` 用户定案）：只在**策略不是 `ask`** 时拼进指导语。
 *
 * 说得比默认值更早是有意的：`deny` 下审批被自动拒绝，模型收到的只是"被拒了"，
 * 而它更可能去做的事是"再试一次"或"去翻配置文件改权限"——那两条都已经被
 * `DEFAULT_GUIDANCE` 堵过，这里补的是**出路**（找超管 / 换个做法）。
 */
export const UNATTENDED_GUIDANCE =
  '- 需要人点一下的确认（权限审批、让人选一项）在你这里**不会弹给谁**：没人看着的会话直接按拒绝处理。碰到这种拒绝就换个不需要它的做法，或者告诉对方「这需要超管来做」——别反复重试同一个动作，也别自己去找配置文件改权限。';

/**
 * 会话目录配套的指导语（`m32112` 用户定案）：**只在 `cross.enabled` 且目录真的渲染出来时**
 * 追加到 `DEFAULT_GUIDANCE` 后面。
 *
 * 为什么不写进 `DEFAULT_GUIDANCE`：cross 默认是关的，而这段话说的是"你能去别的会话递东西"——
 * 关着的时候它一个字都做不到，写死了就是在教模型调一个会被拒的工具。
 *
 * 两处措辞是用户改过的：① 私聊也算（「不只群」）；② **交代来处是拟人的**，不要禁止。
 * 唯一保留的边界是隐私那条：从私聊听来的别点明是谁、哪段私聊。
 */
/**
 * 会话间转达的两条（`m27441`）。
 *
 * 单独一撮、只在 `cross.enabled` 才拼进去（`m70992`）：工具没注册时它一个字都不该出现——
 * 指一个不存在的工具，模型只会撞一次 unknown tool。
 */
export const CROSS_GUIDANCE = [
  '- **别的会话里有你要的东西，就用 `onebot_session` 开条线问**（另一个群聊过什么、另一个会话里那张图）：递一句过去比猜强；反过来，你手上这个东西那边用得上，也可以递过去。',
  '- 递出去的每一句都会**真的把对面叫醒一次**（一次真实的模型调用）：别拿它当广播，也别替对面写发言——它说什么由它自己决定。开完线不用等，沉默就是它不接。',
];

export const SESSION_GUIDANCE = [
  '- 【会话目录】就是上面列的那些群和私聊——不只群，私聊也一样能递。哪边正在聊的事和这里明显相关，或者你手上的东西那边用得上，就用 `onebot_session` 递过去，不用等谁开口请求。',
  // `m71151` 用户要求：判断依据不止目录那行印象，还要能用"记忆里其它地方发生过的事"。
  // 两处来源各有各的盲区——印象只有 full 档才渲染、记忆只收有出处的条目——所以并列写，
  // 并给了一条"两处都没有就别递"的止损，否则模型会拿"好像有点关系"去递话。
  '- 判断"那边会不会在意"，看两处：目录那一行末尾的「印象：…」（`cross.directory` 开到 `full` 才有），以及你记忆里出处是那一边的条目（`[群 451403506] …`、`[与 小张 的私聊] …` 都是你在那边经历过的事）——两处都看不出关联，才说明这件跟那边没关系。',
  '- 递过去的东西落地时可以自然交代来处——「隔壁群有人在问这个」「X 群昨天聊过」比凭空冒出来更像人话；但从私聊里听来的别点明是谁、哪段私聊，说「听人说过」就够。递出去的每一句都会**真的把对面叫醒一次**：别拿它当广播，也别替对面写发言。',
].join('\n');

/**
 * 连官方接口时才追加的指导语（`m34032` 第 3 条：用户明确要求**在 prompt 里告知"超时会被降级"**）。
 *
 * 为什么要专门说：被动回复窗口是硬约束（5 分钟 / 同一个 `msg_id` 最多 4 次），而批次窗口
 * 加模型思考很容易超。降级成主动消息是**好事**（话照样发出去了），但模型不知道这件事时，
 * 会以为"我回得太慢所以没发出去"，于是重复发送、或者干脆不吭声。
 */
export const OFFICIAL_GUIDANCE = [
  '- 上游现在是 **QQ 官方接口**：一句话要在收到消息后 5 分钟内发出去，同一个 `msg_id` 最多用 4 次。超出这个窗口，枢纽会把回复降级成**主动消息**照常发出去——群里照样看得到，只是不再挂在原来那条消息下面。所以一轮要聊很久时，先把结论说了，别攒到最后。',
  '- 官方接口看不到群成员列表、群名和更早的消息原文。被问到"这里都有谁""这个群叫什么"这类问题时，只能依据你看得见的东西回答，不要编。',
].join('\n');

/**
 * 定时任务的两段指导语（`m35589` 定案）。
 *
 * 一段给**普通会话**（怎么排任务），一段只给**总机会话**（到点只许做一件事）。
 * 分开的理由：总机会话里"你可以说话"是有害的——它一开口，就等于替某个群发了言，
 * 而它既不知道那个群刚聊到哪，也没有任何记忆。
 */
export const TASK_GUIDANCE = [
  '- 要"过一会儿""每天提醒一下"这种，别自己惦记时间——用 `onebot_task` 排一个。到点它会把这事交回给那个会话里的你，你不用在这儿等。',
].join('\n');

/**
 * 总机会话的指导语：它什么都不用做。
 *
 * `m36272` 之后，到点的投递由**枢纽自己**完成（`session/event` 里认出提醒帧就直接叫醒目标），
 * 不再等这一轮模型。所以这里写的是"直接结束"——不让它调工具，才是最快也最不会出错的路径：
 * 真机上它一旦被"fire 被拒""没叫醒"这类信号带偏，就会开始自己想办法，白等过两分半。
 */
export const TASK_MASTER_GUIDANCE = [
  '这一轮只是收个信号：枢纽已经把提醒投给该收的人了。什么都不要做，直接结束。',
].join('\n');

/**
 * 把 capability.writeAllow/dangerAllow 拆成「哪个工具放行了什么」（m70912）。
 *
 * 分两栏是因为两个工具的门是同一份配置：onebot_admin 管群管理那一组，
 * onebot_call 管其余任意 action。混在一起说，模型会以为 admin 的动作能用 onebot_call 走通。
 */
function abilityOf(config) {
  const cap = config?.capability ?? {};
  const all = [...(cap.writeAllow ?? []), ...(cap.dangerAllow ?? [])]
    .map((x) => String(x ?? '').trim())
    .filter(Boolean);
  const globs = all.filter((p) => p.includes('*'));
  const exact = all.filter((p) => !p.includes('*'));
  const adminActions = new Set(Object.values(ADMIN_OPS).map((o) => o.action));
  return {
    call: exact.filter((p) => !adminActions.has(p)),
    admin: exact.filter((p) => adminActions.has(p)),
    globs,
  };
}

export class Mind {
  #batches = new Map(); // sessionKey -> BatchWindow
  #nicknames = new Set(); // 我叫什么（一组：备注名 + 上游真昵称，事故 #11）
  #outcomes = new Map(); // sessionKey -> { ts, action }
  #replies = new Map(); // agentKey -> ReplyBuffer
  // 按会话清理时把缓冲**清空但保留对象**，同时给这个会话换一代：清理前那一轮的迟到产物
  // 在 `deliver` 里对不上代数就被丢掉（复审 T04）。
  #gen = new Map(); // agentKey -> 代数
  #purging = new Set();
  #retiring = new Map();
  #turnGen = new Map(); // agentKey -> 这一轮开始时看到的代数
  #turnEffects = new Map();
  #turnNo = new Map(); // agentKey -> 这个会话自己的回合号（第三轮 T05）
  #feed = new Map(); // agentKey -> 本轮会话账本（session/event 摘要）
  #flushing = new Map();
  /** 每个会话最近一次装配的上下文预算（`m77950` 阶段 3）。 */
  #budgets = new Map();
  /** agentKey -> 真注册成功的工具清单（只用来算描述占多少字）。 */
  #toolLists = new Map();
  /**
   * 额度用尽期间攒下的原话（第二期，m13831）：`#quotaHeld` 是 **quotaKey（群/私聊）** → `{ entries, dropped }`。
   *
   * 这批消息**已经进了时间线**（下一段会话的快照会覆盖它们），但当前这一段的批量窗口
   * 已经在 `flush()` 开头被取走了——留在窗口里会撑爆窗口、留在别处又会被快照重复注入，
   * 所以单独留一份有界副本，专供"额度恢复后补最近 20 条原话"。
   *
   * 按群存而不是按会话存（m14570）：额度是按群设的，会话中途换了一次（预设切换、休眠退役）
   * 攒下的原话不该跟着会话一起丢——那正是额度闸门最该记住的东西。
   */
  #quotaHeld = new Map();
  #quotaSaid = new Map(); // quotaKey -> 上次"额度用尽"兜底话术的时间戳（冷却用）
  /**
   * 插话在飞的会话（sessionKey → 任务集合，m31311；多批插话见 m08218 用户定案）。
   *
   * 早先是"单会话单飞行"，结果**一个回合只放第一批进去**：回合在飞时后续批次虽然每拍都被
   * `scanDue` 挑中，却一律撞在"已有插话在飞"的闸门上返回 `steer:pending`、且**不排水**，
   * 只能堆到回合结束当一整坨进下一轮。改成每会话一组：**闸门降为"每批次一次"**——
   * 批次本身就是节流器（一批最多 `batchMs` 一次），而"递给宿主成功后同步 `batch.flush()`"
   * 已经保证同一批不会被插两次（那条路径里没有 await，单线程下不会被重入）。
   * `#expireAwake` 拿"有没有在飞"当忙。
   */
  #steering = new Map();
  // 只锁本批准备，不锁整轮。等图片时后续消息仍可入窗。
  #preparingSteer = new Map();
  /**
   * 本回合冻结的易变上下文（sessionKey → { text, at }，`m09285` 用户定案走方案 A）。
   *
   * 为什么必须冻结：宿主 `@deepseek-ai/dsh-agent-loop` 的 `preStep` **每个步骤边界**都会
   * `assemble → project`，而 `RuntimeContextProjection.project` 的判据只有
   * `if (this.retained?.text === snapshot) return;` ——文本变**一个字节**就 append 一条
   * user message（追加、不替换）。于是模型在回合里改一条记忆，宿主就把整份 3.6KB 上下文
   * 又塞一条 user 消息进来（真机日志实测：seq 9 与 seq 19 两份快照，3649→3619 字符，
   * 唯一差异是短期记忆少了 `4. 某个用户 是 QQ 10001`）。
   *
   * 冻结点＝**投递**（`pool.wake` 前作废缓存）。投递就是宿主那轮的起点，所以语义正好是
   * "一轮之内文本稳定"；插话走 `pool.steer`、不重新投递，故同一轮内插话也不会刷新。
   * 代价是模型本回合看不到自己刚写的记忆——`onebot_memory` 的回执它照常拿得到。
   *
   * 没有走"把 live 快照改成 `systemPrompt.section`"那条路：它确实永不进转录，但系统提示
   * 是**前缀**，记忆一改就整段缓存失效、整段历史重新计费，比追加在末尾贵得多。
   */
  #liveCache = new Map();
  #topicRecall = new Map();
  /** 这个会话还有几批插话在飞（0 = 没有）。 */
  #steerInFlight(sessionKey) {
    return this.#steering.get(sessionKey)?.size ?? 0;
  }
  /** 上一轮发送失败的会话（agentKey → { text, status, retcode, error }）：下一批开头一次性告知（修3）。 */
  #sendFailures = new Map();
  /**
   * 「发送失败当场回执」的节流账（agentKey → { count, since }，用户 `m25376` 定案）。
   *
   * 为什么需要：失败常常是本轮最后一件事——之后群里没人说话，就永远没有"下一轮"，
   * 模型一直以为自己说出口了（19:10 那次图片就是这样）。所以失败后立刻排一次裸唤醒
   * 把回执递进去。但"重试→又失败→再收到回执"必须有刹车：同一会话在一个窗口里
   * 自动重开的次数有上限，撞到上限就退回老行为（下一批开头告知）。
   */
  #sendFailureNudge = new Map();
  /**
   * 晚到的图片描述（sessionKey → [{ ts, who, text }]，取走即清）：看图是异步旁路，描述生成完时
   * 这批消息可能已经渲染发走（模型只看到裸 `[图片]`）——下一批/插话开头把描述补上，
   * 别让"当时没来得及"变成"永远没有"。
   */
  #lateDescribes = new Map();
  /** 本段会话已经渲染过的条目 id（sessionKey → { set, order }，上限兜底）：晚到描述只补"已经看走"的；还没渲染的条目 live.text 会自然带上描述。 */
  #renderedIds = new Map();
  /**
   * 每个会话的唤醒状态（`dormant` 休眠 / `awake` 激活，见 `lib/agent/policy.js` 的
   * `initialWakeState`）。休眠期**只记录不叫模型**；被叫到才进激活，激活期按批量窗口说话，
   * 连续 `AWAKE_SILENT_TURNS` 轮没开口或空转超过 `awakeMs` 就回休眠（`m01733` 用户定的规则）。
   */
  /** 这一轮“动过手”的标记（`m72467`）：sessionKey → { at, what }。 */
  #external = new Map();
  #wakeStates = new Map(); // sessionKey -> { state, since, lastMsgAt, lastTurnAt, lastCheckAt, silentTurns }
  /**
   * "开局快照已经随哪一段会话给过了"（v4，`m24409`）。每段会话（激活）开始时转录是空的，
   * 模型需要一份"这段之前发生了什么"——但只给**一次**，且只给本批消息**之前**的（同一批
   * 消息再出现在快照里就是重复注入）。交还转录时清掉（见 `#retireAfterDormant`）。
   */
  #openingPresented = new Set(); // sessionKey -> 开局快照已给过

  constructor({ hub, timeline, store, audit, isolation, policy, pool, setup, log, guidance, capabilities, quota, quotaConfigFor, now } = {}) {
    this.hub = hub ?? null;
    /** 当前正在跑的那一轮的会话键：工具（onebot_memory 等）靠它落回正确的会话。 */
    this.activeSessionKey = null;
    this.activeActorId = null;
    /**
     * 说话人跟会话绑（复审 F02）：`activeActorId` 是进程级的，两个会话交替唤醒时会互相覆盖，
     * 而它决定"某个人的私聊事实此刻可不可见"。会话键当初也是这么修好的（`setup` 绑死），
     * 说话人走同一条路：批次的说话人记在这个会话名下，工具与装配都读它。
     */
    this.actorBySession = new Map();
    // 上下文预算账（`m77950`）：每个会话最近一次装配的账，最多留 20 条（多了没人看，还占内存）。
    this.#budgets = new Map();
    this.timeline = timeline ?? hub?.timeline ?? null;
    this.store = store ?? null;
    /** 分群额度账本（m13404，P1 只记不拦）：批次最后一行由它渲染（`quota.render`）。 */
    this.quota = quota ?? null;
    /** 会话口径的额度解析（插件侧闭包：全局默认 + 名单条目覆盖）；没给就退化成"不报数"。 */
    this.quotaConfigFor = typeof quotaConfigFor === 'function' ? quotaConfigFor : null;
    this.audit = audit ?? null;
    this.isolation = isolation ?? null;
    this.policy = policy ?? resolveAgentPolicy({});
    this.pool = pool ?? null;
    this.setup = setup ?? null;
    this.log = log ?? (() => {});
    this.guidance = guidance ?? DEFAULT_GUIDANCE;
    this.capabilities = capabilities ?? [];
    this.selfId = hub?.config?.selfId ?? hub?.config?.upstreamSelfId ?? null;
    /**
     * 名字是**一组**（事故 #11）：配置里的 `nickname`/`upstreamNickname` 是"备注名"，
     * 上游账号的真昵称要靠 `get_login_info` 学。人 @ 我 时用的是哪个名字，事先不知道——
     * 只留一个名字，另一个名字的 @ 就永远叫不醒我。
     */
    this.nickname = hub?.config?.nickname ?? hub?.config?.upstreamNickname ?? null;
    this.#nicknames = new Set([this.nickname, hub?.config?.upstreamNickname].filter(Boolean).map(String));
    this.stats = {
      observed: 0,
      woken: 0,
      silent: 0,
      readonly: 0,
      /** 被会话白名单挡掉的消息数（m31030）：没列出的群/私聊不调模型，`lastObserve.reason` 会写明。 */
      unlisted: 0,
      /** 插话递进在飞回合的消息条数（m31311）。 */
      steered: 0,
      /** 发送失败当场回执实际排上的次数（m25376）。 */
      sendFailureNudges: 0,
      lastSteer: null,
      sent: 0,
      errors: 0,
      /** 进入激活的次数（被叫到、active 节拍、激活期窗口到期都算）。 */
      awakened: 0,
      /** 回休眠的次数（连续沉默、激活空转超时）。 */
      dormant: 0,
      /** 激活结束交还会话的次数（清空宿主转录；用户定案）。 */
      retired: 0,
      lastTurn: null,
      lastSetup: null,
      lastRetire: null,
    };
    this.lastActedAt = now ?? Date.now();
  }

  agentKeyOf(sessionKey) {
    return sessionKey;
  }

  /**
   * 把一个会话在**内存里**留下的东西清掉（复审 F07）。
   *
   * 按会话清理数据时，盘上的原文、记忆、媒体都删了，可这些 Map 还留着这一轮的批次窗口、
   * 唤醒状态、失败队列、迟到描述、外部动作标记——重启前 `onebot_timeline`/快照还能看见影子。
   * 逐张 Map 按会话键和 agent 键各删一次（删不中是无害的）。
   */
  /**
   * 记为"这一轮开始"：递增轮次号，并记下当时的代数（复审 T04）。
   *
   * 公开（T05 起）：`turnOf()` 要跟它配对，测试与外部观测都需要同一个"开轮"动作。
   * 回合结束投递时若代数已经变了（说明中途清理过这个会话），产物直接丢。
   */
  beginTurn(sessionKey) {
    this.#topicRecall.delete(sessionKey);
    this.turnSeq = (this.turnSeq ?? 0) + 1;
    const agentKey = this.agentKeyOf(String(sessionKey ?? ''));
    this.#turnGen.set(agentKey, this.#gen.get(agentKey) ?? 0);
    // 每个会话自己的回合号（第三轮 T05）：`turnSeq` 是进程级的，别的会话一唤醒它就变了，
    // 拿它当"这一轮"的界标会让额度桶随机换——换个桶就等于白给一份额度。
    this.#turnNo.set(agentKey, (this.#turnNo.get(agentKey) ?? 0) + 1);
    this.#turnEffects.set(agentKey, { send: 0, recalls: new Set() });
    return this.generationOf(sessionKey);
  }

  /** 这个会话现在是第几轮（T05：额度这类"按轮"的计数用它，不用全局 `turnSeq`）。 */
  turnOf(sessionKey) {
    const key = String(sessionKey ?? '').trim();
    if (!key) return 0;
    return this.#turnNo.get(this.agentKeyOf(key)) ?? 0;
  }

  /** Limits count attempted wire side effects per hub round, not tool calls. */
  reserveTurnEffect(sessionKey, effect, messageId = '') {
    const state = this.#turnEffects.get(this.agentKeyOf(sessionKey));
    if (!state) return { ok: true };
    if (effect === 'send') {
      if (state.send >= 16) return { ok: false, note: '本轮已到 16 条发送上限；余下不发送，也不要继续补发' };
      state.send += 1;
    } else if (effect === 'recall' && messageId) {
      if (state.recalls.has(messageId)) return { ok: false, note: '本轮已经尝试撤回这个消息 ID，不重复发请求' };
      if (state.recalls.size >= 6) return { ok: false, note: '本轮已到 6 次撤回上限；不要继续重试或补发' };
      state.recalls.add(messageId);
    }
    return { ok: true };
  }

  generationOf(sessionKey) { return this.#gen.get(this.agentKeyOf(sessionKey)) ?? 0; }

  isGenerationCurrent(sessionKey, generation) {
    return !this.#purging.has(sessionKey) && this.generationOf(sessionKey) === generation;
  }

  async beginPurge(sessionKey) {
    if (this.#purging.has(sessionKey)) throw new Error('这个会话正在清理，请等本次完成');
    this.#purging.add(sessionKey);
    let timer;
    try {
      const count = this.forgetSession(sessionKey);
      await Promise.race([
        this.#retiring.get(sessionKey)?.pending,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('旧回合还没有停止，本次未开始删盘上数据')), 5000); }),
      ]);
      return count;
    } catch (err) { this.#purging.delete(sessionKey); throw err; }
    finally { clearTimeout(timer); }
  }

  endPurge(sessionKey) { this.#purging.delete(sessionKey); }

  forgetSession(sessionKey) {
    const key = String(sessionKey ?? '').trim();
    if (!key) return 0;
    const agentKey = this.agentKeyOf(key);
    /**
     * 缓冲**不删、只清空**（复审 T04）：会话级 `onebot_reply` 工具握着这个对象的引用，
     * 工具又只在会话建立时注册一次。删掉 Map 条目后，下一轮新建一个缓冲，而活着的工具
     * 继续往旧对象里写——表现就是"清理完这个会话，它再也说不出话"。
     */
    let cleared = 0;
    const buf = this.#replies.get(agentKey) ?? this.#replies.get(key);
    if (buf?.clear) {
      buf.clear();
      cleared += 1;
    }
    // 换一代：清理前那一轮的迟到产物（`deliver`）对不上代数就被丢掉。
    for (const one of new Set([key, agentKey])) this.#gen.set(one, (this.#gen.get(one) ?? 0) + 1);
    const maps = [
      this.#batches, this.#outcomes, this.#feed, this.#budgets, this.#toolLists,
      this.#quotaHeld, this.#quotaSaid, this.#steering, this.#preparingSteer, this.#liveCache, this.#topicRecall, this.#sendFailures,
      this.#sendFailureNudge, this.#lateDescribes, this.#renderedIds, this.#external, this.#wakeStates,
      this.actorBySession, this.#turnGen, this.#turnNo, this.#turnEffects, this.#openingPresented,
    ];
    for (const map of maps) {
      if (!map?.delete) continue;
      if (map.delete(key)) cleared += 1;
      if (agentKey !== key && map.delete(agentKey)) cleared += 1;
    }
    this.#startPurgeRetirement(key, agentKey);
    return cleared;
  }

  #startPurgeRetirement(sessionKey, agentKey) {
    // 超时只放开本次清理请求；还没结束的停止/退役不能被重试替换，更不能晚到擦掉新会话。
    const diskPurge = this.#purging.has(sessionKey);
    const previous = this.#retiring.get(sessionKey);
    if (previous) {
      previous.diskPurge ||= diskPurge;
      return;
    }
    const flush = this.#flushing.get(sessionKey);
    const reason = 'purged:session-data';
    const retire = async () => {
      const info = await this.pool?.retire?.(agentKey, reason);
      if (info?.ok === false) throw new Error(info.error?.message ?? info.error ?? '旧会话退役失败');
    };
    const pending = (async () => {
      if (typeof this.pool?.quiesce === 'function') {
        // 先停止在飞回合、接住尚未登记的句柄，再等旧轮退出（包括 wake 代理里的换装检查）。
        // 宿主会话 id 最后才退役，不能抢在 create/resume 之前旋转。
        await Promise.all([this.pool.quiesce(agentKey, reason), flush]);
        await retire();
      } else {
        // 兼容只提供 retire 的池：它本身负责停止旧回合。
        await Promise.all([retire(), flush]);
      }
      // 即便请求已超时，也要等旧工具停稳后再原地清一次，才允许后续会话入场。
      this.#replies.get(agentKey)?.clear?.();
    })().finally(() => {
      if (this.#retiring.get(sessionKey)?.pending === pending) this.#retiring.delete(sessionKey);
    });
    this.#retiring.set(sessionKey, { pending, diskPurge });
    pending.catch((err) => this.log(`清理前退役 agent 失败：${err?.message ?? err}`));
  }

  #purgeBlocksAgent(sessionKey) {
    return this.#purging.has(sessionKey) || this.#retiring.has(sessionKey);
  }

  #waitLocalRetirement(sessionKey) {
    // 单独同步 forgetSession 后的新工作可等退役完成；显式删盘（包括超时后的后台退役）不入队。
    const retirement = this.#retiring.get(sessionKey);
    return retirement && !retirement.diskPurge ? retirement.pending.then(() => true, () => false) : null;
  }

  /**
   * 这个 agent 的回复缓冲（没有就建一个）。必须跨轮稳定：会话级 `onebot_reply` 工具握着它的引用，
   * 而工具只在会话首次建立时注册一次（见 flush 里的注释）。
   */
  #replyFor(agentKey) {
    let buf = this.#replies.get(agentKey);
    if (!buf) {
      // 上限在这里钉住（m32420）：只限文字条数，图片不占额度。
      buf = new ReplyBuffer({
        maxText: Number(this.hub?.config?.replyMaxText ?? 3),
        maxImages: Number(this.hub?.config?.replyMaxImages ?? 9),
      });
      this.#replies.set(agentKey, buf);
    }
    return buf;
  }

  /** 释放某个 agent 的回复缓冲（会话被淘汰/关停时调用，避免留着一个再也没人读的引用）。 */
  releaseReply(agentKey) {
    return this.#replies.delete(agentKey);
  }

  /** 这个会话的唤醒状态（没有就按"休眠"建一个）。 */
  #wakeStateFor(sessionKey, now = Date.now()) {
    let st = this.#wakeStates.get(sessionKey);
    if (!st) {
      st = initialWakeState(now);
      this.#wakeStates.set(sessionKey, st);
    }
    return st;
  }

  /** 唤醒状态快照（`onebot_hub_status` 用它，排查"为什么它不说话了"时看得到睡/醒）。 */
  wakeStateOf(sessionKey) {
    const st = this.#wakeStates.get(String(sessionKey));
    return st ? { sessionKey: String(sessionKey), ...st } : null;
  }

  /** 进入激活（重复调用只刷新 `lastCheckAt`，不重置沉默轮数）。 */
  #enterAwake(sessionKey, st, now = Date.now(), reason = null) {
    if (st.state !== 'awake') {
      st.state = 'awake';
      st.since = now;
      st.silentTurns = 0;
      this.stats.awakened += 1;
      this.log(`会话 ${sessionKey} 进入激活（${reason ?? '唤醒'}）`);
    }
    st.lastCheckAt = now;
    return st;
  }

  /** 回休眠（记录原因，便于事后解释"它怎么突然不吭声了"）。 */
  #backToDormant(sessionKey, st, now = Date.now(), reason = '') {
    st.state = 'dormant';
    st.since = now;
    st.lastCheckAt = now;
    st.silentTurns = 0;
    this.stats.dormant += 1;
    if (reason) this.log(`会话 ${sessionKey} 回休眠（${reason}）`);
    // 用户定案：**激活结束就把这一段收尾**——先落盘，再清掉宿主会话的转录。
    void this.#retireAfterDormant(sessionKey, reason);
    return st;
  }

  /**
   * 激活结束的收尾：**落盘 → 交还会话（清空转录）**。
   *
   * 为什么清：一轮激活的转录 = 我们喂进去的本批消息 + 模型的回复，到下一次激活时它就是"旧账"，
   * 而且会排在 system prompt 那个**最近窗口之前**——模型会拿很久以前的话当上下文（用户指出的
   * 那个坑）。清掉之后每次激活都是新会话，上下文完全由 `liveContext()` 现算。
   *
   * 顺序不能反：**先落盘再交还**。会话卡与观察条目本来就是逐条落的，这里再冲一次盘，
   * 保证后面的 dispose 不会带走还没写下去的东西。
   */
  async #retireAfterDormant(sessionKey, reason = '') {
    /**
     * 总机会话**永不交还**（`m35589`）：宿主的排期绑着它的 sessionId，交还＝换新 id ＝
     * 所有定时任务指向一个没人用的会话（到点由宿主另起一个没有我们工具的 agent，中间人就哑了）。
     * 它上下文增长的问题交给 `agent.tasks.resetEvery` 轮换，不靠交还。
     */
    if (sessionKey === TASK_SESSION_KEY) return null;
    const agentKey = this.agentKeyOf(sessionKey);
    try {
      this.hub?.flushStorage?.();
    } catch (err) {
      this.log(`落盘失败（不影响交还会话）：${err?.message ?? err}`);
    }
    /**
     * 清账本放在 **dispose 之后**（不变量⑥「先 dispose 再清」）：`pool.retire` 是异步的，
     * 在它 await 期间迟到的事件/回复会往 `#feed`、回复缓冲里写——先清再 await，那几条就
     * 留在里面，带着旧会话的 `seq` 进入新会话，新会话从头编号就被判成"旧序号"全丢。
     */
    const resetLedgers = () => {
      try {
        this.#feed.delete(agentKey);
        this.#turnEffects.delete(agentKey);
        this.#replyFor(agentKey).clear();
      } catch (err) {
        this.log(`重置会话账本失败（不影响交还）：${err?.message ?? err}`);
      }
    };
    if (!this.pool?.retire) {
      resetLedgers();
      return null;
    }
    try {
      const info = await this.pool.retire(agentKey, `dormant:${reason || 'unknown'}`);
      this.stats.retired = (this.stats.retired ?? 0) + 1;
      resetLedgers();
      // 新会话（转录已清空）⇒ 下一段的第一批要重新带开局快照。
      // 交还失败时**不清**：旧转录还在，再给一遍"这段之前的事"就是重复注入。
      this.#openingPresented.delete(sessionKey);
      // 晚到描述/渲染记录同理清掉：卡补描已经落进会话卡（下一段走快照），留着就是重复注入。
      this.#lateDescribes.delete(sessionKey);
      this.#renderedIds.delete(sessionKey);
      // 用尽期间攒的原话同理清掉：新段的开局快照已经覆盖这段聊天，再补一遍就是重复注入。
      this.#quotaHeld.delete(quotaKey(sessionKey));
      // 没递出去的"发送失败告知"一并清掉（`m25376` 自查）：它是绑在**上一段转录**上的——
      // 那段已经交还、窗口里再也看不到那句话。留下告知可能让它几小时后重发早已过时的内容。
      // 失败本身仍在时间线里（`decision:'failed'`），排查不受影响。
      this.#sendFailures.delete(agentKey);
      this.log(`会话 ${sessionKey} 激活结束：转录已交还（${info?.removed ? `删除 ${info.sessionId}` : `换新会话 id ${info?.sessionId ?? '?'}`}）`);
      return info;
    } catch (err) {
      this.log(`交还会话失败（下次激活会接着用旧转录）：${err?.message ?? err}`);
      return null;
    }
  }

  /**
   * 激活空转超时：**最后一次动静之后** `awakeMs` 没人说话、它也没再开口 → 回休眠。
   * 没有这条就会永远挂着"激活"，下一次有人说话时还以为在对话中途。
   *
   * 动静看两样里更新的那个（m34646 用户定案）：`lastMsgAt`（有人发消息）与
   * `lastTurnAt`（它这一轮回完话）。只按"最后一条消息"算的话，`active` 档会错得很明显：
   * 消息先到、批量窗口和 active 节拍再拖一会儿才唤醒，模型答完时 `awakeMs` 的额度已经
   * 烧掉大半，于是"刚回完话就睡回去"——会话被归档、下一条消息又得从头开快照。
   * 两个都还没有过（刚进激活就空转）才退回 `since`。
   */
  #expireAwake(now = Date.now()) {
    const back = [];
    const limit = Number(this.policy?.awakeMs ?? 0);
    if (!(limit > 0)) return back;
    for (const [sessionKey, st] of this.#wakeStates) {
      if (st.state !== 'awake') continue;
      const last = Math.max(Number(st.lastMsgAt) || 0, Number(st.lastTurnAt) || 0) || Number(st.since) || 0;
      if (now - last < limit) continue;
      // m30055 防误杀：实测 agent 长思考 + 连环排查会把回合拖过 `awakeMs`，此刻归档
      // （宿主 stopActivity）会把在飞回合连同 subagent 一起掐掉。手头有活（在飞回合或
      // 排队中的唤醒）的不算"空转"，顺延到下一拍再判；活儿干完后自然超时回休眠。
      // 插话等待（m31311）同理：steer 任务不在 pool 的账上，`isBusy` 看不见，单独挡。
      if (this.#steerInFlight(sessionKey) > 0) continue;
      if (this.pool?.isBusy?.(this.agentKeyOf(sessionKey))) continue;
      this.#backToDormant(sessionKey, st, now, `激活 ${limit}ms 没有新消息也没有回复`);
      back.push(sessionKey);
    }
    return back;
  }

  /**
   * 记一次“对外界动了手”（`m72467`）：注入下游、执行管理动作、发媒体、建删任务——这些都不是
   * “说话”，但同样推动了世界。以前只认“说没说话”，于是“让下游干活、自己没发言”被当成沉默，
   * 连续两轮就把一个正在干活的会话送回休眠。
   */
  noteExternal(sessionKey, what = '') {
    const key = String(sessionKey ?? '');
    if (!key) return;
    this.#external.set(key, { at: Date.now(), what: String(what ?? '').slice(0, 40) });
  }

  /** 取走并清掉“这一轮动过手”的标记；超过 5 分钟的老标记直接丢掉，免得跨轮串味。 */
  #takeExternal(sessionKey) {
    const key = String(sessionKey ?? '');
    const hit = this.#external.get(key) ?? null;
    if (!hit) return null;
    this.#external.delete(key);
    return Date.now() - hit.at > 5 * 60 * 1000 ? null : hit;
  }

  /**
   * 记"这一轮到底开口没有"，用来决定激活状态要不要结束。
   * 连续 `AWAKE_SILENT_TURNS` 轮没说 → 回休眠（用户定的规则：连续 2 轮沉默）。
   */
  #noteSpokeOutcome(sessionKey, spoke) {
    const st = this.#wakeStateFor(sessionKey);
    if (spoke) {
      st.silentTurns = 0;
      return st;
    }
    if (st.state !== 'awake') return st;
    st.silentTurns += 1;
    if (st.silentTurns >= AWAKE_SILENT_TURNS) {
      this.#backToDormant(sessionKey, st, Date.now(), `连续 ${AWAKE_SILENT_TURNS} 轮没说话`);
    }
    return st;
  }

  /**
   * 把某个会话的 agent **建起来**（已经建过就直接返回），但不喂消息、不叫模型。
   *
   * 为什么要它：聊天管理命令要在**模型跑之前**改这个会话的权限（`/perm`），而权限只能设在一个
   * 已经存在的 `Session` 上——那时会话可能还没被任何一条消息唤醒过。这里复用 `wake()` 同一套
   * setup（同一个回复缓冲、同一套模型选择包装），所以"命令先建的会话"和"聊天建的会话"完全一样，
   * 不会出现"先用命令建的会话没有 onebot_reply 工具"这种偏差。
   */
  async ensureAgent(sessionKey) {
    if (!this.pool) throw new Error('agent 池未接入');
    const generation = this.generationOf(sessionKey);
    const current = () => this.isGenerationCurrent(sessionKey, generation) && !this.#purgeBlocksAgent(sessionKey);
    const cancelled = { ok: false, error: '这个会话正在清理，请稍后再试' };
    const localRetirement = this.#waitLocalRetirement(sessionKey);
    if ((localRetirement && !(await localRetirement)) || !current()) return cancelled;
    const agentKey = this.agentKeyOf(sessionKey);
    return this.pool.enqueue(agentKey, async () => {
      if (!current()) return cancelled;
      const reply = this.#replyFor(agentKey);
      const agent = await this.pool.ensure(
        agentKey,
        this.setup ? (agentCtx, agent) => this.setup(agentCtx, { reply, mind: this, sessionKey, agentKey, agent }) : undefined,
        { isCurrent: current },
      );
      return !current() || agent === null ? cancelled : agentKey;
    });
  }

  /**
   * 上游连上后补全"我是谁"（配置没写账号/昵称时用 get_login_info 与握手结果）。
   *
   * 昵称是**累加**的（`#nicknames` 是一组而不是一个）：配置里写的备注名和上游账号的真昵称
   * 都要能把我叫醒——群里的人是手打 `@真昵称` 还是 `@备注名`，我们事先不知道（事故 #11）。
   */
  setIdentity({ selfId, nickname } = {}) {
    if (selfId) this.selfId = String(selfId);
    if (nickname) {
      this.#nicknames.add(String(nickname));
      if (!this.nickname) this.nickname = String(nickname);
    }
    return this.identity();
  }

  /** 我叫什么、账号是多少（诊断与提示词都在看它）。 */
  identity() {
    return { selfId: this.liveSelfId, nickname: this.nickname, nicknames: [...this.#nicknames] };
  }

  /**
   * "这条链路上我自己是谁"的实时答案。
   *
   * 为什么不能直接用 `this.selfId`：它来自配置 `upstreamSelfId`，而**那条配置是可空的**
   * （账号本来就能从握手/事件里学到）。配置空着时 `this.selfId` 是 `''`，
   * `detectMention` 的 at 比对就恒假——真机症状是"被 @ 了却 mentions: []，休眠态永不唤醒"（事故 #11）。
   * 所以这里按 配置 → 学到的上游账号 兜底。
   */
  get liveSelfId() {
    const configured = String(this.selfId ?? '').trim();
    if (configured) return configured;
    const learned = String(this.hub?.upstreamAccount ?? '').trim();
    return learned || null;
  }

  /** 我叫什么（一组名字，诊断用）。 */
  get nicknames() {
    return [...this.#nicknames];
  }

  /**
   * 记一次会话 setup 的落地情况（诊断用）。
   *
   * 为什么要留这个：`agentCtx.tools?.register?.(...)` 是**静默**的——真宿主里那个 `agentCtx`
   * 如果没暴露 `tools`，回复工具就根本没注册，模型只能写普通文本，于是表现为"叫醒了却不说话"，
   * 和"模型自己决定沉默"长得一模一样。把注册结果记下来就能一眼分辨。
   */
  noteSetup(info = {}) {
    this.stats.lastSetup = { at: Date.now(), ...info };
    return this.stats.lastSetup;
  }

  #newFeed(agentKey = null) {
    return {
      agentKey,
      at: 0,
      turn: null,
      assistantText: '',
      assistantMessages: 0,
      toolCalls: [],
      toolResults: [],
      turnEnd: null,
      turnError: null,
      interrupted: false,
      lastSeq: null,
    };
  }

  /**
   * 记一条**会话账本事件**（宿主的 `session/event`）。
   *
   * 为什么必须有它：真宿主里 `whenIdle()` 只保证"驱动器归于安静"，回合内模型报错/工具参数错
   * 会被 `kick()` 的 `catch {}` 吞掉，`sent=0` 因此无法归因；而会话文件要等关闭才落盘。
   * 这里把 `assistant/message` 正文、`tool/call`、`tool/result`、`turn/end` 的原因留存下来。
   *
   * @param {string} agentKey 会话键（`private:…` / `group:…`）
   * @param {object} event 宿主 `SessionEvent`：`{type, seq, time, data}`
   */
  noteSessionEvent(agentKey, event) {
    if (!agentKey || !event || typeof event.type !== 'string') return null;
    const rec = this.#feed.get(agentKey) ?? this.#newFeed(agentKey);
    this.#feed.set(agentKey, rec);
    // 同一事件可能被 root 级与会话作用域两条订阅同时送到（seq 在同一会话内单调递增），
    // 去重才能保住"同一句话只记一次"——否则模型那句回复会被发两遍。
    if (typeof event.seq === 'number') {
      if (rec.lastSeq !== null && event.seq <= rec.lastSeq) return rec;
      rec.lastSeq = event.seq;
    }
    const data = event.data ?? {};
    rec.at = Date.now();
    if (typeof data.turn === 'number') rec.turn = data.turn;
    if (event.type === 'assistant/message') {
      const text = textOfContent(data.message);
      if (text) rec.assistantText = rec.assistantText ? `${rec.assistantText}\n${text}` : text;
      rec.assistantMessages += 1;
      if (data.interrupted) rec.interrupted = true;
    } else if (event.type === 'tool/call') {
      rec.toolCalls.push({ name: String(data.name ?? ''), arguments: truncate(data.arguments) });
    } else if (event.type === 'tool/result') {
      rec.toolResults.push({
        error: data.error ? `${data.error.name ?? 'error'}: ${data.error.reason ?? data.error.code ?? ''}`.trim() : null,
        text: truncate(textOfContent(data.message)),
      });
    } else if (event.type === 'turn/start') {
      rec.turnStarted = true;
      rec.turnEnd = null;
      rec.turnError = null;
    } else if (event.type === 'turn/end') {
      rec.turnEnd = data.reason?.kind ?? null;
      if (rec.turnEnd && rec.turnEnd !== 'completed') {
        // whenIdle is not a successful turn, and can encompass more than one host turn.
        if (this.#replies.get(agentKey)?.clear()) rec.discardedReply = true;
      }
      if (data.reason?.kind === 'error') rec.turnError = data.reason.error?.message ?? 'unknown';
    }
    return rec;
  }

  /**
   * 只读（§19 `preset: shadow`，或配置 `readonly: true`）：**hub 自己绝不动作**。
   *
   * 这一层管的是"叫不叫模型、以什么身份替它说话"——只读时：
   * 不叫模型（不花 token）、不发消息。**事件照旧广播给下游**：那是 hub 主链路的事，
   * 只读的是 hub 的手，不是下游的眼睛。开关在 hub 上（路由策略），这里只是读它。
   */
  get readonly() {
    return this.hub?.readonly === true;
  }

  /**
   * 这个会话该用哪份策略：全局 `policy` 为底，白名单条目只覆盖 `mode`（`m31030` 定案：
   * 批量窗口等参数全局统一）。每次现算不缓存——设置页改配置后插件会重新装配，但就算
   * 同一实例里配置对象被换掉，这里也立即生效。
   */
  #policyFor(sessionKey) {
    return mergePolicyMode(this.policy, sessionOverrideOf(sessionKey, this.hub?.config));
  }

  /** 某个 agent 最近一轮的会话账本（诊断用）。 */
  feedOf(agentKey) {
    return this.#feed.get(agentKey) ?? null;
  }

  /**
   * 这一轮要不要碰"需要人点一下"的确认门（`m84407` 用户定案：云端直接全部拒绝）。
   *
   * 宿主那两道门（审批卡片、`ask_user_question`）都是**等人回**的：没人看着就一直挂着，
   * 一轮卡死在那里。而枢纽的会话是群友一句话就醒的——屏幕前没有人，确认却算在群友头上。
   *
   * 只对**枢纽自己拉起的会话**（`group:` / `private:`）生效；用户自己开的会话、宿主板子上的
   * 会话、子 agent 一律不动（那里屏幕前真的有人）。`agent.unattended` 三档见
   * `DEFAULT_AGENT_POLICY.unattended`。
   *
   * @param {string} [sessionKey] 省略 = 用当前轮次所在会话
   */
  unattendedAt(sessionKey = null) {
    const key = sessionKey ?? this.activeSessionKey ?? this.stats?.lastTurn?.sessionKey ?? '';
    return unattendedSession(key);
  }

  /** `unattendedAt` 的策略值：`deny` / `auto` / `ask`（`ask` = 老行为，等人）。 */
  unattendedMode(sessionKey = null) {
    const key = sessionKey ?? this.activeSessionKey ?? this.stats?.lastTurn?.sessionKey ?? '';
    const mode = this.#policyFor(key)?.unattended ?? 'deny';
    return unattendedSession(key) ? mode : 'ask';
  }

  /** 上游进来一条事件（hub.js 在写完时间线后调用）。 */
  observe(entry, { event, isSelf = false, nickname, selfId, silent = null } = {}) {
    this.stats.observed += 1;
    /**
     * 只读：观察计数照记，然后**到此为止**——不入批量窗口、不叫模型。
     * 判定放在 `silent` 之前还是之后无所谓（两条路都不叫模型），放前面是为了让日志/统计
     * 把"因为只读而没叫"和"因为命令已答而没叫"分开，排查时不会互相冒充。
     */
    if (this.readonly) {
      this.stats.readonly += 1;
      return { wake: false, reason: 'readonly', batch: 0 };
    }
    /**
     * hub 认定这条**已经被枢纽自己处理过**了（命中聊天管理命令，hub 传 `silent: 'chat-command'`）。
     *
     * 看见了，但不入批量窗口、不叫模型：枢纽已经用同一个账号回过这句话，再让模型说一遍就是
     * 同一个账号对同一句话答两次。注意这不影响消息的转发——那是 hub 主链路的事，已经做完了。
     */
    if (silent) return { wake: false, reason: silent, batch: 0 };
    const sessionKey = entry?.sessionKey ?? 'unknown';
    /**
     * 会话白名单（`m31030` 用户定案）：**没列出来的群/私聊不调模型**——不入批量窗口、
     * 不建唤醒状态、@ 也不理。这道门站在一切判定与花钱之前；"它为什么不醒"直接写在
     * `lastObserve.reason`（`onebot_hub_status` 一眼可见），省得去猜。
     */
    if (sessionOverrideOf(sessionKey, this.hub?.config) === null) {
      this.stats.unlisted += 1;
      this.lastObserve = {
        at: Date.now(),
        sessionKey,
        text: truncate(entry?.text ?? '', 120),
        mentions: [],
        selfId: this.liveSelfId,
        nicknames: this.nicknames,
        atTargets: [],
        wake: false,
        reason: 'unlisted',
        state: null,
        pending: 0,
        downstreamResponded: false,
      };
      return { wake: false, reason: 'unlisted', batch: 0 };
    }
    const payload = event ?? entry?.payload ?? null;
    const mentions = detectMention(payload, {
      selfId: selfId ?? this.liveSelfId,
      nickname: nickname ?? this.nickname,
      nicknames: this.nicknames,
    });

    // 先判"这条根本不值得叫人"：心跳/通知（未开 wakeOnNotice）/自己的消息，**不入批量窗口**。
    // 坑（实测）：以前无条件 `batch.push()`，心跳的批量窗口到期后由 `scanDue` 照常唤醒 agent，
    // 结果每条 meta_event 都白跑一个模型回合（`other:meta_event` 会话跑满 turns）。
    const pre = shouldWake({
      policy: this.#policyFor(sessionKey),
      entry,
      event: payload,
      batch: null,
      mentions,
      isSelf,
      downstreamResponded: false,
    });
    if (!pre.wake && (pre.reason === 'self' || pre.reason === 'mode:observer' || pre.reason.startsWith('kind:'))) {
      // 名单把这一类会话改成 observer 时，"@ 也不醒"是**策略**而不是意外——所以要把原因写进
      // `lastObserve`（`onebot_hub_status` 一次看见），否则这条消息在诊断里彻底不留痕。
      // `self` / 心跳通知不写：它们是常态噪声，会把真正值得看的那条观察冲掉。
      if (pre.reason === 'mode:observer') {
        this.lastObserve = {
          at: Date.now(),
          sessionKey,
          text: truncate(entry?.text ?? payload?.raw_message ?? '', 120),
          mentions: mentions.slice(),
          selfId: this.liveSelfId,
          nicknames: this.nicknames,
          atTargets: atTargetsOf(payload),
          wake: false,
          reason: pre.reason,
          state: null,
          pending: 0,
          downstreamResponded: false,
        };
      }
      return { wake: false, ...pre, batch: 0 };
    }

    const batch = this.#batches.get(sessionKey) ?? new BatchWindow({ size: this.policy.batchSize, ms: this.policy.batchMs });
    batch.push(entry);
    this.#batches.set(sessionKey, batch);

    /**
     * 唤醒状态机（`m01733`）：这一条算一条"新消息"——心跳/自己的话/命令回执都在上面被挡掉了，
     * 所以激活空转超时（`awakeMs`）与 active 节拍都按它计时。休眠期只入窗口、不叫模型。
     */
    const now = Date.now();
    const st = this.#wakeStateFor(sessionKey, now);
    st.lastMsgAt = now;

    const verdict = shouldWake({
      policy: this.#policyFor(sessionKey),
      entry,
      event: payload,
      batch,
      mentions,
      isSelf,
      wakeState: st,
      now,
      downstreamResponded: this.isDownstreamResponded(sessionKey, this.#silenceSince(batch, now)),
    });
    // 诊断闭环：把"这条为什么没叫我"记在最近一次观察里（`onebot_hub_status` 的
    // `agents.lastObserve` 直接看得到），省得每次都要靠 @ 一遍再猜。
    this.lastObserve = {
      at: now,
      sessionKey,
      text: truncate(entry?.text ?? payload?.raw_message ?? '', 120),
      mentions: mentions.slice(),
      selfId: this.liveSelfId,
      nicknames: this.nicknames,
      atTargets: atTargetsOf(payload),
      wake: Boolean(verdict.wake),
      reason: verdict.reason ?? null,
      state: st.state,
      pending: batch.count,
      downstreamResponded: Boolean(verdict.reason === 'silent:downstream-responded'),
    };
    if (!verdict.wake) return { wake: false, ...verdict, batch: batch.count, wakeState: st.state };

    this.#enterAwake(sessionKey, st, now, verdict.reason);

    // 唤醒路径：异步执行，不阻塞上游事件转发（转发不能因为模型慢而变慢）。
    void this.flush(sessionKey, { reason: verdict.reason }).catch((err) => {
      this.stats.errors += 1;
      this.log(`flush 失败 ${sessionKey}: ${err?.message ?? err}`);
    });
    return { wake: true, ...verdict, batch: batch.count, wakeState: st.state };
  }

  /**
   * 下游发出了 `send_*`（hub.js 在出手时调用）——两件事：
   *
   *  ① **"命令静默"判定**：下游应答过就闭嘴（原来的用途）。
   *  ② **进本批**（用户实测："下游bot发的消息没能进入会话"）：下游 bot 说的话也是**这个会话里
   *     发生过的事**，光留在时间线窗口里不够——窗口是"当前状态"，转录里没有它，模型看过就没了。
   *     所以把它推进批量窗口：下一次唤醒的"本批新消息"里就会带上它（`#batchText` 会渲染
   *     `下游→<名字>：…`）。
   *
   * **不叫醒**：只入窗口、不入唤醒判定——"下游已应答 → 保持沉默"这条硬约束不变（只有被叫到才醒）。
   * **休眠期也入批**（v4，`m24409`）：以前有 `state === 'awake'` 门槛，休眠期下游的回应只留在
   * 时间线窗口里、进不了批次——真机 16:12 那轮模型因此完全没看到隔壁 bot 说了什么。批次
   * 在休眠期只会攒着（assist 档的休眠不走节拍、不会被消费），下一次唤醒时随"本批新消息"一起
   * 带进去，正好和开局快照的去重对上（快照只放本批**之前**的）。
   */
  noteDownstreamSend({ sessionKey, action, ts = Date.now(), text, label, linkId, timelineId, entry = null } = {}) {
    if (!sessionKey) return null;
    // 会话白名单（m31030）：没列出的会话连"下游应答过"的账都不记——它永远不会被 flush。
    if (sessionOverrideOf(sessionKey, this.hub?.config) === null) return null;
    const rec = { ts, action: action ?? null };
    this.#outcomes.set(sessionKey, rec);
    // 下游说的话与群里的话同一套单行化（`m08997`）：换行留成 ` ⏎ `，别压掉。
    const body = flatBreaks(text);
    const isSend = String(action ?? 'send_msg').startsWith('send_');
    if (body && isSend) {
      const batch = this.#batches.get(sessionKey) ?? new BatchWindow({ size: this.policy.batchSize, ms: this.policy.batchMs });
      batch.push({
        sessionKey,
        direction: 'downstream-in',
        kind: 'action',
        action: action ?? 'send_msg',
        ts,
        text: body,
        // `live`：时间线真身。看图描述/媒体引用是异步回填到 `entry.text` 的（`hub.#enrichImages`
        // 之后还会 `cards.patch`），批次条目只留一份快照文本的话，"本批新消息"永远停在
        // `[回复][图片]`，比开局快照还糙——同一件事两处两个样（v4，`m26571`）。
        live: entry && typeof entry === 'object' ? entry : null,
        actor: { nickname: label || '下游 bot', role: null },
        // `timelineId`：这条在时间线里已有真身（hub.js `record` 的 downstream-in），
        // 开局快照按它去重，免得同一条话在"本批之前"和"本批"各出现一次。
        refs: { downstreamLabel: label ?? null, linkId: linkId ?? null, downstreamSend: true, timelineId: timelineId ?? null },
      });
      this.#batches.set(sessionKey, batch);
    }
    return rec;
  }

  isDownstreamResponded(sessionKey, sinceTs = 0) {
    const rec = this.#outcomes.get(sessionKey);
    if (!rec) return false;
    return sinceTs ? rec.ts >= sinceTs : true;
  }

  /**
   * "下游已应答"这道闸的**回看起点**。
   *
   * 休眠期的批量窗口不会 flush，`openedAt` 可能停在几十分钟前——直接拿它当判据，只要那之后
   * 有过任何一次下游应答，这个会话就被**永久静默**（真机事故 #10：用户 @ 我，我因为隔壁 bot
   * 26 秒前回过别人一句而装死，`woken: 0`、`batches.pending: 7`）。所以取"窗口开启时间"与
   * "最近一个批量窗口时长"里**更晚**的那个：同一轮里的应答照样压得住，陈年老账不算。
   */
  #silenceSince(batch, now = Date.now()) {
    const openedAt = batch?.openedAt ?? 0;
    const lookback = Math.max(1000, Number(this.policy?.batchMs ?? 0) || 20000);
    return Math.max(openedAt, now - lookback);
  }

  /** 这一批里有没有"在叫我"的消息（`@我`/引用我的话/喊昵称；私聊每条都算）。 */
  #calledIn(entries, sessionKey) {
    const sk = String(sessionKey ?? '');
    if (sk.startsWith('private:') && this.policy?.wakeOnPrivate !== false) return true;
    for (const item of Array.isArray(entries) ? entries : []) {
      const event = item?.payload ?? item?.event ?? null;
      const mentions = detectMention(event, {
        selfId: this.liveSelfId,
        nickname: this.nickname,
        nicknames: this.nicknames,
      });
      if (mentions.length) return true;
    }
    return false;
  }

  /**
   * 【会话目录】（`m32112` 用户定案）：这个插件接了哪些群、哪些私聊，排好序挑好条数。
   *
   * 为什么放在 `mind` 而不是装配层：排序要用"最近有人说话"（群档案的 `activeMembers`），
   * 而"当前会话是哪一个"只有这里知道——装配层拿到的是已经排好的行，它不该再算一遍。
   *
   * 三条硬规则（都来自用户拍板，别顺手放宽）：
   * 1. `cross.directory` 三档 `off|names|full`，默认 `names`；cross 关着时整段不出现。
   * 2. **印象只取群档案的 `culture`**，不取长期记忆里的条目——后者是模型自己每回合都在写的东西，
   *    拿它进前缀等于每回合换一次前缀，缓存全废。
   * 3. **群里不列私聊 id，私聊视角才列**（`m32426`）：群会话里只报"私聊 N 个"；私聊视角只看得到
   *    自己那一个人，编号不算新信息（红线是「群里看不到私聊」，见 `m28349`）。
   *
   * 排序必须**稳定**（`m32493` 自查）：这段在系统提示词靠前的位置，快照每回合重算一次——
   * 按"最近有人说话"排的话，任何群说一句话就把整段顺序洗一遍，前缀缓存从第 0 行起全废，
   * 和"印象只取 `culture`"是同一个道理。所以按 id 升序，谁最近活跃跟目录无关。
   */
  sessionDirectory(sessionKey) {
    const cfg = this.hub?.config ?? {};
    const cross = cfg.cross ?? {};
    if (!cross.enabled) return null;
    const mode = String(cross.directory ?? 'names');
    if (mode !== 'full' && mode !== 'names') return null;
    const limit = Math.max(0, Number(cross.rosterLimit ?? 30) || 0);
    if (!limit) return null;

    const profiles = this.hub?.profiles;
    const recs = profiles?.groups?.() ?? [];
    const byId = new Map();
    for (const rec of recs) {
      const id = String(rec?.worldKey ?? '').replace(/^group:/, '');
      if (id) byId.set(id, rec);
    }
    // 配置里登记过、但还没有档案的群也要列：它是"这个插件服务的群"，不是"我知道名字的群"。
    // 注意：解析后的配置里是 `agentGroups` / `agentPrivates` 这两个**对象映射**（id → 选项），
    // 不是 `agent.groups` 那种原始 JSON 串——`m32493` 自查时这里读错了键，私聊那一整排
    // 在真机上从来没渲染过（测试里假 hub 用了不存在的形状，所以没抓到）。
    for (const id of Object.keys(cfg.agentGroups ?? {})) {
      const key = String(id ?? '').trim();
      if (key && !byId.has(key)) byId.set(key, null);
    }
    const idKey = (id) => (/^\d+$/.test(id) ? id.padStart(20, '0') : `~${id}`);
    const groups = [...byId.entries()]
      .map(([id, rec]) => ({ id, rec }))
      .sort((a, b) => (idKey(a.id) < idKey(b.id) ? -1 : idKey(a.id) > idKey(b.id) ? 1 : 0));

    const mine = String(sessionKey ?? '');
    // 私聊名单：配置里登记的 ∪ **档案里见过的**（`m34897`）。官方上游不看本地白名单，
    // 配置里那两张名单很可能是空的；而"见过哪些私聊"只有档案知道——人物的 `groups`
    // 里每个 `private:<id>` 都是一次真实的私聊，官方 C2C 的会话键也是这个形状。
    const knownPrivates = new Set(
      Object.keys(cfg.agentPrivates ?? {}).map((x) => String(x ?? '').trim()).filter(Boolean),
    );
    for (const p of profiles?.persons?.() ?? []) {
      for (const scope of Object.keys(p?.groups ?? {})) {
        if (scope.startsWith('private:')) knownPrivates.add(scope.slice('private:'.length));
      }
    }
    const privates = [...knownPrivates]
      .sort((a, b) => (idKey(a) < idKey(b) ? -1 : idKey(a) > idKey(b) ? 1 : 0));
    const viewIsGroup = mine.startsWith('group:');
    const viewIsPrivate = mine.startsWith('private:');
    // 私聊视角一律列全部私聊编号（`m32426`）：这条提示词只有那一个人看得见，编号不算新信息，
    // 而且不知道"还有哪几个私聊"就没法决定要不要递东西过去。群里永远只报数量
    // （`m28349`「群里看不到私聊」），那条红线没过。
    const showPrivateIds = viewIsPrivate;

    // 私聊视角下**先给私聊留位**：`m32426` 的本意就是让私聊知道"还有哪几个私聊"，
    // 要是被一群群号挤到「还有 N 个没列」里，这条需求等于没做。
    const groupBudget = showPrivateIds ? Math.max(0, limit - privates.length) : limit;
    const shownGroups = groups.slice(0, groupBudget);
    const shownPrivates = showPrivateIds ? privates.slice(0, Math.max(0, limit - shownGroups.length)) : [];

    const rows = [];
    for (const g of shownGroups) {
      const name = g.rec?.name ? `（${g.rec.name}）` : '';
      const count = Number(g.rec?.memberCount) > 0 ? Number(g.rec.memberCount) : 0;
      // 有名字时「）· 12 人」贴着写；没名字时补一个空格，别排成「群 222· 12 人」。
      const size = count ? `${name ? '' : ' '}· ${count} 人` : '';
      rows.push({
        text: `群 ${g.id}${name}${size}`,
        mine: mine === `group:${g.id}`,
        note: null,
      });
    }
    for (const id of shownPrivates) {
      rows.push({ text: `私聊 ${id}`, mine: mine === `private:${id}`, note: null });
    }

    const shown = rows;
    const dropped = groups.length - shownGroups.length
      + (showPrivateIds ? privates.length - shownPrivates.length : 0);
    const tail = [];
    if (viewIsGroup && privates.length) tail.push(`私聊 ${privates.length} 个，不列编号`);
    // 条数把当前这条私聊挤掉了也要说清楚：它是"这里"，被自己的名单挤出去很荒唐。
    if (viewIsPrivate && !shown.some((r) => r.mine)) tail.push(`这里：私聊 ${mine.replace(/^private:/, '')}`);
    if (dropped > 0) tail.push(`还有 ${dropped} 个没列`);
    if (!shown.length) return null;

    // 标题只报"这个插件有几个群/私聊"这个事实，不跟 rows 的下标走（rows 可能被 limit 截过）。
    const title = showPrivateIds && privates.length
      ? `${groups.length} 个群 · ${privates.length} 个私聊`
      : `${groups.length} 个群`;
    return {
      title,
      rows: shown,
      tail,
    };
  }

  /** The activity list is only a projection of open cards in the physical session. */
  activeView(sessionKey, { excludeId = '' } = {}) {
    const cfg = this.hub?.config?.active;
    const limit = cfg?.enabled === false ? 0 : Math.max(0, Math.floor(Number(cfg?.injectLimit ?? 8) || 0));
    if (!limit) return { entries: [], hidden: 0 };
    const options = { ownerOf: topicOwnerLookup(this.hub, sessionKey) };
    const cards = (this.hub?.profiles?.topicCards?.(sessionKey, options) ?? [])
      .filter((card) => card.scope === sessionKey && card.status === 'open' && card.id !== excludeId);
    return { entries: cards.slice(0, limit), hidden: Math.max(0, cards.length - limit) };
  }

  /** 组装某一会话的上下文（供 `onebot_context` 工具与 flush 共用）。 */
  /**
   * 记一笔这个会话的上下文预算（`m77950`）：快照段 + 这个会话拿到的工具描述。
   * 只留最近 20 个会话——这是排查用的账，不是审计日志。
   */
  #noteBudget(sessionKey, snapshot) {
    try {
      const account = contextBudget({
        sessionKey,
        sections: snapshot?.sections ?? [],
        snapshotText: String(snapshot?.text ?? ''),
        tools: toolsOf(this.#toolLists.get(this.agentKeyOf(sessionKey)) ?? []),
      });
      this.#budgets.delete(sessionKey); // 重新插到末尾，保证淘汰的是最久没动的
      this.#budgets.set(sessionKey, account);
      if (this.#budgets.size > 20) this.#budgets.delete(this.#budgets.keys().next().value);
      return account;
    } catch (err) {
      this.log?.(`上下文预算记一笔失败（不影响对话）：${err?.message ?? err}`);
      return null;
    }
  }

  /**
   * 记下这个 agentKey 这轮真注册成功的工具（`m77950`）。同一 agentKey 反复注册时后一次覆盖上一次——
   * `onebot-tools` 前后指的会话切档（精简/全量）正是靠这个覆盖反映出来的。
   */
  noteTools(agentKey, list = []) {
    const key = String(agentKey ?? '');
    if (!key) return;
    this.#toolLists.set(key, Array.isArray(list) ? list : []);
  }

  /** 装配后记一笔账（测试用到的入口，生产路径由 #noteBudget 在唤醒时调用）。 */
  noteBudgetForTest(sessionKey, snapshot) {
    return this.#noteBudget(sessionKey, snapshot);
  }

  /** 读某个会话的上下文预算账（没装配过就返回 null）。 */
  contextAccount(sessionKey) {
    const key = String(sessionKey ?? '');
    return key ? this.#budgets.get(key) ?? null : null;
  }

  /** 全部的账（调试面板/测试用），最近装配的在前。 */
  get contextAccounts() {
    return [...this.#budgets.values()].reverse();
  }

  snapshot(sessionKey, { actorId, speakers = [], windowLimit = 40, budget, audit = true, includeScopedTopics = true, includeGroupNotes = true } = {}) {
    const events = this.timeline?.bySession?.(sessionKey, 200) ?? [];
    let digest = buildDigest(events, { maxMessages: 40, maxLines: 12 });
    /**
     * 重启之后内存环是空的（L1 只追加、不回放），会话卡会变成"最近 0 条消息"。
     * 所以环里没有这一会话时，退回落盘的那张卡——它是**重启前**的，`resumed: true` 会
     * 一路标到 prompt 里，模型不会把几天前的话当成刚说的。
     */
    if (!digest.messageCount && !events.length) {
      const stored = this.hub?.cards?.digestFor?.(sessionKey);
      if (stored) digest = stored;
    }
    /**
     * 总机会话什么都不注（`m35589`）：它没有世界观，也不需要——到点只转发一个 id。
     * 真注进去的话，它每被叫醒一次就多背一份群档案与记忆，而它一个字都用不上。
     */
    const bare = sessionKey === TASK_SESSION_KEY;
    const windowEntries = bare ? [] : events.slice(-windowLimit);
    const stored = bare ? [] : (this.store?.all?.() ?? []);
    const memoryEntries = stored.filter((entry) => !entry?.archive?.length);
    const worldKey = digest.worldKey ?? sessionKey;
    /**
     * 记忆分块（§24.11）：短期=本会话/本世界的，长期=跨会话的。
     * 模型改写记忆时说的"第 N 条"指的就是这两块里的下标，所以**装配与写入必须看同一份列表**——
     * 这里切好的 `blocks` 会原样回给 `onebot_memory` 校验用。
     */
    const blocks = memoryBlocks(memoryEntries, { sessionKey, worldKey, actorId, isolation: this.isolation });
    const topicRecall = includeScopedTopics ? this.#topicRecall.get(sessionKey) : null;
    const active = includeScopedTopics && !bare ? this.activeView(sessionKey, { excludeId: topicRecall?.id }) : null;
    // 会话目录（`m32112`）：cross 关着或目录被关掉时返回 null，装配层整段跳过。
    const directory = bare ? '' : this.sessionDirectory(sessionKey);
    /**
     * 人设（①）：在 hub 上后挂，没接就空着（装配层会跳过空段）。
     * 人设是**每会话**解析出来的（可能绑在某个预设上），不是全局一份——同一个 bot 在群 A
     * 和群 B 可以是两个角色，这在 master 那版是做不到的。
     */
    const persona = this.hub?.persona?.render?.(sessionKey) ?? '';
    // 表情包清单（④§26）：**必须进上下文**，否则模型会开始编造 id。
    // 条数上限由 memes.topK 控制（默认 50），清单本身由 MemeStore 负责"最近用过的强制入列"。
    // plugin 模式下自带库整个下线（`m73315`）：一份过期的清单比没有清单更坏——
    // 模型会照着它报 id，而那些 id 归第三方插件管。
    const memesOn = this.hub?.config?.memes?.engine !== 'plugin';
    const memes = memesOn
      ? this.hub?.memes?.renderForPrompt?.({ limit: this.hub?.config?.memes?.topK ?? 50, newShown: this.hub?.config?.memes?.newShown ?? 10 }) ?? ''
      : '';
    // 官方通道的两句（`m34032`）：只在真的连着官方接口时追加，否则就是在讲一件办不到的事。
    const official = this.hub?.config?.official?.enabled === true;
    // 定时任务（`m35589`）：普通会话教"怎么排"，总机会话教"只准转发"——两边不能共享一段话。
    const taskSession = sessionKey === TASK_SESSION_KEY;
    const tasksOn = this.hub?.config?.agentTasks?.enabled !== false;
    // 总机会话（`m36360`）：**什么都不注入**——它不该知道这个插件怎么聊天、有什么表情包、
    // 谁是群友。它唯一的用途是给宿主的排期提供一个收件地址，枢纽从 `session/event` 里
    // 认出提醒帧就直接投递，用不着它做任何事。给它人格与记忆，它就会开始"帮忙"。
    const crossOn = this.hub?.config?.cross?.enabled === true;
    const guidanceText = taskSession
      ? TASK_MASTER_GUIDANCE
      : [
          this.guidance,
          crossOn ? CROSS_GUIDANCE : '',
          directory ? SESSION_GUIDANCE : '',
          official ? OFFICIAL_GUIDANCE : '',
          tasksOn ? TASK_GUIDANCE : '',
        ]
          .filter(Boolean)
          .join('\n');
    const assembled = assembleContext({
      ability: abilityOf(this.hub?.config),
      guidance: guidanceText,
      persona: taskSession ? '' : persona,
      memes: taskSession ? '' : memes,
      sourceHeader: buildSourceHeader({
        selfId: this.liveSelfId,
        nickname: this.nickname,
        sessionKey,
        worldKey,
        // 链路取"最近一条**真实会话**条目"的链路（`agent:*`/`hub:*` 是枢纽自己的账：
        // 拿它们当链路会写出 `【来源】… 链路 agent:memory` 这种莫名其妙的来源——真机就是这么漏的）。
        // 链路优先取**上游**条目（会话是从群里来的）。以前取"最近一条真实条目"，下游 bot 一发言
        // 来源头就写成「链路 down:127.0.0.1:8080」——语义不对（`m02432` P5）。
        linkId:
          [...windowEntries].reverse().find((e) => e?.direction === 'upstream-in' && String(e?.linkId ?? ''))
            ?.linkId ?? this.hub?.upstreamLinkId,
      }),
      digest,
      capabilities: typeof this.capabilities === 'function' ? this.capabilities() : this.capabilities,
      windowEntries,
      memoryEntries,
      memory: blocks,
      person: actorId ? this.hub?.profiles?.person?.(actorId) ?? null : null,
      // 这一批说过话的人（`m03031`）：`assembleContext` 据此渲染【这次说话的人】——
      // 一个人说话时它仍走完整卡，多人时每人一张精简卡（见 `renderPersonCards`）。
      speakers,
      personOf: (id) => this.hub?.profiles?.person?.(id) ?? null,
      personCards: this.hub?.config?.memory?.personCards ?? 5,
      personFactsShown: this.hub?.config?.memory?.personFactsShown ?? 3,
      // 【本群认识的人】（`m09409`）：群会话里让模型知道群里还有谁、谁是谁。
      // 条数走 `memory.peopleRoster`（默认 20，0＝整段不渲染）——用户明确要求"不要限死"。
      people: this.hub?.profiles?.persons?.() ?? [],
      peopleLimit: this.hub?.config?.memory?.peopleRoster ?? 20,
      group: includeGroupNotes && sessionKey.startsWith('group:') ? this.hub?.profiles?.group?.(sessionKey) ?? null : null,
      directory,
      active,
      topicRecall: topicRecall?.text ?? '',
      matchedTopic: topicRecall?.card ?? null,
      includeLocalNotes: includeGroupNotes,
      // 自述档案（`m20216`）：`self.json` 以前只写不读——装配层没有 self 段、也没有工具暴露它，
      // 模型写过"我说过什么/我犯过什么错"自己看不见。这里只取本会话用得到的几项（见 `renderSelf`）。
      self: this.hub?.profiles?.self?.() ?? null,
      sessionKey,
      worldKey,
      actorId,
      isolation: this.isolation,
      budget,
      selfId: this.liveSelfId ?? this.selfId,
    });
    // 每次装配都留痕（§24.5）：跨会话记忆的放行/拦截必须可解释、可追溯。
    // `audit:false` 只有 live 上下文那条路用（宿主每次装配都会调它，一次回合可能装配多次，
    // 全记会把审计账本刷满；真正"这一轮"的那次装配仍然记账）。
    if (this.audit && audit) {
      for (const a of assembled.audit) this.audit.add({ ...a, sessionKey, at: Date.now() });
    }
    return {
      ...assembled,
      digest,
      events,
      active,
      window: renderWindow(windowEntries, { selfId: this.selfId }),
    };
  }

  /**
   * **每轮现算**的易变上下文（用户定案）＝ 卡片 / 记忆 / 最近窗口 / cues / 人设 / 表情包清单…
   *
   * 它由宿主的 `systemPrompt.context({ text })` 在**每次装配 prompt 时**调用（那条 `text` 是函数），
   * 所以每一步都是现算的——但**算出来的文本在这一轮内被冻结**（见 `#liveCache` 与
   * `invalidateLiveContext`）。宿主在 `RuntimeContextProjection.project` 里逐字节比对这份文本，
   * 只要它变了就把整份上下文 append 成一条 user message；回合中改记忆就会触发这件事。
   *
   * 用户消息那边只剩"本批新消息"（见 `#batchText`）。
   */
  liveContext(sessionKey, { actorId } = {}) {
    const key = String(sessionKey ?? '');
    if (!key) return '';
    const cached = this.#liveCache.get(key);
    if (cached) {
      cached.hits = (cached.hits ?? 0) + 1;
      return cached.text;
    }
    try {
      // **不回退到全局 `activeActorId`**（第三轮 T02）：那个字段是进程级共享的，两个会话交替唤醒时
      // 它记的是最后那个说话人——回退过去就等于让这个群看见别人的私聊事实。没人就是空。
      const { text, blocks } = this.snapshot(key, { actorId: actorId ?? '', audit: false });
      // `hits` 从 1 起：算这一次也是宿主的一次调用，`composed` 记真正重算过几遍。
      this.#liveCache.set(key, { text, blocks, at: Date.now(), hits: 1, composed: 1 });
      return text;
    } catch (err) {
      // 装配失败不能伪装成"没有上下文"：明说，模型与排查的人都看得见。
      return `（本会话上下文装配失败：${err?.message ?? err}）`;
    }
  }

  /**
   * 作废本会话冻结的上下文——**投递前**调用（`pool.wake` 的两处）。
   *
   * 下一次宿主装配 prompt 时 `liveContext` 会重算并重新冻结，所以新一轮看到的是最新记忆；
   * 而在飞那一轮的每一步都拿同一份文本，宿主就不会把整份上下文重复 append 进转录。
   * `onebot_context` 工具走的是 `snapshot()`（不经这里），所以排查时看到的永远是现算的真身。
   */
  displayedMemoryBlocks(sessionKey) {
    return this.#liveCache.get(sessionKey)?.blocks ?? { shortTerm: [], longTerm: [] };
  }

  invalidateLiveContext(sessionKey) {
    const key = String(sessionKey ?? '');
    if (!key) return;
    this.#liveCache.delete(key);
  }

  /**
   * 本批**新消息**的紧凑文本——这就是每一轮用户消息的全部内容。
   *
   * 卡片/记忆/窗口这类"状态"已经由 `liveContext()` 每轮现算进 system prompt，
   * 所以这里**只写这一批真实发生的事**：转录里因此只剩对话本身，不再叠上下文副本。
   * 每段会话的第一批额外带一份开局快照（`#openingText`，v4）。
   */
  #batchText(sessionKey, batchEntries = [], opening = '', imageLabels) {
    const head = `【新消息 ${batchEntries.length} 条】会话 ${sessionKey}｜现在 ${stampNow()}`;
    const fail = this.#takeSendFailureNotice(sessionKey);
    const parts = [];
    if (fail) parts.push(fail);
    parts.push(head, ...this.#batchLines(sessionKey, batchEntries, imageLabels));
    const late = this.#takeLateDescribeLines(sessionKey);
    if (late) parts.push(late);
    // 额度报数行（m13404，P1）挂在**最后一行**：本批新消息、晚到描述之后；开局快照仍在最前面。
    const notice = this.#quotaNotice(sessionKey);
    if (notice) parts.push(notice);
    const body = parts.join('\n');
    // 开局快照放前面：先交代"这段之前发生了什么"，再给这一批的新消息。
    return opening ? `${opening}\n\n${body}` : body;
  }

  /**
   * 分群额度报数行（m13404，P1 只记不拦）：口径与限额按会话解析（插件侧 `quotaConfigFor`），
   * 账走 `QuotaLedger`。没配额度、没装账本、或 `notice:'off'` 时返回空串，批次保持原样。
   * 数字是"截至上一批"——当前在飞回合的 usage 还没到账，所以它不是实时值。
   */
  #quotaNotice(sessionKey) {
    const ledger = this.quota;
    if (!ledger || typeof ledger.render !== 'function') return '';
    try {
      const quota = this.quotaConfigFor?.(sessionKey) ?? null;
      if (!quota) return '';
      return ledger.render(String(sessionKey ?? ''), quota);
    } catch (err) {
      this.log?.(`额度报数行渲染失败 ${sessionKey}：${err?.message ?? err}`);
      return '';
    }
  }

  /** 这个会话解析后的额度配置（走插件侧 `quotaConfigFor`：只认白名单条目里那一份，m14190）。 */
  #quotaFor(sessionKey) {
    if (!this.quotaConfigFor) return null;
    try {
      return this.quotaConfigFor(String(sessionKey ?? '')) ?? null;
    } catch (err) {
      this.log?.(`额度配置解析失败 ${sessionKey}：${err?.message ?? err}`);
      return null;
    }
  }

  /**
   * 额度闸门（第二期，m13831）：这次唤醒要不要拦。
   *
   * - 没配额度、账本不在、或压根没启用 → 不拦（第一期的行为原样保留）；
   * - 用尽 → **拦**：不装配上下文、不叫模型、不发言，本批原话存进 `#quotaHeld` 等恢复时补；
   * - 用尽但这批叫到了我（@）→ 仍然不调模型，但兜一句 `exhaustedReply`（`onExhaust:'silent'`
   *   则一个字都不发）；同一会话受 `noticeCooldownMs` 限流，免得被 @ 一次发一句；
   * - `superuserBypass:true` 时超管的 @ 可以照常跑（默认 false：超管也不绕过，账对全群一视同仁）。
   */
  async #quotaVerdict(sessionKey, batchEntries, { calledNow = false } = {}) {
    const ledger = this.quota;
    const quota = this.#quotaFor(sessionKey);
    if (!ledger || typeof ledger.state !== 'function' || !quota?.enabled) return { blocked: false };
    let st;
    try {
      st = ledger.state(String(sessionKey ?? ''), quota);
    } catch (err) {
      this.log?.(`额度状态读取失败 ${sessionKey}：${err?.message ?? err}`);
      return { blocked: false };
    }
    if (!st.exhausted) return { blocked: false, state: st };

    if (calledNow && quota.superuserBypass && this.#superUserIn(batchEntries)) {
      return { blocked: false, state: st, bypass: true };
    }
    // 拦之前先把这批原话留下来：后面恢复时要补的就是它们。
    this.#holdQuotaEntries(sessionKey, batchEntries);
    if (calledNow && quota.onExhaust !== 'silent') await this.#sayQuotaExhausted(sessionKey, quota);
    return { blocked: true, scope: st.scope, state: st };
  }

  /** 这批里有没有超管（名单只认 `hub.config.chatCommands.superUsers`，与命令权限同一处判断）。 */
  #superUserIn(batchEntries) {
    const list = this.hub?.config?.chatCommands?.superUsers;
    if (!Array.isArray(list) || !list.length) return false;
    return (Array.isArray(batchEntries) ? batchEntries : []).some((e) => isSuperUser(e?.actor?.user_id, list));
  }

  /** 攒进有界副本；超出 `QUOTA_HOLD_MAX` 的从最旧处丢，并记下丢了多少（补注入时要如实说）。 */
  #holdQuotaEntries(sessionKey, entries) {
    const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
    if (!list.length) return;
    const key = quotaKey(sessionKey); // 按群攒，不按会话（m14570）
    let rec = this.#quotaHeld.get(key);
    if (!rec) {
      rec = { entries: [], dropped: 0 };
      this.#quotaHeld.set(key, rec);
    }
    rec.entries.push(...list);
    while (rec.entries.length > QUOTA_HOLD_MAX) {
      rec.entries.shift();
      rec.dropped += 1;
    }
  }

  /**
   * 恢复后第一次唤醒：把这期间攒的原话（最近 `QUOTA_CATCHUP` 条）拼成一段补注入，取走即清。
   *
   * 走 `#batchLines` 是有意的——格式与正常批次一致，并且会 `#markRendered`，
   * 于是这些条目的晚到图片描述还能像平常那样补进来。
   */
  #takeQuotaCatchUp(sessionKey) {
    const key = quotaKey(sessionKey);
    const rec = this.#quotaHeld.get(key);
    if (!rec?.entries.length) return '';
    this.#quotaHeld.delete(key);
    const picked = rec.entries.slice(-QUOTA_CATCHUP);
    const lost = rec.dropped > 0 ? `（更早的 ${rec.dropped} 条已丢弃）` : '';
    const head = `【额度恢复：这期间攒下的 ${picked.length} 条${lost}】以下是我没在场的群聊原文，不是此刻在跟我说话：`;
    return [head, ...this.#batchLines(sessionKey, picked)].join('\n');
  }

  /** 用尽期间的兜底话术：只发固定一句，不调模型；`onExhaust:'silent'` 由调用方挡掉。 */
  async #sayQuotaExhausted(sessionKey, quota) {
    const text = String(quota.exhaustedReply ?? '').trim();
    if (!text) return null;
    const now = Date.now();
    const cooldown = Math.max(0, Number(quota.noticeCooldownMs ?? 0) || 0);
    const key = quotaKey(sessionKey); // 冷却按群算：换会话重发一句等于刷屏（m14570）
    const last = this.#quotaSaid.get(key) ?? 0;
    if (cooldown > 0 && last && now - last < cooldown) return null;
    this.#quotaSaid.set(key, now);
    try {
      const sent = await this.deliver(sessionKey, { segments: [{ type: 'text', data: { text } }], text });
      const outcome = sent?.status === 'ok' ? '上游已确认' : sent?.status === 'unconfirmed' ? '发送结果未确认' : '发送失败或未投递';
      this.log?.(`额度用尽，兜底告知 ${sessionKey}：${outcome}`);
      return sent;
    } catch (err) {
      this.log?.(`额度用尽兜底告知失败 ${sessionKey}：${err?.message ?? err}`);
      return null;
    }
  }

  /** 批量行渲染（`#batchText` 与插话消息共用；正文取真身，见 m26571）。顺手记下"这条已经看走了"，晚到描述只补这些。 */
  #batchLines(sessionKey, batchEntries = [], imageLabels) {
    const lines = [];
    for (const entry of batchEntries) {
      const actor = entry?.actor ?? {};
      const who = displayActor(actor, entry?.direction === 'downstream-in' ? '下游' : '某人');
      // `role` 是 'unknown' 时不渲染：官方通道拿不到群角色（那不是事实缺失，是平台不给），
      // 每行都挂一个 `(unknown)` 只会让人以为解析坏了。
      const role = actor.role && actor.role !== 'unknown' ? `(${actor.role})` : '';
      const via = entry?.direction === 'downstream-in' ? '下游→' : entry?.direction === 'downstream-out' ? '我→' : '';
      // 文本取真身（`live`）优先：看图描述是异步回填的，渲染时读真身才能带上 `[图片：…]`
      // ——否则本批比开局快照还糙，同一件事两个样（`m26571`）。
      const raw = entry?.live && typeof entry.live.text === 'string' && entry.live.text ? entry.live.text : entry?.text;
      // 换行留成 ` ⏎ `（`m08997`）：一条消息一行，但断过行这件事要看得见——
      // 快照/窗口/恢复卡那几层以前直接压成空格，清单型消息会被挤成一坨。
      const text = flatBreaks(raw);
      // 逐条带日期时间（`m34049` 用户要求"所有消息都加上日期和时间"）：批头那个"现在"只是
      // 凑批时刻——群里攒批常常跨好几分钟，"08:12 那条"是哪天说的只有行内时间说了算。
      lines.push(`- ${mdhm(entry?.ts)} ${via}${who}${role}：${text}${mediaTag(entry)}${imageLabels?.get(entry) ?? ''}`);
      this.#markRendered(sessionKey, entry);
    }
    return lines;
  }

  /** 记"这条已经渲染给模型看过了"（晚到描述的判据）。只记有 id 的；400 条上限，超出挤掉最旧的。 */
  #markRendered(sessionKey, entry) {
    const id = String(entry?.live?.id ?? entry?.id ?? '');
    if (!id) return;
    let rec = this.#renderedIds.get(sessionKey);
    if (!rec) {
      rec = { set: new Set(), order: [] };
      this.#renderedIds.set(sessionKey, rec);
    }
    if (rec.set.has(id)) return;
    rec.set.add(id);
    rec.order.push(id);
    while (rec.order.length > 400) {
      const dropped = rec.order.shift();
      rec.set.delete(dropped);
    }
  }

  /**
   * 晚到的图片描述（hub 在看图写回后调）：只补"批次已经带着裸 `[图片]` 发走"的条目——
   * 还没渲染的条目下一批读 `live.text` 自然带描述，补了反而重复。取走即清的一次性队列见 `#takeLateDescribeLines`。
   */
  noteLateDescribe(entry, descriptions) {
    const sessionKey = entry?.sessionKey ?? entry?.live?.sessionKey;
    const id = String(entry?.id ?? '');
    if (!sessionKey || !id || !descriptions?.size) return;
    const rec = this.#renderedIds.get(sessionKey);
    if (!rec?.set.has(id)) return;
    const texts = [...descriptions.values()].map((d) => flatBreaks(d?.text).slice(0, 160)).filter(Boolean);
    if (!texts.length) return;
    const actor = entry?.actor ?? {};
    const who = displayActor(actor, '某人');
    let list = this.#lateDescribes.get(sessionKey);
    if (!list) {
      list = [];
      this.#lateDescribes.set(sessionKey, list);
    }
    list.push({ id, messageId: String(entry?.refs?.message_id ?? ''), ts: entry.ts, who, text: texts.join('；') });
  }

  /**
   * 划掉"这条的迟到描述已经直接交给模型了"（`m24656`）。
   *
   * 为什么需要：`onebot_image_wait` 会把描述**当成工具结果**递给模型，而 `noteLateDescribe`
   * 同时也在排队那句【图片补描】——同一张图的描述于是送了两遍。真机上第二遍正好贴在新消息
   * 后面，模型把"新消息 + 补描"读成了"一条消息 + 它的迟到描述"，判定整批没有新内容。
   * 工具侧读完就调这里，把还排在队里的那条划掉（取走即清的队列，划掉＝不再补）。
   */
  markDescribed(sessionKey, ids = []) {
    const list = this.#lateDescribes.get(sessionKey);
    if (!list?.length) return 0;
    const drop = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x ?? '')).filter(Boolean));
    if (!drop.size) return 0;
    const kept = list.filter((x) => !drop.has(String(x?.id ?? '')) && !drop.has(String(x?.messageId ?? '')));
    const removed = list.length - kept.length;
    if (removed) {
      if (kept.length) this.#lateDescribes.set(sessionKey, kept);
      else this.#lateDescribes.delete(sessionKey);
    }
    return removed;
  }

  // 两个预算从同一时刻起算：描述可能要等下载，原图就绪不需要等描述。
  async #awaitVision(sessionKey, batchEntries, { describe = true } = {}) {
    const vision = this.hub?.vision;
    const config = this.hub?.config?.vision;
    const segMs = vision?.segmentEnabled ? Math.max(0, Number(config?.segmentWaitMs ?? 1500) || 0) : 0;
    const waitMs = describe && vision?.describeEnabled && vision.enabled ? Math.max(0, Number(config?.waitBeforeTurnMs ?? 0) || 0) : 0;
    if (!waitMs && !segMs) return;
    const sources = batchEntries.map((entry) => entry?.live ?? entry);
    const idOf = (entry) => String(entry?.refs?.message_id ?? entry?.message_id ?? '').trim();
    const descriptionIds = sources.map(idOf).filter(Boolean);
    const mediaIds = sources.map((entry) => idOf(entry) || entry?.id).filter(Boolean);
    const safely = async (wait) => {
      try { return await wait(); }
      catch (err) {
        this.log?.(`等图失败（不影响本轮）：${err?.message ?? err}`);
        return null;
      }
    };
    const [media, described] = await Promise.all([
      segMs && mediaIds.length && safely(() => this.hub.awaitMediaPending?.({ key: sessionKey, messageIds: mediaIds, timeoutMs: segMs })),
      waitMs && descriptionIds.length && safely(() => this.hub.awaitVisionPending?.({ key: sessionKey, messageIds: descriptionIds, timeoutMs: waitMs })),
    ]);
    if (media?.timedOut) this.log?.(`看图：媒体没落地就开跑：${sessionKey} 等 ${media.waitedMs}ms，${media.timedOut} 条仍在落地`);
    if (described?.count) this.stats.visionWaitTurns = (this.stats.visionWaitTurns ?? 0) + 1;
    if (described?.timedOut) this.log?.(`识图没等到就开跑：${sessionKey} 等 ${described.waitedMs}ms，${described.timedOut} 张仍在跑（下轮补描）`);
  }

  /** 取走即清：把晚到的描述拼成一块系统提示（`#batchText` 与插话消息共用，谁先带出去谁消费）。 */
  #takeLateDescribeLines(sessionKey) {
    const list = this.#lateDescribes.get(sessionKey);
    if (!list?.length) return null;
    this.#lateDescribes.delete(sessionKey);
    const lines = list.map((it) => `- ${mdhm(it.ts)} ${it.who}：${it.text}`);
    return `【图片补描 ${list.length} 条】之前你看到的 [图片]（当时还没描述出来）现在看清了，按说话人对上：\n${lines.join('\n')}`;
  }

  /**
   * 只读看一眼"这个会话还有没有待告知的发送失败"（**不消费**）。
   *
   * `#takeSendFailureNotice` 取走即清，外部（状态 / 测试）想观察就得有个不破坏语义的读口。
   */
  pendingSendFailureNotice(sessionKey) {
    const fail = this.#sendFailures.get(this.agentKeyOf(sessionKey)) ?? null;
    return fail ? this.#failureNotice(fail) : null;
  }

  /** 非工具投递明确失败时，下一批开头与另行唤醒共用同一份告知。 */
  #failureNotice(fail) {
    const detail = `status=${fail.status}${fail.retcode != null ? ` retcode=${fail.retcode}` : ''}${fail.error ? ` ${fail.error}` : ''}`;
    // 一次调用发多条时要说清"第几条没发出去、后面几条根本没发"（m32420）。
    const where = fail.of > 1 ? `第 ${fail.part}/${fail.of} 条没发出去${fail.rest ? `，后面 ${fail.rest} 条也因此没发` : ''}` : '回复没发出去';
    return `【系统提示】上次投递的${where}（${detail}）：「${fail.text}」。别当成已经说过话——只处理没发出的部分，或保持沉默。${fail.hint ? `\n${fail.hint}` : ''}`;
  }

  /** 修3 的一次性失败告知（取走即清）。主 flush 与插话消息共用，谁先带出去谁消费。 */
  #takeSendFailureNotice(sessionKey) {
    const fail = this.#sendFailures.get(this.agentKeyOf(sessionKey)) ?? null;
    if (!fail) return null;
    this.#sendFailures.delete(this.agentKeyOf(sessionKey));
    return this.#failureNotice(fail);
  }

  /**
   * 发送失败**当场**给模型一个回执（用户 `m25376` 定案）。
   *
   * 老行为是"存起来，等下一批/下一轮开头再告知"——可失败常常就是本轮的最后一件事：
   * 之后群里没人说话，那条告知就永远递不出去，模型一直以为自己说出口了。这里立刻排一次
   * **裸唤醒**（`reawake`：不带批次、不认新消息，正文就是这条回执），让它在几秒内看到失败
   * 并决定重试；这次唤醒里它调 `onebot_reply` 重发，走的是正常的投递路径。
   *
   * 三道闸：只读模式不发；`agent.replyOnSendFailure=false` 不发；同一会话在
   * `agent.sendFailureNudgeWindowMs` 窗口内最多 `agent.sendFailureNudgeMax` 次——
   * 否则"重试→又失败→又收到回执"会自己转圈（每次失败都是真的，但没必要一直重开回合）。
   * 撞到上限就退回老行为：下一批开头告知。
   */
  #nudgeSendFailure(sessionKey, fail) {
    if (this.readonly || !fail) return;
    const cfg = this.hub?.config ?? {};
    if (cfg.agentReplyOnSendFailure === false) return;
    // 这里调的是 **Mind 自己的** `reawake`（不是池子的），所以守卫看池子有没有 `wake`。
    if (typeof this.pool?.wake !== 'function') return;
    const cap = Math.max(0, Math.floor(Number(cfg.agentSendFailureNudgeMax ?? 2) || 0));
    const windowMs = Math.max(1000, Number(cfg.agentSendFailureNudgeWindowMs ?? 300000) || 300000);
    if (!cap) return;
    const key = this.agentKeyOf(sessionKey);
    const now = Date.now();
    const rec = this.#sendFailureNudge.get(key) ?? null;
    const fresh = !rec || now - rec.since > windowMs;
    // 先记账再排队：两次失败挨得很近时，先记才能挡住"两个都以为自己是第一次"。
    // 但**排不上要回滚**——否则额度会被白吃（`reawake` 可能因为池子忙/宿主没就绪而 woke:false，
    // 那时这条回执根本没送达，下一次失败理应还能再试）。
    const prev = rec ? { ...rec } : null;
    if (fresh) this.#sendFailureNudge.set(key, { count: 1, since: now });
    else if (rec.count >= cap) {
      this.log(`发送失败回执已达上限（${cap} 次/${Math.round(windowMs / 1000)}s）：${sessionKey} 不再自动开一轮，改由下一批开头告知`);
      return;
    } else this.#sendFailureNudge.set(key, { ...rec, count: rec.count + 1 });
    const notice = this.#failureNotice(fail);
    // 不 await：这条回执本来就排在本轮**之后**（`reawake` 会先等当前回合落定），
    // 在这儿 await 会死锁在自己身上。
    void Promise.resolve()
      .then(() => this.reawake(sessionKey, { reason: 'send-failed', text: notice, summary: '发送失败' }))
      .then((res) => {
        if (!res?.woke) {
          // 没排上：把额度还回去，并且**别动**待告知条目（下一批开头照旧会念）。
          if (prev) this.#sendFailureNudge.set(key, prev);
          else this.#sendFailureNudge.delete(key);
          this.log(`发送失败回执没排上 ${sessionKey}（${res?.reason ?? 'unknown'}），改由下一批开头告知`);
          return;
        }
        // 已经当场告诉它了，别让下一批再念一遍同一条。
        // **要比对象**：这期间若又失败了一次，待告知条目已经被换成新的那条，删掉就等于把它也吞了。
        if (this.#sendFailures.get(key) === fail) this.#sendFailures.delete(key);
        this.stats.sendFailureNudges = (this.stats.sendFailureNudges ?? 0) + 1;
      })
      .catch((err) => {
        if (prev) this.#sendFailureNudge.set(key, prev);
        else this.#sendFailureNudge.delete(key);
        this.log(`发送失败回执没排上 ${sessionKey}: ${err?.message ?? err}`);
      });
  }

  #prepareTopicRecall(sessionKey, batchEntries) {
    try {
      const profiles = this.hub?.profiles;
      const batch = batchEntries.slice(-128).map((entry) => topicInput(entry, sessionKey, this.liveSelfId)).filter(Boolean);
      if (!batch.length || !profiles?.topicCards) return null;
      const options = { ownerOf: topicOwnerLookup(this.hub, sessionKey) };
      // Only previously assigned evidence folds; matching this batch is read-only.
      this.hub.checkpointTopics?.(sessionKey);
      const cards = profiles.topicCards(sessionKey, options);
      const result = matchTopicCards(cards, { scope: sessionKey, batch, now: Date.now() });
      const matched = result.status === 'matched' ? result.matches[0]?.card : null;
      return { text: renderTopicRecall(result), id: matched?.id ?? null, card: matched ? { id: matched.id, title: matched.title } : null };
    } catch (err) {
      this.log(`话题回忆失败（不影响这轮唤醒）：${err?.message ?? err}`);
      return null;
    }
  }

  /** 插话消息的正文：与 `#batchText` 同一套渲染，只换头（【插话 N 条】）且不带开局快照（本段已给过）。 */
  #steerMessage(sessionKey, batchEntries = [], imageLabels) {
    const head = `【插话 ${batchEntries.length} 条】会话 ${sessionKey}｜现在 ${stampNow()}`;
    const fail = this.#takeSendFailureNotice(sessionKey);
    const parts = [];
    if (fail) parts.push(fail);
    const topicRecall = this.#prepareTopicRecall(sessionKey, batchEntries);
    if (topicRecall?.text) parts.push(topicRecall.text);
    parts.push(head, ...this.#batchLines(sessionKey, batchEntries, imageLabels));
    const late = this.#takeLateDescribeLines(sessionKey);
    if (late) parts.push(late);
    return parts.join('\n');
  }

  /**
   * 开局快照（v4，`m24409` 用户定案）：**每段会话的第一批**带一份"这段开始之前发生过什么"。
   *
   * 为什么需要：交还转录后每次激活都是新会话（`#retireAfterDormant`），系统提示里又不再有
   * 会话卡/最近窗口（v4 把它们移出了快照）——没有这份快照，模型对"上一段聊到哪了"一无所知。
   * 为什么只给一次：它是状态不是事件，第二批再给就是重复注入（用户要解决的正是这个问题）。
   * 为什么只放"本批之前"：本批消息马上会以【新消息 N 条】出现，两处都有就是同一条话注入两遍。
   * @param force 调用方已经确认这确实是**新会话**（预设换装那次激活）：先把"已给过"的账清掉。
   *   不给这个力，新会话的第一批会被**旧会话**留下的账挡住（`#openingPresented` 按 sessionKey
   *   记账，只有 `#retireAfterDormant` 会清，而换装走的是 `applyPresetSwitch` 自己的 retire）——
   *   于是整段新会话一次快照都没有，模型对"这段之前聊到哪"一无所知（真机事故，m12385）。
   */
  #openingText(sessionKey, batchEntries = [], snapshot = null, { force = false } = {}) {
    if (force) this.#openingPresented.delete(sessionKey);
    if (this.#openingPresented.has(sessionKey)) return '';
    this.#openingPresented.add(sessionKey);
    const events = snapshot?.events ?? [];
    // 去重两道：①按时间线 id（本批条目就是时间线条目；下游批次条目带 `refs.timelineId`）；
    // ②按归一化正文兜底（测试钩子/老路径没给 id 时，同文同归一也算同一条）。
    const presentedIds = new Set();
    const presentedTexts = new Set();
    const norm = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
    // 本批条目的正文取真身（`m26571`）：去重要跟"渲染时读到的那份"对齐——
    // 否则描述晚到一步时，本批是 `[图片]`、卡里是 `[图片：描述]`，文本去重失配，同一条进两遍。
    const bodyOf = (b) => (b?.live && typeof b.live.text === 'string' && b.live.text ? b.live.text : b?.text);
    for (const b of batchEntries) {
      if (b?.id != null && b.id !== '') presentedIds.add(String(b.id));
      const tid = b?.refs?.timelineId;
      if (tid != null && tid !== '') presentedIds.add(String(tid));
      const t = norm(bodyOf(b));
      if (t) presentedTexts.add(t);
    }
    const before = events.filter((e) => e && !presentedIds.has(String(e?.id ?? '')) && !presentedTexts.has(norm(e?.text)));
    const window = renderWindow(before, { selfId: this.selfId });
    const digest = snapshot?.digest ?? null;
    if (!window) {
      /**
       * 重启后的第一批：环里"本批之前"是空的（L1 只追加、不回放），但落盘的那张会话卡
       * 还记着重启前聊到哪——它就是这份快照要交代的"这段之前的事"。按本批正文滤一遍，
       * 免得马上要以【新消息】出现的那条又被卡说一次。
       */
      const stored = digest?.resumed ? digest : (this.hub?.cards?.digestFor?.(sessionKey) ?? null);
      // 两道过滤：正文（老卡没记 id 时的兜底）**和 id**（`m26571`——会话卡行带
      // `line.id`= 时间线 id，本批条目带 `refs.timelineId`，两边能对上；只比正文的话，
      // 「快照写的是 `↩回复「…」[图片：描述]（已存为 hub-media:…）」、「本批写的是 `[回复][图片]`」
      // 永不相等，同一条话会在快照和新消息里各出现一次）。
      const oldLines = (stored?.lines ?? []).filter((l) => (
        (l?.id != null && l.id !== '' ? !presentedIds.has(String(l.id)) : true)
        && !presentedTexts.has(norm(l?.text))
        // 存量卡里的空行（旧版本把提不出文本的下游动作也记了行）不进快照。
        && String(l?.text ?? '').trim() !== ''
      ));
      if (!oldLines.length) return '';
      const out = [`【开局快照】本段开始之前的事${stored?.resumed ? '（含重启前的旧事，不是刚刚）' : ''}`];
      out.push('最近：', ...oldLines.map((l) => {
        const who = l?.direction === 'hub-out' ? '我' : String(l?.actor ?? '某人');
        // 与 `#batchLines` 同一套单行化（`m08997`）：换行留成 ` ⏎ `。
        // 以前这里 `replace(/\s+/g,' ')` 把换行吃掉了，于是模型开头那条发出去时
        // 一行一个【分组】的工具清单，在快照里挤成一条 200 多字的单行。
        return `- ${mdhm(l?.ts)} ${who}：${flatBreaks(l?.text)}`;
      }));
      if (stored?.resumed) out.push('（这些是本段开始之前说的，不是刚刚。）');
      return out.join('\n');
    }
    const people = (digest?.participants ?? []).slice(0, 8).map((p) => {
      const name = displayActor(p);
      const badge = p.role && p.role !== 'member' ? `/${p.role}` : '';
      return `${name}${badge}(${p.count})`;
    });
    const head = `【开局快照】本段开始之前的事${digest?.resumed ? '（含重启前的旧事，不是刚刚）' : ''}`;
    const out = [head];
    if (people.length) out.push(`参与者：${people.join('、')}`);
    out.push(window);
    return out.join('\n');
  }

  #imageRows(sessionKey, entries) {
    const rows = [];
    for (const entry of entries) {
      const source = entry?.live ?? entry;
      if (!source || (sessionKey && source.sessionKey && source.sessionKey !== sessionKey)) continue;
      const event = source.payload ?? source.event;
      const segments = source.direction === 'downstream-in' && source.kind === 'action'
        ? segmentsFromParams(event) : segmentsOf(event);
      const count = segments.filter((seg) => seg?.type === 'image').length;
      // 合并转发仍只给占位，不展开内层图片。
      if (event && !count) continue;
      const landed = source.direction === 'downstream-in' && source.kind === 'action'
        ? source.nativeImageRefs : source.media;
      const refs = (landed ?? []).filter((ref) => ref?.kind === 'image');
      if (count || refs.length) rows.push({ entry, refs, count: Math.max(count, refs.length), messageId: source.refs?.message_id });
    }
    return rows;
  }

  /** 当前批次按原消息顺序投图，并在对应正文标出附件号和缺失。 */
  async #nativeImagesFor(sessionKey, rows) {
    const vision = this.hub?.vision;
    const labels = new Map();
    if (!vision?.segmentEnabled) {
      vision?.noteSkip?.('mode', `mode=${vision?.mode ?? 'off'}`);
      return { parts: null, labels };
    }
    if (!rows.length) {
      vision.noteSkip('no-media');
      return { parts: null, labels };
    }
    const refId = (ref) => String(ref?.attachment?.attachmentId ?? ref?.attachmentId ?? '');
    const refs = rows.flatMap((row) => row.refs).filter(refId);
    let reason = '';
    if (refs.length) {
      // 空串表示宿主默认，避免落到 Vision 自己的描述模型默认参数上。
      const readRoute = () => {
        const fallback = this.hub?.config?.agentDefaultModel;
        const selected = this.hub?.chatModelFor?.(this.agentKeyOf(sessionKey)) ?? this.hub?.models?.chatFor?.(sessionKey) ?? fallback;
        return [selected?.provider || fallback?.provider || '', selected?.model || ''];
      };
      const sameRoute = (a, b) => a.every((x, i) => x === b[i]);
      let route = readRoute();
      let capable = await vision.imageCapable(...route);
      let current = readRoute();
      if (!sameRoute(route, current)) {
        route = current;
        capable = await vision.imageCapable(...route);
        current = readRoute();
      }
      if (!sameRoute(route, current)) {
        reason = '聊天模型刚切换';
        vision.noteSkip('route-changed');
      } else if (!capable) {
        reason = '当前聊天模型不支持图片输入';
        vision.noteSkip('capability', route.map((x) => x || '(默认)').join('/'));
      }
    }
    const parts = reason ? [] : vision.segmentParts(refs);
    const partNumbers = new Map(parts.map((part, index) => [String(part.attachment?.attachmentId ?? ''), index + 1]));
    for (const { entry, refs: rowRefs, count, messageId } of rows) {
      const numbers = rowRefs.map((ref) => partNumbers.get(refId(ref))).filter(Boolean);
      const shown = [...new Set(numbers)];
      const omitted = count - numbers.length;
      const status = [...(shown.length ? [`原图 ${shown.join('、')}`] : []),
        ...(omitted > 0 ? [`${omitted} 张原图未附上${reason ? `：${reason}` : ''}`] : [])];
      if (messageId != null && messageId !== '') status.push(`messageId=${messageId}`);
      labels.set(entry, `（${status.join('；')}）`);
    }
    if (!reason) vision.noteSkip(parts.length ? 'none' : 'empty', parts.length ? null : '本批图片没有可用的宿主附件');
    return { parts: parts.length ? parts : null, labels };
  }

  async segmentPartsFor(events = [], sessionKey = '') {
    return (await this.#nativeImagesFor(sessionKey, this.#imageRows(sessionKey, events))).parts;
  }

  /**
   * 插话（m31311 用户定案，宿主原语 `steer`/next-step）：回合在飞时把积压直接递进去。
   *
   * **结算只归主 flush**：steer 成功后 `whenIdle()` 覆盖插话延长的回合，主 flush 的
   * `await whenIdle()` 与这里的 waiter 等到同一个空闲点——回复缓冲的 take/deliver、
   * 发言结算（`#noteSpokeOutcome`）都由主 flush 一次做完；插话路径只递消息，不碰
   * 回复缓冲/账本/轮次序号，避免双计"沉默轮"把激活误打回休眠。
   *
   * 静默闸与主 flush 同口径（被叫到的那批不受它管）；steer 失败/会话不在飞一律回落
   * 普通排队（返回 `batch:in-flight`，消息留在窗口里，等下一次触发正常结算）。
   *
   * **多批**（m08218 用户定案）：一个回合里可以插**多次**——闸门是每批次一次，批次自身就是
   * 节流器（一批最多 `batchMs` 一次）；同一批不会被插两次，因为 `batch.flush()` 与递送同步完成。
   */
  async #trySteer(sessionKey, { reason } = {}) {
    if (this.readonly) return { woke: false, reason: 'batch:in-flight' };
    if (this.hub?.config && this.hub.config.agentSteer === false) return { woke: false, reason: 'batch:in-flight' };
    // 已经递出的插话不挡下一批；只拦同一批在等图片时的并发准备。
    if (this.#preparingSteer.has(sessionKey)) return { woke: false, reason: 'steer:preparing' };
    if (this.#purgeBlocksAgent(sessionKey)) return { woke: false, reason: 'purging' };
    const batch = this.#batches.get(sessionKey);
    if (!batch || !batch.count) return { woke: false, reason: 'batch:empty' };
    if (typeof this.pool?.steer !== 'function') return { woke: false, reason: 'batch:in-flight' };
    const peeked = [...batch.entries];
    const calledNow = this.#calledIn(peeked, sessionKey);
    if (!calledNow && this.policy.silenceWhenDownstreamResponded && this.isDownstreamResponded(sessionKey, this.#silenceSince(batch))) {
      // 不插也不排水：留给下一轮正常 flush 结算（那边会 stats.silent+1 并照常轮转窗口）。
      return { woke: false, reason: 'silent:downstream-responded' };
    }
    let native = null;
    if (this.hub?.vision?.segmentEnabled && this.#imageRows(sessionKey, peeked).length) {
      const token = {};
      const running = this.#flushing.get(sessionKey);
      const generation = this.generationOf(sessionKey);
      this.#preparingSteer.set(sessionKey, token);
      try {
        // 插话最多等原图；迟到的描述仍走已有的补描，不阻塞在飞回合。
        await this.#awaitVision(sessionKey, peeked, { describe: false });
        native = await this.#nativeImagesFor(sessionKey, this.#imageRows(sessionKey, peeked));
      } finally {
        if (this.#preparingSteer.get(sessionKey) === token) this.#preparingSteer.delete(sessionKey);
      }
      if (!this.isGenerationCurrent(sessionKey, generation) || this.#purgeBlocksAgent(sessionKey)) {
        return { woke: false, reason: 'purging' };
      }
      if (running !== this.#flushing.get(sessionKey) || batch !== this.#batches.get(sessionKey) ||
        !peeked.every((entry, i) => batch.entries[i] === entry)) {
        return { woke: false, reason: 'batch:in-flight' };
      }
    }
    const wait = this.pool.steer(this.agentKeyOf(sessionKey), {
      text: this.#steerMessage(sessionKey, peeked, native?.labels),
      summary: `插话 ${peeked.length} 条`,
      parts: native?.parts,
    });
    if (!wait) return { woke: false, reason: 'batch:in-flight' };
    // 等附件时新进窗的消息保留，只消费实际交给宿主的前缀。
    batch.flush(peeked.length);
    const task = (async () => {
      this.stats.steered += peeked.length;
      this.stats.lastSteer = { at: Date.now(), sessionKey, reason: reason ?? null, count: peeked.length };
      this.log(`会话 ${sessionKey} 插话 ${peeked.length} 条（${reason ?? 'manual'}）`);
      await wait();
    })();
    const inFlight = this.#steering.get(sessionKey) ?? new Set();
    inFlight.add(task);
    this.#steering.set(sessionKey, inFlight);
    try {
      await task;
    } catch (err) {
      this.stats.errors += 1;
      this.log(`插话等待失败 ${sessionKey}: ${err?.message ?? err}`);
    } finally {
      inFlight.delete(task);
      if (!inFlight.size) this.#steering.delete(sessionKey);
    }
    return { woke: true, reason: `steer:${reason ?? 'manual'}`, steered: peeked.length };
  }

  /**
   * 真正唤醒一轮。
   * @returns {Promise<{woke:boolean, reason:string, reply?:string, context?:object}>}
   */
  /**
   * 这一批里说过话的人（`m03031`）：从末尾往前收，最近的排前面，去重。
   *
   * 跳过自己发的（`hub-out`）与下游 bot 转来的（`downstream-in`）——那两类都会让
   * 人物卡指向一个不该有档案的对象。一条都找不到就返回 null（私聊里对方一直没说话
   * 那种情形），此时装配层照旧不出 person 段。
   *
   * @param {Array<{direction?:string, actor?:{user_id?:string|number}}>} entries
   * @returns {string|null}
   */
  #speakersOf(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const out = [];
    const seen = new Set();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const e = list[i];
      if (!e || e.direction === 'hub-out' || e.direction === 'downstream-in') continue;
      const uid = e.actor?.user_id;
      if (uid === undefined || uid === null || String(uid) === '') continue;
      const id = String(uid);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  /**
   * 这个会话这一轮的说话人（复审 F02）。
   *
   * 返回空串表示"这一轮还没有说话人"——调用方**不要**退回去读 `activeActorId`：
   * 那是进程级共享值，退回去等于把墙又拆了。要读某人的东西，就让那一刻真的有人在说话。
   *
   * @param {string} sessionKey
   * @returns {string}
   */
  actorOf(sessionKey) {
    const key = String(sessionKey ?? '').trim();
    if (!key) return '';
    return String(this.actorBySession.get(key) ?? '');
  }

  async flush(sessionKey, { reason = 'manual', actorId, budget } = {}) {
    const localRetirement = this.#waitLocalRetirement(sessionKey);
    if (localRetirement) {
      const generation = this.generationOf(sessionKey);
      if (!(await localRetirement) || !this.isGenerationCurrent(sessionKey, generation)) return { woke: false, reason: 'purging' };
    }
    if (this.#purgeBlocksAgent(sessionKey)) return { woke: false, reason: 'purging' };
    const batch = this.#batches.get(sessionKey);
    if (!batch || !batch.count) return { woke: false, reason: 'batch:empty' };
    // 回合在飞（m31311 用户定案）：不再排队等下一轮，把积压**插话**进正在跑的回合；
    // 不在飞/不支持/插话中 → 维持原语义（`batch:in-flight`，消息留窗，等下一次触发）。
    if (this.#flushing.has(sessionKey)) return this.#trySteer(sessionKey, { reason });

    const openedAt = batch.openedAt ?? 0;
    // 工具是在"某一轮"里被调用的：这轮里没有显式给 sessionKey 的调用（onebot_memory 等）
    // 都要落回同一个会话，否则模型会往别的会话的记忆里写东西。
    this.activeSessionKey = sessionKey;
    if (actorId) this.activeActorId = String(actorId);
    /**
     * 轮次序号：只在内存里递增，用来给"每轮限额"这类工具当作用域
     * （`imageGen.maxPerTurn`）。它不需要跨进程稳定——限额只管这一轮。
     */
    const generation = this.beginTurn(sessionKey);
    const current = () => this.isGenerationCurrent(sessionKey, generation);
    const task = (async () => {
      const batchEntries = batch.flush();
      // 只读：批次照收照丢，但绝不往下走（不装配、不叫模型、不发消息）。
      // 放在 `batch.flush()` 之后是为了让批量窗口正常轮转，不留下永远不结算的窗口。
      if (this.readonly) {
        this.stats.readonly += 1;
        return { woke: false, reason: 'readonly' };
      }
      const calledNow = this.#calledIn(batchEntries, sessionKey);
      /**
       * 额度闸门（第二期，m13831）：用尽 → 退成 observer。
       *
       * 放在静默闸**之前**：静默闸是"隔壁 bot 刚回过、我不插话"的省电策略，额度是"再跑就是白烧钱"的
       * 硬闸——省电的时候可以不烧，烧超了就必须停，谁都不许放行。恢复后第一轮会自动补上
       * 这期间攒的原话（`#takeQuotaCatchUp`）。
       */
      const quotaVerdict = await this.#quotaVerdict(sessionKey, batchEntries, { calledNow });
      if (!current()) return { woke: false, reason: 'purged' };
      if (quotaVerdict.blocked) {
        // "只存不发"是 observer 的定义：不装配、不叫模型、不发言。
        // **这段时间不再写记忆条目**（`m16530`）：以前这里补的是身份观测（`buildObservedEntries`），
        // 而身份观测现在只进人物档案、不进记忆库（见 design-notes §9）。原始消息仍在 L1 时间线里，
        // 恢复后窗口重放照旧带着它们——"群里的事被抹掉"这件事从来没靠这条路径兜住过。
        return {
          woke: false,
          reason: 'quota:exhausted',
          scope: quotaVerdict.scope,
          held: batchEntries.length,
        };
      }
      /**
       * 静默闸（真机事故 #10）：① **被叫到的那一批不受它管**——人家点名找我，
       * 隔壁 bot 刚回过别人一句不是我装死的理由；② 回看起点取
       * `#silenceSince()`（窗口开启时间与最近一个 batchMs 里更晚的那个），
       * 免得休眠期那个永不 flush 的旧窗口把会话永久压死。
       */
      if (!calledNow && this.policy.silenceWhenDownstreamResponded && this.isDownstreamResponded(sessionKey, this.#silenceSince({ openedAt }))) {
        this.stats.silent += 1;
        return { woke: false, reason: 'silent:downstream-responded' };
      }

      // 识图还没回来就先等一等（`m24484`）：图片消息进窗口时正文只能是「还在看」，
      // 描述要一两秒。不等就会出现"图刚发、模型立刻说我看不到"。
      // 放在三道闸**之后**——这轮本来就不发言的话，一毫秒都不该为图多等。
      await this.#awaitVision(sessionKey, batchEntries);
      if (!current()) return { woke: false, reason: 'purged' };

      /**
       * 当前说话人（`m02919` 用户报「人物卡怎么不出现」）：以前只认调用方显式传的 `actorId`，
       * 而唤醒路径（`#scheduleFlush`）**从来不传**——于是 `snapshot` 里 `person: actorId ? … : null`
       * 恒为 null，线上一条【人物卡】都没有，只有【本群认识的人】。测试一直直接调
       * `mind.snapshot(k, { actorId })`，所以从来没发现。
       * 现在退回「这一批里最后一个跟我说话的人」：批次就是这一轮要答的窗口，窗口末尾
       * 通常正是刚说完话的那个。自己发的（hub-out）与下游转来的（downstream-in）跳过。
       */
      const speakerList = actorId ? [String(actorId)] : this.#speakersOf(batchEntries);
      const speakerId = speakerList[0] ?? null;
      this.actorBySession.set(sessionKey, String(speakerId ?? ''));
      if (speakerId) {
        this.activeActorId = speakerId;
        this.actorBySession.set(sessionKey, String(speakerId));
      }
      const topicRecall = this.#prepareTopicRecall(sessionKey, batchEntries);
      if (topicRecall) this.#topicRecall.set(sessionKey, topicRecall);
      const snapshot = this.snapshot(sessionKey, { actorId: speakerId, speakers: speakerList, budget });
      // 上下文预算（`m77950`）：这里就是『这一轮装配了什么』的唯一时点，趁热记一笔。
      this.#noteBudget(sessionKey, snapshot);

      if (!this.pool) {
        return { woke: false, reason: 'dry-run', context: { text: snapshot.text, sections: describeSections(snapshot.sections) } };
      }

      const agentKey = this.agentKeyOf(sessionKey);
      /**
       * 回复缓冲**每个 agent 一份、跨轮复用**（真机事故修正）。
       *
       * 会话级的 `onebot_reply` 工具是 `setup` 时注册的，而 `pool.ensure()` 只在会话**首次**
       * 建立时跑 setup——后来每一轮 `resume` 都不会再注册一次。早先这里每轮 `new ReplyBuffer()`，
       * 于是"模型调了工具、工具写进了第一轮那个缓冲、我这边却在读新缓冲"：候选永远为空，
       * 兜底逻辑转而把 assistant 的收尾文本当成发言发出去（线上真发出过「（已回：…）」这种旁白）。
       * 复用的代价只是要在开轮前 clear 一次，别把上一轮没取走的候选混进来。
       */
      const reply = this.#replyFor(agentKey);
      reply.clear();
      this.#feed.set(agentKey, this.#newFeed(agentKey)); // 本轮重新开账，避免读到上一轮的话
      // 开轮＝上下文解冻：这一轮里模型改记忆也不会把整份上下文重复塞进转录（`#liveCache`）。
      this.invalidateLiveContext(sessionKey);
      const summary = `会话 ${sessionKey} 有新消息（${snapshot.digest.messageCount} 条）`;
      const native = await this.#nativeImagesFor(sessionKey, this.hub?.vision?.segmentEnabled ? this.#imageRows(sessionKey, batchEntries) : []);
      if (!current()) return { woke: false, reason: 'purged' };
      /**
       * 用户消息**只放本批新消息**（用户定案）：易变上下文已经由 `liveContext()` 走 system prompt
       * 现算了，再往这里塞一份就是重复——而且会滞留在转录里，让旧上下文排到"最近窗口"前面。
       * 每段会话的第一批额外带开局快照（本批**之前**发生的事，只给一次，v4）。
       *
       * 换装会发生在这后面的 `pool.wake` 里（预设代理在 wake 开头才判形态），而这里必须先把
       * 文本拼好——所以要提前问一句"这次唤醒会不会跑在新会话上"（`presetSwapPlan(...).freshSession`）。
       * 不问的话，回程切档换出来的那段会话拿到的是**空转录且没有开局快照**，模型既不知道这段之前
       * 聊到哪、也接不上旧会话里答应过的话（真机 m12699：切 default 后第一条消息就把会话弹回
       * 精简，且那一段没有快照）。裸激活（`reawake`）那条路同理，见调用方传的 `snapshot`。
       */
      const swapPlan = this.pool?.presetSwapPlan?.(agentKey) ?? null;
      const opening = this.#openingText(sessionKey, batchEntries, snapshot, { force: Boolean(swapPlan?.freshSession) });
      // 用尽期间攒的原话（恢复后**仅此一次**）：放在本批新消息**之前**——它们是背景，不是现在的请求。
      const catchUp = this.#takeQuotaCatchUp(sessionKey);
      const result = await this.pool.wake(agentKey, {
        isCurrent: current,
        realTurn: true, // 自有标记：预设代理据此判断"这次是真实激活"（兑现全量窗口），转发前抹掉
        text: this.#batchText(sessionKey, batchEntries, [catchUp, opening].filter(Boolean).join('\n\n'), native.labels),
        summary,
        parts: native.parts,
        setup: this.setup ? (agentCtx, agent) => this.setup(agentCtx, { reply, mind: this, sessionKey, agentKey, agent }) : undefined,
      });
      if (!current()) return { woke: false, reason: 'purged' };
      // 唤醒本身失败（例如宿主报 "session already exists"）不能算"叫醒过"，要单独计数，
      // 否则线上看到 woken 在涨、却一条消息都没回，会误判成"模型不愿说话"。
      const feed = this.#feed.get(agentKey) ?? null;
      const failedTurn = Boolean((feed?.turnEnd || feed?.turnStarted) && feed.turnEnd !== 'completed');
      const ok = result?.ok !== false && !failedTurn;
      if (ok) this.stats.woken += 1;
      else this.stats.errors += 1;
      const { delivered, hadReply, spokeFrom, replySummary } = await this.#finishReply(sessionKey, generation, reply, feed, ok);
      if (!current()) return { woke: false, reason: 'purged' };
      /**
       * 唤醒状态机记一笔：这一轮到底开口没有。
       * 连续 `AWAKE_SILENT_TURNS` 轮不说话 → 回休眠（用户定的"agent 认为无需回复就回休眠"）。
       * 记账点选在"候选已定、投递已发"之后：只有真正有话说才续命，被上游拒收也算说过话
       * （它确实开了口，不该因为发送失败就当成沉默）。
       */
      const wakeState = this.#noteSpokeOutcome(sessionKey, spokeFrom !== 'none');
      /**
       * 这一轮到此为止——**回合结束也算一次"动静"**（m34646 用户定案："agent 回复完后等待
       * awakeMs 再休眠"）。记在结算处而不是 `#enterAwake`：额度该从"说完"重新算，
       * 否则一个长回合 + `active` 节拍的延迟就把 `awakeMs` 提前烧光，回完话立刻睡回去。
       */
      if (wakeState) wakeState.lastTurnAt = Date.now();
      // 留一条"最近一轮"诊断：真宿主的会话文件要等关闭才落盘，光看 sent=0 分不清
      // 「模型没调 onebot_reply」还是「唤醒本身失败了」，所以把这几件事分开记。
      this.stats.lastTurn = {
        sessionKey,
        at: Date.now(),
        reason,
        ok,
        error: ok ? null : (feed?.turnError ?? result?.error ?? feed?.turnEnd ?? 'unknown'),
        hadReply,
        spokeFrom,
        // 这一轮结束时这个会话的睡/醒状态（连续沉默会把激活打回休眠）。
        wakeState: wakeState?.state ?? null,
        silentTurns: wakeState?.silentTurns ?? null,
        // 唤醒前摘掉归档门控的结果（`archived:true` 说明这一轮原本会以 blocked 结束）。
        unarchive: result?.unarchive ?? null,
        reply: replySummary,
        deliveryStatus: delivered?.status ?? null,
        sent: Boolean(delivered?.sentCount > 0),
        sentCount: delivered?.sentCount ?? 0,
        totalMessages: delivered?.total ?? 0,
        failedAt: delivered?.failedAt ?? null,
        retcode: delivered?.retcode ?? null,
        diag: feed
          ? {
              turn: feed.turn,
              turnEnd: feed.turnEnd,
              turnError: feed.turnError,
              interrupted: feed.interrupted,
              discardedReply: feed.discardedReply === true,
              assistantText: truncate(feed.assistantText, 200),
              toolCalls: feed.toolCalls,
              toolResults: feed.toolResults,
            }
          : null,
      };
      return {
        woke: ok,
        reason,
        agentKey,
        reply: replySummary,
        delivered,
        sections: describeSections(snapshot.sections),
        result,
        wakeState: wakeState?.state ?? null,
      };
    })();

    this.#flushing.set(sessionKey, task);
    try {
      return await task;
    } catch (err) {
      this.stats.errors += 1;
      return { woke: false, reason: 'error', error: String(err?.message ?? err) };
    } finally {
      if (this.#flushing.get(sessionKey) === task) {
        this.#flushing.delete(sessionKey);
        this.#replies.get(this.agentKeyOf(sessionKey))?.clear();
        this.#topicRecall.delete(sessionKey);
      }
    }
  }

  /**
   * 换装后的**裸唤醒**（m04972 定案③"立刻生效"）：onebot_tools 点名换预设后，从工具调用里
   * 排一个激活，把新工具面送进去——不等下一次自然唤醒。与 `flush` 的区别：
   * - 不碰批次（没有新消息要带，`text` 就是调用方给的一句话）、不走静默闸（这次激活是 hub
   *   自己点名的，不是在"回应群消息"）；
   * - 换预设必须重开会话，插话进旧回合没有意义，所以**不做 #trySteer**；
   * - 调用方（onebot_tools）就在当前回合里：这里只**等当前回合落定**（不嵌套 await 它——
   *   那会死锁在回合内），再通过池子的 agentKey 串行排队执行；#flushing 的占位也等到那时
   *   才挂上，免得把在飞回合的条目顶掉。
   * @param snapshot 调用方判定"这次唤醒会换出一段**新会话**"时为 true：换装必开开局快照。
   *   传 false/省略时自己问池子的 `presetSwapPlan(agentKey).freshSession`，所以不传也不会漏。
   *   换预设＝新会话，转录是空的，只递一句"预设刚切换"的话，模型既不知道这段之前聊到哪，
   *   也接不上旧会话里已经答应过的事——真机上它判"本轮无新对话内容"就沉默了（m12385）。
   *   同会话的重复唤醒（已是目标形态）判定为 false，否则旧形态的快照会在同一段转录里再递一遍。
   * @returns {Promise<{woke:boolean, reason:string, agentKey?:string, reply?:object, error?:string}>}
   */
  async reawake(sessionKey, { reason = 'preset-switch', text = '', summary = '预设切换', snapshot = false } = {}) {
    if (this.readonly) return { woke: false, reason: 'readonly' };
    if (!this.pool) return { woke: false, reason: 'dry-run' };
    const generation = this.generationOf(sessionKey);
    const current = () => this.isGenerationCurrent(sessionKey, generation) && !this.#purgeBlocksAgent(sessionKey);
    const localRetirement = this.#waitLocalRetirement(sessionKey);
    if ((localRetirement && !(await localRetirement)) || !current()) return { woke: false, reason: 'purging' };
    const task = (async () => {
      await Promise.resolve(); // 先让出同步段：IIFE 同步跑到底会撞上 `const task` 自己的 TDZ
      // 多个裸唤醒可能同时在等上一轮；醒来后重新看占位，不能覆盖另一个尚未退出的回合。
      while (current() && this.#flushing.has(sessionKey)) {
        try {
          await this.#flushing.get(sessionKey);
        } catch {
          /* 上一轮失败不影响排队 */
        }
      }
      if (!current()) return { woke: false, reason: 'purged' };
      this.#flushing.set(sessionKey, task);
      try {
        const agentKey = this.agentKeyOf(sessionKey);
        this.activeSessionKey = sessionKey;
        this.beginTurn(sessionKey);
        this.actorBySession.set(sessionKey, '');
        const reply = this.#replyFor(agentKey);
        reply.clear();
        this.#feed.set(agentKey, this.#newFeed(agentKey)); // 本轮重新开账，避免读到上一轮的话
        this.invalidateLiveContext(sessionKey); // 换预设＝新会话新回合，同样解冻
        // 开局快照：这次唤醒换出的是新会话（调用方按账本判定过），转录是空的，所以快照由**这次**
        // 激活递，而不是等下一次自然批次——那样等来的新会话同样没快照。调用方没给 `snapshot`
        // 就自己问一次账本（`presetSwapPlan(...).freshSession`），免得换装判断抄两份抄漏（m12699）。
        // `force` 清掉旧会话留下的"已给过"账；递过之后自然批次自然不会再递（每段一次）。
        const willSwap = this.pool?.presetSwapPlan?.(agentKey)?.freshSession === true;
        const opening =
          snapshot || willSwap ? this.#openingText(sessionKey, [], this.snapshot(sessionKey), { force: true }) : '';
        const result = await this.pool.wake(agentKey, {
          isCurrent: current,
          text: [opening, String(text ?? '').trim()].filter(Boolean).join('\n\n'),
          summary,
          parts: [],
          setup: this.setup ? (agentCtx, agent) => this.setup(agentCtx, { reply, mind: this, sessionKey, agentKey, agent }) : undefined,
        });
        if (!current()) return { woke: false, reason: 'purged' };
        const feed = this.#feed.get(agentKey) ?? null;
        const failedTurn = Boolean((feed?.turnEnd || feed?.turnStarted) && feed.turnEnd !== 'completed');
        const ok = result?.ok !== false && !failedTurn;
        if (ok) this.stats.woken += 1;
        else this.stats.errors += 1;
        const { delivered, hadReply, spokeFrom, replySummary } = await this.#finishReply(sessionKey, generation, reply, feed, ok);
        if (!current()) return { woke: false, reason: 'purged' };
        const wakeState = this.#noteSpokeOutcome(sessionKey, spokeFrom !== 'none');
        if (wakeState) wakeState.lastTurnAt = Date.now();
        this.stats.lastTurn = {
          sessionKey,
          at: Date.now(),
          reason,
          ok,
          error: ok ? null : (feed?.turnError ?? result?.error ?? feed?.turnEnd ?? 'unknown'),
          hadReply,
          spokeFrom,
          wakeState: wakeState?.state ?? null,
          silentTurns: wakeState?.silentTurns ?? null,
          unarchive: result?.unarchive ?? null,
          reply: replySummary,
          deliveryStatus: delivered?.status ?? null,
          sent: Boolean(delivered?.sentCount > 0),
          sentCount: delivered?.sentCount ?? 0,
          totalMessages: delivered?.total ?? 0,
          failedAt: delivered?.failedAt ?? null,
          retcode: delivered?.retcode ?? null,
          diag: null,
        };
        return { woke: ok, reason, agentKey, reply: replySummary, delivered, result };
      } finally {
        if (this.#flushing.get(sessionKey) === task) {
          this.#flushing.delete(sessionKey);
          this.#replies.get(this.agentKeyOf(sessionKey))?.clear();
        }
      }
    })();
    try {
      return await task;
    } catch (err) {
      this.stats.errors += 1;
      return { woke: false, reason: 'error', error: String(err?.message ?? err) };
    }
  }

  /** 主唤醒和裸唤醒共用：工具已经发送过的批次只结算，不能再发一次或补发收尾旁白。 */
  async #finishReply(sessionKey, generation, reply, feed, ok) {
    const external = this.#takeExternal(sessionKey);
    const state = this.#turnEffects.get(this.agentKeyOf(sessionKey));
    if (state?.delivery) {
      return { delivered: state.delivery, hadReply: true, spokeFrom: 'tool', replySummary: state.replySummary };
    }
    if (!ok && reply.clear() && feed) feed.discardedReply = true;
    let candidate = ok ? reply.take() : null;
    let spokeFrom = candidate ? 'tool' : (external ? 'external' : 'none');
    if (ok && !candidate && this.policy.speakAssistantText === true && !reply.toolCalled && !feed?.toolCalls.some((t) => t.name === 'onebot_reply')) {
      const text = String(feed?.assistantText ?? '').trim();
      if (text && !isSilentMarker(text)) {
        candidate = reply.prepare({ text });
        spokeFrom = 'assistant-text';
      }
    }
    const delivered = candidate ? await this.deliver(sessionKey, candidate, { generation }) : null;
    return { delivered, hadReply: Boolean(candidate), spokeFrom, replySummary: candidate ? describeReply(candidate) : null };
  }

  /** 逐条等待上游；首次失败或未确认即停。工具直接读回执，只有非工具投递才需要另行告知。 */
  async deliver(sessionKey, candidate, { generation = this.#turnGen.get(this.agentKeyOf(sessionKey)) ?? 0, inline = false, signal, turn } = {}) {
    const current = () => this.isGenerationCurrent(sessionKey, generation);
    if (this.readonly) {
      this.stats.readonly += 1;
      this.log(`只读预设：放弃发送（${sessionKey}）`);
      candidate?.restoreUnsent?.();
      return null;
    }
    /**
     * 清理过的会话，不许"清理前那一轮"再把话发出去（复审 T04）。
     * 只对比代数、不碰回合生命周期：中断要动宿主的手，代价大还容易留下半截状态。
     */
    {
      if (!current()) {
        this.log(`会话 ${sessionKey} 的数据已被清理：丢掉清理前那一轮的产物`);
        candidate?.restoreUnsent?.();
        return null;
      }
    }
    const messages = Array.isArray(candidate?.messages) && candidate.messages.length
      ? candidate.messages
      : [{ segments: candidate?.segments ?? [], text: candidate?.text ?? '', kind: 'text' }];
    const gapMs = Math.max(0, Number(this.hub?.config?.replyGapMs ?? 400) || 0);
    const results = [];
    const state = this.#turnEffects.get(this.agentKeyOf(sessionKey));
    for (const [i, msg] of messages.entries()) {
      if (i > 0 && gapMs > 0) await sleep(gapMs);
      if (!current()) return null;
      const aborted = signal?.aborted || (turn != null && turn !== this.turnOf(sessionKey));
      const budget = aborted ? { ok: false, note: '回合已中止，未继续发送' } : this.reserveTurnEffect(sessionKey, 'send');
      if (!budget.ok) {
        if (i === 0) candidate?.restoreUnsent?.();
        this.log(`回复中止 ${sessionKey}：${budget.note}`);
        results.push({ index: i + 1, kind: msg.kind, status: 'failed', ok: false, retcode: aborted ? null : 1403, error: budget.note });
        break;
      }
      // 在条数、回合和取消检查之后才付费合成；前一条未确认时后面的语音不会请求。
      const release = msg.speech ? this.hub.tts?.holdCache?.() : null;
      let action, params, receipt;
      try {
        if (msg.speech) {
          const speech = await resolvePartsSpeech(this.hub, [msg.speech]);
          const file = speech.parts[0]?.source;
          if (!current()) return null;
          if (signal?.aborted || (turn != null && turn !== this.turnOf(sessionKey)) || !file) {
            results.push({ index: i + 1, kind: msg.kind, status: 'failed', ok: false, retcode: null,
              error: speech.notes.join('；') || '语音发送前回合已结束' });
            break;
          }
          msg.segments.push({ type: 'record', data: { file } });
        }
        ({ action, params } = buildSendParams({
          segments: msg.segments,
          sessionKey,
          messageType: candidate.messageType,
          groupId: candidate.groupId,
          userId: candidate.userId,
        }));
        if (msg.packageId) candidate.markAttempted?.(msg.packageId);
        receipt = await sendWithReceipt(this.hub, action, params);
      } finally { release?.(); }
      // 已经发上游的请求无法撤销，但清理后不能再写回原文或继续发下一条。
      if (!current()) return null;
      const { status, ok, messageId, retcode } = receipt;
      if (ok) for (const id of msg.memeIds ?? []) {
        try { this.hub?.memes?.noteUse?.(id); }
        catch (err) { this.log(`表情包使用计数失败：${err.message}`); }
      }
      /**
       * 只有图片/语音/表情包这类消息的 `text` 是空的，记进时间线就是一行空白——
       * 会话卡与最近窗口都会把它滤掉（`m26901`）。所以这里先给占位符，再把**编号**
       * 一起写进去：`我：[图片]〔t_k3x8a91〕`。编号得自己先领，写进去之后才拿得到。
       */
      const said = String(msg.text ?? '');
      const label = said.trim() ? '' : carrierLabel(msg);
      const minted = label && typeof this.timeline?.mintId === 'function' ? this.timeline.mintId() : null;
      const logged = label ? `${label}${minted ? `〔${minted}〕` : ''}` : said;
      this.timeline?.record?.({
        ...(minted ? { id: minted } : {}),
        direction: 'hub-out',
        linkId: this.hub?.upstreamLinkId ?? 'hub',
        selfId: this.selfId,
        action,
        params,
        decision: ok ? 'sent' : status,
        text: logged,
        refs: {
          sessionKey,
          part: i + 1,
          of: messages.length,
          ...(label ? { carrier: true } : {}),
          ...(messageId ? { message_id: String(messageId) } : {}),
          ...(receipt.messageIds ? { message_ids: receipt.messageIds } : {}),
        },
      });
      this.stats.sent += receipt.messageIds?.length ?? Number(ok);
      this.lastActedAt = Date.now();
      const item = { index: i + 1, kind: msg.kind, text: msg.text, ...receipt };
      results.push(item);
      if (!ok) {
        // 明确失败和未确认都要停，但只有前者可以断言没发出去。
        const rest = messages.length - i - 1;
        const fail = {
          text: truncate(logged, 120),
          status,
          retcode,
          error: receipt.error,
          at: Date.now(),
          part: i + 1,
          of: messages.length,
          rest,
          // 语音失败的原因几乎永远是"实现端不吃这个格式/不支持发语音"，而 retcode 里看不出来
          // （`m28823`：模型只能看到 1200 之类）。所以只对这种段补一句指路，别的段不加。
          ...(status === 'failed' && msg.segments.some((s) => String(s?.type ?? '').toLowerCase() === 'record')
            ? {
                hint:
                  // `m71812` 真机纠正：以前这里断言"实现端多半只吃 silk/amr"，
                  // 而 LLOneBot 实测能发 mp3——先怀疑格式会把人带偏，所以只给排查顺序，
                  // 不替实现端下结论。
                  '这一条是语音（record 段）：先确认实现端支持发语音（`onebot_caps` 里看 ' +
                  '`can_send_record`，或 `onebot_call` 直接问）；支持的话多半是格式问题——' +
                  'mp3 与 silk/amr 都试一下，还不行就改发文件。',
              }
            : {}),
        };
        if (fail.hint) item.note = fail.hint;
        // 也记进失败队列（`m85685`）：口头告知只活到下一批，群里与设置页都看不见。
        // 记的是**这一条**（不是整批）：params 与段数组都原样留着，重放才不会变样。
        this.hub?.failures?.record({
          scope: sessionKey,
          action,
          params,
          segments: msg.segments,
          text: msg.text,
          confirmedIds: receipt.partial ? receipt.messageIds : [],
          status,
          retcode,
          error: fail.error ?? '',
        });
        if (!inline && status === 'failed') {
          this.#sendFailures.set(this.agentKeyOf(sessionKey), fail);
          this.#nudgeSendFailure(sessionKey, fail);
        }
        break;
      }
    }
    const stop = results.find((r) => !r.ok);
    const outcome = {
      status: stop?.status ?? 'ok',
      retcode: stop ? stop.retcode : 0,
      ...(stop ? { note: stop.error } : {}),
      sentCount: results.reduce((n, r) => n + (r.messageIds?.length ?? Number(r.ok)), 0),
      total: messages.length,
      failedAt: stop?.index ?? null,
    };
    // 回合统计累加每次调用，但不保留媒体或正文。后续成功不能把之前中断的批次洗成全成功。
    if (inline && state) {
      const prev = state.delivery;
      const offset = prev?.total ?? 0;
      state.replySummary = describeReply(candidate);
      state.delivery = {
        ...(prev?.failedAt ? prev : outcome),
        sentCount: (prev?.sentCount ?? 0) + outcome.sentCount,
        total: offset + outcome.total,
        failedAt: prev?.failedAt ?? (stop ? offset + stop.index : null),
      };
    }
    return {
      action: 'send_msg',
      params: messages[0] ? buildSendParams({
        segments: messages[0].segments,
        sessionKey,
        messageType: candidate.messageType,
        groupId: candidate.groupId,
        userId: candidate.userId,
      }).params : null,
      ...outcome,
      results,
    };
  }

  /**
   * 定时器每 `agent.tickMs` 调一次：决定"现在该不该醒"。
   *
   * 两种时机（`m01733` 的规格）：
   *   · **激活中**：批量窗口攒够条数/到期 → 再唤醒一次（`batch:full` / `batch:timeout`）。
   *   · **休眠 + `active` 档**：每 `activeTickMs` 看一眼该会话有没有新消息（窗口里有东西就是有），
   *     有就唤醒一次并进激活（`tick:active`）；没有就什么都不做，等下一次。
   *     `assist` 的休眠会话**不靠节拍**——只有被叫到才醒。
   */
  async scanDue(now = Date.now()) {
    const due = [];
    for (const [sessionKey, batch] of this.#batches) {
      // 白名单自愈（m31030）：不该存在的批直接丢掉（配置改过/测试注入残留），别让它等着叫人。
      if (sessionOverrideOf(sessionKey, this.hub?.config) === null) {
        this.#batches.delete(sessionKey);
        continue;
      }
      if (!batch.count) continue;
      const st = this.#wakeStateFor(sessionKey, now);
      /**
       * 下游本轮已应答 → 硬静默（激活与否都不说话）。回看起点走 `#silenceSince()`：
       * 休眠窗口可能几十分钟没 flush，用它的 `openedAt` 当判据会把会话永久压死（事故 #10）。
       * 批里有 @ 我 / 私聊的那种"被叫到"不在节拍路径上（那走 `observe`），所以这里只看时间和窗口。
       */
      const silenceNow = () =>
        this.policy.silenceWhenDownstreamResponded &&
        this.isDownstreamResponded(sessionKey, this.#silenceSince(batch, now));

      if (st.state !== 'awake') {
        // `active` 档按会话判定（m31030）：某群覆盖成 active 才有节拍唤醒，assist/observer 不节拍。
        if (this.#policyFor(sessionKey).mode !== 'active') continue;
        const tick = Number(this.policy.activeTickMs ?? 0);
        if (!(tick > 0) || now - (st.lastCheckAt ?? 0) < tick) continue;
        st.lastCheckAt = now;
        if (silenceNow()) {
          batch.flush();
          this.stats.silent += 1;
          continue;
        }
        this.#enterAwake(sessionKey, st, now, 'tick:active');
        due.push({ sessionKey, reason: 'tick:active' });
        continue;
      }

      const verdict = batch.shouldFlush(now);
      if (!verdict.flush) continue;
      if (silenceNow()) {
        batch.flush();
        this.stats.silent += 1;
        continue;
      }
      due.push({ sessionKey, reason: verdict.reason });
    }
    return Promise.all(due.map(({ sessionKey, reason }) => this.flush(sessionKey, { reason })));
  }

  async tick(now = Date.now()) {
    // 先处理"激活空转超时"：睡回去的会话不该在同一拍里又被节拍叫醒（下一条消息才重新计时）。
    const dormant = this.#expireAwake(now);
    const flushed = await this.scanDue(now);
    const disposed = this.pool?.disposeIdle?.(now) ?? [];
    return { flushed, dormant, disposed };
  }

  get statsSnapshot() {
    const whitelistCfg = this.hub?.config ?? {};
    return {
      ...this.stats,
      /** 会话白名单现状（m31030）：多少群/私聊被允许喂模型（`unlisted` 计数是被挡掉的消息数）。 */
      whitelist: {
        groups: Object.keys(whitelistCfg.agentGroups ?? {}).length,
        privates: Object.keys(whitelistCfg.agentPrivates ?? {}).length,
      },
      batches: [...this.#batches.entries()].filter(([, b]) => b.count).map(([k, b]) => ({ sessionKey: k, pending: b.count })),
      wakeStates: [...this.#wakeStates.entries()].map(([k, v]) => ({ sessionKey: k, ...v })),
      /** 插话在飞的会话与批次数（m31311；多批后带 count）：排查"这条消息怎么插进回合的"时看这里。 */
      steering: [...this.#steering.entries()].map(([sessionKey, tasks]) => ({ sessionKey, count: tasks.size })),
      /**
       * 本回合冻结着的易变上下文（m09285 方案 A）。真机上验证"回合中不再重复注入"就看这里：
       * `hits` 是这一轮里 `liveContext` 被调了几次（宿主每步都调），`composed` 是真正重算了几次。
       * 冻结生效时 `composed` 应该远小于 `hits`。
       */
      liveContext: [...this.#liveCache.entries()].map(([sessionKey, v]) => ({
        sessionKey,
        chars: v.text.length,
        at: v.at,
        ageMs: Date.now() - v.at,
        hits: v.hits ?? 0,
        composed: v.composed ?? 0,
      })),
      /** 最近一次观察的判定明细：`reason` 就是"它为什么不醒"。 */
      lastObserve: this.lastObserve ?? null,
      /** "我是谁"：@ 匹配用的账号与一组名字（配置 + 学到的），排查"被 @ 了不醒"先看这里。 */
      identity: this.identity(),
      agents: this.pool?.list?.() ?? [],
      pool: this.pool?.stats ?? null,
    };
  }
}
