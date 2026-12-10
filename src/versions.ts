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
 */
export function removeVersion(db: DatabaseSync, version: string): VersionSummary {
  const row = db.prepare('SELECT id, status FROM versions WHERE version = ?').get(version) as
    | { id: number; status: string }
    | undefined;
  if (!row) throw new Error(`版本不存在: ${version}`);
  if (row.status === 'removed') throw new Error(`版本 ${version} 已经处于撤下状态`);

  db.prepare("UPDATE versions SET status = 'removed' WHERE id = ?").run(row.id);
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
  history: {
    segments: number;
    manifestVersions: number;
    recordTasks: number;
    segmentBytes: number;
  };
}

/** 仓库统计（测试夹具与排障用，只读元数据）。 */
export function repoStats(db: DatabaseSync): RepoStats {
  const count = (sql: string): number =>
    Number((db.prepare(sql).get() as { n: number | bigint }).n);
  const blobRow = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS s FROM blobs').get() as {
    n: number | bigint;
    s: number | bigint;
  };
  const segRow = db
    .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS s FROM history_segments')
    .get() as { n: number | bigint; s: number | bigint };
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
    history: {
      segments: Number(segRow.n),
      manifestVersions: count('SELECT COUNT(*) AS n FROM history_manifest_versions'),
      recordTasks: count('SELECT COUNT(*) AS n FROM history_record_tasks'),
      segmentBytes: Number(segRow.s),
    },
  };
}
