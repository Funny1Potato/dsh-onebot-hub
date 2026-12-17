/**
 * 回复候选与出站构造（§21.5 / §6.5 / m32420 一次调用多条消息）。
 *
 * 三条规矩来自 dsh-onebot 的实测经验：
 *  1. `onebot_reply` 在本次调用内组装、投递并等待上游回执；不写回合末的待发缓冲。
 *     `capture` 仅供仍需延迟投递的旧调用方使用。
 *  2. 出站走 `send_msg`：下游适配器（NoneBot OneBot v11）实际只发这一个 action，
 *     把 `message_type`/`group_id`/`user_id` 摊平进 params（见方案 §19.3）。
 *  3. **一次调用可以发多条消息**（用户 m32388/m32420）。段数组的形状照 aigf-master 的 `reply`
 *     字段（`nonebot_plugin_aigf_master/response_parser.py:126-148`），拆条规则照它的
 *     `compose_unimsg_list`（`unimsg.py:398-449`）：**连续的文字/at 合成一条、每张图片独立成条**。
 *     我们比它多两处（都是用户明确定的）：①文字段之间**允许拆条**（`{"type":"break"}` 或 `text` 里的空行）；
 *     ②`at` 段**不单独拆出来**（它跟相邻文字同属一条——用户原话「@的字段不应该单独拆出来」）。
 */

/** Only exact stand-alone control-like text, never normal parenthetical prose. */
export function isExplicitReplySilence({ text, parts, images, memes } = {}) {
  if ([images, memes].some((items) => Array.isArray(items) && items.length)) return false;
  const body = [String(text ?? '')];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (typeof part === 'string') body.push(part);
    else if (part?.type === 'text') body.push(String(part.text ?? part.content ?? part.data?.text ?? ''));
    else if (part?.type !== 'break') return false;
  }
  return /^[（(]\s*(?:不接话|不回复|不回|沉默|保持沉默|不发言|不予回复|看一眼[，、,]\s*不接话|(?:这条是\s*@[^（）()\n]{1,32}[，,]\s*)不接话|no reply|stay silent)[。！!]?\s*[）)]$/iu.test(body.join('').trim());
}

export class ReplyBuffer {
  #candidate = null;
  #limits;
  // 宿主不一定转发 tool/call；工具选择沉默或参数校验失败时也不能把草稿当兜底发出。
  toolCalled = false;

  /** 上限从配置来（`agent.replyMaxText` / `agent.replyMaxImages`），建缓冲时钉住。 */
  constructor({ maxText = 3, maxImages = 9 } = {}) {
    this.#limits = { maxText, maxImages };
  }

  get active() {
    return this.#candidate !== null;
  }

  get candidate() {
    return this.#candidate;
  }

  capture(args = {}) {
    const candidate = this.prepare(args);
    if (candidate) this.#candidate = candidate;
    return candidate;
  }

  /** 只组装，不入队。即使上游抛错，收尾也没有可重复发送的候选。 */
  prepare(args = {}) {
    const plan = composeReply({ ...this.#limits, ...args });
    if (!plan.messages.length) return null;
    return {
      text: plan.text,
      images: plan.images,
      memes: plan.memes,
      quote: args.quote ?? args.quote_message_id ?? null,
      // 旧字段保留：合并全部消息的段（诊断/对账用），发送按 `messages` 逐条来。
      segments: plan.messages.flatMap((m) => m.segments),
      messages: plan.messages,
      dropped: plan.dropped,
      mergedText: plan.mergedText ?? 0,
      skipped: plan.skipped ?? [],
      // 上限随批走：回执"超出上限（N）"要报实际值，不能是 undefined（m05944）。
      limits: { maxText: plan.maxText, maxImages: plan.maxImages },
      messageType: args.messageType,
      groupId: args.groupId,
      userId: args.userId,
      ts: Date.now(),
      markAttempted: id => args.consumed?.delete(id),
      restoreUnsent: typeof args.restorePackage === 'function' && args.consumed?.size
        ? () => {
            args.consumed.forEach((segments, id) => args.restorePackage(id, segments));
            args.consumed.clear();
          } : null,
    };
  }

  take() {
    const c = this.#candidate;
    this.#candidate = null;
    return c;
  }

  clear() {
    this.toolCalled = false;
    const dropped = this.take();
    dropped?.restoreUnsent?.();
    return dropped;
  }
}

/**
 * 段数组 → 消息列表（aigf 式拆条 + 文字上限）。
 *
 * 返回 `{ messages, dropped, text, images, memes, skipped }`：
 *  - `messages[i] = { segments, text, kind }`，`kind` 是 `'text'` / `'image'`（上限只算 text，用户 m32420）。
 *  - `dropped = { text: n, images: n }`：超出上限被丢掉的条数（**如实告知**，不静默）。
 *  - `skipped = [原因…]`：解不出来的 @ 段之类。
 *
 * 拆条规则（照 aigf，只多了文字可拆）：
 *  - `text`/`at` 原子连续出现 → 合成**一条**消息（at 因此不会单独成条）；
 *  - `image` 原子 → **独立一条**，它前后的文字各自成条；
 *  - `break` 原子（`{"type":"break"}`）→ 强制断开当前这条。
 */
export function composeReply({
  text,
  images = [],
  memes = [],
  parts = null,
  quote = null,
  maxText = 3,
  maxImages = 9,
  maxMemes = Infinity,
  deferSpeech = false,
  resolvePackage = null,
  restorePackage = null,
  consumed = null,
  notes = [],
} = {}) {
  const atoms = [];
  // `notes` 是**上游预处理**给出的原因（目前只有语音合成：`resolvePartsSpeech` 把
  // `tts` 段换成 `record` 段，合不成的折成一句话）。它们与下面 `normalizeParts` 里
  // 现算的 `skipped` 是同一类东西，合并进同一个列表，回执就只有一处要说。
  const skipped = Array.isArray(notes) ? [...notes] : [];
  const usedParts = Array.isArray(parts) && parts.length > 0;

  if (usedParts) {
    for (const raw of normalizeParts(parts, skipped, resolvePackage, consumed, deferSpeech)) atoms.push(raw);
  } else {
    // 简写 `text`：空行（两个换行）= 想分成两条消息，逐段 strip；单换行留在同一条里。
    pushText(atoms, text);
    for (const img of images ?? []) {
      const file = fileOf(img);
      if (file) atoms.push({ kind: 'image', file, source: img });
    }
    for (const meme of memes ?? []) {
      const file = typeof meme === 'string' ? meme : meme?.file;
      if (file) atoms.push({ kind: 'image', file: String(file), memeId: meme?.id ?? null, source: meme });
    }
  }

  const quoted = quote !== undefined && quote !== null && quote !== '';
  const groups = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    groups.push(cur);
    cur = [];
  };
  for (const atom of atoms) {
    if (atom.kind === 'break') {
      flush();
      continue;
    }
    if (atom.kind === 'image' || atom.kind === 'record' || atom.kind === 'raw') {
      // 图片独立成条（aigf 同款）：先冲掉手上这条，再单开一条只装它。
      // `record`（语音）同理：QQ 里语音是一整条，跟文字并排要么发不出去、要么被实现端拆成两条，
      // 与其赌实现端怎么处理，不如自己先断干净。
      // `raw`（跨会话转达的包）同理：里面的段是枢纽原样带来的，**不能**跟相邻文字合并，
      // 否则一段 json 卡片会被塞进一条普通消息里发出去。
      flush();
      groups.push([atom]);
      continue;
    }
    cur.push(atom);
  }
  flush();

  // 文字和转达包共用条数上限，图片和语音另计；表情包还受自己的发送上限约束。
  // **0 = 不限**（`m32420` 当时定的，`test/reply.mjs` 有一例守着）——“不限”写成 0 而不是 Infinity，
  // 因为配置面板上的数字框 0 最自然。注意它和 `describePlanIssues` 报上限的口径一致：
  // 回检里出现的 0 永远意味着“没上限”。
  const capOf = (v, fallback) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback);
  const textCap = capOf(maxText, Infinity);
  const imageCap = capOf(maxImages, Infinity);
  let seenText = 0;
  let seenImage = 0;
  let seenMeme = 0;
  const kept = [];
  const dropped = { text: 0, images: 0 };
  // 文字超条数上限：**并进上一条**，不是丢掉（`m72025`）。
  //
  // 原来是从尾部直接丢，只在回执里留一句"另有 N 条未发"——模型自己也看不见那句话里
  // 丢了什么，用户看到的是"我打了六段，它只说了三段"。上限的本意是"别刷屏"，
  // 不是"少说几句"；所以超出的文字用换行拼到最后一条文字消息里，条数守住、内容不丢。
  // 图片没法合（合了要重新上传），仍然照旧丢并说明。
  const overflow = [];
  // 转达包始终独立成一个单元，不能把其中的节点拆开计数。
  const leadOf = (group) => group.find((atom) => atom.kind !== 'break')?.kind ?? 'text';
  for (const group of groups) {
    const isImage = ['image', 'record'].includes(leadOf(group));
    if (isImage) {
      if (group[0].memeId && seenMeme >= maxMemes) {
        skipped.push(`表情包 ${group[0].memeId} 超出单次上限（${maxMemes} 张），未发送`);
        continue;
      }
      if (seenImage >= imageCap) {
        if (leadOf(group) === 'record') dropped.records = (dropped.records ?? 0) + 1;
        else dropped.images += 1;
        continue;
      }
      if (group[0].memeId) seenMeme++;
      seenImage++;
    } else {
      seenText += 1;
      if (seenText > textCap) {
        const id = group[0].packageId;
        if (id) {
          if (consumed?.has(id) && restorePackage?.(id, consumed.get(id))) consumed.delete(id);
          skipped.push(`包 ${id} 超出消息条数上限，整包未发`);
          continue;
        }
        for (const atom of group) if (atom.kind === 'text') overflow.push(atom.text);
        dropped.text += 1;
        continue;
      }
    }
    kept.push(group);
  }
  // 拼到最后一条**已有文字**的消息里；一条文字都没有（全被图挤满）就退化成丢弃。
  let mergedText = 0;
  if (overflow.length) {
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const group = kept[i];
      if (['image', 'record', 'raw'].includes(leadOf(group))) continue;
      group.push({ kind: 'text', text: '\n' + overflow.join('\n\n') });
      mergedText = dropped.text;
      dropped.text = 0;
      break;
    }
  }

  /**
   * 整次一条也没排上（全是空文本、或图片全被丢）——把手里拿到的包**原封放回去**（`m78215` 自查）。
   * 取包就是消耗，可这一次一字未发；不还回去的话，下一次拿到的只会是“包不存在或已过期”。
   */
  if (!kept.length && consumed && typeof consumed.forEach === 'function' && typeof restorePackage === 'function') {
    consumed.forEach((segments, id) => restorePackage(id, segments));
    consumed.clear?.();
  }

  const messages = kept.map((group, i) => {
    const segments = [];
    // 引用只挂第一条：一条回复引一次就够，后面几条再引是同一件事重复三遍。
    if (quoted && i === 0 && !group[0].packageId) segments.push({ type: 'reply', data: { id: String(quote) } });
    // 组内相邻原子之间插**恰好一个空格**（aigf 同款）：两个 text 段直接相邻会被渲染端黏成一坨，
    // @ 后面不接空格也会跟文字粘在一起。头尾不插（首尾没有分隔的必要）。
    for (const [j, atom] of group.entries()) {
      if (j > 0) segments.push(SPACE_SEG);
      segments.push(...segmentsOf(atom));
    }
    const body = group
      .filter((a) => a.kind === 'text')
      .map((a) => a.text)
      .join(' ');
    // 表情包的 id 单独带出来（`m26901`）：图片段里只剩本地路径，memeId 到不了出站那一层，
    // 而"我发的是哪个表情包"正是下一轮要看得见的东西。
    const memeIds = group.filter((a) => a.kind === 'image' && a.memeId).map((a) => String(a.memeId));
    const { kind, packageId, speech } = group[0];
    return { segments, text: body, kind, ...(memeIds.length ? { memeIds } : {}),
      ...(packageId ? { packageId } : {}), ...(speech ? { speech } : {}) };
  });

  return {
    messages,
    dropped,
    mergedText,
    skipped,
    usedParts,
    maxText: textCap === Infinity ? 0 : textCap,
    maxImages: imageCap === Infinity ? 0 : imageCap,
    text: messages.map((m) => m.text).filter(Boolean).join(' '),
    images: kept.flatMap((g) => g.filter((a) => a.kind === 'image').map((a) => ({ file: a.file, id: a.memeId ?? null }))),
    memes: kept.flatMap((g) => g.filter((a) => a.kind === 'image' && a.memeId).map((a) => ({ id: a.memeId, file: a.file }))),
  };
}

/** 段的规范化：容错一点，但解不出来的**说出来**（`skipped`），不静默丢。 */
function normalizeParts(parts, skipped, resolvePackage, consumed = null, deferSpeech = false) {
  const out = [];
  for (const raw of Array.isArray(parts) ? parts : []) {
    if (raw === null || raw === undefined) continue;
    if (typeof raw === 'string') {
      pushText(out, raw);
      continue;
    }
    const type = String(raw?.type ?? 'text').toLowerCase();
    if (type === 'break' || type === 'message' || type === 'new' || type === 'gap') {
      out.push({ kind: 'break' });
    } else if (type === 'package') {
      /**
       * 跨会话转达的包（`lib/cross/packages.js`）：模型只拿得到一个短 id，段内容在枢纽手里。
       * 这是刻意留的唯一一条"透传"入口——小程序卡、合并转发都是整段原样的东西，
       * 让模型能自己构造就等于给了它伪造卡片的能力。包取不到就说出来，不静默丢。
       */
      const id = String(raw?.id ?? raw?.package ?? raw?.package_id ?? '').trim();
      const segments = id && typeof resolvePackage === 'function' ? resolvePackage(id) : null;
      if (!Array.isArray(segments) || !segments.length) {
        skipped.push(`包「${id || '（没给 id）'}」不存在或已过期（包只能用一次，30 分钟内有效）`);
      } else {
        // 包已经被抽走了：记下来，万一整次一条也没排上，调用方要把它原封放回去。
        consumed?.set?.(id, segments);
        out.push({ kind: 'raw', segments, packageId: id });
      }
    } else if (type === 'image' || type === 'meme' || type === 'photo') {
      // `{"type":"meme","id":"m3"}` 是 aigf 的写法：id 本身就是图片来源。
      const id = raw?.meme_id ?? raw?.memeId ?? (type === 'meme' ? raw?.id : null);
      const file = fileOf(raw?.source ?? raw?.file ?? raw?.url ?? raw?.path ?? raw?.image ?? raw?.id ?? '');
      if (!file) skipped.push(`图片段没有可用的来源：${JSON.stringify(raw).slice(0, 80)}`);
      else out.push({ kind: 'image', file: String(file), memeId: id ? String(id) : null, source: raw });
    } else if (type === 'tts' || type === 'speech' || type === 'say') {
      // 这里只预留语音的位置。发送时才能确定预算、取消状态和前一条的结果。
      if (deferSpeech) out.push({ kind: 'record', speech: raw });
      else skipped.push('语音段没有被合成（调用方漏了 resolvePartsSpeech？）');
    } else if (type === 'record' || type === 'voice' || type === 'audio' || type === 'ptt') {
      /**
       * 语音段（`m28823`）：OneBot 里没有"发语音"这个 action，语音是消息里的 `record` 段——
       * 所以这里产出的仍然是**一次 `send_msg`**，只是段类型不同。
       * 支持的编码由实现端决定；失败时由发送层给出排查提示。
       */
      const file = fileOf(
        raw?.source ?? raw?.file ?? raw?.url ?? raw?.path ?? raw?.record ?? raw?.voice ?? raw?.audio ?? raw?.content ?? '',
      );
      if (!file) skipped.push(`语音段没有可用的来源：${JSON.stringify(raw).slice(0, 80)}`);
      else out.push({ kind: 'record', file: String(file), source: raw });
    } else if (type === 'at') {
      const qq = atTargetOf(raw);
      if (qq) out.push({ kind: 'at', qq });
      else skipped.push(`@ 段认不出账号（OneBot 的 at 只能带 QQ 号，不能带昵称）：${JSON.stringify(raw).slice(0, 80)}`);
    } else {
      const body = String(raw?.content ?? raw?.text ?? '');
      // text 段内部也允许空行拆条（模型顺手写了多段，不必逼它用 break）。
      if (body.trim()) pushText(out, body);
      // 没写 type 的当 text 处理（schema 里不能写 `required`，见 REPLY_PART_ITEM）；
      // 写了别的类型又什么都没带的，要说出来，不能悄悄吞掉。
      else if (type && type !== 'text') skipped.push(`认不出的段类型「${type}」，也没带文字：${JSON.stringify(raw).slice(0, 80)}`);
    }
  }
  return out;
}

/** `at` 只认得 QQ 号（昵称发不出去，OneBot 的 at 段要 `qq`）。 */
function atTargetOf(raw) {
  const v = String(raw?.target ?? raw?.qq ?? raw?.user_id ?? raw?.name ?? '').trim();
  return /^-?\d+$/.test(v) ? v : null;
}

const SPACE_SEG = { type: 'text', data: { text: ' ' } };

function segmentsOf(atom) {
  if (atom.kind === 'raw') return atom.segments;
  if (atom.speech) return [];
  if (atom.kind === 'image') return [{ type: 'image', data: { file: atom.file } }];
  if (atom.kind === 'record') return [{ type: 'record', data: { file: atom.file } }];
  if (atom.kind === 'at') return [{ type: 'at', data: { qq: atom.qq } }];
  return [{ type: 'text', data: { text: atom.text } }];
}

function fileOf(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (v.file) return String(v.file);
  if (v.url) return String(v.url);
  if (v.path) return String(v.path);
  if (v.base64) return `base64://${v.base64}`;
  return '';
}

/**
 * 空行分段：`"a\n\nb"` → `['a','b']`；单换行留着（一条消息里的正常折行）。
 *
 * **CRLF 也要认**：Windows 那边来的文本（模型自己写的、或者从文件里抄的）空行是
 * `\r\n\r\n`，老的 `/[ \t]*\n/` 匹配不到中间的 `\r`，整段就不分段了——表现是
 * "让它分两条发，结果全挤在一条里"。按行尾统一收掉 `\r` 更省事。
 */
function splitBlankLines(value) {
  const body = String(value ?? '').replace(/\r\n/g, '\n');
  if (!body.trim()) return [];
  return body
    .split(/\n[ \t]*\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 文本 → 原子（**段间插 break**）。
 *
 * 这一步是"空行能断条"的全部实现：拆出来的段如果不插 break，按"连续文字合成一条"的规则
 * 又会被合回一条，等于空行没用。
 */
function pushText(atoms, value) {
  const chunks = splitBlankLines(value);
  for (const [i, chunk] of chunks.entries()) {
    if (i > 0) atoms.push({ kind: 'break' });
    atoms.push({ kind: 'text', text: chunk });
  }
}

/**
 * 段构造：只做协议层的事（CQ 段数组），不做拟人化判断。**单条消息**的快捷路径。
 *
 * `memes` 里的每一项是**已经解析好本地文件**的 `{id, file}`（由 `MemeStore.pathOf` 给路径）。
 * 这里刻意不产 `{type:'meme'}`：OneBot v11 没有这个段，实现端只认 `image`——
 * 表情包在协议上就是一张图，本地库只是"挑哪张"的选片台。
 */
/**
 * 协议形段（`{type:'text', data:{text}}`）→ 工具形 parts（`{type:'text', text}`）。
 *
 * 两者长得很像但字段位置不同，混用是"**看起来发了，其实 text 丢了**"的经典来源：
 * `capture({parts: previous.segments})` 以前就是这么写的——`normalizeParts` 认不出
 * `data.text`，于是把整条消息变成一个既没文字也没图的空壳。
 * 只转得回"文字 / 图片 / @ / 语音"这几种；`node`/`json` 这类合并转发段与包段返回 null，
 * 由调用方决定怎么办（当前是：放弃重新排队并说明原因，不假装成功）。
 */
export function partsFromSegments(segments) {
  const out = [];
  for (const seg of Array.isArray(segments) ? segments : []) {
    const type = String(seg?.type ?? '');
    const data = seg?.data ?? {};
    if (type === 'text') out.push({ type: 'text', text: String(data.text ?? '') });
    else if (type === 'image') out.push({ type: 'image', file: String(data.file ?? ''), url: data.url ?? undefined });
    else if (type === 'record') out.push({ type: 'record', file: String(data.file ?? ''), url: data.url ?? undefined });
    else if (type === 'at') out.push({ type: 'at', qq: String(data.qq ?? '') });
    else return null;
  }
  return out;
}

export function buildSegments({ text, images = [], memes = [], quote } = {}) {
  const segs = [];
  if (quote !== undefined && quote !== null && quote !== '') segs.push({ type: 'reply', data: { id: String(quote) } });
  const body = String(text ?? '');
  if (body.trim()) segs.push({ type: 'text', data: { text: body } });
  for (const img of images ?? []) {
    if (!img) continue;
    if (typeof img === 'string') segs.push({ type: 'image', data: { file: img } });
    else if (img.file) segs.push({ type: 'image', data: { file: String(img.file) } });
    else if (img.url) segs.push({ type: 'image', data: { file: String(img.url) } });
    else if (img.base64) segs.push({ type: 'image', data: { file: `base64://${img.base64}` } });
  }
  for (const meme of memes ?? []) {
    if (!meme) continue;
    const file = typeof meme === 'string' ? meme : meme.file;
    if (file) segs.push({ type: 'image', data: { file: String(file) } });
  }
  return segs;
}

/** `group:123` / `private:456` → send_msg 的摊平参数。 */
export function parseSessionKey(sessionKey) {
  const s = String(sessionKey ?? '');
  if (s.startsWith('group:')) return { message_type: 'group', group_id: numeric(s.slice(6)) };
  if (s.startsWith('private:')) return { message_type: 'private', user_id: numeric(s.slice(8)) };
  return { message_type: null };
}

/**
 * `hub-media:<id>` 是枢纽自己的落地引用。发送前换成 blob 本地路径；解析不出来当场报错。
 */
export function resolveReplyImages(hub, rawImages, reader) {
  const out = [];
  for (const img of Array.isArray(rawImages) ? rawImages : []) {
    const ref = typeof img === 'string' ? img : String(img?.file ?? img?.url ?? '');
    if (ref.startsWith('hub-media:')) {
      const rec = reader ? reader.media(hub.media, ref) : hub?.media?.find?.(ref);
      if (!rec?.blob) {
        throw new Error(`图片引用不可用：${ref}（「已存为 hub-media:…」只对近期消息有效，过期就换一个来源）`);
      }
      out.push(typeof img === 'string' ? rec.blob : { ...img, file: rec.blob });
    } else {
      out.push(img);
    }
  }
  return out;
}

/**
 * `parts` 里的 `hub-media:<id>` 也要换成 blob 本地路径（`m25247` 真机事故）。
 *
 * 同一条 `hub-media:` 引用，走 `images` 参数就有人解析（上面的 `resolveReplyImages`），
 * 写成 `parts:[{type:'image',source:'hub-media:…'}]` 却**原样发给上游**——上游只认文件，
 * 于是 `retcode=1200 未知文件类型或路径不存在: hub-media:10fb1bcfd6e2`。而工具描述里
 * 明明把 `hub-media:<id>` 列为 `source` 的合法写法：两条入口的行为必须一致。
 *
 * 解析不出来当场报错，不能用其它段的成功掩盖图片没有发送。
 */
export function resolvePartsMedia(hub, parts, reader) {
  const list = Array.isArray(parts) ? parts : [];
  return list.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const type = String(raw.type ?? '').toLowerCase();
    const isRecord = ['record', 'voice', 'audio', 'ptt'].includes(type);
    if (!isRecord && !['image', 'photo', 'meme'].includes(type)) return raw;
    if (!isRecord && reader) {
      // 仅实际从库里解析到文件的 id 才能计数，不能靠给别的图片附一个 id 刷使用量。
      raw = { ...raw };
      delete raw.meme_id;
      delete raw.memeId;
      if (type === 'meme') raw.type = 'image';
    }
    // 模型可能把引用写在 `source` / `file` / `url` / `path` / `image` / `id` 任一处——只替换
    // **它实际写的那一个**，别的键原样留着（多塞一个字段只会让回执更难读）。
    // `id` 也在列表里：`normalizeParts` 本就把 `raw.id` 当图片来源之一，这里漏掉它，
    // `{type:'image',id:'hub-media:…'}` 就会一路原样发到上游（同一个 retcode 1200）。
    // 表情包段的 `id`（如 `m3`）不以 `hub-media:` 开头，不会被误碰。
    // 语音段（`m28823`）的 `record` / `voice` / `audio` 三个别名也认——同一条 `hub-media:`
    // 引用，写成语音段和写成图片段必须一样能解析，否则又是"同一件事两条入口两种行为"。
    const keys = isRecord
      ? ['source', 'file', 'url', 'path', 'record', 'voice', 'audio', 'content']
      : ['source', 'file', 'url', 'path', 'image', 'id'];
    const key = keys.find((k) => typeof raw[k] === 'string' && raw[k].startsWith('hub-media:'));
    if (!key) {
      /**
       * 表情包 id（`{"type":"image","source":"m3"}` / `{"type":"meme","id":"m3"}`）：
       * 工具描述里把「表情包 id」列为 `source` 的合法写法，但以前**只有 `args.memes` 那条路**
       * 会去查表情库（`resolveMemesForSend`），走 `parts` 的这条直接把 `m3` 当文件名发给上游，
       * 回 `retcode=1200 未知文件类型或路径不存在: m3`，模型只能干瞪眼。
       *
       * 判据：值是个"裸 token"（没有 `/`、`:`、`.`，也不以 `base64://` 开头）才当 id 猜；
       * 猜不到就原样返回，让上游自己报错——比在这里瞎改一个路径安全。
       */
      const first = keys.find(k => raw[k] != null);
      const v = raw[first];
      const bare = !isRecord && typeof v === 'string' && v && !/[/:\\.]/.test(v) && !v.startsWith('base64') ? first : null;
      if (bare && hub?.config?.memes?.engine !== 'plugin' && typeof hub?.memes?.get === 'function') {
        const id = raw[bare];
        const item = hub.memes.get(id);
        const file = item ? hub.memes.pathOf?.(id) : null;
        if (file) {
          return { ...raw, [bare]: file, meme_id: id };
        }
      }
      if (reader && bare && (type === 'meme' || /^m\d+$/i.test(v))) throw new Error(`表情包 id 不存在或文件不可用：${v}`);
      return raw;
    }
    const ref = raw[key];
    const rec = reader ? reader.media(hub.media, ref) : hub?.media?.find?.(ref);
    if (!rec?.blob) {
      throw new Error(
        `${isRecord ? '语音' : '图片'}引用不可用：${ref}（「已存为 hub-media:…」只对近期消息有效，过期就换一个来源）`,
      );
    }
    return { ...raw, [key]: rec.blob };
  });
}

/**
 * `parts` 里的 `{"type":"tts","text":"…"}` → 合成语音 → 换成普通的 `record` 段（`m29000`）。
 *
 * `composeReply` 先同步规划条数，发送层逐条调用本函数。合成失败写进 `notes`，
 * 由发送层停止本批并报告原因；不会提前请求后续语音。
 *
 * @returns {Promise<{parts:Array, notes:string[]}>}
 */
export async function resolvePartsSpeech(hub, parts) {
  const list = Array.isArray(parts) ? parts : [];
  const notes = [];
  const tts = hub?.tts ?? null;
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      out.push(raw);
      continue;
    }
    const type = String(raw.type ?? '').toLowerCase();
    if (!['tts', 'speech', 'say'].includes(type)) {
      out.push(raw);
      continue;
    }
    const text = String(raw.text ?? raw.content ?? raw.input ?? '').trim();
    if (!text) {
      notes.push('语音段没有要给的内容（`text` 是空的）');
      continue;
    }
    // 两个条件都看：`hub.tts` 可能是个空壳（未装配），关掉时也不该真去打上游。
    if (!tts || typeof tts.synth !== 'function' || tts.enabled === false) {
      notes.push('语音段没合成：语音合成没开启（tts.enabled）');
      continue;
    }
    const got = await tts.synth({
      text,
      voice: raw.voice ?? raw.speaker ?? '',
      speed: raw.speed ?? null,
      refAudio: raw.ref_audio ?? raw.refAudio ?? undefined,
      refText: raw.ref_text ?? raw.refText ?? undefined,
    });
    if (!got.ok) {
      notes.push(`语音没合成出来（这句没发）：${got.error}`);
      continue;
    }
    // 换成一个模型平时就在用的形状：`{type:'record', source:<本地文件>}`。
    // 只留这几个键——原来的 `text` / `voice` 已经用掉了，带着走只会让回执更长。
    out.push({ type: 'record', source: got.path, tts: true });
  }
  return { parts: out, notes };
}

const numeric = (v) => (/^-?\d+$/.test(String(v)) ? Number(v) : v);

export function buildSendParams({ segments, sessionKey, messageType, groupId, userId } = {}) {
  const fromKey = parseSessionKey(sessionKey);
  const list = segments ?? [];
  /**
   * 合并转发（`m25983`）：消息段里出现 `node` 就换动作。
   * `send_msg` 认不得 `node` 段——那会让整条消息发不出去，而且报错说不清原因；
   * OneBot v11 里合并转发有自己的动作（`send_group_forward_msg` / `send_private_forward_msg`），
   * `messages` 就是 node 数组。这一步放在这里，是因为它是**唯一**把 plan 变成 action 的地方。
   */
  if (list.some((seg) => String(seg?.type ?? '').toLowerCase() === 'node')) {
    const type = messageType ?? fromKey.message_type;
    const params = { messages: list };
    if (type === 'group') {
      params.group_id = groupId ?? fromKey.group_id;
      return { action: 'send_group_forward_msg', params };
    }
    params.user_id = userId ?? fromKey.user_id;
    return { action: 'send_private_forward_msg', params };
  }
  const params = {
    message_type: messageType ?? fromKey.message_type,
    message: list,
  };
  if (params.message_type === 'group') params.group_id = groupId ?? fromKey.group_id;
  if (params.message_type === 'private') params.user_id = userId ?? fromKey.user_id;
  params.auto_escape = false;
  return { action: 'send_msg', params };
}

/** 给"唤醒通知"用的一句话摘要：让模型知道自己为什么被叫醒。 */
export function describeReply(candidate) {
  if (!candidate) return '（未回复）';
  const messages = Array.isArray(candidate.messages) && candidate.messages.length ? candidate.messages : null;
  const text = String(candidate.text ?? '').replace(/\s+/g, ' ').trim();
  const extra = [];
  if (candidate.images?.length) extra.push(`${candidate.images.length} 张图`);
  if (candidate.memes?.length) extra.push(`${candidate.memes.length} 张表情`);
  if (candidate.quote) extra.push('带引用');
  if (messages && messages.length > 1) extra.push(`共 ${messages.length} 条`);
  const short = text.length > 40 ? `${text.slice(0, 40)}…` : text;
  return [short || '（仅图片）', extra.length ? `[${extra.join('/')}]` : ''].filter(Boolean).join(' ');
}

/**
 * 超出上限/解不出来的段，要**说出来**（§26 的老规矩）：模型必须知道少发了什么，
 * 否则它会以为整段都说出去了（照 `memes.maxSend` 的回执口径）。
 */
export function describePlanIssues(plan) {
  const notes = [];
  if (plan?.dropped?.text) notes.push(`另有 ${plan.dropped.text} 条文字超出上限（${plan.maxText}）未发`);
  else if (plan?.mergedText) notes.push(`多出的 ${plan.mergedText} 段文字并进了最后一条（单次最多 ${plan.maxText} 条）`);
  if (plan?.dropped?.images) notes.push(`另有 ${plan.dropped.images} 张图超出上限未发`);
  if (plan?.dropped?.records) notes.push(`另有 ${plan.dropped.records} 条语音超出上限，未合成或发送`);
  for (const s of plan?.skipped ?? []) notes.push(s);
  return notes;
}

/**
 * `parts` 的元素 schema。
 *
 * **不许写 `required`**：宿主的工具 schema DSL（`@deepseek-ai/dsh-tools` 的
 * `assertAuthorKeys`）只在**对象属性节点**上认 `required`，数组 `items` 里写了就会
 * `JsonSchemaError: unsupported JSON schema: parameters.parts.items.required …`，
 * 而那是在 `defineTool` 里抛的——**整个插件 apply 直接挂掉**（真机：设置页一直转圈、
 * 上下游都没连、插件行挂红标）。所以必填性靠说明文字和运行时的容错，不靠 schema。
 * **`additionalProperties` 必须显式写**：宿主的对象节点少这个键直接 `authorError`
 * （`must be explicitly true or false`）。这两条都写进 `test/stubs/dsh-tools.mjs` 了，
 * 本地 `load-check` 就能拦住（真机事故：2026-10-09）。
 */
export const REPLY_PART_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { type: 'string', description: 'text / image / record / tts / at / break / package。**必填**，不写当 text 处理。' },
    content: { type: 'string', description: 'type=text 时的文字。' },
    text: { type: 'string', description: 'type=tts 时要**读出来**的内容（合成语音用）；语音段不需要你自己提供音频文件。' },
    voice: { type: 'string', description: 'type=tts 时临时换一个音色（不填就用配置里那个；配置也没填就不带这个字段）。' },
    speed: { type: 'number', description: 'type=tts 时的语速倍率（1 = 原速）。' },
    ref_audio: { type: 'string', description: 'type=tts 时临时指定参考音频（URL / 本地路径 / base64://），用于"照这个声音读"。不填就用配置里那个；`tts.shape=chat` 时忽略（那套形状没有公认的克隆字段）。' },
    ref_text: { type: 'string', description: 'type=tts 且给了参考音频时，那段音频对应的文本。' },
    source: {
      type: 'string',
      description:
        'type=image / record 时的来源：http(s) URL、本地路径、base64://、`hub-media:<id>`，或表情包 id（m3）。' +
        '语音（record）实现端多半只吃 silk/amr，mp3 常常发不出去——发失败会回 retcode，别猜。',
    },
    target: { type: 'string', description: 'type=at 时的 **QQ 号**（协议只认数字，昵称发不出去）；它会跟相邻文字发在同一条消息里，不会单独成条。' },
    id: { type: 'string', description: 'type=package 时的包 id（`pkg_xxxx`）。包来自「会话间的转达」，只能用一次、30 分钟内有效；编一个不存在的 id 会被告知，不会静默丢掉。' },
  },
};

/** 工具参数表（DSH `tools.register` 的扁平 `{name:{type,description}}` 形态）。 */
export const REPLY_TOOL_PARAMS = {
  text: {
    type: 'string',
    description:
      '要发送的文本内容。**中间的空行会分成多条消息**（一句一段，别用空行做段内排版）；留空则只发图片。',
  },
  parts: {
    type: 'array',
    description:
      '精细控制一条回复怎么拆成多条消息（给了它就以它为准，`text`/`images`/`memes` 被忽略）。' +
      '元素是段：{"type":"text","content":"…"} / {"type":"image","source":"URL|本地路径|hub-media:xx|m3"} / ' +
      '{"type":"record","source":"本地路径|URL|hub-media:xx"}（语音，独立成一条，实现端多半只吃 silk/amr） / ' +
      '{"type":"tts","text":"要读出来的话"}（**当场合成语音**再发，不需要你自己准备音频文件；可带 voice/speed/ref_audio） / ' +
      '{"type":"at","target":"QQ号"} / {"type":"break"}（强制断成两条消息）/ ' +
      '{"type":"package","id":"pkg_xxxx"}（把「会话间的转达」递来的东西一起发出去，包只能用一次）。' +
      '拆条规则：**每张图、每条语音各自独立成一条消息**，文字与 @ 各自聚成一条（@ 不会单独成条）。',
    items: REPLY_PART_ITEM,
  },
  images: {
    type: 'array',
    description: '要发送的图片，元素为 http(s) URL、本地路径或 base64 字符串。**每张图各发一条消息**。',
    items: { type: 'string' },
  },
  memes: {
    type: 'array',
    description:
      '要发送的表情包 id（形如 m3）。**只能用上下文里列出的 id**，编造的 id 会被丢掉；' +
      '不确定就先看清单，清单里没有就别发表情。每张表情各发一条消息。',
    items: { type: 'string' },
  },
  quote_message_id: { type: 'string', description: '可选。要引用的消息 message_id（只挂第一条消息）；不确定就不要传。' },
};
