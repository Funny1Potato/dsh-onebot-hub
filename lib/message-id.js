import { mapReplyIds } from './protocol.js';

/** 把 OneBot 下游必须是整数的消息号与上游原编号互相转换。 */
export class MessageIdMap {
  #numToRaw = new Map();
  #rawToNum = new Map();
  #seq;
  #limit;

  constructor({ limit = 5000, base = 600_000_000 } = {}) {
    this.#limit = limit > 0 ? limit : 5000;
    this.#seq = base;
  }

  get size() { return this.#numToRaw.size; }

  /** 数字默认透传，但已占用的号码不能交给另一条消息。fresh 不区分原号的类型。 */
  toDownstream(raw, { fresh = false, available = () => true } = {}) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const key = String(raw);
    if (!fresh) {
      const hit = this.#rawToNum.get(key);
      if (hit !== undefined && available(hit)) return hit;
    }
    const n = Number(key);
    let id;
    if (!fresh && Number.isSafeInteger(n) && String(n) === key &&
        (!this.#numToRaw.has(n) || String(this.#numToRaw.get(n)) === key) && available(n)) {
      id = n;
    } else {
      do { id = ++this.#seq; } while (this.#numToRaw.has(id) || available(id) === false || String(id) === key);
    }
    this.#numToRaw.set(id, raw);
    if (!fresh) this.#rawToNum.set(key, id);
    this.#evict();
    return id;
  }

  /** 原号没有改过或已不在映射表时，保留调用方带来的值。 */
  toUpstream(value) {
    const text = String(value ?? '');
    if (!/^-?\d+$/.test(text)) return value;
    const raw = this.#numToRaw.get(Number(text));
    return raw == null || String(raw) === text ? value : raw;
  }

  /** 包括 CQ 文本里的回复，以及合并转发节点里的回复。 */
  unmapParams(params, lookup = (id) => this.toUpstream(id)) {
    if (!params || typeof params !== 'object') return params;
    if (params.message_id !== undefined) params.message_id = lookup(params.message_id);
    for (const key of ['message', 'messages']) {
      if (params[key] != null) params[key] = mapReplyIds(params[key], lookup);
    }
    return params;
  }

  #evict() {
    while (this.#numToRaw.size > this.#limit) {
      const oldest = this.#numToRaw.keys().next().value;
      const raw = String(this.#numToRaw.get(oldest));
      this.#numToRaw.delete(oldest);
      if (this.#rawToNum.get(raw) === oldest) this.#rawToNum.delete(raw);
    }
  }
}
