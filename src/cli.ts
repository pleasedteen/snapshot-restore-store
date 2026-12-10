/**
 * CLI 入口与命令分发（snap）。
 */
import * as path from 'node:path';
import { closeRepo, openRepo } from './db';
import { archive } from './archive';
import {
  cancelRestore,
  getProgress,
  listVersionEntries,
  restoreFromEntries,
  runRestore,
  startRestore,
} from './restore';
import { listVersions, removeVersion, repoStats } from './versions';
import { runReclaim } from './reclaim';
import { HistoryIndex } from './history';
import type { HistoryRow } from './history';
import { assertValidVersion, humanBytes } from './util';
import { DatabaseSync } from 'node:sqlite';
import { RepoLayout } from './db';

interface CliContext {
  db: DatabaseSync;
  layout: RepoLayout;
  json: boolean;
  history: HistoryIndex;
}

const HELP = `snap — 本地构建产物快照库

用法:
  snap init <repo>
      初始化一个空快照仓库。

  snap archive <repo> <sourceDir> <version>
      归档产物目录为一个版本；整版成功后版本才出现在列表中。
      同内容文件（同版/跨版）在仓库中只存一份。

  snap list <repo> [--all]
      列出可见版本（归档中的暂存版、已撤下版本不显示）；加 --all 按原编号
      列出全部版本（含已撤下/已整理），等价于 snap history。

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
      回收无引用内容，并一并整理撤版版本的历史清单与终态恢复记录
      （压缩为 history/segments 下的紧凑段、分块清理明细、VACUUM 收缩）。
      整理可中断、可重跑：强停后再次执行 gc 即续完；已整理历史仍可按
      原编号用 history / files / task 查询。

  snap history <repo>
      按原始编号（归档顺序）列出全部版本，含已撤下/已整理版本及清单计数。

  snap history-restore <repo> <version> <targetDir>
      直接按（已整理或未整理的）完整清单把版本恢复到空目录，逐文件核验。

  snap stats <repo>
      查看仓库元数据统计（版本、blob、活动恢复、暂存引用、整理段）。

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
      `  版本现已可见，可用于恢复。\n`,
    ].join('\n'),
    { ok: true, command: 'archive', version, ...r },
  );
}

function renderHistoryTable(rows: HistoryRow[]): void {
  if (rows.length === 0) {
    process.stdout.write('（暂无版本历史）\n');
    return;
  }
  process.stdout.write('编号  版本                  状态      条目数   文件数   整理\n');
  for (const r of rows) {
    process.stdout.write(
      `${String(r.id).padStart(4)}  ${r.version.padEnd(20)}  ${r.status.padEnd(9)}  ${String(
        r.entryCount,
      ).padStart(6)}   ${String(r.fileCount).padStart(6)}   ${r.compacted ? '已压缩' : '主表'}\n`,
    );
  }
}

function cmdList(ctx: CliContext, args: string[]): void {
  // `list` 默认只显示可见版本；`list --all`（或 -a）按原编号列出全部版本，
  // 与 `history` 等价，便于脚本用统一入口核对撤版/整理后的完整历史。
  const showAll = args.includes('--all') || args.includes('-a');
  const restArgs = args.filter((a) => a !== '--all' && a !== '-a');
  if (restArgs.length !== 0) fail('用法: snap list [--all]');

  if (showAll) {
    const rows = ctx.history.historyRows();
    if (ctx.json) {
      // 同时给出 versions（与 list 默认 JSON 的键一致）与 history 明细。
      emit(ctx, '', { versions: rows, history: rows });
      return;
    }
    renderHistoryTable(rows);
    return;
  }

  const rows = listVersions(ctx.db);
  if (ctx.json) {
    emit(ctx, '', { versions: rows });
    return;
  }
  if (rows.length === 0) {
    process.stdout.write('（暂无可见版本；用 snap history 查看全部历史版本）\n');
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
  // 已整理版本的明细在压缩 segment 中；未整理则回退主表。
  const compacted = ctx.history.isVersionCompacted(v.id);
  const entries =
    ctx.history.entriesForVersion(v.id) ??
    listVersionEntries(ctx.db, v.id);
  if (ctx.json) {
    emit(ctx, '', { version, status: v.status, compacted, entries });
    return;
  }
  const lines = [
    `版本 ${version}（状态 ${v.status}${compacted ? '，历史已整理压缩' : ''}）共 ${entries.length} 条:`,
  ];
  for (const e of entries) {
    const digest = e.type === 'file' ? (e.hash ?? '').slice(0, 16) : e.type === 'symlink' ? `-> ${e.hash ?? ''}` : '<dir>';
    lines.push(`  [${e.type.padEnd(7)}] ${e.rel}  ${digest}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

function cmdHistory(ctx: CliContext, args: string[]): void {
  // `snap history` 列出全部版本；`snap history <version>` 等价于 `snap files`。
  if (args.length === 1) {
    cmdFiles(ctx, args);
    return;
  }
  if (args.length !== 0) fail('用法: snap history [version]');
  const rows = ctx.history.historyRows();
  if (ctx.json) {
    emit(ctx, '', { history: rows });
    return;
  }
  renderHistoryTable(rows);
}

async function cmdHistoryRestore(ctx: CliContext, args: string[]): Promise<number> {
  if (args.length !== 2) fail('用法: snap history-restore <repo> <version> <targetDir>');
  const [version, targetDir] = args;
  assertValidVersion(version);
  const v = ctx.db.prepare('SELECT * FROM versions WHERE version = ?').get(version) as
    | { id: number; status: string }
    | undefined;
  if (!v) fail(`版本不存在: ${version}`);
  const entries =
    ctx.history.entriesForVersion(v.id) ?? listVersionEntries(ctx.db, v.id);
  const r = await restoreFromEntries(ctx.layout, entries, targetDir);
  if (ctx.json) {
    emit(ctx, '', {
      ok: r.corrupt === 0,
      command: 'history-restore',
      version,
      status: v.status,
      target: path.resolve(targetDir),
      ...r,
    });
  } else {
    const lines = [
      `按历史清单恢复: ${version} -> ${targetDir}`,
      `  共 ${r.total} 项 | 已核验交付 ${r.delivered} | 损坏 ${r.corrupt}`,
    ];
    for (const f of r.results.filter((x) => x.status === 'corrupt')) {
      lines.push(`  [CORRUPT] ${f.rel}  -- ${f.error ?? ''}`);
    }
    lines.push(r.corrupt === 0 ? '结论: 清单恢复完整。' : '结论: 清单恢复存在损坏文件。');
    process.stdout.write(lines.join('\n') + '\n');
  }
  return r.corrupt > 0 ? 2 : 0;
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
  // 已整理的终态任务从 segment 重建进度；否则读主表。
  const p = ctx.history.taskProgress(taskId) ?? getProgress(ctx.db, taskId);
  return renderProgress(ctx, p, null);
}

function cmdTasks(ctx: CliContext, args: string[]): void {
  if (args.length !== 0) fail('tasks 不接受额外参数');
  const rows = ctx.history.mergedTaskSummaries();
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
    `版本 ${version} 已撤下：列表已隐藏，不能再发起新恢复；进行中的恢复不受影响。内容将在下一轮回收按引用释放。\n`,
    { ok: true, command: 'remove', version: s },
  );
}

async function cmdGc(ctx: CliContext, args: string[]): Promise<void> {
  if (args.length !== 0) fail('gc 不接受额外参数');
  const r = await runReclaim(ctx.db, ctx.layout);
  const t = r.tidy;
  const tidyLines = [
    '历史整理:',
    `  压缩清单版本: ${t.compactedVersions}（新段 ${t.manifestSegmentsPublished}），` +
      `压缩恢复任务: ${t.compactedTasks}（新段 ${t.recordSegmentsPublished}）`,
    `  清理明细行: 清单 ${t.deletedFileRows} 行 / 恢复记录 ${t.deletedRecordRows} 行`,
    `  紧凑段占用: ${humanBytes(t.segmentBytes)}；元数据收缩 VACUUM: ${t.vacuumed ? '完成' : '跳过'}`,
  ];
  const gcLines = [
    '内容回收:',
    `  扫描内容块: ${r.scannedBlobs}，保留: ${r.keptBlobs}，释放: ${r.deletedBlobs}`,
    `  释放空间: ${humanBytes(r.bytesFreed)}`,
  ];
  emit(
    ctx,
    ['回收与整理完成:', ...tidyLines, ...gcLines].join('\n') + '\n',
    { ok: true, command: 'gc', ...r },
  );
}

function cmdStats(ctx: CliContext, args: string[]): void {
  if (args.length !== 0) fail('stats 不接受额外参数');
  const s = repoStats(ctx.db);
  emit(ctx, '', { stats: s });
}

export async function main(argv: string[]): Promise<number> {
  const args = argv.filter((a) => a !== '--json');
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
  const repo = args[1];
  const rest = args.slice(2);

  const { db, layout } = openRepo(repo);
  const ctx: CliContext = { db, layout, json, history: new HistoryIndex(db, layout) };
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
      case 'history':
        cmdHistory(ctx, rest);
        return 0;
      case 'history-restore':
      case 'restore-history':
        return await cmdHistoryRestore(ctx, rest);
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
      case 'tidy':
      case 'compact':
      case 'reclaim':
        await cmdGc(ctx, rest);
        return 0;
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
