/**
 * 记忆库 schema 自举（thought.md v2.4：主库内 typed 表）。
 *
 * thoughts / evaluations 两表建在 data/bot.sqlite 内，与端口三表
 * （docs / logs / log_seq）同库不同表：
 *   - 端口层只认自己那三张，记忆只认自己这两张——职责分开、互不直查；
 *   - DDL 用 CREATE TABLE IF NOT EXISTS 幂等自举，**不进 migrate-to-sqlite.mjs**
 *     （那个脚本只灌通用表，空 typed 表即合法初始态）；
 *   - 复用端口层已打开的 db 句柄（createSqliteStorage 透出的 db），不另起连接
 *     ——同进程两个连接写同一 WAL 库会有 SQLITE_BUSY 竞争，单连接 = 单写者。
 *
 * 列名 snake_case（SQL 惯例）；领域对象 camelCase（B0 冻结契约），
 * 映射集中在 thought-repo.mjs 的 rowToObj / objToRow。
 */

export const MEMORY_DDL = `
CREATE TABLE IF NOT EXISTS thoughts (
  id                    TEXT PRIMARY KEY,
  qq                    TEXT NOT NULL,
  content               TEXT NOT NULL,   -- 不可变（B0 冻结）
  source                TEXT NOT NULL,   -- chat | heartbeat | reflect
  status                TEXT NOT NULL,   -- active|consolidated|faded|consumed|archived|superseded
  base_motivation       INTEGER,
  created_at            INTEGER NOT NULL,  -- ms epoch（对外映射回 ISO 串）
  thought_type          TEXT NOT NULL DEFAULT 'general',
  strength              REAL NOT NULL DEFAULT 1.0,
  strength_baseline     REAL NOT NULL DEFAULT 1.0,
  importance            REAL NOT NULL DEFAULT 0.5,
  decay_tau             REAL NOT NULL DEFAULT 30,
  expires_at            INTEGER,
  consumed_at           INTEGER,
  consumed_reason       TEXT,
  last_reinforced_at    INTEGER,
  last_accessed_at      INTEGER,
  last_mentioned_at     INTEGER,
  user_response_summary TEXT,
  user_feedback_type    TEXT,
  superseded_by         TEXT,
  promoted_to           TEXT,
  merged_from           TEXT NOT NULL DEFAULT '[]',  -- JSON 数组
  links                 TEXT NOT NULL DEFAULT '[]',  -- JSON 数组
  metadata              TEXT,                        -- JSON（tickId / trigger / noteRaw）
  embedding             BLOB,                        -- Float32Array(1024) 归一化；NULL=待回填
  embedding_model       TEXT,                        -- 'bge-m3'；混模向量不可比的判据
  embedding_at          INTEGER,
  faded_at              INTEGER                      -- 进入 faded 的时刻（archived 等待 = max(30,tau) 天）
);
CREATE INDEX IF NOT EXISTS idx_thoughts_pool    ON thoughts(qq, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_thoughts_pending ON thoughts(qq) WHERE embedding IS NULL;
CREATE INDEX IF NOT EXISTS idx_thoughts_mention ON thoughts(qq, last_mentioned_at);

-- 评估流水：append-only（只 INSERT，不 UPDATE/DELETE，语义同 evaluations.jsonl）
CREATE TABLE IF NOT EXISTS evaluations (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  qq          TEXT NOT NULL,
  thought_id  TEXT,
  tick_id     TEXT,
  motivation  INTEGER,
  dp          REAL,
  final_score REAL,
  at          INTEGER NOT NULL,
  json        TEXT NOT NULL     -- 原始记录全量留档（「只追加绝不覆盖」不变式）
);
CREATE INDEX IF NOT EXISTS idx_eval_thought ON evaluations(thought_id);
CREATE INDEX IF NOT EXISTS idx_eval_qq_at   ON evaluations(qq, at);
`;

/**
 * 幂等建表。同一连接上重复调用无害（IF NOT EXISTS），Proactive.load 与
 * 迁移脚本都可先调它。
 * 旧库补列：DDL 新增列时对已存在的表做缺列 ALTER（幂等，按 pragma 检查）。
 * @param {import('better-sqlite3').Database} db 端口层已打开的句柄
 */
export function ensureMemorySchema(db) {
  db.exec(MEMORY_DDL);
  // 缺列 ALTER（幂等，按 pragma 检查；SQLite 的 ADD COLUMN 无 IF NOT EXISTS 写法）
  //   - faded_at：v2.5 实施期新增
  //   - event_type：v2.7 新增（念头语用功能标签，docs/event-type-plan.md §3.1）
  //     NULL = 未标注；**不进 embedText**（header 路线经实测否决，见方案 §1）
  const cols = db.prepare('PRAGMA table_info(thoughts)').all().map((c) => c.name);
  if (!cols.includes('faded_at')) {
    db.exec('ALTER TABLE thoughts ADD COLUMN faded_at INTEGER');
  }
  if (!cols.includes('event_type')) {
    db.exec('ALTER TABLE thoughts ADD COLUMN event_type TEXT DEFAULT NULL');
  }
}

/** 记忆系统的两张私有表（供运维脚本清点，业务模块仍不得直查）。 */
export const MEMORY_TABLES = ['thoughts', 'evaluations'];
