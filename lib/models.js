/**
 * 会话级模型选择（§26）：**聊天模型**与**识图模型**都能按会话切换。
 *
 * 为什么要有这一层：
 *  - `/vmodel` 与 `/model` 只覆盖当前会话，不改部署配置。聊天与识图各有自己的默认模型；
 *    缺省时取 DSH 系统路由。切到其它路由时，不把原模型的思考强度带过去。
 *  - 选择**落盘**（`sessions/models.json`）。只记用户选的档位，不固化从配置或适配器继承的值。
 *
 * 本模块不 import 任何宿主包，也不碰网络：模型清单由调用方（index.js 里的宿主通道）喂进来。
 */

/** 两类可选：聊天模型 / 识图模型。 */
export const MODEL_KINDS = ['chat', 'vision'];

/** 落盘文件（在 `JsonStore` 的目录下）。 */
export const SESSION_MODELS_FILE = 'sessions/models.json';

/** 这些词表示"清掉本会话的选择、回系统默认"。 */
const DEFAULT_WORDS = new Set(['default', 'auto', 'reset', '默认', '跟随默认', '清空', '系统默认']);

/** 清单太长时的保护：每个 provider 最多列这么多条，整段最多这么多字符。 */
export const MODEL_LIST_PER_PROVIDER = 12;
export const MODEL_LIST_MAX_CHARS = 700;

/**
 * 只取路由。`provider` 可省（沿用默认 provider），强度按完整路由另存。
 * @param {unknown} value
 * @returns {{provider:string, model:string}|null} `provider` 为空字符串表示"沿用"
 */
export function normalizeModelRef(value) {
  if (!value || typeof value !== 'object') return null;
  const model = String(value.model ?? '').trim();
  if (!model) return null;
  const provider = String(value.provider ?? '').trim();
  return { provider, model };
}

/** 人话形式：`provider/model`（provider 缺省时只写模型名），空值写「（系统默认）」。 */
export function formatModelRef(ref) {
  const clean = normalizeModelRef(ref);
  if (!clean) return '（系统默认）';
  return clean.provider ? `${clean.provider}/${clean.model}` : clean.model;
}

const sameRoute = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model;

/** 聊天、图片描述和命令回显使用同一条继承规则。只在完全相同的路由上继承默认强度。 */
export function modelSelection(base, override) {
  if (!override) return base ? { ...base } : null;
  const next = { ...base, provider: override.provider || base?.provider || '', model: override.model || base?.model || '' };
  if (override.reasoningEffort) next.reasoningEffort = override.reasoningEffort;
  else if (!sameRoute(next, base)) delete next.reasoningEffort;
  return next;
}

/** `effort` 不带值只查询；切模型时可在末尾附带一个档位。 */
export function parseModelArg(arg) {
  const raw = String(arg ?? '').trim();
  if (!raw) return { kind: 'error', message: '没有参数' };
  if (DEFAULT_WORDS.has(raw.toLowerCase())) return { kind: 'clear' };
  const only = /^(?:effort|强度|思考强度)(?:\s+(.+))?$/i.exec(raw);
  if (only) return { kind: 'effort', effort: only[1] ?? '' };
  const numbered = /^(\d+)(?:\s+(.+))?$/.exec(raw);
  if (numbered) {
    const index = Number(numbered[1]);
    if (index < 1) return { kind: 'error', message: '编号从 1 开始' };
    return { kind: 'index', index, ...(numbered[2] ? { effort: numbered[2] } : {}) };
  }
  const match = /^([^/\s]+)\s*\/\s*([^/\s]+)(?:\s+(.+))?$/.exec(raw);
  if (match) return { kind: 'ref', provider: match[1], model: match[2], ...(match[3] ? { effort: match[3] } : {}) };
  return {
    kind: 'error',
    message: '写法认不出：可用 provider/model 或模型编号，后面可加思考强度。',
  };
}

/** 把宿主的 `[{id,name,models:[{id,name}]}]` 摊平成带序号的清单（编号给命令用）。 */
export function flattenModels(providers) {
  const out = [];
  for (const provider of Array.isArray(providers) ? providers : []) {
    const providerId = String(provider?.id ?? '').trim();
    if (!providerId) continue;
    for (const model of Array.isArray(provider?.models) ? provider.models : []) {
      const modelId = String(model?.id ?? '').trim();
      if (!modelId) continue;
      out.push({
        index: out.length + 1,
        provider: providerId,
        providerName: String(provider?.name ?? providerId),
        model: modelId,
        name: String(model?.name ?? modelId),
      });
    }
  }
  return out;
}

/**
 * 把参数解析成"要设置成什么"：编号按**摊平后的清单**取（1 开始）。
 * @param {string} arg
 * @param {Array} providers 宿主给的模型清单
 * @returns {object} 指定模型时带 ref，指定强度时带原始 effort（还需用该模型的档位表校验）。
 */
export function resolveModelArg(arg, providers) {
  const parsed = parseModelArg(arg);
  // 多段模型名允许从清单中精确点名，不能把拼错的 a/b/c 猜成有效路由。
  if (parsed.kind === 'error' && providers?.length) {
    const [route, ...rest] = String(arg).trim().split(/\s+/);
    const hit = flattenModels(providers).find((item) => formatModelRef(item) === route);
    if (hit) return { kind: 'ref', ref: normalizeModelRef(hit), ...(rest.length ? { effort: rest.join(' ') } : {}) };
  }
  if (parsed.kind !== 'ref' && parsed.kind !== 'index') return parsed;
  const extra = parsed.effort ? { effort: parsed.effort } : {};
  if (parsed.kind === 'ref') return { kind: 'ref', ref: normalizeModelRef(parsed), ...extra };
  const flat = flattenModels(providers);
  const hit = flat.find((item) => item.index === parsed.index);
  if (!hit) return { kind: 'error', message: `清单里没有第 ${parsed.index} 个（共 ${flat.length} 个）` };
  return { kind: 'ref', ref: normalizeModelRef(hit), ...extra };
}

/** 只保存宿主声明的 ID，不保存展示名或会随清单变化的编号。 */
export function resolveEffort(value, efforts) {
  const input = String(value ?? '').trim().toLowerCase();
  if (input === 'default' || input === '默认') return '';
  if (/^\d+$/.test(input)) return efforts[Number(input) - 1]?.id ?? null;
  const hit = efforts.find((item) => item.id.toLowerCase() === input);
  if (hit) return hit.id;
  const named = efforts.filter((item) => item.name?.toLowerCase() === input);
  return named.length === 1 ? named[0].id : null;
}

export function effortLabel(current, info) {
  if (current?.reasoningEffort) return current.reasoningEffort;
  if (info?.defaultEffort) return `${info.defaultEffort}（模型默认）`;
  return info?.ok && !info.efforts.length ? '不可选' : '模型默认';
}

export function renderEfforts(info, current, command, { selector = 'effort', inherited } = {}) {
  const active = current && (current.reasoningEffort || info.defaultEffort);
  const lines = current ? [`当前思考强度：${effortLabel(current, info)}`] : [];
  if (!info.ok) lines.push('暂时查不到可选档位，请稍后重试。');
  else if (!info.efforts.length) lines.push('该模型没有声明可选的思考强度。');
  else {
    info.efforts.forEach(({ id, name }, i) => {
      const label = name && name !== id ? `${id}（${name}）` : id;
      lines.push(`${i + 1}. ${label}${id === active ? ' ← 当前' : ''}${id === info.defaultEffort ? ' · 模型默认' : ''}`);
    });
    const example = info.efforts.find((e) => e.id !== active) ?? info.efforts[0];
    const index = info.efforts.indexOf(example) + 1;
    lines.push(`用 ${command} ${selector} ${index} 或 ${command} ${selector} ${example.id} 切换。`);
  }
  if (!current || info.efforts.length || current.reasoningEffort) {
    const fallback = inherited ? `配置默认档 ${inherited}` : `模型默认档${info.defaultEffort ? ` ${info.defaultEffort}` : ''}`;
    lines.push(`${command} ${selector} default 使用${fallback}。`);
  }
  return lines.join('\n');
}

/**
 * 渲染模型清单（`/model` 与 `/vmodel` 无参时回的那段）。
 *
 * 太长会被上游拒，所以每个 provider 只列前 `perProvider` 条并注明还有多少；整段再按 `maxChars`
 * 截断。当前在用的那个用 `→` 标出来（拿 `provider/model` 完整比对，避免同名不同 provider 误标）。
 *
 * `command`/`prefix` 由调用方给（命令前缀可配，见 `chat-commands.js` 的 `usageLine`）：
 * 这里只负责把它拼进提示语，**不假死任何一个前缀**——给不出就不写提示语里的命令。
 *
 * @param {{providers?:Array, current?:object|null, info?:object, title?:string, perProvider?:number,
 *          maxChars?:number, command?:string, prefix?:string}} [opts]
 */
export function renderModelList({
  providers,
  current = null,
  info,
  title = '可选模型',
  perProvider = MODEL_LIST_PER_PROVIDER,
  maxChars = MODEL_LIST_MAX_CHARS,
  command = '',
  prefix = '',
} = {}) {
  const flat = flattenModels(providers);
  const currentLabel = formatModelRef(current);
  const lines = [`${title} · 当前：${currentLabel}`];
  const full = command ? `${prefix}${command}` : '';
  if (current) lines.push(`思考强度：${effortLabel(current, info)}${full ? ` · ${full} effort 查看档位` : ''}`);
  if (full) {
    const index = flat.find((item) => !sameRoute(item, current))?.index ?? flat[0]?.index;
    lines.push(`${full} ${index ?? 'provider/model'} 切模型，可追加档位；${full} default 恢复默认。`);
  }
  if (!flat.length) {
    lines.push('· 宿主没给可用模型清单（`llm.listProviders()` 返回空），可以直接写 `provider/model`。');
  } else {
    const groups = new Map();
    for (const item of flat) {
      if (!groups.has(item.provider)) groups.set(item.provider, []);
      groups.get(item.provider).push(item);
    }
    for (const [provider, items] of groups) {
      lines.push(`【${items[0].providerName}】`);
      for (const item of items.slice(0, perProvider)) {
        const mark = current && current.provider === item.provider && current.model === item.model ? '→' : '·';
        const label = item.name && item.name !== item.model ? `${item.model}（${item.name}）` : item.model;
        lines.push(`${mark} ${item.index}. ${label}`);
      }
      if (items.length > perProvider) lines.push(`  …还有 ${items.length - perProvider} 个`);
    }
    if (!full) lines.push('发编号就能切（编号见上），或直接写 `provider/model`；`default` 回系统默认。');
  }
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text;
}

/**
 * 会话级模型选择（聊天 / 识图），落盘在 `sessions/models.json`。
 *
 * 与 persona 那些模块一样：**只存选择**，不管调用；`index.js` 负责把它接到宿主的
 * `llm.stream`（识图）与 `agent.model.select`（聊天）上。
 */
export class SessionModels {
  #map = new Map();

  /**
   * @param {{storage?:object, log?:Function, now?:Function, defaultFor?:Function}} [opts]
   * @param {object} [opts.storage] `JsonStore`（`read`/`write`）
   */
  constructor({ storage = null, log = () => {}, now = Date.now, defaultFor = () => null } = {}) {
    this.storage = storage;
    this.log = log;
    this.now = now;
    this.defaultFor = defaultFor;
    this.#load();
  }

  #load() {
    const data = this.storage?.read?.(SESSION_MODELS_FILE, null);
    const sessions = data && typeof data === 'object' ? data.sessions : null;
    if (!sessions || typeof sessions !== 'object') return;
    for (const [key, rec] of Object.entries(sessions)) {
      const row = {
        chat: normalizeModelRef(rec?.chat),
        vision: normalizeModelRef(rec?.vision),
        efforts: [],
        at: Number(rec?.at) || 0,
      };
      // 旧版只有 chat / vision。按三个独立字段匹配，模型名中的斜杠不参与分隔。
      for (const item of Array.isArray(rec?.efforts) ? rec.efforts : []) {
        const route = normalizeModelRef(item);
        const effort = typeof item?.reasoningEffort === 'string' ? item.reasoningEffort.trim() : '';
        if (!MODEL_KINDS.includes(item?.kind) || !route?.provider || !effort) continue;
        row.efforts.push({ kind: item.kind, ...route, reasoningEffort: effort });
      }
      if (row.chat || row.vision || row.efforts.length) this.#map.set(String(key), row);
    }
  }

  /** 立刻原子落盘：命令是**人**发的，用户敲完就该存住，不像缓存那样可以等防抖。 */
  #persist() {
    if (!this.storage?.write) return false;
    return this.storage.write(SESSION_MODELS_FILE, {
      version: 2,
      savedAt: this.now(),
      sessions: Object.fromEntries(this.#map.entries()),
    });
  }

  remembered(sessionKey, kind, route) {
    const row = this.#map.get(String(sessionKey ?? ''));
    return row?.efforts.find((e) => e.kind === kind && sameRoute(e, route))?.reasoningEffort;
  }

  /** 只改强度时仍跟随配置的模型；默认路由变了，原档位留在原模型名下。 */
  #override(sessionKey, kind) {
    const row = this.#map.get(String(sessionKey ?? ''));
    if (!row) return null;
    const ref = row[kind];
    const route = ref?.provider ? ref : modelSelection(this.defaultFor(kind), ref);
    const reasoningEffort = this.remembered(sessionKey, kind, route);
    if (reasoningEffort) return { ...normalizeModelRef(route), reasoningEffort };
    return ref ? { ...ref } : null;
  }

  get(sessionKey) {
    const row = this.#map.get(String(sessionKey ?? ''));
    return { chat: this.chatFor(sessionKey), vision: this.visionFor(sessionKey), at: row?.at ?? 0 };
  }

  chatFor(sessionKey) {
    return this.#override(sessionKey, 'chat');
  }

  visionFor(sessionKey) {
    return this.#override(sessionKey, 'vision');
  }

  /**
   * 未指定强度时沿用本模型上次的选择；空串清掉该档。null 复位到部署默认，保留其它模型的档位。
   * @param {string} sessionKey
   * @param {'chat'|'vision'} kind
   * @param {{provider?:string, model?:string, reasoningEffort?:string}|null} ref
   * @param {{effortOnly?:boolean}} [opts]
   */
  set(sessionKey, kind, ref, { effortOnly = false } = {}) {
    const key = String(sessionKey ?? '').trim();
    if (!key) throw new Error('会话键为空');
    if (!MODEL_KINDS.includes(kind)) throw new Error(`未知的模型类型：${kind}（只能是 ${MODEL_KINDS.join(' / ')}）`);
    const row = this.#map.get(key) ?? { chat: null, vision: null, efforts: [], at: 0 };
    const route = normalizeModelRef(ref ?? this.defaultFor(kind));
    const effort = ref === null ? '' : ref?.reasoningEffort;
    if (route?.provider && typeof effort === 'string') {
      row.efforts = row.efforts.filter((e) => e.kind !== kind || !sameRoute(e, route));
      if (effort.trim()) row.efforts.push({ kind, ...route, reasoningEffort: effort.trim() });
    }
    // 若活会话已在宿主单独换过模型，保存实际选择；正常的单独改档不固定默认模型。
    if (!effortOnly || !sameRoute(modelSelection(this.defaultFor(kind), row[kind]), route)) {
      row[kind] = normalizeModelRef(ref);
    }
    row.at = this.now();
    if (!row.chat && !row.vision && !row.efforts.length) this.#map.delete(key);
    else this.#map.set(key, row);
    this.lastSaved = this.#persist();
    return this.get(key);
  }

  clear(sessionKey) {
    const key = String(sessionKey ?? '');
    const had = this.#map.delete(key);
    if (had) this.lastSaved = this.#persist();
    return had;
  }

  list() {
    return [...this.#map.keys()].map((sessionKey) => ({ sessionKey, ...this.get(sessionKey) }));
  }

  get stats() {
    const rows = [...this.#map.values()];
    return {
      sessions: rows.length,
      chat: rows.filter((row) => row.chat || row.efforts.some((e) => e.kind === 'chat')).length,
      vision: rows.filter((row) => row.vision || row.efforts.some((e) => e.kind === 'vision')).length,
      file: this.storage?.path?.(SESSION_MODELS_FILE) ?? null,
      savedAt: this.storage?.read?.(SESSION_MODELS_FILE, null)?.savedAt ?? null,
    };
  }
}
