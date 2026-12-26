import type { DatabaseSync } from "node:sqlite";

const txDepthMap = new WeakMap<DatabaseSync, number>();

/** 数据库事务的唯一实现：最外层用 BEGIN/COMMIT/ROLLBACK，嵌套调用自动升级为 SAVEPOINT。 */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthMap.get(db) ?? 0;
  const spName = `sp_vatra_${depth}`;
  if (depth === 0) {
    db.exec("BEGIN");
  } else {
    db.exec(`SAVEPOINT ${spName}`);
  }
  txDepthMap.set(db, depth + 1);
  try {
    const result = fn();
    if (depth === 0) {
      db.exec("COMMIT");
    } else {
      db.exec(`RELEASE ${spName}`);
    }
    return result;
  } catch (err) {
    try {
      if (depth === 0) {
        db.exec("ROLLBACK");
      } else {
        db.exec(`ROLLBACK TO ${spName}; RELEASE ${spName}`);
      }
    } catch {
      // SQLite 可能已在语句错误时自动回滚，保留原始异常
    }
    throw err;
  } finally {
    if (depth === 0) {
      txDepthMap.delete(db);
    } else {
      txDepthMap.set(db, depth);
    }
  }
}
