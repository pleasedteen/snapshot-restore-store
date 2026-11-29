#!/usr/bin/env node
/**
 * 端到端验证运行器（零依赖，纯 Node 子进程黑盒测试）。
 *
 * 三组场景：
 *   场景 A 正常流程：归档原子可见性、去重、原样恢复（结构/内容/符号链接/权限）、
 *                    损坏隔离与续跑、撤版语义、回收引用规则
 *   场景 B 并发回收：归档暂停在内容读写阶段时跑 GC（暂存引用保留）、
 *                    恢复暂停在文件读写阶段时跑 GC（pending 引用保留），归档/恢复最终成功
 *   场景 C 强制退出：恢复过程中 SIGKILL，重开仓库续跑只处理未确认文件；
 *                    撤版后接续已开始的恢复；取消恢复后回收释放未交付内容
 *
 * 用法: node test/run-tests.mjs
 * 输出人可读的 PASS/FAIL 报告，全部通过退出码 0。
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SNAP = path.join(ROOT, 'bin', 'snap.js');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-e2e-'));

let passed = 0;
let failed = 0;
const failures = [];
const sectionTimings = {};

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
  sectionTimings[title] = Date.now();
}
function sectionEnd(title) {
  if (sectionTimings[title]) {
    log(`  (耗时 ${((Date.now() - sectionTimings[title]) / 1000).toFixed(2)}s)`);
  }
}

/** 调用 snap CLI（子进程）。返回 {code, stdout, stderr}。 */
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

/** 轮询专用：任何瞬时失败（如 SQLITE_BUSY）返回 null，由 waitFor 继续重试。 */
function tryStats(repoDir) {
  try {
    const r = snap(['stats', repoDir, '--json']);
    if (r.code !== 0) return null;
    return JSON.parse(r.stdout).stats;
  } catch {
    return null;
  }
}

function tryTasks(repoDir) {
  try {
    const r = snap(['tasks', repoDir, '--json']);
    if (r.code !== 0) return null;
    return JSON.parse(r.stdout).tasks;
  } catch {
    return null;
  }
}

function writeFile(p, content, mode) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  if (mode !== undefined) fs.chmodSync(p, mode);
}

function read(p) {
  return fs.readFileSync(p, 'utf8');
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function dirTree(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(abs, r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

/** 异步启动 snap（用于 SIGKILL / 并发场景）。 */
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

function blobExists(repo, contentOrSha) {
  const sha = /^[0-9a-f]{64}$/.test(contentOrSha) ? contentOrSha : sha256(contentOrSha);
  return fs.existsSync(path.join(repo, 'blobs', sha.slice(0, 2), sha.slice(2)));
}

function countBlobFiles(repo) {
  let n = 0;
  const bd = path.join(repo, 'blobs');
  for (const shard of fs.readdirSync(bd)) {
    n += fs.readdirSync(path.join(bd, shard)).filter((f) => !f.includes('.tmp.')).length;
  }
  return n;
}

/** 正文占用（字节）：所有 blobs 行 size 之和，含暂存中尚未发布的内容。 */
function usedBytes(repoDir) {
  return snapJson(['stats', repoDir]).json.stats.capacity.usedBytes;
}
function capInfo(repoDir) {
  return snapJson(['stats', repoDir]).json.stats.capacity;
}
function stagingRefs(repoDir) {
  return snapJson(['stats', repoDir]).json.stats.stagingRefs;
}

// ---------------------------------------------------------------------------
// 夹具：构建两个产物目录 v1 / v2（含同内容文件、独有文件、符号链接、空目录）
// ---------------------------------------------------------------------------
const repo = path.join(WORK, 'repo');
const src1 = path.join(WORK, 'src-v1');
const src2 = path.join(WORK, 'src-v2');

const C_SHARED = 'shared content across versions\n'.repeat(100);
const C_A = 'alpha file contents ' + 'x'.repeat(2000);
const C_B = 'beta file contents ' + 'y'.repeat(2000);
const C_C = 'gamma unique v1\n';
const C_D = 'delta unique v2\n';
const C_EXEC = '#!/usr/bin/env node\nconsole.log(1)\n';

writeFile(path.join(src1, 'dist/a.js'), C_A);
writeFile(path.join(src1, 'dist/b.js'), C_B);
writeFile(path.join(src1, 'dist/nested/deep/c.txt'), C_C);
writeFile(path.join(src1, 'dist/shared.js'), C_SHARED);
writeFile(path.join(src1, 'scripts/run.sh'), C_EXEC, 0o755);
fs.mkdirSync(path.join(src1, 'dist/emptydir'), { recursive: true });
fs.mkdirSync(path.join(src1, 'links'), { recursive: true });
fs.symlinkSync('../dist/a.js', path.join(src1, 'links/link-to-a'));

writeFile(path.join(src2, 'dist/a.js'), C_A); // 完全相同
writeFile(path.join(src2, 'dist/b.js'), C_B); // 完全相同
writeFile(path.join(src2, 'dist/d.js'), C_D); // v2 独有
writeFile(path.join(src2, 'dist/shared.js'), C_SHARED); // 同内容
fs.mkdirSync(path.join(src2, 'links'), { recursive: true });
fs.symlinkSync('../dist/d.js', path.join(src2, 'links/link-to-d'));

// ===========================================================================
// 场景 A：正常流程
// ===========================================================================
section('场景 A：正常流程（归档 / 去重 / 恢复 / 损坏 / 撤版 / 回收）');

let r = snap(['init', repo]);
check('init 初始化仓库', r.code === 0 && fs.existsSync(path.join(repo, 'meta.db')), r.stderr);

r = snap(['list', repo]);
check('空仓库列表无版本', r.code === 0 && r.stdout.includes('暂无可见版本'));

r = snap(['archive', repo, src1, 'build-1']);
check('归档 build-1 成功', r.code === 0 && r.stdout.includes('归档完成'), r.stderr);
const stats1 = snapJson(['stats', repo]).json.stats;
check('build-1 归档后立即可见', stats1.versions.visible === 1);
check('build-1 去重后内容块数=5（4 普通文件 + 1 脚本，链接/目录不计）', stats1.blobCount === 5, `实际 ${stats1.blobCount}`);
check('物理 blob 文件数与元数据一致', countBlobFiles(repo) === 5);

r = snap(['archive', repo, src2, 'build-2']);
check('归档 build-2 成功', r.code === 0, r.stderr);
const stats2 = snapJson(['stats', repo]).json.stats;
check('跨版本去重：blob 总数只增加 1（d.js）', stats2.blobCount === 6, `实际 ${stats2.blobCount}`);
check('同内容物理文件仍只有一份', countBlobFiles(repo) === 6);
check('同版重复内容也共享（v2 内 a/b/shared 均为独立文件）', blobExists(repo, C_SHARED));

r = snap(['list', repo]);
check('列表展示两个可见版本', r.stdout.includes('build-1') && r.stdout.includes('build-2'));

r = snap(['archive', repo, src1, 'build-1']);
check('重复归档同名可见版本被拒绝', r.code !== 0 && r.stderr.includes('已存在'));

// 整版原子可见性：用钩子在第 1 个文件处暂停，另一个进程看不到 staging 版本
{
  const flag = path.join(WORK, 'arch.block');
  fs.writeFileSync(flag, 'block');
  const hooks = JSON.stringify([{ event: 'archive:file', at: 1, blockFile: flag }]);
  const child = snapSpawn(['archive', repo, src1, 'build-paused'], { SNAP_HOOKS: hooks });
  await waitFor(() => (tryStats(repo)?.stagingRefs ?? 0) >= 1, 10000, 200);
  const listOut = snap(['list', repo]).stdout;
  check('归档未完成时版本不出现在列表', !listOut.includes('build-paused'));
  fs.rmSync(flag);
  const code = await new Promise((res) => child.on('exit', res));
  check('暂停的归档解除后正常完成', code === 0);
  check('完成后版本出现在列表', snap(['list', repo]).stdout.includes('build-paused'));
  snap(['remove', repo, 'build-paused']);
  snap(['gc', repo]);
}

// 原样恢复
const rest1 = path.join(WORK, 'restore-1');
r = snap(['restore', repo, 'build-1', rest1]);
check('恢复 build-1 到空目录成功（退出码 0）', r.code === 0, r.stderr);
check('恢复输出包含逐文件交付与完整结论', r.stdout.includes('已核验并交付') && r.stdout.includes('整版恢复完整'));
check('目录结构原样恢复', JSON.stringify(dirTree(rest1)) === JSON.stringify(dirTree(src1)),
  `${JSON.stringify(dirTree(rest1))} vs ${JSON.stringify(dirTree(src1))}`);
check('文件内容原样恢复 a.js', read(path.join(rest1, 'dist/a.js')) === C_A);
check('文件内容原样恢复 nested/c.txt', read(path.join(rest1, 'dist/nested/deep/c.txt')) === C_C);
check('符号链接原样恢复', fs.readlinkSync(path.join(rest1, 'links/link-to-a')) === '../dist/a.js');
check('可执行权限位保留', (fs.statSync(path.join(rest1, 'scripts/run.sh')).mode & 0o777) === 0o755);
check('空目录保留', fs.existsSync(path.join(rest1, 'dist/emptydir')));

r = snap(['restore', repo, 'build-1', rest1]);
check('恢复到非空目录被拒绝', r.code !== 0 && r.stderr.includes('非空'));

// 损坏隔离：篡改 blob 后恢复到新目录
const rest2 = path.join(WORK, 'restore-corrupt');
const shaB = sha256(C_B);
const bPath = path.join(repo, 'blobs', shaB.slice(0, 2), shaB.slice(2));
const originalB = fs.readFileSync(bPath);
fs.writeFileSync(bPath, 'CORRUPTED CONTENT NOT MATCHING HASH\n');
r = snap(['restore', repo, 'build-1', rest2]);
check('损坏场景退出码为 2（整版未完成）', r.code === 2);
check('损坏文件被明确标记并给出原因', r.stdout.includes('[CORRUPT]') && r.stdout.includes('dist/b.js'));
check('同版其他完好文件仍已交付', read(path.join(rest2, 'dist/a.js')) === C_A && read(path.join(rest2, 'dist/nested/deep/c.txt')) === C_C);
check('结论显示整版恢复未完成', r.stdout.includes('整版恢复未完成'));
const taskInfo = snapJson(['tasks', repo]).json.tasks.find((t) => t.target_dir === rest2);
check('任务保持 active 且统计 1 损坏', taskInfo.state === 'active' && Number(taskInfo.corrupt) === 1);

// 修复 blob 后续跑：只处理未确认文件，损坏文件重新核验通过
fs.writeFileSync(bPath, originalB);
r = snap(['resume', repo, String(taskInfo.id)]);
check('修复后续跑成功且整版完整', r.code === 0 && r.stdout.includes('整版恢复完整'), r.stderr);
check('续跑后 b.js 内容正确', read(path.join(rest2, 'dist/b.js')) === C_B);
check('已交付文件未重复处理（本次新交付=1）', r.stdout.includes('本次新交付 1'));

// 撤版语义 + 回收
const rest3 = path.join(WORK, 'restore-rm');
r = snap(['restore', repo, 'build-2', rest3]);
check('build-2 先恢复一份（制造已交付引用场景）', r.code === 0);
r = snap(['remove', repo, 'build-2']);
check('撤下 build-2 成功', r.code === 0);
check('撤下后列表立即隐藏', !snap(['list', repo]).stdout.includes('build-2'));
r = snap(['restore', repo, 'build-2', path.join(WORK, 'denied')]);
check('撤版后不能发起新恢复', r.code !== 0 && r.stderr.includes('已撤下'));

const statsBeforeGc = snapJson(['stats', repo]).json.stats;
const gc1 = snapJson(['gc', repo]).json;
check('回收依据元数据释放无引用 blob', gc1.deletedBlobs >= 1, JSON.stringify(gc1));
check('build-2 独有内容 d.js 已释放', !blobExists(repo, C_D));
check('仍被 build-1 引用的共享内容保留', blobExists(repo, C_A) && blobExists(repo, C_SHARED));
check('回收后 blob 数与可见版本引用一致', snapJson(['stats', repo]).json.stats.blobCount === statsBeforeGc.blobCount - gc1.deletedBlobs);

// 已撤版本的文件清单仍保留（活动恢复还要用），check 恢复任务可查看
check('已完成的恢复任务记录仍可查询', snap(['task', repo, '1']).code === 0);

sectionEnd('场景 A：正常流程（归档 / 去重 / 恢复 / 损坏 / 撤版 / 回收）');

// ===========================================================================
// 场景 B：归档/恢复与回收重叠
// ===========================================================================
section('场景 B：并发回收（归档、恢复暂停在文件内容读写阶段时回收仍正确）');

const repoB = path.join(WORK, 'repo-b');
snap(['init', repoB]);
snap(['archive', repoB, src1, 'base']);

// B1. 归档暂停在文件内容读写阶段时并发 GC：暂存引用必须保留内容
{
  const flag = path.join(WORK, 'b-arch.block');
  fs.writeFileSync(flag, 'x');
  const hooks = JSON.stringify([{ event: 'archive:file', at: 2, blockFile: flag }]);
  const archiver = snapSpawn(['archive', repoB, src2, 'concurrent-arch'], { SNAP_HOOKS: hooks });
  const paused = await waitFor(() => (tryStats(repoB)?.stagingRefs ?? 0) >= 1, 10000, 200);
  check('归档暂停在内容读写阶段（第 1 个 blob 已登记暂存引用）', paused);

  const gc = snapJson(['gc', repoB]);
  check('重叠期间回收完成且未删除任何 blob（暂存内容保留）', gc.json.deletedBlobs === 0, JSON.stringify(gc.json));
  const st = snapJson(['stats', repoB]).json.stats;
  check('暂存引用仍在', st.stagingRefs >= 1 && st.versions.staging === 1);

  fs.rmSync(flag);
  const code = await new Promise((res) => archiver.on('exit', res));
  check('归档在回收结束后顺利完成', code === 0);
  const rest = path.join(WORK, 'b-restore');
  const rr = snap(['restore', repoB, 'concurrent-arch', rest]);
  check('归档产物可完整恢复（内容未被回收破坏）', rr.code === 0, rr.stderr);
  check('恢复内容正确 d.js', read(path.join(rest, 'dist/d.js')) === C_D);
}

// B2. 恢复暂停在文件读写阶段时并发 GC：pending 引用必须保留内容
{
  const flag = path.join(WORK, 'b-rest.block');
  fs.writeFileSync(flag, 'x');
  const target = path.join(WORK, 'b-paused-restore');
  const hooks = JSON.stringify([{ event: 'restore:file', at: 3, blockFile: flag }]);
  const restorer = snapSpawn(['restore', repoB, 'base', target], { SNAP_HOOKS: hooks });
  const paused = await waitFor(() => {
    const t = (tryTasks(repoB) || []).find((x) => x.target_dir === target);
    return t && Number(t.delivered) >= 2 && Number(t.pending) >= 1;
  }, 10000, 200);
  check('恢复暂停在文件读写阶段（部分已交付、仍有 pending）', paused);

  const gc = snapJson(['gc', repoB]);
  check('重叠回收完成：pending 文件内容保留（deletedBlobs=0）', gc.json.deletedBlobs === 0, JSON.stringify(gc.json));

  fs.rmSync(flag);
  const code = await new Promise((res) => restorer.on('exit', res));
  check('恢复在回收后顺利跑完', code === 0);
  check('恢复结果完整', read(path.join(target, 'dist/a.js')) === C_A && read(path.join(target, 'scripts/run.sh')) === C_EXEC);
}

sectionEnd('场景 B：并发回收（归档、恢复暂停在文件内容读写阶段时回收仍正确）');

// ===========================================================================
// 场景 C：强制退出续跑 + 撤版接续 + 取消释放
// ===========================================================================
section('场景 C：强制退出续跑 / 撤版后接续 / 取消恢复释放引用');

const repoC = path.join(WORK, 'repo-c');
snap(['init', repoC]);
snap(['archive', repoC, src1, 'kill-ver']);

// C1. 恢复中 SIGKILL，重开仓库续跑
{
  const flag = path.join(WORK, 'c-kill.block');
  fs.writeFileSync(flag, 'x');
  const target = path.join(WORK, 'c-killed-restore');
  const hooks = JSON.stringify([{ event: 'restore:file', at: 3, blockFile: flag }]);
  const child = snapSpawn(['restore', repoC, 'kill-ver', target], { SNAP_HOOKS: hooks });
  const paused = await waitFor(() => {
    const t = (tryTasks(repoC) || []).find((x) => x.target_dir === target);
    return t && Number(t.delivered) >= 2;
  }, 10000, 200);
  check('恢复进行到第 3 个文件前暂停', paused);
  child.kill('SIGKILL');
  const exitCode = await new Promise((res) => child.on('exit', res));
  check('子进程被 SIGKILL 结束', exitCode === null);

  // 重开仓库：任务仍在，已确认交付的文件保持确认状态
  const t0 = snapJson(['tasks', repoC]).json.tasks.find((x) => x.target_dir === target);
  check('重开仓库后恢复任务仍为 active', t0.state === 'active');
  check('已确认交付的文件数持久化（>=2）', Number(t0.delivered) >= 2);
  check('目标目录中已交付文件真实存在', fs.existsSync(path.join(target, 'dist/a.js')));

  // 续跑：只处理尚未确认交付的文件
  const rr = snap(['resume', repoC, String(t0.id)]);
  check('续跑成功且整版完整', rr.code === 0 && rr.stdout.includes('整版恢复完整'), rr.stderr);
  check('续跑只处理未确认文件（本次新交付数=剩余 pending 数）', rr.stdout.includes(`本次新交付 ${Number(t0.pending)}`));
  check('全部内容与源目录一致', JSON.stringify(dirTree(target)) === JSON.stringify(dirTree(src1)));
}

// C2. 撤版后已开始的恢复可继续（含损坏未完成场景）
{
  // 先损坏 blob，再发起恢复：任务建立后立即会有损坏条目，保持 active 未完成
  const shaC = sha256(C_C);
  const cBlob = path.join(repoC, 'blobs', shaC.slice(0, 2), shaC.slice(2));
  const backup = fs.readFileSync(cBlob);
  fs.writeFileSync(cBlob, 'BROKEN');

  const target = path.join(WORK, 'c-removed-restore');
  let t = snap(['restore', repoC, 'kill-ver', target]);
  check('先建立一个带损坏条目的恢复任务（未完成，退出码 2）', t.code === 2 && t.stdout.includes('[CORRUPT]'));
  const taskId = snapJson(['tasks', repoC]).json.tasks.find((x) => x.target_dir === target).id;
  snap(['remove', repoC, 'kill-ver']);
  check('撤版后列表隐藏', !snap(['list', repoC]).stdout.includes('kill-ver'));

  // 新目标恢复（撤版后发起应被拒绝）
  const denied = snap(['restore', repoC, 'kill-ver', path.join(WORK, 'c-denied')]);
  check('撤版后新恢复被拒绝', denied.code !== 0);

  // 已开始的任务接续：损坏文件仍判损，其他完好文件保持已交付，整版未完成
  const rr = snap(['resume', repoC, String(taskId)]);
  check('已开始的恢复在撤版后仍可接续（退出码 2）', rr.code === 2);
  check('损坏文件被标记', rr.stdout.includes('[CORRUPT]') && rr.stdout.includes('c.txt'));
  check('同版完好文件继续交付', read(path.join(target, 'dist/a.js')) === C_A);

  // 此时 c.txt 已判损（corrupt 不持内容引用）；撤版后无其他引用 -> 下一轮 GC 释放
  const gc = snapJson(['gc', repoC]).json;
  check('撤版后下一轮回收释放无引用内容', gc.deletedBlobs >= 1, JSON.stringify(gc));
  check('损坏 blob 已被回收', !fs.existsSync(cBlob));

  // 恢复仍因损坏未完成；取消它，释放剩余 pending 引用
  const cancel = snap(['cancel', repoC, String(taskId)]);
  check('取消未完成恢复成功', cancel.code === 0);
  const prog = snapJson(['task', repoC, String(taskId)]).json.progress;
  check('取消后无 pending 条目，损坏记录保留', prog.pending === 0 && prog.corrupt === 1);
  const gc2 = snapJson(['gc', repoC]).json;
  check('取消后再回收可正常完成', gc2.keptBlobs !== undefined);
  check('已交付文件仍保留在目标目录', read(path.join(target, 'dist/a.js')) === C_A);
  void backup;
}

sectionEnd('场景 C：强制退出续跑 / 撤版后接续 / 取消恢复释放引用');

// ===========================================================================
// 场景 D：可选的正文容量上限
// ===========================================================================
section('场景 D：正文容量上限（旧仓库兼容 / 并发封顶 / 复用 / 回收 / 强杀 / 暂停）');

// D-0. 未启用容量的旧仓库完全沿用原有行为（允许无限归档，无容量拒绝）。
{
  const repoD0 = path.join(WORK, 'repo-d0-legacy');
  snap(['init', repoD0]);
  const info = capInfo(repoD0);
  check('未设置上限的仓库：capacity.enabled=false，limit=null', info.enabled === false && info.limitBytes === null);
  // 造 ~20KB 正文，远超任何小上限；未启用时不应被拒。
  const big = path.join(WORK, 'd0-big');
  writeFile(path.join(big, 'big.bin'), 'Z'.repeat(20000));
  const r0 = snap(['archive', repoD0, big, 'legacy-big']);
  check('未启用容量：远超上限也能正常归档', r0.code === 0, r0.stderr);
  check('未启用容量：stats 中 capacity.enabled=false', capInfo(repoD0).enabled === false);

  // 旧库升级：老库没有 repo_meta 行，直接设置上限即可启用。
  const rSet = snap(['capacity', repoD0, '100K']);
  check('可为旧仓库补设上限（100K）', rSet.code === 0 && capInfo(repoD0).limitBytes === 102400, rSet.stderr);
}

// D-1. 并发归档：合计始终不超上限；放不下的被明确拒绝，不留下半版。
{
  const repoD1 = path.join(WORK, 'repo-d1-concurrent');
  snap(['init', repoD1]);
  // 上限 10000；每个归档 3×2000=6000 字节，两个归档合计 12000 必然放不下。
  snap(['capacity', repoD1, String(10000)]);

  const mkSrc = (ch) => {
    const d = path.join(WORK, `d1-${ch}`);
    // 每个文件恰 2000 字节且内容互不相同（避免去重把块数压到 1）。
    for (let i = 0; i < 3; i += 1) writeFile(path.join(d, `${ch}${i}.bin`), String(i) + ch.repeat(1999));
    return d;
  };
  // A 暂停在第 1 个文件前（尚未登记任何块）；B 暂时不暂停。
  // 先启动 A 并在其暂停点之前确认它已开始，再启动 B 并让它独占登记 3 个块（6000），
  // 然后解除 A：A 尝试继续，最终因放不下而被拒。
  const flagA = path.join(WORK, 'd1-a.block');
  fs.writeFileSync(flagA, 'x');
  const a = snapSpawn(['archive', repoD1, mkSrc('A'), 'arch-A'], {
    SNAP_HOOKS: JSON.stringify([{ event: 'archive:file', at: 1, blockFile: flagA }]),
  });
  const aStarted = await waitFor(() => (tryStats(repoD1)?.versions.staging ?? 0) >= 1, 10000, 100);
  check('归档 A 已建出暂存版本并暂停', aStarted);

  // B 与 A 重叠运行；B 无暂停，登记 6000 字节后发布。
  const b = snapSpawn(['archive', repoD1, mkSrc('B'), 'arch-B']);
  const bCode = await new Promise((res) => b.on('exit', res));
  check('归档 B 在 A 暂存期间完整发布', bCode === 0, String(bCode));
  check('B 发布后已存正文 6000、不超过上限', capInfo(repoD1).usedBytes === 6000, JSON.stringify(capInfo(repoD1)));

  // 解除 A：它只剩 4000 空间放不下 6000，应在某个块被拒并回滚。
  fs.rmSync(flagA);
  const aCode = await new Promise((res) => a.on('exit', res));
  check('并发归档 A 因容量被拒（退出码 3）', aCode === 3, String(aCode));
  const st = capInfo(repoD1);
  check('并发结束后已存正文始终不超过上限', st.usedBytes <= 10000, JSON.stringify(st));
  check('只保留完整发布版本 B 的正文（6000）', st.usedBytes === 6000, JSON.stringify(st));
  const visible = snapJson(['list', repoD1]).json.versions.map((v) => v.version);
  check('被拒的 A 未在列表留下半版（只有 B 可见）', JSON.stringify(visible) === JSON.stringify(['arch-B']), JSON.stringify(visible));
  check('被拒归档未留下 staging 残留', (tryStats(repoD1)?.versions.staging ?? 0) === 0);
  check('被拒归档未留下暂存正文额度', (tryStats(repoD1)?.capacity.stagingBytes ?? -1) === 0);
}

// D-2. 复用已有正文不额外占额度；满额时纯复用归档仍可发布并完整恢复。
{
  const repoD2 = path.join(WORK, 'repo-d2-reuse');
  const s = path.join(WORK, 'd2-src');
  writeFile(path.join(s, 'one.txt'), 'p'.repeat(3000));
  writeFile(path.join(s, 'two.txt'), 'q'.repeat(3000)); // 合计 6000
  snap(['init', repoD2]);
  snap(['capacity', repoD2, String(6000)]);
  const r = snap(['archive', repoD2, s, 'full']);
  check('归档恰好填满上限成功', r.code === 0, r.stderr);
  check('已存正文达到上限', capInfo(repoD2).usedBytes === 6000);

  // 同样的内容，新版本名：纯复用，不占新额度，应成功。
  const r2 = snap(['archive', repoD2, s, 'full-reuse']);
  check('满额时纯复用归档仍可发布', r2.code === 0, r2.stderr);
  check('纯复用未增加已存正文', capInfo(repoD2).usedBytes === 6000);
  check('stats.stagingBytes 反映暂存中的正文', capInfo(repoD2).stagingBytes === 0);

  const rest = path.join(WORK, 'd2-restore');
  const rr = snap(['restore', repoD2, 'full-reuse', rest]);
  check('满额发布的复用版本可完整恢复', rr.code === 0 && rr.stdout.includes('整版恢复完整'), rr.stderr);
  check('复用版本恢复内容正确', read(path.join(rest, 'one.txt')) === 'p'.repeat(3000));
}

// D-3. 空间不足：先回收无引用正文；仍不足则明确拒绝发布，不留下半版。
{
  const repoD3 = path.join(WORK, 'repo-d3-reclaim');
  const base = path.join(WORK, 'd3-base');
  writeFile(path.join(base, 'base.txt'), 'b'.repeat(4000));
  snap(['init', repoD3]);
  snap(['capacity', repoD3, String(6000)]);
  snap(['archive', repoD3, base, 'base']); // 已用 4000，剩余 2000

  // 需要再存 3000 -> 先回收（base 可见，仍引用 -> 回收不掉）-> 仍不足 -> 拒绝
  const over = path.join(WORK, 'd3-over');
  writeFile(path.join(over, 'over.txt'), 'o'.repeat(3000));
  const r = snap(['archive', repoD3, over, 'over']);
  check('空间不足且回收后仍不够：明确拒绝（退出码 3）', r.code === 3 && r.stderr.includes('容量不足'), `${r.code} ${r.stderr}`);
  check('拒绝后版本不可见（无半版）', !snap(['list', repoD3]).stdout.includes('over'));
  check('拒绝后已存正文未增加', capInfo(repoD3).usedBytes === 4000);
  check('拒绝后无 staging 残留', (tryStats(repoD3)?.versions.staging ?? 0) === 0);

  // 撤下 base，使其内容无引用，再归档 over：归档内先回收 -> 放得下 -> 成功
  snap(['remove', repoD3, 'base']);
  const r2 = snap(['archive', repoD3, over, 'over']);
  check('撤版后空间不足时先回收无引用正文，归档成功', r2.code === 0, r2.stderr);
  check('回收后仅保留新归档正文', capInfo(repoD3).usedBytes === 3000);
}

// D-4. 归档暂停时 GC 仍须完成，并保留有效暂存正文；撤版后仍待交付的正文保留。
{
  const repoD4 = path.join(WORK, 'repo-d4-gc');
  const s = path.join(WORK, 'd4-src');
  writeFile(path.join(s, 'a.txt'), 'A'.repeat(1000));
  writeFile(path.join(s, 'b.txt'), 'B'.repeat(1000));
  snap(['init', repoD4]);
  snap(['capacity', repoD4, String(10000)]);
  snap(['archive', repoD4, s, 'base']);

  // 归档暂停在内容读写阶段时并发 GC：GC 必须完成，且暂存正文不被回收。
  const flag = path.join(WORK, 'd4.block');
  fs.writeFileSync(flag, 'x');
  const s2 = path.join(WORK, 'd4-src2');
  writeFile(path.join(s2, 'c.txt'), 'C'.repeat(1500));
  writeFile(path.join(s2, 'd.txt'), 'D'.repeat(1500));
  const arch = snapSpawn(['archive', repoD4, s2, 'paused'], { SNAP_HOOKS: JSON.stringify([{ event: 'archive:file', at: 2, blockFile: flag }]) });
  const paused = await waitFor(() => stagingRefs(repoD4) >= 1, 10000, 100);
  check('归档暂停在内容读写阶段', paused);
  const gc = snapJson(['gc', repoD4]);
  check('归档暂停时回收仍完成', gc.json.keptBlobs !== undefined);
  check('回收未删除任何暂存正文', gc.json.deletedBlobs === 0, JSON.stringify(gc.json));
  const st = capInfo(repoD4);
  check('暂存正文仍计入已存（额度有效占用）', st.stagingBytes === 1500, JSON.stringify(st));
  fs.rmSync(flag);
  const ac = await new Promise((res) => arch.on('exit', res));
  check('暂停的归档解除后完成', ac === 0);
  const rest = path.join(WORK, 'd4-restore');
  const rr = snap(['restore', repoD4, 'paused', rest]);
  check('暂停归档的产物可完整恢复（暂存正文完好）', rr.code === 0, rr.stderr);

  // 撤版后仍待交付的正文：恢复暂停 -> 撤版 -> GC 必须保留 pending 内容。
  const target = path.join(WORK, 'd4-rest');
  const rflag = path.join(WORK, 'd4-r.block');
  fs.writeFileSync(rflag, 'x');
  const rs = snapSpawn(['restore', repoD4, 'base', target], { SNAP_HOOKS: JSON.stringify([{ event: 'restore:file', at: 2, blockFile: rflag }]) });
  const rpaused = await waitFor(() => {
    const t = (tryTasks(repoD4) || []).find((x) => x.target_dir === target);
    return t && Number(t.delivered) >= 1 && Number(t.pending) >= 1;
  }, 10000, 100);
  check('恢复暂停（部分已交付、仍有 pending）', rpaused);
  snap(['remove', repoD4, 'base']);
  const usedBefore = capInfo(repoD4).usedBytes;
  const gc2 = snapJson(['gc', repoD4]);
  const pendingKept = (tryTasks(repoD4) || []).find((x) => x.target_dir === target);
  check('撤版后恢复任务仍为 active 且尚有 pending', pendingKept && pendingKept.state === 'active' && Number(pendingKept.pending) >= 1);
  // 已交付的 a.txt 内容（版本已撤下、无其他引用）可回收；仍 pending 的 b.txt 内容必须保留物理 blob。
  check('撤版后回收已交付且无引用的正文', !blobExists(repoD4, 'A'.repeat(1000)), 'a.txt 应被回收');
  check('撤版后回收保留仍待交付的正文物理文件', blobExists(repoD4, 'B'.repeat(1000)), 'b.txt 必须保留');
  check('撤版后回收完成', gc2.json.keptBlobs !== undefined && usedBefore >= capInfo(repoD4).usedBytes);
  fs.rmSync(rflag);
  const rc = await new Promise((res) => rs.on('exit', res));
  check('撤版后接续的恢复仍能完整交付 pending 正文', rc === 0, String(rc));
  check('接续后 b.txt 内容正确', read(path.join(target, 'b.txt')) === 'B'.repeat(1000));
}

// D-5. 归档被强杀后重开仓库：释放废弃额度，保留其他运行中归档的有效占用。
{
  const repoD5 = path.join(WORK, 'repo-d5-kill');
  snap(['init', repoD5]);
  snap(['capacity', repoD5, String(100000)]);

  const mkSrc = (ch) => {
    const d = path.join(WORK, `d5-${ch}`);
    // 每个文件恰 2000 字节且内容互不相同。
    for (let i = 0; i < 3; i += 1) writeFile(path.join(d, `${ch}${i}.bin`), String(i) + ch.repeat(1999));
    return d;
  };
  const flagKilled = path.join(WORK, 'd5-killed.block');
  const flagLive = path.join(WORK, 'd5-live.block');
  fs.writeFileSync(flagKilled, 'x');
  fs.writeFileSync(flagLive, 'x');
  // 被杀归档暂停在第 2 个文件（已登记 1 个 2000 字节暂存块）。
  const killed = snapSpawn(['archive', repoD5, mkSrc('K'), 'killed'], { SNAP_HOOKS: JSON.stringify([{ event: 'archive:file', at: 2, blockFile: flagKilled }]) });
  const live = snapSpawn(['archive', repoD5, mkSrc('L'), 'live'], { SNAP_HOOKS: JSON.stringify([{ event: 'archive:file', at: 2, blockFile: flagLive }]) });
  const staged = await waitFor(() => stagingRefs(repoD5) >= 2, 10000, 100);
  check('两个归档都已登记暂存正文', staged);
  const before = capInfo(repoD5);
  check('两归档暂存正文合计为占用（各 1 个 2000 字节块）', before.stagingBytes === 4000, JSON.stringify(before));

  killed.kill('SIGKILL');
  await new Promise((res) => killed.on('exit', res));

  // 重开仓库（任意 CLI 调用都会触发 openRepo 的废弃清理）：
  // 被杀归档的额度应释放，仍存活的 live 归档占用（2000 字节）保留。
  const after = capInfo(repoD5);
  check('重开仓库释放被强杀归档的废弃额度', after.stagingBytes === 2000 && after.usedBytes === 2000, JSON.stringify(after));
  check('重开仓库保留其他运行中归档的有效占用', after.usedBytes === 2000);

  fs.rmSync(flagLive);
  const liveCode = await new Promise((res) => live.on('exit', res));
  check('存活归档未受影响，正常完成', liveCode === 0);
  check('最终仅保留存活版本正文（3×2000）', capInfo(repoD5).usedBytes === 6000, JSON.stringify(capInfo(repoD5)));
  check('被强杀版本不可见', !snap(['list', repoD5]).stdout.includes('killed'));
  check('存活版本可见', snap(['list', repoD5]).stdout.includes('live'));
}

sectionEnd('场景 D：正文容量上限（旧仓库兼容 / 并发封顶 / 复用 / 回收 / 强杀 / 暂停）');

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
log('');
log('='.repeat(72));
log(`验证结果: ${passed} 通过, ${failed} 失败`);
if (failed > 0) {
  for (const f of failures) log(`  - ${f}`);
  process.exitCode = 1;
} else {
  log('全部场景通过：正常流程、并发回收、强制退出续跑均符合预期。');
}
log(`夹具目录（可手动检查）: ${WORK}`);
log('='.repeat(72));
