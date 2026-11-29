import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { blobPath } from './util';

/**
 * 回收记录（reclaim record）。
 *
 * 目标：按内容摘要（sha256）就能查到"这条内容为什么不再被引用、最后一条有效引用
 * 是被哪个操作移除的、正文到底清掉没有"，而**不需要读取正文、也不需要扫描其他
 * 摘要的历史**。
 *
 * 关键概念：
 * - 有效引用只有三类（与 gc 的判定完全一致）：
 *     1. 可见版本（visible）文件清单引用
 *     2. 归档暂存引用（archive_staging）
 *     3. 活动恢复任务中尚未交付的文件（pending）
 * - 当某个操作移除引用后，针对受影响的摘要做一次**定向**可达性判断；若不再有
 *   任何有效引用，就为该摘要的当前"入库代次"落一条 pending_cleanup 记录。
 * - 仅元数据（引用/清单）变化时状态是 pending_cleanup；只有物理 blob 真正
 *   unlink 之后才转为 content_released。
 * - 每次"重新入库"都会推进代次（generation），因此同摘要的两次回收记录可区分。
 */

export type ReclaimStatus = 'pending_cleanup' | 'content_released' | 'reused';
export type RefKind = 'version' | 'archive' | 'restore';

export interface EffectiveRef {
  kind: RefKind;
  id: number;
  detail: string;
}

export interface ZeroEvent {
  /** 归零原因分类，稳定 token，便于脚本判断。 */
  cause: string;
  /** 实际移除最后一条有效引用的操作，便于人排查。 */
  operation: string;
  refKind: RefKind | null;
  refId: number | null;
  refDetail: string | null;
  /** 人类可读的归零原因说明。 */
  detail: string;
}

export interface ReclaimEventRow {
  id: number;
  sha256: string;
  generation: number;
  size: number;
  cause: string;
  operation: string;
  ref_kind: string | null;
  ref_id: number | null;
  ref_detail: string | null;
  detail: string;
  zeroed_at: string;
  status: ReclaimStatus;
  released_at: string | null;
}

interface GenerationRow {
  generation: number | bigint;
  active: number | bigint;
}

interface BlobSizeRow {
  size: number | bigint;
}

/** 按 sha256 定向查询当前全部有效引用（只读元数据）。 */
export function effectiveRefs(db: DatabaseSync, sha: string): EffectiveRef[] {
  const out: EffectiveRef[] = [];
  const versions = db
    .prepare(
      `SELECT v.id AS id, v.version AS detail
         FROM files f
         JOIN versions v ON v.id = f.version_id
        WHERE f.hash = ? AND f.type = 'file' AND v.status = 'visible'
        GROUP BY v.id`,
    )
    .all(sha) as { id: number | bigint; detail: string }[];
  for (const r of versions) out.push({ kind: 'version', id: Number(r.id), detail: r.detail });

  const staging = db
    .prepare(
      `SELECT v.id AS id, v.version AS detail
         FROM archive_staging s
         JOIN blobs b ON b.id = s.blob_id
         JOIN versions v ON v.id = s.version_id
        WHERE b.sha256 = ?
        GROUP BY v.id`,
    )
    .all(sha) as { id: number | bigint; detail: string }[];
  for (const r of staging) out.push({ kind: 'archive', id: Number(r.id), detail: r.detail });

  const restores = db
    .prepare(
      `SELECT rt.id AS id, rt.target_dir AS detail
         FROM restore_files rf
         JOIN restore_tasks rt ON rt.id = rf.task_id
        WHERE rf.hash = ? AND rf.type = 'file' AND rf.status = 'pending' AND rt.state = 'active'
        GROUP BY rt.id`,
    )
    .all(sha) as { id: number | bigint; detail: string }[];
  for (const r of restores) out.push({ kind: 'restore', id: Number(r.id), detail: r.detail });

  return out;
}

/**
 * 摘要重新入库时推进代次；调用方必须已在写事务内。
 *
 * contentWasPresent 表示本次入库前物理 blob 是否还在：
 * - 还在：上一代的待清理内容被新一代复用，旧记录标记 reused，**不能删除正文**
 * - 不在：上一代正文确已释放，旧记录补记为 content_released
 */
export function activateGeneration(
  db: DatabaseSync,
  sha: string,
  contentWasPresent: boolean,
): { generation: number; reusedPrevious: boolean } {
  const g = db
    .prepare('SELECT generation, active FROM blob_generations WHERE sha256 = ?')
    .get(sha) as GenerationRow | undefined;

  const markPrevious = (prevGeneration: number): boolean => {
    const prev = db
      .prepare(
        "SELECT id FROM reclaim_events WHERE sha256 = ? AND generation = ? AND status = 'pending_cleanup'",
      )
      .get(sha, prevGeneration) as { id: number | bigint } | undefined;
    if (!prev) return false;
    if (contentWasPresent) {
      db.prepare(
        `UPDATE reclaim_events
            SET status = 'reused',
                detail = detail || '；同摘要重新入库，待清理内容由新一代复用'
          WHERE id = ?`,
      ).run(prev.id);
    } else {
      db.prepare(
        `UPDATE reclaim_events
            SET status = 'content_released',
                released_at = datetime('now'),
                detail = detail || '；同摘要重新入库时正文已不在库，确认已释放'
          WHERE id = ?`,
      ).run(prev.id);
    }
    return true;
  };

  if (!g) {
    const maxRow = db
      .prepare('SELECT COALESCE(MAX(generation), 0) AS m FROM reclaim_events WHERE sha256 = ?')
      .get(sha) as { m: number | bigint };
    const prior = Number(maxRow.m);
    const generation = prior > 0 ? prior + 1 : 1;
    db.prepare(
      'INSERT INTO blob_generations (sha256, generation, active) VALUES (?, ?, 1)',
    ).run(sha, generation);
    const reusedPrevious = prior > 0 ? markPrevious(prior) : false;
    return { generation, reusedPrevious };
  }

  const generation = Number(g.generation);
  if (Number(g.active) === 1) return { generation, reusedPrevious: false };

  const next = generation + 1;
  db.prepare('UPDATE blob_generations SET generation = ?, active = 1 WHERE sha256 = ?').run(
    next,
    sha,
  );
  const reusedPrevious = markPrevious(generation);
  return { generation: next, reusedPrevious };
}

/**
 * 若摘要当前已无任何有效引用，为它的当前代次登记一条 pending_cleanup 记录。
 * 调用方必须已处于写事务中，保证"引用判定"与"记录落库"原子。
 *
 * 返回 true 表示确认无引用（调用方可安全释放元数据/正文）。
 */
export function recordZeroIfUnreferenced(
  db: DatabaseSync,
  sha: string,
  ev: ZeroEvent,
): boolean {
  if (effectiveRefs(db, sha).length > 0) return false;

  const blob = db
    .prepare('SELECT size FROM blobs WHERE sha256 = ?')
    .get(sha) as BlobSizeRow | undefined;
  if (!blob) return false;

  const g = db
    .prepare('SELECT generation, active FROM blob_generations WHERE sha256 = ?')
    .get(sha) as GenerationRow | undefined;

  let generation: number;
  if (!g) {
    generation = 1;
    db.prepare(
      'INSERT INTO blob_generations (sha256, generation, active) VALUES (?, 1, 0)',
    ).run(sha);
  } else {
    generation = Number(g.generation);
    if (Number(g.active) === 1) {
      db.prepare('UPDATE blob_generations SET active = 0 WHERE sha256 = ?').run(sha);
    }
  }

  db.prepare(
    `INSERT OR IGNORE INTO reclaim_events
       (sha256, generation, size, cause, operation, ref_kind, ref_id, ref_detail, detail, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_cleanup')`,
  ).run(
    sha,
    generation,
    Number(blob.size),
    ev.cause,
    ev.operation,
    ev.refKind,
    ev.refId,
    ev.refDetail,
    ev.detail,
  );
  return true;
}

/** 批量定向登记归零记录（自带写事务）。 */
export function recordZeroForHashes(
  db: DatabaseSync,
  hashes: string[],
  evFactory: (sha: string) => ZeroEvent,
): void {
  const unique = Array.from(new Set(hashes));
  if (unique.length === 0) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const sha of unique) recordZeroIfUnreferenced(db, sha, evFactory(sha));
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }
}

export function markContentReleased(
  db: DatabaseSync,
  sha: string,
  generation: number,
): void {
  db.prepare(
    `UPDATE reclaim_events
        SET status = 'content_released', released_at = datetime('now')
      WHERE sha256 = ? AND generation = ? AND status = 'pending_cleanup'`,
  ).run(sha, generation);
}

export function markReused(db: DatabaseSync, sha: string, generation: number): void {
  db.prepare(
    `UPDATE reclaim_events
        SET status = 'reused',
            detail = detail || '；待清理期间该摘要重新被引用，内容未释放'
      WHERE sha256 = ? AND generation = ? AND status = 'pending_cleanup'`,
  ).run(sha, generation);
}

/**
 * 回收中断后的对账（重开仓库/下一轮回收都会调用）：
 * 只处理 pending_cleanup 记录，按"物理正文是否仍在 + 当前有效代次"修正状态。
 * - 新一代已启用（内容被复用） -> reused，绝不删除正文
 * - 正文已不存在 -> content_released（即使上次进程还没来得及落库）
 * - 元数据已删除但正文仍在（回收在 unlink 前被杀） -> 补做 unlink，再置 released
 */
export function reconcilePendingReclaims(
  db: DatabaseSync,
  blobRoot: string,
): { released: number; reused: number } {
  const pending = db
    .prepare(
      "SELECT sha256, generation FROM reclaim_events WHERE status = 'pending_cleanup' ORDER BY id",
    )
    .all() as { sha256: string; generation: number | bigint }[];
  if (pending.length === 0) return { released: 0, reused: 0 };

  let released = 0;
  let reused = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of pending) {
      const sha = row.sha256;
      const generation = Number(row.generation);

      const g = db
        .prepare('SELECT generation, active FROM blob_generations WHERE sha256 = ?')
        .get(sha) as GenerationRow | undefined;
      const blob = db.prepare('SELECT id FROM blobs WHERE sha256 = ?').get(sha) as
        | { id: number | bigint }
        | undefined;

      // 新一代已经启用：内容被重新引用，旧代清理作废。
      if (g && Number(g.active) === 1 && Number(g.generation) > generation) {
        markReused(db, sha, generation);
        reused += 1;
        continue;
      }

      // 当前代次仍处于活跃态（理论上归零后不应如此）：若仍有引用则复用，否则交给
      // 正常回收流程处理，避免误删。
      if (g && Number(g.active) === 1) {
        if (effectiveRefs(db, sha).length > 0) {
          markReused(db, sha, generation);
          reused += 1;
        }
        continue;
      }

      const p = blobPath(blobRoot, sha);
      let present = true;
      try {
        fs.lstatSync(p);
      } catch {
        present = false;
      }

      if (!present) {
        markContentReleased(db, sha, generation);
        released += 1;
        continue;
      }

      // 元数据仍在：等本轮/下一轮正常回收删除，不在对账阶段抢跑。
      if (blob) continue;

      try {
        fs.unlinkSync(p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
      markContentReleased(db, sha, generation);
      released += 1;
    }
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }
  return { released, reused };
}

export interface ReclaimRecordView {
  generation: number;
  size: number;
  /** 数据库记录的状态。 */
  status: ReclaimStatus;
  /** 结合"正文当前是否还在盘上"修正后的实际状态。 */
  actualStatus: ReclaimStatus;
  /** 正文当前是否还在仓库中（只做 stat，不读内容）。 */
  contentPresent: boolean;
  cause: string;
  operation: string;
  refKind: string | null;
  refId: number | null;
  refDetail: string | null;
  detail: string;
  zeroedAt: string;
  releasedAt: string | null;
}

export interface ReclaimQueryResult {
  digest: string;
  records: ReclaimRecordView[];
  summary: {
    zeroed: boolean;
    pendingCleanup: number;
    contentReleased: number;
    reused: number;
    latestGeneration: number | null;
  };
}

/**
 * 按正文摘要查询回收记录。
 * 只走 reclaim_events 上按 sha256 的索引，不读取正文、不扫描其他摘要的历史。
 */
export function queryReclaim(
  db: DatabaseSync,
  blobRoot: string,
  sha: string,
): ReclaimQueryResult {
  const rows = db
    .prepare(
      `SELECT id, sha256, generation, size, cause, operation, ref_kind, ref_id, ref_detail,
              detail, zeroed_at, status, released_at
         FROM reclaim_events
        WHERE sha256 = ?
        ORDER BY generation, id`,
    )
    .all(sha) as ReclaimEventRow[];

  let contentPresent = false;
  if (rows.length > 0) {
    try {
      fs.lstatSync(blobPath(blobRoot, sha));
      contentPresent = true;
    } catch {
      contentPresent = false;
    }
  }

  const records: ReclaimRecordView[] = rows.map((r) => {
    const status = r.status;
    let actualStatus: ReclaimStatus = status;
    if (status === 'pending_cleanup') {
      // 只有元数据变化（引用归零）但正文仍在盘上 -> 仍算待清理。
      actualStatus = contentPresent ? 'pending_cleanup' : 'content_released';
    }
    return {
      generation: Number(r.generation),
      size: Number(r.size),
      status,
      actualStatus,
      contentPresent,
      cause: r.cause,
      operation: r.operation,
      refKind: r.ref_kind,
      refId: r.ref_id === null ? null : Number(r.ref_id),
      refDetail: r.ref_detail,
      detail: r.detail,
      zeroedAt: r.zeroed_at,
      releasedAt: r.released_at,
    };
  });

  const effective = (r: ReclaimRecordView): ReclaimStatus =>
    r.status === 'pending_cleanup' ? r.actualStatus : r.status;

  return {
    digest: sha,
    records,
    summary: {
      zeroed: records.length > 0,
      pendingCleanup: records.filter((r) => effective(r) === 'pending_cleanup').length,
      contentReleased: records.filter((r) => effective(r) === 'content_released').length,
      reused: records.filter((r) => effective(r) === 'reused').length,
      latestGeneration: records.length > 0 ? records[records.length - 1].generation : null,
    },
  };
}
