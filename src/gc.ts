import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { GcReport } from './types';
import { fire } from './hooks';
import { reclaimUnreferenced } from './capacity';

/**
 * 基于仓库元数据回收无引用内容。引用集合的定义集中在 capacity.collectReachableBlobIds：
 *   1. 可见版本（status='visible'）文件清单引用的内容
 *   2. 进行中的归档：archive_staging 暂存引用（即使归档暂停在内容读写阶段）
 *   3. 活动恢复任务中"尚未交付"的文件（restore_files.status='pending'）
 *
 * 已撤下版本、已交付的恢复文件、已取消/已完成任务都不构成引用；
 * 因此撤版后已交付且无其他引用的内容，会在下一轮回收时释放——
 * 即使同一恢复仍因损坏文件而未完成（损坏行不保留内容引用）。
 * 但活动恢复中 pending 的正文（哪怕其版本已撤下）仍会被保留。
 *
 * 与归档/恢复的并发安全：判定、删除登记与物理 unlink 都在单一 BEGIN IMMEDIATE
 * 写事务内完成，SQLite 串行化所有写者，并发归档不会观察到"有行无文件"的中间态。
 */
export async function runGc(db: DatabaseSync, layout: RepoLayout): Promise<GcReport> {
  // 测试钩子：回收开始前可暂停，制造与归档/恢复重叠的时间窗。
  await fire('gc:start');

  // 先只读统计（报告字段），删除在容量模块的写事务里重新判定，避免 TOCTOU。
  const scanned = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM blobs').get() as { n: number | bigint }).n,
  );

  const reclaimed = reclaimUnreferenced(db, layout.blobRoot);
  return {
    scannedBlobs: scanned,
    deletedBlobs: reclaimed.deletedBlobs,
    bytesFreed: reclaimed.bytesFreed,
    keptBlobs: scanned - reclaimed.deletedBlobs,
  };
}
