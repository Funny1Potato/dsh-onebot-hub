/**
 * 工具定义的包装器（宿主 `@deepseek-ai/dsh-tools` 的 `defineTool`，探测不到就退化成恒等）。
 *
 * 为什么单独一个文件：`lib/index.js` 里原本是模块级的 `let defineTool`，工具定义与它同处
 * 一个作用域。工具拆到 `lib/tools/*.js` 之后，那些文件得拿到**同一个**包装器——如果各自
 * import 宿主包，就会出现「有的探测到、有的没探测到」的错位（而且每个文件一次动态 import）。
 * 所以这里放一个可替换的实现，`index.js` 探测到宿主能力后注入一次。
 */

let impl = (definition) => definition;

/** 宿主暴露了真正的 `defineTool` 时注入；没暴露就保持恒等兜底。 */
export function useDefineTool(fn) {
  if (typeof fn === 'function') impl = fn;
}

/** 工具定义入口（与宿主 `defineTool` 同签名）。 */
export function defineTool(definition) {
  return impl(definition);
}

/** 只投影清单所需的字段。新版省略 agent 读的是全局根，不是这个会话的工具。 */
export function readToolView(tools, agent) {
  // 只有旧宿主才走 schemas。不能因清单为空或查询失败改查别的作用域。
  const entries = typeof tools?.getAll === 'function' ? tools.getAll(agent) : tools?.schemas?.();
  if (!Array.isArray(entries)) throw new Error('宿主未提供可用的工具清单接口');
  const described = new Map();
  for (const entry of entries) {
    const name = String(entry?.name ?? '').trim();
    if (name) described.set(name, String(entry.description ?? ''));
  }
  const names = [...described.keys()];
  // PTC 根只暴露程序入口，不能据此断定程序内没有绑定第三方工具。
  const note = names.length === 1 && names[0] === 'run_code'
    ? '宿主仅列出 run_code 入口，程序内绑定的工具无法逐项列出或切换。'
    : '';
  return { names, described, note };
}
