/**
 * SQLite 连接helper：库路径解析与连接的**唯一真源**。
 *
 * 测量记录 store（T14）与台次状态 store（T22）共用同一个库文件——
 * 两者落在同一台手术上，拆成两个库就断了「谁在何时把它推到哪一步」的查证链。
 * 因此库路径只在这里解析一次：
 * 显式参数 > 环境变量 `PREOP_DB_PATH` > 内存库（`:memory:`）。
 *
 * 存储实现用 Node 内置 `node:sqlite`（Node ≥22.5 提供，≥24 起转正），
 * 单文件数据库，不引入外部依赖。
 */

import { DatabaseSync } from 'node:sqlite';

/** 库路径解析：显式参数优先，其次环境变量 `PREOP_DB_PATH`，最后内存库。 */
export function resolveDatabasePath(explicit?: string): string {
  const fromEnv = process.env.PREOP_DB_PATH;
  return explicit ?? fromEnv ?? ':memory:';
}

/**
 * 写锁忙等超时（毫秒）。
 *
 * 取 5000：并发同键提交要等前一个事务提交完（幂等去重的正确性依赖这一点），
 * 5 秒足以覆盖一次方案条目落库；再久就说明库被别的事占死了，
 * 那时宁可超时抛错也不要无声地写两份。
 */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * 打开一个 SQLite 连接并设好通用 PRAGMA。
 *
 * 不在这里建表——各 store 自己管自己的表；
 * 建表语句混在一起就分不清哪张表归谁。
 *
 * **忙等超时**（`timeout`）：两个进程同时写同一个库文件时，
 * 后到的那个要等前一个把事务提交掉，而不是立刻抛 `SQLITE_BUSY`。
 * 幂等去重（`store/planIdempotency.ts`）靠的就是这条：
 * 并发的两个同键请求，一个写成功，另一个等它提交完再读既有记录。
 */
export function openDatabase(path?: string): DatabaseSync {
  const db = new DatabaseSync(resolveDatabasePath(path), { timeout: BUSY_TIMEOUT_MS });
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}
