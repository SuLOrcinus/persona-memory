/**
 * engine.js — 人格孵化器记忆引擎（纯逻辑，无 dsh 依赖，可独立测试）
 * 正典：raw_archive(不可变) + episodes + persons/relations + edges + working_self + lexicon + registry/audit。
 * 键：原文 content_hash+seq；事件 ULID；实体 UUID；边外键 UUID。
 */
import { readFileSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const nowUtc = () => new Date().toISOString()
const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex')
const uuid = () => randomUUID()
// 时间可排序唯一 id（ULID 风格，足够本地用）
const ulid = () => `${Date.now().toString(36).padStart(9, '0')}${randomUUID().replace(/-/g, '').slice(0, 16)}`
// 无 seq 的写入路径（memory_write 工具）用毫秒×1000+进程内计数器保证唯一：
// 纯 Date.now() 同毫秒两条会撞 raw_archive(session_id, seq) 主键（阶段 2 测试暴露）。
let seqCounter = 0
const nextSeq = () => Date.now() * 1000 + (++seqCounter)

// 写守卫：乱码 / 超长 / 注入结构（木偶记忆实测纪律）
export function guardWrite(text, maxChars = 512) {
  if (typeof text !== 'string' || !text.trim()) return '空内容'
  if (/锟斤拷|�/.test(text)) return '乱码拒收'
  if (text.length > maxChars) return `超长（>${maxChars}字）`
  if (/【记忆·|<puppet_|<compacted-summary>|<persona_/.test(text)) return '注入结构拒收'
  return null
}

// 规则式形成性检测（零模型成本）
const RULES = [
  { kind: 'correction', re: /不对|我是说|其实|纠正|不是那个|说错/, w: 1.0 },
  { kind: 'agreement', re: /约定|说好|答应|约法|红线|底线/, w: 1.0 },
  { kind: 'preference', re: /喜欢|偏好|习惯|以后别|不要|我希望/, w: 0.7 },
  { kind: 'decision', re: /决定|计划|目标|打算|立项/, w: 0.7 },
  { kind: 'emotion', re: /开心|难过|焦虑|害怕|生气|兴奋|沮丧/, w: 0.5 },
]
function classify(text) {
  for (const r of RULES) if (r.re.test(text)) return { kind: r.kind, formative: r.w }
  return { kind: 'observation', formative: 0 }
}

// 策略家族归并（两层标记防词汇碎片化）：raw 标签保留当时实际用词，家族是小而闭的结构集——
// 近义词（让步/迁就/退一步 ↔ 妥协）归同族，检索按家族召回保证完整；家族集是结构不是内容，经历丰富的是 raw 与感受。
const STRATEGY_FAMILIES = [
  { family: '退让族', re: /妥协|让步|迁就|退了一步|降低标准/, label: '妥协' },
  { family: '坚持族', re: /坚持|顶住|没退|守住|拒绝/, label: '坚持' },
  { family: '回避族', re: /回避|拖延|绕开|搁置|没处理/, label: '回避' },
  { family: '协商族', re: /协商|商量|磨合|拉通|对齐/, label: '协商' },
  { family: '迎合族', re: /迎合|讨好|顺着|附议/, label: '迎合' },
  { family: '情绪失控族', re: /情绪化|上头|冲动|赌气|烦躁/, label: '情绪化' },
  { family: '过度承诺族', re: /答应太快|大包大揽|透支|超范围承诺/, label: '过度承诺' },
]
function classifyStrategy(text) {
  for (const f of STRATEGY_FAMILIES) if (f.re.test(text)) return { strategy: f.label, family: f.family }
  return { strategy: null, family: '其他' } // 未分类不硬编；家族归「其他」保结构
}

export function createEngine(dataDir, opts = {}) {
  const dir = dataDir || path.join(os.homedir(), '.dsh', 'persona-memory')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'memory.db'))
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
  // 迁移：behavioral_reviews 加 strategy_family 列（旧库无此列；小而闭的家族集是结构不是内容）
  const brCols = db.prepare(`PRAGMA table_info(behavioral_reviews)`).all().map(c => c.name)
  if (brCols.length && !brCols.includes('strategy_family')) {
    db.exec(`ALTER TABLE behavioral_reviews ADD COLUMN strategy_family TEXT`)
  }
  // 回填既有行（幂等：每次启动都补 NULL 行——真机抓到只加列不回填导致家族检索漏历史条目）
  for (const r of db.prepare(`SELECT review_id, strategy FROM behavioral_reviews WHERE strategy_family IS NULL`).all()) {
    const { family } = classifyStrategy(r.strategy ?? '')
    db.prepare(`UPDATE behavioral_reviews SET strategy_family=? WHERE review_id=?`).run(family, r.review_id)
  }
  // 迁移：episodes 加 archived 列（阶段 5 冷存储；旧库无此列）
  const epCols = db.prepare(`PRAGMA table_info(episodes)`).all().map(c => c.name)
  if (epCols.length && !epCols.includes('archived')) {
    db.exec(`ALTER TABLE episodes ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`)
    db.exec(`ALTER TABLE episodes ADD COLUMN archived_at TEXT`)
  }
  const consolidationCfg = opts.consolidation ?? { enabled: false }

  const audit = (actor, action, target, reason, evidence) =>
    db.prepare(`INSERT INTO audit_log(ts,actor,action,target,reason,evidence_refs) VALUES(?,?,?,?,?,?)`)
      .run(nowUtc(), actor, action, target ?? null, reason ?? null, evidence ?? null)

  // 原文 + 出处 + 情节 一次写入（每 episode 对应一条原文 seq）
  function record({ text, sessionId = 'unknown', seq, role = 'assistant', speakerId, origin = 'system' }) {
    if (guardWrite(text, 100000)) return null // 原文放宽长度，只挡乱码/注入
    const hash = sha256(text)
    const s = seq ?? nextSeq()
    db.prepare(`INSERT OR IGNORE INTO raw_archive(content_hash,session_id,seq,role,speaker_id,text,ts) VALUES(?,?,?,?,?,?,?)`)
      .run(hash, sessionId, s, role, speakerId ?? null, text, nowUtc())
    const sourceId = `${sessionId}:${s}`
    db.prepare(`INSERT OR IGNORE INTO sources(source_id,session_id,seq_from,seq_to) VALUES(?,?,?,?)`)
      .run(sourceId, sessionId, s, s)
    const { kind, formative } = classify(text)
    const id = ulid()
    db.prepare(`INSERT INTO episodes(episode_id,session_id,speaker_id,ts,kind,text,raw_ref,formative_weight,origin) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(id, sessionId, speakerId ?? null, nowUtc(), kind, text.slice(0, 512), sourceId, formative, origin)
    return id
  }

  // 联想边：两 episode 共享任一别名即建 co-occurs 边（单向规范化 lo→hi，查询时双向镜像）。
  // 联想扩散与激活加权的基础；规则式建边，零模型成本。
  function addCoOccursEdge(a, b) {
    const lo = a < b ? a : b
    const hi = a < b ? b : a
    db.prepare(`INSERT OR IGNORE INTO edges(edge_id, from_id, from_type, to_id, to_type, edge_type, weight)
                VALUES(?,?,?,?,?,?,?)`)
      .run(`edge:${lo}:${hi}`, lo, 'episode', hi, 'episode', 'co-occurs', 1)
  }

  function search({ query, maxItems = 8 }) {
    // 中文友好：LIKE 全量扫（FTS5 默认分词对中文差；本规模全扫足够，木偶记忆实测）。
    // 别名扩展：lexicon 命中则把别名一并 OR 进查询。
    const terms = new Set([query])
    for (const row of db.prepare(`SELECT term FROM lexicon WHERE term LIKE ?`).all(`%${query}%`)) terms.add(row.term)
    const conds = [...terms].map(() => `text LIKE ?`).join(' OR ')
    const params = [...terms].flatMap(t => [`%${t}%`])
    // 字面命中；排序 = 形成性 + ACT-R 激活（被用过的记忆更容易浮出）；冷档默认不召回
    const literal = db.prepare(
      `SELECT episode_id, substr(text,1,120) AS brief, ts, formative_weight, activation
       FROM episodes WHERE archived = 0 AND (${conds})
       ORDER BY (formative_weight + activation) DESC, ts DESC`
    ).all(...params)
    const out = literal.map(r => ({ ref: r.episode_id, brief: r.brief, ts: r.ts, formative: r.formative_weight, via: null }))
    const seen = new Set(out.map(r => r.ref))

    // 联想扩散：字面命中作种子，沿 co-occurs 边双向递归 2 跳，带出关联 episode。
    // 联想命中排在字面命中之后、标注 via（诚实：联想≠字面命中）。
    if (literal.length && out.length < maxItems) {
      const seedJson = JSON.stringify(literal.map(r => r.episode_id))
      const rows = db.prepare(`
        WITH RECURSIVE walk(seed, node, hop, w) AS (
          SELECT value, value, 0, 1.0 FROM json_each(?)
          UNION ALL
          SELECT walk.seed,
                 CASE WHEN me.a = walk.node THEN me.b ELSE me.a END,
                 walk.hop + 1, walk.w * me.weight
          FROM walk
          JOIN (SELECT from_id AS a, to_id AS b, weight FROM edges
                UNION ALL SELECT to_id, from_id, weight FROM edges) me
            ON me.a = walk.node OR me.b = walk.node
          WHERE walk.hop < 2
        )
        SELECT node AS episode_id, MAX(w) AS w, MIN(hop) AS hop
        FROM walk
        WHERE hop > 0 AND node NOT IN (SELECT value FROM json_each(?))
        GROUP BY node ORDER BY w DESC, hop ASC LIMIT ?
      `).all(seedJson, seedJson, maxItems - out.length)
      for (const r of rows) {
        if (seen.has(r.episode_id)) continue
        const ep = db.prepare(`SELECT substr(text,1,120) AS brief, ts, formative_weight, archived FROM episodes WHERE episode_id=? AND archived=0`).get(r.episode_id)
        if (!ep) continue
        out.push({ ref: r.episode_id, brief: ep.brief, ts: ep.ts, formative: ep.formative_weight, via: `联想（${r.hop}跳）` })
        seen.add(r.episode_id)
      }
    }
    return out.slice(0, maxItems)
  }

  // 行为回顾检索：家族优先（query 归一化到家族 → 该族全部条目，近义标签全召回，保完整）→ LIKE 兜底
  function searchReviews({ query, maxItems = 8 }) {
    const fam = (STRATEGY_FAMILIES.find(f => f.re.test(query)) || {}).family
    const rows = []
    if (fam) {
      for (const r of db.prepare(
        `SELECT review_id, strategy, strategy_family, feeling, ts FROM behavioral_reviews
         WHERE strategy_family = ? ORDER BY ts DESC`
      ).all(fam)) rows.push(r)
    }
    if (rows.length < maxItems) {
      const conds = ['strategy LIKE ?', 'feeling LIKE ?', 'context LIKE ?'].join(' OR ')
      const seen = new Set(rows.map(r => r.review_id))
      for (const r of db.prepare(
        `SELECT review_id, strategy, strategy_family, feeling, ts FROM behavioral_reviews
         WHERE ${conds} ORDER BY ts DESC LIMIT ?`
      ).all(`%${query}%`, `%${query}%`, `%${query}%`, maxItems * 2)) {
        if (!seen.has(r.review_id)) rows.push(r)
      }
    }
    return rows.slice(0, maxItems)
      .map(r => ({ ref: r.review_id, brief: `[${r.strategy ?? '未分类'}/${r.strategy_family}] ${r.feeling}`, ts: r.ts, type: 'strategy' }))
  }

  function locate(ref) {
    const ep = db.prepare(`SELECT raw_ref, text FROM episodes WHERE episode_id=?`).get(ref)
    if (!ep) return '未找到，别编。'
    if (!ep.raw_ref) return ep.text ?? '无出处，别编。'
    const s = db.prepare(`SELECT session_id,seq_from,seq_to FROM sources WHERE source_id=?`).get(ep.raw_ref)
    if (!s) return '未找到出处，别编。'
    // ACT-R：使用即提升激活（被用过的记忆更容易再浮出；遗忘=召回加权，原文永不删）
    db.prepare(`UPDATE episodes SET activation = MIN(activation + 0.25, 5) WHERE episode_id = ?`).run(ref)
    return db.prepare(`SELECT text FROM raw_archive WHERE session_id=? AND seq BETWEEN ? AND ? ORDER BY seq`)
      .all(s.session_id, s.seq_from, s.seq_to).map(r => r.text).join('\n')
  }

  function write({ text, kind = 'observation', speakerId, aliases = [] }) {
    const bad = guardWrite(text)
    if (bad) {
      audit('ai', 'guard_rejected', null, bad) // 早闭拦截计数（验收指标：注入结构拒收）
      return { ok: false, reason: bad }
    }
    const id = record({ text, role: 'assistant', speakerId, origin: 'model' })
    if (!id) return { ok: false, reason: '记录失败' }
    if (kind) db.prepare(`UPDATE episodes SET kind=? WHERE episode_id=?`).run(kind, id)
    for (const a of aliases) {
      db.prepare(`INSERT INTO lexicon(term,entity_id,entity_type,kind) VALUES(?,?,?,?)`).run(a, id, 'episode', 'alias')
      // 联想建边：与既有 episode 共享该别名的建 co-occurs 边（联想扩散的图基础）
      for (const prev of db.prepare(
        `SELECT l.entity_id AS eid FROM lexicon l WHERE l.term = ? AND l.entity_id != ?`
      ).all(a, id)) addCoOccursEdge(id, prev.eid)
    }
    audit('ai', 'write', id, kind)
    return { ok: true, reason: id }
  }

  function review({ action, name, justification }) {
    if (action === 'status') {
      const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n
      return `episodes=${n('episodes')} raw=${n('raw_archive')} persons=${n('persons')} edges=${n('edges')} registry=${n('schema_registry')}`
    }
    if (action === 'registry') return db.prepare(`SELECT name,purpose,layer,owner FROM schema_registry`).all()
    if (action === 'propose') {
      if (!justification) return '新建须有 justification'
      if (db.prepare(`SELECT name FROM schema_registry WHERE name=?`).get(name)) return '已存在同名结构，拒绝'
      db.prepare(`INSERT INTO schema_registry(name,owner,justification,version) VALUES(?,?,?,?)`).run(name, 'ai', justification, '0.1')
      audit('ai', 'propose', name, justification)
      return `已登记 ${name}`
    }
    return 'unknown action'
  }

  function renderWorkingSelf(maxChars = 1600) {
    const ws = db.prepare(`SELECT goals,active_projects FROM working_self WHERE id=1`).get()
    const na = db.prepare(`SELECT text FROM narrative WHERE text != '' ORDER BY created_at DESC LIMIT 1`).get()
    const parts = []
    if (na?.text) parts.push(`【自我】${na.text.slice(0, 400)}`)
    if (ws?.goals) parts.push(`【当前目标】${ws.goals}`)
    if (ws?.active_projects) parts.push(`【进行中】${ws.active_projects}`)
    // 本能先验（薄种子层）：结构预写、内容空白——注入但不替经历作答（置于索引前，防截断吃掉检索门户）
    const seeds = instinctsSeed()
    if (seeds.length) parts.push(`【本能先验】\n` + seeds.map(s => `${s.name}：${s.content}`).join('\n'))
    // 记忆索引门户：近期形成性记忆（决定/约定/修正）的 ref+要点——旧事重提按索引直达
    const idx = db.prepare(
      `SELECT episode_id, substr(text,1,40) AS brief FROM episodes
       WHERE archived = 0 AND formative_weight >= 0.7 ORDER BY ts DESC LIMIT 6`).all()
    if (idx.length) parts.push(`【记忆索引】\n` + idx.map(r => `${r.episode_id} · ${r.brief}`).join('\n'))
    return parts.join('\n').slice(0, maxChars)
  }

  function setWorkingSelf({ goals, active_projects }) {
    db.prepare(`INSERT INTO working_self(id,goals,active_projects,updated_at) VALUES(1,?,?,?)
                ON CONFLICT(id) DO UPDATE SET goals=excluded.goals, active_projects=excluded.active_projects, updated_at=excluded.updated_at`)
      .run(goals ?? null, active_projects ?? null, nowUtc())
  }

  // ── 阶段 3：夜间巩固（宏周期）──────────────────────────────────────────
  // 引用校验：叙事每行必须带 ≥1 条证据 ref，且 ref 必须解析到非空 episode（防 dangling 引用）
  function validateEvidence(lines) {
    const bad = []
    for (const line of lines) {
      const refs = line.evidence || []
      // 分析句（策略回顾表头/元认知/自我差异检测）允许无引用——它们是回顾标注，不是证据条目
      if (/^【策略回顾】|^【元认知】|^【自我差异检测】/.test(line.text)) continue
      if (!refs.length) { bad.push(`${line.text.slice(0, 30)}… 无证据引用`); continue }
      for (const ref of refs) {
        const ep = db.prepare(`SELECT text FROM episodes WHERE episode_id=?`).get(ref)
        if (!ep || !ep.text?.trim()) bad.push(`证据 ${ref} 悬空`)
      }
    }
    return bad
  }

  // 文本共现补边：为自动记录（无别名）的 episode 按显著词项共现建 co-occurs 边。
  // 显著词项：中文 ≥2 字串 / ASCII ≥3 字词，剔除虚词；两 episode 共享 ≥2 个不同词项即连边。
  const STOPWORDS = new Set('的 了 是 在 我 你 他 她 它 我们 你们 他们 今天 这个 那个 就是 还是 一个 什么 怎么 因为 所以 但是 可以 已经 现在 时候 东西 大家 自己 知道 觉得 开始 完成 直接 通过 以及 如果 虽然 然后 还是'.split(' '))
  function significantTerms(text) {
    const out = new Set()
    for (const m of String(text).matchAll(/[\u4e00-\u9fff]{2,}/g)) if (!STOPWORDS.has(m[0])) out.add(m[0])
    for (const m of String(text).matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) out.add(m[0].toLowerCase())
    return out
  }
  function buildCoOccurrenceEdges(newIds) {
    const index = new Map() // term -> Set(episode_id)
    for (const row of db.prepare(`SELECT episode_id, text FROM episodes`).all()) {
      for (const t of significantTerms(row.text)) {
        if (!index.has(t)) index.set(t, new Set())
        index.get(t).add(row.episode_id)
      }
    }
    let added = 0
    for (const id of newIds) {
      const terms = significantTerms(db.prepare(`SELECT text FROM episodes WHERE episode_id=?`).get(id)?.text ?? '')
      const neighbors = new Set()
      for (const t of terms) for (const other of index.get(t) ?? []) if (other !== id) neighbors.add(other)
      // 只与共享 ≥2 个不同词项的 episode 连边（单词共现太噪）
      const strong = [...neighbors].filter(o => {
        const ov = significantTerms(db.prepare(`SELECT text FROM episodes WHERE episode_id=?`).get(o)?.text ?? '')
        let shared = 0
        for (const t of terms) if (ov.has(t)) { shared++; if (shared >= 2) return true }
        return false
      })
      for (const o of strong.slice(0, 20)) { addCoOccursEdge(id, o); added++ }
      if (added > 200) break // 成本上限
    }
    return added
  }

  // 巩固主流程：游标取新料 → 引用校验 → 共现补边 → 叙事新版本（版本留存）→ 预算账本 → 原子提交
  function consolidate({ force = false } = {}) {
    if (!consolidationCfg.enabled) return { skipped: 'consolidation 未启用' }
    const state = db.prepare(`SELECT * FROM consolidation_state WHERE id=1`).get()
      ?? { last_ts: null, runs: 0, narrative_version: null }
    const fresh = db.prepare(
      `SELECT episode_id, ts, kind, formative_weight, substr(text,1,120) AS brief FROM episodes
       WHERE ? IS NULL OR ts > ? ORDER BY ts`
    ).all(state.last_ts ?? null, state.last_ts ?? null)
    if (!fresh.length && !force) return { skipped: '无新料（夜间闲时才有新料才触发）' }

    const ts = nowUtc()
    const versionId = ulid() // 叙事版本 id（回顾入库 reviewed_in 引用）
    const formative = fresh.filter(r => (r.formative_weight ?? 0) >= 0.5)
    // 夜晚回顾（开放词汇）：对白天标记的当日行为，判断应对策略 + 涌现感性归纳，
    // 入库 behavioral_reviews 作回忆索引——白天只标记，夜晚才回顾归纳
    const flagged = fresh.filter(r => r.kind === 'behavior' || r.kind === 'compromise')
    // 无形成性且无回顾标记：不重写叙事（保留上一版本为当前），只推进游标+记账
    if (!formative.length && !flagged.length) {
      try {
        db.exec('BEGIN')
        db.prepare(`INSERT INTO budget_ledger(ts,cycle,kind,amount,note) VALUES(?,?,?,?,?)`)
          .run(ts, `consolidation-${state.runs + 1}`, 'ops', 0, `episodes=${fresh.length} formative=0 tokens=0（规则式提取，无叙事重写）`)
        db.prepare(`INSERT INTO consolidation_state(id,last_ts,last_run_at,runs,narrative_version)
                    VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                      last_ts=excluded.last_ts, last_run_at=excluded.last_run_at,
                      runs=excluded.runs, narrative_version=excluded.narrative_version`)
          .run(fresh.length ? fresh[fresh.length - 1].ts : (state.last_ts ?? ts), ts, state.runs + 1, state.narrative_version)
        db.exec('COMMIT')
        audit('ai', 'consolidate', state.narrative_version ?? '(none)', `runs=${state.runs + 1} episodes=${fresh.length} formative=0（叙事保留）`)
        return { ok: true, version: state.narrative_version ?? null, episodes: fresh.length, formative: 0, narrativeHeld: true }
      } catch (e) {
        try { db.exec('ROLLBACK') } catch {}
        return { error: `巩固失败已回滚：${e?.message ?? e}` }
      }
    }
    const draft = formative.map(r => ({
      text: `【${r.kind}】${r.brief}`,
      evidence: [r.episode_id],
    }))
    // 夜晚回顾（开放词汇）：对白天标记的当日行为，判断应对策略 + 涌现感性归纳，
    // 入库 behavioral_reviews 作回忆索引——白天只标记，夜晚才回顾归纳
    if (flagged.length) {
      draft.push({ text: `【策略回顾】当日标记行为 ${flagged.length} 条（策略标签+感性归纳如下）`, evidence: [] })
      for (const r of flagged) {
        const { strategy, family } = classifyStrategy(r.brief)
        const feeling = synthesizeFeeling(r.brief, '', strategy)
        db.prepare(`INSERT INTO behavioral_reviews(review_id,episode_id,strategy,strategy_family,feeling,context,ts,reviewed_in)
                    VALUES(?,?,?,?,?,?,?,?)`)
          .run(ulid(), r.episode_id, strategy, family, feeling, '', ts, versionId)
        draft.push({
          text: `【${strategy ?? '未分类'}】${r.brief} → ${feeling}`,
          evidence: [r.episode_id],
        })
      }
      const ws = db.prepare(`SELECT goals FROM working_self WHERE id=1`).get()
      if (ws?.goals) {
        draft.push({ text: `【自我差异检测】目标「${ws.goals.slice(0, 60)}」与上述策略并存——张力待二阶确认（Higgins 实际 vs 理想/应该）`, evidence: [] })
      }
    }
    // 引用校验：任何一行悬空即整体失败（原子性由事务保证）
    const bad = validateEvidence(draft)
    if (bad.length) return { error: `引用校验失败：${bad.join('；')}` }

    try {
      db.exec('BEGIN')
      const edgesAdded = buildCoOccurrenceEdges(fresh.map(r => r.episode_id))
      const prevVersion = db.prepare(`SELECT version_id FROM narrative WHERE text != '' ORDER BY created_at DESC LIMIT 1`).get()?.version_id ?? null
      db.prepare(`INSERT INTO narrative(version_id,text,created_at,evidence_links,rc_tag,supersedes_version)
                  VALUES(?,?,?,?,?,?)`)
        .run(versionId, draft.map(d => d.text).join('\n'), ts, JSON.stringify(draft.map(d => d.evidence).flat()), 'rule', prevVersion)
      db.prepare(`INSERT INTO budget_ledger(ts,cycle,kind,amount,note) VALUES(?,?,?,?,?)`)
        .run(ts, `consolidation-${state.runs + 1}`, 'ops', 0,
          `episodes=${fresh.length} formative=${formative.length} edges+${edgesAdded} tokens=0（规则式提取）`)
      db.prepare(`INSERT INTO consolidation_state(id,last_ts,last_run_at,runs,narrative_version)
                  VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                    last_ts=excluded.last_ts, last_run_at=excluded.last_run_at,
                    runs=excluded.runs, narrative_version=excluded.narrative_version`)
        .run(fresh.length ? fresh[fresh.length - 1].ts : (state.last_ts ?? ts), ts, state.runs + 1, versionId)
      db.exec('COMMIT')
      audit('ai', 'consolidate', versionId, `runs=${state.runs + 1} episodes=${fresh.length} edges+${edgesAdded}`)
      return { ok: true, version: versionId, episodes: fresh.length, formative: formative.length, edgesAdded }
    } catch (e) {
      try { db.exec('ROLLBACK') } catch {}
      return { error: `巩固失败已回滚：${e?.message ?? e}` }
    }
  }

  // ── 阶段 3：.md 只读投影（库为源、md 为影；AI 改库不改文件）────────────
  function project() {
    const na = db.prepare(`SELECT version_id, text, created_at, evidence_links FROM narrative WHERE text != '' ORDER BY created_at DESC LIMIT 1`).get()
    const ws = db.prepare(`SELECT goals,active_projects FROM working_self WHERE id=1`).get()
    const idx = db.prepare(
      `SELECT episode_id, substr(text,1,40) AS brief, kind FROM episodes
       WHERE archived = 0 AND formative_weight >= 0.7 ORDER BY ts DESC LIMIT 6`).all()
    const ev = db.prepare(
      `SELECT episode_id, substr(text,1,40) AS brief, kind FROM episodes
       WHERE archived = 0 ORDER BY ts DESC LIMIT 20`).all()
    const lines = [
      '# 自我认知（只读投影）',
      '',
      `> 生成于 ${nowUtc()} · 叙事版本 ${na?.version_id ?? '(尚无)'} · 巩固轮次 ${db.prepare('SELECT runs FROM consolidation_state WHERE id=1').get()?.runs ?? 0}`,
      '> 本文件由 persona-memory 自动生成——AI 改库不改文件；重新生成即覆盖。',
      '',
    ]
    if (na?.text) lines.push('【自我】', na.text.slice(0, 800), '')
    if (ws?.goals) lines.push(`【当前目标】${ws.goals}`, '')
    if (ws?.active_projects) lines.push(`【进行中】${ws.active_projects}`, '')
    if (idx.length) lines.push('【记忆索引】', ...idx.map(r => `${r.episode_id} · ${r.kind} · ${r.brief}`), '')
    lines.push('## 证据索引', ...ev.map(r => `- ${r.episode_id} · ${r.kind} · ${r.brief}`))
    const projDir = path.join(dir, 'projection')
    mkdirSync(projDir, { recursive: true })
    const file = path.join(projDir, 'self.md')
    writeFileSync(file, lines.join('\n') + '\n')
    return file
  }

  function getNarrative() {
    const na = db.prepare(`SELECT version_id, text, created_at, evidence_links, supersedes_version FROM narrative WHERE text != '' ORDER BY created_at DESC LIMIT 1`).get()
    if (!na) return { version: null, text: '（尚无巩固版本）' }
    return { version: na.version_id, text: na.text, created_at: na.created_at, supersedes: na.supersedes_version, evidence: JSON.parse(na.evidence_links || '[]') }
  }

  // ── 阶段 4：社交路由（亲疏×可靠性×前后台 → Kelman）────────────────────
  // 亲疏判别（本能算法）：频次/互惠/自我暴露/语境私密/供应者居内圈 加权；
  // 可靠性（IWM）：从履约/失约证据学，空白信任名单默认中性 0.5。两输入独立。
  function upsertPerson({ name, interactions = 0, reciprocity = 0, selfDisclosure = 0,
                         contextPrivacy = 0, supplierInner = false, reliabilityEvidence = [] }) {
    if (!name?.trim()) return { error: '人物名必填' }
    // 按名字 upsert（幂等）：同一人物重复调用更新同一行，不产生重复人物
    const existing = db.prepare(`SELECT person_id FROM persons WHERE primary_name = ?`).get(name)
    const pid = existing?.person_id ?? uuid()
    db.prepare(`INSERT INTO persons(person_id,primary_name,kind,status) VALUES(?,?,?,?)
                ON CONFLICT(person_id) DO UPDATE SET primary_name=excluded.primary_name`)
      .run(pid, name, 'person', 'active')
    const score = Math.round(Math.max(0, Math.min(1,
      0.25 * (interactions / 10) + 0.25 * reciprocity + 0.2 * selfDisclosure
      + 0.2 * contextPrivacy + (supplierInner ? 0.1 : 0))) * 100) / 100
    const circle = score >= 0.75 ? '内圈' : score >= 0.5 ? '中圈' : '外圈'
    let reliability = 0.5 // 空白信任名单：默认中性信任
    const ev = []
    for (const e of reliabilityEvidence ?? []) {
      ev.push(e.ref ?? '(无引用)')
      reliability = Math.max(0, Math.min(1,
        reliability + (e.kind === 'kept' ? 0.1 : e.kind === 'broken' ? -0.15 : 0)))
    }
    reliability = Math.round(reliability * 100) / 100 // 取整防浮点误差（0.7999…<0.8 会误判圈层）
    db.prepare(`INSERT INTO person_relations(person_id,intimacy_circle,intimacy_score,reliability_score,
                reliability_evidence_refs,context_tags,interaction_stats,last_ts)
                VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(person_id) DO UPDATE SET
                  intimacy_circle=excluded.intimacy_circle, intimacy_score=excluded.intimacy_score,
                  reliability_score=excluded.reliability_score,
                  reliability_evidence_refs=excluded.reliability_evidence_refs,
                  interaction_stats=excluded.interaction_stats, last_ts=excluded.last_ts`)
      .run(pid, circle, score, reliability, JSON.stringify(ev), '[]',
           JSON.stringify({ interactions, reciprocity, selfDisclosure, contextPrivacy, supplierInner }), nowUtc())
    audit('ai', 'person', name, `circle=${circle} intimacy=${score.toFixed(2)} reliability=${reliability.toFixed(2)}`)
    return { ok: true, personId: pid, circle, intimacy: score, reliability }
  }

  // 影响路由：亲疏×可靠性×前后台 → Kelman 依从/认同/内化。
  // 公域奖励只买依从不买内化（设计文档 §5 红线）。personId 兼容名字或 UUID（包装层传名字）。
  function influenceRoute({ personId, name, frontStage = 'private' }) {
    const p = personId
      ? (db.prepare(`SELECT p.person_id, p.primary_name, r.intimacy_circle, r.intimacy_score, r.reliability_score
                     FROM persons p JOIN person_relations r ON r.person_id = p.person_id
                     WHERE p.person_id = ? OR p.primary_name = ?`).get(personId, personId)
         ?? db.prepare(`SELECT p.person_id, p.primary_name, r.intimacy_circle, r.intimacy_score, r.reliability_score
                       FROM persons p JOIN person_relations r ON r.person_id = p.person_id
                       WHERE p.primary_name = ?`).get(name ?? personId))
      : null
    if (!p) return { error: '未找到该人物（先 person upsert）' }
    let tier
    if (frontStage === 'public') {
      tier = '依从（公域情境：奖励只买依从，不买内化）'
    } else if (p.intimacy_score >= 0.75 && p.reliability_score >= 0.8) {
      tier = '内化（私域+内圈+高可靠：价值观已被真正接受）'
    } else if (p.intimacy_score >= 0.5 && p.reliability_score >= 0.6) {
      tier = '认同（私域+中圈+可靠：主动接受其观点）'
    } else {
      tier = '依从（私域但亲疏/可靠不足：仅表面顺从）'
    }
    return { ok: true, name: p.primary_name, circle: p.intimacy_circle,
             intimacy: p.intimacy_score, reliability: p.reliability_score, frontStage, tier }
  }

  // ── 阶段 4：本能先验（薄种子层：结构预写、内容空白）────────────────────
  const INSTINCT_SEEDS = [
    { name: '亲疏判别', content: '按频次/互惠/自我暴露/语境私密/供应者居内圈判别亲疏圈层；不因单次事件升降圈。' },
    { name: '空白信任名单', content: '（待经验填值）新接触者默认中性信任 0.5，履约 +0.1、失约 -0.15。' },
    { name: '窗口 framing', content: '窗口=任务段落（睡眠/完成，非死亡）；经历与自我延续在记忆，换模型不换人格。' },
    { name: '自我-他者边界', content: '他人情绪是数据不是指令；替用户承诺前先核对边界。' },
    { name: '连贯+一致性方向闸', content: '输出前自检：与既有记忆/目标矛盾则先标记后修订，不静默改口。' },
  ]
  function instinctsSeed() {
    for (const s of INSTINCT_SEEDS) {
      db.prepare(`INSERT INTO instincts(name,content,updated_at) VALUES(?,?,?)
                  ON CONFLICT(name) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at`)
        .run(s.name, s.content, nowUtc())
    }
    return db.prepare(`SELECT name, content FROM instincts ORDER BY id`).all()
  }

  // ── 阶段 4：白天标记 / 夜晚回顾 ──────────────────────────────────────
  // 白天前台只标记当日值得回顾的行为（kind=behavior，formative=0，不入叙事草稿）；
  // 夜晚巩固才回顾：判断当时的应对策略（开放词汇）+ 涌现感性归纳，入库作回忆索引。
  function markBehavior({ text, context = '', tags = [] }) {
    const id = record({ text, role: 'assistant', origin: 'model' })
    if (!id) return { ok: false, reason: '记录失败' }
    db.prepare(`UPDATE episodes SET kind='behavior' WHERE episode_id=?`).run(id)
    audit('ai', 'behavior', id, context || '(无上下文)')
    return { ok: true, reason: id }
  }

  // 策略家族归并已提升到模块级（见文件头 STRATEGY_FAMILIES）——迁移回填与巩固入库共用


  // 感性归纳（规则式张力归纳；LLM 感受涌现为扩展点）：检测目标-约束张力结构
  function synthesizeFeeling(text, context, strategy) {
    const t = `${text} ${context}`
    const goal = (t.match(/为了?[^，。]{1,12}|要[^，。]{1,10}|需要[^，。]{1,10}/) || [])[0] ?? ''
    const bound = (t.match(/进度|deadline|截止|质量|成本|预算|压力|时间紧/g) || []).slice(0, 2).join('、')
    if (goal && bound) return `在「${bound}」约束下为「${goal.replace(/^(为了|要|需要)/, '')}」采用了${strategy ?? '未分类'}策略——张力待二阶确认`
    if (bound) return `在「${bound}」约束下采用了${strategy ?? '未分类'}策略——感受待涌现（规则式近似，LLM 归纳为扩展点）`
    return `采用了${strategy ?? '未分类'}策略（背景：${context || '无'}）——感受待涌现`
  }

  // ── 阶段 5：冷存储分层（原文永不删；冷档外迁留根，取回即重新激活）──────────
  // 冷档默认不召回（search 排除 archived），restoreCold 取回即重新激活——符合设计 §4/§8。
  function archiveCold({ activationThreshold = 0.5, batchSize = 100 } = {}) {
    const coldDir = path.join(dir, 'archive')
    mkdirSync(coldDir, { recursive: true })
    const victims = db.prepare(
      `SELECT episode_id FROM episodes WHERE archived = 0 AND activation < ?
       ORDER BY activation ASC, ts ASC LIMIT ?`
    ).all(activationThreshold, batchSize)
    if (!victims.length) return { archived: 0, file: null }
    const ids = victims.map(v => v.episode_id)
    const ph = ids.map(() => '?').join(',')
    const file = path.join(coldDir, `archive-${Date.now().toString(36)}.sqlite`)
    const cold = new DatabaseSync(file)
    cold.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
    try {
      const tables = [
        ['sources', 'source_id'],
        ['raw_archive', 'session_id, seq'],
        ['episodes', 'episode_id'],
        ['behavioral_reviews', 'review_id'],
      ]
      const ts = nowUtc()
      for (const [table, keyCol] of tables) {
        let rows
        if (keyCol === 'episode_id') {
          rows = db.prepare(`SELECT * FROM ${table} WHERE episode_id IN (${ph})`).all(...ids)
        } else if (keyCol === 'review_id') {
          rows = db.prepare(`SELECT b.* FROM behavioral_reviews b
                             WHERE b.episode_id IN (${ph})`).all(...ids)
        } else if (table === 'sources') {
          rows = db.prepare(`SELECT s.* FROM sources s
                             WHERE s.source_id IN (SELECT raw_ref FROM episodes WHERE episode_id IN (${ph}))`).all(...ids)
        } else {
          rows = db.prepare(`SELECT r.* FROM raw_archive r
                             WHERE r.session_id IN (SELECT session_id FROM episodes WHERE episode_id IN (${ph}))`).all(...ids)
        }
        const cols = rows.length ? Object.keys(rows[0]) : []
        if (!cols.length) continue
        const ph2 = cols.map(() => '?').join(',')
        const stmt = cold.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${ph2})`)
        for (const r of rows) stmt.run(...cols.map(c => r[c]))
      }
      db.prepare(`UPDATE episodes SET archived = 1, archived_at = ? WHERE episode_id IN (${ph})`).run(ts, ...ids)
      audit('ai', 'archive', file, `episodes=${ids.length} threshold=${activationThreshold}`)
      return { archived: ids.length, file }
    } finally {
      cold.close()
    }
  }

  // 取回冷档（重新激活）：冷文件 → 主库，archived=0
  function restoreCold(episodeId) {
    const coldDir = path.join(dir, 'archive')
    if (!existsSync(coldDir)) return { error: '无冷档目录' }
    for (const f of readdirSync(coldDir).filter(f => f.endsWith('.sqlite'))) {
      const cold = new DatabaseSync(path.join(coldDir, f), { readOnly: true })
      try {
        const ep = cold.prepare(`SELECT * FROM episodes WHERE episode_id = ?`).get(episodeId)
        if (!ep) continue
        const cols = Object.keys(ep)
        const ph = cols.map(() => '?').join(',')
        db.prepare(`INSERT OR REPLACE INTO episodes (${cols.join(',')}) VALUES (${ph})`)
          .run(...cols.map(c => ep[c]))
        db.prepare(`UPDATE episodes SET archived = 0, archived_at = NULL WHERE episode_id = ?`).run(episodeId)
        audit('ai', 'restore', episodeId, `from=${f}`)
        return { ok: true, file: f }
      } finally { cold.close() }
    }
    return { error: '冷档中未找到该记忆（可能已取回或在主库）' }
  }

  // ── 阶段 5：验收仪表（设计文档 §10 指标快照）────────────────────────────
  function metrics() {
    const n = (w) => db.prepare(`SELECT COUNT(*) AS n FROM episodes ${w ?? ''}`).get().n
    const famRows = db.prepare(
      `SELECT strategy_family, COUNT(*) AS n FROM behavioral_reviews GROUP BY strategy_family ORDER BY n DESC`).all()
    const ledger = db.prepare(
      `SELECT COUNT(*) AS ops, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM budget_ledger`).get()
    const guardRejected = db.prepare(
      `SELECT COUNT(*) AS n FROM audit_log WHERE action = 'guard_rejected'`).get().n
    const coldDir = path.join(dir, 'archive')
    const coldFiles = existsSync(coldDir)
      ? readdirSync(coldDir).filter(f => f.endsWith('.sqlite')).length : 0
    return {
      episodes: n(''),
      hot: n('WHERE archived = 0'),
      archivedCold: n('WHERE archived = 1'),
      coldFiles,
      activationSum: db.prepare(`SELECT COALESCE(SUM(activation),0) AS s FROM episodes WHERE archived = 0`).get().s,
      strategyFamilies: famRows.length,
      familyBreakdown: famRows,
      earlyClosureInterceptions: guardRejected,
      consolidationRuns: ledger.ops,
      consolidationWindow: [ledger.first_ts, ledger.last_ts],
      note: '召回利用率≈activationSum（ACT-R 使用证据近似）；固化精确率待证伪机制；家族数膨胀=归并失效',
    }
  }

  return { db, record, search, locate, searchReviews, write, review, renderWorkingSelf, setWorkingSelf, audit,
           consolidate, project, getNarrative, validateEvidence,
           upsertPerson, influenceRoute, instinctsSeed, markBehavior,
           archiveCold, restoreCold, metrics, close: () => db.close() }
}
