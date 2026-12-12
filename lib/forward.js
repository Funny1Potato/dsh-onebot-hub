/** 合并转发的资源号不等于 OneBot 消息号。只索引上游信封，不展开节点。 */
import { isMessageEvent, segmentsOf } from './protocol.js';
import { canRead, readTargetOfCall, sessionKind } from './read-scope.js';

const keyOf = (value) => typeof value === 'string' || Number.isSafeInteger(value) ? String(value).trim() : '';

/** 占位符与取回工具共用同一套字段，资源号是不透明字符串（可以含 /、+、=）。 */
export function forwardId(data) {
  return keyOf(data?.id) || keyOf(data?.forward_id) || keyOf(data?.res_id) || keyOf(data?.resid);
}

// 卡片只认 QQ 多消息信封的资源字段。标题、预览、普通文本和节点内嵌的 id 都不是归属证据。
function cardId(seg) {
  const raw = seg.data?.data ?? seg.data?.string ?? seg.data?.text;
  if (seg.type === 'json') {
    let card = raw;
    if (typeof raw === 'string') {
      if (!raw.includes('com.tencent.multimsg')) return '';
      try { card = JSON.parse(raw); } catch { return ''; }
    }
    if (card?.app !== 'com.tencent.multimsg') return '';
    const detail = card.meta?.detail ?? card.meta?.detail_1;
    return keyOf(detail?.resid) || keyOf(detail?.resId) || keyOf(detail?.res_id);
  }
  if (typeof raw !== 'string') return '';
  const root = raw.match(/^\s*(?:<\?xml[^>]*>\s*)?<msg\b([^>]*)>/i)?.[1];
  if (!root) return '';
  // 逐个吃掉完整属性，不能把 brief 等属性值里提到的 m_resid 当作真实字段。
  const attrs = new Map();
  for (const [, key, double, single] of root.matchAll(/\s([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs.set(key.toLowerCase(), double ?? single);
  }
  if (attrs.get('serviceid') !== '35' && attrs.get('action') !== 'viewMultiMsg') return '';
  return keyOf(attrs.get('m_resid')).replaceAll('&amp;', '&');
}

/** 一个编号可以在多条消息、多个会话里出现，不能用最后写入的一条覆盖前面的归属。 */
export class ForwardIndex {
  #byRef = new Map();
  #entries = new WeakMap();

  add(row) {
    if (row.direction !== 'upstream-in') return;
    const event = row.payload ?? row;
    if (event.post_type ? !isMessageEvent(event) : !['group_message', 'private_message'].includes(row.kind)) return;
    if (typeof event.message === 'string' && !event.message.includes('[CQ:')) return;
    const resources = [];
    let forward = false;
    for (const seg of segmentsOf(event)) {
      if (seg?.type === 'forward') {
        forward = true;
        const id = forwardId(seg.data);
        if (id) resources.push(id);
      } else if (seg?.type === 'json' || seg?.type === 'xml') {
        const id = cardId(seg);
        if (id) resources.push(id);
      }
    }
    if ((!forward && !resources.length) || !sessionKind(row.sessionKey)) return;
    const outer = keyOf(row.refs?.message_id ?? row.payload?.message_id);
    const refs = new Set([keyOf(row.id), outer, ...resources].filter(Boolean));
    this.#entries.set(row, { refs, outer, resources });
    for (const ref of refs) {
      let rows = this.#byRef.get(ref);
      if (!rows) this.#byRef.set(ref, rows = new Set());
      rows.add(row);
    }
  }

  delete(row) {
    const entry = this.#entries.get(row);
    if (!entry) return;
    for (const ref of entry.refs) {
      const rows = this.#byRef.get(ref);
      rows.delete(row);
      if (!rows.size) this.#byRef.delete(ref);
    }
    this.#entries.delete(row);
  }

  resolve(params, { current, trusted }) {
    const refs = new Set();
    for (const key of ['id', 'file', 'message_id']) {
      const value = params?.[key];
      if (value == null || value === '') continue;
      const ref = keyOf(value);
      if (!ref) throw new Error(`get_forward_msg 的 ${key} 需要一个非空编号`);
      refs.add(ref);
    }
    if (!refs.size) throw new Error('get_forward_msg 需要合并转发 id、外层 message_id 或时间线 rawRef，给一个即可。');
    const [first] = refs;
    const direct = readTargetOfCall(params);
    const rows = this.#byRef.get(first);
    // 和普通读取一样，未知归属交给调用方的白名单闸。不能用另一个已知编号或群号担保。
    if (!rows && refs.size === 1) return { id: first, target: '?' };

    const inputs = [...refs];
    const matches = [];
    for (const row of rows ?? []) {
      const target = row.sessionKey;
      if (direct && direct !== target) continue;
      const { outer, resources } = this.#entries.get(row);
      // 三个参数若同时出现，必须能指向同一条消息里的同一份资源。
      for (const id of resources) {
        if (inputs.every((ref) => ref === id || ref === outer || ref === row.id)) matches.push({ id, target });
      }
    }
    if (!matches.length) {
      throw new Error('查不了 get_forward_msg：编号、会话不一致或这条消息没有转发资源号。请用 onebot_raw 查看原始段，只给对应的转发 id。');
    }
    const local = matches.filter((m) => m.target === current);
    const visible = local.length ? local : matches.filter(({ target }) => canRead({ current, target, trusted }).ok);
    if (!visible.length) throw new Error('查不了 get_forward_msg：这份聊天记录不在当前会话允许读取的范围内。');
    if (visible.some((m) => m.id !== visible[0].id)) {
      throw new Error('查不了 get_forward_msg：这个编号对应多份聊天记录，请指定其中一段的转发 id。');
    }
    return visible[0];
  }
}
