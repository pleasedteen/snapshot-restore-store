/**
 * 测试钩子（test hook）支持。
 *
 * 通过环境变量 SNAP_HOOKS 配置：JSON 数组，每项形如
 *   { "event": "archive:file", "at": 2, "sleepMs": 500, "blockFile": "/tmp/x.flag" }
 *
 * 已知事件点：
 *   archive:file          归档每个文件内容入库前
 *   gc:start              回收开始前
 *   restore:file          恢复每个条目交付前（另有 restore:file:<rel> 精确到路径）
 *   backup:sync:start     增量补备开始前
 *   backup:sync:event     补备每个事件落盘前（用于 SIGKILL 续跑/离线窗口控制）
 *
 * - at: 第几次触发（从 1 开始，按当前进程内顺序计数），默认第 1 次
 * - sleepMs: 触发后睡眠的毫秒数（模拟慢 IO / 暂停在读写阶段）
 * - blockFile: 若设置，触发后每 50ms 检查该文件，文件存在就一直等待，
 *   直到文件被删除（测试用它精确控制恢复/归档在哪个文件上被 SIGKILL）
 *
 * 该机制仅服务本地测试夹具，正常使用时不设置 SNAP_HOOKS 即完全无副作用。
 */

export interface HookSpec {
  event: string;
  at?: number;
  sleepMs?: number;
  blockFile?: string;
}

interface LoadedHook {
  spec: HookSpec;
  seen: number;
}

let hooks: LoadedHook[] | null = null;

function load(): LoadedHook[] {
  if (hooks !== null) return hooks;
  hooks = [];
  const raw = process.env.SNAP_HOOKS;
  if (raw) {
    try {
      const arr = JSON.parse(raw) as HookSpec[];
      for (const spec of arr) hooks.push({ spec, seen: 0 });
    } catch (err) {
      throw new Error(`SNAP_HOOKS 不是合法 JSON: ${(err as Error).message}`);
    }
  }
  return hooks;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 在命名事件点调用。匹配的钩子计数 +1，达到指定次数则执行等待动作。
 */
export async function fire(event: string): Promise<void> {
  for (const h of load()) {
    if (h.spec.event !== event) continue;
    h.seen += 1;
    const at = h.spec.at ?? 1;
    if (h.seen !== at) continue;
    if (typeof h.spec.sleepMs === 'number' && h.spec.sleepMs > 0) {
      await sleep(h.spec.sleepMs);
    }
    if (h.spec.blockFile) {
      const { existsSync } = await import('node:fs');
      // 安全上限：避免测试父进程异常退出后，子进程永久阻塞在钩子上成为孤儿。
      const deadline = Date.now() + 120000;
      while (existsSync(h.spec.blockFile)) {
        if (Date.now() > deadline) {
          throw new Error(`测试钩子阻塞超时（blockFile 一直存在）: ${h.spec.blockFile}`);
        }
        await sleep(50);
      }
    }
  }
}
