/**
 * 「OneBot 日志」面板的数据通道（宿主侧）。
 *
 * 形状照 `lib/official/route.js`：`webServer.register({kind:'exact', path, handler})`。
 * 两条路由：
 *  · `GET /onebot-hub/log/recent?n=200&after=0` → `{ok, streamId, stats, rows}`（首屏一次取回）
 *  · `GET /onebot-hub/log/stream`              → SSE，`text/event-stream`
 *
 * 为什么用 SSE 而不是 WebSocket：这是**单向**推送，`EventSource` 是浏览器原生的、
 * 自带重连，不需要在客户端半侧引入任何依赖；而 WebSocket 还得考虑和上游那条长连接
 * 抢同一个服务、以及 Electron 里的代理问题。
 */

import { randomUUID } from 'node:crypto';

export const LOG_RECENT_PATH = '/onebot-hub/log/recent';
export const LOG_STREAM_PATH = '/onebot-hub/log/stream';

const HEARTBEAT_MS = 25000;
const STATS_MS = 2000;
const REPLAY_LIMIT = 500;
// 序号只在同一份内存流水内有效。弱引用不延长热重载前那本流水的寿命。
const streamIds = new WeakMap();
function streamIdOf(bus) {
  if (!streamIds.has(bus)) streamIds.set(bus, randomUUID());
  return streamIds.get(bus);
}

const clip = (value, n = 200) => String(value ?? '').slice(0, n);

function jsonBody(res, code, body) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

/** 从查询串里取正整数，坏值退回默认。 */
function intOf(url, key, fallback) {
  try {
    const value = new URL(url, 'http://x').searchParams.get(key);
    if (value === null) return fallback;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

export function createLogRecentHandler(getLogbus) {
  return function handle(req, res) {
    const bus = getLogbus();
    if (!bus) return jsonBody(res, 200, { ok: false, rows: [], note: '日志缓冲还没就绪' });
    const n = intOf(req.url, 'n', 200);
    const after = intOf(req.url, 'after', 0);
    jsonBody(res, 200, { ok: true, streamId: streamIdOf(bus), stats: bus.stats(), rows: bus.recent(n, { after }) });
  };
}

export function createLogStreamHandler(getLogbus, connections = new Set()) {
  return function handle(req, res) {
    const bus = getLogbus();
    if (!bus) {
      jsonBody(res, 503, { ok: false, note: '日志缓冲还没就绪' });
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    // 反向代理（Electron 自己的 http 层也算）有时会攒包，这一句让它别攒。
    res.setHeader('x-accel-buffering', 'no');
    // 先把响应头刷出去：有的宿主层会攒着等第一个 chunk，进度条就卡在"正在连…"。
    res.flushHeaders?.();

    const streamId = streamIdOf(bus);
    const write = (chunk) => {
      try { res.write?.(chunk); } catch { /* 连接关闭后由 close 收尾 */ }
    };
    write('retry: 3000\n\n');
    const send = (row) => write(`id: ${streamId}:${row.seq}\ndata: ${JSON.stringify(row)}\n\n`);
    // 首次连接用快照游标；浏览器自动重连时用它真正收到的最后一条，而不是首屏的游标。
    const queryStream = (() => {
      try { return new URL(req.url || LOG_STREAM_PATH, 'http://x').searchParams.get('stream'); }
      catch { return null; }
    })();
    const cursor = /^([a-f0-9-]{36}):(\d+)$/.exec(String(req.headers?.['last-event-id'] ?? ''));
    const requestedStream = cursor?.[1] || queryStream;
    let after = cursor ? Number(cursor[2]) : intOf(req.url, 'after', 0);
    const latest = bus.stats().seq;
    if ((requestedStream && requestedStream !== streamId) || after > latest) {
      after = 0;
      write(`id: ${streamId}:0\nevent: reset\ndata: {}\n\n`);
    }
    const backfill = bus.recent(REPLAY_LIMIT, { after });
    if (after > 0 && latest > after && (backfill[0]?.seq ?? latest + 1) > after + 1) {
      const next = backfill[0]?.seq ?? latest + 1;
      write(`id: ${streamId}:${next - 1}\nevent: gap\ndata: ${JSON.stringify({ missing: next - after - 1 })}\n\n`);
    }
    for (const row of backfill) send(row);

    const off = bus.subscribe(send);
    // 即使没有新日志，也定期更新宿主缓冲统计。
    const sendStats = () => write(`event: stats\ndata: ${JSON.stringify(bus.stats())}\n\n`);
    sendStats();
    const statsTimer = setInterval(sendStats, STATS_MS);
    statsTimer.unref?.();

    const timer = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS);
    timer.unref?.();

    const close = () => {
      if (!connections.delete(end)) return;
      clearInterval(timer);
      clearInterval(statsTimer);
      off();
    };
    const end = () => {
      close();
      try { res.end(); } catch { /* 连接已关闭 */ }
    };
    connections.add(end);
    res.on?.('close', close);
    res.on?.('error', close);
  };
}

/**
 * 装上两条路由。返回 `{available, paths, dispose, note}`——装不上只记一行日志，
 * 不能让一块面板把插件装配拖垮。
 */
export function installLogRoute(ctx, { getLogbus = () => null, log = () => {} } = {}) {
  const out = { available: false, paths: [LOG_RECENT_PATH, LOG_STREAM_PATH], note: '' };
  const webServer = (ctx && ctx.webServer) || (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined);
  if (!webServer || typeof webServer.register !== 'function') {
    out.note = '宿主没有 webServer.register：日志面板取不到数据';
    return out;
  }
  const disposers = [];
  const connections = new Set();
  const dispose = () => {
    for (const end of connections) end();
    while (disposers.length) {
      const fn = disposers.pop();
      try {
        if (typeof fn === 'function') fn();
      } catch {
        /* 退订失败不该冒泡，也不挡另一条路由退订 */
      }
    }
  };
  try {
    disposers.push(webServer.register({ kind: 'exact', path: LOG_RECENT_PATH, handler: createLogRecentHandler(getLogbus) }));
    disposers.push(webServer.register({ kind: 'exact', path: LOG_STREAM_PATH, handler: createLogStreamHandler(getLogbus, connections) }));
    log(`日志面板通道已装：${LOG_RECENT_PATH} / ${LOG_STREAM_PATH}`);
  } catch (err) {
    // 第二条挂不上时只撤掉这次已挂的路由，不能把半套留给下次热重载。
    dispose();
    out.note = clip(err?.message ?? err);
    return out;
  }
  out.available = true;
  out.dispose = dispose;
  return out;
}
