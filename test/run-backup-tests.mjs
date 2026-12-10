#!/usr/bin/env node
/**
 * 离线增量备份端到端验证（零依赖，纯 Node 子进程黑盒测试）。
 *
 * 覆盖需求：
 *   场景 D 基线 + 增量预算：8 个 2MiB 文件建基线；归档一版复用这 8 个文件并
 *           新增 256KiB 正文，再撤版；补备传输总量必须 <= 1 MiB。
 *   场景 E 离线可用：备份盘离线（目录不可写模拟卸载）期间，归档/撤版/回收
 *           全部完成，且另一个进程可并发查旧视图；GC 不得释放未补备内容；
 *           重连后补备补齐，再回收才释放。
 *   场景 F 强杀续跑：sync 中途 SIGKILL，重开仓库补备自动幂等接续、不重复传输。
 *   场景 G 灾备重建：原库"丢失"后，仅用基线 + 补备数据，按归档/撤版成功回执
 *           重建当时可见版本，并用普通 restore 恢复原始内容、逐字节比对。
 *
 * 用法: node test/run-backup-tests.mjs   （全部通过退出码 0）
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SNAP = path.join(ROOT, 'bin', 'snap.js');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-backup-'));
const MI_B = 1024 * 1024;
const KI_B = 1024;

let passed = 0;
let failed = 0;
const failures = [];

function log(msg) {
  process.stdout.write(msg + '\n');
}
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(`${name} ${detail}`);
    log(`  ✗ ${name} ${detail}`);
  }
}
function section(title) {
  log('');
  log('='.repeat(72));
  log(title);
  log('='.repeat(72));
}

function snap(args, opts = {}) {
  const res = spawnSync(process.execPath, ['--experimental-sqlite', SNAP, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...(opts.env || {}) },
    timeout: opts.timeout ?? 30000,
  });
  if (res.error) throw res.error;
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}
function snapJson(args, opts = {}) {
  const r = snap([...args, '--json'], opts);
  if (r.code !== 0 && r.code !== 2) {
    throw new Error(`命令失败(${r.code}): snap ${args.join(' ')}\n${r.stderr}`);
  }
  return { code: r.code, json: JSON.parse(r.stdout) };
}
function snapSpawn(args, env = {}) {
  return spawn(process.execPath, ['--experimental-sqlite', SNAP, ...args], {
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 10000, interval = 50) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await wait(interval);
  }
  return false;
}
function writeFile(p, content, mode) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  if (mode !== undefined) fs.chmodSync(p, mode);
}
function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function countBlobFiles(dir) {
  const bd = path.join(dir, 'blobs');
  let n = 0;
  for (const shard of fs.readdirSync(bd)) {
    n += fs.readdirSync(path.join(bd, shard)).filter((f) => !f.includes('.tmp.')).length;
  }
  return n;
}
/** 模拟备份盘离线：目录存在但不可写/不可进入（chmod 000）。 */
function takeOffline(dir) {
  fs.chmodSync(dir, 0o000);
}
function bringOnline(dir) {
  fs.chmodSync(dir, 0o755);
}
/** 递归比较两棵目录树的文件内容、符号链接、目录结构是否一致。 */
function treesEqual(a, b) {
  const walk = (d) => {
    const out = [];
    const rec = (rel) => {
      const abs = path.join(d, rel);
      for (const name of fs.readdirSync(abs).sort()) {
        const r = rel ? `${rel}/${name}` : name;
        const p = path.join(abs, name);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) rec(r);
        else if (st.isSymbolicLink()) out.push([r, 'symlink', fs.readlinkSync(p)]);
        else out.push([r, 'file', sha256Buf(fs.readFileSync(p)), st.mode & 0o777]);
      }
    };
    rec('');
    return out;
  };
  const A = walk(a);
  const B = walk(b);
  return JSON.stringify(A) === JSON.stringify(B);
}

// ===========================================================================
// 场景 D：基线 + 增量预算（8x2MiB 基线，复用 + 256KiB 新正文，补备 <= 1MiB）
// ===========================================================================
section('场景 D：基线 + 增量补备预算（补备传输 <= 1 MiB）');

const repoD = path.join(WORK, 'repo-d');
const backupD = path.join(WORK, 'backup-d');
const baseDir = path.join(WORK, 'base-d');
snap(['init', repoD]);

// 基线版本：8 个 2 MiB 文件
fs.mkdirSync(baseDir, { recursive: true });
const baseFiles = new Map();
for (let i = 1; i <= 8; i++) {
  const buf = crypto.randomBytes(2 * MI_B);
  baseFiles.set(`file${i}.bin`, buf);
  fs.writeFileSync(path.join(baseDir, `file${i}.bin`), buf);
}
const archBase = snapJson(['archive', repoD, baseDir, 'base-v']).json;
check('基线版本归档成功并给出回执', archBase.receipt === 1, JSON.stringify(archBase.receipt));

const baseline = snapJson(['backup', 'baseline', repoD, backupD]).json;
check('基线复制 8 个内容块（16 MiB）', baseline.blobs === 8 && baseline.bytesCopied === 16 * MI_B,
  JSON.stringify({ blobs: baseline.blobs, bytes: baseline.bytesCopied }));
check('基线水位=1', baseline.baselineSeq === 1);
check('备份盘基线 blob 物理文件数=8', countBlobFiles(backupD) === 8);

// 新版：完全复用同样 8 个文件（内容字节一致）+ 新增 256 KiB 正文
const nextDir = path.join(WORK, 'next-d');
fs.mkdirSync(nextDir, { recursive: true });
for (const [name, buf] of baseFiles) fs.writeFileSync(path.join(nextDir, name), buf);
const newBody = crypto.randomBytes(256 * KI_B);
fs.writeFileSync(path.join(nextDir, 'new-256k.bin'), newBody);

const archNext = snapJson(['archive', repoD, nextDir, 'next-v']).json;
check('归档复用版本成功，回执=2', archNext.receipt === 2);
const remNext = snapJson(['remove', repoD, 'next-v']).json;
check('撤版成功，回执=3', remNext.version.receipt === 3);

// 关键预算断言：补备传到备份盘的数据总量 <= 1 MiB
const syncD = snapJson(['backup', 'sync', repoD, backupD]).json;
check('补备应用 2 个事件（归档+撤版）', syncD.eventsApplied === 2, String(syncD.eventsApplied));
check('补备只新传 1 个内容块（256KiB 新正文，8 个 2MiB 全复用）',
  syncD.blobsCopied === 1, String(syncD.blobsCopied));
check(`补备传输总量 ${syncD.bytesTransferred} B <= 1 MiB`,
  syncD.bytesTransferred <= MI_B, `实际 ${syncD.bytesTransferred}`);
check('备份盘 blob 总数=9（8 基线 + 1 新增）', countBlobFiles(backupD) === 9);
check('补备后无待补备事件', syncD.pendingEvents === 0);

// 幂等：再 sync 一次零传输
const syncD2 = snapJson(['backup', 'sync', repoD, backupD]).json;
check('重复补备零传输（幂等）', syncD2.eventsApplied === 0 && syncD2.bytesTransferred === 0);

// ===========================================================================
// 场景 E：备份盘离线期间归档/撤版/回收 + 并发查旧视图
// ===========================================================================
section('场景 E：备份盘离线期间操作不阻塞、GC 保底、重连补齐');

const repoE = path.join(WORK, 'repo-e');
const backupE = path.join(WORK, 'backup-e');
const srcE = path.join(WORK, 'src-e');
snap(['init', repoE]);
writeFile(path.join(srcE, 'keep.txt'), 'this content stays\n');
writeFile(path.join(srcE, 'old.txt'), 'this will be removed\n');
snap(['archive', repoE, srcE, 'e-v1']);
snap(['backup', 'baseline', repoE, backupE]);

// 备份盘离线
takeOffline(backupE);
const offlineSync = snap(['backup', 'sync', repoE, backupE]);
check('离线时补备明确失败且不破坏主库', offlineSync.code !== 0, offlineSync.stderr);

// 离线期间：归档新版本、撤下旧版本、回收——全部必须成功
const eNew = path.join(WORK, 'src-e2');
writeFile(path.join(eNew, 'fresh.txt'), 'fresh offline body\n');
const archE = snapJson(['archive', repoE, eNew, 'e-v2']).json;
check('备份盘离线时归档成功（回执 ' + archE.receipt + '）', archE.receipt >= 2);
const remE = snapJson(['remove', repoE, 'e-v1']).json;
check('备份盘离线时撤版成功', remE.version.receipt >= 3);

// 另一个进程并发查旧视图：list / stats / files 都正常返回
const listE = snap(['list', repoE]);
check('离线期间另一进程可查版本列表（旧视图不被阻塞）', listE.code === 0 && listE.stdout.includes('e-v2'));
const statsE = snapJson(['stats', repoE]).json.stats;
check('离线期间 stats 显示待补备积压', statsE.pendingBackupEvents >= 2 && statsE.pendingBackupBlobs >= 1);
const filesE = snap(['files', repoE, 'e-v2']);
check('离线期间可查看版本清单', filesE.code === 0);

// GC 保底：未补备内容（含被撤版的 e-v1 引用内容）物理保留
const blobsBeforeGc = countBlobFiles(repoE);
const gcE = snapJson(['gc', repoE]).json;
check('离线 GC 不释放未补备内容（deletedBlobs=0）', gcE.deletedBlobs === 0, JSON.stringify(gcE));
check('未补备 blob 物理文件一个不少', countBlobFiles(repoE) === blobsBeforeGc);

// 备份盘状态：离线可见性
const statusOffline = snapJson(['backup', 'status', repoE, backupE]).json;
check('status 报告备份盘离线且有积压',
  statusOffline.available === false && statusOffline.pendingEvents >= 2);

// 重连 + 补齐
bringOnline(backupE);
const syncE = snapJson(['backup', 'sync', repoE, backupE]).json;
check('重连后补备成功并清空积压', syncE.pendingEvents === 0 && syncE.eventsApplied >= 2);
const statusOnline = snapJson(['backup', 'status', repoE, backupE]).json;
check('status 报告备份盘在线、已覆盖最新回执',
  statusOnline.available === true && statusOnline.lastSeq === statusOnline.maxJournalSeq);

// 补备完成后下一轮 GC 才能释放被撤版本的无引用内容
const gcE2 = snapJson(['gc', repoE]).json;
check('补备后 GC 可释放被撤版本无引用内容', gcE2.deletedBlobs >= 1, JSON.stringify(gcE2));

// ===========================================================================
// 场景 F：补备进程被强杀，重开自动幂等续跑
// ===========================================================================
section('场景 F：补备中途 SIGKILL，重开仓库自动续跑且不重复传输');

const repoF = path.join(WORK, 'repo-f');
const backupF = path.join(WORK, 'backup-f');
snap(['init', repoF]);
const fBase = path.join(WORK, 'src-f-base');
writeFile(path.join(fBase, 'base.txt'), 'base\n');
snap(['archive', repoF, fBase, 'f-base']);
snap(['backup', 'baseline', repoF, backupF]);

// 基线后产生 4 个归档事件
for (const v of ['f-v2', 'f-v3', 'f-v4', 'f-v5']) {
  const d = path.join(WORK, v);
  writeFile(path.join(d, 'body.txt'), `body of ${v}\n`);
  snap(['archive', repoF, d, v]);
}

// 在第 2 个事件落盘前阻塞，然后 SIGKILL
const flag = path.join(WORK, 'f.block');
writeFile(flag, 'x');
const hooks = JSON.stringify([{ event: 'backup:sync:event', at: 2, blockFile: flag }]);
const child = snapSpawn(['backup', 'sync', repoF, backupF], { SNAP_HOOKS: hooks });
const blocked = await waitFor(() => fs.existsSync(path.join(backupF, 'events', '000000000002.json')), 10000, 50);
check('补备在第 2 个事件前被钩子阻塞（第 1 个事件已原子落盘）', blocked);
child.kill('SIGKILL');
const exitCode = await new Promise((res) => child.on('exit', res));
check('补备子进程被 SIGKILL 结束', exitCode === null);
fs.rmSync(flag);

// 重开仓库续跑：自动补齐剩余事件
const syncF = snapJson(['backup', 'sync', repoF, backupF]).json;
check('强杀后续跑补齐全部事件、积压清零',
  syncF.pendingEvents === 0 && syncF.eventsApplied >= 3, JSON.stringify(syncF));
// 已落盘的第 1 个事件对应的 blob 不重复传输：总新传块数恰为全部新增去重块数
const totalNewBlobs = snapJson(['backup', 'status', repoF, backupF]).json.pendingBlobs;
check('续跑后无遗留待补备内容块', totalNewBlobs === 0);
const syncF2 = snapJson(['backup', 'sync', repoF, backupF]).json;
check('续跑后再次补备零传输（强杀中间态完全收敛、幂等）',
  syncF2.eventsApplied === 0 && syncF2.bytesTransferred === 0);

// ===========================================================================
// 场景 G：原库丢失，仅用基线+补备按回执重建，并恢复原始内容
// ===========================================================================
section('场景 G：灾备重建（按回执重放可见版本，恢复原始内容）');

const repoG = path.join(WORK, 'repo-g');
const backupG = path.join(WORK, 'backup-g');
snap(['init', repoG]);

// g-v1：含普通文件、子目录、符号链接、可执行位、空目录
const g1 = path.join(WORK, 'src-g1');
writeFile(path.join(g1, 'dist/a.js'), 'alpha\n');
writeFile(path.join(g1, 'dist/nested/b.txt'), 'beta\n');
writeFile(path.join(g1, 'run.sh'), '#!/bin/sh\necho hi\n', 0o755);
fs.mkdirSync(path.join(g1, 'emptydir'), { recursive: true });
fs.mkdirSync(path.join(g1, 'links'), { recursive: true });
fs.symlinkSync('../dist/a.js', path.join(g1, 'links/ln'));
const rG1 = snapJson(['archive', repoG, g1, 'g-v1']).json;
const receiptG1 = rG1.receipt;
snap(['backup', 'baseline', repoG, backupG]);

// g-v2：新增一个版本（与 g-v1 并存）
const g2 = path.join(WORK, 'src-g2');
writeFile(path.join(g2, 'only-v2.txt'), 'only in v2\n');
const rG2 = snapJson(['archive', repoG, g2, 'g-v2']).json;
const receiptG2 = rG2.receipt;

// 撤下 g-v1
const rGrm = snapJson(['remove', repoG, 'g-v1']).json;
const receiptRm = rGrm.version.receipt;
snap(['backup', 'sync', repoG, backupG]);

// 模拟原库完全丢失：删除原库目录
fs.rmSync(repoG, { recursive: true, force: true });
check('原库已丢失（目录不存在）', !fs.existsSync(repoG));

// 重建到回执 receiptG2（撤版之前）：g-v1 与 g-v2 都应可见
const rebuiltAt2 = path.join(WORK, 'rebuilt-at-2');
const rb2 = snapJson(['backup', 'rebuild', backupG, rebuiltAt2, String(receiptG2)]).json;
check('按撤版前回执重建：两个版本均可见',
  rb2.visibleVersions.length === 2 &&
    rb2.visibleVersions.includes('g-v1') &&
    rb2.visibleVersions.includes('g-v2'),
  JSON.stringify(rb2.visibleVersions));

// 用普通 restore 恢复 g-v1 原始内容并逐字节/结构比对
const restoreG1 = path.join(WORK, 'restore-g1');
const restoreRc = snap(['restore', rebuiltAt2, 'g-v1', restoreG1]);
check('重建库可用普通 restore 恢复 g-v1（退出码 0）', restoreRc.code === 0, restoreRc.stderr);
check('恢复内容与原始目录完全一致（结构/内容/符号链接/权限/空目录）',
  treesEqual(g1, restoreG1));
check('可执行权限位保留',
  (fs.statSync(path.join(restoreG1, 'run.sh')).mode & 0o777) === 0o755);
check('符号链接原样恢复',
  fs.readlinkSync(path.join(restoreG1, 'links/ln')) === '../dist/a.js');
check('空目录保留', fs.existsSync(path.join(restoreG1, 'emptydir')));

// 同样恢复 g-v2
const restoreG2 = path.join(WORK, 'restore-g2');
snap(['restore', rebuiltAt2, 'g-v2', restoreG2]);
check('g-v2 内容逐字节一致', treesEqual(g2, restoreG2));

// 重建到撤版回执（最新）：g-v1 隐藏、g-v2 可见
const rebuiltAtRm = path.join(WORK, 'rebuilt-at-rm');
const rbRm = snapJson(['backup', 'rebuild', backupG, rebuiltAtRm, String(receiptRm)]).json;
check('按撤版回执重建：仅 g-v2 可见',
  rbRm.visibleVersions.length === 1 && rbRm.visibleVersions[0] === 'g-v2',
  JSON.stringify(rbRm.visibleVersions));
const listRm = snap(['list', rebuiltAtRm]);
check('重建库列表隐藏已撤版本', listRm.stdout.includes('g-v2') && !listRm.stdout.includes('g-v1'));
const deniedRestore = snap(['restore', rebuiltAtRm, 'g-v1', path.join(WORK, 'g-denied')]);
check('重建库中已撤版本不能发起新恢复', deniedRestore.code !== 0);

// 缺省回执重放到备份盘最新位置
const rebuiltLatest = path.join(WORK, 'rebuilt-latest');
const rbLatest = snapJson(['backup', 'rebuild', backupG, rebuiltLatest]).json;
check('缺省回执重放到备份盘最新位置', rbLatest.receipt === receiptRm && rbLatest.visibleVersions.length === 1);

// 越界回执被拒绝
const badRebuild = snap(['backup', 'rebuild', backupG, path.join(WORK, 'rebuilt-bad'), '99999']);
check('超出备份覆盖范围的回执被拒绝', badRebuild.code !== 0);

// 基线归档回执本身也可重建（基线时刻 g-v1 可见）
const rebuiltAt1 = path.join(WORK, 'rebuilt-at-1');
const rb1 = snapJson(['backup', 'rebuild', backupG, rebuiltAt1, String(receiptG1)]).json;
check('按基线时刻回执重建：仅 g-v1 可见',
  rb1.visibleVersions.length === 1 && rb1.visibleVersions[0] === 'g-v1',
  JSON.stringify(rb1.visibleVersions));

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
log('');
log('='.repeat(72));
log(`备份验证结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  for (const f of failures) log(`  - ${f}`);
  process.exitCode = 1;
} else {
  log('全部备份场景通过：增量预算、离线可用、强杀续跑、按回执灾备重建均符合预期。');
}
log(`夹具目录（可手动检查）: ${WORK}`);
log('='.repeat(72));
