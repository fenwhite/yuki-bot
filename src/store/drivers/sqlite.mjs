/**
 * SqliteDriver：DocPort / LogPort 的 SQLite 实现（storage-plan §3.5，已拍板 better-sqlite3）。
 *
 * 表结构（通用、不建模——typed 表等有查询需求再拆）：
 *   docs(name PK, json, updated_at)          整文档一行
 *   logs(name, seq, json, at, PK(name,seq))  追加流一行一条
 *
 * 语义对齐 DocPort/LogPort 契约（storage-plan §3.2）：
 *   - save = 事务内 upsert（原子整替）
 *   - append = 事务内取 next seq + 插入
 *   - load 不存在 / JSON 损坏 → null；readAll 损坏行跳过
 *   - 写失败只 log 不抛；串行链保证同一连接上操作不交错
 *   - WAL 模式；备份 = 拷 bot.sqlite 或 VACUUM INTO
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

import { ensureName } from '../ports.mjs';

function openDb(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs (
      name TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS logs (
      name TEXT NOT NULL,
      seq INTEGER NOT NULL,
      json TEXT NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (name, seq)
    );
    CREATE TABLE IF NOT EXISTS log_seq (
      name TEXT PRIMARY KEY,
      next INTEGER NOT NULL
    );
  `);
  return db;
}

export class SqliteDocStore {
  /** @param {import('better-sqlite3').Database} db */
  constructor(db, { log } = {}) {
    this.db = db;
    this.log = typeof log === 'function' ? log : () => {};
    this._chain = Promise.resolve();
    this._st = {
      get: db.prepare('SELECT json FROM docs WHERE name = ?'),
      upsert: db.prepare(
        'INSERT INTO docs (name, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at'
      ),
      del: db.prepare('DELETE FROM docs WHERE name = ?'),
    };
  }

  async load(name) {
    try {
      ensureName(name);
      const row = this._st.get.get(name);
      if (!row) return null;
      return JSON.parse(row.json);
    } catch (e) {
      this.log(`[store] sqlite load failed ${name}: ${e.message}`);
      return null;
    }
  }

  save(name, obj) {
    ensureName(name); // 同步拒绝非法 name（与 FileDocStore 一致，抛 TypeError）
    const snapshot = JSON.stringify(obj, null, 2);
    this._chain = this._chain
      .then(() => {
        this._st.upsert.run(name, snapshot, new Date().toISOString());
      })
      .catch((e) => this.log(`[store] sqlite save failed ${name}: ${e.message}`));
    return this._chain;
  }

  remove(name) {
    ensureName(name);
    this._chain = this._chain
      .then(() => this._st.del.run(name))
      .catch((e) => this.log(`[store] sqlite remove failed ${name}: ${e.message}`));
    return this._chain;
  }

  flush() {
    return this._chain;
  }
}

export class SqliteLogStore {
  constructor(db, { log } = {}) {
    this.db = db;
    this.log = typeof log === 'function' ? log : () => {};
    this._chain = Promise.resolve();
    this._st = {
      next: db.prepare('SELECT next FROM log_seq WHERE name = ?'),
      bump: db.prepare(
        'INSERT INTO log_seq (name, next) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET next = excluded.next'
      ),
      insert: db.prepare('INSERT INTO logs (name, seq, json, at) VALUES (?, ?, ?, ?)'),
      all: db.prepare('SELECT json FROM logs WHERE name = ? ORDER BY seq ASC'),
      del: db.prepare('DELETE FROM logs WHERE name = ?'),
    };
    this._appendTx = db.transaction((name, json, at) => {
      const row = this._st.next.get(name);
      const seq = (row?.next ?? 0) + 1;
      this._st.bump.run(name, seq);
      this._st.insert.run(name, seq, json, at);
    });
  }

  append(name, rec) {
    ensureName(name); // 同步拒绝非法 name
    const line = JSON.stringify(rec);
    this._chain = this._chain
      .then(() => this._appendTx(name, line, new Date().toISOString()))
      .catch((e) => this.log(`[store] sqlite append failed ${name}: ${e.message}`));
    return this._chain;
  }

  async readAll(name) {
    try {
      ensureName(name);
      const rows = this._st.all.all(name);
      const out = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.json));
        } catch {
          /* 损坏行跳过 */
        }
      }
      return out;
    } catch (e) {
      this.log(`[store] sqlite readAll failed ${name}: ${e.message}`);
      return [];
    }
  }

  remove(name) {
    ensureName(name);
    this._chain = this._chain
      .then(() => this._st.del.run(name))
      .catch((e) => this.log(`[store] sqlite remove failed ${name}: ${e.message}`));
    return this._chain;
  }

  flush() {
    return this._chain;
  }
}

/**
 * 便捷：打开（或创建）sqlite 库并装配 doc/logs 两端口。
 * blob 不入库（二进制留文件系统），此处附 file blob 指向 dataDir。
 */
export function createSqliteStorage({ path, dataDir, log } = {}) {
  const db = openDb(path);
  const doc = new SqliteDocStore(db, { log });
  const logs = new SqliteLogStore(db, { log });
  return {
    kind: 'sqlite',
    root: dataDir || dirname(path),
    path,
    db,
    doc,
    logs,
    // blob 仍走文件系统（贴纸图 / 语音缓存，DB 只存元数据）
    blob: null,
    flush() {
      return Promise.all([doc.flush(), logs.flush()]);
    },
    close() {
      try {
        db.close();
      } catch {
        /* 已关 */
      }
    },
  };
}
