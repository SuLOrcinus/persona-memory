/**
 * index.js — dsh 接线层（薄）：动态解析 dsh-tools、注册工具与监听，逻辑全在 engine.js。
 * 结构照本机 teleai-tools 模板：export name/inject/apply + cordis.patch.yml + dsh.bundle.patch。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createEngine } from './engine.js'

// 本地 link 包在 profile 模块图之外，从运行中的安装目录解析 dsh-tools。
const candidates = [
  process.env.DSH_INSTALL_DIR && path.join(path.dirname(process.env.DSH_INSTALL_DIR), 'dsh-tools', 'lib', 'index.js'),
  process.resourcesPath && path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'),
].filter(Boolean)
let defineTool
let lastErr
for (const c of candidates) {
  try { ;({ defineTool } = await import(pathToFileURL(c).href)); break } catch (e) { lastErr = e }
}
if (typeof defineTool !== 'function') throw new Error(`cannot load dsh-tools: ${lastErr?.message}`)

export const name = 'persona-memory'
// 不声明静态 inject 硬依赖（硬声明在缺服务时会拖垮整组解析）；一律用 ctx.inject 可选消费。

// 从 session/event 提取文本。0.3.0-rc.5 实测：回调签名为 (session, event)，
// 事件为 {type, seq, time, data}；user 文本在 data.content[]，assistant 文本在 data.message.content[]。
function parseEvent(ev) {
  if (!ev || typeof ev !== 'object') return null
  const type = ev.type ?? ''
  if (type !== 'user/message' && type !== 'assistant/message') return null
  const d = ev.data ?? {}
  // 系统注入的伪 user 消息（latest-reminder 等）不是真人发言，不入库
  if (type === 'user/message' && d.source?.kind && d.source.kind !== 'user') return null
  const content = Array.isArray(d.content) ? d.content : (Array.isArray(d.message?.content) ? d.message.content : null)
  if (!content) return null
  const text = content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
  if (!text) return null
  return {
    text,
    sessionId: ev.sessionId ?? ev.session?.id ?? 'unknown',
    seq: ev.seq ?? null,
    role: type === 'user/message' ? 'user' : 'assistant',
    speakerId: d.source?.rpcId ?? d.message?.id ?? null,
  }
}

export function apply(ctx, config = {}) {
  const engine = createEngine(config.dataDir, { consolidation: config.consolidation })
  const disposers = []
  const json = (v) => [{ type: 'text', text: JSON.stringify(v) }]

  // 微周期：轮次边界记录（规则抽取，零模型成本；事件系统不可用时降级）
  try {
    disposers.push(ctx.on('session/event', (session, event) => {
      try {
        const p = parseEvent(event)
        if (p) engine.record({ text: p.text, sessionId: session?.header?.id ?? p.sessionId, seq: p.seq, role: p.role, speakerId: p.speakerId })
      } catch { /* 不阻断主流程 */ }
    }))
  } catch { /* 事件订阅失败则仅跳过记录，不影响其余功能 */ }

  // 工具注册：tools 服务就位后执行（可选消费，不硬声明依赖）
  ctx.inject(['tools'], (c) => {
    if (!c?.tools) return
    const reg = (tool) => {
      try {
        disposers.push(c.tools.register(defineTool(tool)))
      } catch (e) {
        // 单工具定义不合规（如 output schema 缺 additionalProperties）不拖垮其余工具
        console.error(`[persona-memory] register ${tool.name} failed: ${e?.message ?? e}`)
      }
    }

    reg({
      name: 'memory_search',
      description: '按关键词检索记忆，返回要点+定位ref；要原文再用 memory_locate。没搜到会明说，不编造。',
      parameters: { query: { type: 'string', required: true }, maxItems: { type: 'number' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { items: { type: 'array', items: { type: 'json' } }, note: { type: 'string' } } }, render: (_a, v) => json(v) },
      async execute({ query, maxItems = 8 }) {
        const items = engine.search({ query, maxItems })
        return { items, note: items.length ? `命中 ${items.length} 条（via=联想 的是联想扩散命中）` : '没翻到，别编。' }
      },
    })

    reg({
      name: 'memory_locate',
      description: '按 ref 取记忆原文（第 xx 句），不读整体上下文。',
      parameters: { ref: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: v.text }] },
      async execute({ ref }) { return { text: engine.locate(ref) } },
    })

    reg({
      name: 'memory_write',
      description: '写入一条记忆（经历/偏好/约定/观察）。写守卫拦截乱码/超长/注入块；可带别名便于检索。',
      parameters: {
        text: { type: 'string', required: true },
        kind: { type: 'string' }, speaker_id: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, reason: { type: 'string' } } }, render: (_a, v) => json(v) },
      async execute({ text, kind = 'observation', speaker_id, aliases = [] }) {
        return engine.write({ text, kind, speakerId: speaker_id, aliases })
      },
    })

    reg({
      name: 'memory_review',
      description: '记忆库状态与结构管理（action: status/registry/propose/set_self/consolidate/project/narrative/person/influence/instincts/mark_behavior/reviews/archive/restore/metrics）。schema 新建须有理由并过反重复检查。set_self 写 working_self；consolidate 跑夜间巩固；project 生成 .md 投影；narrative 读叙事；person 建/更新人物亲疏+可靠性；influence 查影响路由；instincts 读本能先验；mark_behavior 白天标记行为；reviews 检索行为回顾索引；archive 冷存储外迁（activation_threshold/batch）；restore 取回冷档重新激活；metrics 验收仪表快照（召回/家族数/拦截/成本）。',
      parameters: { action: { type: 'string', required: true }, name: { type: 'string' }, justification: { type: 'string' }, goals: { type: 'string' }, active_projects: { type: 'string' },
        person_name: { type: 'string' }, interactions: { type: 'number' }, reciprocity: { type: 'number' }, self_disclosure: { type: 'number' }, context_privacy: { type: 'number' }, supplier_inner: { type: 'boolean' }, reliability_evidence: { type: 'array', items: { type: 'json' } }, front_stage: { type: 'string' }, context: { type: 'string' }, query: { type: 'string' }, maxItems: { type: 'number' }, archive_threshold: { type: 'number' }, archive_batch: { type: 'number' }, restore_ref: { type: 'string' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'json' } } }, render: (_a, v) => [{ type: 'text', text: typeof v.result === 'string' ? v.result : JSON.stringify(v.result) }] },
      async execute({ action, name, justification, goals, active_projects, person_name, interactions, reciprocity, self_disclosure, context_privacy, supplier_inner, reliability_evidence, front_stage, context, text, query, maxItems, archive_threshold, archive_batch, restore_ref }) {
        if (action === 'set_self') {
          engine.setWorkingSelf({ goals, active_projects })
          return { result: `已更新工作自我：goals=${goals ?? '(空)'} active_projects=${active_projects ?? '(空)'}` }
        }
        if (action === 'consolidate') return { result: engine.consolidate() }
        if (action === 'project') return { result: `投影已生成：${engine.project()}` }
        if (action === 'narrative') return { result: engine.getNarrative() }
        if (action === 'person') {
          return { result: engine.upsertPerson({
            name: person_name ?? name,
            interactions, reciprocity,
            selfDisclosure: self_disclosure,
            contextPrivacy: context_privacy,
            supplierInner: supplier_inner,
            reliabilityEvidence: reliability_evidence,
          }) }
        }
        if (action === 'influence') return { result: engine.influenceRoute({ personId: person_name, name: person_name, frontStage: front_stage }) }
        if (action === 'instincts') return { result: engine.instinctsSeed() }
        if (action === 'mark_behavior') return { result: engine.markBehavior({ text, context }) }
        if (action === 'reviews') return { result: engine.searchReviews({ query, maxItems }) }
        if (action === 'archive') return { result: engine.archiveCold({ activationThreshold: archive_threshold, batchSize: archive_batch }) }
        if (action === 'restore') return { result: engine.restoreCold(restore_ref) }
        if (action === 'metrics') return { result: engine.metrics() }
        return { result: engine.review({ action, name, justification }) }
      },
    })
  })

  // 注入：工作自我（systemPrompt 可选，缺席不报错；text 传函数动态求值）
  ctx.inject(['systemPrompt'], (c) => {
    if (!c?.systemPrompt) return
    c.systemPrompt.section({
      name: 'persona:working-self',
      order: 50,
      text: () => engine.renderWorkingSelf(config.inject?.maxChars ?? 1600),
    })
  })

  return () => disposers.forEach(d => d?.())
}
export default apply
