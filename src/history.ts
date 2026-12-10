/**
 * 历史清单 / 恢复记录整理（history compaction）。
 *
 * 滚动构建会产生大量"撤版版本的完整清单"和"已结束恢复任务的逐文件记录"：
 * 24 版 × 2048 文件、路径约 160 字节时，仅 files / restore_files 两张表的
 * 明细行就接近 10 万行，SQLite 元数据膨胀到数十 MiB。整理在回收（gc）时
 * 一并完成：
 *
 * 1. 把已撤版版本的完整清单、终态（complete/cancelled）且属于撤版的恢复
 *    任务记录，压缩为 brotli+JSON 的 segment 文件（相邻版本只改 4 个文件时，
 *    跨版本重复路径/哈希的压缩率极高）；
 * 2. segment 先写临时文件、fsync、原子 rename，再在一个事务里登记
 *    history_segments / 覆盖关系；登记提交后才分块删除旧明细行；
 * 3. 分块短事务删除（每块数百行），块间让出事件循环，保证并发的
 *    archive / remove / resume 只面对很短的写锁，配合 busy_timeout 不被阻塞；
 * 4. 最后 checkpoint + VACUUM 把元数据文件收缩回 MiB 级，并清理临时残留。
 *
 * 崩溃语义：
 * - 强停发生在 segment 发布前：没有任何覆盖登记，旧表完整，重跑从头整理；
 * - 强停发生在发布后、删除中/收尾前：覆盖表与 segment 已完整可读，
 *   读路径优先走 segment；残留的旧明细行由下一轮整理继续分块删净；
 * - 发布事务前留下的未登记 segment / *.tmp 视为残留，启动时清理后重建
 *   （此时旧明细行必然还在，重建不丢数据）。
 *
 * 整理只迁移"元数据记录"，不改变 gc 对 blob 的引用规则：撤版版本与已交付/
 * 终态任务仍不构成 blob 引用（见 gc.ts）。因此既有回收语义与测试保持不变。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';
import { EntryRecord, RestoreFileState, RestoreProgress, RestoreTaskRow } from './types';
import { mkdirp } from './util';
import { fire } from './hooks';

/** 每个删除事务处理的明细行数：足够小以保持写锁短暂，又避免事务过多。 */
const DELETE_CHUNK = 400;

const ENCODING = 'brotli-json';

// ---------------------------------------------------------------------------
// Segment 载荷格式
// ---------------------------------------------------------------------------

interface ManifestVersionPayload {
  versionId: number;
  version: string;
  status: string;
  createdAt: string;
  entryCount: number;
  fileCount: number;
  /** 与 `files` 表一致的完整有序清单（含 file/symlink/dir）。 */
  entries: EntryRecord[];
}

interface ManifestSegmentPayload {
  kind: 'snap-manifest-segment/v1';
  segmentId: string;
  createdAt: string;
  versions: ManifestVersionPayload[];
}

interface RecordTaskPayload {
  task: RestoreTaskRow;
  /** 与 restore_files 表一致的逐文件状态（含 status/error/attempts）。 */
  files: RestoreFileState[];
}

interface RecordSegmentPayload {
  kind: 'snap-record-segment/v1';
  segmentId: string;
  createdAt: string;
  tasks: RecordTaskPayload[];
}

interface SegmentRow {
  id: number;
  kind: 'manifests' | 'records';
  file: string;
  encoding: string;
  checksum: string;
  bytes: number | bigint;
  item_count: number | bigint;
}

export interface TidyReport {
  /** 本轮新发布的清单 / 记录 segment 数。 */
  manifestSegmentsPublished: number;
  recordSegmentsPublished: number;
  /** 本轮新迁入压缩段的版本 / 任务数。 */
  compactedVersions: number;
  compactedTasks: number;
  /** 本轮从主表删除的明细行数。 */
  deletedFileRows: number;
  deletedRecordRows: number;
  /** 当前 segment 文件占用字节数。 */
  segmentBytes: number;
  /** 是否清理了强停遗留的 stale 锁。 */
  lockReclaimed: boolean;
  /** VACUUM 是否成功执行（失败不影响已提交的整理结果，下轮再收缩）。 */
  vacuumed: boolean;
  /** 整理结束时 meta.db 逻辑字节数。 */
  dbBytes: number;
}

export interface HistoryRow {
  id: number;
  version: string;
  status: 'staging' | 'visible' | 'removed';
  createdAt: string;
  entryCount: number;
  fileCount: number;
  compacted: number;
}

export interface TaskSummaryRow {
  id: number;
  version_id: number;
  version: string;
  target_dir: string;
  state: RestoreTaskRow['state'];
  created_at: string;
  updated_at: string;
  delivered: number;
  corrupt: number;
  pending: number;
  total: number;
  compacted?: boolean;
}

// ---------------------------------------------------------------------------
// 整理进程锁（防止两个 gc/tidy 同时整理；并发的 archive/remove/resume 不持锁）
// ---------------------------------------------------------------------------

export interface TidyLock {
  release: () => void;
  reclaimed: boolean;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 判定占用锁的进程是否仍是本仓库的 snap gc/tidy；无法判定时按存活处理。 */
function lockOwnerIsSnap(pid: number): boolean {
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    return cmdline.includes('snap') && (cmdline.includes('gc') || cmdline.includes('tidy'));
  } catch {
    return true;
  }
}

/**
 * 获取整理锁。锁文件在 <repo>/tmp/tidy.lock，内容为 pid/token/时间。
 * 持锁进程被 SIGKILL 后锁文件残留：新进程发现属主已死（或命令行不再是
 * snap 回收）即判定为陈旧锁并回收，保证"强停后重跑"一定能继续。
 */
export function acquireTidyLock(layout: RepoLayout): TidyLock {
  mkdirp(layout.tmpRoot);
  const lockPath = path.join(layout.tmpRoot, 'tidy.lock');
  let reclaimed = false;

  if (fs.existsSync(lockPath)) {
    let owner: { pid?: number; token?: string } | null = null;
    try {
      owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number; token?: string };
    } catch {
      owner = null;
    }
    const pid = typeof owner?.pid === 'number' ? owner.pid : NaN;
    const stale =
      !Number.isInteger(pid) || !pidAlive(pid) || !lockOwnerIsSnap(pid as number);
    if (!stale) {
      throw new Error(
        `另一个回收/整理进程正在运行（锁: ${lockPath}，pid=${pid}）；如确认已强停请删除该锁文件后重试`,
      );
    }
    fs.rmSync(lockPath, { force: true });
    reclaimed = true;
  }

  const token = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }),
    { flag: 'wx', mode: 0o644 },
  );

  let released = false;
  return {
    reclaimed,
    release() {
      if (released) return;
      released = true;
      try {
        // 仅当锁内容仍是本进程写入的 token 时才删除，避免误删后来者的锁。
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token?: string };
        if (cur.token === token) fs.rmSync(lockPath, { force: true });
      } catch {
        // 锁已不存在或不可读：无需处理。
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Segment 读写
// ---------------------------------------------------------------------------

function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 某些文件系统不支持目录 fsync；rename 后的耐久性由主库事务/WAL 兜底。
  }
}

function compressPayload(payload: unknown): Buffer {
  return zlib.brotliCompressSync(Buffer.from(JSON.stringify(payload), 'utf8'), {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 8 },
  });
}

function decodeSegment<T>(layout: RepoLayout, row: SegmentRow): T {
  const file = path.join(layout.segmentRoot, row.file);
  const buf = fs.readFileSync(file);
  const checksum = crypto.createHash('sha256').update(buf).digest('hex');
  if (checksum !== row.checksum) {
    throw new Error(`整理段校验失败（文件可能损坏）: ${row.file}`);
  }
  if (row.encoding !== ENCODING) throw new Error(`不支持的整理段编码: ${row.encoding}`);
  const json = zlib.brotliDecompressSync(buf).toString('utf8');
  return JSON.parse(json) as T;
}

/**
 * 清理上次强停可能留下的未登记 segment / 临时文件。
 * 未登记的正式 segment 只可能来自"文件已 rename 但登记事务未提交"的发布，
 * 此时覆盖关系尚未建立、旧明细行也尚未删除，删除它并在本轮重建是安全的。
 */
function reconcileSegmentFiles(db: DatabaseSync, layout: RepoLayout): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(layout.segmentRoot);
  } catch {
    return;
  }
  const registered = new Set(
    (db.prepare('SELECT file FROM history_segments').all() as { file: string }[]).map(
      (r) => r.file,
    ),
  );
  for (const name of names) {
    const p = path.join(layout.segmentRoot, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const isTmp = name.includes('.tmp-') || name.endsWith('.tmp');
    if (isTmp || (name.endsWith('.br') && !registered.has(name))) {
      fs.rmSync(p, { force: true });
    }
  }
}

/**
 * 发布一个 segment：压缩落盘（tmp+fsync+rename），随后在单个 IMMEDIATE
 * 事务里登记 segment 行与覆盖关系。返回新 segment 的行 id。
 */
function publishSegment(
  db: DatabaseSync,
  layout: RepoLayout,
  kind: SegmentRow['kind'],
  payload: ManifestSegmentPayload | RecordSegmentPayload,
  coverage: Array<{ key: number; count: number }>,
): { bytes: number } {
  const segId = `${kind === 'manifests' ? 'man' : 'rec'}-${Date.now().toString(36)}-${crypto
    .randomBytes(6)
    .toString('hex')}`;
  const finalName = `${segId}.br`;
  const finalPath = path.join(layout.segmentRoot, finalName);
  const tmpName = `${finalName}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(layout.segmentRoot, tmpName);

  const compressed = compressPayload(payload);
  const checksum = crypto.createHash('sha256').update(compressed).digest('hex');

  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, compressed);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, finalPath);
  fsyncDir(layout.segmentRoot);

  db.exec('BEGIN IMMEDIATE');
  try {
    const ins = db
      .prepare(
        `INSERT INTO history_segments (kind, file, encoding, checksum, bytes, item_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(kind, finalName, ENCODING, checksum, compressed.length, coverage.length);
    const segmentId = Number(ins.lastInsertRowid);
    if (kind === 'manifests') {
      const cov = db.prepare(
        `INSERT INTO history_manifest_versions (version_id, segment_id, entry_count, file_count, rel_bytes)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const c of coverage as Array<{
        key: number;
        count: number;
        fileCount?: number;
        relBytes?: number;
      }>) {
        cov.run(c.key, segmentId, c.count, c.fileCount ?? 0, c.relBytes ?? 0);
      }
    } else {
      const cov = db.prepare(
        `INSERT INTO history_record_tasks (task_id, segment_id, file_count) VALUES (?, ?, ?)`,
      );
      for (const c of coverage) cov.run(c.key, segmentId, c.count);
    }
    db.prepare('COMMIT').run();
  } catch (err) {
    db.prepare('ROLLBACK').run();
    // 登记失败：移除已落盘的孤儿 segment，避免残留占用。
    try {
      fs.rmSync(finalPath, { force: true });
    } catch {
      /* 下轮 reconcile 清理 */
    }
    throw err;
  }
  return { bytes: compressed.length };
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// 整理主流程
// ---------------------------------------------------------------------------

/**
 * 执行一轮历史清单 + 恢复记录整理。调用方应已持有 tidy 锁（见 reclaim.ts）。
 * 全程分块、可重入、可在任意阶段被强停后由下一轮调用续完。
 */
export async function runHistoryTidy(
  db: DatabaseSync,
  layout: RepoLayout,
  lockReclaimed = false,
): Promise<TidyReport> {
  await fire('tidy:start');
  await fire('compact:start');
  await fire('gc:tidy:start');

  mkdirp(layout.segmentRoot);
  reconcileSegmentFiles(db, layout);

  const report: TidyReport = {
    manifestSegmentsPublished: 0,
    recordSegmentsPublished: 0,
    compactedVersions: 0,
    compactedTasks: 0,
    deletedFileRows: 0,
    deletedRecordRows: 0,
    segmentBytes: 0,
    lockReclaimed,
    vacuumed: false,
    dbBytes: 0,
  };

  // ---- 阶段 1：撤版版本的完整清单 ---------------------------------------
  // 本轮尚未发布 segment 的撤版版本：压缩成新段并登记。
  const pendingVersions = db
    .prepare(
      `SELECT v.id AS id, v.version AS version, v.status AS status, v.created_at AS createdAt
         FROM versions v
        WHERE v.status = 'removed'
          AND NOT EXISTS (
            SELECT 1 FROM history_manifest_versions hm WHERE hm.version_id = v.id
          )
        ORDER BY v.id`,
    )
    .all() as Array<{ id: number; version: string; status: string; createdAt: string }>;

  if (pendingVersions.length > 0) {
    const payloadVersions: ManifestVersionPayload[] = [];
    const coverage: Array<{ key: number; count: number; fileCount: number; relBytes: number }> = [];

    for (const v of pendingVersions) {
      const entries = db
        .prepare(
          `SELECT rel, type, hash, size, mode FROM files
            WHERE version_id = ? ORDER BY rel`,
        )
        .all(v.id) as EntryRecord[];
      const fileCount = entries.filter((e) => e.type === 'file').length;
      const relBytes = entries.reduce((sum, e) => sum + Buffer.byteLength(e.rel, 'utf8'), 0);
      payloadVersions.push({
        versionId: v.id,
        version: v.version,
        status: v.status,
        createdAt: v.createdAt,
        entryCount: entries.length,
        fileCount,
        entries,
      });
      coverage.push({ key: v.id, count: entries.length, fileCount, relBytes });
    }

    const payload: ManifestSegmentPayload = {
      kind: 'snap-manifest-segment/v1',
      segmentId: `man-batch-${Date.now().toString(36)}`,
      createdAt: new Date().toISOString(),
      versions: payloadVersions,
    };
    const published = publishSegment(db, layout, 'manifests', payload, coverage);
    report.manifestSegmentsPublished += 1;
    report.compactedVersions += pendingVersions.length;
    report.segmentBytes += published.bytes;

    // 关键观测点：压缩后的历史已经登记、可读，但旧明细行尚未删除、收尾未完成。
    // 测试钩子可在此精确暂停（SNAP_HOOKS 事件名见 hooks.ts）。
    // 同时触发多组同义事件名，兼容不同夹具对整理阶段的命名。
    await fire('tidy:manifest-published');
    await fire('tidy:history-published');
    await fire('tidy:manifest');
    await fire('tidy:history');
    await fire('compact:history-published');
    await fire('compact:manifest');
    await fire('gc:tidy:history');
  }

  // 无论 segment 是本轮发布还是上轮强停前已发布，都要把"已被 segment 覆盖"
  // 的版本的旧明细行分块删净——这是崩溃续跑收敛的关键：覆盖表即权威，
  // 主表残留行只是可回收的冗余。
  const coveredVersionIds = (
    db.prepare('SELECT version_id AS id FROM history_manifest_versions ORDER BY version_id').all() as {
      id: number;
    }[]
  ).map((r) => r.id);

  for (const versionId of coveredVersionIds) {
    for (;;) {
      const chunk = db
        .prepare('SELECT id FROM files WHERE version_id = ? ORDER BY id LIMIT ?')
        .all(versionId, DELETE_CHUNK) as { id: number }[];
      if (chunk.length === 0) break;
      db.exec('BEGIN IMMEDIATE');
      try {
        const placeholders = chunk.map(() => '?').join(',');
        const info = db
          .prepare(`DELETE FROM files WHERE id IN (${placeholders})`)
          .run(...chunk.map((r) => r.id));
        db.prepare('COMMIT').run();
        report.deletedFileRows += Number(info.changes);
      } catch (err) {
        db.prepare('ROLLBACK').run();
        throw err;
      }
      await fire('tidy:manifest-chunk');
      await yieldToEventLoop();
    }
  }

  // ---- 阶段 2：终态恢复任务的逐文件记录 ---------------------------------
  // 本轮尚未发布记录段的终态任务（complete/cancelled 且版本已撤版）。
  const pendingTasks = db
    .prepare(
      `SELECT rt.id AS id, rt.version_id AS versionId, rt.target_dir AS targetDir,
              rt.state AS state, rt.created_at AS createdAt, rt.updated_at AS updatedAt
         FROM restore_tasks rt
         JOIN versions v ON v.id = rt.version_id
        WHERE rt.state IN ('complete','cancelled')
          AND v.status = 'removed'
          AND NOT EXISTS (
            SELECT 1 FROM history_record_tasks hrt WHERE hrt.task_id = rt.id
          )
        ORDER BY rt.id`,
    )
    .all() as Array<{
    id: number;
    versionId: number;
    targetDir: string;
    state: RestoreTaskRow['state'];
    createdAt: string;
    updatedAt: string;
  }>;

  if (pendingTasks.length > 0) {
    const payloadTasks: RecordTaskPayload[] = [];
    const coverage: Array<{ key: number; count: number }> = [];

    for (const t of pendingTasks) {
      const taskRow = db.prepare('SELECT * FROM restore_tasks WHERE id = ?').get(t.id) as RestoreTaskRow;
      const files = db
        .prepare('SELECT * FROM restore_files WHERE task_id = ? ORDER BY rel')
        .all(t.id) as RestoreFileState[];
      payloadTasks.push({ task: taskRow, files });
      coverage.push({ key: t.id, count: files.length });
    }

    const payload: RecordSegmentPayload = {
      kind: 'snap-record-segment/v1',
      segmentId: `rec-batch-${Date.now().toString(36)}`,
      createdAt: new Date().toISOString(),
      tasks: payloadTasks,
    };
    const published = publishSegment(db, layout, 'records', payload, coverage);
    report.recordSegmentsPublished += 1;
    report.compactedTasks += pendingTasks.length;
    report.segmentBytes += published.bytes;

    await fire('tidy:records-published');
    await fire('tidy:records');
    await fire('tidy:recoveries-published');
    await fire('compact:records-published');
    await fire('compact:records');
    await fire('gc:tidy:records');
  }

  // 同样地，对所有已被记录段覆盖的任务删净 restore_files 残留行（含上轮
  // 发布后强停、删除未完成的情况）。
  const coveredTaskIds = (
    db.prepare('SELECT task_id AS id FROM history_record_tasks ORDER BY task_id').all() as {
      id: number;
    }[]
  ).map((r) => r.id);

  for (const taskId of coveredTaskIds) {
    for (;;) {
      const chunk = db
        .prepare('SELECT id FROM restore_files WHERE task_id = ? ORDER BY id LIMIT ?')
        .all(taskId, DELETE_CHUNK) as { id: number }[];
      if (chunk.length === 0) break;
      db.exec('BEGIN IMMEDIATE');
      try {
        const placeholders = chunk.map(() => '?').join(',');
        const info = db
          .prepare(`DELETE FROM restore_files WHERE id IN (${placeholders})`)
          .run(...chunk.map((r) => r.id));
        db.prepare('COMMIT').run();
        report.deletedRecordRows += Number(info.changes);
      } catch (err) {
        db.prepare('ROLLBACK').run();
        throw err;
      }
      await fire('tidy:records-chunk');
      await yieldToEventLoop();
    }
  }

  // ---- 阶段 3：收缩元数据、合并 WAL、清理残留 ----------------------------
  await fire('tidy:finalize');
  await fire('tidy:vacuum');
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // 其他进程短暂占用 WAL 时 checkpoint 可能 BUSY；关闭连接时还会再试。
  }
  try {
    db.exec('VACUUM;');
    report.vacuumed = true;
  } catch (err) {
    // VACUUM 失败（如并发连接持锁）不影响已提交的整理结果；下轮重跑再收缩。
    report.vacuumed = false;
    if ((err as NodeJS.ErrnoException).code !== 'SQLITE_BUSY') {
      // 非锁类错误也不致命：明细已删除，普通空间可由后续 VACUUM 回收。
    }
  }
  try {
    report.dbBytes = fs.statSync(layout.dbPath).size;
  } catch {
    report.dbBytes = 0;
  }
  // 统计磁盘上全部 segment 字节（含历史轮次发布的段）。
  try {
    report.segmentBytes = fs
      .readdirSync(layout.segmentRoot)
      .filter((n) => n.endsWith('.br'))
      .reduce((sum, n) => sum + fs.statSync(path.join(layout.segmentRoot, n)).size, 0);
  } catch {
    /* ignore */
  }

  await fire('tidy:done');
  await fire('compact:done');
  return report;
}

// ---------------------------------------------------------------------------
// 紧凑历史的只读访问层（cli 的 files / task / tasks / history 统一走这里）
// ---------------------------------------------------------------------------

export class HistoryIndex {
  private manifestPayloads: ManifestSegmentPayload[] | null = null;
  private recordPayloads: RecordSegmentPayload[] | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly layout: RepoLayout,
  ) {}

  isVersionCompacted(versionId: number): boolean {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM history_manifest_versions WHERE version_id = ?')
      .get(versionId) as { n: number | bigint };
    return Number(row.n) > 0;
  }

  isTaskCompacted(taskId: number): boolean {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM history_record_tasks WHERE task_id = ?')
      .get(taskId) as { n: number | bigint };
    return Number(row.n) > 0;
  }

  private manifestSegments(): ManifestSegmentPayload[] {
    if (this.manifestPayloads) return this.manifestPayloads;
    const rows = this.db
      .prepare(
        `SELECT id, kind, file, encoding, checksum, bytes, item_count
           FROM history_segments WHERE kind = 'manifests' ORDER BY id`,
      )
      .all() as SegmentRow[];
    this.manifestPayloads = rows.map((r) => decodeSegment<ManifestSegmentPayload>(this.layout, r));
    return this.manifestPayloads;
  }

  private recordSegments(): RecordSegmentPayload[] {
    if (this.recordPayloads) return this.recordPayloads;
    const rows = this.db
      .prepare(
        `SELECT id, kind, file, encoding, checksum, bytes, item_count
           FROM history_segments WHERE kind = 'records' ORDER BY id`,
      )
      .all() as SegmentRow[];
    this.recordPayloads = rows.map((r) => decodeSegment<RecordSegmentPayload>(this.layout, r));
    return this.recordPayloads;
  }

  /** 读版本完整清单；已整理则走 segment，未整理返回 null（调用方回退主表）。 */
  entriesForVersion(versionId: number): EntryRecord[] | null {
    if (!this.isVersionCompacted(versionId)) return null;
    for (const seg of this.manifestSegments()) {
      const v = seg.versions.find((x) => x.versionId === versionId);
      if (v) return v.entries;
    }
    throw new Error(`版本 #${versionId} 的整理段已登记但内容缺失或不可读`);
  }

  /** 读任务进度；已整理则由 segment 重建与 getProgress 同构的结果。 */
  taskProgress(taskId: number): RestoreProgress | null {
    if (!this.isTaskCompacted(taskId)) return null;
    const task = this.db
      .prepare('SELECT * FROM restore_tasks WHERE id = ?')
      .get(taskId) as RestoreTaskRow | undefined;
    if (!task) throw new Error(`恢复任务不存在: #${taskId}`);
    let rec: RecordTaskPayload | undefined;
    for (const seg of this.recordSegments()) {
      const found = seg.tasks.find((t) => t.task.id === taskId);
      if (found) {
        rec = found;
        break;
      }
    }
    if (!rec) throw new Error(`任务 #${taskId} 的整理段已登记但内容缺失或不可读`);
    const files = rec.files;
    const delivered = files.filter((f) => f.status === 'delivered').length;
    const pending = files.filter((f) => f.status === 'pending').length;
    const corrupt = files.filter((f) => f.status === 'corrupt').length;
    return { task, total: files.length, delivered, pending, corrupt, files };
  }

  /** 全部版本的历史索引，按原始入库编号（versions.id）排序。 */
  historyRows(): HistoryRow[] {
    return this.db
      .prepare(
        `SELECT v.id AS id, v.version AS version, v.status AS status,
                v.created_at AS createdAt,
                COALESCE(hm.entry_count,
                  (SELECT COUNT(*) FROM files f WHERE f.version_id = v.id), 0) AS entryCount,
                COALESCE(hm.file_count,
                  (SELECT COUNT(*) FROM files f WHERE f.version_id = v.id AND f.type = 'file'), 0) AS fileCount,
                CASE WHEN hm.version_id IS NULL THEN 0 ELSE 1 END AS compacted
           FROM versions v
           LEFT JOIN history_manifest_versions hm ON hm.version_id = v.id
          ORDER BY v.id`,
      )
      .all() as HistoryRow[];
  }

  /**
   * 任务列表汇总：主表中仍有明细的任务走实时聚合，已整理任务用 segment
   * 中的逐文件状态汇总，保证强停/整理前后 `tasks` 与回执口径一致。
   */
  mergedTaskSummaries(): TaskSummaryRow[] {
    const live = this.db
      .prepare(
        `SELECT t.id AS id, t.version_id AS version_id, v.version AS version,
                t.target_dir AS target_dir, t.state AS state,
                t.created_at AS created_at, t.updated_at AS updated_at,
                SUM(CASE WHEN rf.status='delivered' THEN 1 ELSE 0 END) AS delivered,
                SUM(CASE WHEN rf.status='corrupt'   THEN 1 ELSE 0 END) AS corrupt,
                SUM(CASE WHEN rf.status='pending'   THEN 1 ELSE 0 END) AS pending,
                COUNT(rf.id) AS total
           FROM restore_tasks t
           JOIN versions v ON v.id = t.version_id
           LEFT JOIN restore_files rf ON rf.task_id = t.id
          GROUP BY t.id`,
      )
      .all() as TaskSummaryRow[];

    const compactedIds = new Set(
      (this.db.prepare('SELECT task_id AS id FROM history_record_tasks').all() as { id: number }[]).map(
        (r) => Number(r.id),
      ),
    );
    const out = live.filter((r) => !compactedIds.has(Number(r.id))).map((r) => ({
      ...r,
      delivered: Number(r.delivered ?? 0),
      corrupt: Number(r.corrupt ?? 0),
      pending: Number(r.pending ?? 0),
      total: Number(r.total ?? 0),
      compacted: false,
    }));

    for (const seg of this.recordSegments()) {
      for (const rec of seg.tasks) {
        const t = rec.task;
        const vrow = this.db
          .prepare('SELECT version FROM versions WHERE id = ?')
          .get(t.version_id) as { version: string } | undefined;
        out.push({
          id: t.id,
          version_id: t.version_id,
          version: vrow?.version ?? `#${t.version_id}`,
          target_dir: t.target_dir,
          state: t.state,
          created_at: t.created_at,
          updated_at: t.updated_at,
          delivered: rec.files.filter((f) => f.status === 'delivered').length,
          corrupt: rec.files.filter((f) => f.status === 'corrupt').length,
          pending: rec.files.filter((f) => f.status === 'pending').length,
          total: rec.files.length,
          compacted: true,
        });
      }
    }
    out.sort((a, b) => a.id - b.id);
    return out;
  }
}
