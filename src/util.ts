import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 把任意路径转成相对基准目录的、POSIX 风格的清单路径。
 * 结果保证不会逃出基准目录（不含 ".." 段，不是绝对路径）。
 */
export function toRel(base: string, abs: string): string {
  const rel = path.relative(base, abs);
  const parts = rel.split(path.sep);
  if (parts.includes('..') || path.isAbsolute(rel)) {
    throw new Error(`路径超出归档根目录: ${abs}`);
  }
  return parts.join('/');
}

/** 清单相对路径 -> 目标根下的绝对路径。拒绝任何逃逸目标根的路径。 */
export function safeJoin(root: string, rel: string): string {
  if (rel === '' || path.isAbsolute(rel)) {
    throw new Error(`非法清单路径: ${rel}`);
  }
  const parts = rel.split('/');
  if (parts.includes('..') || parts.includes('.')) {
    throw new Error(`非法清单路径: ${rel}`);
  }
  return path.join(root, ...parts);
}

/** 校验用户提供的版本名，只允许可安全作为标识的字符。 */
export function assertValidVersion(version: string): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(version)) {
    throw new Error(`非法版本名（允许字母数字、点、下划线、连字符，1-128 位）: ${version}`);
  }
}

/** 确保目录存在（递归创建）。 */
export function mkdirp(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** sha256 摘要 -> blob 在仓库中的存储路径 blobs/xx/yyyy... */
export function blobPath(blobRoot: string, sha: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha)) {
    throw new Error(`非法 blob 摘要: ${sha}`);
  }
  return path.join(blobRoot, sha.slice(0, 2), sha.slice(2));
}

/** 读取符号链接目标；非链接返回 null。 */
export function tryReadlink(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

/** 字节数格式化为人类可读字符串。 */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(1)} ${units[i]}`;
}
