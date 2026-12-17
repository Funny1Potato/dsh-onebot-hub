/** 计时到正文消费完，不是到响应头。即使适配器忽略 signal，调用者也能按时返回。
 * 落盘、缓存和成功计数放在本函数返回后；有后续请求时先检查 signal。 */
export async function withDeadline(ms, label, run) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label}超时（${ms}ms）`);
      error.name = 'TimeoutError';
      reject(error);
      controller.abort(error);
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
