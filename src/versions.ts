import { DatabaseSync } from 'node:sqlite';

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
 * - 与状态切换同一事务写入备份流水（撤版回执），备份盘离线也不受影响
 */
export function removeVersion(db: DatabaseSync, version: string): VersionSummary & { receipt: number } {
  const row = db.prepare('SELECT id, status FROM versions WHERE version = ?').get(version) as
    | { id: number; status: string }
    | undefined;
  if (!row) throw new Error(`版本不存在: ${version}`);
  if (row.status === 'removed') throw new Error(`版本 ${version} 已经处于撤下状态`);

  db.exec('BEGIN IMMEDIATE');
  let receipt: number;
  try {
    db.prepare("UPDATE versions SET status = 'removed' WHERE id = ?").run(row.id);
    const info = db
      .prepare('INSERT INTO backup_journal (kind, payload) VALUES (?, ?)')
      .run('remove', JSON.stringify({ version }));
    receipt = Number(info.lastInsertRowid);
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
  return { ...summary, receipt };
}

export interface RepoStats {
  versions: { visible: number; staging: number; removed: number };
  blobCount: number;
  blobBytes: number;
  activeRestores: number;
  stagingRefs: number;
  /** 尚未传到备份盘的归档/撤版事件数与内容块数（GC 保底引用依据）。 */
  pendingBackupEvents: number;
  pendingBackupBlobs: number;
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
    pendingBackupEvents: count('SELECT COUNT(*) AS n FROM backup_journal WHERE synced = 0'),
    pendingBackupBlobs: count('SELECT COUNT(*) AS n FROM backup_pending_blobs'),
  };
}
