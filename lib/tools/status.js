/** 面向模型的是白名单投影，不是运维快照。新加的全局诊断默认不公开。 */
import { contextBudget } from '../context-budget.js';
import { describeAgentPolicy } from '../agent/policy.js';
import { describeIsolation } from '../memory/isolation.js';

const pick = (source, keys) => source && Object.fromEntries(keys.split(' ').map(k => [k, source[k]]));
const counters = object => Object.fromEntries(Object.entries(object ?? {}).filter(([, v]) => ['boolean', 'number'].includes(typeof v)));

export function capsForAgent(caps) {
  const out = pick(caps, 'vendor note supported unsupported gates');
  out.impl = pick(caps.impl, 'app_name app_version protocol_version');
  out.actions = (caps.actions ?? []).map(a => pick(a, 'action supported calls failed lastRetcode lastAt'));
  for (const key of ['cache', 'media', 'learn', 'turns', 'cards', 'members', 'memory', 'storage', 'vision', 'meta', 'recall', 'persona', 'memes', 'anime', 'imageGen', 'chatCommands']) {
    out[key] = counters(caps[key]);
  }
  return out;
}

export function statusForAgent({ hub, mind, store, current, tools, pluginGuidance }) {
  const config = hub.config;
  const status = hub.status();
  const agents = mind.statsSnapshot;
  const own = item => Boolean(current && item?.sessionKey === current);
  const scoped = { ...counters(agents), identity: agents.identity, whitelist: agents.whitelist };
  for (const key of ['wakeStates', 'steering', 'batches', 'liveContext']) scoped[key] = agents[key].filter(own);
  scoped.lastObserve = own(agents.lastObserve) ? pick(agents.lastObserve, 'at sessionKey mentions selfId nicknames atTargets wake reason state pending downstreamResponded') : null;
  scoped.lastTurn = own(agents.lastTurn) ? pick(agents.lastTurn, 'at sessionKey ok hadReply spokeFrom wakeState silentTurns deliveryStatus sent sentCount totalMessages failedAt retcode') : null;
  const now = contextBudget({ sessionKey: current, tools, pluginGuidance });
  const account = current && mind.contextAccount(current);
  const wait = hub.visionWaitStats ?? {};
  return {
    ...pick(status, 'startedAt uptimeMs policy upstreamAccount'),
    upstream: pick(status.upstream, 'connected isConnected connects disconnects state lastEventAt lastEventType'),
    downstream: status.downstream.map(link => pick(link, 'linkId id type selfId role downstreamId probeOnly label kind connected enabled nickname actions connects disconnects')),
    probe: { ...status.probe, activeWindows: status.probe.activeWindows.filter(own) },
    timeline: counters(status.timeline), capture: counters(status.capture), guard: counters(status.guard), raw: counters(status.raw),
    agents: scoped, memory: counters(store.stats), capability: capsForAgent(status.capability),
    visionWait: { ...counters(wait), waitBeforeTurnMs: config.vision?.waitBeforeTurnMs ?? 0,
      avgMs: wait.turns ? Math.round((wait.totalMs ?? 0) / wait.turns) : 0 },
    agentPolicy: describeAgentPolicy(config.agentPolicy),
    isolation: describeIsolation({ ...config.isolation, overrides: [] }),
    context: { ...(account || { available: 'tools-only', guidance: now.guidance }), tools: { ...now.tools, registeredNow: tools.length } },
  };
}
