/**
 * createStorage：装配存储驱动（storage-plan v0.4）。
 *
 * 只有 SQLite 一种驱动，域 Store 一律注入端口。
 *
 *   dataDir:     数据根目录（放 bot.sqlite 与二进制资产）
 *   sqlitePath:  sqlite 文件路径，默认 <dataDir>/bot.sqlite
 *
 * 返回 { kind, root, path, doc, logs, flush(), close() }。
 */
import { join } from 'node:path';
import { createSqliteStorage } from './drivers/sqlite.mjs';

export function createStorage({ dataDir, sqlitePath, log } = {}) {
  if (!dataDir) throw new TypeError('createStorage requires dataDir');
  return createSqliteStorage({
    path: sqlitePath || join(dataDir, 'bot.sqlite'),
    dataDir,
    log,
  });
}

/** 从 config.json 的 storage 块 + dataDir 折出 createStorage 入参。 */
export function storageFromConfig(config = {}, dataDir, log) {
  const s = config.storage || {};
  const driver = s.driver || 'sqlite';
  if (driver !== 'sqlite') {
    throw new TypeError(
      `unknown storage driver: ${driver}（file 驱动已于 storage-plan v0.4 移除，仅支持 sqlite）`,
    );
  }
  return createStorage({
    dataDir: s.dataDir
      ? s.dataDir.startsWith('/') || /^[a-zA-Z]:/.test(s.dataDir)
        ? s.dataDir
        : join(dataDir, s.dataDir)
      : dataDir,
    sqlitePath: s.sqlite?.path,
    log,
  });
}
