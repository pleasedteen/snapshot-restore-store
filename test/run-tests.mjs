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

/** 直接读原始 SQLite（不经过 openRepo，避免触发重开对账），用于观察中断态。 */
function rawQuery(repoDir, sql) {
  const res = spawnSync(
    process.execPath,
    ['--experimental-sqlite', '-e',
      `const {DatabaseSync}=require('node:sqlite');
       const db=new DatabaseSync(process.argv[1]);
       process.stdout.write(JSON.stringify(db.prepare(process.argv[2]).all()));
       db.close();`,
      path.join(repoDir, 'meta.db'), sql,
    ],
    { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 15000 },
  );
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function reclaimJson(repoDir, sha) {
  const r = snap(['reclaim', repoDir, sha, '--json']);
  if (r.code !== 0) throw new Error(`reclaim 失败(${r.code}): ${r.stderr}`);
  return JSON.parse(r.stdout).reclaim;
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
// 场景 D：按正文摘要查回收记录
//   D1 逐文件交付：只有元数据变化仍是"待清理"，gc 后才是"正文已释放"
//   D2 回收中断：重开仓库后能查到归零原因与实际清理状态
//   D3 同摘要再次入库：两次记录按代次区分，复用不误删正文
// ===========================================================================
section('场景 D：按摘要查回收记录（逐文件交付 / 回收中断 / 同摘要再次入库）');

// D1. 逐文件交付 + 待清理 vs 正文已释放
{
  const repoD = path.join(WORK, 'repo-d1');
  const srcD = path.join(WORK, 'src-d1');
  const CONTENT = 'reclaim d1 content ' + 'z'.repeat(300) + '\n';
  writeFile(path.join(srcD, 'only.txt'), CONTENT);
  const sha = sha256(CONTENT);
  snap(['init', repoD]);
  snap(['archive', repoD, srcD, 'only']);

  check('未归零时查不到回收记录', reclaimJson(repoD, sha).summary.zeroed === false);

  const target = path.join(WORK, 'd1-restore');
  const r = snap(['restore', repoD, 'only', target]);
  check('恢复逐文件交付成功', r.code === 0, r.stderr);
  // 该摘要只有"可见版本 + 本次恢复 pending"两类引用；交付后恢复引用消失，
  // 但版本仍可见 -> 还有有效引用，不应出现归零记录。
  check('仍有可见版本引用时不记为归零', reclaimJson(repoD, sha).summary.zeroed === false);

  snap(['remove', repoD, 'only']);
  let rec = reclaimJson(repoD, sha);
  check('撤版移除最后一条有效引用 -> 出现回收记录', rec.summary.zeroed === true);
  check('记录精确指向撤版操作', rec.records[0].operation === 'remove' && rec.records[0].refKind === 'version');
  check('仅元数据变化时状态为待清理', rec.records[0].status === 'pending_cleanup' && rec.summary.pendingCleanup === 1);
  check('此时正文仍在库', rec.records[0].contentPresent === true);

  snap(['gc', repoD]);
  rec = reclaimJson(repoD, sha);
  check('gc 后正文已释放', rec.records[0].status === 'content_released' && rec.records[0].contentPresent === false);
  check('正文释放时间已记录', typeof rec.records[0].releasedAt === 'string' && rec.records[0].releasedAt.length > 0);
  check('归零原因与操作在释放后仍可查', rec.records[0].cause === 'version_removed' && rec.records[0].operation === 'remove');
}

// D1b. 交付本身即移除最后一条有效引用（已撤下版本的任务继续交付）
{
  const repoD = path.join(WORK, 'repo-d1b');
  const srcD = path.join(WORK, 'src-d1b');
  const CONTENT = 'reclaim d1b delivered last ref ' + 'q'.repeat(200) + '\n';
  writeFile(path.join(srcD, 'only.txt'), CONTENT);
  writeFile(path.join(srcD, 'other.txt'), 'other ' + 'w'.repeat(200) + '\n');
  const sha = sha256(CONTENT);
  snap(['init', repoD]);
  snap(['archive', repoD, srcD, 'v']);

  // 先让恢复任务建立，并暂停在第 1 个文件之前，保证任务已登记 pending 引用
  const flag = path.join(WORK, 'd1b.block');
  fs.writeFileSync(flag, 'x');
  const target = path.join(WORK, 'd1b-restore');
  const hooks = JSON.stringify([{ event: 'restore:file', at: 1, blockFile: flag }]);
  const child = snapSpawn(['restore', repoD, 'v', target], { SNAP_HOOKS: hooks });
  const paused = await waitFor(() => (tryTasks(repoD) || []).some((t) => t.target_dir === target), 10000, 200);
  check('恢复任务已建立并暂停（pending 引用存在）', paused);

  snap(['remove', repoD, 'v']);
  let rec = reclaimJson(repoD, sha);
  check('撤版但恢复 pending 仍持引用 -> 暂不归零', rec.summary.zeroed === false);

  fs.rmSync(flag);
  const code = await new Promise((res) => child.on('exit', res));
  check('撤版后已开始的恢复继续完成', code === 0);

  rec = reclaimJson(repoD, sha);
  check('逐文件交付移除最后一条有效引用后出现回收记录', rec.summary.zeroed === true);
  check('记录指向恢复交付操作', rec.records[0].operation === 'restore' && rec.records[0].refKind === 'restore');
  check('交付仅改元数据 -> 待清理（正文仍在）', rec.records[0].status === 'pending_cleanup' && rec.records[0].contentPresent === true);
}

// D2. 回收中断：元数据已归零、正文未删时进程被杀，重开仓库后状态自动修正
{
  const repoD = path.join(WORK, 'repo-d2');
  const srcD = path.join(WORK, 'src-d2');
  const CONTENT = 'reclaim d2 interrupted gc ' + 'k'.repeat(200) + '\n';
  writeFile(path.join(srcD, 'only.txt'), CONTENT);
  const sha = sha256(CONTENT);
  snap(['init', repoD]);
  snap(['archive', repoD, srcD, 'v']);
  snap(['remove', repoD, 'v']);

  const flag = path.join(WORK, 'd2.block');
  fs.writeFileSync(flag, 'x');
  const hooks = JSON.stringify([{ event: 'gc:before-unlink', at: 1, blockFile: flag }]);
  const gcChild = snapSpawn(['gc', repoD], { SNAP_HOOKS: hooks });
  const paused = await waitFor(() => {
    // 必须等 gc 事务已提交（blob 元数据行已删）、正文尚未 unlink，才算真正暂停在
    // "元数据已归零、正文未删"之间（remove 本身也会先落一条待清理记录）。
    const rows = rawQuery(repoD, 'SELECT generation,status FROM reclaim_events');
    const blobRows = rawQuery(repoD, 'SELECT COUNT(*) AS n FROM blobs');
    const onDisk = fs.existsSync(path.join(repoD, 'blobs', sha.slice(0, 2), sha.slice(2)));
    return (
      rows &&
      rows.length === 1 &&
      rows[0].status === 'pending_cleanup' &&
      blobRows &&
      Number(blobRows[0].n) === 0 &&
      onDisk
    );
  }, 10000, 100);
  check('回收暂停在"元数据已归零、正文未删"之间', paused);
  check('中断态下正文仍在盘上', fs.existsSync(path.join(repoD, 'blobs', sha.slice(0, 2), sha.slice(2))));

  gcChild.kill('SIGKILL');
  const gcExit = await new Promise((res) => gcChild.on('exit', res));
  check('回收进程被 SIGKILL 结束', gcExit === null);
  fs.rmSync(flag);

  const rawRows = rawQuery(repoD, 'SELECT status FROM reclaim_events');
  check('中断后数据库原始记录仍为待清理', rawRows && rawRows[0].status === 'pending_cleanup');

  // 重开仓库（任意读命令都会走 openRepo）触发对账
  const rec = reclaimJson(repoD, sha);
  check('重开仓库后可查到归零原因', rec.records[0].cause === 'version_removed' && rec.records[0].operation === 'remove');
  check('重开仓库对账后实际状态为正文已释放', rec.records[0].status === 'content_released');
  check('对账补做 unlink，正文已不在盘上', !fs.existsSync(path.join(repoD, 'blobs', sha.slice(0, 2), sha.slice(2))));
  check('重开仓库仍能查到移除最后有效引用的操作', rec.records[0].refKind === 'version');
}

// D3. 同摘要再次入库：两次记录按代次区分，中途复用不误删正文
{
  const repoD = path.join(WORK, 'repo-d3');
  const srcA = path.join(WORK, 'src-d3-a');
  const srcB = path.join(WORK, 'src-d3-b');
  const CONTENT = 'reclaim d3 same digest ' + 'm'.repeat(200) + '\n';
  writeFile(path.join(srcA, 'a.txt'), CONTENT);
  writeFile(path.join(srcB, 'b.txt'), CONTENT);
  const sha = sha256(CONTENT);
  const blobPathD = path.join(repoD, 'blobs', sha.slice(0, 2), sha.slice(2));
  snap(['init', repoD]);

  snap(['archive', repoD, srcA, 'gen-one']);
  snap(['remove', repoD, 'gen-one']);
  let rec = reclaimJson(repoD, sha);
  check('第一次归零只记 1 条（第 1 代）', rec.records.length === 1 && rec.records[0].generation === 1);

  // 在回收前重新入库同摘要：内容应判定为复用而非释放
  snap(['archive', repoD, srcB, 'gen-two']);
  rec = reclaimJson(repoD, sha);
  check('重新入库后旧记录标记为复用，不误删正文', rec.records.length === 1 && rec.records[0].status === 'reused' && rec.records[0].contentPresent === true);
  check('同摘要复用后正文物理文件仍存在', fs.existsSync(blobPathD));

  snap(['remove', repoD, 'gen-two']);
  rec = reclaimJson(repoD, sha);
  check('同摘要第二次归零生成第 2 代记录', rec.records.length === 2 && rec.records[1].generation === 2);
  check('两次记录可区分不同入库批次', rec.records[0].status === 'reused' && rec.records[1].status === 'pending_cleanup');
  check('查询结果给出最新代次', rec.summary.latestGeneration === 2);

  snap(['gc', repoD]);
  rec = reclaimJson(repoD, sha);
  check('回收后第 2 代正文已释放，第 1 代仍记为复用', rec.records[1].status === 'content_released' && rec.records[0].status === 'reused');
}

sectionEnd('场景 D：按摘要查回收记录（逐文件交付 / 回收中断 / 同摘要再次入库）');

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
