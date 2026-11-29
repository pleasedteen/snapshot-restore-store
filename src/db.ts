import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mkdirp } from './util';
import { reconcilePendingReclaims } from './reclaim';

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

-- 摘要代次：同摘要每"重新入库"一次代次 +1；active=1 表示当前代仍在使用。
-- 回收记录按摘要定向查询，删除 blob 行也不清理这里，因此同摘要的历史代次可区分。
CREATE TABLE IF NOT EXISTS blob_generations (
  sha256     TEXT PRIMARY KEY,
  generation INTEGER NOT NULL DEFAULT 1,
  active     INTEGER NOT NULL DEFAULT 1
);

-- 回收记录：某一代次的内容被归零时落一条。status：
--   pending_cleanup   仅有元数据变化（引用归零），正文尚在
--   content_released  正文已从仓库物理移除
--   reused            归零后同摘要重新入库，内容被新一代复用、未释放
-- 只按 sha256 建索引：查询某个摘要无需读取正文、也不扫描其他摘要的历史。
CREATE TABLE IF NOT EXISTS reclaim_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256      TEXT NOT NULL,
  generation  INTEGER NOT NULL,
  size        INTEGER NOT NULL,
  cause       TEXT NOT NULL,
  operation   TEXT NOT NULL,
  ref_kind    TEXT,
  ref_id      INTEGER,
  ref_detail  TEXT,
  detail      TEXT NOT NULL,
  zeroed_at   TEXT NOT NULL DEFAULT (datetime('now')),
  status      TEXT NOT NULL CHECK (status IN ('pending_cleanup','content_released','reused')),
  released_at TEXT,
  UNIQUE (sha256, generation)
);
CREATE INDEX IF NOT EXISTS idx_reclaim_sha ON reclaim_events(sha256);
CREATE INDEX IF NOT EXISTS idx_reclaim_status ON reclaim_events(status);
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
    // 回收中断后的对账：上一次进程可能在"元数据已归零 / 已删行"与"正文 unlink /
    // 记录升级"之间被强制结束。这里只处理 pending_cleanup 记录，按正文现状修正：
    //   - 新一代已启用（同摘要重新入库） -> reused，绝不删正文
    //   - 正文已不在 -> content_released
    //   - 元数据已删但正文仍在（unlink 前被杀） -> 补做 unlink 后置 content_released
    // 因此重开仓库后即可查到真实的归零原因与实际清理状态。
    reconcilePendingReclaims(db, layout.blobRoot);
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
