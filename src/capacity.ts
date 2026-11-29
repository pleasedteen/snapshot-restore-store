import * as fs from 'node:fs';
import * as os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { blobPath } from './util';

/**
 * 正文容量上限（可选）。
 *
 * 容量按"正文"的元数据字节数计量：`blobs` 表中每行的 `size` 之和。
 * 归档在写入一个新内容块之前，先在 `BEGIN IMMEDIATE` 事务里登记 blobs 行，
 * 因此"已存正文"与"暂存正文"天然在同一集合里，并发归档的写者被 SQLite
 * 串行化，合计不会超过上限。复用仓库里已有的内容不新增行，不额外占额度。
 *
 * 旧仓库没有 `repo_meta.capacity_bytes` 记录 -> 返回 null -> 完全沿用原有行为。
 *
 * 额度不变量：任意时刻 `SUM(blobs.size)`（已存 + 暂存，去重后）<= 上限。
 * 每条新 blobs 行都在写事务中"判容量 + 插入"，写者串行化保证取不到超额。
 */

export const CAPACITY_KEY = 'capacity_bytes';

/** 跨主机 / 无法判定进程存活时的租约心跳过期阈值（毫秒）。 */
const LEASE_STALE_MS = 5 * 60 * 1000;

export interface CapacityInfo {
  enabled: boolean;
  limitBytes: number | null;
  usedBytes: number;
  freeBytes: number | null;
  /** 当前归档暂存引用所覆盖的（去重后）正文字节数。 */
  stagingBytes: number;
}

export interface BlobRef {
  id: number;
  sha256: string;
  size: number;
}

export function getCapacityLimit(db: DatabaseSync): number | null {
  const row = db
    .prepare('SELECT value FROM repo_meta WHERE key = ?')
    .get(CAPACITY_KEY) as { value: string } | undefined;
  if (!row) return null;
  const n = Number(row.value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function setCapacityLimit(db: DatabaseSync, limit: number | null): void {
  if (limit === null) {
    db.prepare('DELETE FROM repo_meta WHERE key = ?').run(CAPACITY_KEY);
  } else {
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error(`容量上限必须是正整数字节数: ${limit}`);
    }
    db.prepare(
      'INSERT INTO repo_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(CAPACITY_KEY, String(Math.floor(limit)));
  }
}

/** 已存正文总字节数（= 所有 blobs 行 size 之和，含暂存中的新内容）。 */
export function usedBytes(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM blobs').get() as {
    s: number | bigint;
  };
  return Number(row.s);
}

export function capacityInfo(db: DatabaseSync): CapacityInfo {
  const limit = getCapacityLimit(db);
  const used = usedBytes(db);
  const staging = db
    .prepare(
      `SELECT COALESCE(SUM(size), 0) AS s
         FROM blobs
        WHERE id IN (SELECT blob_id FROM archive_staging)`,
    )
    .get() as { s: number | bigint };
  return {
    enabled: limit !== null,
    limitBytes: limit,
    usedBytes: used,
    freeBytes: limit === null ? null : Math.max(0, limit - used),
    stagingBytes: Number(staging.s),
  };
}

/**
 * 计算某个归档版本若要新增 `size` 字节内容，当前是否放得下。
 * 只读检查，真正的"检查 + 登记"在 ensureBlob 的写事务里完成。
 */
export function canReserve(db: DatabaseSync, size: number): boolean {
  const limit = getCapacityLimit(db);
  if (limit === null) return true;
  return usedBytes(db) + size <= limit;
}

// ---------------------------------------------------------------------------
// 引用集合：GC、废弃归档清理共用同一份定义
// ---------------------------------------------------------------------------

/**
 * 仍被仓库需要、不能回收的 blob id 集合：
 *   1. 可见版本文件清单引用的内容
 *   2. 进行中的归档暂存引用（即使归档暂停在内容读写阶段）
 *   3. 活动恢复任务中尚未交付（pending）的文件内容
 *
 * 注意：活动恢复即使对应版本已撤下，pending 行仍构成引用——
 * "撤版后仍待交付的正文"必须保留。
 */
export function collectReachableBlobIds(db: DatabaseSync): Set<number> {
  const reachable = new Set<number>();
  const collect = (sql: string): void => {
    for (const r of db.prepare(sql).all() as { id: number }[]) reachable.add(r.id);
  };
  collect(
    `SELECT DISTINCT b.id AS id
       FROM blobs b
       JOIN files f ON f.hash = b.sha256 AND f.type = 'file'
       JOIN versions v ON v.id = f.version_id
      WHERE v.status = 'visible'`,
  );
  collect('SELECT DISTINCT blob_id AS id FROM archive_staging');
  collect(
    `SELECT DISTINCT b.id AS id
       FROM blobs b
       JOIN restore_files rf ON rf.hash = b.sha256 AND rf.type = 'file'
       JOIN restore_tasks rt ON rt.id = rf.task_id
      WHERE rt.state = 'active' AND rf.status = 'pending'`,
  );
  return reachable;
}

/** 当前无任何引用的 blob（尚未回收的"垃圾"）。 */
export function findUnreferencedBlobs(db: DatabaseSync): BlobRef[] {
  const reachable = collectReachableBlobIds(db);
  const all = db.prepare('SELECT id, sha256, size FROM blobs ORDER BY id').all() as BlobRef[];
  return all.filter((b) => !reachable.has(b.id));
}

export interface ReclaimReport {
  deletedBlobs: number;
  bytesFreed: number;
}

/**
 * 在单一写事务内删除全部无引用 blob 行并 unlink 物理文件。
 *
 * 物理 unlink **在写事务内**完成很关键：BEGIN IMMEDIATE 持有写锁，期间的归档
 * 无法提交新的暂存引用。因此：
 *   - 先提交过暂存引用的归档，其内容会被本次判定视为可达而保留；
 *   - 尚未提交引用的归档会在本事务结束后才开始，届时物理文件已删除，
 *     ensureBlob 会重新落盘（不会出现"有行无文件"）。
 * 物理删除失败只留下孤儿文件，不影响引用一致性。
 */
export function reclaimUnreferenced(db: DatabaseSync, blobRoot: string): ReclaimReport {
  const report: ReclaimReport = { deletedBlobs: 0, bytesFreed: 0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    const stale = findUnreferencedBlobs(db);
    const del = db.prepare('DELETE FROM blobs WHERE id = ?');
    for (const b of stale) {
      del.run(b.id);
      report.deletedBlobs += 1;
      report.bytesFreed += b.size;
    }
    for (const b of stale) {
      try {
        fs.unlinkSync(blobPath(blobRoot, b.sha256));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 忽略 */
    }
    throw err;
  }
  return report;
}

// ---------------------------------------------------------------------------
// 归档租约：区分"仍在运行"与"被强杀后遗留"的归档
// ---------------------------------------------------------------------------

export interface ArchiveLease {
  id: number;
  version_id: number;
  pid: number;
  host: string;
  start_ticks: string;
  heartbeat_at: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：进程存在但无权发信号；ESRCH：已退出（含被 SIGKILL）。
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 读取进程启动时刻（Linux /proc/<pid>/stat 第 22 字段），用于识别 pid 复用：
 * 同一 pid 若启动时刻不同，说明原归档进程已退出、pid 已被别的进程占用。
 * 其他平台读不到时返回空串，退化为仅按 pid 存活判定。
 */
function processStartTicks(pid: number): string {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm 字段可能含空格/括号，取最后一个 ')' 之后的部分再切分。
    const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return rest[19] ?? '';
  } catch {
    return '';
  }
}

function leaseIsAbandoned(lease: ArchiveLease, now: number): boolean {
  // 同主机：进程存活与否是权威判据（即便因暂停导致心跳超过阈值，只要进程还在
  // 就不算废弃）。若记录了启动时刻且与当前进程不符，则视为 pid 已被复用 -> 废弃。
  if (lease.host === os.hostname()) {
    if (!isProcessAlive(Number(lease.pid))) return true;
    if (lease.start_ticks) {
      const cur = processStartTicks(Number(lease.pid));
      if (cur && cur !== lease.start_ticks) return true;
    }
    return false;
  }
  // 跨主机 / 无法探测 pid 时，退化为心跳过期判定。
  return now - Number(lease.heartbeat_at) > LEASE_STALE_MS;
}

/** 新建归档租约；调用方应把它与版本创建放在同一事务里。 */
export function insertArchiveLease(db: DatabaseSync, versionId: number): number {
  const info = db
    .prepare(
      'INSERT INTO archive_leases (version_id, pid, host, start_ticks, heartbeat_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(versionId, process.pid, os.hostname(), processStartTicks(process.pid), Date.now());
  return Number(info.lastInsertRowid);
}

export function heartbeatArchiveLease(db: DatabaseSync, leaseId: number): void {
  db.prepare('UPDATE archive_leases SET heartbeat_at = ? WHERE id = ?').run(Date.now(), leaseId);
}

export function releaseArchiveLease(db: DatabaseSync, leaseId: number): void {
  db.prepare('DELETE FROM archive_leases WHERE id = ?').run(leaseId);
}

/** 某版本当前是否被一个仍然存活的归档持有。 */
export function findLiveLeaseForVersion(
  db: DatabaseSync,
  versionId: number,
): ArchiveLease | undefined {
  const lease = db
    .prepare('SELECT * FROM archive_leases WHERE version_id = ?')
    .get(versionId) as ArchiveLease | undefined;
  if (!lease) return undefined;
  return leaseIsAbandoned(lease, Date.now()) ? undefined : lease;
}

export interface AbandonedCleanup {
  /** 被判定为废弃并清理的归档版本数。 */
  abandonedVersions: number;
  /** 因失去引用而被回收的 blob 数。 */
  orphanBlobs: number;
}

/**
 * 重开仓库时清理被强杀的归档：
 * - 租约进程已不在（同主机 pid 不存在 / pid 已被复用）或心跳超时 -> 收回其版本、
 *   暂存引用与正文额度占用；
 * - 仍存活的其他归档的租约与暂存引用原样保留（其正文额度继续有效占用）；
 * - 老版本遗留的、无租约的超 5 分钟 staging 版本照旧清理。
 *
 * 元数据删除与物理 unlink 在同一写事务内完成（顺带删除失去引用的 blob 行），
 * 因此并发归档不会观察到"有行无文件"或"额度已释放但文件仍在"的中间态。
 */
export function cleanupAbandonedArchives(
  db: DatabaseSync,
  blobRoot: string,
): AbandonedCleanup {
  const result: AbandonedCleanup = { abandonedVersions: 0, orphanBlobs: 0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    const leases = db.prepare('SELECT * FROM archive_leases').all() as ArchiveLease[];
    const now = Date.now();
    const abandonedVersionIds: number[] = [];
    for (const lease of leases) {
      if (!leaseIsAbandoned(lease, now)) continue;
      abandonedVersionIds.push(Number(lease.version_id));
      db.prepare('DELETE FROM archive_leases WHERE id = ?').run(lease.id);
    }
    for (const vid of abandonedVersionIds) {
      db.prepare('DELETE FROM archive_staging WHERE version_id = ?').run(vid);
      db.prepare("DELETE FROM versions WHERE id = ? AND status = 'staging'").run(vid);
      result.abandonedVersions += 1;
    }

    // 兼容本特性之前创建、没有租约的陈旧暂存版本（> 5 分钟）。
    const legacy = db
      .prepare(
        `SELECT id FROM versions v
          WHERE v.status = 'staging'
            AND NOT EXISTS (SELECT 1 FROM archive_leases l WHERE l.version_id = v.id)
            AND (julianday('now') - julianday(v.created_at)) * 86400 > 300`,
      )
      .all() as { id: number }[];
    for (const v of legacy) {
      db.prepare('DELETE FROM archive_staging WHERE version_id = ?').run(v.id);
      db.prepare('DELETE FROM versions WHERE id = ?').run(v.id);
      result.abandonedVersions += 1;
    }

    if (result.abandonedVersions > 0) {
      const stale = findUnreferencedBlobs(db);
      const del = db.prepare('DELETE FROM blobs WHERE id = ?');
      for (const b of stale) {
        del.run(b.id);
        result.orphanBlobs += 1;
        try {
          fs.unlinkSync(blobPath(blobRoot, b.sha256));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 忽略 */
    }
    throw err;
  }
  return result;
}
