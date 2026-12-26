import type { DatabaseSync } from "node:sqlite";

/** 数据库事务的唯一实现：出错整体回滚；已处于事务中时并入外层，由外层统一提交。 */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
