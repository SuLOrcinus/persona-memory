-- 人格孵化器 · MVP schema（核心子集；后续阶段增量加表，不改本表结构）
-- 键约定：原文 content_hash+seq；事件 ULID；实体 UUID；关联边外键 UUID。
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS raw_archive (
  content_hash TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  role TEXT, speaker_id TEXT, text TEXT NOT NULL,
  ts TEXT NOT NULL, tz TEXT DEFAULT 'Asia/Shanghai',
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_raw_hash ON raw_archive(content_hash);

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
  seq_from INTEGER NOT NULL, seq_to INTEGER NOT NULL, raw_path TEXT
);

CREATE TABLE IF NOT EXISTS episodes (
  episode_id TEXT PRIMARY KEY, session_id TEXT, position_id TEXT, speaker_id TEXT,
  ts TEXT NOT NULL, occurred_at TEXT, kind TEXT, text TEXT,
  raw_ref TEXT REFERENCES sources(source_id),
  affect_valence REAL, affect_tag TEXT, formative_weight REAL DEFAULT 0,
  activation REAL DEFAULT 0, origin TEXT,
  archived INTEGER NOT NULL DEFAULT 0, archived_at TEXT          -- 阶段 5：冷存储标记（原文不删，冷档外迁留根）
);
CREATE INDEX IF NOT EXISTS idx_ep_ts ON episodes(ts);
CREATE INDEX IF NOT EXISTS idx_ep_speaker ON episodes(speaker_id);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(text, content='episodes', content_rowid='rowid');

CREATE TABLE IF NOT EXISTS persons (
  person_id TEXT PRIMARY KEY, primary_name TEXT, kind TEXT,
  merged_into TEXT, status TEXT DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS person_relations (
  person_id TEXT PRIMARY KEY REFERENCES persons(person_id),
  intimacy_circle REAL, intimacy_score REAL, reliability_score REAL,
  reliability_evidence_refs TEXT, context_tags TEXT, interaction_stats TEXT, last_ts TEXT
);

CREATE TABLE IF NOT EXISTS positions (
  position_id TEXT PRIMARY KEY, name TEXT, channel TEXT, account TEXT, peer TEXT
);

CREATE TABLE IF NOT EXISTS edges (
  edge_id TEXT PRIMARY KEY, from_id TEXT NOT NULL, from_type TEXT,
  to_id TEXT NOT NULL, to_type TEXT, edge_type TEXT, weight REAL DEFAULT 1,
  provenance TEXT REFERENCES sources(source_id),
  valid_from TEXT, invalid_from TEXT, changeKind TEXT
);
CREATE INDEX IF NOT EXISTS idx_edge_from ON edges(from_id);
CREATE INDEX IF NOT EXISTS idx_edge_to ON edges(to_id);

CREATE TABLE IF NOT EXISTS working_self (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  goals TEXT, active_constructs TEXT, active_projects TEXT, active_questions TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS narrative (
  version_id TEXT PRIMARY KEY, text TEXT, created_at TEXT,
  evidence_links TEXT, rc_tag TEXT, supersedes_version TEXT
);

CREATE TABLE IF NOT EXISTS lexicon (
  term TEXT, entity_id TEXT, entity_type TEXT, owner_person_id TEXT, kind TEXT
);
CREATE INDEX IF NOT EXISTS idx_lex_term ON lexicon(term);

CREATE TABLE IF NOT EXISTS schema_registry (
  name TEXT PRIMARY KEY, purpose TEXT, distinguishes_from TEXT,
  owner TEXT, layer TEXT, version TEXT, justification TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, actor TEXT, action TEXT,
  target TEXT, reason TEXT, evidence_refs TEXT, undo_ref TEXT
);

-- 阶段 3 增量表（2026-12-25）：预算账本与巩固游标
CREATE TABLE IF NOT EXISTS budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
  cycle TEXT, kind TEXT NOT NULL,            -- tokens | ops
  amount REAL NOT NULL DEFAULT 0, remaining REAL, note TEXT
);
CREATE TABLE IF NOT EXISTS consolidation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),     -- 单行游标
  last_ts TEXT, last_run_at TEXT, runs INTEGER NOT NULL DEFAULT 0,
  narrative_version TEXT                      -- 当前最新叙事版本
);

-- 阶段 4 增量表（2026-12-25）：本能先验种子（薄种子层，结构预写、内容空白待经验填值）
CREATE TABLE IF NOT EXISTS instincts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL, updated_at TEXT
);

-- 阶段 4 修正（2026-12-25，用户指正过拟合）：行为回顾——策略标签与感性归纳开放词汇，
-- 不做数量限制；作为回忆索引可检索
CREATE TABLE IF NOT EXISTS behavioral_reviews (
  review_id TEXT PRIMARY KEY,          -- ULID
  episode_id TEXT NOT NULL,            -- 被回顾的当日行为
  strategy TEXT,                       -- raw 策略标签（自由文本，保留当时实际用词）
  strategy_family TEXT,                -- 家族归并（小而闭：退让/坚持/回避/协商/迎合/情绪失控/过度承诺/其他）
  feeling TEXT,                        -- 感性归纳（涌现的感受陈述，开放文本）
  context TEXT,                        -- 行为背景
  ts TEXT NOT NULL,
  reviewed_in TEXT                     -- 产出该回顾的巩固叙事版本
);

-- 后续阶段增量表（constructs/construct_evidence/date_triggers/artifacts）
-- 在对应阶段以增量迁移加入，不改本文件既有结构。
