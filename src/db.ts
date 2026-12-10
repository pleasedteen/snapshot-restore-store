import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mkdirp } from './util';

export const DB_FILE = 'meta.db';
export const BLOB_DIR = 'blobs';
export const TMP_DIR = 'tmp';
export const HISTORY_DIR = 'history';
export const SEGMENT_DIR = 'segments';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = FULL;
PRAGMA temp_store = MEMORY;
-- 锁竞争时等待最多 5 秒而不是立刻报 SQLITE_BUSY：
-- WAL 下读写本可并发，配合 busy_timeout 可容忍短暂的检查点/写事务占用。
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version    TEXT NOT NULL UNIQUE,
  status     TEXT NOT NULL CHECK (status IN ('staging','visible','removed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  rel        TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('file','symlink','dir')),
  hash       TEXT,
  size       INTEGER NOT NULL DEFAULT 0,
  mode       INTEGER NOT NULL DEFAULT 0,
  UNIQUE (version_id, rel)
);
CREATE INDEX IF NOT EXISTS idx_files_version ON files(version_id);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(hash);

CREATE TABLE IF NOT EXISTS blobs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256   TEXT NOT NULL UNIQUE,
  size     INTEGER NOT NULL,
  refcount INTEGER NOT NULL DEFAULT 0
);

-- 归档暂存引用：版本在 staging 期间已经写入的 blob 都登记在这里，
-- 保证归档暂停在内容读写阶段时回收也不会删掉这些内容。
CREATE TABLE IF NOT EXISTS archive_staging (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  blob_id    INTEGER NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,
  UNIQUE (version_id, blob_id)
);

CREATE TABLE IF NOT EXISTS restore_tasks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id INTEGER NOT NULL REFERENCES versions(id),
  target_dir TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('active','complete','cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON restore_tasks(state);

CREATE TABLE IF NOT EXISTS restore_files (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id  INTEGER NOT NULL REFERENCES restore_tasks(id) ON DELETE CASCADE,
  rel      TEXT NOT NULL,
  type     TEXT NOT NULL CHECK (type IN ('file','symlink','dir')),
  hash     TEXT,
  size     INTEGER NOT NULL DEFAULT 0,
  mode     INTEGER NOT NULL DEFAULT 0,
  status   TEXT NOT NULL CHECK (status IN ('pending','delivered','corrupt')),
  error    TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  UNIQUE (task_id, rel)
);
CREATE INDEX IF NOT EXISTS idx_rfiles_task ON restore_files(task_id, status);

-- 整理（history compaction）产物登记：
-- 撤版版本的完整清单 / 终态恢复任务的逐文件记录被压缩为 segment 文件
-- （history/segments/*.br，brotli+JSON），登记在下表；覆盖关系见
-- history_manifest_versions / history_record_tasks。
-- 旧的 files / restore_files 明细行在 segment 登记提交后才分块删除，
-- 因此任意时刻强停都能从"主表 + segment"两侧中的完整一侧恢复读取。
CREATE TABLE IF NOT EXISTS history_segments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL CHECK (kind IN ('manifests','records')),
  file         TEXT NOT NULL UNIQUE,
  encoding     TEXT NOT NULL DEFAULT 'brotli-json',
  checksum     TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  item_count   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS history_manifest_versions (
  version_id   INTEGER PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
  segment_id   INTEGER NOT NULL REFERENCES history_segments(id) ON DELETE CASCADE,
  entry_count  INTEGER NOT NULL,
  file_count   INTEGER NOT NULL,
  rel_bytes    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_hmv_segment ON history_manifest_versions(segment_id);

CREATE TABLE IF NOT EXISTS history_record_tasks (
  task_id      INTEGER PRIMARY KEY REFERENCES restore_tasks(id) ON DELETE CASCADE,
  segment_id   INTEGER NOT NULL REFERENCES history_segments(id) ON DELETE CASCADE,
  file_count   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hrt_segment ON history_record_tasks(segment_id);
`;

export interface RepoLayout {
  root: string;
  dbPath: string;
  blobRoot: string;
  tmpRoot: string;
  historyRoot: string;
  segmentRoot: string;
}

/**
 * 打开（必要时初始化）快照仓库。
 * 目录结构：
 *   <root>/meta.db(+wal/shm)   元数据
 *   <root>/blobs/xx/yyyy...    内容寻址 blob，同内容全仓库只存一份
 *   <root>/tmp/                恢复交付用临时文件
 */
export function openRepo(root: string): { db: DatabaseSync; layout: RepoLayout } {
  mkdirp(root);
  const historyRoot = path.join(root, HISTORY_DIR);
  const segmentRoot = path.join(historyRoot, SEGMENT_DIR);
  const layout: RepoLayout = {
    root: path.resolve(root),
    dbPath: path.join(root, DB_FILE),
    blobRoot: path.join(root, BLOB_DIR),
    tmpRoot: path.join(root, TMP_DIR),
    historyRoot,
    segmentRoot,
  };
  mkdirp(layout.blobRoot);
  mkdirp(layout.tmpRoot);
  mkdirp(layout.segmentRoot);

  const existed = fs.existsSync(layout.dbPath);
  const db = new DatabaseSync(layout.dbPath);
  db.exec(SCHEMA);

  if (existed) {
    // 清理"陈旧"的归档暂存：归档进程被强制结束后，版本可能停留在 staging。
    // 只清理超过 5 分钟的暂存（避免误杀正在运行、使用同一仓库的归档），
    // 物理 blob 不在这里删——失去引用后由 gc 按统一规则回收。
    db.exec(
      `DELETE FROM archive_staging
        WHERE version_id IN (
          SELECT id FROM versions
           WHERE status = 'staging'
             AND (julianday('now') - julianday(created_at)) * 86400 > 300
        );
       DELETE FROM versions
        WHERE status = 'staging'
          AND (julianday('now') - julianday(created_at)) * 86400 > 300;`,
    );
  }

  if (!existed) {
    // 全新仓库落一个版本标记，便于排查。
    fs.writeFileSync(path.join(root, 'SNAPSHOT_REPO'), 'local-snapshot-store v1\n');
  }
  return { db, layout };
}

export function closeRepo(db: DatabaseSync): void {
  // 关闭前把 WAL 合并回主库，保证强制结束后重开状态一致。
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // 另一进程占用 WAL 时 checkpoint 可能报 BUSY，忽略即可。
  }
  db.close();
}
