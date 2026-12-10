#!/usr/bin/env node
/**
 * 场景 D：滚动构建历史清单 / 恢复记录整理验收（任务规格的黑盒复现）。
 *
 * 严格按验收描述构造：
 *   - 24 个滚动版本，每版 2048 个小文件，文件路径约 160 字节；
 *   - 相邻版本只改 4 个文件（其余路径与内容完全一致，跨版去重）；
 *   - 24 版均已撤版，且每版都曾完整恢复（保存 archive / restore / remove 回执）；
 *   - 整理在"压缩历史已可读、收尾未完成"窗口被 SIGKILL：
 *       * 重开后按原编号查全 24 版历史；
 *       * 已收到回执的归档可从紧凑历史完整恢复（逐文件哈希比对源树）；
 *       * 撤版状态、逐文件交付进度与回执一致；
 *       * 强停残留的 tidy.lock 被下一轮回收识别并清理；
 *   - 整理窗口内并发：新归档（复用本轮本可回收的正文）、撤版、已有任务续跑，
 *     全部在整理结束前成功返回；
 *   - 重跑回收并等所有命令退出后：仓库元数据 + 日志 + 整理残留（及紧凑段）
 *     合计不超过 8 MiB；
 *   - 另附小规模确定性并发：gc 在 blob 回收点阻塞时，新归档复用待回收正文、
 *     撤版、续跑并发，gc 正常收尾后新归档仍可完整恢复。
 *
 * 用法: node test/run-history-tidy.mjs
 * 退出码 0 = 全部断言通过。
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SNAP = path.join(ROOT, 'bin', 'snap.js');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-history-tidy-'));

const VERSIONS = 24;
const FILES_PER_VERSION = 2048;
const ROLLING_INDEXES = new Set([0, 1, 2, 3]);
const EIGHT_MIB = 8 * 1024 * 1024;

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
  log('='.repeat(78));
  log(title);
  log('='.repeat(78));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function snap(args, opts = {}) {
  const res = spawnSync(process.execPath, ['--experimental-sqlite', SNAP, ...args], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    timeout: opts.timeout ?? 240000,
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...(opts.env || {}) },
  });
  if (res.error) throw res.error;
  return { code: res.status ?? -1, stdout: res.stdout || '', stderr: res.stderr || '' };
}
function snapJson(args, opts = {}) {
  const r = snap([...args, '--json'], opts);
  if (r.code !== 0 && r.code !== 2) {
    throw new Error(`命令失败(${r.code}): snap ${args.join(' ')}\n${r.stderr}\n${r.stdout.slice(0, 500)}`);
  }
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, json: JSON.parse(r.stdout) };
}
function spawnCollect(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-sqlite', SNAP, ...args], {
      env: { ...process.env, NODE_NO_WARNINGS: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => resolve({ code: -1, signal: null, stdout, stderr: String(err) }));
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
function snapSpawn(args, env = {}) {
  return spawn(process.execPath, ['--experimental-sqlite', SNAP, ...args], {
    env: { ...process.env, NODE_NO_WARNINGS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function waitFor(fn, timeout = 60000, interval = 100) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await wait(interval);
  }
  return false;
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function seededHex(seed, len) {
  let x = (Math.imul(seed + 1, 2654435761) + 0x9e3779b9) >>> 0;
  let s = '';
  while (s.length < len) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    s += x.toString(16).padStart(8, '0');
  }
  return s.slice(0, len);
}

/** 稳定的长相对路径：同一文件序号在所有版本中路径完全一致，长度恰为 160。 */
const DIR_PREFIX =
  'rollout/rolling-build/2026/q4/channel-stable/region-cn-east-1/prod/app-bundle/static/assets/chunks/';
function relFor(j) {
  const h = seededHex(j + 7, 40);
  const stem = `chunk-${j.toString(16).padStart(6, '0')}-${h}`;
  const plain = `${DIR_PREFIX}${stem}.js`;
  if (plain.length === 160) return plain;
  if (plain.length < 160) {
    const extra = 160 - plain.length; // 含一个分隔符 '-' 与 '.js' 之外的填充
    return `${DIR_PREFIX}${stem}-${'p'.repeat(extra - 1)}.js`;
  }
  // 理论上不会走到（当前参数构造为 155）；兜底截断到 160。
  return plain.slice(0, 156) + '.js';
}

function contentFor(versionIndex, j) {
  if (ROLLING_INDEXES.has(j)) {
    return Buffer.from(`ROLLING build=${versionIndex} file=${j} ` + 'R'.repeat(80) + '\n');
  }
  return Buffer.from(`STABLE chunk=${j} ` + 's'.repeat(72) + '\n');
}

/**
 * 生成一个版本源树。返回 expected: Map<rel,{hash,size,mode}>（仅普通文件）。
 */
function writeVersionSource(versionIndex, srcDir) {
  fs.mkdirSync(srcDir, { recursive: true });
  const expected = new Map();
  for (let j = 0; j < FILES_PER_VERSION; j++) {
    const rel = relFor(j);
    const abs = path.join(srcDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const buf = contentFor(versionIndex, j);
    fs.writeFileSync(abs, buf);
    const mode = fs.statSync(abs).mode & 0o777;
    expected.set(rel, { hash: sha256Buf(buf), size: buf.length, mode });
  }
  return expected;
}

function hashTree(dir) {
  const map = new Map();
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(abs, r);
      else if (st.isFile()) map.set(r, sha256Buf(fs.readFileSync(abs)));
    }
  };
  walk(dir, '');
  return map;
}

function walkBytes(p, pred) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const q = path.join(p, e.name);
    if (e.isDirectory()) total += walkBytes(q, pred);
    else {
      const st = fs.statSync(q);
      if (!pred || pred(q)) total += st.size;
    }
  }
  return total;
}

function miB(n) {
  return (n / 1024 / 1024).toFixed(3);
}

// ---------------------------------------------------------------------------
// 夹具：24 个滚动版本
// ---------------------------------------------------------------------------
section(`夹具准备：${VERSIONS} 版 × ${FILES_PER_VERSION} 文件、路径约 160B、相邻改 4 文件`);
log(`  工作目录: ${WORK}`);

const repo = path.join(WORK, 'repo');
const srcRoot = path.join(WORK, 'src');
const restRoot = path.join(WORK, 'rest');
const postRoot = path.join(WORK, 'post');
fs.mkdirSync(restRoot, { recursive: true });
fs.mkdirSync(postRoot, { recursive: true });

const relLengths = [];
for (let j = 0; j < FILES_PER_VERSION; j++) relLengths.push(Buffer.byteLength(relFor(j), 'utf8'));
const avgRel = relLengths.reduce((a, b) => a + b, 0) / relLengths.length;
check('文件路径长度约 160 字节（均值 160，范围 ' + Math.min(...relLengths) + '-' + Math.max(...relLengths) + '）',
  avgRel >= 155 && avgRel <= 165 && Math.min(...relLengths) >= 150, `avg=${avgRel}`);

// 校验相邻版本差异恰好 4 个文件
const expectedByVersion = [];
{
  const e1 = new Map();
  for (let j = 0; j < FILES_PER_VERSION; j++) {
    const rel = relFor(j);
    e1.set(rel, sha256Buf(contentFor(1, j)));
  }
  let adjacentOk = true;
  const diffCounts = [];
  for (let i = 1; i <= VERSIONS; i++) {
    const cur = new Map();
    for (let j = 0; j < FILES_PER_VERSION; j++) {
      const rel = relFor(j);
      cur.set(rel, sha256Buf(contentFor(i, j)));
    }
    expectedByVersion[i] = cur;
    if (i > 1) {
      let changed = 0;
      for (const [rel, h] of cur) if (e1.get(rel) !== h) changed += 1;
      diffCounts.push(changed);
      if (changed !== ROLLING_INDEXES.size) adjacentOk = false;
    }
    e1.clear();
    for (const [k, v] of cur) e1.set(k, v);
  }
  check('相邻版本只改 4 个文件（各相邻对差异数: ' + [...new Set(diffCounts)].join(',') + '）', adjacentOk);
}

const init = snap(['init', repo]);
check('init 仓库成功', init.code === 0 && fs.existsSync(path.join(repo, 'meta.db')), init.stderr);

const receipts = [];
const tSetup0 = Date.now();
for (let i = 1; i <= VERSIONS; i++) {
  const v = `roll-v${String(i).padStart(2, '0')}`;
  const srcDir = path.join(srcRoot, v);
  const expected = writeVersionSource(i, srcDir);
  expectedByVersion[i] = expected; // 覆盖为带 mode/size 的完整期望

  const arch = snapJson(['archive', repo, srcDir, v]);
  check(`[${v}] 归档回执成功（2048 个普通文件）`,
    arch.code === 0 && arch.json.ok === true && arch.json.blobCount === FILES_PER_VERSION,
    JSON.stringify(arch.json).slice(0, 300) + arch.stderr);

  const restDir = path.join(restRoot, v);
  const rr = snap(['restore', repo, v, restDir, '--json']);
  let progress = null;
  try {
    progress = JSON.parse(rr.stdout).progress;
  } catch {
    /* 下面统一断言 */
  }
  check(`[${v}] 曾完整恢复（退出码 0、全部交付、无损坏）`,
    rr.code === 0 && progress && progress.task?.state === 'complete' &&
      progress.corrupt === 0 && progress.delivered === progress.total &&
      progress.files.filter((f) => f.type === 'file' && f.status === 'delivered').length === FILES_PER_VERSION,
    `code=${rr.code} state=${progress?.task?.state} ${rr.stderr.slice(0, 200)}`);

  const rm = snapJson(['remove', repo, v]);
  check(`[${v}] 撤版回执成功`, rm.code === 0 && rm.json.ok === true, rm.stderr);

  receipts.push({
    version: v,
    seq: i,
    taskId: progress?.task?.id,
    total: progress?.total,
    delivered: progress?.delivered,
    corrupt: progress?.corrupt,
    state: progress?.task?.state,
    entryCount: arch.json.entryCount,
  });
  if (i % 6 === 0) log(`  ... 已完成 ${i}/${VERSIONS} 版的 归档/完整恢复/撤版（${((Date.now() - tSetup0) / 1000).toFixed(0)}s）`);
}
log(`  夹具准备耗时 ${((Date.now() - tSetup0) / 1000).toFixed(1)}s`);

const statsAfterSetup = snapJson(['stats', repo]).json.stats;
check('24 个版本均为 removed', statsAfterSetup.versions.removed === VERSIONS, JSON.stringify(statsAfterSetup.versions));
check('跨版去重后 blob 数 = 2044 稳定 + 24×4 滚动 = 2140', statsAfterSetup.blobCount === 2140, `实际 ${statsAfterSetup.blobCount}`);
const metaBefore = fs.statSync(path.join(repo, 'meta.db')).size;
check(`整理前 meta.db 体积巨大（${miB(metaBefore)} MiB > 20 MiB，历史清单/记录膨胀）`, metaBefore > 20 * 1024 * 1024);

// ---------------------------------------------------------------------------
// 整理窗口并发 + 精确强停
// ---------------------------------------------------------------------------
section('整理进行中并发（新归档复用待回收正文 / 撤版 / 任务续跑）与窗口内 SIGKILL');

const blockFlag = path.join(WORK, 'tidy-manifest.block');
fs.writeFileSync(blockFlag, 'block');
const tidyHooks = JSON.stringify([{ event: 'tidy:manifest-published', blockFile: blockFlag }]);

const gcChild = snapSpawn(['gc', repo, '--json'], { SNAP_HOOKS: tidyHooks });
let gcStdout = '';
let gcStderr = '';
gcChild.stdout.on('data', (d) => (gcStdout += d));
gcChild.stderr.on('data', (d) => (gcStderr += d));

const reachedWindow = await waitFor(() => {
  try {
    const r = snapJson(['history', repo]);
    const h = r.json.history;
    return h.length === VERSIONS && h.every((x) => x.compacted === 1);
  } catch {
    return false;
  }
}, 60000, 150);
check('gc 在"压缩历史已登记可读、收尾未完成"点暂停（24 版均 compacted）', reachedWindow);
check('强停前整理锁文件已创建', fs.existsSync(path.join(repo, 'tmp', 'tidy.lock')));

// 并发 1：新归档，正文与 roll-v24 完全相同——正是本轮撤版历史下"原可回收"的内容。
const srcNew = path.join(WORK, 'src-new-reuse');
const expectedNew = writeVersionSource(VERSIONS, srcNew);
const tConc0 = Date.now();
const archiveNewPromise = spawnCollect(['archive', repo, srcNew, 'new-reuse-01', '--json']);

// 等新归档先完成（它是后续撤版的对象），再与撤版/续跑一起制造并发
const archiveNew = await archiveNewPromise;
check('整理期间新归档（复用本轮原可回收正文）成功返回（退出码 0）',
  archiveNew.code === 0, `code=${archiveNew.code} signal=${archiveNew.signal} stderr=${archiveNew.stderr.slice(0, 300)}`);
let newReceipt = null;
try {
  newReceipt = JSON.parse(archiveNew.stdout);
  check('新归档回执条目数=2048 文件', newReceipt.ok === true && newReceipt.blobCount === FILES_PER_VERSION, archiveNew.stdout.slice(0, 300));
} catch {
  check('新归档输出为合法 JSON 回执', false, archiveNew.stdout.slice(0, 300));
}
check('新归档在整理结束前返回（gc 仍存活）', gcChild.exitCode === null && gcChild.signalCode === null);

// 并发 2/3/4：撤掉刚归档的新版本 + 续跑 3 个已有完整恢复任务
const concurrent = await Promise.all([
  spawnCollect(['remove', repo, 'new-reuse-01', '--json']),
  spawnCollect(['resume', repo, String(receipts[0].taskId), '--json']),
  spawnCollect(['resume', repo, String(receipts[11].taskId), '--json']),
  spawnCollect(['resume', repo, String(receipts[23].taskId), '--json']),
]);
const [rmNew, resume1, resume12, resume24] = concurrent;
check('整理期间并发撤版 new-reuse-01 成功', rmNew.code === 0, rmNew.stderr.slice(0, 300));
for (const [label, r, rcpt] of [
  ['roll-v01', resume1, receipts[0]],
  ['roll-v12', resume12, receipts[11]],
  ['roll-v24', resume24, receipts[23]],
]) {
  let ok = r.code === 0;
  let detail = `code=${r.code} ${r.stderr.slice(0, 200)}`;
  try {
    const p = JSON.parse(r.stdout).progress;
    ok = ok && p.task?.state === 'complete' && p.delivered === rcpt.delivered && p.corrupt === 0;
    detail += ` progress=${p.delivered}/${p.total} state=${p.task?.state}`;
  } catch {
    /* keep detail */
  }
  check(`整理期间已有任务续跑成功且进度与回执一致（${label}）`, ok, detail);
}
check('全部并发命令在整理结束前返回（总耗时 ' + ((Date.now() - tConc0) / 1000).toFixed(1) + 's，gc 仍阻塞）',
  gcChild.exitCode === null);

// 精确强停：窗口内 SIGKILL 整理进程
gcChild.kill('SIGKILL');
const killInfo = await new Promise((resolve) => gcChild.on('exit', (code, signal) => resolve({ code, signal })));
check('整理进程被 SIGKILL 强停', killInfo.signal === 'SIGKILL' || killInfo.code === null, JSON.stringify(killInfo));
await wait(300);
check('强停后残留 tidy.lock（待重跑识别回收）', fs.existsSync(path.join(repo, 'tmp', 'tidy.lock')));
void gcStdout;
void gcStderr;

// ---------------------------------------------------------------------------
// 重开仓库：历史全量可查、回执归档可完整恢复、状态/进度一致
// ---------------------------------------------------------------------------
section('强停后重开：按原编号查全历史 / 回执归档完整恢复 / 撤版与交付进度一致');

const hist = snapJson(['history', repo]).json.history;
// 并发阶段还归档并撤了 new-reuse-01，因此全量历史为 25 行；验收的"原编号全历史"
// 指夹具的 24 个滚动版本，它们按 versions.id 顺序就是 roll-v01..roll-v24。
const rollNames = receipts.map((r) => r.version);
const rollHist = hist.filter((h) => rollNames.includes(h.version));
check('history 可查全部 24 个原编号版本（另有并发新增版本）',
  Array.isArray(hist) && rollHist.length === VERSIONS, `history=${hist.length} roll=${rollHist.length}`);
check('按原编号（入库顺序）为 roll-v01..roll-v24',
  rollHist.map((h) => h.version).join(',') === rollNames.join(','),
  rollHist.map((h) => h.version).join(','));
check('24 版状态均为 removed 且历史已压缩可读',
  rollHist.every((h) => h.status === 'removed' && h.compacted === 1), JSON.stringify(rollHist.slice(0, 3)));
check('每版 history 计数 2048 个普通文件', rollHist.every((h) => Number(h.fileCount) === FILES_PER_VERSION),
  JSON.stringify(rollHist.map((h) => h.fileCount)));
const histText = snap(['history', repo]).stdout;
check('人类可读 history 列出全部原编号版本', receipts.every((r) => histText.includes(r.version)));
const listText = snap(['list', repo]).stdout;
check('list 仍隐藏全部撤版版本（含并发归档后又撤的 new-reuse-01）',
  !receipts.some((r) => listText.includes(r.version)) && !listText.includes('new-reuse-01'));

// 逐版比对紧凑 segment 中的清单与归档时源树（路径/哈希/大小/权限）
let manifestFidelity = true;
const manifestDetails = [];
for (const rcpt of receipts) {
  const f = snapJson(['files', repo, rcpt.version]);
  const entries = f.json.entries;
  const filesOnly = entries.filter((e) => e.type === 'file');
  const expected = expectedByVersion[rcpt.seq];
  let ok = f.json.compacted === true && filesOnly.length === FILES_PER_VERSION;
  const got = new Map(filesOnly.map((e) => [e.rel, e]));
  if (got.size !== expected.size) ok = false;
  for (const [rel, exp] of expected) {
    const g = got.get(rel);
    if (!g || g.hash !== exp.hash || Number(g.size) !== exp.size || Number(g.mode) !== exp.mode) {
      ok = false;
      manifestDetails.push(`${rcpt.version}:${rel}`);
      break;
    }
  }
  if (!ok) manifestFidelity = false;
}
check('24 版紧凑历史清单与归档源树逐条目一致（rel/sha256/size/mode）',
  manifestFidelity, manifestDetails.slice(0, 5).join(' '));

// 交付进度与 setup 回执一致（此时记录段尚未发布，任务明细仍在主表）
let receiptConsistency = true;
const receiptDetails = [];
const tasksNow = snapJson(['tasks', repo]).json.tasks;
for (const rcpt of receipts) {
  const t = snapJson(['task', repo, String(rcpt.taskId)]);
  const p = t.json.progress;
  const row = tasksNow.find((x) => Number(x.id) === Number(rcpt.taskId));
  const fileDelivered = p.files.filter((f) => f.type === 'file' && f.status === 'delivered').length;
  const ok =
    p.task.state === rcpt.state &&
    p.delivered === rcpt.delivered &&
    p.total === rcpt.total &&
    p.corrupt === 0 &&
    fileDelivered === FILES_PER_VERSION &&
    row && Number(row.delivered) === Number(rcpt.delivered) && row.state === 'complete';
  if (!ok) {
    receiptConsistency = false;
    receiptDetails.push(`${rcpt.version}: got ${p.task.state}/${p.delivered}/${p.total}`);
  }
}
check('24 个恢复任务的撤版/交付进度与归档恢复回执完全一致', receiptConsistency, receiptDetails.slice(0, 5).join(' | '));

// 原始恢复目标目录中的已交付产物仍与源树逐字节一致
let originalTreesOk = true;
const treeDetails = [];
for (const rcpt of receipts) {
  const srcMap = hashTree(path.join(srcRoot, rcpt.version));
  const dstMap = hashTree(path.join(restRoot, rcpt.version));
  let mismatch = 0;
  for (const [rel, h] of srcMap) if (dstMap.get(rel) !== h) mismatch += 1;
  if (mismatch !== 0 || dstMap.size !== srcMap.size) {
    originalTreesOk = false;
    treeDetails.push(`${rcpt.version}: mismatch=${mismatch} sizes=${dstMap.size}/${srcMap.size}`);
  }
}
check('各版回执对应的已交付目录仍完整（24 棵树逐文件哈希一致）', originalTreesOk, treeDetails.slice(0, 3).join(' | '));

// 从"整理后的紧凑历史"直接全新恢复全部 24 版（强停后 blob 回收尚未发生，内容齐全）
const postRestoreDetails = [];
let postRestoreOk = true;
for (const rcpt of receipts) {
  const dst = path.join(postRoot, rcpt.version);
  fs.rmSync(dst, { recursive: true, force: true });
  const r = snap(['history-restore', repo, rcpt.version, dst, '--json'], { timeout: 180000 });
  let j = null;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    /* */
  }
  const srcMap = hashTree(path.join(srcRoot, rcpt.version));
  const dstMap = hashTree(dst);
  let mismatch = 0;
  for (const [rel, h] of srcMap) if (dstMap.get(rel) !== h) mismatch += 1;
  const ok = r.code === 0 && j && j.corrupt === 0 && j.delivered === j.total &&
    mismatch === 0 && dstMap.size === srcMap.size;
  if (!ok) {
    postRestoreOk = false;
    postRestoreDetails.push(`${rcpt.version}: rc=${r.code} corrupt=${j?.corrupt} mismatch=${mismatch} ${r.stderr.slice(0, 120)}`);
  }
}
check('强停重开后，24 个已回执归档均可凭紧凑历史完整恢复（全新目录、逐字节一致）',
  postRestoreOk, postRestoreDetails.slice(0, 5).join(' | '));

// 并发新归档的回执同样可完整恢复（复用的旧正文未被破坏）
{
  const dst = path.join(postRoot, 'new-reuse-01');
  fs.rmSync(dst, { recursive: true, force: true });
  const r = snap(['history-restore', repo, 'new-reuse-01', dst, '--json']);
  const srcMap = hashTree(srcNew);
  const dstMap = hashTree(dst);
  let mismatch = 0;
  for (const [rel, h] of srcMap) if (dstMap.get(rel) !== h) mismatch += 1;
  check('并发新归档（复用待回收正文）的回执可完整恢复且与源树一致',
    r.code === 0 && JSON.parse(r.stdout).corrupt === 0 && mismatch === 0 && dstMap.size === srcMap.size,
    `rc=${r.code} mismatch=${mismatch} ${r.stderr.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// 重跑回收：续完整理 + 内容回收 + 收缩；随后测量 8 MiB 预算
// ---------------------------------------------------------------------------
section('重跑回收：幂等续完、释放无引用内容、元数据/日志/残留 ≤ 8 MiB');

const rerun = snapJson(['gc', repo], { timeout: 300000 });
const t = rerun.json.tidy;
check('重跑 gc 退出码 0', rerun.code === 0, rerun.stderr.slice(0, 300));
check('重跑识别并回收了强停遗留的 tidy.lock', t.lockReclaimed === true, JSON.stringify(t));
check('重跑续删强停前未删的 24 版清单明细（98,472 行量级）',
  t.deletedFileRows >= VERSIONS * FILES_PER_VERSION, `deletedFileRows=${t.deletedFileRows}`);
check('重跑完成 24 个恢复记录段压缩并删除明细',
  t.compactedTasks === VERSIONS && t.recordSegmentsPublished === 1 &&
    t.deletedRecordRows >= VERSIONS * FILES_PER_VERSION,
  JSON.stringify({ ct: t.compactedTasks, rp: t.recordSegmentsPublished, dr: t.deletedRecordRows }));
check('重跑后 VACUUM 收缩成功', t.vacuumed === true);
check('本轮 blob 回收释放全部 2140 个无引用内容块（24 撤版+并发撤版均无引用）',
  rerun.json.deletedBlobs === 2140 && rerun.json.keptBlobs === 0,
  `deleted=${rerun.json.deletedBlobs} kept=${rerun.json.keptBlobs} scanned=${rerun.json.scannedBlobs}`);

// 重跑后的最终可读性
const histFinalAll = snapJson(['history', repo]).json.history;
const histFinal = histFinalAll.filter((h) => rollNames.includes(h.version));
check('重跑后仍可按原编号查全 24 版历史',
  histFinal.length === VERSIONS && histFinal.every((h) => h.compacted === 1) &&
    histFinal.map((h) => h.version).join(',') === rollNames.join(','),
  `rows=${histFinalAll.length}`);
const filesFinal = snapJson(['files', repo, 'roll-v24']);
check('重跑后 files 仍从紧凑段读出 2048 文件清单',
  filesFinal.json.compacted === true && filesFinal.json.entries.filter((e) => e.type === 'file').length === FILES_PER_VERSION);
const taskFinal = snapJson(['task', repo, String(receipts[23].taskId)]);
check(`重跑后 task 从记录段重建交付进度（${receipts[23].total} 条目全部 delivered）`,
  taskFinal.json.progress.task.state === 'complete' &&
    taskFinal.json.progress.delivered === receipts[23].delivered &&
    taskFinal.json.progress.corrupt === 0);
check('tidy.lock 已在正常收尾时删除', !fs.existsSync(path.join(repo, 'tmp', 'tidy.lock')));

// 确保没有遗留的 snap 子进程（所有命令均已退出）
await wait(200);

const metaBytes = ['meta.db', 'meta.db-wal', 'meta.db-shm'].reduce((sum, n) => {
  try {
    return sum + fs.statSync(path.join(repo, n)).size;
  } catch {
    return sum;
  }
}, 0);
const logBytes = walkBytes(repo, (q) => q.endsWith('.log'));
const tmpBytes = walkBytes(path.join(repo, 'tmp'));
const segTmpBytes = walkBytes(path.join(repo, 'history'), (q) => q.includes('.tmp') || q.endsWith('.tmp'));
const segmentBytes = walkBytes(path.join(repo, 'history'), (q) => q.endsWith('.br'));
const blobsBytes = walkBytes(path.join(repo, 'blobs'));
const wholeBytes = walkBytes(repo);
const nonBlobBytes = wholeBytes - blobsBytes;
const categoryTotal = metaBytes + logBytes + tmpBytes + segTmpBytes;
const categoryWithSegments = categoryTotal + segmentBytes;

log('');
log('  空间核算（仓库: ' + repo + '）');
log(`    meta.db(+wal+shm) = ${metaBytes} B (${miB(metaBytes)} MiB)`);
log(`    日志 *.log        = ${logBytes} B`);
log(`    tmp/ 整理残留     = ${tmpBytes} B`);
log(`    history 临时段   = ${segTmpBytes} B`);
log(`    正式紧凑段 .br    = ${segmentBytes} B (${miB(segmentBytes)} MiB)`);
log(`    blobs/ 内容逻辑量 = ${blobsBytes} B（不计入验收口径）`);
log(`    口径A 元数据+日志+残留 = ${categoryTotal} B (${miB(categoryTotal)} MiB) / 8 MiB`);
log(`    口径B 再加紧凑历史段   = ${categoryWithSegments} B (${miB(categoryWithSegments)} MiB) / 8 MiB`);
log(`    口径C 除 blobs 外全部  = ${nonBlobBytes} B (${miB(nonBlobBytes)} MiB) / 8 MiB`);
check('口径A：仓库元数据+日志+整理残留 ≤ 8 MiB', categoryTotal <= EIGHT_MIB, `${miB(categoryTotal)} MiB`);
check('口径B：含正式紧凑历史段合计 ≤ 8 MiB', categoryWithSegments <= EIGHT_MIB, `${miB(categoryWithSegments)} MiB`);
check('口径C：除 blobs 内容外仓库全部文件 ≤ 8 MiB（最强解释）', nonBlobBytes <= EIGHT_MIB, `${miB(nonBlobBytes)} MiB`);
check('无 WAL 异常膨胀（wal ≤ 1 MiB）', (() => { try { return fs.statSync(path.join(repo, 'meta.db-wal')).size <= 1024 * 1024; } catch { return true; } })());

// ---------------------------------------------------------------------------
// 小规模确定性并发：gc 正常收尾与新归档复用待回收正文
// ---------------------------------------------------------------------------
section('附加：gc 在 blob 回收点阻塞时并发 新归档(复用正文)/撤版/续跑，gc 正常收尾');

const raceRepo = path.join(WORK, 'repo-race');
snap(['init', raceRepo]);
const raceOldSrc = path.join(WORK, 'race-old');
const raceCurSrc = path.join(WORK, 'race-cur');
const raceNewSrc = path.join(WORK, 'race-new');
{
  const files = new Map();
  for (let j = 0; j < 8; j++) files.set(`assets/old-${j}-${seededHex(j, 16)}.txt`, `old-body-${j}-` + 'o'.repeat(40));
  writeMapTree(raceOldSrc, files);
  writeMapTree(raceNewSrc, files); // 与 old-a 完全相同的正文（复用本轮可回收内容）
  const cur = new Map();
  for (let j = 0; j < 3; j++) cur.set(`cur/current-${j}.txt`, `current-body-${j}-` + 'c'.repeat(40));
  writeMapTree(raceCurSrc, cur);
}
function writeMapTree(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of files) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

const aOld = snapJson(['archive', raceRepo, raceOldSrc, 'old-a']);
check('race: 归档 old-a', aOld.code === 0, aOld.stderr);
const rOld = snap(['restore', raceRepo, 'old-a', path.join(WORK, 'race-rest-old'), '--json']);
check('race: old-a 完整恢复', rOld.code === 0, rOld.stderr);
const oldTaskId = JSON.parse(rOld.stdout).progress.task.id;
snapJson(['remove', raceRepo, 'old-a']);
const aCur = snapJson(['archive', raceRepo, raceCurSrc, 'live-cur']);
check('race: 归档 live-cur（并发撤版对象）', aCur.code === 0, aCur.stderr);

const raceFlag = path.join(WORK, 'race-gc.block');
fs.writeFileSync(raceFlag, 'block');
const raceGc = snapSpawn(['gc', raceRepo, '--json'], {
  SNAP_HOOKS: JSON.stringify([{ event: 'gc:start', blockFile: raceFlag }]),
});
let raceGcOut = '';
raceGc.stdout.on('data', (d) => (raceGcOut += d));
raceGc.stderr.on('data', (d) => (raceGcOut += d));
const raceWindow = await waitFor(() => {
  try {
    const h = snapJson(['history', raceRepo]).json.history;
    return h.some((x) => x.version === 'old-a' && x.compacted === 1);
  } catch {
    return false;
  }
}, 30000, 100);
check('race: gc 已完成整理并阻塞在 blob 回收起点', raceWindow);
await wait(300);

const raceConcurrent = await Promise.all([
  spawnCollect(['archive', raceRepo, raceNewSrc, 'new-live', '--json']),
  spawnCollect(['remove', raceRepo, 'live-cur', '--json']),
  spawnCollect(['resume', raceRepo, String(oldTaskId), '--json']),
]);
const [raceArch, raceRm, raceResume] = raceConcurrent;
check('race: 并发新归档复用待回收正文成功', raceArch.code === 0, raceArch.stderr.slice(0, 300));
check('race: 并发撤版 live-cur 成功', raceRm.code === 0, raceRm.stderr.slice(0, 200));
let raceResumeOk = raceResume.code === 0;
try {
  const p = JSON.parse(raceResume.stdout).progress;
  raceResumeOk = raceResumeOk && p.task?.state === 'complete' && p.corrupt === 0 && p.delivered === p.total && p.total > 0;
} catch {
  /* */
}
check('race: 并发续跑已整理的 old-a 任务成功且进度完整', raceResumeOk, raceResume.stderr.slice(0, 200));

fs.rmSync(raceFlag, { force: true });
const raceGcExit = await new Promise((res) => raceGc.on('exit', (code, signal) => res({ code, signal })));
check('race: 解除阻塞后 gc 正常收尾退出 0', raceGcExit.code === 0, `exit=${JSON.stringify(raceGcExit)} out=${raceGcOut.slice(-300)}`);
const raceGcJson = JSON.parse(raceGcOut);
check('race: gc 仅释放 live-cur 的 3 个独有块，old-a 正文因新归档引用而保留',
  raceGcJson.deletedBlobs === 3 && raceGcJson.keptBlobs === 8,
  `deleted=${raceGcJson.deletedBlobs} kept=${raceGcJson.keptBlobs}`);
{
  const dst = path.join(WORK, 'race-rest-new');
  fs.rmSync(dst, { recursive: true, force: true });
  const rr = snap(['restore', raceRepo, 'new-live', dst]);
  const srcMap = hashTree(raceNewSrc);
  const dstMap = hashTree(dst);
  let mismatch = 0;
  for (const [rel, h] of srcMap) if (dstMap.get(rel) !== h) mismatch += 1;
  check('race: gc 收尾后并发新归档 new-live 仍可完整恢复（复用正文未被误删）',
    rr.code === 0 && mismatch === 0 && dstMap.size === srcMap.size,
    `rc=${rr.code} mismatch=${mismatch} ${rr.stderr.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
section('验收汇总');
log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed > 0) {
  for (const f of failures) log(`  - ${f}`);
  process.exitCode = 1;
} else {
  log('全部验收断言通过：24 版历史整理、并发安全、强停续跑、回执一致性与 8 MiB 预算均满足。');
}
log(`夹具目录（可手动检查）: ${WORK}`);
log('='.repeat(78));
