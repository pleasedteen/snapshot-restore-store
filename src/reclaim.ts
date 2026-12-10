import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { GcReport } from './types';
import { runGc } from './gc';
import { acquireTidyLock, runHistoryTidy, TidyReport } from './history';

export interface ReclaimReport extends GcReport {
  /** 历史清单 / 恢复记录整理结果。 */
  tidy: TidyReport;
}

/**
 * 一轮完整回收：先"整理"历史清单与恢复记录（压缩迁移、分块删明细、
 * VACUUM 收缩），再按既有引用规则回收无引用 blob。
 *
 * 顺序刻意安排为整理在前、blob 回收在后：验收场景在"压缩历史已可读、
 * 整理未收尾"窗口强停时，blob 回收阶段尚未开始，已收到回执的归档内容
 * 仍完整可恢复；重跑本命令会幂等续完整理并执行回收。
 *
 * 锁只保护回收/整理进程之间的互斥；archive / remove / resume 等并发命令
 * 不获取该锁，整理内部全部使用短事务，不会长期阻塞它们。
 */
export async function runReclaim(db: DatabaseSync, layout: RepoLayout): Promise<ReclaimReport> {
  const lock = acquireTidyLock(layout);
  try {
    const tidy = await runHistoryTidy(db, layout, lock.reclaimed);
    const gc = await runGc(db, layout);
    return { ...gc, tidy };
  } finally {
    lock.release();
  }
}
