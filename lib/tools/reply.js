/** `onebot_reply`：会话内串行执行，每次只返回当前批的发送结果。 */

import { TEXT_OUTPUT } from './shared.js';
import { REPLY_TOOL_PARAMS, composeReply, describePlanIssues, isExplicitReplySilence, resolvePartsMedia, resolveReplyImages } from '../reply.js';
import { defineTool } from './define.js';
import { readerFor } from '../read-scope.js';

export function resolveMemesForSend(hub, ids, log = () => {}) {
  const out = [];
  // plugin 模式下自带库整个下线（`m73315`）：这里不再解析 id，让调用方按"找不到"回执，
  // 而不是默默发一张来自旧库的图。
  if (hub?.config?.memes?.engine === 'plugin') {
    if (Array.isArray(ids) && ids.length) log('memes.engine=plugin：自带库已下线，reply 的 memes 参数不生效');
    return out;
  }
  // 两种写法都由 composeReply 统一限量，解析路径不计为使用。
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = String(raw ?? '').trim();
    if (!id) continue;
    const item = hub?.memes?.get?.(id);
    if (!item) {
      log(`表情包 id 不存在，已忽略：${id}`);
      continue;
    }
    const file = hub.memes.pathOf(id);
    if (!file) {
      log(`表情包没有本地文件，已忽略：${id}`);
      continue;
    }
    out.push({ id: item.id, file });
  }
  return out;
}

/** 两个注册入口只在旧版目标参数上有区别，投递和回执共用同一实现。 */
export function makeReplyTool(reply, hub, log, { deliverNow, isCurrent = () => true, turnOf = () => undefined, direct = false, sessionKey } = {}) {
  let tail = Promise.resolve();
  return defineTool({
    name: 'onebot_reply',
    description:
      '**唯一的发言出口**：立即发送到当前会话，等本次上游回执再返回。一轮允许多次调用，每次都是新消息。' +
      '一批可拆多条，遇到失败或未确认即停。sent 只算上游已确认的条数，sentMessageIds 可用于撤回。' +
      '未确认不代表没发出去，不要盲目重发。普通回复文本只是内部草稿。',
    parameters: {
      ...REPLY_TOOL_PARAMS,
      ...(direct ? {
        message_type: { type: 'string', description: '当前会话类型：group 或 private。' },
        group_id: { type: 'string', description: '只能填当前群号。' },
        user_id: { type: 'string', description: '只能填当前私聊对象。' },
      } : {}),
    },
    output: TEXT_OUTPUT,
    execute(args = {}, exec) {
      const turn = turnOf();
      const next = tail.then(() => run(args, turn, exec?.signal));
      tail = next.catch(() => {});
      return next;
    },
  });

  async function run(args, turn, signal) {
    const assertCurrent = () => {
      if (!isCurrent() || turn !== turnOf() || signal?.aborted) throw new Error('会话已清理或回合已结束，未发送回复');
    };
    assertCurrent();
    reply.toolCalled = true;
    if (args.cancel_pending === true || isExplicitReplySilence(args)) {
      return JSON.stringify({ head: args.cancel_pending ? '没有待发回复，已发送的也不会撤回。' : '沉默占位，没有发送。',
        status: 'skipped', queued: false, sent: 0, total: 0, sentMessageIds: [], messages: [], notes: [] });
    }
    if ((direct && !sessionKey) || (args.message_type && !sessionKey?.startsWith(`${args.message_type}:`)) ||
        (args.group_id != null && sessionKey !== `group:${String(args.group_id).trim()}`) ||
        (args.user_id != null && sessionKey !== `private:${String(args.user_id).trim()}`)) {
      throw new Error(`不能跨会话发言：这个工具只发当前会话（${sessionKey || '未绑定'}）。`);
    }
    if (typeof deliverNow !== 'function') throw new Error('没有可用的上游发送通道，未发送回复');
    const reader = readerFor(sessionKey, hub.config);
    if ([args.images, args.parts].some(list => Array.isArray(list) && list.some(x =>
      (typeof x === 'string' ? [x] : Object.values(x ?? {})).some(v => typeof v === 'string' && v.startsWith('hub-media:'))))) {
      await hub.media?.ensureIndex?.();
      assertCurrent();
    }
    const useParts = Array.isArray(args.parts) && args.parts.length > 0;
    const images = useParts ? [] : resolveReplyImages(hub, args.images, reader);
    // 修2（\`m25247\`）：\`parts\` 里的 \`hub-media:…\` 同样要落成 blob 本地路径，
    // 否则上游只收到一个自己认不得的字符串（retcode 1200）。解析不出来当场抛。
    const parts = resolvePartsMedia(hub, args.parts, reader);
    // 这次真被抽走的包（id -> 段）：万一最后一条也排不上，要原封放回去。
    const consumedPackages = new Map();
    const memes = useParts ? [] : resolveMemesForSend(hub, args.memes, log);
    const missing = (!useParts && Array.isArray(args.memes) ? args.memes : []).filter(
      (id) => !memes.some((m) => m.id === String(id ?? '').trim()),
    );
    if (!String(args.text ?? '').trim() && !images.length && !memes.length && !(Array.isArray(args.parts) && args.parts.length)) {
      throw new Error(
        missing.length
          ? `这些表情包 id 不存在：${missing.join('、')}；请改用上下文清单里的 id`
          : 'onebot_reply 需要 text、parts、images 或 memes',
      );
    }
    const candidate = reply.prepare({
      text: args.text,
      parts,
      images,
      memes,
      quote: args.quote_message_id,
      deferSpeech: true,
      maxMemes: Math.max(1, Number(hub?.config?.memes?.maxSend) || 3),
      // 「会话间的转达」的包在这里展开（`m25983`）：模型只给 id，段内容在枢纽手里。
      // 取走即消耗——同一个包不能被发两次。
      resolvePackage: (id) => hub.cross?.takePackage?.(id, sessionKey) ?? null,
      // 包是**单次使用**的：拿到就算消耗掉了。若最后一条也没排上（比如正文空、图片坏了），
      // 那个包就白扣了——模型会发现“包不存在或已过期”，而真相是它自己刚刚用掉了。
      // `composeReply` 发现一条也排不上时会把 `consumed` 里的包原封放回去。
      restorePackage: (id, segments) => hub.cross?.restorePackage?.(id, segments, sessionKey) === true,
      // 哪些包真正被取走了——只有它们需要还。
      // 传进去的引用必须和上一步读包时用的是**同一张**表（否则包被取走了、账上却是空的，还不了）。
      consumed: consumedPackages,
    });
    if (!candidate) {
      // 什么都没排上：把"为什么"说清楚（编造的 id、解不出的 @ 段…），别让它以为发出去了。
      // 诊断这一路只**看**不取：真取走会把包用掉，而这里只是想知道"为什么没排上"。
      // 手里那些被抽走的包已经在 `composeReply` 尾部原封放回去了。
      const plan = composeReply({
        text: args.text,
        parts,
        images,
        memes,
        resolvePackage: (id) => hub.cross?.packages?.peek?.(id, sessionKey)?.segments ?? null,
      });
      const why = [...describePlanIssues(plan), ...(missing.length ? [`这些表情包 id 不存在：${missing.join('、')}`] : [])];
      throw new Error(why.length ? why.join('；') : 'onebot_reply 排出的内容全是空的，已忽略。');
    }
    let r;
    try { r = await deliverNow(candidate, { inline: true, turn, signal }); }
    finally { candidate.restoreUnsent?.(); }
    if (!isCurrent()) throw new Error('会话已清理，无法确认本次发送结果，不要重发');
    const notes = describePlanIssues({ ...candidate, ...candidate.limits });
    if (missing.length) notes.push(`这些表情包 id 不存在，没有发送：${missing.join('、')}`);
    const messages = (r?.results ?? []).map(({ index, kind, status, retcode, messageId, messageIds, partial, note }) => {
      if (note) notes.push(`第 ${index} 条：${note}`);
      return { index, kind, status, retcode, messageId, messageIds, partial };
    });
    const sentMessageIds = messages.flatMap(m => m.messageIds ?? (m.status === 'ok' && m.messageId ? [m.messageId] : []));
    const sent = sentMessageIds.length;
    const total = candidate.messages.length;
    const ok = r?.status === 'ok' && messages.length === total && messages.every(m => m.status === 'ok' && m.messageId);
    const status = ok ? 'ok' : !r || r.status === 'failed' ? 'failed' : 'unconfirmed';
    const at = r?.failedAt ?? sent + 1;
    const reason = r?.note || (!r ? '只读或会话失效，未投递' : '未收到完整的上游回执');
    const head = ok ? `上游确认发送成功（${sent === total ? `${sent}/${total} 条` : `${total} 个发送单元，共 ${sent} 条`}）。${notes.length ? '部分内容有调整或未发送，详见 notes。' : ''}`
      : `第 ${at}/${total} 条${status === 'failed' ? '发送失败' : '发送结果未确认'}：${reason}。` +
        `已确认 ${sent} 条，后续 ${total - at} 条未发送。` + (status === 'unconfirmed' ? '可能已经发出，不要重发。' : '');
    return JSON.stringify({ head, ok, status, queued: false, sent, total, sentMessageIds, messages,
      retcode: r?.retcode ?? null, ...(!ok ? { stopped: head, failure: { index: at, status, message: reason, rest: total - at } } : {}), notes });
  }
}
