import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeRepo, openRepo, RepoLayout } from './db';
import { EntryRecord } from './types';
import { blobPath, mkdirp } from './util';
import { fire } from './hooks';

/**
 * 离线增量备份。
 *
 * 设计原则：
 * - 主库的归档/撤版只在本地 SQLite 追加备份事件（backup_journal），
 *   完全不触碰备份盘；备份盘离线、被卸载、目录不可写时，主库操作照常完成。
 * - 备份盘是"纯文件"（无 SQLite 依赖）：一个基线清单 + 一串事件文件 +
 *   内容寻址 blob 树，任何机器/进程都能离线重建。
 * - `backup sync` 用短事务逐事件补传：blob 按 sha256 去重（基线/补备共享一棵
 *   blob 树），事件文件原子落盘，状态文件原子替换；进程被 SIGKILL 后重跑，
 *   每一步都幂等，自动从断点补齐。
 * - 未补备事件引用的 blob 登记在 backup_pending_blobs，是 GC 的第四类引用，
 *   保证"内容到达备份盘之前"物理上不会被回收。
 */

export const BACKUP_MARKER = 'SNAPSHOT_BACKUP';
const BASELINE_FILE = 'baseline.json';
const STATE_FILE = 'state.json';
const EVENTS_DIR = 'events';
const BLOBS_DIR = 'blobs';

export interface BackupLayout {
  root: string;
  marker: string;
  baseline: string;
  state: string;
  events: string;
  blobs: string;
}

export function backupLayout(backupDir: string): BackupLayout {
  const root = path.resolve(backupDir);
  return {
    root,
    marker: path.join(root, BACKUP_MARKER),
    baseline: path.join(root, BASELINE_FILE),
    state: path.join(root, STATE_FILE),
    events: path.join(root, EVENTS_DIR),
    blobs: path.join(root, BLOBS_DIR),
  };
}

/** 备份盘必须已由 backup baseline 建立且标记完整；否则给出明确的离线/未初始化错误。 */
function assertBackupReady(bl: BackupLayout): void {
  if (!fs.existsSync(bl.marker) || !fs.existsSync(bl.baseline)) {
    throw new Error(
      `备份盘不可用或尚未建立基线: ${bl.root}（请先执行 snap backup baseline <repo> <backupDir>；` +
        '若备份盘已离线，请重新挂载后重试）',
    );
  }
}

/** 原子写文件：同目录临时文件 + fsync + rename，强杀不会留下半截文件。 */
function atomicWrite(file: string, data: string | Buffer): void {
  mkdirp(path.dirname(file));
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** 拷贝 blob 到备份盘（内容寻址，已存在即跳过），返回本次实际写入字节。 */
function copyBlobIfMissing(bl: BackupLayout, layout: RepoLayout, sha: string): number {
  const dest = blobPath(bl.blobs, sha);
  if (fs.existsSync(dest)) return 0;
  const src = blobPath(layout.blobRoot, sha);
  // GC 保底引用保证 src 存在；极端并发下若临时消失，交给下一轮 sync 重试。
  if (!fs.existsSync(src)) {
    throw new Error(`待补备 blob 在主库暂不可用，下一轮 sync 可重试: ${sha}`);
  }
  mkdirp(path.dirname(dest));
  const tmp = `${dest}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  fs.copyFileSync(src, tmp);
  const fd = fs.openSync(tmp, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, dest);
  return fs.statSync(dest).size;
}

interface JournalRow {
  id: number;
  kind: 'archive' | 'remove';
  payload: string;
}

interface BaselineManifest {
  format: 1;
  createdAt: string;
  baselineSeq: number;
  versions: { version: string; status: 'visible' | 'removed'; entries: EntryRecord[] }[];
}

interface BackupStateFile {
  format: 1;
  /** 已完整落到备份盘的最大事件序号。 */
  lastSeq: number;
  updatedAt: string;
}

export interface BaselineResult {
  backupDir: string;
  baselineSeq: number;
  versions: number;
  blobs: number;
  bytesCopied: number;
}

/**
 * 建立（或重建）备份基线：把当前全部版本清单（含已撤下版本，保证事件重放
 * 不缺前置状态）和全部 blob 复制到备份盘，并把主库流水水位推进到当前
 * 最大事件序号——基线之后的 sync 只传增量事件。
 *
 * 注意：基线只读取主库、不修改任何版本/引用状态；备份盘不可用时直接报错，
 * 不影响主库任何功能。
 */
export function createBaseline(
  db: DatabaseSync,
  layout: RepoLayout,
  backupDir: string,
): BaselineResult {
  const bl = backupLayout(backupDir);
  if (fs.existsSync(bl.marker)) {
    throw new Error(`备份目录已存在基线，拒绝覆盖: ${bl.root}`);
  }
  mkdirp(bl.root);
  mkdirp(bl.events);
  mkdirp(bl.blobs);

  const maxSeqRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM backup_journal').get() as {
    m: number | bigint;
  };
  const baselineSeq = Number(maxSeqRow.m);

  const versionRows = db
    .prepare("SELECT id, version, status FROM versions WHERE status IN ('visible','removed') ORDER BY id")
    .all() as { id: number; version: string; status: 'visible' | 'removed' }[];
  const entryStmt = db.prepare(
    'SELECT rel, type, hash, size, mode FROM files WHERE version_id = ? ORDER BY rel',
  );
  const versions = versionRows.map((v) => ({
    version: v.version,
    status: v.status,
    entries: entryStmt.all(v.id) as EntryRecord[],
  }));

  // 复制全部 blob（内容寻址去重；主库 blob 树本身即全仓库去重）。
  const blobRows = db.prepare('SELECT sha256 FROM blobs ORDER BY id').all() as { sha256: string }[];
  let bytesCopied = 0;
  let blobs = 0;
  for (const b of blobRows) {
    bytesCopied += copyBlobIfMissing(bl, layout, b.sha256);
    blobs += 1;
  }

  const manifest: BaselineManifest = {
    format: 1,
    createdAt: new Date().toISOString(),
    baselineSeq,
    versions,
  };
  atomicWrite(bl.baseline, JSON.stringify(manifest, null, 2));
  atomicWrite(
    bl.state,
    JSON.stringify({ format: 1, lastSeq: baselineSeq, updatedAt: new Date().toISOString() } satisfies BackupStateFile),
  );
  atomicWrite(bl.marker, 'local-snapshot-store backup v1\n');

  // 水位推进 + 基线覆盖到的事件标记已同步（其内容已随基线复制到备份盘）。
  // 注意：不清空 backup_pending_blobs——基线包含的 blob 在"仍被未同步事件引用"
  // 期间依旧是 GC 保底对象；它的生命周期由 sync 在每次事件落盘后按
  // "是否还被未同步归档事件引用"统一收敛，基线阶段不做特殊删除。
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE backup_state SET baseline_seq = ? WHERE id = 1').run(baselineSeq);
    db.prepare('UPDATE backup_journal SET synced = 1 WHERE id <= ?').run(baselineSeq);
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    throw err;
  }

  return { backupDir: bl.root, baselineSeq, versions: versions.length, blobs, bytesCopied };
}

export interface SyncResult {
  backupDir: string;
  eventsApplied: number;
  blobsCopied: number;
  /** 本次实际传到备份盘的字节（blob + 事件文件 + 状态文件），用于验证增量预算。 */
  bytesTransferred: number;
  lastSeq: number;
  pendingEvents: number;
}

/**
 * 增量补备：把基线水位之后的备份事件按序传到备份盘。
 *
 * 离线安全：备份盘不可用时直接抛错，主库与调用方不受影响，事件继续累积；
 * 重连后再次调用即可补齐。
 * 强杀安全：每个事件独立提交——先复制缺失 blob（内容寻址，幂等），
 * 再原子写事件文件，最后短事务标记 synced / 清理待补备记录；
 * 任何一步被杀，重跑时从头扫描，已完成的步骤自动跳过。
 * 并发安全：全程只用只读短事务读流水，写事务仅做单行状态推进，
 * 不会长时间占锁，另一个进程查旧视图/跑归档不受阻塞。
 */
export async function syncBackup(
  db: DatabaseSync,
  layout: RepoLayout,
  backupDir: string,
): Promise<SyncResult> {
  const bl = backupLayout(backupDir);
  assertBackupReady(bl);

  const state = JSON.parse(fs.readFileSync(bl.state, 'utf8')) as BackupStateFile;
  const appliedSeq = state.lastSeq;

  // 测试钩子：补备开始（用于 SIGKILL/离线窗口控制）。
  await fire('backup:sync:start');

  const rows = db
    .prepare('SELECT id, kind, payload FROM backup_journal WHERE id > ? ORDER BY id')
    .all(appliedSeq) as JournalRow[];

  let eventsApplied = 0;
  let blobsCopied = 0;
  let bytesTransferred = 0;
  let lastSeq = appliedSeq;

  for (const row of rows) {
    // 测试钩子：每个事件落盘前可暂停。
    await fire('backup:sync:event');

    let eventShas: string[] = [];
    if (row.kind === 'archive') {
      const payload = JSON.parse(row.payload) as { version: string; entries: EntryRecord[] };
      eventShas = payload.entries.filter((e) => e.type === 'file' && e.hash).map((e) => e.hash as string);
    }

    // 1. blob 先于事件落盘：事件文件可见时，其引用的内容必然已在备份盘。
    for (const sha of eventShas) {
      const n = copyBlobIfMissing(bl, layout, sha);
      if (n > 0) {
        blobsCopied += 1;
        bytesTransferred += n;
      }
    }

    // 2. 事件文件原子写入（12 位序号，字典序即时间序，便于人工排查）。
    const eventFile = path.join(bl.events, `${String(row.id).padStart(12, '0')}.json`);
    if (!fs.existsSync(eventFile)) {
      const body = JSON.stringify({ seq: row.id, kind: row.kind, payload: JSON.parse(row.payload) }, null, 2);
      atomicWrite(eventFile, body);
      bytesTransferred += Buffer.byteLength(body);
    }

    // 3. 状态文件原子推进（即使下一步标记事务被杀，重跑也靠它去重）。
    const newState: BackupStateFile = {
      format: 1,
      lastSeq: row.id,
      updatedAt: new Date().toISOString(),
    };
    const stateBody = JSON.stringify(newState, null, 2);
    atomicWrite(bl.state, stateBody);
    bytesTransferred += Buffer.byteLength(stateBody);
    lastSeq = row.id;

    // 4. 主库短事务：标记事件已同步。GC 保底依据 backup_pending_blobs，
    //    因此这里把"不再被任何未同步归档事件引用"的 sha 从 pending 移除后，
    //    对应内容即刻失去保底（若同时无其他引用，下一轮 GC 即可释放）。
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE backup_journal SET synced = 1 WHERE id = ?').run(row.id);
      // 重新计算仍被未同步归档事件引用的 sha 集合（在 JS 侧处理 JSON，避免
      // json_each 多表关联的列名歧义，也更易读）。
      const stillNeeded = new Set<string>();
      const unsynced = db
        .prepare("SELECT payload FROM backup_journal WHERE synced = 0 AND kind = 'archive'")
        .all() as { payload: string }[];
      for (const u of unsynced) {
        const p = JSON.parse(u.payload) as { entries: EntryRecord[] };
        for (const e of p.entries) {
          if (e.type === 'file' && e.hash) stillNeeded.add(e.hash);
        }
      }
      const pendingRows = db.prepare('SELECT sha256 FROM backup_pending_blobs').all() as {
        sha256: string;
      }[];
      const delPending = db.prepare('DELETE FROM backup_pending_blobs WHERE sha256 = ?');
      for (const r of pendingRows) {
        if (!stillNeeded.has(r.sha256)) delPending.run(r.sha256);
      }
      db.prepare('COMMIT').run();
    } catch (err) {
      db.prepare('ROLLBACK').run();
      throw err;
    }
    eventsApplied += 1;
  }

  const pendingEvents = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM backup_journal WHERE synced = 0').get() as {
      n: number | bigint;
    }).n,
  );
  return { backupDir: bl.root, eventsApplied, blobsCopied, bytesTransferred, lastSeq, pendingEvents };
}

export interface BackupStatus {
  backupDir: string;
  available: boolean;
  baselineSeq: number | null;
  lastSeq: number | null;
  pendingEvents: number;
  pendingBlobs: number;
  maxJournalSeq: number;
}

/** 备份状态：备份盘离线时只报告主库侧的待补备积压，不报错。 */
export function backupStatus(db: DatabaseSync, backupDir: string): BackupStatus {
  const bl = backupLayout(backupDir);
  const pendingEvents = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM backup_journal WHERE synced = 0').get() as {
      n: number | bigint;
    }).n,
  );
  const pendingBlobs = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM backup_pending_blobs').get() as { n: number | bigint }).n,
  );
  const maxJournalSeq = Number(
    (db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM backup_journal').get() as {
      m: number | bigint;
    }).m,
  );
  const baselineSeq = Number(
    (db.prepare('SELECT baseline_seq AS s FROM backup_state WHERE id = 1').get() as {
      s: number | bigint;
    }).s,
  );

  let available = false;
  let lastSeq: number | null = null;
  if (fs.existsSync(bl.marker) && fs.existsSync(bl.state)) {
    try {
      const state = JSON.parse(fs.readFileSync(bl.state, 'utf8')) as BackupStateFile;
      available = true;
      lastSeq = state.lastSeq;
    } catch {
      available = false;
    }
  }
  return {
    backupDir: bl.root,
    available,
    baselineSeq: baselineSeq === 0 && !available ? null : baselineSeq,
    lastSeq,
    pendingEvents,
    pendingBlobs,
    maxJournalSeq,
  };
}

// ---------------------------------------------------------------------------
// 灾备重建：仅使用基线 + 补备数据，按回执重放当时的可见版本
// ---------------------------------------------------------------------------

interface EventFile {
  seq: number;
  kind: 'archive' | 'remove';
  payload: { version: string; entries?: EntryRecord[] };
}

export interface RebuildResult {
  newRepo: string;
  receipt: number;
  visibleVersions: string[];
  blobsRestored: number;
  bytesRestored: number;
}

/**
 * 原库丢失后的灾备重建。
 *
 * 输入：备份盘（基线 + events/ + blobs/）与一个回执序号（归档/撤版成功时返回）。
 * 过程：
 *   1. 载入基线清单建立版本状态；
 *   2. 按 seq 顺序重放事件文件，直到目标回执（默认重放到最后一条）；
 *   3. 在空目录初始化全新快照库，写入版本/清单/blob（blob 直接取自备份盘，
 *      按 sha256 校验路径），重建后的库可用普通 snap restore 恢复原始内容。
 *
 * 重建只依赖备份盘上的文件，不读取任何原库数据。
 */
export function rebuildFromBackup(
  backupDir: string,
  newRepoDir: string,
  receipt: number | null,
): RebuildResult {
  const bl = backupLayout(backupDir);
  assertBackupReady(bl);
  const baseline = JSON.parse(fs.readFileSync(bl.baseline, 'utf8')) as BaselineManifest;
  const state = JSON.parse(fs.readFileSync(bl.state, 'utf8')) as BackupStateFile;

  const target = receipt ?? state.lastSeq;
  if (!Number.isInteger(target) || target < 0) {
    throw new Error(`非法回执序号: ${receipt}`);
  }
  if (target > state.lastSeq) {
    throw new Error(`回执 ${target} 超出备份盘已覆盖范围（lastSeq=${state.lastSeq}），请先补备`);
  }
  if (target < baseline.baselineSeq) {
    throw new Error(
      `回执 ${target} 早于基线水位 ${baseline.baselineSeq}，该时刻已被基线压缩，无法重建`,
    );
  }

  // 1. 基线状态：version -> {status, entries}
  const versions = new Map<string, { status: 'visible' | 'removed'; entries: EntryRecord[] }>();
  for (const v of baseline.versions) versions.set(v.version, { status: v.status, entries: v.entries });

  // 2. 重放基线之后、目标回执之前（含）的事件。
  const eventFiles = fs.existsSync(bl.events)
    ? fs.readdirSync(bl.events).filter((f) => f.endsWith('.json')).sort()
    : [];
  for (const f of eventFiles) {
    const ev = JSON.parse(fs.readFileSync(path.join(bl.events, f), 'utf8')) as EventFile;
    if (ev.seq <= baseline.baselineSeq) continue;
    if (ev.seq > target) break;
    if (ev.kind === 'archive') {
      versions.set(ev.payload.version, { status: 'visible', entries: ev.payload.entries ?? [] });
    } else {
      const cur = versions.get(ev.payload.version);
      if (!cur) throw new Error(`撤版事件引用了基线/事件中不存在的版本: ${ev.payload.version}`);
      cur.status = 'removed';
    }
  }

  // 3. 初始化全新空库并写入重建结果。
  if (fs.existsSync(path.join(path.resolve(newRepoDir), 'meta.db'))) {
    throw new Error(`目标目录已是快照库，拒绝覆盖: ${newRepoDir}`);
  }
  const { db, layout: newLayout } = openRepo(newRepoDir);
  let blobsRestored = 0;
  let bytesRestored = 0;
  try {
    const insVersion = db.prepare("INSERT INTO versions (version, status) VALUES (?, ?)");
    const insFile = db.prepare(
      'INSERT INTO files (version_id, rel, type, hash, size, mode) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insBlob = db.prepare('INSERT INTO blobs (sha256, size, refcount) VALUES (?, ?, ?)');
    const copied = new Set<string>();

    for (const [name, v] of versions) {
      const info = insVersion.run(name, v.status);
      const versionId = Number(info.lastInsertRowid);
      const refcount = new Map<string, number>();
      for (const e of v.entries) {
        insFile.run(versionId, e.rel, e.type, e.hash, e.size, e.mode);
        if (e.type === 'file' && e.hash) {
          refcount.set(e.hash, (refcount.get(e.hash) ?? 0) + 1);
        }
      }
      for (const [sha, rc] of refcount) {
        const src = blobPath(bl.blobs, sha);
        if (!fs.existsSync(src)) {
          throw new Error(`备份盘缺少重建所需 blob: ${sha}（备份数据不完整）`);
        }
        const dest = blobPath(newLayout.blobRoot, sha);
        if (!copied.has(sha)) {
          mkdirp(path.dirname(dest));
          fs.copyFileSync(src, dest);
          const size = fs.statSync(dest).size;
          insBlob.run(sha, size, 0);
          copied.add(sha);
          blobsRestored += 1;
          bytesRestored += size;
        }
        db.prepare('UPDATE blobs SET refcount = refcount + ? WHERE sha256 = ?').run(rc, sha);
      }
    }
    // 重建库没有备份历史包袱：水位/流水保持空，后续可重新建立基线。
  } finally {
    closeRepo(db);
  }

  return {
    newRepo: path.resolve(newRepoDir),
    receipt: target,
    visibleVersions: [...versions.entries()].filter(([, v]) => v.status === 'visible').map(([n]) => n),
    blobsRestored,
    bytesRestored,
  };
}
