/**
 * 渲染面真跑一遍（配置 UI）：把 `lib/client.js` 在假 React + 假 configForms 里
 * 完整执行、注册、渲染，而不是"用正则看文件里有没有 select"。
 *
 * 为什么值得这么麻烦：设置页这条链已经出过两次"整壳起不来 / 页面空白"，
 * 都是**运行期**问题（apply 抛、注册抛、hook 面不够），静态检查看不见。
 * 这里断言的是行为：枚举字段渲染成下拉、下拉显示当前值、改了再保存写回正确的 op，
 * 以及"过程里一个错误都没上报"。
 *
 * 不依赖浏览器与宿主：纯 node + `vm`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const clientText = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8');

const results = [];
// 注意：调用处必须 `await check(...)`。`check` 是 async，漏掉 await 时 `results.push` 会
// 落到汇总之后——总数少一条，看起来像"这个用例没写"。
const check = async (name, fn) => {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, error: err?.message ?? String(err) });
  }
};

/** 最小的 React：createElement 出普通对象树、useState 真存状态、useEffect 只收集。 */
const makeReact = () => {
  const instances = new Map();
  let states = [];
  instances.set('page', states);
  const effects = [];
  let cursor = 0;
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props || {}) },
      children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && typeof child !== 'boolean'),
    }),
    useState: (init) => {
      const at = cursor++;
      if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
      const instance = states;
      return [instance[at], (next) => { instance[at] = typeof next === 'function' ? next(instance[at]) : next; }];
    },
    useEffect: (fn) => { effects.push(fn); },
  };
  return { React, effects, reset: (key = 'page') => {
    if (!instances.has(key)) instances.set(key, []);
    states = instances.get(key);
    cursor = 0;
  } };
};

/** 跑一遍浏览器半侧，返回能反复渲染的组件与收集到的写入。 */
const boot = (value, { withForms = true, value2Throw = false, user = {}, secrets = [], snapSecrets = null, fetchImpl = null, showAll = true, globals = {} } = {}) => {
  const { React, reset, effects } = makeReact();
  const registrations = [];
  const injections = [];
  const mutations = [];
  const formSnap = { status: 'ready', value, base: undefined, user, revision: 7, writable: true, mode: 'host', ...(snapSecrets ? { secrets: snapSecrets } : {}) };
  const form = {
    getSnapshot: () => formSnap,
    subscribe: () => () => {},
    mutate: async (ops) => { mutations.push(ops); return true; },
    set: async () => true,
    unset: async () => true,
  };
  // 真宿主的形状是 `describe()` → `{ namespaces: [namespaceView…] }`，`secrets` 在**命名空间那一层**
  // （`namespaceView(descriptor)` 里才有 `secrets`），不是 `view` 顶层。
  const view = { namespaces: [{ ns: 'onebot-hub', value, secrets }] };
  const mirror = { getSnapshot: () => ({ view }), subscribe: () => () => {}, ensure: () => {} };
  const ctx = {
    slots: {
      register: (spec, component) => { registrations.push({ spec, component }); return () => {}; },
      inject: (seat, callback) => { injections.push({ seat, callback }); return () => {}; },
    },
  };
  if (withForms) {
    ctx.configForms = { describe: () => mirror, get: (asked) => (asked === 'onebot-hub' ? form : undefined) };
  } else if (value2Throw) {
    // 真宿主里读没 inject 的服务是**抛**（反射代理），不是 undefined——照这个形态测降级路径。
    Object.defineProperty(ctx, 'configForms', {
      get() { throw new Error('cannot get property "configForms" without inject'); },
    });
  }

  let captured;
  const sandbox = {
    window: { addEventListener: () => {} },
    document: {},
    location: { search: '', href: 'http://localhost/settings' },
    console: { error: () => {}, warn: () => {}, log: () => {} },
    setTimeout: () => 0,
    fetch: fetchImpl || (async () => ({ ok: true })),
    ...globals,
  };
  sandbox.window.__ModuleLoader__ = { load: (spec) => { captured = spec; } };
  vm.createContext(sandbox);
  vm.runInContext(clientText, sandbox, { filename: 'lib/client.js' });
  assert.ok(captured, 'client.js 没调用 window.__ModuleLoader__.load');
  assert.equal(captured.id, 'dsh-onebot-hub');

  const mod = captured.factory((name) => {
    if (name === 'react') return React;
    throw new Error(`意外 require：${name}`);
  });
  mod.apply(ctx);
  // 两个座位：设置页那一块，以及侧栏的「OneBot 日志」（`m03252` 起）。
  assert.deepEqual(
    injections.map((row) => row.seat),
    ['settings.section', 'sidebar.panellist'],
    '只该往这两个座位各注入一次',
  );
  injections[0].callback();
  assert.equal(registrations.length, 1, 'settings.section 应该正好注册一次');
  assert.equal(registrations[0].spec.name, 'settings.section');

  const Page = registrations[0].component;
  let overview = false;
  const render = () => {
    reset();
    const tree = Page();
    if (!showAll || overview) return tree;
    const all = buttonsOf(tree).find((node) => textOf(node) === '全部设置');
    if (!all) return tree;
    overview = true;
    all.props.onClick();
    reset();
    return Page();
  };
  // 假 React 的 `useEffect` 只收集不执行；这里手动跑一遍（去重），才能测"取到清单之后才出下拉"。
  let effectCursor = 0;
  const runEffects = async () => {
    const batch = effects.slice(effectCursor);
    effectCursor = effects.length;
    for (const fn of batch) await fn();
  };
  return {
    mutations,
    runEffects,
    // 跑一轮"渲染 → 跑 effect → 再渲染"：effect 里读到的必须是**上一轮渲染后**的 state
    // （挂载标志还没生效就发请求会拿到闭包旧值），所以中间必须真渲染一次。
    settle: async () => { render(); await runEffects(); return render(); },
    reports: () => (sandbox.__ONEBOT_HUB_PROBE__ && sandbox.__ONEBOT_HUB_PROBE__.dump()) || [],
    render,
    main: () => {
      injections[1].callback();
      return registrations.find(({ spec }) => spec.name === 'main').component;
    },
    Page, React, reset, effects,
  };
};

const walk = (node, visit) => {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
};

/** 标签列里那个 `<code>` 就是**完整配置键**（键必须可见：用户要拿它去 cordis.patch.yml 里对照）。 */
const keyOfLabel = (label) => {
  let found;
  walk(label, (node) => { if (found === undefined && node.type === 'code') found = textOf(node); });
  return found;
};

/** 行 → 控件：行的第一个孩子是标签列（含中文名 + 配置键 + 说明），第二格是控件。 */
const controlsFor = (tree) => {
  const out = new Map();
  walk(tree, (node) => {
    if (node.type !== 'div' || !Array.isArray(node.children)) return;
    const label = node.children[0];
    if (!label || label.type !== 'div' || !Array.isArray(label.children)) return;
    const key = keyOfLabel(label);
    if (typeof key !== 'string') return;
    const cell = node.children[1];
    const control = cell && Array.isArray(cell.children) ? cell.children[0] : undefined;
    if (control && control.type) out.set(key, control);
  });
  return out;
};

/** 行 → 标签列整段文字（中文名 + 键 + 说明），用来断言"每个字段都有人话"。 */
const labelsFor = (tree) => {
  const out = new Map();
  walk(tree, (node) => {
    if (node.type !== 'div' || !Array.isArray(node.children)) return;
    const label = node.children[0];
    if (!label || label.type !== 'div' || !Array.isArray(label.children)) return;
    const key = keyOfLabel(label);
    if (typeof key !== 'string') return;
    let text = '';
    walk(label, (inner) => { text += textOf(inner); });
    out.set(key, text);
  });
  return out;
};

const buttonsOf = (tree) => {
  const out = [];
  walk(tree, (node) => { if (node.type === 'button') out.push(node); });
  return out;
};

const textOf = (node) => (node.children || []).filter((child) => typeof child === 'string').join('');

const optionValues = (select) => select.children.map((option) => option.props.value);
const optionLabels = (select) => select.children.map((option) => textOf(option));

/** 行 → 控件格里的提示文字（档位行为什么没有下拉，就写在这里）。 */
const hintFor = (tree, key) => {
  let found = '';
  walk(tree, (node) => {
    if (found || node.type !== 'div' || !Array.isArray(node.children)) return;
    const label = node.children[0];
    if (!label || label.type !== 'div' || !Array.isArray(label.children)) return;
    if (keyOfLabel(label) !== key) return;
    for (const child of (node.children[1]?.children || [])) {
      if (child && child.type === 'div' && child.props?.key === 'hint') found += textOf(child);
    }
  });
  return found;
};

const BASE_VALUE = {
  preset: 'relay',
  deliveryMode: 'transparent',
  upstreamMode: 'reverse',
  upstreamAddress: '127.0.0.1:14514',
  upstreamUrl: '',
  upstreamListen: '127.0.0.1:14514',
  downstreamTargets: '[{"type":"ws-dial","address":"127.0.0.1:8080/onebot/v11/ws","selfId":"30001"},{"type":"ws-listen","address":"127.0.0.1:8654/onebot/v11/ws","enabled":false}]',
  agent: { mode: 'assist' },
  vision: { mode: 'describe' },
  anime: { backend: 'off' },
  memory: { isolation: { level: 'scoped', crossGroupFacts: 'shareable', privateFacts: 'never' } },
  capability: { writeAllow: '[]', dangerAllow: '[]' },
};

await check('枚举字段渲染成下拉，且默认选中当前值', () => {
  const app = boot(BASE_VALUE);
  const controls = controlsFor(app.render());
  const expected = {
    preset: ['relay', 'solo', 'shadow', 'bridge', 'fabric'],
    deliveryMode: ['transparent', 'replay', 'synthesize'],
    upstreamMode: ['reverse', 'forward'],
    'agent.mode': ['assist', 'observer', 'active'],
    'vision.mode': ['describe', 'segment', 'both', 'off'],
    'anime.backend': ['off', 'anime-recognize', 'animetrace', 'both'],
    'memory.isolation.level': ['scoped', 'strict', 'balanced', 'open'],
    'memory.isolation.crossGroupFacts': ['shareable', 'never', 'all'],
    'memory.isolation.privateFacts': ['never', 'sameActor', 'all'],
  };
  for (const [key, values] of Object.entries(expected)) {
    const control = controls.get(key);
    assert.ok(control, `找不到 ${key} 这一行的控件`);
    assert.equal(control.type, 'select', `${key} 应该是下拉，实际是 ${control.type}`);
    // 多出来的那一个固定是"自定义…"逃生口
    assert.deepEqual(optionValues(control), [...values, '__custom__'], `${key} 的选项不对`);
    for (const label of optionLabels(control).slice(0, values.length)) assert.ok(label.length > 0, `${key} 有空标签`);
  }
  assert.equal(controls.get('agent.mode').props.value, 'assist', '下拉要先显示当前值');
  assert.equal(controls.get('preset').props.value, 'relay');
  // 非枚举字段保持原样（文本框），别把什么都做成下拉
  const url = controls.get('upstreamAddress');
  assert.equal(url.type, 'input');
  assert.equal(url.props.type, 'text');
  const reports = app.reports().map((row) => row.kind);
  assert.ok(!reports.includes('apply'), `装配不该出错：${JSON.stringify(app.reports())}`);
  assert.ok(!reports.includes('render'), '渲染不该出错');
  assert.ok(reports.includes('page'), '渲染成功要有 page 里程碑');
});

await check('下拉改值 → 保存 → 写回的 op 正确（这是本功能的全部意义）', async () => {
  const app = boot(BASE_VALUE);
  const select = controlsFor(app.render()).get('agent.mode');
  select.props.onChange({ target: { value: 'active' } });
  const second = controlsFor(app.render());
  assert.equal(second.get('agent.mode').props.value, 'active', '改完要显示新选的值');
  const save = buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存'));
  assert.ok(save, '找不到保存按钮');
  assert.equal(textOf(save), '保存 1 项', '改了一项就该提示一项');
  assert.equal(save.props.disabled, false, '有改动时保存按钮要可点');
  save.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    // 跨 vm realm 的对象原型不同，deepEqual 会嫌"结构一样但不是同一个引用"，走一趟 JSON。
    JSON.parse(JSON.stringify(app.mutations)),
    [[{ op: 'set', path: ['agent', 'mode'], value: 'active' }]],
  );
});

await check('当前值不在预设里：如实显示、不静默改写，且能切到"自定义…"', () => {
  const app = boot({ ...BASE_VALUE, agent: { mode: 'weird' } });
  const select = controlsFor(app.render()).get('agent.mode');
  assert.equal(select.props.value, '', '不在预设里的值不能被静默改成别的');
  const unknown = optionLabels(select).find((label) => label.includes('不在预设里'));
  assert.ok(unknown, '要如实列出"当前值不在预设里"这一项');
  assert.ok(unknown.includes('weird'), `提示里要带上原值：${unknown}`);

  select.props.onChange({ target: { value: '__custom__' } });
  const custom = controlsFor(app.render()).get('agent.mode');
  assert.equal(custom.type, 'span', '自定义态该是一段"输入框 + 回到下拉"');
  const input = custom.children.find((child) => child.type === 'input');
  assert.ok(input, '自定义态要有文本框');
  assert.equal(input.props.value, 'weird', '切过去不该丢掉原值');
  const back = custom.children.find((child) => child.type === 'button');
  assert.equal(textOf(back), '回到下拉');
  back.props.onClick();
  assert.equal(controlsFor(app.render()).get('agent.mode').type, 'select', '能切回下拉');
  assert.deepEqual(app.mutations, [], '只是切换控件不该写任何东西');
});

await check('每个配置项都有人话：中文名 + 完整配置键 + 一句说明', () => {
  const app = boot(BASE_VALUE);
  const labels = labelsFor(app.render());
  assert.ok(labels.size > 0, '一个标签都没渲染出来');
  const han = /[\u4e00-\u9fff]/;
  for (const [key, text] of labels) {
    assert.ok(text.includes(key), `${key} 的标签里必须能看到完整配置键（用户要拿它去配置文件里对照）`);
    const zh = text.replace(key, '');
    assert.ok(han.test(zh), `${key} 没有中文名/说明：${text}`);
    // 中文名之外还要有一句说明——只写"超时"两个字不算说明。
    assert.ok(zh.trim().length >= 4, `${key} 的说明太短：${text}`);
  }
  assert.ok(labels.get('agent.mode').includes('代理模式'), `agent.mode 的中文名不对：${labels.get('agent.mode')}`);
  assert.ok(labels.get('upstreamMode').includes('连接方式'), 'upstreamMode 要讲清正向/反向');
});

await check('布局自适应：标签列按比例分、窄容器整栏堆叠（别再写死 260px）', () => {
  const app = boot(BASE_VALUE);
  const tree = app.render();
  const clsOf = (node) => String((node && node.props && node.props.className) || '');

  // ① 容器查询需要有个容器：页面根上挂 `oh-page`，并注入那张自适应样式表。
  let root;
  walk(tree, (node) => { if (!root && node.type === 'div' && clsOf(node) === 'oh-page') root = node; });
  assert.ok(root, '页面根上要有 oh-page（容器查询得先有个容器）');
  const sheet = textOf((root.children || []).find((child) => child && child.type === 'style'));
  assert.ok(sheet.includes('@container'), `样式表里要有容器查询：${sheet}`);
  assert.ok(/\.oh-row\{flex-direction:column/.test(sheet), '窄版要把整行竖排');
  assert.ok(/\.oh-control\{width:100%/.test(sheet), '窄版输入框要拿到整栏宽度');
  assert.ok(/\.oh-sub\{flex-direction:column/.test(sheet), '子面板（额度/行编辑器）窄了也要叠');

  // ② 行内那一版是"宿主不认容器查询"时的兜底：必须按比例，不能是写死的像素。
  const rows = [];
  walk(tree, (node) => {
    if (node.type !== 'div' || !Array.isArray(node.children)) return;
    if (node.children[0] && node.children[0].type === 'div' && clsOf(node.children[0]) === 'oh-label') rows.push(node);
  });
  assert.ok(rows.length > 0, '一行配置都没渲染出来');
  for (const row of rows) {
    const label = row.children[0].props.style;
    assert.ok(!/0 0 \d+px/.test(String(label.flex)), `标签列还是写死的：${label.flex}`);
    assert.ok(Number(label.maxWidth) <= 240, `标签列封顶不该超过 240px：${label.maxWidth}`);
    assert.ok(clsOf(row.children[1]) === 'oh-control', '控件格要带 oh-control');
    assert.ok(clsOf(row.children[2]) === 'oh-actions', '按钮格要带 oh-actions');
  }

  // ③ 子面板同理：额度面板与行编辑器的列标签自适应，不是 148/72 写死。
  const subs = [];
  walk(tree, (node) => { if (node.type === 'label' && clsOf(node) === 'oh-sub') subs.push(node); });
  assert.ok(subs.length > 0, '没找到子面板行（额度/行编辑器）');
  for (const sub of subs) {
    const span = sub.children[0];
    assert.ok(!/0 0 \d+px/.test(String(span.props.style.flex)), `子面板标签还是写死的：${span.props.style.flex}`);
  }
});

await check('保存按钮吸顶：标题行与工具条包在 oh-sticky 里，滚到哪都够得着', () => {
  const app = boot(BASE_VALUE);
  const tree = app.render();
  const clsOf = (node) => String((node && node.props && node.props.className) || '');
  let stick;
  walk(tree, (node) => { if (!stick && node.type === 'div' && clsOf(node) === 'oh-sticky') stick = node; });
  assert.ok(stick, '没找到 oh-sticky 吸顶块');
  const sheet = textOf((tree.children || []).find((child) => child && child.type === 'style')
    || (() => { let st; walk(tree, (n) => { if (!st && n.type === 'style') st = n; }); return st; })());
  assert.ok(/\.oh-sticky\{position:sticky/.test(sheet), `样式表里要有 position:sticky：${sheet.slice(0, 120)}`);
  assert.ok(/top:0/.test(sheet), '吸顶要贴到滚动区顶部');
  // 保存按钮必须在这块里面，否则"固定"只是在固定一个空壳。
  const save = [];
  walk(stick, (node) => { if (node.type === 'button' && String(textOf(node) || '').startsWith('保存')) save.push(node); });
  assert.ok(save.length > 0, '保存按钮不在吸顶块里');
});

await check('过滤框同时认配置键与中文名（记得住"看图"记不住 vision.mode）', () => {
  const app = boot(BASE_VALUE);
  const box = () => {
    let found;
    walk(app.render(), (node) => { if (node.type === 'input' && node.props && node.props.type === 'search') found = node; });
    return found;
  };
  const search = box();
  assert.ok(search, '找不到过滤框');
  search.props.onChange({ target: { value: '看图' } });
  const controls = controlsFor(app.render());
  assert.ok(controls.has('vision.mode'), `按中文名过滤应该留下 vision.mode，实际剩：${[...controls.keys()].join(', ')}`);
  assert.ok(!controls.has('upstreamUrl'), '不相关的字段不该留下');
  search.props.onChange({ target: { value: 'vision.mode' } });
  assert.ok(controlsFor(app.render()).has('vision.mode'), '按配置键过滤也要照旧能用');
});

const inList = (node, predicate) => {
  const out = [];
  walk(node, (inner) => { if (predicate(inner)) out.push(inner); });
  return out;
};
const urlInputsIn = (node) => inList(node, (inner) => inner.type === 'input' && typeof inner.props?.placeholder === 'string' && inner.props.placeholder.startsWith('127.0.0.1'));
const selectsIn = (node) => inList(node, (inner) => inner.type === 'select');
const checkboxesIn = (node) => inList(node, (inner) => inner.type === 'input' && inner.props?.type === 'checkbox');
const listControl = (tree) => controlsFor(tree).get('downstreamTargets');

await check('多下游行编辑器：一条一行，带类型下拉，能加、能删、能逐条停用', () => {
  const app = boot(BASE_VALUE);
  const control = listControl(app.render());
  assert.ok(control, '找不到 downstreamTargets 的控件');
  const urls = urlInputsIn(control);
  assert.equal(urls.length, 2, '两条目标要渲染成两行');
  assert.equal(urls[0].props.value, '127.0.0.1:8080/onebot/v11/ws', '地址是 host:port/path 的统一样式');
  assert.equal(urls[1].props.value, '127.0.0.1:8654/onebot/v11/ws');
  const types = selectsIn(control);
  assert.equal(types.length, 2, '每行一个类型下拉');
  assert.deepEqual(types[0].children.map((option) => option.props.value), ['ws-dial', 'ws-listen', 'http-api', 'http-post']);
  assert.equal(types[0].props.value, 'ws-dial');
  assert.equal(types[1].props.value, 'ws-listen', '已有的类型要如实选中');
  assert.deepEqual(checkboxesIn(control).map((box) => box.props.checked), [true, false], '第二条是 enabled:false，勾选状态要如实显示');

  buttonsOf(control).find((button) => textOf(button) === '添加一个下游').props.onClick();
  const afterAdd = listControl(app.render());
  assert.equal(urlInputsIn(afterAdd).length, 3, '点「添加一个下游」要多一行');
  assert.equal(selectsIn(afterAdd)[2].props.value, 'ws-dial', '新行默认类型 = 拨号型');

  buttonsOf(listControl(app.render())).find((button) => textOf(button) === '删除').props.onClick();
  const afterDelete = urlInputsIn(listControl(app.render()));
  assert.equal(afterDelete.length, 2, '删一条要少一行');
  assert.equal(afterDelete[0].props.value, '127.0.0.1:8654/onebot/v11/ws', '删的是第一行');
  assert.deepEqual(app.mutations, [], '只是编辑，不该写任何东西');
});

await check('多下游行编辑器：保存写回同一个 JSON 字符串（type + address 的统一样式）', async () => {
  const app = boot(BASE_VALUE);
  const control = listControl(app.render());
  checkboxesIn(control)[1].props.onChange({ target: { checked: true } });
  urlInputsIn(listControl(app.render()))[1].props.onChange({ target: { value: '127.0.0.1:9999/onebot/v11/ws' } });
  buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存')).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const ops = JSON.parse(JSON.stringify(app.mutations.at(-1)));
  assert.deepEqual(ops.map((op) => op.path), [['downstreamTargets']]);
  assert.equal(typeof ops[0].value, 'string', 'schema 是字符串，写回的也必须是字符串');
  const parsed = JSON.parse(ops[0].value);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].type, 'ws-listen', '类型要写回');
  assert.equal(parsed[1].address, '127.0.0.1:9999/onebot/v11/ws', '地址要写回（含路径）');
  assert.ok(!('url' in parsed[1]), '写的是统一后的 address，不再写 url');
  assert.ok(!('enabled' in parsed[1]), '重新启用后不再写 enabled（缺省就是启用）');
  assert.equal(parsed[0].address, '127.0.0.1:8080/onebot/v11/ws', '没碰的那条一字不动');
});

await check('源码范围行编辑器：一条一行（备注 + 路径），能加能删，写回同一个 JSON 字符串（m14477）', async () => {
  const app = boot({ ...BASE_VALUE, code: { scopes: '[{"name":"下游A","path":"D:/a"},{"path":"D:/b"}]' } });
  const scopePathInputs = (node) => inList(node, (inner) => inner.type === 'input' && typeof inner.props?.placeholder === 'string' && inner.props.placeholder.startsWith('D:/'));
  const control = controlsFor(app.render()).get('code.scopes');
  assert.ok(control, '找不到 code.scopes 的控件');
  const paths = scopePathInputs(control);
  assert.equal(paths.length, 2, '两条范围要渲染成两行');
  assert.equal(paths[0].props.value, 'D:/a');
  assert.equal(paths[1].props.value, 'D:/b');
  const names = inList(control, (inner) => inner.type === 'input' && inner.props?.placeholder === '下游A（可空）');
  assert.deepEqual(names.map((input) => input.props.value), ['下游A', ''], '备注列要如实显示');

  buttonsOf(control).find((button) => textOf(button) === '添加一个范围').props.onClick();
  assert.equal(scopePathInputs(controlsFor(app.render()).get('code.scopes')).length, 3, '点「添加一个范围」要多一行');

  buttonsOf(controlsFor(app.render()).get('code.scopes')).find((button) => textOf(button) === '删除').props.onClick();
  assert.equal(scopePathInputs(controlsFor(app.render()).get('code.scopes')).length, 2, '删一条要少一行');

  scopePathInputs(controlsFor(app.render()).get('code.scopes'))[1].props.onChange({ target: { value: 'D:/c' } });
  buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存')).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const op = JSON.parse(JSON.stringify(app.mutations.at(-1))).find((row) => row.path.join('.') === 'code.scopes');
  assert.ok(op, '要写回 code.scopes');
  assert.equal(typeof op.value, 'string', 'schema 是字符串，写回的也必须是字符串');
  const parsed = JSON.parse(op.value);
  assert.deepEqual(parsed, [{ name: '', path: 'D:/b' }, { name: '', path: 'D:/c' }], '删的是第一行（下游A），剩下的备注照旧');
});

await check('源码范围写的是空数组时渲染成"0 条 + 添加按钮"（空 ≠ 找不到这一行）', () => {
  const app = boot({ ...BASE_VALUE, code: { scopes: '[]' } });
  const control = controlsFor(app.render()).get('code.scopes');
  assert.ok(control, 'code.scopes 必须始终渲染');
  assert.equal(inList(control, (inner) => inner.type === 'input' && String(inner.props?.placeholder || '').startsWith('D:/')).length, 0, '没配 = 0 条');
  assert.ok(buttonsOf(control).some((button) => textOf(button) === '添加一个范围'), '要有添加按钮');
});

await check('多下游列表编辑器：坏 JSON 不猜，退回文本框并说明原因', () => {
  const app = boot({ ...BASE_VALUE, downstreamTargets: '{坏 JSON' });
  const control = listControl(app.render());
  const texts = [];
  walk(control, (inner) => { for (const child of inner.children || []) if (typeof child === 'string') texts.push(child); });
  assert.ok(texts.join(' ').includes('不是合法 JSON 数组'), `要说明原因：${texts.join(' ')}`);
  const areas = inList(control, (inner) => inner.type === 'textarea');
  assert.equal(areas.length, 1, '坏值要能直接改');
  assert.equal(areas[0].props.value, '{坏 JSON', '原样给出来，不静默丢弃');
  assert.ok(!app.reports().some((row) => row.kind === 'render'), '坏值也不许把页面渲染炸掉');
});

await check('多下游列表编辑器：「以 JSON 编辑」能切出去再切回来', () => {
  const app = boot(BASE_VALUE);
  buttonsOf(app.render()).find((button) => textOf(button) === '以 JSON 编辑').props.onClick();
  const control = listControl(app.render());
  assert.equal(inList(control, (inner) => inner.type === 'textarea').length, 1, '切到 JSON 编辑后是文本框');
  const back = buttonsOf(control).find((button) => textOf(button) === '回到列表');
  assert.ok(back, '要有「回到列表」');
  back.props.onClick();
  assert.equal(urlInputsIn(listControl(app.render())).length, 2, '能切回行编辑');
});

await check('群白名单：额度按行配，「额度」面板里填口径/单价/限额/报数口径，写回同一串 JSON（m14190）', async () => {
  const groups = JSON.stringify([
    { id: '123456789', mode: 'active' },
    {
      id: '55555',
      mode: 'assist',
      quota: { enabled: true, unit: 'cost', currency: 'CNY', costPerDay: 5, price: { input: 3, cache: 0.3, output: 15 }, notice: 'percent', noticeCooldownMs: 300000 },
    },
  ]);
  const app = boot({ ...BASE_VALUE, agent: { mode: 'assist', groups, privates: '[]' } });
  const control = () => controlsFor(app.render()).get('agent.groups');
  assert.ok(control(), '群白名单必须渲染');
  const quotaToggles = () => buttonsOf(control()).filter((button) => textOf(button) === '额度' || textOf(button) === '收起额度');
  assert.equal(quotaToggles().length, 2, '每行一个「额度」开关（而不是把口径平铺成八列）');
  // 徽标：不配的那行说"不限额"，配了的那行一眼看出按钱、每日 5 CNY
  const spans = () => inList(control(), (inner) => inner.type === 'span' && typeof textOf(inner) === 'string');
  assert.ok(spans().some((span) => textOf(span).includes('不限额')), '没配的行要明说是不限额');
  assert.ok(spans().some((span) => textOf(span).includes('按钱') && textOf(span).includes('每日 5 CNY')), `配了的行要写出按钱与限额：${spans().map(textOf).join(' | ')}`);

  // 展开第二行：面板里现值如实显示
  quotaToggles()[1].props.onClick();
  const panel = () => inList(control(), (inner) => inner.type === 'label');
  const field = (name) => {
    const row = panel().find((label) => textOf(label.children[0] ?? {}) === name);
    assert.ok(row, `面板里找不到「${name}」这一行：${panel().map((label) => textOf(label.children[0] ?? {})).join(' | ')}`);
    return (row.children || [])[1];
  };
  assert.equal(field('启用额度').props.checked, true);
  assert.equal(field('计算方法').props.value, 'cost');
  assert.deepEqual(field('计算方法').children.map((option) => option.props.value), ['token', 'cost'], '口径只有这两个选项');
  assert.equal(field('每日上限（CNY）').props.value, '5', '按钱口径的每日上限读的是 costPerDay（输入框里是字符串）');
  assert.equal(field('输入单价（每百万 token）').props.value, '3');
  assert.equal(field('缓存单价（每百万 token）').props.value, '0.3');
  assert.equal(field('输出单价（每百万 token）').props.value, '15');
  assert.equal(field('报数口径').props.value, 'percent');
  assert.deepEqual(field('报数口径').children.map((option) => option.props.value), ['detail', 'percent', 'off']);
  assert.equal(field('报数冷却（秒）').props.value, '300', '毫秒 ↔ 秒换算给的是人能填的单位');
  assert.equal(field('超管 @ 豁免额度').props.checked, false);
  assert.equal(field('用尽后的行为').props.value, 'notice');

  // 改限额 → 保存 → 写回同一个 JSON 字符串，quota 挂在那一行上
  field('每日上限（CNY）').props.onChange({ target: { value: '9' } });
  field('报数冷却（秒）').props.onChange({ target: { value: '45' } });
  field('用尽时的回话').props.onChange({ target: { value: '' } });   // 清空不该写出数字 0（那会真发一个字面量"0"）
  buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存')).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const op = JSON.parse(JSON.stringify(app.mutations.at(-1))).find((row) => row.path.join('.') === 'agent.groups');
  assert.ok(op, '要写回 agent.groups');
  assert.equal(typeof op.value, 'string', 'schema 是字符串，写回的也必须是字符串');
  const parsed = JSON.parse(op.value);
  assert.ok(!('quota' in parsed[0]), '没勾启用的那一行不许带 quota（JSON 保持干净）');
  assert.equal(parsed[1].quota.costPerDay, 9, '数字要落成真数字');
  assert.equal(parsed[1].quota.noticeCooldownMs, 45000, '秒 → 毫秒');
  assert.equal(parsed[1].quota.price.output, 15, '没碰的单价照旧');
  assert.equal(parsed[1].quota.exhaustedReply, '', '清空就是空串（归一那一步再回默认，不是 0）');
  assert.equal(parsed[1].mode, 'assist', 'mode 不受影响');
  assert.equal(field('用尽时的回话').props.value, '', '设置页不替用户补默认值：框里就是空的，等重载配置时归一才回默认话术');
});

await check('群白名单：第一行没配额度，展开后勾上启用＋填上限就写进 quota（token 口径）', async () => {
  const groups = JSON.stringify([{ id: '123456789', mode: 'active' }, { id: '55555' }]);
  const app = boot({ ...BASE_VALUE, agent: { mode: 'assist', groups, privates: '[]' } });
  const control = () => controlsFor(app.render()).get('agent.groups');
  buttonsOf(control()).find((button) => textOf(button) === '额度').props.onClick();
  const panelRows = () => inList(control(), (inner) => inner.type === 'label');
  const field = (name) => {
    const row = panelRows().find((label) => textOf(label.children[0] ?? {}) === name);
    assert.ok(row, `找不到「${name}」：${panelRows().map((label) => textOf(label.children[0] ?? {})).join(' | ')}`);
    return (row.children || [])[1];
  };
  assert.equal(field('启用额度').props.checked, false, '默认没勾＝不限');
  assert.equal(field('计算方法').props.value, 'token', '默认按 token');
  assert.equal(field('每日上限（token）').props.value, '', '没配就是空的');
  field('启用额度').props.onChange({ target: { checked: true } });
  field('每日上限（token）').props.onChange({ target: { value: '200000' } });
  // 切成按钱：标签跟着换口径，写入的键也跟着换（tokensPerDay → costPerDay）
  field('计算方法').props.onChange({ target: { value: 'cost' } });
  assert.ok(panelRows().some((label) => textOf(label.children[0] ?? {}) === '每日上限（CNY）'), '切按钱后标签要换成币种');
  const costDay = panelRows().find((label) => textOf(label.children[0] ?? {}) === '每日上限（CNY）');
  assert.equal(costDay.children[1].props.value, '', '切口径后原来那个 token 限额不带过来（钱那条仍空＝不限）');
  costDay.children[1].props.onChange({ target: { value: '2.5' } });
  buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存')).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const parsed = JSON.parse(JSON.parse(JSON.stringify(app.mutations.at(-1))).find((row) => row.path.join('.') === 'agent.groups').value);
  assert.equal(parsed[0].quota.enabled, true);
  assert.equal(parsed[0].quota.unit, 'cost');
  assert.equal(parsed[0].quota.costPerDay, 2.5);
  assert.equal(parsed[0].quota.tokensPerDay, 200000, '切口径不清掉另一条：改回去还能接着用');
  assert.ok(!('quota' in parsed[1]), '没动过的第二行仍不带 quota');
});

await check('私聊白名单：额度面板同样在行内（和群一样，m14190）', () => {
  const privates = JSON.stringify([{ id: '10001', quota: { enabled: true, tokensPerDay: 1000, notice: 'off' } }]);
  const app = boot({ ...BASE_VALUE, agent: { mode: 'assist', groups: '[]', privates } });
  const control = controlsFor(app.render()).get('agent.privates');
  assert.ok(control, '私聊白名单必须渲染');
  const text = (() => { let out = ''; walk(control, (node) => { out += textOf(node); }); return out; })();
  assert.ok(text.includes('按 token · 每日 1000'), `私聊那行也要写出按 token 与限额：${text}`);});

await check('没默认值的项仍然渲染成空行（"没配"不等于"这一行不存在"）', () => {
  const withoutBoth = { ...BASE_VALUE };
  delete withoutBoth.upstreamMode;
  delete withoutBoth.upstreamAddress;
  delete withoutBoth.downstreamTargets;
  const app = boot(withoutBoth);
  const controls = controlsFor(app.render());
  // `m71864`：连接方式与地址取代了旧的两个地址框，它们才是"必须仍然在"的那两行。
  assert.ok(controls.has('upstreamMode'), '连接方式要仍在（否则永远没机会选）');
  assert.ok(controls.has('upstreamAddress'), '地址要仍在（否则永远没机会填）');
  assert.equal(controls.get('upstreamAddress').props.value, '', '没配 = 空，不是某个默认值');
  // 旧的两个地址框被取代了：不显示，但值还在（自动迁移要读）。
  assert.ok(!controls.has('upstreamListen'), '旧的 upstreamListen 不该再渲染');
  assert.ok(!controls.has('upstreamUrl'), '旧的 upstreamUrl 不该再渲染');
  const listCtl = controls.get('downstreamTargets');
  assert.ok(listCtl, '下游列表要仍在');
  assert.equal(urlInputsIn(listCtl).length, 0, '没配 = 0 条（不是默认的 []）');
});

await check('「恢复默认」按钮：上游地址与下游列表这两行不给，别的字段照旧', () => {
  const app = boot(BASE_VALUE, {
    user: {
      upstreamAddress: '127.0.0.1:14514/onebot/v11/ws',
      downstreamTargets: '[{"type":"ws-dial","address":"127.0.0.1:8080/onebot/v11/ws","selfId":"30001"}]',
      vision: { mode: 'describe' },
    },
  });
  const withReset = [];
  walk(app.render(), (node) => {
    if (node.type !== 'div' || !Array.isArray(node.children)) return;
    const label = node.children[0];
    if (!label || label.type !== 'div' || !Array.isArray(label.children)) return;
    const key = keyOfLabel(label);
    if (typeof key !== 'string') return;
    const actions = node.children[2];
    const texts = [];
    walk(actions, (inner) => { for (const child of inner.children || []) if (typeof child === 'string') texts.push(child); });
    if (texts.includes('恢复默认')) withReset.push(key);
  });
  assert.ok(!withReset.includes('upstreamAddress'), '上游地址不该有「恢复默认」');
  assert.ok(!withReset.includes('downstreamTargets'), '下游列表不该有「恢复默认」');
  assert.ok(withReset.includes('vision.mode'), '别的字段仍然要有「恢复默认」');
});

await check('凭据被宿主脱敏删掉后自己补行：不然"没地方填 key"，且徽章要按 view.secrets 说真话', async () => {
  // 真事故 #6：宿主 `settings.describe({ redactSecrets: true })` 对 `role('secret')` 字段
  // 是**从值里删掉**（redact.js 的 walker `if (stripped !== void 0) rebuilt[key] = stripped`），
  // 所以 `imageGen.apiKey` 在 snap.value 里根本不存在 → 不补行的话这一行整行消失。
  const value = {
    ...BASE_VALUE,
    imageGen: { enabled: true, model: 'doubao-seedream-5.0-pro', baseUrl: 'https://ark.example/api' },
  };
  const app = boot(value, {
    secrets: [
      { path: ['imageGen', 'apiKey'], set: false },
      { path: ['anime', 'recognizeToken'], set: true },
    ],
  });
  const controls = controlsFor(app.render());
  assert.ok(controls.has('imageGen.apiKey'), '凭据行不能消失（这是"设置里没地方配 key"的根因）');
  assert.equal(controls.get('imageGen.apiKey').props.value, '', '宿主不回显明文，框里永远是空');
  assert.equal(controls.get('imageGen.apiKey').props.type, 'password', '凭据框该是密码框');
  const labels = labelsFor(app.render());
  assert.ok(labels.get('imageGen.apiKey').includes('凭据未设置'), `没设过要如实说：${labels.get('imageGen.apiKey')}`);
  assert.ok(labels.get('anime.recognizeToken').includes('凭据已设置'), '设过要如实说（用 snap.user 判断会误报未设置）');
  assert.ok(labels.get('imageGen.apiKey').includes('API Key'), '补出来的行也要有人话标签');

  // 填一个 → 保存 → op 要落到正确的 path
  controls.get('imageGen.apiKey').props.onChange({ target: { value: 'sk-test' } });
  const save = buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存'));
  assert.ok(save, '找不到保存按钮');
  save.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    JSON.parse(JSON.stringify(app.mutations)),
    [[{ op: 'set', path: ['imageGen', 'apiKey'], value: 'sk-test' }]],
  );

  // 留空 = 不改：不能把空串当成"把凭据清空"写回去
  const app2 = boot(value, { secrets: [{ path: ['imageGen', 'apiKey'], set: true }] });
  controlsFor(app2.render()).get('imageGen.apiKey').props.onChange({ target: { value: '' } });
  const save2 = buttonsOf(app2.render()).find((button) => textOf(button).startsWith('保存'));
  save2.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(app2.mutations, [], '留空的凭据不该写回任何东西');
});

// 设置页的模型两行（m024193）：`agent.defaultModel` / `defaultVisionModel` 从 DSH 的
// 模型清单里下拉选，`defaultReasoningEffort` / `defaultVisionReasoningEffort` 只在**配对模型
// 自己声明了档位**时才是下拉——已确认没档位与查不到清单要区分。
const MODEL_CATALOG = {
  ok: true,
  providers: [
    { id: 'prov-a', name: 'Provider A', models: [{ id: 'm-reason', name: 'M Reason', inputModalities: ['text', 'image'] }, { id: 'm-plain', name: 'M Plain', inputModalities: ['text'] }] },
    { id: 'prov-b', name: 'Provider B', models: [{ id: 'only-one', name: 'Only One', vision: false }] },
  ],
  models: [],
  efforts: [],
  defaultEffort: '',
  note: '',
};
const EFFORTS = {
  // 路由按 `?provider=&model=` 两个独立参数回话，key 就是 model id。
  'm-reason': { ok: true, providers: [], models: [], efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高', description: '适合复杂任务' }], defaultEffort: 'low', note: '' },
  'm-plain': { ok: true, providers: [], models: [], efforts: [], defaultEffort: '', note: '该模型没有声明思考强度（只能留空）' },
};
const catalogFetch = async (url) => {
  const text = String(url ?? '');
  const asked = new URL(text, 'http://localhost').searchParams;
  const payload = text.includes('model=')
    ? (EFFORTS[asked.get('model')] ?? { ok: true, efforts: [], defaultEffort: '', note: '' })
    : MODEL_CATALOG;
  return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
};
const MODEL_VALUE = {
  ...BASE_VALUE,
  agent: { mode: 'assist', defaultModel: '', defaultVisionModel: '', defaultReasoningEffort: '', defaultVisionReasoningEffort: '' },
};

await check('模型两行从 DSH 清单出下拉；档位只列配对模型声明的那些', async () => {
  const app = boot(MODEL_VALUE, { fetchImpl: catalogFetch });
  // 一轮只推进一步：挂载标志 → 取清单 → 取档位，所以每次要状态都跑够两轮。
  const next = async () => { await app.settle(); await app.settle(); return app.render(); };
  const controls = controlsFor(await next());

  const model = controls.get('agent.defaultModel');
  assert.ok(model, '找不到 agent.defaultModel 这一行');
  assert.equal(model.type, 'select', '取到清单后模型行应该是下拉');
  const values = optionValues(model);
  assert.ok(values.includes('prov-a/m-reason'), `下拉里要有清单里的模型：${JSON.stringify(values)}`);
  assert.ok(values.includes('prov-b/only-one'));
  assert.ok(optionLabels(model).some((label) => label.includes('可看图')), '能看图的模型要标出来');
  // 末尾仍然是"自定义…"：清单可能少列某个模型（那个 provider 拉失败、或宿主目录不全），
  // 手写一个仍然得能进去——这是全页统一的逃生口，模型行也不例外。
  assert.equal(optionValues(model).at(-1), '__custom__');
  assert.equal(optionValues(model).at(0), '', '第一档永远是"跟 DSH 系统默认"');

  // 还没配模型时：两个档位行都退回文本框，且要说明"没选模型"。
  assert.equal(controls.get('agent.defaultReasoningEffort').type, 'input', '没选模型时不该编出档位下拉');

  // 选了声明了 reasoning 的模型 → 档位变下拉，且只有它自己那两个。
  controls.get('agent.defaultModel').props.onChange({ target: { value: 'prov-a/m-reason' } });
  const effort = controlsFor(await next()).get('agent.defaultReasoningEffort');
  assert.equal(effort.type, 'select', '配对模型声明了档位就该是下拉');
  assert.deepEqual(optionValues(effort), ['', 'low', 'high'], '只列真实支持的档位和默认，不引导填写宿主会拒绝的值');
  assert.deepEqual(optionLabels(effort).slice(1, 3), ['低', '高'], '档位显示宿主给的人话名字，不是裸 id');
  assert.equal(effort.props.value, '', '还没选过档位：先显示留空（=跟宿主默认）');
  assert.match(optionLabels(effort)[0], /模型默认.*低/);
  effort.props.onChange({ target: { value: 'high' } });
  assert.match(hintFor(app.render(), 'agent.defaultReasoningEffort'), /high.*适合复杂任务/);

  // 模型没声明档位 → 显示旧值并引导清空，不再允许保存旧档。
  controlsFor(app.render()).get('agent.defaultModel').props.onChange({ target: { value: 'prov-a/m-plain' } });
  const back = controlsFor(await next());
  assert.equal(back.get('agent.defaultReasoningEffort').props.disabled, true);
  assert.equal(back.get('agent.defaultReasoningEffort').props.value, 'high', '原值保留到确认，不静默改掉');
  assert.match(hintFor(app.render(), 'agent.defaultReasoningEffort'), /m-plain.*未声明.*high/);
  buttonsOf(app.render()).find((b) => textOf(b).startsWith('保存')).props.onClick();
  assert.equal(app.mutations.length, 0, '不能存下已知不兼容的组合');
  buttonsOf(app.render()).find((b) => textOf(b) === '使用默认档').props.onClick();
  assert.match(hintFor(app.render(), 'agent.defaultReasoningEffort'), /m-plain.*思考档位/);
  const save = buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存'));
  save.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const ops = app.mutations.flat().reduce((acc, op) => {
    acc[op.path.join('.')] = op.value;
    return acc;
  }, {});
  assert.equal(ops['agent.defaultModel'], 'prov-a/m-plain');
  assert.equal(ops['agent.defaultReasoningEffort'], '');

  const reports = app.reports().map((row) => row.kind);
  assert.ok(!reports.includes('render'), `渲染不该出错：${JSON.stringify(app.reports())}`);
});

await check('跟随系统时也能直接选择强度：聊天和识图独立，搜索成对出现，写回不固定模型', async () => {
  const catalog = { ...MODEL_CATALOG, defaultSelection: { provider: 'prov-a', model: 'm-reason', reasoningEffort: 'high' } };
  const app = boot(MODEL_VALUE, { fetchImpl: async (url) => String(url).endsWith('/llm-models')
    ? { ok: true, json: async () => catalog } : catalogFetch(url) });
  await app.settle();
  await app.settle();
  await new Promise((r) => setImmediate(r));
  const tree = app.render();
  const controls = controlsFor(tree);
  assert.deepEqual([...controls.keys()].filter((k) => k.startsWith('agent.default')), [
    'agent.defaultModel', 'agent.defaultReasoningEffort', 'agent.defaultVisionModel', 'agent.defaultVisionReasoningEffort',
  ]);
  assert.match(optionLabels(controls.get('agent.defaultModel'))[0], /prov-a\/m-reason/);
  assert.match(optionLabels(controls.get('agent.defaultReasoningEffort'))[0], /跟随 DSH.*高/);
  assert.match(optionLabels(controls.get('agent.defaultVisionReasoningEffort'))[0], /模型默认.*低/);
  controls.get('agent.defaultReasoningEffort').props.onChange({ target: { value: 'low' } });
  controls.get('agent.defaultVisionReasoningEffort').props.onChange({ target: { value: 'high' } });
  inList(tree, (n) => n.type === 'input' && n.props.type === 'search')[0].props.onChange({ target: { value: '聊天思考强度' } });
  const filtered = controlsFor(app.render());
  assert.ok(filtered.has('agent.defaultModel') && filtered.has('agent.defaultReasoningEffort'));
  assert.ok(!filtered.has('agent.defaultVisionModel'));
  buttonsOf(app.render()).find((b) => textOf(b).startsWith('保存')).props.onClick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(Object.fromEntries(app.mutations.flat().map((op) => [op.path.join('.'), op.value])), {
    'agent.defaultReasoningEffort': 'low', 'agent.defaultVisionReasoningEffort': 'high',
  });
});

await check('档位查询保留模型名中的斜杠；查询失败可以原地重试，保留旧档直到用户换档', async () => {
  const route = 'prov-a/team/model';
  const appValue = { ...MODEL_VALUE, agent: { ...MODEL_VALUE.agent, defaultModel: route, defaultReasoningEffort: 'old' } };
  let retry = false;
  const requests = [];
  const app = boot(appValue, { fetchImpl: async (url) => {
    const args = new URL(url, 'http://localhost').searchParams;
    if (!args.has('model')) return catalogFetch(url);
    requests.push([args.get('provider'), args.get('model')]);
    return { ok: true, json: async () => retry ? EFFORTS['m-reason'] : { ok: false, note: '暂不可用' } };
  } });
  const update = async () => { await app.settle(); await new Promise((r) => setImmediate(r)); return app.render(); };
  const failed = await update();
  assert.match(hintFor(failed, 'agent.defaultReasoningEffort'), /暂不可用/);
  retry = true;
  buttonsOf(failed).find((b) => textOf(b) === '重试档位').props.onClick();
  const tree = await update();
  assert.ok(requests.length >= 2 && requests.every(([p, m]) => p === 'prov-a' && m === 'team/model'));
  const effort = controlsFor(tree).get('agent.defaultReasoningEffort');
  assert.equal(effort.props.value, 'old', '不在选项里的值不能伪装成默认');
  assert.ok(optionValues(effort).includes('low'));
  effort.props.onChange({ target: { value: 'low' } });
  assert.doesNotMatch(hintFor(app.render(), 'agent.defaultReasoningEffort'), /未声明/);
});

/** 人设库（`m23678`）：设置页要有下拉选默认人设 + 选中那一条的 JSON 编辑窗口。 */
const PERSONA_VALUE = {
  ...BASE_VALUE,
  persona: { enabled: true, defaultName: '小助手', presets: '[]' },
};
const personaPayload = (over = {}) => ({
  ok: true,
  defaultName: '小助手',
  presets: [
    { name: '小助手', role: '友好的群聊助手', knowledges: ['别客套'], hidden: false },
    { name: '严肃', role: '说话很简短', knowledges: [], hidden: false },
  ],
  note: '',
  ...over,
});

await check('人设通道取不到时：面板给说明，页面照旧渲染', async () => {
  // 先跑降级这条：`personaCache` 是模块级的（同一页反复进出不该每次都问宿主），
  // 成功那份一旦缓存下来，后面这条就读不到失败了。
  const app = boot(PERSONA_VALUE, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, presets: [], note: '人设服务不可用' }) }),
  });
  // `settle()` 只等 effect 同步返回，而这里 effect 里是 `void fetch(...).then(...)`，
  // 所以要再推一轮（与模型清单那几条同样的写法）。
  await app.settle();
  await app.settle();
  const tree = app.render();
  let text = '';
  walk(tree, (node) => { text += textOf(node); });
  assert.ok(text.includes('人设服务不可用'), `要原样显示宿主给的说明：${text.slice(0, 200)}`);
  assert.ok(!app.reports().some((row) => row.kind === 'render'), '降级路径也不该报渲染错');
});

await check('人设：下拉选默认人设、JSON 窗口改选中的那一条（都走运行时那本库）', async () => {
  const calls = [];
  let reply = personaPayload();
  const app = boot(PERSONA_VALUE, {
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url ?? ''), init: init || null });
      if (init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.op === 'set-default') reply = personaPayload({ defaultName: body.name });
        if (body.op === 'save') reply = personaPayload({ presets: [...personaPayload().presets, { name: body.preset.name, role: body.preset.role, knowledges: body.preset.knowledges, hidden: false }] });
        return { ok: true, status: 200, json: async () => reply };
      }
      return { ok: true, status: 200, json: async () => reply };
    },
  });
  const next = async () => { await app.settle(); await app.settle(); return app.render(); };
  let tree = await next();

  // 面板在位：说明改的是运行时那本库（`m24027` 起配置项那两个种子键已删，
  // 文案改成"跟 /presets、/set_preset 同一份、改完立即生效"）。
  let panelText = '';
  walk(tree, (node) => { panelText += textOf(node); });
  assert.ok(panelText.includes('人设库（运行时'), `人设面板没渲染：${panelText.slice(0, 200)}`);
  assert.ok(panelText.includes('改完立即生效'), '要说清改的是运行时库、立即生效');
  assert.ok(!panelText.includes('种子'), '配置种子那条路已经删了，别再提它');

  // 下拉：列出库里的人设，当前默认被选中。
  let select = null;
  walk(tree, (node) => { if (!select && node.type === 'select' && optionValues(node).includes('小助手')) select = node; });
  assert.ok(select, '找不到人设下拉');
  assert.deepEqual(optionValues(select), ['小助手', '严肃'], '下拉只列不隐藏的人设');
  assert.equal(select.props.value, '小助手', '选中的应该就是当前默认');

  // 切默认 → POST set-default，回执就地刷新（不再发一次 GET）。
  select.props.onChange({ target: { value: '严肃' } });
  await new Promise((resolve) => setImmediate(resolve));
  const posted = calls.filter((call) => call.init && call.init.method === 'POST');
  assert.equal(posted.length, 1, '切默认要发一次 POST');
  assert.deepEqual(JSON.parse(posted[0].init.body), { op: 'set-default', name: '严肃' });
  tree = await next();
  let after = null;
  walk(tree, (node) => { if (!after && node.type === 'select' && optionValues(node).includes('严肃')) after = node; });
  assert.equal(after.props.value, '严肃', '切完之后下拉要跟着变（回执即最新状态）');

  // 「编辑 JSON」打开窗口，预填选中那一条的完整内容。
  buttonsOf(tree).find((button) => textOf(button) === '编辑 JSON').props.onClick();
  tree = app.render();
  let area = null;
  walk(tree, (node) => { if (!area && node.type === 'textarea') area = node; });
  assert.ok(area, '点「编辑 JSON」应该弹出编辑窗口');
  const seeded = JSON.parse(area.props.value);
  assert.deepEqual(seeded, { name: '严肃', role: '说话很简短', knowledges: [] }, '窗口里要预填选中那一条');

  // 改 JSON 再保存 → POST save，payload 就是窗口里的内容。
  area.props.onChange({ target: { value: JSON.stringify({ name: '严肃', role: '说话极简，能一个字就一个字', knowledges: ['别寒暄'] }) } });
  // 页面上还有顶栏那个「保存」（配置项），所以取**最后一个**——弹窗在树尾。
  buttonsOf(app.render()).filter((button) => textOf(button) === '保存').pop().props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const saves = calls.filter((call) => call.init && call.init.method === 'POST').map((call) => JSON.parse(call.init.body));
  const saveOp = saves.find((body) => body.op === 'save');
  assert.deepEqual(saveOp, {
    op: 'save',
    preset: { name: '严肃', role: '说话极简，能一个字就一个字', knowledges: ['别寒暄'] },
  }, '保存要原样带上 name / role / knowledges');
  // 存完窗口自己关掉（不用用户再点一次取消）。
  tree = await next();
  let stillOpen = false;
  walk(tree, (node) => { if (node.type === 'textarea' && String(node.props.value || '').includes('说话极简')) stillOpen = true; });
  assert.equal(stillOpen, false, '保存成功之后窗口应该关闭');

  // JSON 写坏时**不发请求**，就地报错——把半截 JSON 发上去只会换来一个 400。
  buttonsOf(tree).find((button) => textOf(button) === '编辑 JSON').props.onClick();
  tree = app.render();
  walk(tree, (node) => { if (node.type === 'textarea') area = node; else area = area || null; });
  let textareaNow = null;
  walk(tree, (node) => { if (!textareaNow && node.type === 'textarea') textareaNow = node; });
  textareaNow.props.onChange({ target: { value: '{ 不是 JSON' } });
  const before = calls.length;
  buttonsOf(app.render()).filter((button) => textOf(button) === '保存').pop().props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, before, '写坏的 JSON 不该发出去');
  let errText = '';
  walk(app.render(), (node) => { errText += textOf(node); });
  assert.ok(errText.includes('不是合法 JSON'), '要就地说明哪里坏了');

  const reports = app.reports().map((row) => row.kind);
  assert.ok(!reports.includes('render'), `人设面板不该让整页渲染出错：${JSON.stringify(app.reports())}`);
});

await check('取不到清单时安静退回手写框，并说明宿主没给出清单', async () => {
  const app = boot(MODEL_VALUE, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, note: '宿主没有 llm 服务', providers: [], models: [], efforts: [] }) }),
  });
  const controls = controlsFor(await app.settle());
  assert.equal(controls.get('agent.defaultModel').type, 'input', '取不到清单就该退回手写');
  assert.ok(controls.has('agent.defaultReasoningEffort'), '档位行不许消失');
  const reports = app.reports().map((row) => row.kind);
  assert.ok(!reports.includes('render'), '降级路径也不该报错');
});

await check('凭据的三个落点都认：命名空间那层（真宿主形状）、表单单据那层、view 顶层', () => {
  // 真宿主把 `secrets` 放在 `describe()` 的命名空间条目里；不同版本/不同服务也可能塞在
  // 表单快照或 `view` 顶层。三处都认，才不至于"又一次整行消失"。
  const value = { ...BASE_VALUE, imageGen: { enabled: true, model: 'm', baseUrl: 'https://ark.example/api' } };
  const nsOnly = boot(value, { secrets: [{ path: ['imageGen', 'apiKey'], set: false }] });
  assert.ok(controlsFor(nsOnly.render()).has('imageGen.apiKey'), '命名空间那层的 secrets 要认（真宿主就是这一种）');

  const snapOnly = boot(value, { snapSecrets: [{ path: ['imageGen', 'apiKey'], set: true }] });
  assert.ok(controlsFor(snapOnly.render()).has('imageGen.apiKey'), '表单快照里的 secrets 也要认');

  const none = boot(value);
  assert.ok(!controlsFor(none.render()).has('imageGen.apiKey'), '宿主一句都没说时不许凭空造一行（那才是编）');
});

await check('读不到 configForms 时安静降级（页面给出文字，不抛）', () => {
  // 真事故的形态：读没 inject 的服务是**抛**（`reflect.ts:144`），apply 再把它放出去
  // 就把整个 App 拖死。这里照"属性 getter 直接抛"的形态跑一遍降级路径。
  const app = boot(BASE_VALUE, { withForms: false, value2Throw: true });
  const tree = app.render();
  const texts = [];
  walk(tree, (node) => { for (const child of node.children || []) if (typeof child === 'string') texts.push(child); });
  const joined = texts.join(' ');
  assert.ok(joined.includes('configForms'), `要如实说明宿主没提供配置表单服务：${joined.slice(0, 200)}`);
  const reports = app.reports();
  assert.ok(!reports.some((row) => row.kind === 'apply'), `读不到 configForms 不该让 apply 抛：${JSON.stringify(reports)}`);
  assert.ok(reports.some((row) => row.kind === 'configForms'), '读失败要上报（分诊依据）');
});

await check('选了服务商就藏掉地址/形状，模型留着；别家的参数也不露（`m29830` / `m30480`）', () => {
  const value = {
    ...BASE_VALUE,
    tts: { provider: 'mimo', url: 'https://old.example/v1/audio/speech', shape: 'speech', model: 'mimo-v2.5-tts', voice: 'zh_female_01', appId: 'a', cluster: 'c', groupId: 'g', resourceId: 'r' },
  };
  const app = boot(value);
  const hidden = controlsFor(app.render());
  for (const key of ['tts.url', 'tts.shape']) {
    assert.ok(!hidden.has(key), `provider=mimo 时 ${key} 不该出现（地址与形状由预设决定）`);
  }
  // 每个服务商都要能选模型（同一家有 hd/turbo、voicedesign/tts 这些档）。
  assert.ok(hidden.has('tts.model'), 'provider=mimo 时 tts.model 必须留着');
  // 别家的参数一个都不许露出来。
  for (const key of ['tts.appId', 'tts.cluster', 'tts.groupId', 'tts.resourceId']) {
    assert.ok(!hidden.has(key), `provider=mimo 时 ${key} 是别家的参数，不该出现`);
  }
  assert.ok(!hidden.has('tts.plugin.tool'), '插件工具名只对 plugin 有意义');
  assert.ok(hidden.has('tts.voice'), '音色不在预设里，必须一直能改');
  assert.ok(hidden.has('tts.provider'), '服务商自己当然要在');

  // **跟着下拉立即变**，不等保存：否则选完还要再保存一次才消失，等于又让人猜一次。
  hidden.get('tts.provider').props.onChange({ target: { value: 'doubao' } });
  const doubao = controlsFor(app.render());
  for (const key of ['tts.appId', 'tts.cluster']) assert.ok(doubao.has(key), `provider=doubao 时 ${key} 要出现`);
  assert.ok(!doubao.has('tts.groupId'), 'provider=doubao 时 MiniMax 的 groupId 不该出现');
  assert.ok(!doubao.has('tts.resourceId'), 'provider=doubao 时方舟的 resourceId 不该出现');

  doubao.get('tts.provider').props.onChange({ target: { value: 'custom' } });
  const shown = controlsFor(app.render());
  for (const key of ['tts.url', 'tts.shape', 'tts.model']) {
    assert.ok(shown.has(key), `切回 custom 后 ${key} 要回来`);
  }
  for (const key of ['tts.appId', 'tts.cluster', 'tts.groupId', 'tts.resourceId']) {
    assert.ok(shown.has(key), `切回 custom 后 ${key} 要给出来（手填的人得找得到地方）`);
  }
  assert.equal(String(shown.get('tts.url').props.value), 'https://old.example/v1/audio/speech', '旧值没被清掉，切回来还在');
});

await check('能力白名单：勾选即写入 JSON；danger 的项不会混进 write 表', async () => {
  const app = boot(BASE_VALUE);
  const control = controlsFor(app.render()).get('capability.writeAllow');
  assert.ok(control, '找不到 capability.writeAllow 的控件');
  const boxes = checkboxesIn(control);
  assert.ok(boxes.length >= 16, `要渲染出勾选项，实际 ${boxes.length} 个`);
  assert.equal(boxes[0].props.checked, false, '默认一个都不放行');
  assert.equal(textOf(inList(control, (n) => n.type === 'strong')[0]), '全部放行（*）', '第一项是全放行开关');

  const labelOf = (value) => inList(control, (n) => n.type === 'label' && n.props?.title === value)[0];
  assert.ok(labelOf('delete_msg'), 'write 表里要有「撤回消息」');
  assert.ok(labelOf('send_*'), 'write 表里要有「一切发送」通配');
  assert.ok(!labelOf('set_group_ban'), '禁言是 danger 级，不该出现在 write 表里（勾了也没用）');
  assert.ok(!labelOf('.handle_quick_operation'), '隐藏接口是 danger 级');

  labelOf('delete_msg').children[0].props.onChange({ target: { checked: true } });
  control.children && null;
  const dangerCtl = controlsFor(app.render()).get('capability.dangerAllow');
  assert.ok(inList(dangerCtl, (n) => n.type === 'label' && n.props?.title === 'set_group_ban')[0], 'danger 表里要有「禁言成员」');

  buttonsOf(app.render()).find((button) => textOf(button).startsWith('保存')).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const ops = JSON.parse(JSON.stringify(app.mutations.at(-1)));
  const writes = ops.filter((op) => op.path.join('.') === 'capability.writeAllow');
  assert.equal(writes.length, 1, '勾一下只写这一个字段');
  assert.equal(typeof writes[0].value, 'string', 'schema 是字符串，写回的也必须是字符串');
  assert.deepEqual(JSON.parse(writes[0].value), ['delete_msg'], '勾上撤回 = 数组里只剩它');
});

const findNode = (tree, pred) => {
  let found;
  walk(tree, (node) => { if (!found && pred(node)) found = node; });
  return found;
};
const buttonFor = (tree, label) => buttonsOf(tree).find((node) => textOf(node) === label);
const treeText = (tree) => {
  const text = [];
  walk(tree, (node) => text.push(textOf(node)));
  return text.join(' ');
};
const byClass = (tree, name) => findNode(tree, (node) => node.props.className?.split(' ').includes(name));

await check('运维面板：会话键、权限预览、失败队列三块都在，路径与路由同源', () => {
  assert.ok(/HUB_OPS_PATH\s*=\s*'\/onebot-hub\/ops'/.test(clientText), '前端路径要写死这一个');
  const routeText = fs.readFileSync(path.join(root, 'lib', 'ops', 'route.js'), 'utf8');
  assert.ok(routeText.includes("export const OPS_PATH = '/onebot-hub/ops'"), '路由与前端必须同一个路径');
  assert.ok(/failures:\s*Array\.isArray\(body && body\.failures\)/.test(clientText), '快照里要带上失败队列');
  assert.ok(/op: 'replay'/.test(clientText) && /op: 'forget_failure'/.test(clientText), '两个按钮的动作名要对得上路由');
  const app = boot(BASE_VALUE, { showAll: false });
  assert.equal(findNode(app.render(), (node) => node.type === 'input' && node.props.placeholder === 'group:123456 或 private:10001'), undefined);
  buttonFor(app.render(), '运维').props.onClick();
  assert.ok(treeText(app.render()).includes('权限与数据'), '运维分类内有独立面板');
  assert.ok(/'暂停'/.test(clientText) && /'恢复'/.test(clientText), '任务台账要有暂停/恢复');
});

await check('运维：独立翻页、会话筛选与复位、时间本地化、导出错误不当成功', async () => {
  const nextAt = '2027-01-15T22:35:40.000Z';
  const scope = 'group:111';
  const requests = [];
  const app = boot(BASE_VALUE, { showAll: false, fetchImpl: async (url, init) => {
    if (!url.startsWith('/onebot-hub/ops')) return { ok: false };
    const body = JSON.parse(init.body || '{}');
    const selected = body.scope || new URL(url, 'http://localhost').searchParams.get('scope') || '';
    requests.push([body.op || 'get', selected]);
    if (body.op === 'export') return { ok: false, status: 503 };
    return { ok: true, json: async () => ({
      ok: true, scope: selected, inventory: selected ? { ok: true } : null, sessions: [{ key: scope }],
      tasks: Array.from({ length: selected ? 1 : 13 }, (_, i) => ({ id: `tsk_${i}`, title: `任务-${i}`, nextAt })),
      failures: Array.from({ length: 24 }, (_, i) => ({ id: `f${i}`, text: `记录-${i}`, scope })),
      result: body.op ? { ok: true } : null,
    }) };
  } });
  await app.settle();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  buttonFor(app.render(), '运维').props.onClick();
  const widget = label => findNode(app.render(), n => n.props['aria-label'] === label);
  const text = () => treeText(app.render());
  assert.ok(text().includes(new Date(nextAt).toLocaleString('zh-CN', { hour12: false })));
  assert.doesNotMatch(text(), /任务-12|记录-23/);
  widget('定时任务下一页').props.onClick();
  for (let i = 0; i < 2; i++) widget('发送失败或未确认下一页').props.onClick();
  assert.match(text(), /任务-12/);
  assert.match(text(), /记录-23/);
  assert.equal(widget('发送失败或未确认下一页').props.disabled, true);
  widget('选择运维会话').props.onChange({ target: { value: scope } });
  buttonFor(app.render(), '盘点').props.onClick();
  await tick();
  assert.match(text(), /定时任务（group:111 · 1 条）/);
  assert.match(text(), /记录-0/);
  buttonFor(app.render(), '重放').props.onClick();
  await tick();
  assert.deepEqual(requests.at(-1), ['replay', scope]);
  buttonFor(app.render(), '导出').props.onClick();
  await tick();
  assert.match(text(), /运维通道返回 503/);
  assert.doesNotMatch(text(), /操作完成/);
  buttonFor(app.render(), '全部会话').props.onClick();
  await tick();
  assert.equal(widget('运维会话键').props.value, '');
  assert.match(text(), /定时任务（全部会话 · 13 条）/);
});

await check('设置默认连接页，跨分类搜索，切换分类不丢草稿', async () => {
  const app = boot({ ...BASE_VALUE, upstreamType: 'onebot' }, { showAll: false });
  let tree = app.render();
  let controls = controlsFor(tree);
  assert.ok(buttonFor(tree, '连接').props['aria-pressed']);
  assert.ok(controls.has('upstreamType'));
  assert.ok([...controls.keys()].indexOf('upstreamType') < [...controls.keys()].indexOf('upstreamMode'));
  assert.ok(!controls.has('agent.mode'));
  buttonFor(tree, 'Agent 与权限').props.onClick();
  controlsFor(app.render()).get('agent.mode').props.onChange({ target: { value: 'active' } });
  tree = app.render();
  const search = (page) => findNode(page, (node) => node.type === 'input' && node.props.type === 'search');
  search(tree).props.onChange({ target: { value: 'vision.mode' } });
  tree = app.render();
  assert.ok(controlsFor(tree).has('vision.mode'), '不应局限于所选分类');
  search(tree).props.onChange({ target: { value: '' } });
  assert.equal(controlsFor(app.render()).get('agent.mode').props.value, 'active');
  buttonFor(app.render(), '运维').props.onClick();
  buttonFor(app.render(), '保存 1 项').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.mutations[0][0].path.join('.'), 'agent.mode');
});

await check('日志终端快照接实时，筛选叠加、暂停滚动、设置返回、断流与卸载', async () => {
  const sid = 'abcdefff-0000-4000-a000-000000000001';
  const sid2 = 'abcdefff-0000-4000-a000-000000000002';
  const sources = [];
  const timers = new Map();
  const written = [];
  let ts = 0;
  class Source {
    constructor(url) { this.url = url; this.handlers = {}; this.readyState = 0; sources.push(this); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    send(name, data, lastEventId = '') {
      (name === 'message' ? this.onmessage : this.handlers[name])({ data: JSON.stringify(data), lastEventId });
    }
    close() { this.closed = true; }
  }
  const row = (seq, more = {}) => ({ seq, kind: 'upstream', sessionKey: 'group:12345', action: 'message/group', summary: `行 ${seq}`, ...more });
  const app = boot(BASE_VALUE, {
    globals: { EventSource: Source, setTimeout: (fn, ms) => (timers.set(++ts, { fn, ms }), ts), clearTimeout: (id) => timers.delete(id) },
    fetchImpl: async (url) => ({ ok: true, json: async () => {
      written.push(url);
      return { ok: true, streamId: sid, rows: [row(1), row(2)], stats: { size: 2, limit: 2000 } };
    } }),
  });
  const main = app.main();
  const workbench = () => { app.reset('main'); return main(); };
  const terminalNode = (tree) => byClass(tree, 'oh-workbench-pane').children[0];
  const terminal = (tree = workbench()) => {
    const el = terminalNode(tree);
    app.reset('terminal');
    return el.type(el.props);
  };
  const start = terminal();
  const startEffect = app.effects.at(-2);
  const stop = startEffect();
  await new Promise((resolve) => setImmediate(resolve));
  const panes = (tree) => tree.children.filter((node) => node.props?.className?.includes('oh-workbench-pane'));
  const output = (tree) => byClass(tree, 'oh-terminal-output');
  const labels = (tree) => output(tree).children.filter((wrap) => wrap.children[0]?.type === 'button').map((wrap) => wrap.children[0].props.title);
  const select = (tree, name) => findNode(tree, (node) => node.props['aria-label'] === name);
  const doc = { scrollTop: 0, scrollHeight: 600, clientHeight: 100 };
  output(start).props.ref(doc);
  app.effects.at(-1)();
  assert.equal(doc.scrollTop, 600, '挂载时跟随底部');
  assert.equal(written.filter((url) => url === '/onebot-hub/log/recent?n=500').length, 1);
  assert.equal(sources[0].url, `/onebot-hub/log/stream?after=2&stream=${sid}`);
  sources[0].onopen();
  const send = (line) => sources[0].send('message', line, `${sid}:${line.seq}`);
  const tick = (ms) => { for (const [id, job] of [...timers]) if (job.ms === ms) { timers.delete(id); job.fn(); } };
  send(row(2)); // 快照与推送重叠时不重复。
  send(row(3, { kind: 'downstream', sessionKey: 'down:bot', ok: false, action: 'send_group_msg', summary: '未连接', detail: { params: { group_id: 12345, message_id: 7012 } } }));
  send(row(4, { kind: 'downstream', ok: true, summary: '新操作' }));
  tick(40);
  assert.deepEqual(labels(terminal()).map((title) => title.match(/行 [12]|未连接|新操作/)[0]), ['行 1', '行 2', '未连接', '新操作']);
  let tree = terminal();
  select(tree, '日志类型').props.onChange({ target: { value: 'downstream' } });
  select(tree, '日志会话').props.onChange({ target: { value: 'group:12345' } });
  findNode(tree, (node) => node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  select(tree, '搜索日志').props.onChange({ target: { value: '7012' } });
  tree = terminal();
  assert.equal(labels(tree).length, 1);
  assert.ok(labels(tree)[0].includes('未连接'));
  doc.scrollTop = 32;
  output(tree).props.onScroll({ currentTarget: doc });
  tree = terminal();
  output(tree).children[0].children[0].props.onClick();
  tree = terminal();
  assert.ok(output(tree).children[0].children[0].props['aria-expanded']);
  buttonFor(tree, '枢纽设置').props.onClick();
  let work = workbench();
  assert.ok(panes(work)[0].props.hidden);
  assert.equal(findNode(work, (node) => node.type === app.Page).type, app.Page, '与宿主设置入口使用同一组件');
  send(row(5, { kind: 'system', summary: '不符合筛选' }));
  send(row(6, { kind: 'downstream', ok: false, detail: { params: { group_id: 12345, message_id: 7012 } }, summary: '又失败' }));
  tick(40);
  tree = terminal(work);
  assert.equal(labels(tree).length, 1);
  assert.ok(treeText(tree).includes('有 1 条新日志符合筛选'));
  doc.scrollTop = 0;
  buttonFor(work, '返回日志').props.onClick();
  work = workbench();
  assert.equal(panes(work)[0].props.hidden, false);
  assert.equal(panes(work)[1].props.hidden, true);
  tree = terminal(work);
  app.effects.at(-1)();
  assert.equal(doc.scrollTop, 32);
  assert.equal(select(tree, '搜索日志').props.value, '7012');
  assert.ok(output(tree).children[0].children[0].props['aria-expanded']);
  buttonFor(tree, '回到最新').props.onClick();
  tree = terminal();
  assert.equal(labels(tree).length, 2);
  assert.ok(labels(tree)[1].includes('又失败'));
  sources[0].readyState = 2;
  sources[0].onerror();
  assert.ok(treeText(terminal()).includes('重连中'));
  tick(3000);
  assert.equal(sources[1].url, `/onebot-hub/log/stream?after=6&stream=${sid}`);
  sources[1].send('reset', {}, `${sid2}:0`);
  sources[1].send('message', row(1), `${sid2}:1`);
  tick(40);
  tree = terminal();
  assert.equal(labels(tree).length, 0, '重置清旧记录但保留筛选');
  select(tree, '搜索日志').props.onChange({ target: { value: '' } });
  select(tree, '日志类型').props.onChange({ target: { value: 'all' } });
  findNode(tree, (node) => node.props.type === 'checkbox').props.onChange({ target: { checked: false } });
  tree = terminal();
  assert.equal(labels(tree).length, 1, '新实例从较小的序号开始也会显示');
  buttonFor(tree, '清空显示').props.onClick();
  assert.equal(labels(terminal()).length, 0);
  stop();
  assert.equal(sources[1].closed, true);
});

const failed = results.filter((row) => !row.ok);
for (const row of results) console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}${row.ok ? '' : `  ← ${row.error}`}`);
console.log(`\nclient-render: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
