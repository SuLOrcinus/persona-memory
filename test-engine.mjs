import { createEngine } from './engine.js'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(os.tmpdir(), 'pm-test-'))
const e = createEngine(dir)
let pass = 0, fail = 0
const ok = (c, m) => { c ? pass++ : fail++; console.log(c ? 'ok  ' : 'FAIL', m) }

// write + search(别名) + locate(原文)
const w = e.write({ text: '我喜欢用星空蓝配色', kind: 'preference', aliases: ['配色', '颜色'] })
ok(w.ok, 'write ok')
ok(e.search({ query: '配色' }).some(r => r.ref === w.reason), 'search 别名命中')
ok(e.search({ query: '星空蓝' }).length > 0, 'search 子串命中')
ok(/星空蓝/.test(e.locate(w.reason)), 'locate 返回原文')
ok(e.search({ query: '不存在的词xyz' }).length === 0, 'search 空结果（诚实空）')

// 写守卫
ok(!e.write({ text: '锟斤拷' }).ok, '乱码拒收')
ok(!e.write({ text: '【记忆·核心】x' }).ok, '注入结构拒收')
ok(!e.write({ text: 'x'.repeat(600) }).ok, '超长拒收')
ok(!e.write({ text: '' }).ok, '空内容拒收')

// review
ok(/episodes=\d+/.test(e.review({ action: 'status' })), 'review status')
ok(e.review({ action: 'propose', name: 'v1' }) === '新建须有 justification', 'propose 需理由')
ok(/已登记/.test(e.review({ action: 'propose', name: 'v1', justification: '测试' })), 'propose 登记')
ok(e.review({ action: 'propose', name: 'v1', justification: '重复' }) === '已存在同名结构，拒绝', 'propose 反重复')

// working self
e.setWorkingSelf({ goals: '孵化人格' })
ok(/孵化人格/.test(e.renderWorkingSelf()), 'working_self 注入渲染')

// record（轮次捕获）
const rid = e.record({ text: '用户说：今天决定先写 MVP', sessionId: 's1', seq: 1, role: 'user' })
ok(!!rid, 'record 返回 id')
ok(e.search({ query: 'MVP' }).length > 0, 'record 可检索')

// ── 阶段 2：联想扩散 + 激活加权 + 记忆索引门户 ──
// 联想建边：两条共享别名「星空蓝」的记忆互连
const a1 = e.write({ text: '阶段二：用户偏好星空蓝主题', kind: 'preference', aliases: ['星空蓝'] })
const a2 = e.write({ text: '阶段二：星空蓝方案已立项', kind: 'decision', aliases: ['星空蓝'] })
ok(a1.ok && a2.ok, '阶段2：两条共享别名的记忆写入')
const edgeN = e.db.prepare(`SELECT COUNT(*) n FROM edges WHERE edge_type='co-occurs'`).get().n
ok(edgeN >= 1, `阶段2：co-occurs 联想边自动建立（${edgeN} 条）`)

// 联想扩散：字面只命中 a1，a2 应经「星空蓝」联想带出
const d1 = e.search({ query: '阶段二：用户偏好' })
const a2Hit = d1.find(r => r.ref === a2.reason)
ok(!!a2Hit, '阶段2：联想扩散带出共享别名的记忆')
ok(a2Hit?.via === '联想（1跳）', `阶段2：联想命中标注 via（实际 ${a2Hit?.via}）`)

// 激活加权：locate 使用即加权，浮出顺序改变
const b1 = e.write({ text: '阶段二：旧决定甲', kind: 'decision' })
const b2 = e.write({ text: '阶段二：旧决定乙', kind: 'decision' })
const before = e.search({ query: '阶段二：旧决定' }).map(r => r.ref)
e.locate(b1.reason) // 使用甲
const after = e.search({ query: '阶段二：旧决定' }).map(r => r.ref)
ok(before[0] === b2.reason && after[0] === b1.reason,
  `阶段2：locate 使用后激活加权改变浮出顺序（${before[0] === b2.reason ? '使用前甲靠后' : '顺序异常'} → ${after[0] === b1.reason ? '使用后甲置顶' : '未置顶'}）`)

// 记忆索引门户：形成性记忆（决定）进入 working-self 渲染
const wsText = e.renderWorkingSelf()
ok(/【记忆索引】/.test(wsText), '阶段2：working-self 含【记忆索引】门户')
ok(new RegExp(a2.reason).test(wsText), '阶段2：索引含形成性记忆 ref（按索引直达）')

// 诚实：联想不编造——无关查询仍空
ok(e.search({ query: '不存在的词xyz' }).length === 0, '阶段2：联想不编造（空仍诚实）')

// ── 阶段 3：夜间巩固 + .md 只读投影 ──
const e3 = createEngine(path.join(dir, 'p3'), { consolidation: { enabled: true } })
const w1 = e3.write({ text: '阶段三：用户决定改用深色模式', kind: 'decision', aliases: ['深色模式'] })
const w2 = e3.write({ text: '阶段三：深色模式与深空灰是同一套设计语言', kind: 'observation' })
ok(w1.ok && w2.ok, '阶段3：两条记忆写入（一条带别名一条不带）')

// 巩固首轮：处理全部新料 → 叙事新版本 + 预算账本 + 游标
const c1 = e3.consolidate()
ok(c1.ok && /version/.test(JSON.stringify(c1)), `阶段3：首轮巩固产出叙事版本（${c1.error ?? c1.version ?? '无'}）`)
const narr1 = e3.getNarrative()
ok(narr1.version && /【decision】/.test(narr1.text), '阶段3：叙事草稿含形成性记忆条目（带 kind 标签）')
ok(narr1.evidence.length > 0, `阶段3：叙事带证据链接（${narr1.evidence.length} 条）`)
const ledger1 = e3.db.prepare(`SELECT * FROM budget_ledger`).all()
ok(ledger1.length === 1 && ledger1[0].kind === 'ops', '阶段3：预算账本记账（ops，零 token）')
const cursor1 = e3.db.prepare(`SELECT runs, narrative_version FROM consolidation_state WHERE id=1`).get()
ok(cursor1?.runs === 1 && cursor1?.narrative_version === narr1.version, '阶段3：巩固游标推进（runs=1，narrative_version 指向最新）')

// 引用校验：悬空引用必须被拒（validateEvidence 直接单测）
const good = e3.validateEvidence([{ text: '【decision】有据条目', evidence: [w2.reason] }])
ok(good.length === 0, '阶段3：有效证据引用通过校验')
const dangling = e3.validateEvidence([
  { text: '【decision】无证据条目', evidence: [] },
  { text: '【decision】悬空证据', evidence: ['nonexistent-ref'] },
])
ok(dangling.length === 2, `阶段3：无引用+悬空引用均被拒（实际拒 ${dangling.length} 条：${dangling.join('；').slice(0, 60)}）`)

// .md 只读投影
const proj = e3.project()
const fs = await import('node:fs')
const md = fs.readFileSync(proj, 'utf8')
ok(/# 自我认知（只读投影）/.test(md), '阶段3：投影文件生成')
ok(/【自我】/.test(md) && /证据索引/.test(md) && /生成于/.test(md), '阶段3：投影含自我/证据索引/版本头')
ok(new RegExp(w2.reason).test(md), '阶段3：投影含证据索引条目（ref 可回溯）')

// 巩固游标已推进到 w2 之后 → 无新料（诚实跳过）
const c3 = e3.consolidate()
ok(c3.skipped === '无新料（夜间闲时才有新料才触发）', '阶段3：无新料时诚实跳过')

// 有新料但无形成性材料 → 叙事保留（不空版本覆盖），游标仍推进
const obs = e3.write({ text: '阶段三：纯观察条目无形成性' })
const c4 = e3.consolidate()
ok(c4.narrativeHeld === true && c4.formative === 0, '阶段3：纯观察新料时叙事保留（narrativeHeld）')
ok(e3.db.prepare(`SELECT count(*) n FROM narrative WHERE text != ''`).get().n === 1, '阶段3：叙事版本数不因无料轮次增加（防空版本覆盖）')

// ── 阶段 4：社交路由 + 本能先验 + 白天标记/夜晚自检 ──
const p1 = e3.upsertPerson({ name: '铁杆粉丝', interactions: 9, reciprocity: 0.9, selfDisclosure: 0.8, contextPrivacy: 0.7, supplierInner: true, reliabilityEvidence: [{ kind: 'kept', ref: w2.reason }, { kind: 'kept' }, { kind: 'kept' }] })
ok(p1.ok && p1.circle === '内圈', `阶段4：亲疏判别（内圈，实际 ${p1.circle}）`)
ok(p1.reliability === 0.8, `阶段4：履约×3 → 可靠性 0.8（IWM 从履约学）`)
const p2 = e3.upsertPerson({ name: '陌生路人', interactions: 1 })
ok(p2.circle === '外圈' && p2.reliability === 0.5, '阶段4：低互动外圈 + 空白信任中性 0.5')
const r1 = e3.influenceRoute({ personId: p1.personId, frontStage: 'private' })
ok(r1.ok && r1.tier.startsWith('内化'), `阶段4：私域内圈高可靠 → 内化（实际 ${r1.tier}）`)
const r2 = e3.influenceRoute({ personId: p1.personId, frontStage: 'public' })
ok(/依从/.test(r2.tier) && /公域/.test(r2.tier), '阶段4：公域奖励只买依从不买内化（红线）')
const r3 = e3.influenceRoute({ personId: '铁杆粉丝', frontStage: 'private' }) // 按名字查（包装层传名字）
ok(r3.ok && r3.tier.startsWith('内化'), '阶段4：influence 按人物名查询（包装层兼容）')

// 幂等性：同名 upsert 更新同一行（放在影响路由断言后，避免覆盖可靠性影响断言）
const p1again = e3.upsertPerson({ name: '铁杆粉丝', interactions: 9, reciprocity: 0.9, selfDisclosure: 0.8, contextPrivacy: 0.7, supplierInner: true, reliabilityEvidence: [{ kind: 'kept' }, { kind: 'kept' }, { kind: 'kept' }] })
ok(p1again.personId === p1.personId, '阶段4：同名 upsert 幂等（同一 personId 更新不新增）')
ok(e3.db.prepare(`SELECT count(*) n FROM persons WHERE primary_name='铁杆粉丝'`).get().n === 1, '阶段4：同名不产生重复人物行')
const seeds = e3.instinctsSeed()
ok(seeds.length === 5 && seeds.some(s => s.name === '亲疏判别'), '阶段4：本能先验种子 5 条（结构预写、内容空白）')
// 白天标记多策略行为（开放词汇：妥协/坚持/回避…不做数量限制）→ 夜晚回顾入库
const mc1 = e3.markBehavior({ text: '阶段四：为赶进度疑似妥协了质量标准', context: 'deadline' })
const mc2 = e3.markBehavior({ text: '阶段四：面对不合理需求坚持了原方案没退', context: '粉丝要求' })
const mc3 = e3.markBehavior({ text: '阶段四：绕开了棘手的群规问题', context: '群管理' })
ok(mc1.ok && mc2.ok && mc3.ok, '阶段4：三种行为标记（妥协/坚持/回避）')
const c5 = e3.consolidate()
const reviews = e3.db.prepare(`SELECT strategy, feeling FROM behavioral_reviews ORDER BY ts`).all()
ok(reviews.length === 3, `阶段4：三条行为回顾入库（实际 ${reviews.length}）`)
ok(reviews[0]?.strategy === '妥协' && reviews[1]?.strategy === '坚持' && reviews[2]?.strategy === '回避',
  `阶段4：策略标签开放判别（实际 ${reviews.map(r => r.strategy).join('/')}）`)
ok(reviews[0]?.feeling?.includes('张力'), '阶段4：感性归纳涌现（含张力结构）')
const narr = e3.getNarrative()
ok(/【策略回顾】/.test(narr.text) && /【妥协】/.test(narr.text) && /【坚持】/.test(narr.text) && /【回避】/.test(narr.text),
  '阶段4：叙事含策略回顾（多策略标签）')
const revSearch = e3.searchReviews({ query: '妥协' })
ok(revSearch.length === 1 && revSearch[0].type === 'strategy', '阶段4：reviews 按策略词检索回忆索引')
const revSearch2 = e3.searchReviews({ query: '张力' })
ok(revSearch2.length >= 1, '阶段4：reviews 按感受词检索')

// ── 家族归并（两层标记防词汇碎片化）──
const famReviews = e3.db.prepare(`SELECT review_id, strategy, strategy_family FROM behavioral_reviews ORDER BY ts`).all()
ok(famReviews[0]?.strategy_family === '退让族' && famReviews[1]?.strategy_family === '坚持族' && famReviews[2]?.strategy_family === '回避族',
  `阶段4：raw 标签归并到家族（实际 ${famReviews.map(r => r.strategy_family).join('/')}）`)
const mc4 = e3.markBehavior({ text: '阶段四：面对催稿让步了原定的深度', context: 'deadline' })
const c6 = e3.consolidate()
const famRow = e3.db.prepare(`SELECT strategy, strategy_family FROM behavioral_reviews WHERE episode_id=?`).get(mc4.reason)
ok(famRow?.strategy === '妥协' && famRow?.strategy_family === '退让族', '阶段4：让步（近义）→ raw 归退让族')
const famSearch = e3.searchReviews({ query: '让步' }) // 近义词召回同族全部条目
ok(famSearch.length >= 2 && famSearch.every(r => r.brief.includes('退让族')),
  `阶段4：近义词「让步」召回同族全部（实际 ${famSearch.length} 条，全标退让族）`)
const famSearch2 = e3.searchReviews({ query: '妥协' })
ok(famSearch2.length >= 2, `阶段4：「妥协」召回完整（妥协+让步，实际 ${famSearch2.length} 条）`)
const otherRow = e3.markBehavior({ text: '阶段四：尝试了全新的应对方式' })
const c7 = e3.consolidate()
const otherFam = e3.db.prepare(`SELECT strategy_family FROM behavioral_reviews WHERE episode_id=?`).get(otherRow.reason)
ok(otherFam?.strategy_family === '其他', '阶段4：未命中词表归「其他」不硬编')

// 回填幂等：NULL 掉一行家族 → 新引擎实例启动应回填（真机抓到迁移只加列不回填）
e3.db.prepare(`UPDATE behavioral_reviews SET strategy_family=NULL WHERE review_id=?`).run(famReviews[0].review_id)
const e3b = createEngine(path.join(dir, 'p3'), { consolidation: { enabled: true } })
const backfilled = e3b.db.prepare(`SELECT strategy_family FROM behavioral_reviews WHERE review_id=?`).get(famReviews[0].review_id)
ok(backfilled?.strategy_family === '退让族', `阶段4：NULL 家族行启动回填（实际 ${backfilled?.strategy_family}）`)

// ── 阶段 5：冷存储分层 + 验收仪表 ──
const s1 = e3.write({ text: '阶段五：热记忆条目（会被召回）', kind: 'observation' })
const s2 = e3.write({ text: '阶段五：从未被使用的低激活记忆', kind: 'observation' })
e3.locate(s1.reason) // 使用一次 → 激活提升；s2 从没被用过 → activation=0
const arch = e3.archiveCold({ activationThreshold: 0.3, batchSize: 10 })
ok(arch.archived >= 1, `阶段5：冷存储外迁（实际 ${arch.archived} 条）`)
ok(arch.file && fs.existsSync(arch.file), '阶段5：冷档文件存在（原文外迁留根）')
ok(e3.db.prepare(`SELECT archived FROM episodes WHERE episode_id=?`).get(s2.reason)?.archived === 1, '阶段5：冷档条目标记 archived=1')
const coldSearch = e3.search({ query: '从未被使用' })
ok(coldSearch.length === 0, '阶段5：冷档默认不召回（search 排除 archived）')
const restored = e3.restoreCold(s2.reason)
ok(restored.ok, `阶段5：取回冷档重新激活（实际 ${restored.error ?? 'ok'}）`)
ok(e3.db.prepare(`SELECT archived FROM episodes WHERE episode_id=?`).get(s2.reason)?.archived === 0, '阶段5：取回后 archived=0')
const hotSearch = e3.search({ query: '从未被使用' })
ok(hotSearch.length === 1, '阶段5：取回后重新可召回')
const m = e3.metrics()
ok(m.hot + m.archivedCold === m.episodes, '阶段5：metrics 冷热账平')
ok(m.strategyFamilies >= 1 && Array.isArray(m.familyBreakdown), `阶段5：metrics 家族数（实际 ${m.strategyFamilies}）`)
ok(typeof m.earlyClosureInterceptions === 'number', '阶段5：metrics 早闭拦截计数')
ok(m.consolidationRuns >= 1, '阶段5：metrics 巩固轮次（每周期成本）')

const wsText4 = e3.renderWorkingSelf()
ok(/【本能先验】/.test(wsText4) && /亲疏判别/.test(wsText4), '阶段5：本能先验（结构层）不受冷存储影响仍注入')

console.log(`\n${pass} passed, ${fail} failed`)
e.close()
process.exit(fail ? 1 : 0)
