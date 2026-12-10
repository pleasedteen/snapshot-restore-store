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

一条命令跑完整验证（正常流程 + 并发回收 + 强制退出续跑 + 离线增量备份，约 15~25 秒，远低于 80 秒）：

```bash
npm test             # = node test/run-tests.mjs（核心快照库）
npm run test:backup  # 离线增量备份专项（预算/离线/强杀/灾备重建）
# 或编译+全部验证一把梭：
npm run verify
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

# 离线增量备份（备份盘可以长期离线，重连后一条命令补齐）
node $SNAP backup baseline ./repo /mnt/backup-disk     # 7. 首次建立基线
node $SNAP backup sync     ./repo /mnt/backup-disk     # 8. 增量补备（可反复、可续跑）
node $SNAP backup status   ./repo /mnt/backup-disk     # 9. 查看基线水位与待补备积压
# 原库丢失后，仅凭备份盘按回执重建当时的可见版本：
node $SNAP backup rebuild /mnt/backup-disk ./new-repo [receipt]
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
| `gc <repo>` | 按元数据引用关系回收内容 |
| `stats <repo>` | 仓库统计（版本数、blob 数、活动恢复、暂存引用、待补备积压） |
| `backup baseline <repo> <backupDir>` | 在备份盘建立基线（全量版本清单 + 全部 blob） |
| `backup sync <repo> <backupDir>` | 离线增量补备：传归档/撤版事件与缺失 blob，原子、幂等、可续跑 |
| `backup status <repo> <backupDir>` | 备份盘在线状态、基线水位、已覆盖回执、待补备事件/内容块 |
| `backup rebuild <backupDir> <newRepoDir> [receipt]` | 灾备重建：仅用备份盘按回执重建当时可见版本（不依赖原库） |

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
4. 备份基线已建立时，**尚未补备到备份盘的归档内容**（`backup_pending_blobs`，
   含基线本已包含、但仍被未同步归档事件引用的 blob）

因此：撤版后**已交付且没有其他引用的内容，在下一轮 `gc` 即释放**——
即使同一恢复仍因损坏文件而未完成（`corrupt` 行不保留内容引用）；
但只要内容还没安全到达备份盘，离线窗口内的 `gc` 会保留它。

### 6. 归档/恢复与回收重叠时的安全性

- 所有写操作走 SQLite `BEGIN IMMEDIATE`，写者串行化，元数据不会撕裂
- 归档"**先硬链接 blob 再登记暂存引用**"：若 GC 在登记前判定无引用，物理 inode
  仍被归档侧硬链接持有，GC 的 `unlink` 不丢内容，归档侧后续可重建链接
- 恢复中正在读取的 blob 即便被 `unlink`，Linux 上已打开的文件描述符仍读到完整 inode
- 测试夹具通过 `SNAP_HOOKS`（环境变量，见 `src/hooks.ts`）把归档/恢复精确暂停在
  文件内容读写阶段，再并发执行 GC 验证上述规则

### 7. 离线增量备份与灾备重建

#### 7.1 主库操作与备份盘完全解耦

归档/撤版在**让操作生效的同一个 SQLite 事务**里，向本地 `backup_journal` 追加一条
事件（单调递增的 `seq` 即返回给用户的**成功回执**），并把归档引用的 blob 登记到
`backup_pending_blobs`。整个过程不触碰备份盘，因此：

- 备份盘离线/被卸载/不可写时，归档、撤版、回收照常成功，另一个进程查旧视图也不阻塞；
  事件只在主库累积，`backup status` 能看到待补备积压。
- 备份盘重新可用后，`backup sync` 把积压事件按序补齐。备份盘不可用时 `sync`
  明确报错退出，不影响主库任何数据。

#### 7.2 增量去重与传输预算

备份盘是**纯文件**（无 SQLite 依赖）：一份基线清单 + 一串事件文件 + 一棵与主库同构的
内容寻址 blob 树（`blobs/xx/yyyy…`）。`sync` 传 blob 前先按 sha256 判断备份盘是否
已有，已存在（基线带过或此前补过）就**零字节跳过**；只传真正新增的内容，外加很小的
事件/状态 JSON。

例如：基线有 8 个 2 MiB 文件；之后归档一版复用这 8 个文件、只新增 256 KiB 正文，再撤版。
补备传到备份盘的总量约 258 KiB（256 KiB 正文 + 两份事件 JSON），**远低于 1 MiB**。

#### 7.3 强杀续跑与崩溃一致性

`sync` 对每个事件按固定顺序处理，且每一步都幂等：

1. 先复制缺失 blob（内容寻址，已存在即跳过）；
2. 事件文件写到同目录临时文件再原子 `rename`；
3. `state.json` 原子替换推进 `lastSeq`；
4. 主库短事务标记事件 `synced`，并清理不再被任何未同步事件引用的 pending 记录。

进程在任意一步被 SIGKILL，重开仓库重跑 `sync` 都会从备份盘 `state.json` 的水位继续，
已传内容不重复、半截临时文件不生效，最终收敛到一致状态。

#### 7.4 离线窗口的内容保底

未补备内容是 GC 的第四类引用（见上节）。即使版本已撤、恢复引用全部消失，只要相关归档
事件还没同步到备份盘，`gc` 就不会物理释放这些 blob——保证备份盘重连后总能补齐，
不会出现"事件到了、内容没了"。从未建立备份基线的仓库不受此约束，GC 行为与原来一致。

#### 7.5 仅凭备份盘按回执灾备重建

原库丢失后，`backup rebuild <backupDir> <newRepoDir> [receipt]` **只读备份盘**：
先载入基线清单建立版本状态，再按 `seq` 顺序重放事件文件，直到目标回执（缺省重放到
备份盘最新位置），在空目录初始化全新快照库并从备份盘 blob 树复制内容。重建出的库
可用普通 `snap restore` 恢复任一当时可见版本的**原始内容**（结构/内容/符号链接/
权限/空目录原样）。撤版回执重放后对应版本正确隐藏，越界/过早的回执会被拒绝。

---

## 四、仓库目录结构

```
<repo>/
├── meta.db / meta.db-wal / meta.db-shm   # SQLite 元数据
├── SNAPSHOT_REPO                         # 仓库标记文件
├── blobs/
│   └── 3a/7f…（64位 sha256 分桶存储）      # 内容寻址，全仓库去重
└── tmp/                                  # 交付临时文件目录
```

主要表：`versions`（版本及状态）、`files`（版本清单）、`blobs`（内容块与引用计数）、
`archive_staging`（归档暂存引用）、`restore_tasks` / `restore_files`（恢复任务与逐文件状态）、
`backup_journal`（归档/撤版备份事件流水，`seq` 即回执）、
`backup_pending_blobs`（未补备内容，GC 第四类引用）、`backup_state`（基线水位）。

备份盘目录（纯文件，可离线挂载/搬运）：

```
<backupDir>/
├── SNAPSHOT_BACKUP                # 备份盘标记
├── baseline.json                  # 基线时刻全部版本（含已撤下）清单与水位
├── state.json                     # 已完整落盘的最大事件序号 lastSeq（原子替换）
├── events/
│   └── 000000000002.json …        # 基线之后的归档/撤版事件（12 位序号，字典序即时间序）
└── blobs/
    └── 3a/7f…                     # 基线 + 补备共享的内容寻址 blob 树（去重，幂等）
```

---

## 五、测试夹具说明

`test/run-tests.mjs` 是零依赖的黑盒 E2E 运行器，全部通过子进程调用真实 CLI，覆盖：

- **场景 A 正常流程**：原子可见性、同版/跨版去重、原样恢复（结构/内容/符号链接/权限/空目录）、
  blob 篡改后的损坏隔离与修复续跑、撤版语义、回收引用规则
- **场景 B 并发回收**：归档暂停在内容读写阶段时 GC（暂存引用保留）、
  恢复暂停在文件读写阶段时 GC（pending 引用保留），两端最终都成功
- **场景 C 强制退出**：恢复中 `SIGKILL`，重开仓库续跑且只处理未确认文件；
  撤版后接续已开始的恢复；取消恢复后下一轮 GC 释放未交付内容

`test/run-backup-tests.mjs` 是离线增量备份专项黑盒 E2E（同样零依赖、纯子进程），覆盖：

- **场景 D 增量预算**：8 个 2 MiB 文件建基线；归档一版复用这 8 个并新增 256 KiB 正文再撤版，
  断言补备传输总量 ≤ 1 MiB、重复补备零传输
- **场景 E 离线可用**：备份盘不可写（模拟离线）期间归档/撤版/回收全部成功、另一进程并发
  查旧视图不被阻塞、GC 保底不删未补备内容；重连后补齐，再回收才释放
- **场景 F 强杀续跑**：`backup sync` 中途 `SIGKILL`，重开自动幂等补齐、不重复传输
- **场景 G 灾备重建**：删除原库后仅凭备份盘按归档/撤版回执重建当时可见版本，并用普通
  `restore` 逐字节恢复原始内容（含符号链接/权限/空目录）

测试在系统临时目录创建夹具，结束时打印夹具路径便于手动检查。
