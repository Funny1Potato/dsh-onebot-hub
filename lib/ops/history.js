/** 原文、媒体补丁与回合副本的共同清理边界。单个文件的读改写与同步 append 之间不能让出事件循环。 */
import fs from 'node:fs';
import path from 'node:path';
import { safeName } from '../storage.js';

export async function maintainHistory(root, link, { scope, cutoff } = {}) {
  const result = { ok: true, removedFiles: 0, rewritten: 0, rows: 0, failed: [] };
  if (!root || !link || (!scope && !Number.isFinite(cutoff))) return result;
  const dir = path.join(root, safeName(link));
  let files;
  try { files = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch (err) {
    if (err.code === 'ENOENT') return result;
    return { ...result, ok: false, failed: [{ file: dir, error: err.message }] };
  }
  for (const entry of files) {
    const match = /^(\d{4})(\d{2})(\d{2})(\.media)?\.jsonl$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const [, y, m, d, patch] = match;
    const file = path.join(dir, entry.name);
    const start = new Date(+y, m - 1, +d).getTime();
    const end = new Date(+y, m - 1, +d + 1).getTime();
    if (!scope && start > cutoff && !patch) continue;
    try {
      if (!scope && end <= cutoff) {
        await fs.promises.rm(file, { force: true });
        result.removedFiles++;
        continue;
      }
      // 无需反复扫描还在追加的小补丁文件。保留期边界日按行清理，其余仅压实重复补丁。
      if (!scope && start > cutoff && fs.statSync(file).size < 256 * 1024) continue;
      const rows = fs.readFileSync(file, 'utf8').split('\n');
      const keep = [], seen = new Set();
      let removed = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const line = rows[i];
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); }
        catch { keep.push(line); result.failed.push({ file: entry.name, error: `第 ${i+1} 行无法核实归属，已保留` }); continue; }
        const key = row?.sessionKey ?? row?.trigger?.sessionKey ?? row?.refs?.sessionKey;
        const drop = scope ? key === scope : Number(row?.ts ?? row?.at) < cutoff;
        if (drop || (patch && row?.id && seen.has(row.id))) { removed++; continue; }
        if (patch && row?.id) seen.add(row.id);
        keep.push(line);
      }
      if (removed) {
        const tmp = `${file}.${process.pid}.rewrite`;
        try {
          fs.writeFileSync(tmp, keep.length ? `${keep.reverse().join('\n')}\n` : '', 'utf8');
          fs.renameSync(tmp, file);
        } finally { fs.rmSync(tmp, { force: true }); }
        result.rows += removed;
        result.rewritten++;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') result.failed.push({ file: entry.name, error: err.message });
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  result.ok = !result.failed.length;
  return result;
}

export async function cleanCopies(hub, { scope, cutoff } = {}) {
  const remove = (key, at) => scope ? key === scope : at < cutoff;
  const turns = hub?.turns?.clear?.(remove) ?? 0;
  if (!scope) {
    hub?.timeline?.pruneBefore?.(cutoff);
    hub?.capture?.pruneBefore?.(cutoff);
  }
  const [timelineLog, turnLog] = await Promise.all([hub?.timelineLog, hub?.turns?.logs]
    .map(log => maintainHistory(log?.dir, hub?.upstreamLinkId, { scope, cutoff })));
  return { turns, timelineLog, turnLog, ok: timelineLog.ok && turnLog.ok };
}
