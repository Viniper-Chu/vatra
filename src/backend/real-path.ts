import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** 展开 `~` / `~/…` 为当前用户主目录；其它输入原样返回。 */
export function expandHomePath(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

/**
 * 目标路径的真实位置：解析最近的已存在祖先（跟随符号链接），未存在部分按原样拼接。
 * 悬空符号链接（目标尚不存在）按其指向继续解析——写入它会在指向处创建文件，必须按指向判定归属。
 */
export function realpathOfClosestExisting(targetAbs: string): string {
  let cursor = resolve(targetAbs);
  const missingTail: string[] = [];
  for (let hops = 0; hops < 64; hops++) {
    try {
      const real = realpathSync(cursor);
      return missingTail.length ? join(real, ...missingTail) : real;
    } catch {
      let isLink = false;
      try {
        isLink = lstatSync(cursor).isSymbolicLink();
      } catch {
        // 不存在：向上一级继续
      }
      if (isLink) {
        cursor = resolve(dirname(cursor), readlinkSync(cursor));
        continue;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      missingTail.unshift(basename(cursor));
      cursor = parent;
    }
  }
  return missingTail.length ? join(cursor, ...missingTail) : cursor;
}

/** 按真实路径判定 relPath 是否落在 rootAbs 之内（含符号链接与悬空链接），供批量写回 / 还原使用。 */
export function isInsideRealRoot(rootAbs: string, relPath: string): boolean {
  const realRoot = realpathOfClosestExisting(rootAbs);
  const rel = relative(realRoot, realpathOfClosestExisting(resolve(realRoot, relPath)));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
