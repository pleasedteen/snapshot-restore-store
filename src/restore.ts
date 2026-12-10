import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import {
  EntryRecord,
  GcReport,
  RestoreProgress,
  RestoreTaskRow,
  RestoreFileState,
  VersionRow,
} from './types';
import { blobPath, mkdirp, safeJoin } from './util';
import { fire } from './hooks';
import { runGc } from './gc';
import { HistoryIndex } from './history';

interface FileRow {
  id: number;
  rel: string;
  type: 'file' | 'symlink' | 'dir';
  hash: string | null;
  size: number;
  mode: number;
}

function getVersion(db: DatabaseSync, version: string): VersionRow {
  const row = db.prepare('SELECT * FROM versions WHERE version = ?').get(version) as
    | VersionRow
    | undefined;
  if (!row) throw new Error(`版本不存在: ${version}`);
  return row;
}

function isDirNonEmpty(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * 创建（或接续）一个恢复任务。
 * - 新版本恢复要求目标目录为空（不存在则创建），避免污染调用方数据
 * - 已存在的 active 任务（同版本同目标）直接接续，只处理尚未确认交付的文件
 * - 撤下的版本不能再发起新恢复；但已开始的恢复仍可接续
 */
export function startRestore(
  db: DatabaseSync,
  version: string,
  targetDir: string,
): RestoreTaskRow {
  const v = getVersion(db, version);
  const target = path.resolve(targetDir);

  const existing = db
    .prepare('SELECT * FROM restore_tasks WHERE version_id = ? AND target_dir = ? AND state = ?')
    .get(v.id, target, 'active') as RestoreTaskRow | undefined;
  if (existing) return existing;

  if (v.status === 'removed') {
    throw new Error(`版本 ${version} 已撤下，不能发起新的恢复`);
  }

  if (fs.existsSync(target) && isDirNonEmpty(target)) {
    throw new Error(`恢复目标目录非空，请使用空目录: ${target}`);
  }
  mkdirp(target);

  const info = db
    .prepare('INSERT INTO restore_tasks (version_id, target_dir, state) VALUES (?, ?, ?)')
    .run(v.id, target, 'active' as const);
  const taskId = Number(info.lastInsertRowid);

  const rows = db
    .prepare('SELECT id, rel, type, hash, size, mode FROM files WHERE version_id = ? ORDER BY rel')
    .all(v.id) as FileRow[];
  const ins = db.prepare(
    'INSERT INTO restore_files (task_id, rel, type, hash, size, mode, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of rows) {
    ins.run(taskId, r.rel, r.type, r.hash, r.size, r.mode, 'pending');
  }
  return db.prepare('SELECT * FROM restore_tasks WHERE id = ?').get(taskId) as RestoreTaskRow;
}

function getTask(db: DatabaseSync, taskId: number): RestoreTaskRow {
  const row = db.prepare('SELECT * FROM restore_tasks WHERE id = ?').get(taskId) as
    | RestoreTaskRow
    | undefined;
  if (!row) throw new Error(`恢复任务不存在: #${taskId}`);
  return row;
}

export function getProgress(db: DatabaseSync, taskId: number): RestoreProgress {
  const task = getTask(db, taskId);
  const files = db
    .prepare('SELECT * FROM restore_files WHERE task_id = ? ORDER BY rel')
    .all(taskId) as RestoreFileState[];
  const delivered = files.filter((f) => f.status === 'delivered').length;
  const pending = files.filter((f) => f.status === 'pending').length;
  const corrupt = files.filter((f) => f.status === 'corrupt').length;
  return { task, total: files.length, delivered, pending, corrupt, files };
}

export interface EntryDelivery {
  status: 'delivered' | 'corrupt';
  error: string | null;
}

/**
 * 交付单个清单条目到目标目录（不依赖恢复任务行）：
 * 目录/符号链接原样重建；普通文件重新计算 blob sha256 核验，
 * 走同目录临时文件 + 原子 rename，失败返回 corrupt 原因而不抛断整批。
 * 恢复任务的逐文件落库与 `history-restore` 命令共用这一核心。
 */
export function deliverEntry(
  layout: RepoLayout,
  target: string,
  f: Pick<RestoreFileState, 'rel' | 'type' | 'hash' | 'size' | 'mode'>,
): EntryDelivery {
  const dest = safeJoin(target, f.rel);
  mkdirp(path.dirname(dest));

  try {
    if (f.type === 'dir') {
      mkdirp(dest);
      try {
        fs.chmodSync(dest, f.mode);
      } catch {
        /* 权限调整失败不致命 */
      }
      return { status: 'delivered', error: null };
    }

    if (f.type === 'symlink') {
      try {
        fs.unlinkSync(dest);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      fs.symlinkSync(f.hash ?? '', dest);
      return { status: 'delivered', error: null };
    }

    // 普通文件：blob 必须物理存在且 sha256 重新核验通过，否则记为损坏。
    const src = blobPath(layout.blobRoot, f.hash as string);
    if (!fs.existsSync(src)) {
      return { status: 'corrupt', error: `blob 缺失: ${f.hash}` };
    }
    const buf = fs.readFileSync(src);
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual !== f.hash) {
      return { status: 'corrupt', error: `blob 校验失败: 期望 ${f.hash}，实际 ${actual}` };
    }

    // 同目录临时文件 + 原子 rename，保证"已确认交付"的文件不会出现半截内容。
    const tmp = path.join(
      path.dirname(dest),
      `.snap-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    fs.writeFileSync(tmp, buf);
    try {
      fs.chmodSync(tmp, f.mode);
    } catch {
      /* 权限调整失败不致命 */
    }
    fs.renameSync(tmp, dest);
    return { status: 'delivered', error: null };
  } catch (err) {
    return { status: 'corrupt', error: `交付异常: ${(err as Error).message}` };
  }
}

/** 交付单个目录条目；任何失败都转为 corrupt 记录，不中断同版其他文件。 */
function deliverOne(
  db: DatabaseSync,
  layout: RepoLayout,
  taskId: number,
  target: string,
  f: RestoreFileState,
): void {
  const mark = (status: 'delivered' | 'corrupt', error: string | null): void => {
    db.prepare(
      'UPDATE restore_files SET status = ?, error = ?, attempts = attempts + 1 WHERE id = ?',
    ).run(status, error, f.id);
    db.prepare("UPDATE restore_tasks SET updated_at = datetime('now') WHERE id = ?").run(taskId);
  };

  const r = deliverEntry(layout, target, f);
  mark(r.status, r.error);
}

export interface DirectRestoreResult {
  total: number;
  delivered: number;
  corrupt: number;
  results: Array<{ rel: string; status: 'delivered' | 'corrupt'; error: string | null }>;
}

/**
 * 不经过恢复任务，直接按一份完整清单把版本恢复到空目录
 * （`snap history-restore` 用它验证已整理历史 segment 的完整可恢复性）。
 * 与任务恢复相同的核验/原子交付规则；损坏条目计数并继续，调用方按
 * corrupt 数决定退出码 2。
 */
export async function restoreFromEntries(
  layout: RepoLayout,
  entries: EntryRecord[],
  targetDir: string,
): Promise<DirectRestoreResult> {
  const target = path.resolve(targetDir);
  if (fs.existsSync(target) && isDirNonEmpty(target)) {
    throw new Error(`恢复目标目录非空，请使用空目录: ${target}`);
  }
  mkdirp(target);

  const ordered = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const results: DirectRestoreResult['results'] = [];
  let delivered = 0;
  let corrupt = 0;
  for (const e of ordered) {
    await fire(`history-restore:file:${e.rel}`);
    await fire('history-restore:file');
    const r = deliverEntry(layout, target, e);
    results.push({ rel: e.rel, status: r.status, error: r.error });
    if (r.status === 'delivered') delivered += 1;
    else corrupt += 1;
  }
  return { total: entries.length, delivered, corrupt, results };
}

export interface RunResult {
  progress: RestoreProgress;
  /** 本次调用新交付 / 新发现损坏的条目数（不含历史已确认部分）。 */
  newlyDelivered: number;
  newlyCorrupt: number;
}

/**
 * 执行（或接续执行）恢复任务：只处理 pending 条目。
 * 每交付/判损一个条目立即独立事务落库，因此进程被 SIGKILL 后重开仓库，
 * 已确认的文件不会重复处理，任务可从断点继续。
 */
export async function runRestore(
  db: DatabaseSync,
  layout: RepoLayout,
  taskId: number,
): Promise<RunResult> {
  const task = getTask(db, taskId);
  if (task.state !== 'active') {
    // 终态任务的明细可能已被整理压缩进 segment：优先返回压缩段中的完整
    // 进度（与 `task` 命令口径一致），否则读主表。
    const progress = new HistoryIndex(db, layout).taskProgress(taskId) ?? getProgress(db, taskId);
    return { progress, newlyDelivered: 0, newlyCorrupt: 0 };
  }

  let newlyDelivered = 0;
  let newlyCorrupt = 0;

  // 本次调用的尝试序号：上次运行判损（attempts 小于本序号）的条目允许重试一次；
  // 本次运行内再次判损的条目不再重复处理，避免损坏文件导致死循环。
  const maxAttempt = Number(
    (db.prepare('SELECT COALESCE(MAX(attempts),0) AS m FROM restore_files WHERE task_id = ?').get(taskId) as {
      m: number | bigint;
    }).m,
  );
  const thisAttempt = maxAttempt + 1;

  while (true) {
    // 只处理"尚未确认交付"的条目：
    //   pending（从未处理）或上次运行判损（attempts < 本次序号）的 corrupt 条目。
    const f = db
      .prepare(
        `SELECT * FROM restore_files
          WHERE task_id = ?
            AND (status = 'pending' OR (status = 'corrupt' AND attempts < ?))
          ORDER BY id LIMIT 1`,
      )
      .get(taskId, thisAttempt) as RestoreFileState | undefined;
    if (!f) break;

    // 测试钩子：可在某个 pending 文件交付前暂停（用于 SIGKILL 续跑、与回收重叠验证）。
    await fire(`restore:file:${f.rel}`);
    await fire('restore:file');

    deliverOne(db, layout, taskId, task.target_dir, f);
    const after = db.prepare('SELECT status FROM restore_files WHERE id = ?').get(f.id) as {
      status: string;
    };
    if (after.status === 'delivered') newlyDelivered += 1;
    else newlyCorrupt += 1;
  }

  const progress = getProgress(db, taskId);
  if (progress.pending === 0 && task.state === 'active') {
    const finalState = progress.corrupt === 0 ? 'complete' : 'active';
    db.prepare('UPDATE restore_tasks SET state = ?, updated_at = datetime(\'now\') WHERE id = ?').run(
      finalState,
      taskId,
    );
    progress.task.state = finalState;
  }
  return { progress, newlyDelivered, newlyCorrupt };
}

/**
 * 取消未完成的恢复：
 * - 释放该任务对所有"尚未交付"文件内容的引用（删除 pending 行，
 *   损坏条目保留记录用于排障），随后回收即可释放无其他引用的 blob
 * - 已交付文件保留在目标目录（属于用户已拿到的产物）
 */
export function cancelRestore(db: DatabaseSync, taskId: number): RestoreProgress {
  const task = getTask(db, taskId);
  if (task.state !== 'active') {
    throw new Error(`任务 #${taskId} 状态为 ${task.state}，无需取消`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("DELETE FROM restore_files WHERE task_id = ? AND status = 'pending'").run(taskId);
    db.prepare("UPDATE restore_tasks SET state = 'cancelled', updated_at = datetime('now') WHERE id = ?").run(
      taskId,
    );
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }
  return getProgress(db, taskId);
}

/**
 * 恢复任务结束（complete/cancelled）后做一次按需回收，释放失去引用的内容。
 * 包装 gc.runGc 便于 CLI 复用。
 */
export async function gcAfterRestore(
  db: DatabaseSync,
  layout: RepoLayout,
): Promise<GcReport> {
  return runGc(db, layout);
}

/** 读出版本的完整清单（list/排障用）。 */
export function listVersionEntries(db: DatabaseSync, versionId: number): EntryRecord[] {
  return db
    .prepare('SELECT rel, type, hash, size, mode FROM files WHERE version_id = ? ORDER BY rel')
    .all(versionId) as EntryRecord[];
}
