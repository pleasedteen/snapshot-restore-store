import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { GcReport } from './types';
import { blobPath } from './util';
import { fire } from './hooks';
import {
  markContentReleased,
  reconcilePendingReclaims,
  recordZeroIfUnreferenced,
  ZeroEvent,
} from './reclaim';

/** gc 归零时的原因分类（稳定 token，脚本可依赖）。 */
export const GC_CAUSE = 'gc_unreferenced';

/**
 * 基于仓库元数据计算"仍被引用"的 blob 集合，来源只有三类：
 *   1. 可见版本（status='visible'）文件清单引用的内容
 *   2. 进行中的归档：archive_staging 暂存引用（即使归档暂停在内容读写阶段）
 *   3. 活动恢复任务中"尚未交付"的文件（restore_files.status='pending'）
 *
 * 已撤下版本、已交付的恢复文件、已取消/已完成任务都不构成引用；
 * 因此撤版后已交付且无其他引用的内容，会在下一轮回收时释放——
 * 即使同一恢复仍因损坏文件而未完完（损坏行不保留内容引用）。
 *
 * 与归档/恢复的并发安全：
 * - 整个判定、记录与删除登记在一个 BEGIN IMMEDIATE 写事务内，SQLite 串行化所有写者
 * - 归档采用"先硬链接 blob 再登记暂存引用"，事务内判定看不到引用时，
 *   blob 物理 inode 仍被归档侧的硬链接持有；事务提交后再 unlink，
 *   归档侧下次 ensureBlob 可重建链接，内容不会丢
 * - 恢复中的 blob 由 pending 引用保留；正在读取的 blob 即便被 unlink，
 *   已打开的文件描述符在 Linux 上仍可读到完整 inode 内容
 *
 * 回收记录：每个被判定无引用的摘要，在同一事务里为它的当前代次落一条
 * pending_cleanup 记录（归零原因 = 元数据无有效引用），事务提交后才 unlink；
 * 只有 unlink 成功（或正文确实已不存在）才升级为 content_released。
 * 进程若在两步之间被强制结束，记录保持 pending_cleanup，重开仓库对账时可修正。
 */
export async function runGc(db: DatabaseSync, layout: RepoLayout): Promise<GcReport> {
  // 测试钩子：回收开始前可暂停，制造与归档/恢复重叠的时间窗。
  await fire('gc:start');

  // 先对账上一轮中断的回收记录（读-改-写，不依赖物理正文内容）。
  reconcilePendingReclaims(db, layout.blobRoot);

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

  const stale = allBlobs.filter((b) => !reachable.has(b.id));
  const deleted: typeof stale = [];

  const zeroEvent: ZeroEvent = {
    cause: GC_CAUSE,
    operation: 'gc',
    refKind: null,
    refId: null,
    refDetail: null,
    detail: '回收时元数据已无任何有效引用（可见版本/归档暂存/未交付恢复），仅元数据归零，正文待清理',
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    const del = db.prepare('DELETE FROM blobs WHERE id = ?');
    for (const b of stale) {
      // 同一事务内做定向可达性判断并登记归零记录（仅 pending_cleanup）。
      // 若判断期间出现新的有效引用（并发归档/恢复），则本条不再视为可回收。
      if (!recordZeroIfUnreferenced(db, b.sha256, zeroEvent)) continue;
      del.run(b.id);
      deleted.push(b);
      report.deletedBlobs += 1;
      report.bytesFreed += b.size;
    }
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }

  // 物理文件在事务外删除：元数据先落盘，unlink 失败也只留下孤儿文件，
  // 下一轮回收会感知到"元数据已删但正文仍在"并继续清理。
  // 只有正文真正消失后才把回收记录升级为 content_released。
  // 测试钩子：可暂停在"元数据已归零、正文尚未删除"之间，模拟回收中断。
  await fire('gc:before-unlink');
  for (const b of deleted) {
    const p = blobPath(layout.blobRoot, b.sha256);
    let contentPresent = true;
    try {
      fs.unlinkSync(p);
      contentPresent = false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') contentPresent = false;
    }
    if (contentPresent) continue;
    const g = db
      .prepare('SELECT generation FROM blob_generations WHERE sha256 = ?')
      .get(b.sha256) as { generation: number | bigint } | undefined;
    if (g) markContentReleased(db, b.sha256, Number(g.generation));
  }
  report.keptBlobs = report.scannedBlobs - report.deletedBlobs;
  return report;
}
