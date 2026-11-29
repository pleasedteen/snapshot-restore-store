import { DatabaseSync } from 'node:sqlite';
import { recordZeroIfUnreferenced } from './reclaim';

export interface VersionSummary {
  id: number;
  version: string;
  status: 'staging' | 'visible' | 'removed';
  createdAt: string;
  fileCount: number;
  totalBytes: number;
}

/** 列出可见版本（staging / removed 都不会出现，撤下后立即从列表隐藏）。 */
export function listVersions(db: DatabaseSync): VersionSummary[] {
  return db
    .prepare(
      `SELECT v.id, v.version, v.status, v.created_at AS createdAt,
              COUNT(f.id) AS fileCount,
              COALESCE(SUM(f.size), 0) AS totalBytes
         FROM versions v
         LEFT JOIN files f ON f.version_id = v.id
        WHERE v.status = 'visible'
        GROUP BY v.id
        ORDER BY v.id`,
    )
    .all() as VersionSummary[];
}

/**
 * 撤下版本：
 * - 立刻标记 removed，版本列表隐藏、不能再发起该版本的新恢复
 * - 不删除任何 blob；内容释放完全交给后续回收按引用判定
 * - 已开始的恢复任务不受影响，可继续/接续执行
 *
 * 关键：撤版是"移除最后一条有效引用"的典型操作。在同一事务内，对本版本清单里
 * 每个因撤版而失去该引用的摘要做定向可达性判断；若再无任何有效引用，就落一条
 * pending_cleanup 归零记录（operation=remove），精确记录实际移除引用的操作。
 * 此时仅元数据变化、正文仍在，只有后续回收 unlink 后才升级为 content_released。
 */
export function removeVersion(db: DatabaseSync, version: string): VersionSummary {
  const row = db.prepare('SELECT id, status FROM versions WHERE version = ?').get(version) as
    | { id: number; status: string }
    | undefined;
  if (!row) throw new Error(`版本不存在: ${version}`);
  if (row.status === 'removed') throw new Error(`版本 ${version} 已经处于撤下状态`);

  const hashes = (
    db
      .prepare("SELECT DISTINCT hash FROM files WHERE version_id = ? AND type = 'file' AND hash IS NOT NULL")
      .all(row.id) as { hash: string }[]
  ).map((r) => r.hash);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE versions SET status = 'removed' WHERE id = ?").run(row.id);
    for (const sha of hashes) {
      recordZeroIfUnreferenced(db, sha, {
        cause: 'version_removed',
        operation: 'remove',
        refKind: 'version',
        refId: row.id,
        refDetail: version,
        detail: `撤下版本 ${version} 移除了最后一条有效引用（可见版本清单），仅元数据归零，正文待清理`,
      });
    }
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }

  const summary = db
    .prepare(
      `SELECT v.id, v.version, v.status, v.created_at AS createdAt,
              COUNT(f.id) AS fileCount, COALESCE(SUM(f.size), 0) AS totalBytes
         FROM versions v LEFT JOIN files f ON f.version_id = v.id
        WHERE v.id = ? GROUP BY v.id`,
    )
    .get(row.id) as VersionSummary;
  return summary;
}

export interface RepoStats {
  versions: { visible: number; staging: number; removed: number };
  blobCount: number;
  blobBytes: number;
  activeRestores: number;
  stagingRefs: number;
}

/** 仓库统计（测试夹具与排障用，只读元数据）。 */
export function repoStats(db: DatabaseSync): RepoStats {
  const count = (sql: string): number =>
    Number((db.prepare(sql).get() as { n: number | bigint }).n);
  const blobRow = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS s FROM blobs').get() as {
    n: number | bigint;
    s: number | bigint;
  };
  return {
    versions: {
      visible: count("SELECT COUNT(*) AS n FROM versions WHERE status='visible'"),
      staging: count("SELECT COUNT(*) AS n FROM versions WHERE status='staging'"),
      removed: count("SELECT COUNT(*) AS n FROM versions WHERE status='removed'"),
    },
    blobCount: Number(blobRow.n),
    blobBytes: Number(blobRow.s),
    activeRestores: count("SELECT COUNT(*) AS n FROM restore_tasks WHERE state='active'"),
    stagingRefs: count('SELECT COUNT(*) AS n FROM archive_staging'),
  };
}
