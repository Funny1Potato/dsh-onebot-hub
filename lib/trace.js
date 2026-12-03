/**
 * 防环与去重（§8）。
 *
 * 四道闸门，顺序执行：
 *  1. **来源闸**：事件带着本 hub 铸造的 `dsh_trace` 又回来 → 直接丢弃（bridge/fabric 场景必打环）。
 *  2. **跳数闸**：`hop` 超过上限 → 丢弃（跨多个枢纽时兜底）。
 *  3. **重传闸**：同一链路、同一会话、同一发送者、同一 `message_id`、同一内容 → 重复帧，丢弃。
 *  4. **自送闸**：同一会话的已登记出站消息号 → 回声，丢弃；上游未返回号时只比对自己的同文发言。
 *
 * 群友同文不是回声；即使撞上出站内容，也不能仅凭文字去重。
 */

import { messageToText, readTrace, sessionKey, segmentsOf } from './protocol.js';

export const DEFAULT_HUB_ID = 'dsh-onebot-hub';

/**
 * 私聊归到对方：出站记录用 `target_id`，上游可能把对方放在 `user_id`。
 * 这个函数只定会话，不用来辨认发言人。
 */
function peerOf(event) {
  if (event?.post_type !== 'message') return String(event?.user_id ?? '?');
  if (event.message_type !== 'private') return String(event?.group_id ?? '?');
  const self = String(event?.self_id ?? '');
  const target = event?.target_id;
  if (target != null && String(target) !== '' && String(target) !== self) return String(target);
  if (String(event?.user_id ?? '') === self) return String(event?.group_id ?? self);
  return String(event?.user_id ?? event?.group_id ?? '?');
}

/** 内容键里的会话部分，同样按「对方」算。 */
function peerSession(event) {
  if (event?.post_type !== 'message') return sessionKey(event);
  const kind = event.message_type === 'private' ? 'private' : 'group';
  return `${kind}:${peerOf(event)}`;
}

export class LoopGuard {
  #seen = new Map();
  #sent = new Map();
  #windowMs;
  #maxHop;
  #maxEntries;
  #selfOrigin;
  #stats = { droppedOrigin: 0, droppedHop: 0, droppedDuplicate: 0, droppedSent: 0, allowed: 0 };

  constructor({ windowMs = 3000, maxHop = 3, maxEntries = 512, selfOrigin = DEFAULT_HUB_ID } = {}) {
    // 来源闸只认**本枢纽自己**铸的 id。两个枢纽互桥时它们各自的 origin 不同，
    // 对方的帧必须放行（否则跳数闸永远轮不到，环形也只能靠"对方先崩"来结束）。
    this.#selfOrigin = String(selfOrigin ?? '').trim() || DEFAULT_HUB_ID;
    this.#windowMs = windowMs;
    this.#maxHop = maxHop;
    this.#maxEntries = maxEntries;
  }

  get stats() {
    return { ...this.#stats };
  }

  /** 铸造本 hub 的 trace 标记。 */
  static stamp({ hop = 0, linkId = null, origin = DEFAULT_HUB_ID, extra = null } = {}) {
    return {
      origin,
      hop,
      link: linkId,
      at: Date.now(),
      ...(extra ? { extra } : {}),
    };
  }

  /**
   * @param {{linkId:string, direction:'upstream'|'downstream', event:object}} input
   * @returns {{action:'allow'|'drop', reason?:string, trace:object|null}}
   */
  check({ linkId, direction, event }) {
    const trace = readTrace(event);

    if (trace && trace.origin === this.#selfOrigin) {
      this.#stats.droppedOrigin += 1;
      return { action: 'drop', reason: `loop:origin(hop=${trace.hop ?? '?'})`, trace };
    }
    if (trace && Number(trace.hop) >= this.#maxHop) {
      this.#stats.droppedHop += 1;
      return { action: 'drop', reason: `loop:hop(${trace.hop})`, trace };
    }

    const now = Date.now();

    const dupKey = this.#duplicateKey(linkId, direction, event);
    if (dupKey) {
      const prev = this.#seen.get(dupKey);
      if (prev !== undefined && now - prev < this.#windowMs) {
        this.#stats.droppedDuplicate += 1;
        return { action: 'drop', reason: 'echo:duplicate', trace };
      }
      this.#seen.set(dupKey, now);
    }

    if (direction === 'upstream' && this.#sentKeys(linkId, event).some((key) => {
      const prev = this.#sent.get(key);
      return prev !== undefined && now - prev < this.#windowMs;
    })) {
      this.#stats.droppedSent += 1;
      return { action: 'drop', reason: 'echo:sent', trace };
    }

    this.#prune(now);
    this.#stats.allowed += 1;
    return { action: 'allow', trace };
  }

  /**
   * 登记一条 hub 自己发出的消息，供自送闸比对。
   * @param {{linkId:string, event:object}} input
   */
  noteSent({ linkId, event }) {
    const [key] = this.#sentKeys(linkId, event);
    if (key) this.#sent.set(key, Date.now());
  }

  #duplicateKey(linkId, direction, event) {
    if (event?.post_type !== 'message') return null;
    const text = messageToText(segmentsOf(event));
    const id = String(event.message_id ?? '');
    if (!id) return null;
    return JSON.stringify([linkId, direction, peerSession(event), String(event.user_id ?? event.sender?.user_id ?? ''), id, text]);
  }

  /** 有原消息号时按会话和编号比对；没拿到出站编号时，同文只可用来确认自己的回声。 */
  #sentKeys(linkId, event) {
    if (event?.post_type !== 'message') return [];
    const scope = peerSession(event);
    const id = String(event.message_id ?? '');
    const keys = id ? [JSON.stringify([linkId, scope, 'id', id])] : [];
    const self = String(event.self_id ?? '');
    const actor = String(event.user_id ?? event.sender?.user_id ?? '');
    if (self && actor === self) {
      const text = messageToText(segmentsOf(event));
      if (text) keys.push(JSON.stringify([linkId, scope, 'self', self, text]));
    }
    return keys;
  }

  #prune(now) {
    if (this.#seen.size <= this.#maxEntries && this.#sent.size <= this.#maxEntries) return;
    for (const [k, ts] of this.#seen) {
      if (now - ts >= this.#windowMs) this.#seen.delete(k);
    }
    for (const [k, ts] of this.#sent) {
      if (now - ts >= this.#windowMs) this.#sent.delete(k);
    }
  }
}
