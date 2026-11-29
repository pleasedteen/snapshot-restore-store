import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mkdirp } from './util';
import { cleanupAbandonedArchives } from './capacity';

export const DB_FILE = 'meta.db';
export const BLOB_DIR = 'blobs';
export const TMP_DIR = 'tmp';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = FULL;
PRAGMA temp_store = MEMORY;
-- 锁竞争时等待最多 5 秒而不是立刻报 SQLITE_BUSY：
-- WAL 下读写本可并发，配合 busy_timeout 可容忍短暂的检查点/写事务占用。
PRAGMA busy_timeout = 5000;

-- 仓库级配置（如可选的正文容量上限）。老仓库没有记录 -> 视为未启用。
CREATE TABLE IF NOT EXISTS repo_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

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

-- 归档租约：每个进行中的归档一条，记录持有进程/主机与心跳时间。
-- 用于区分"仍在运行"与"被强杀后遗留"的归档——重开仓库时只清理后者的
-- 暂存引用与额度占用，存活归档（同仓库并发归档）的占用原样保留。
CREATE TABLE IF NOT EXISTS archive_leases (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id   INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  pid          INTEGER NOT NULL,
  host         TEXT NOT NULL,
  start_ticks  TEXT NOT NULL DEFAULT '',
  heartbeat_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leases_version ON archive_leases(version_id);
`;

export interface RepoLayout {
  root: string;
  dbPath: string;
  blobRoot: string;
  tmpRoot: string;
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
  const layout: RepoLayout = {
    root: path.resolve(root),
    dbPath: path.join(root, DB_FILE),
    blobRoot: path.join(root, BLOB_DIR),
    tmpRoot: path.join(root, TMP_DIR),
  };
  mkdirp(layout.blobRoot);
  mkdirp(layout.tmpRoot);

  const existed = fs.existsSync(layout.dbPath);
  const db = new DatabaseSync(layout.dbPath);
  db.exec(SCHEMA);

  if (existed) {
    // 清理"陈旧"的归档暂存：归档进程被强制结束后，版本可能停留在 staging。
    // 借助归档租约精确判定：进程已不在/pid 被复用/心跳超时的归档 -> 释放其暂存
    // 引用、版本与正文额度占用；仍存活的其他归档（及其占用）原样保留。
    // 失去引用的物理 blob 在同一写事务内一并释放。老仓库无租约的陈旧暂存也清理。
    cleanupAbandonedArchives(db, layout.blobRoot);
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
