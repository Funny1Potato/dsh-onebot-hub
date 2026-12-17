/** OneBot 的消息号可以是负数，官方通道则是不可转成数字的长串。 */
export function sendMessageId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value !== 0 ? String(value) : '';
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return /^(?:-?0+|null|undefined|NaN)$/i.test(id) ? '' : id;
}

/** 只用于发送类动作。缺少最终确认不等于被拒，更不能据此自动补发。 */
export function sendReceipt(response) {
  const receipt = classify(response);
  // 只有拆发器明确给出的已确认部分才保留，普通错误信封里即使有 message_id 也不算。
  const ids = receipt.ok ? response?.data?.message_ids : response?.data?.confirmed_ids;
  const messageIds = Array.isArray(ids) ? [...new Set(ids.map(sendMessageId).filter(Boolean))] : [];
  if (messageIds.length) {
    receipt.messageIds = messageIds;
    if (!receipt.ok) {
      receipt.partial = true;
      receipt.error += `；其中已有 ${messageIds.length} 条确认，请勿整批重发`;
    }
  }
  return receipt;
}

function classify(response) {
  const status = response?.status;
  const retcode = response?.retcode ?? null;
  const detail = [response?.error, response?.wording, response?.message, response?.msg]
    .find((s) => typeof s === 'string' && s.trim())?.trim().slice(0, 400);
  const unknown = (reason) => ({ ok: false, status: 'unconfirmed', retcode, error: detail || reason });
  if (response?.unconfirmed || status === 'async' || status === 'pending' || status === 'unconfirmed') {
    return unknown('上游尚未返回最终发送结果');
  }
  if (/超时|timed?\s*out|timeout/i.test(detail ?? '') && status !== 'ok') return unknown('等待上游回执超时');
  const zero = retcode === 0 || retcode === '0';
  if (response?.ok === false || status === 'failed' || status === 'error' || (!zero && retcode != null)) {
    return { ok: false, status: 'failed', retcode, error: detail || '上游拒绝发送' };
  }
  if (status !== 'ok' || !zero) return unknown('上游回执缺少成功状态或返回码');
  const messageId = sendMessageId(response?.data?.message_id ?? response?.message_id);
  if (!messageId) return unknown('上游未返回有效的 message_id');
  const note = response?.data?.droppedNote;
  return { ok: true, status: 'ok', retcode: 0, messageId, ...(note ? { note: String(note).slice(0, 300) } : {}) };
}

export async function sendWithReceipt(hub, action, params) {
  if (typeof hub?.callUpstream !== 'function') {
    return { ok: false, status: 'failed', retcode: null, error: '没有可用的上游发送通道' };
  }
  try {
    return sendReceipt(await hub.callUpstream(action, params));
  } catch (err) {
    // 只有发送前的本地拒绝可以断言没发出去。写入后断线，无法推知对端是否已处理。
    const error = String(err?.message ?? err).slice(0, 400);
    return { ok: false, status: err?.notSent ? 'failed' : 'unconfirmed', retcode: null, error };
  }
}
