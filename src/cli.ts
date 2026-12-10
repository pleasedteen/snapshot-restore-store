import { closeRepo, openRepo } from './db';
import { archive } from './archive';
import {
  cancelRestore,
  getProgress,
  runRestore,
  startRestore,
} from './restore';
import { listVersions, removeVersion, repoStats } from './versions';
import { runGc } from './gc';
import {
  backupStatus,
  createBaseline,
  rebuildFromBackup,
  syncBackup,
} from './backup';
import { assertValidVersion, humanBytes } from './util';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';

interface CliContext {
  db: DatabaseSync;
  layout: RepoLayout;
  json: boolean;
}

const HELP = `snap — 本地构建产物快照库

用法:
  snap init <repo>
      初始化一个空快照仓库。

  snap archive <repo> <sourceDir> <version>
      归档产物目录为一个版本；整版成功后版本才出现在列表中。
      同内容文件（同版/跨版）在仓库中只存一份。

  snap list <repo>
      列出可见版本（归档中的暂存版、已撤下版本不显示）。

  snap files <repo> <version>
      查看某版本的清单条目与内容摘要。

  snap restore <repo> <version> <targetDir>
      恢复版本到一个空目录；若同版本同目标已有进行中的任务则自动接续，
      只处理尚未确认交付的文件。逐文件显示核验/交付/损坏情况。
      全部完好交付时退出码 0；存在损坏文件（任务保持未完成）时退出码 2。

  snap resume <repo> <taskId>
      显式接续某个恢复任务（进程被强制结束后重开仓库使用）。

  snap task <repo> <taskId>
      查看恢复任务进度：已核验交付 / 损坏 / 待处理明细。

  snap tasks <repo>
      列出全部恢复任务。

  snap cancel <repo> <taskId>
      取消未完成的恢复，释放任务对尚未交付文件内容的引用。

  snap remove <repo> <version>
      撤下版本：列表立即隐藏、禁止新恢复；已开始的恢复可继续。

  snap gc <repo>
      依据元数据回收无引用内容（可见版本/归档暂存/未交付恢复/未补备内容保留）。

  snap backup baseline <repo> <backupDir>
      在备份盘建立基线：复制当前全部版本清单与 blob。之后的变化走增量补备。

  snap backup sync <repo> <backupDir>
      离线增量补备：把归档/撤版事件与缺失 blob 传到备份盘，内容寻址去重、
      逐事件原子提交。备份盘离线时主库操作不受影响，重连后重跑即可补齐；
      进程被强杀后重跑自动接续，已传内容不重复传输。

  snap backup status <repo> <backupDir>
      查看备份状态：基线水位、备份盘已覆盖回执、待补备事件/内容块积压。

  snap backup rebuild <backupDir> <newRepoDir> [receipt]
      灾备重建：原库丢失时，仅用基线与补备数据，按归档/撤版成功回执
      重建该时刻的可见版本；receipt 缺省重放到备份盘最新位置。

  snap stats <repo>
      查看仓库元数据统计。

通用选项:
  --json    以 JSON 输出（便于脚本处理）
  -h, --help 显示本帮助
`;

function emit(ctx: { json: boolean }, text: string, payload: unknown): void {
  if (ctx.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else {
    process.stdout.write(text);
  }
}

function fail(message: string, code = 1): never {
  process.stderr.write(`错误: ${message}\n`);
  process.exit(code);
}

function cmdInit(ctx: CliContext, args: string[]): void {
  if (args.length !== 0) fail('init 不接受额外参数');
  emit(
    ctx,
    `仓库已就绪: ${ctx.layout.root}\n  元数据: ${ctx.layout.dbPath}\n  内容存储: ${ctx.layout.blobRoot}\n`,
    { ok: true, root: ctx.layout.root },
  );
}

async function cmdArchive(ctx: CliContext, args: string[]): Promise<void> {
  if (args.length !== 2) fail('用法: snap archive <repo> <sourceDir> <version>');
  const [sourceDir, version] = args;
  assertValidVersion(version);
  const r = await archive(ctx.db, ctx.layout, sourceDir, version);
  emit(
    ctx,
    [
      `归档完成: ${version}`,
      `  条目数: ${r.entryCount}（文件 ${r.blobCount}，去重后内容块 ${r.uniqueBlobs}）`,
      `  源数据量: ${humanBytes(r.bytesStored)}`,
      `  备份回执: ${r.receipt}（灾备重建时凭此定位当时的可见版本）`,
      `  版本现已可见，可用于恢复。\n`,
    ].join('\n'),
    { ok: true, command: 'archive', version, ...r },
  );
}

function cmdList(ctx: CliContext, args: string[]): void {
  if (args.length !== 0) fail('list 不接受额外参数');
  const rows = listVersions(ctx.db);
  if (ctx.json) {
    emit(ctx, '', { versions: rows });
    return;
  }
  if (rows.length === 0) {
    process.stdout.write('（暂无可见版本）\n');
    return;
  }
  process.stdout.write('版本                  条目数   数据量      创建时间\n');
  for (const r of rows) {
    process.stdout.write(
      `${r.version.padEnd(20)}  ${String(r.fileCount).padStart(6)}   ${humanBytes(r.totalBytes).padStart(9)}   ${r.createdAt}\n`,
    );
  }
}

function cmdFiles(ctx: CliContext, args: string[]): void {
  if (args.length !== 1) fail('用法: snap files <repo> <version>');
  const [version] = args;
  const v = ctx.db.prepare('SELECT * FROM versions WHERE version = ?').get(version) as
    | { id: number; status: string }
    | undefined;
  if (!v) fail(`版本不存在: ${version}`);
  const files = ctx.db
    .prepare('SELECT rel, type, hash, size, mode FROM files WHERE version_id = ? ORDER BY rel')
    .all(v.id);
  emit(ctx, '', { version, status: v.status, entries: files });
}

function renderProgress(
  ctx: CliContext,
  p: Awaited<ReturnType<typeof getProgress>>,
  newly: { delivered: number; corrupt: number } | null,
): number {
  if (ctx.json) {
    emit(ctx, '', { progress: p, newly });
  } else {
    const lines: string[] = [];
    lines.push(`恢复任务 #${p.task.id}  版本=${p.task.version_id}  状态=${p.task.state}`);
    lines.push(`目标目录: ${p.task.target_dir}`);
    lines.push(
      `进度: 共 ${p.total} 项 | 已核验交付 ${p.delivered} | 损坏 ${p.corrupt} | 待处理 ${p.pending}` +
        (newly ? `（本次新交付 ${newly.delivered}，新判损 ${newly.corrupt}）` : ''),
    );
    const delivered = p.files.filter((f) => f.status === 'delivered');
    const corrupt = p.files.filter((f) => f.status === 'corrupt');
    if (delivered.length > 0) {
      lines.push('已核验并交付:');
      for (const f of delivered) lines.push(`  [OK]      ${f.rel}`);
    }
    if (corrupt.length > 0) {
      lines.push('损坏文件（同版其他文件仍已交付，整版保持未完成）:');
      for (const f of corrupt) lines.push(`  [CORRUPT] ${f.rel}  -- ${f.error ?? ''}`);
    }
    const complete = p.pending === 0 && p.corrupt === 0 && p.task.state === 'complete';
    lines.push(complete ? '结论: 整版恢复完整。' : '结论: 整版恢复未完成。');
    process.stdout.write(lines.join('\n') + '\n');
  }
  const incomplete = p.corrupt > 0 || p.task.state !== 'complete';
  return incomplete ? 2 : 0;
}

async function cmdRestore(ctx: CliContext, args: string[]): Promise<number> {
  if (args.length !== 2) fail('用法: snap restore <repo> <version> <targetDir>');
  const [version, targetDir] = args;
  assertValidVersion(version);
  const task = startRestore(ctx.db, version, targetDir);
  const r = await runRestore(ctx.db, ctx.layout, task.id);
  return renderProgress(ctx, r.progress, { delivered: r.newlyDelivered, corrupt: r.newlyCorrupt });
}

async function cmdResume(ctx: CliContext, args: string[]): Promise<number> {
  if (args.length !== 1) fail('用法: snap resume <repo> <taskId>');
  const taskId = Number(args[0]);
  if (!Number.isInteger(taskId)) fail('taskId 必须是整数');
  const r = await runRestore(ctx.db, ctx.layout, taskId);
  return renderProgress(ctx, r.progress, { delivered: r.newlyDelivered, corrupt: r.newlyCorrupt });
}

function cmdTask(ctx: CliContext, args: string[]): number {
  if (args.length !== 1) fail('用法: snap task <repo> <taskId>');
  const taskId = Number(args[0]);
  if (!Number.isInteger(taskId)) fail('taskId 必须是整数');
  return renderProgress(ctx, getProgress(ctx.db, taskId), null);
}

function cmdTasks(ctx: CliContext, args: string[]): void {
  if (args.length !== 0) fail('tasks 不接受额外参数');
  const rows = ctx.db
    .prepare(
      `SELECT t.id, t.version_id, v.version AS version, t.target_dir, t.state,
              t.created_at, t.updated_at,
              SUM(CASE WHEN rf.status='delivered' THEN 1 ELSE 0 END) AS delivered,
              SUM(CASE WHEN rf.status='corrupt'   THEN 1 ELSE 0 END) AS corrupt,
              SUM(CASE WHEN rf.status='pending'   THEN 1 ELSE 0 END) AS pending,
              COUNT(rf.id) AS total
         FROM restore_tasks t
         JOIN versions v ON v.id = t.version_id
         LEFT JOIN restore_files rf ON rf.task_id = t.id
        GROUP BY t.id ORDER BY t.id`,
    )
    .all();
  emit(ctx, '', { tasks: rows });
}

function cmdCancel(ctx: CliContext, args: string[]): void {
  if (args.length !== 1) fail('用法: snap cancel <repo> <taskId>');
  const taskId = Number(args[0]);
  if (!Number.isInteger(taskId)) fail('taskId 必须是整数');
  const p = cancelRestore(ctx.db, taskId);
  emit(
    ctx,
    `任务 #${taskId} 已取消；尚未交付文件的内容引用已释放，已交付文件保留在目标目录。\n`,
    { ok: true, command: 'cancel', progress: p },
  );
}

function cmdRemove(ctx: CliContext, args: string[]): void {
  if (args.length !== 1) fail('用法: snap remove <repo> <version>');
  const [version] = args;
  const s = removeVersion(ctx.db, version);
  emit(
    ctx,
    [
      `版本 ${version} 已撤下：列表已隐藏，不能再发起新恢复；进行中的恢复不受影响。内容将在下一轮回收按引用释放。`,
      `撤版回执: ${s.receipt}`,
      '',
    ].join('\n'),
    { ok: true, command: 'remove', version: s },
  );
}

async function cmdGc(ctx: CliContext, args: string[]): Promise<void> {
  if (args.length !== 0) fail('gc 不接受额外参数');
  const r = await runGc(ctx.db, ctx.layout);
  emit(
    ctx,
    [
      '回收完成:',
      `  扫描内容块: ${r.scannedBlobs}，保留: ${r.keptBlobs}，释放: ${r.deletedBlobs}`,
      `  释放空间: ${humanBytes(r.bytesFreed)}`,
    ].join('\n') + '\n',
    { ok: true, command: 'gc', ...r },
  );
}

function cmdStats(ctx: CliContext, args: string[]): void {
  if (args.length !== 0) fail('stats 不接受额外参数');
  const s = repoStats(ctx.db);
  emit(ctx, '', { stats: s });
}

// ---------------------------------------------------------------------------
// 离线增量备份
// ---------------------------------------------------------------------------

// 完整位置参数形如 ['backup', '<sub>', ...rest]。
// rebuild 不打开原库，ctx 仅携带 json 标志（db/layout 为 null）。
async function cmdBackup(ctx: CliContext, args: string[]): Promise<number> {
  const sub = args[1];
  const rest = args.slice(2);

  if (sub === 'rebuild') {
    // 灾备重建只依赖备份盘，不打开原库（原库可能已经丢失）。
    if (rest.length < 2 || rest.length > 3) {
      fail('用法: snap backup rebuild <backupDir> <newRepoDir> [receipt]');
    }
    const [backupDir, newRepoDir, receiptRaw] = rest;
    const receipt = receiptRaw === undefined ? null : Number(receiptRaw);
    if (receipt !== null && !Number.isInteger(receipt)) fail('receipt 必须是整数回执序号');
    const r = rebuildFromBackup(backupDir, newRepoDir, receipt);
    emit(
      ctx,
      [
        `灾备重建完成（回执 ${r.receipt}）:`,
        `  新仓库: ${r.newRepo}`,
        `  当时可见版本（${r.visibleVersions.length}）: ${r.visibleVersions.join(', ') || '（无）'}`,
        `  恢复内容块: ${r.blobsRestored}，数据量: ${humanBytes(r.bytesRestored)}`,
        '  可用 snap restore <newRepoDir> <version> <targetDir> 恢复原始内容。\n',
      ].join('\n'),
      { ok: true, command: 'backup-rebuild', ...r },
    );
    return 0;
  }

  if (sub === 'baseline') {
    if (rest.length !== 2) fail('用法: snap backup baseline <repo> <backupDir>');
    const r = createBaseline(ctx.db, ctx.layout, rest[1]);
    emit(
      ctx,
      [
        `备份基线已建立: ${r.backupDir}`,
        `  基线水位（回执）: ${r.baselineSeq}`,
        `  版本清单: ${r.versions} 个，内容块: ${r.blobs} 个`,
        `  基线复制数据量: ${humanBytes(r.bytesCopied)}`,
        '  之后请用 snap backup sync 做增量补备。\n',
      ].join('\n'),
      { ok: true, command: 'backup-baseline', ...r },
    );
    return 0;
  }
  if (sub === 'sync') {
    if (rest.length !== 2) fail('用法: snap backup sync <repo> <backupDir>');
    const r = await syncBackup(ctx.db, ctx.layout, rest[1]);
    emit(
      ctx,
      [
        `增量补备完成: ${r.backupDir}`,
        `  本次应用事件: ${r.eventsApplied}，新传内容块: ${r.blobsCopied}`,
        `  本次传输数据量: ${humanBytes(r.bytesTransferred)}（${r.bytesTransferred} 字节）`,
        `  备份盘已覆盖回执: ${r.lastSeq}，主库待补备事件: ${r.pendingEvents}\n`,
      ].join('\n'),
      { ok: true, command: 'backup-sync', ...r },
    );
    return 0;
  }
  if (sub === 'status') {
    if (rest.length !== 2) fail('用法: snap backup status <repo> <backupDir>');
    const s = backupStatus(ctx.db, rest[1]);
    emit(
      ctx,
      [
        `备份目录: ${s.backupDir}`,
        `  备份盘状态: ${s.available ? '在线' : '离线/未建立基线'}`,
        `  基线水位: ${s.baselineSeq ?? '（无）'}，备份盘已覆盖回执: ${s.lastSeq ?? '（无）'}`,
        `  主库流水最新回执: ${s.maxJournalSeq}`,
        `  待补备事件: ${s.pendingEvents}，待补备内容块: ${s.pendingBlobs}\n`,
      ].join('\n'),
      { ok: true, command: 'backup-status', ...s },
    );
    return 0;
  }
  process.stderr.write(
    '错误: 未知 backup 子命令（可用 baseline / sync / status / rebuild）\n\n' + HELP,
  );
  return 1;
}

export async function main(argv: string[]): Promise<number> {
  // 位置参数与标志位分离：标志位（--json）可以出现在任意位置而不打乱位置序号，
  // 否则多一级子命令的 backup 在 "--json 放末尾" 时会整体错位。
  const FLAGS = new Set(['--json']);
  const args = argv.filter((a) => !FLAGS.has(a));
  const json = argv.includes('--json');
  const cmd = args[0];

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.length < 2) {
    process.stderr.write('错误: 缺少仓库路径参数\n\n' + HELP);
    return 1;
  }

  // backup 子命令需要至少两级：snap backup <sub> ...
  if (cmd === 'backup' && args.length < 3) {
    process.stderr.write('错误: 缺少 backup 子命令（可用 baseline / sync / status / rebuild）\n\n' + HELP);
    return 1;
  }

  // backup rebuild 只读备份盘、目标是新建仓库，原库可能已丢失，不能先 openRepo。
  // 其参数布局与其他 backup 子命令不同（无 repo 入参），单独分流。
  if (cmd === 'backup' && args[1] === 'rebuild') {
    return cmdBackup({ db: null as unknown as DatabaseSync, layout: null as unknown as RepoLayout, json }, args);
  }

  // backup 子命令多一级：snap backup <sub> <repo> <backupDir> ...
  // 仓库路径在 args[2]，其余命令的仓库路径统一在 args[1]。
  const repo = cmd === 'backup' ? args[2] : args[1];
  if (!repo) {
    process.stderr.write('错误: 缺少仓库路径参数\n\n' + HELP);
    return 1;
  }
  const rest = args.slice(2);

  const { db, layout } = openRepo(repo);
  const ctx: CliContext = { db, layout, json };
  try {
    switch (cmd) {
      case 'init':
        cmdInit(ctx, rest);
        return 0;
      case 'archive':
        await cmdArchive(ctx, rest);
        return 0;
      case 'list':
      case 'versions':
        cmdList(ctx, rest);
        return 0;
      case 'files':
        cmdFiles(ctx, rest);
        return 0;
      case 'restore':
        return await cmdRestore(ctx, rest);
      case 'resume':
        return await cmdResume(ctx, rest);
      case 'task':
        return cmdTask(ctx, rest);
      case 'tasks':
        cmdTasks(ctx, rest);
        return 0;
      case 'cancel':
        cmdCancel(ctx, rest);
        return 0;
      case 'remove':
        cmdRemove(ctx, rest);
        return 0;
      case 'gc':
        await cmdGc(ctx, rest);
        return 0;
      case 'backup':
        return await cmdBackup(ctx, args);
      case 'stats':
        cmdStats(ctx, rest);
        return 0;
      default:
        process.stderr.write(`错误: 未知命令 ${cmd}\n\n` + HELP);
        return 1;
    }
  } catch (err) {
    fail((err as Error).message);
  } finally {
    closeRepo(db);
  }
}
