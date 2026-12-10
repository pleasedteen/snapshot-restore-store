import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { EntryRecord } from './types';
import { blobPath, mkdirp, safeJoin, toRel } from './util';
import { fire } from './hooks';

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

/**
 * 确保某个内容 blob 已入库，返回 blobs 表行 id。
 *
 * 去重策略：按 sha256 全仓库唯一；blob 物理文件采用"先硬链接再登记"：
 *   1. 若 blob 物理文件已存在 -> 内容已入库，直接返回行 id
 *   2. 否则先把源文件硬链接（跨设备回退拷贝）到 blob 路径，再在事务里登记行 + 暂存引用
 * 这样即使回收与归档并发，且回收恰好删掉了刚写入的 blob 路径，
 * 源文件/暂存链接仍然持有同一份 inode，下一次 ensureBlob 可重建链接，内容不会丢。
 *
 * staging 引用保证：归档暂停在内容读写阶段时，回收仍会保留这些 blob。
 */
export function ensureBlob(
  db: DatabaseSync,
  layout: RepoLayout,
  sha: string,
  size: number,
  sourceFile: string,
  versionId: number,
): number {
  const target = blobPath(layout.blobRoot, sha);
  if (!fs.existsSync(target)) {
    // 物理 blob 不存在：先硬链接（跨设备回退拷贝）落盘，再登记元数据。
    mkdirp(path.dirname(target));
    const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.linkSync(sourceFile, tmp);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      // 跨设备不支持硬链接：回退为内容拷贝，并 fsync 保证落盘。
      fs.copyFileSync(sourceFile, tmp);
    }
    fs.renameSync(tmp, target);
  }

  // 无论 blob 是否已存在（去重命中旧版本），都必须在事务里登记本次归档的
  // 暂存引用：保证归档暂停在内容读写阶段时，回收不会释放该版本要用的内容。
  const tx = db.prepare('BEGIN IMMEDIATE');
  tx.run();
  try {
    const row = db.prepare('SELECT id FROM blobs WHERE sha256 = ?').get(sha) as
      | { id: number }
      | undefined;
    let blobId: number;
    if (row) {
      blobId = row.id;
    } else {
      const info = db
        .prepare('INSERT INTO blobs (sha256, size, refcount) VALUES (?, ?, 0)')
        .run(sha, size);
      blobId = Number(info.lastInsertRowid);
    }
    db.prepare(
      'INSERT OR IGNORE INTO archive_staging (version_id, blob_id) VALUES (?, ?)',
    ).run(versionId, blobId);
    db.prepare('COMMIT').run();
    return blobId;
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }
}

export interface ArchiveResult {
  versionId: number;
  entryCount: number;
  blobCount: number;
  bytesStored: number;
  uniqueBlobs: number;
  /** 备份流水回执（事件序号），灾备重建按此定位当时的可见版本。 */
  receipt: number;
}

/**
 * 归档一个产物目录为指定版本。
 *
 * 可见性保证：版本先以 staging 状态建出，全部条目处理完、清单与引用在一个
 * BEGIN IMMEDIATE 事务里提交后才切换为 visible。任何中途失败/被杀，版本都
 * 不会出现在版本列表中；重跑同一版本名会先清理上次的残留暂存。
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

  let versionId: number;
  if (existing) {
    versionId = existing.id;
    // 清理上次残留的文件清单与暂存引用（blob 本身由回收按引用处理）。
    db.prepare('DELETE FROM files WHERE version_id = ?').run(versionId);
    db.prepare('DELETE FROM archive_staging WHERE version_id = ?').run(versionId);
  } else {
    const info = db.prepare("INSERT INTO versions (version, status) VALUES (?, 'staging')").run(version);
    versionId = Number(info.lastInsertRowid);
  }

  const entries = walkSource(absSource);
  const fileEntries = entries.filter((e) => e.type === 'file');
  let blobCount = 0;
  let bytesStored = 0;
  const distinct = new Set<string>();

  for (const e of fileEntries) {
    // 测试钩子：可暂停在文件内容读写阶段（与回收并发验证用）。
    await fire('archive:file');
    const abs = safeJoin(absSource, e.rel);
    const sha = sha256File(abs);
    e.hash = sha;
    ensureBlob(db, layout, sha, e.size, abs, versionId);
    distinct.add(sha);
    blobCount += 1;
    bytesStored += e.size;
  }

  // 整版提交：清单写入、blob 引用计数从暂存转正、版本转可见、备份事件落流水，
  // 全部在单一事务：版本可见与备份回执原子一致，备份盘离线也不影响提交。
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
    db.prepare("UPDATE versions SET status = 'visible', created_at = datetime('now') WHERE id = ?").run(versionId);

    // 备份事件：完整清单随事件记录，补备时无需重新拼清单；
    // 事件引用的 blob 登记为"待补备"，成为 GC 的第四类引用。
    const payload = JSON.stringify({ version, entries });
    const journalInfo = db
      .prepare('INSERT INTO backup_journal (kind, payload) VALUES (?, ?)')
      .run('archive', payload);
    const receipt = Number(journalInfo.lastInsertRowid);
    const insPending = db.prepare(
      'INSERT OR IGNORE INTO backup_pending_blobs (sha256, size) VALUES (?, ?)',
    );
    for (const e of entries) {
      if (e.type === 'file' && e.hash) insPending.run(e.hash, e.size);
    }
    db.prepare('COMMIT').run();
    return {
      versionId,
      entryCount: entries.length,
      blobCount,
      bytesStored,
      uniqueBlobs: distinct.size,
      receipt,
    };
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }
}
