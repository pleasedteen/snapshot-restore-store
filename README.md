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
| `gc <repo>` | 按元数据引用关系回收内容 |
| `stats <repo>` | 仓库统计（版本数、blob 数、活动恢复、暂存引用） |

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
`archive_staging`（归档暂存引用）、`restore_tasks` / `restore_files`（恢复任务与逐文件状态）。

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
