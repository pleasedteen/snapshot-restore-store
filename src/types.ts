/**
 * 全局共享类型定义。
 */

/** 归档清单中的单个条目（文件 / 符号链接 / 空目录）。 */
export interface EntryRecord {
  /** 相对仓库根的 POSIX 风格相对路径，例如 "dist/a/b.js"。 */
  rel: string;
  /** 条目类型。 */
  type: 'file' | 'symlink' | 'dir';
  /** file：内容 blob 的 sha256；symlink：链接目标字符串；dir：null。 */
  hash: string | null;
  /** 字节大小，仅 file 有意义。 */
  size: number;
  /** 十进制权限位（如 0644 -> 420）。 */
  mode: number;
}

export type RestoreState = 'active' | 'complete' | 'cancelled';

export interface RestoreFileState {
  id: number;
  task_id: number;
  rel: string;
  type: 'file' | 'symlink' | 'dir';
  hash: string | null;
  size: number;
  mode: number;
  status: 'pending' | 'delivered' | 'corrupt';
  error: string | null;
}

export interface RestoreTaskRow {
  id: number;
  version_id: number;
  target_dir: string;
  state: RestoreState;
  created_at: string;
  updated_at: string;
}

export interface VersionRow {
  id: number;
  version: string;
  status: 'staging' | 'visible' | 'removed';
  created_at: string;
}

export interface BlobRow {
  id: number;
  sha256: string;
  size: number;
  refcount: number;
}

export interface GcReport {
  scannedBlobs: number;
  deletedBlobs: number;
  bytesFreed: number;
  keptBlobs: number;
}

export interface RestoreProgress {
  task: RestoreTaskRow;
  total: number;
  delivered: number;
  pending: number;
  corrupt: number;
  files: RestoreFileState[];
}
