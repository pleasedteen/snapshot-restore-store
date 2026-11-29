import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { EntryRecord } from './types';
import { blobPath, mkdirp, safeJoin, toRel } from './util';
import { fire } from './hooks';
import {
  getCapacityLimit,
  heartbeatArchiveLease,
  insertArchiveLease,
  reclaimUnreferenced,
} from './capacity';

/**
 * 递归遍历源目录，返回排序后的完整条目清单。
 * - 普通文件 / 符号链接 / 目录三类；不跟随符号链接（链接本身作为条目归档）
 * - 不支持 FIFO、socket、设备文件等特殊类型，遇到直接报错，避免静默丢内容
 */
export function walkSource(sourceDir: string): EntryRecord[] {
  const out: EntryRecord[] = [];
  const visit = (dir: string): void => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = toRel(sourceDir, abs);
      const lstat = fs.lstatSync(abs);
      if (lstat.isSymbolicLink()) {
        const target = fs.readlinkSync(abs);
        out.push({ rel, type: 'symlink', hash: target, size: 0, mode: lstat.mode & 0o777 });
      } else if (lstat.isFile()) {
        out.push({ rel, type: 'file', hash: null, size: lstat.size, mode: lstat.mode & 0o777 });
      } else if (lstat.isDirectory()) {
        out.push({ rel, type: 'dir', hash: null, size: 0, mode: lstat.mode & 0o777 });
        visit(abs);
      } else {
        throw new Error(`不支持的文件类型（仅普通文件/目录/符号链接）: ${rel}`);
      }
    }
  };
  visit(sourceDir);
  return out;
}

function sha256File(abs: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(abs));
  return hash.digest('hex');
}

/** 容量不足（已尝试回收仍放不下）时抛出，CLI 转成明确拒绝。 */
export class CapacityExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapacityExceededError';
  }
}

export interface EnsureBlobResult {
  blobId: number;
  /** 本次是否新增了一条 blobs 行（即真正占用了新额度）。 */
  stored: boolean;
}

/**
 * 在写事务里为某内容块占位。返回 null 表示容量不足（未做任何登记）。
 * - 已有 blob（去重命中）只登记暂存引用，不新增行、不额外占额度
 * - 新 blob 判定 used + size <= limit 后才插入行
 */
function tryReserveBlob(
  db: DatabaseSync,
  sha: string,
  size: number,
  versionId: number,
): EnsureBlobResult | null {
  const limit = getCapacityLimit(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT id FROM blobs WHERE sha256 = ?').get(sha) as
      | { id: number }
      | undefined;
    if (existing) {
      db.prepare(
        'INSERT OR IGNORE INTO archive_staging (version_id, blob_id) VALUES (?, ?)',
      ).run(versionId, existing.id);
      db.exec('COMMIT');
      return { blobId: existing.id, stored: false };
    }

    if (limit !== null) {
      const used = Number(
        (
          db.prepare('SELECT COALESCE(SUM(size),0) AS s FROM blobs').get() as {
            s: number | bigint;
          }
        ).s,
      );
      if (used + size > limit) {
        db.exec('ROLLBACK');
        return null;
      }
    }

    const info = db
      .prepare('INSERT INTO blobs (sha256, size, refcount) VALUES (?, ?, 0)')
      .run(sha, size);
    const blobId = Number(info.lastInsertRowid);
    db.prepare(
      'INSERT OR IGNORE INTO archive_staging (version_id, blob_id) VALUES (?, ?)',
    ).run(versionId, blobId);
    db.exec('COMMIT');
    return { blobId, stored: true };
  } catch (err) {
    // 事务内已 ROLLBACK 的分支不会走到这里重复回滚；此处覆盖 run() 抛错等情形。
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚 */
    }
    throw err;
  }
}

/**
 * 确保某个内容 blob 已入库，返回 blobs 表行 id。
 *
 * 去重策略：按 sha256 全仓库唯一。所有"检查容量 -> 登记 blobs 行 / 复用已有行
 * -> 登记暂存引用"都在同一个 BEGIN IMMEDIATE 事务里完成，因此并发归档的写者
 * 被 SQLite 串行化，"已存 + 暂存"合计永远不会越过上限。
 *
 * 复用已存在的 blob（去重命中，含同一版本内的重复内容）不新增行、不额外占额度；
 * 因此即便仓库已满，纯复用的归档仍能发布。
 *
 * 空间不足时先回收无引用正文再重试一次；仍不足则抛 CapacityExceededError
 * （此时未登记任何东西，上层回滚整版，不留下半版）。
 *
 * 物理落盘在元数据登记之后，用 tmp + rename 原子写入；落盘失败则撤销本次
 * 登记的占用，避免虚占额度。
 */
export function ensureBlob(
  db: DatabaseSync,
  layout: RepoLayout,
  sha: string,
  size: number,
  sourceFile: string,
  versionId: number,
): EnsureBlobResult {
  let reserved = tryReserveBlob(db, sha, size, versionId);
  if (reserved === null) {
    // 空间不足：先回收无引用正文，再试一次；仍不足则明确拒绝（此时未登记任何东西）。
    reclaimUnreferenced(db, layout.blobRoot);
    reserved = tryReserveBlob(db, sha, size, versionId);
    if (reserved === null) {
      const limit = getCapacityLimit(db) as number;
      const used = Number(
        (db.prepare('SELECT COALESCE(SUM(size),0) AS s FROM blobs').get() as { s: number | bigint })
          .s,
      );
      throw new CapacityExceededError(
        `正文容量不足：上限 ${limit} 字节，已用 ${used} 字节，本次需要再存 ${size} 字节`,
      );
    }
  }

  const target = blobPath(layout.blobRoot, sha);
  if (!fs.existsSync(target)) {
    // 物理 blob 不存在：硬链接（跨设备回退拷贝）落盘。
    mkdirp(path.dirname(target));
    const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      try {
        fs.linkSync(sourceFile, tmp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        fs.copyFileSync(sourceFile, tmp);
      }
      fs.renameSync(tmp, target);
    } catch (err) {
      // 落盘失败：撤销本事务登记的占用，避免留下半版 / 虚占额度。
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 忽略 */
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM archive_staging WHERE version_id = ? AND blob_id = ?').run(
          versionId,
          reserved.blobId,
        );
        // 仅当该 blob 已无其他暂存引用时才撤销行，避免误删并发归档复用的内容。
        if (reserved.stored) {
          const stillUsed = db
            .prepare('SELECT 1 FROM archive_staging WHERE blob_id = ? LIMIT 1')
            .get(reserved.blobId);
          if (!stillUsed) db.prepare('DELETE FROM blobs WHERE id = ?').run(reserved.blobId);
        }
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
      throw err;
    }
  }
  return reserved;
}

export interface ArchiveResult {
  versionId: number;
  entryCount: number;
  blobCount: number;
  bytesStored: number;
  uniqueBlobs: number;
  /** 真正新占用的正文字节数（去重后新增 blobs 行）。 */
  bytesNew: number;
}

/**
 * 归档一个产物目录为指定版本。
 *
 * 可见性保证：版本先以 staging 状态建出，全部条目处理完、清单与引用在一个
 * BEGIN IMMEDIATE 事务里提交后才切换为 visible。任何中途失败/被杀，版本都
 * 不会出现在版本列表中；重跑同一版本名会先清理上次的残留暂存。
 *
 * 并发容量保证：每个新内容块在独立写事务里"判容量 + 登记"，写者串行化，
 * 已存与暂存合计不超上限；复用已有内容不占额度。
 */
export async function archive(
  db: DatabaseSync,
  layout: RepoLayout,
  sourceDir: string,
  version: string,
): Promise<ArchiveResult> {
  const absSource = path.resolve(sourceDir);
  const lstat = fs.lstatSync(absSource);
  if (!lstat.isDirectory()) throw new Error(`归档源不是目录: ${absSource}`);

  // 同名版本：仅允许清理上次失败留下的 staging；visible/removed 都拒绝覆盖。
  const existing = db.prepare('SELECT id, status FROM versions WHERE version = ?').get(version) as
    | { id: number; status: string }
    | undefined;
  if (existing && existing.status !== 'staging') {
    throw new Error(`版本 ${version} 已存在（状态 ${existing.status}），不能重复归档`);
  }

  const entries = walkSource(absSource);
  const fileEntries = entries.filter((e) => e.type === 'file');

  let versionId: number;
  let leaseId: number;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (existing) {
      versionId = existing.id;
      // 清理上次残留的文件清单、暂存引用与租约；blob 本身由回收按引用处理。
      db.prepare('DELETE FROM files WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM archive_staging WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM archive_leases WHERE version_id = ?').run(versionId);
    } else {
      const info = db
        .prepare("INSERT INTO versions (version, status) VALUES (?, 'staging')")
        .run(version);
      versionId = Number(info.lastInsertRowid);
    }
    leaseId = insertArchiveLease(db, versionId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  let blobCount = 0;
  let bytesStored = 0;
  let bytesNew = 0;
  const distinct = new Set<string>();

  try {
    for (const e of fileEntries) {
      // 测试钩子：可暂停在文件内容读写阶段（与回收并发验证用）。
      await fire('archive:file');
      const abs = safeJoin(absSource, e.rel);
      const sha = sha256File(abs);
      e.hash = sha;
      const r = ensureBlob(db, layout, sha, e.size, abs, versionId);
      if (r.stored) bytesNew += e.size;
      distinct.add(sha);
      blobCount += 1;
      bytesStored += e.size;
      // 有心跳，重开仓库时不会把仍在运行的归档误判为废弃。
      heartbeatArchiveLease(db, leaseId);
    }

    // 整版提交：清单写入、blob 引用计数从暂存转正、版本转可见，单一事务。
    // 满额时"纯复用"归档同样走这里——它没有新增 blobs 行，不占额度，照常发布。
    const insertFile = db.prepare(
      'INSERT INTO files (version_id, rel, type, hash, size, mode) VALUES (?, ?, ?, ?, ?, ?)',
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        insertFile.run(versionId, e.rel, e.type, e.hash, e.size, e.mode);
      }
      // 暂存引用转为正式引用：refcount += 每个 blob 在本版本文件清单中的出现次数。
      db.prepare(
        `UPDATE blobs
           SET refcount = refcount + (
             SELECT COUNT(*) FROM files f
             WHERE f.version_id = ? AND f.hash = blobs.sha256 AND f.type = 'file'
           )
         WHERE id IN (SELECT blob_id FROM archive_staging WHERE version_id = ?)`,
      ).run(versionId, versionId);
      db.prepare('DELETE FROM archive_staging WHERE version_id = ?').run(versionId);
      db.prepare(
        "UPDATE versions SET status = 'visible', created_at = datetime('now') WHERE id = ?",
      ).run(versionId);
      db.prepare('DELETE FROM archive_leases WHERE id = ?').run(leaseId);
      db.prepare('COMMIT').run();
    } catch (err) {
      db.prepare('ROLLBACK').run();
      throw err;
    }
  } catch (err) {
    // 任意中途失败：撤销本版本暂存引用与租约，版本回到不可见；
    // 再回收因本次失败而失去引用的内容，立即归还额度（失败也不会留下半版）。
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare('DELETE FROM archive_staging WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM archive_leases WHERE version_id = ?').run(versionId);
      db.prepare("DELETE FROM versions WHERE id = ? AND status = 'staging'").run(versionId);
      db.exec('COMMIT');
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 忽略 */
      }
    }
    try {
      reclaimUnreferenced(db, layout.blobRoot);
    } catch {
      /* 回收失败不影响向上抛出原始错误 */
    }
    throw err;
  }

  return {
    versionId,
    entryCount: entries.length,
    blobCount,
    bytesStored,
    uniqueBlobs: distinct.size,
    bytesNew,
  };
}

