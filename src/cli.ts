import { closeRepo, openRepo } from './db';
import { archive, CapacityExceededError } from './archive';
import {
  cancelRestore,
  getProgress,
  runRestore,
  startRestore,
} from './restore';
import { listVersions, removeVersion, repoStats } from './versions';
import { runGc } from './gc';
import { capacityInfo, setCapacityLimit } from './capacity';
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
      依据元数据回收无引用内容（可见版本/归档暂存/未交付恢复引用的内容保留）。

  snap capacity <repo> [<limit>]
      查看正文容量上限与占用；给出 <limit> 则设置上限（字节数，支持 K/M/G 后缀）。
      仅设置了上限的仓库启用容量约束；旧仓库未设置时沿用原有行为。
      设为 0 或 off 可关闭上限。

  snap stats <repo>
      查看仓库元数据统计。

通用选项:
  --json    以 JSON 输出（便于脚本处理）
  -h, --help 显示本帮助

退出码: 成功 0；运行/用法错误 1；恢复整版未完成（有损坏文件）2；归档因正文容量不足被拒绝 3。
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
      `  新增正文: ${humanBytes(r.bytesNew)}（复用已有正文不占额度）`,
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
    `版本 ${version} 已撤下：列表已隐藏，不能再发起新恢复；进行中的恢复不受影响。内容将在下一轮回收按引用释放。\n`,
    { ok: true, command: 'remove', version: s },
  );
}

async function cmdGc(ctx: CliContext, args: string[]): Promise<void> {  if (args.length !== 0) fail('gc 不接受额外参数');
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

/** 解析容量参数：纯字节数，或带 K/M/G（1024 进制，可选 B 后缀）。 */
function parseBytes(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (s === 'off' || s === 'none' || s === '0') return null;
  const m = /^(\d+)([kmg])?b?$/.exec(s);
  if (!m) throw new Error(`非法容量值（字节数或 123K/4M/2G）: ${raw}`);
  const mult = m[2] === 'k' ? 1024 : m[2] === 'm' ? 1024 ** 2 : m[2] === 'g' ? 1024 ** 3 : 1;
  const n = Number(m[1]) * mult;
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`容量值必须为正: ${raw}`);
  return n;
}

function capacityView(db: DatabaseSync) {
  const info = capacityInfo(db);
  return {
    ...info,
    limitHuman: info.limitBytes === null ? null : humanBytes(info.limitBytes),
    usedHuman: humanBytes(info.usedBytes),
    freeHuman: info.freeBytes === null ? null : humanBytes(info.freeBytes),
    stagingHuman: humanBytes(info.stagingBytes),
  };
}

function cmdCapacity(ctx: CliContext, args: string[]): void {
  if (args.length > 1) fail('用法: snap capacity <repo> [<limit>]');
  if (args.length === 1) {
    const limit = parseBytes(args[0]);
    setCapacityLimit(ctx.db, limit);
  }
  const view = capacityView(ctx.db);
  emit(
    ctx,
    view.enabled
      ? `正文容量: 上限 ${view.limitHuman}，已用 ${view.usedHuman}（其中暂存 ${view.stagingHuman}），` +
          `剩余 ${view.freeHuman}\n`
      : '正文容量: 未启用（沿用原有行为）\n',
    { capacity: view },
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
      case 'capacity':
      case 'quota':
        cmdCapacity(ctx, rest);
        return 0;
      case 'stats':
        cmdStats(ctx, rest);
        return 0;
      default:
        process.stderr.write(`错误: 未知命令 ${cmd}\n\n` + HELP);
        return 1;
    }
  } catch (err) {
    if (err instanceof CapacityExceededError) {
      // 明确拒绝发布：版本不可见、仓库保持原状（不会留下半版）。
      process.stderr.write(`错误: 归档被拒绝（未发布）: ${err.message}\n`);
      return 3;
    }
    fail((err as Error).message);
  } finally {
    closeRepo(db);
  }
}
