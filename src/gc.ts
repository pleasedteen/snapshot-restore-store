import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { GcReport } from './types';
import { blobPath } from './util';
import { fire } from './hooks';

/**
 * 基于仓库元数据计算"仍被引用"的 blob 集合，来源有四类：
 *   1. 可见版本（status='visible'）文件清单引用的内容
 *   2. 进行中的归档：archive_staging 暂存引用（即使归档暂停在内容读写阶段）
 *   3. 活动恢复任务中"尚未交付"的文件（restore_files.status='pending'）
 *   4. 尚未传到备份盘的归档内容：backup_pending_blobs（离线增量备份保底引用，
 *      保证补备完成前内容物理不丢；备份盘离线时 gc 仍可正常回收其他内容）
 *
 * 已撤下版本、已交付的恢复文件、已取消/已完成任务、已补备内容都不构成引用；
 * 因此撤版后已交付且无其他引用的内容，会在下一轮回收时释放——
 * 即使同一恢复仍因损坏文件而未完成（损坏行不保留内容引用）。
 *
 * 与归档/恢复的并发安全：
 * - 整个判定与删除登记在一个 BEGIN IMMEDIATE 写事务内，SQLite 串行化所有写者
 * - 归档采用"先硬链接 blob 再登记暂存引用"，事务内判定看不到引用时，
 *   blob 物理 inode 仍被归档侧的硬链接持有；事务提交后再 unlink，
 *   归档侧下次 ensureBlob 可重建链接，内容不会丢
 * - 恢复中的 blob 由 pending 引用保留；正在读取的 blob 即便被 unlink，
 *   已打开的文件描述符在 Linux 上仍可读到完整 inode 内容
 */
export async function runGc(db: DatabaseSync, layout: RepoLayout): Promise<GcReport> {
  // 测试钩子：回收开始前可暂停，制造与归档/恢复重叠的时间窗。
  await fire('gc:start');

  const report: GcReport = { scannedBlobs: 0, deletedBlobs: 0, bytesFreed: 0, keptBlobs: 0 };
  const allBlobs = db.prepare('SELECT id, sha256, size FROM blobs ORDER BY id').all() as {
    id: number;
    sha256: string;
    size: number;
  }[];
  report.scannedBlobs = allBlobs.length;

  const reachable = new Set<number>();
  const collect = (sql: string, ...params: unknown[]): void => {
    for (const r of db.prepare(sql).all(...params) as { id: number }[]) reachable.add(r.id);
  };

  // 1. 可见版本引用
  collect(
    `SELECT DISTINCT b.id AS id
       FROM blobs b
       JOIN files f ON f.hash = b.sha256 AND f.type = 'file'
       JOIN versions v ON v.id = f.version_id
      WHERE v.status = 'visible'`,
  );
  // 2. 归档暂存引用
  collect('SELECT DISTINCT blob_id AS id FROM archive_staging');
  // 3. 活动恢复的未交付文件引用
  collect(
    `SELECT DISTINCT b.id AS id
       FROM blobs b
       JOIN restore_files rf ON rf.hash = b.sha256 AND rf.type = 'file'
       JOIN restore_tasks rt ON rt.id = rf.task_id
      WHERE rt.state = 'active' AND rf.status = 'pending'`,
  );
  // 4. 离线备份保底：backup_pending_blobs 记录"备份盘尚需负责"的内容。
  //    归档事务无条件登记；只有当某 blob 不再被任何未同步归档事件引用时，
  //    sync 才把它移除。因此它同时覆盖：
  //      a) 基线之后新增、尚未补传的 blob；
  //      b) 基线本已包含、但在补备窗口内被撤版/回收的 blob（备份盘离线时
  //         若物理释放，重连后将无法补齐）。
  //    baseline_seq > 0 门槛保证：从未建立备份基线的仓库完全不受影响，
  //    GC 行为与引入备份功能前一致；一旦建立基线，保底即刻生效。
  collect(
    `SELECT DISTINCT b.id AS id
       FROM blobs b
       JOIN backup_pending_blobs p ON p.sha256 = b.sha256
       JOIN backup_state s ON s.id = 1 AND s.baseline_seq > 0`,
  );

  const stale = allBlobs.filter((b) => !reachable.has(b.id));

  db.exec('BEGIN IMMEDIATE');
  try {
    const del = db.prepare('DELETE FROM blobs WHERE id = ?');
    for (const b of stale) {
      del.run(b.id);
      report.deletedBlobs += 1;
      report.bytesFreed += b.size;
    }
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }

  // 物理文件在事务外删除：元数据先落盘，unlink 失败也只留下孤儿文件，
  // 下一轮回收或 doctor 可清理，不会破坏引用一致性。
  for (const b of stale) {
    const p = blobPath(layout.blobRoot, b.sha256);
    try {
      fs.unlinkSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  report.keptBlobs = report.scannedBlobs - report.deletedBlobs;
  return report;
}
