# 本地构建产物快照库（local-snapshot-store）

给构建团队排障用的**离线、本地**构建产物快照库。可以归档产物目录、查看版本、
按版本恢复到空目录、撤下过期版本，并自动去重与回收存储。

- 语言/运行时：TypeScript + Node.js（要求 Node ≥ 22.5，使用内置实验模块 `node:sqlite`，**零运行时依赖**）
- 持久化：嵌入式 SQLite（元数据，WAL 模式）+ 内容寻址文件存储（blob）
- 入口：`bin/snap.js`（编译后可用）

---

## 一、快速开始

```bash
npm install          # 仅安装 typescript / @types/node 两个开发依赖（耗时另计）
npm run build        # 编译 TypeScript 到 dist/
```

一条命令跑完整验证（正常流程 + 并发回收 + 强制退出续跑，约 10~15 秒，远低于 80 秒）：

```bash
npm test             # = node test/run-tests.mjs
# 或编译+验证一把梭：
npm run verify
```

历史整理的规模验收（24 版 × 2048 文件、强停续跑、8 MiB 预算，约数分钟）：

```bash
npm run test:tidy     # = node test/run-history-tidy.mjs（需先 npm run build）
```

日常使用：

```bash
SNAP=bin/snap.js
node $SNAP init ./repo                                 # 1. 初始化快照仓库
node $SNAP archive ./repo ./build-output build-20261129-01   # 2. 归档产物目录为版本
node $SNAP list ./repo                                 # 3. 查看可见版本
node $SNAP restore ./repo build-20261129-01 ./restore-dir    # 4. 恢复到空目录
node $SNAP remove ./repo build-20261129-01             # 5. 撤下过期版本（列表立即隐藏）
node $SNAP gc ./repo                                   # 6. 回收无引用内容
```

> Node 22 下 `node:sqlite` 是实验模块。直接用 `bin/snap.js` 已内置处理；
> 若用 `node dist/index.js ...` 方式调用，请加 `--experimental-sqlite` 开关。
> 所有命令支持 `--json` 输出，便于脚本处理。

---

## 二、命令一览

| 命令 | 说明 |
| --- | --- |
| `init <repo>` | 初始化空仓库（`meta.db` + `blobs/` + `tmp/`） |
| `archive <repo> <sourceDir> <version>` | 归档目录为版本；**整版事务提交后才出现在列表** |
| `list <repo>` | 列出可见版本（暂存中/已撤下的不显示） |
| `files <repo> <version>` | 查看版本清单（路径、类型、sha256、大小、权限） |
| `restore <repo> <version> <targetDir>` | 恢复到**空目录**；同目标已有活动任务则自动接续 |
| `resume <repo> <taskId>` | 显式接续恢复任务（强制退出后重开仓库用） |
| `task <repo> <taskId>` | 查看恢复进度：已核验交付 / 损坏 / 待处理明细 |
| `tasks <repo>` | 列出全部恢复任务 |
| `cancel <repo> <taskId>` | 取消未完成恢复，释放对未交付文件内容的引用 |
| `remove <repo> <version>` | 撤版：立即隐藏、禁止新恢复；已开始的恢复可继续 |
| `gc <repo>` | 按元数据引用关系回收内容，并**一并整理**撤版历史清单与终态恢复记录（压缩段 + 分块清理 + VACUUM），可中断、可重跑 |
| `history <repo>` | 按原始编号（归档顺序）列出**全部**版本（含已撤下/已整理）与条目/文件计数 |
| `history-restore <repo> <version> <targetDir>` | 直接按完整清单（主表或压缩段）把版本恢复到空目录，逐文件核验，不建恢复任务 |
| `stats <repo>` | 仓库统计（版本数、blob 数、活动恢复、暂存引用、整理段） |

退出码约定：成功 `0`；用法/运行错误 `1`；**恢复存在损坏文件、整版未完成 `2`**。

---

## 三、核心语义与设计

### 1. 整版归档的原子可见性

版本先以 `staging` 状态建出，所有文件内容入库、清单写入、引用计数"转正"、
状态切 `visible` 在**一个 `BEGIN IMMEDIATE` 事务**里完成。归档中途失败或进程被
SIGKILL，版本永远不会出现在 `list` 中。重开仓库时会清理超过 5 分钟的陈旧暂存
（`openRepo` 内），同名版本随后可重新归档。

### 2. 内容去重（同版/跨版本相同内容只存一份）

- 每个普通文件按 **sha256** 内容寻址，存到 `blobs/<前2位>/<其余62位>`
- `blobs.sha256` 全仓库唯一；硬链接入库（跨设备 `EXDEV` 自动回退为拷贝）
- 符号链接存链接目标字符串、空目录存条目，不产生 blob
- 原样恢复：目录结构、文件内容、符号链接（不跟随）、权限位（含可执行位）均保留

### 3. 恢复：逐文件核验、损坏隔离、可续跑

- 每个条目独立处理并**立即落库**（`pending → delivered/corrupt`），交付走
  同目录临时文件 + 原子 `rename`，已确认交付的文件不会出现半截内容
- 交付前重新计算 blob 的 sha256 核验；blob 缺失或哈希不符记 `corrupt` 并写明原因，
  **同版其他完好文件继续交付，任务保持 active（整版未完成，退出码 2）**
- 进程被强制结束后重开仓库，`resume`（或对同目标再次 `restore`）**只处理尚未确认
  交付的条目**；上轮判损的条目在下一次调用时允许重新核验（blob 修复后即可恢复完整）
- `task` 命令输出哪些文件 `[OK]` 已核验交付、哪些 `[CORRUPT]` 损坏、整版是否完整

### 4. 取消恢复

`cancel` 删除任务全部 `pending` 条目（释放内容引用），任务置 `cancelled`；
损坏记录保留用于排障，已交付文件保留在目标目录。

### 5. 撤版与回收的引用规则

`remove` 只把版本标记为 `removed`：列表立即隐藏、不能再发起该版本的新恢复，
已开始的恢复不受影响。**回收完全依据元数据**，blob 仅当不在以下任一引用集合时才释放：

1. 可见版本（`visible`）文件清单引用的内容
2. 进行中的归档：`archive_staging` 暂存引用（即使归档暂停在内容读写阶段）
3. 活动恢复任务中**尚未交付**的文件（`pending`）

因此：撤版后**已交付且没有其他引用的内容，在下一轮 `gc` 即释放**——
即使同一恢复仍因损坏文件而未完成（`corrupt` 行不保留内容引用）。

### 6. 归档/恢复与回收重叠时的安全性

- 所有写操作走 SQLite `BEGIN IMMEDIATE`，写者串行化，元数据不会撕裂
- 归档"**先硬链接 blob 再登记暂存引用**"：若 GC 在登记前判定无引用，物理 inode
  仍被归档侧硬链接持有，GC 的 `unlink` 不丢内容，归档侧后续可重建链接
- 恢复中正在读取的 blob 即便被 `unlink`，Linux 上已打开的文件描述符仍读到完整 inode
- 测试夹具通过 `SNAP_HOOKS`（环境变量，见 `src/hooks.ts`）把归档/恢复精确暂停在
  文件内容读写阶段，再并发执行 GC 验证上述规则

### 7. 历史清单与恢复记录的整理（gc 一并完成）

滚动构建会留下大量撤版版本的完整清单（每版数千条、路径上百字节）和已结束恢复的
逐文件记录；24 版 × 2048 文件、相邻版只改 4 个文件时，两张明细表达 10 万行、
`meta.db` 可膨胀到数十 MiB。`gc` 在内容回收前后（整理在前）执行**历史整理**：

- **压缩段（segment）**：把所有 `removed` 版本的完整 `files` 清单、以及
  `complete/cancelled` 且属于撤版版本的 `restore_files` 记录，序列化为
  brotli+JSON 段文件 `history/segments/<kind>-<id>.br`（相邻版本高度重复时
  压缩率极高），并在 `history_segments` / `history_manifest_versions` /
  `history_record_tasks` 登记校验和与覆盖关系。
- **原子发布、分块删除**：段先写 `.tmp`、fsync、原子 rename，再在一个
  `BEGIN IMMEDIATE` 事务里登记；登记提交后才按每块 400 行分块删除旧明细，
  块间让出事件循环。整理全程不持有长事务，并发的 `archive` / `remove` /
  `resume` 只遇到很短的写锁（`busy_timeout=5s`），都会在整理结束前返回。
- **崩溃可续跑**：任意时刻 SIGKILL 后重开：
  - 段已登记但明细未删完 → 读路径（`files` / `task` / `tasks` / `history`）
    优先读压缩段，旧明细由下一轮 `gc` 对**全部已覆盖对象**继续分块删净；
  - 段未登记（发布事务前被杀）→ 未登记段/`.tmp` 作为残留清理后重建，
    此时旧明细必然还在，不丢数据；
  - 整理锁 `tmp/tidy.lock` 记录属主 pid；属主已死的陈旧锁在重跑时自动回收。
  每轮整理末尾 `wal_checkpoint(TRUNCATE)` + `VACUUM` 收缩 `meta.db`，
  并清理空的 `blobs/xx/` 分桶与临时段。
- **语义不变**：整理只迁移元数据记录，**不新增 blob 引用集合**——撤版版本与
  终态/已交付恢复记录仍按第 5 节规则参与内容回收，既有 `npm test` 的回收断言
  全部保持。整理后的历史通过 `history`（按原编号）、`files`、`task`、`tasks`
  透明可读；`history-restore` 可直接按压缩清单把归档恢复到新空目录（强停窗口内
  blob 回收尚未开始，回执归档可逐字节完整恢复）。
- 规模验收：`npm run test:tidy`（或 `npm run verify:tidy`）以
  24 版 × 2048 文件 / 路径约 160B / 相邻改 4 文件的夹具复现全部并发、强停、
  回执一致性与 **元数据+日志+整理残留 ≤ 8 MiB** 约束。

---

## 四、仓库目录结构

```
<repo>/
├── meta.db / meta.db-wal / meta.db-shm   # SQLite 元数据（整理后 VACUUM 收缩）
├── SNAPSHOT_REPO                         # 仓库标记文件
├── blobs/
│   └── 3a/7f…（64位 sha256 分桶存储）      # 内容寻址，全仓库去重
├── history/
│   └── segments/
│       ├── man-*.br                      # 撤版版本完整清单的 brotli 压缩段
│       └── rec-*.br                      # 终态恢复任务逐文件记录压缩段
└── tmp/                                  # 交付临时文件 / tidy.lock 整理锁
```

主要表：`versions`（版本及状态）、`files`（版本清单）、`blobs`（内容块与引用计数）、
`archive_staging`（归档暂存引用）、`restore_tasks` / `restore_files`（恢复任务与逐文件状态）、
`history_segments` / `history_manifest_versions` / `history_record_tasks`（整理段与覆盖关系）。

---

## 五、测试夹具说明

`test/run-tests.mjs` 是零依赖的黑盒 E2E 运行器，全部通过子进程调用真实 CLI，覆盖：

- **场景 A 正常流程**：原子可见性、同版/跨版去重、原样恢复（结构/内容/符号链接/权限/空目录）、
  blob 篡改后的损坏隔离与修复续跑、撤版语义、回收引用规则
- **场景 B 并发回收**：归档暂停在内容读写阶段时 GC（暂存引用保留）、
  恢复暂停在文件读写阶段时 GC（pending 引用保留），两端最终都成功
- **场景 C 强制退出**：恢复中 `SIGKILL`，重开仓库续跑且只处理未确认文件；
  撤版后接续已开始的恢复；取消恢复后下一轮 GC 释放未交付内容

测试在系统临时目录创建夹具，结束时打印夹具路径便于手动检查。

### 规模验收：历史整理场景（24 版 × 2048 文件）

```bash
npm run test:tidy          # 已编译时直接跑；或 npm run verify:tidy 先编译
```

`test/run-history-tidy.mjs` 是零依赖黑盒验收，复现任务规格的全部硬性条件：

- 24 个滚动版本（每版 2048 个小文件、路径恰约 160 字节、相邻版仅 4 个文件不同），
  逐一完成归档 → 完整恢复（保存 JSON 回执）→ 撤版；
- `gc` 在 `tidy:manifest-published` 钩子处精确停在"压缩历史可读、收尾未完成"窗口，
  期间并发新归档（正文复用本轮本可回收的旧内容）、撤版、3 个已有任务续跑，
  全部在整理结束前返回 0；随后对 `gc` 进程 `SIGKILL`；
- 重开后按原编号查全 24 版历史；24 版紧凑清单与源树逐条目一致；24 个恢复任务的
  交付进度与回执一致；原始交付树与从紧凑历史全新 `history-restore` 的 24 棵树
  均逐字节一致；并发新归档也可完整恢复；
- 重跑 `gc` 幂等续完（回收陈旧锁、删净残留明细、压缩记录段、VACUUM、回收 2140 个
  无引用 blob），所有命令退出后按三种口径核算元数据/日志/残留均 ≤ 8 MiB；
- 另含小规模确定性并发：`gc` 阻塞在 `gc:start` 时并发复用正文归档/撤版/续跑，
  gc 收尾后新归档仍完整恢复。
