import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pm-load-'))
const stubDir = path.join(tmp, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib')
mkdirSync(stubDir, { recursive: true })
// 回归护栏：真实 dsh-tools 0.3.0-rc.5 要求 object output schema 必须显式声明
// additionalProperties，且属性 spec 必须带 type（2026-12-24 第三次测试暴露的静默失败）。
writeFileSync(path.join(stubDir, 'index.js'), `
export const defineTool = (c) => {
  const check = (s, p) => {
    if (s && typeof s === 'object' && s.type === 'object') {
      if (typeof s.additionalProperties !== 'boolean') throw new Error(p + '.additionalProperties must be explicitly true or false')
      for (const [k, v] of Object.entries(s.properties || {})) check(v, p + '.' + k)
    } else if (s && typeof s === 'object' && !s.type) {
      throw new Error(p + ' property spec needs a type')
    }
    if (s && typeof s === 'object' && s.type === 'array' && s.items) check(s.items, p + '.items')
  }
  if (c.output?.schema) check(c.output.schema, 'schema')
  return c
}`)
process.resourcesPath = tmp

const { apply } = await import('./index.js')
let pass = 0, fail = 0
const ok = (c, m) => { c ? pass++ : fail++; console.log(c ? 'ok  ' : 'FAIL', m) }

function makeCtx(withSystemPrompt) {
  const listeners = {}, tools = [], sections = []
  return {
    listeners, tools, sections,
    on: (ev, cb) => { listeners[ev] = cb; return () => {} },
    inject: (deps, cb) => {
      const c = {}
      if (deps.includes('tools')) c.tools = { register: (t) => { tools.push(t); return () => {} } }
      if (withSystemPrompt && deps.includes('systemPrompt')) c.systemPrompt = { section: (s) => { sections.push(s) } }
      cb(c)
    },
  }
}

// 情形1：两个服务都可用
const c1 = makeCtx(true)
apply(c1, { dataDir: path.join(tmp, 'd1') })
ok(c1.tools.length === 4, '双服务：注册 4 工具')
ok(c1.sections.length === 1 && c1.sections[0].name === 'persona:working-self', '双服务：注册 working-self 段')
ok(typeof c1.sections[0].text === 'function', '注入 text 为函数')
// 真实事件形态（0.3.0-rc.5 实测：回调签名 (session, event)；文本在 data.content[] / data.message.content[]）
const S1 = { header: { id: 'session-test-1' } }
c1.listeners['session/event'](S1, { type: 'user/message', seq: 14, data: { content: [{ type: 'text', text: '我们今天决定测试插件' }], source: { kind: 'user', rpcId: 'r1' } } })
c1.listeners['session/event'](S1, { type: 'user/message', seq: 15, data: { content: [{ type: 'text', text: '<system-reminder>2026-12-24</system-reminder>' }], source: { kind: 'latest-reminder' } } })
c1.listeners['session/event'](S1, { type: 'assistant/message', seq: 21, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '内心独白' }, { type: 'text', text: '好的，已记下测试插件这件事。' }] } } })
const st = await c1.tools.find(t => t.name === 'memory_review').execute({ action: 'status' })
ok(/episodes=2/.test(st.result), '事件已记录为 episode（真人1条+助手1条，注入过滤、reasoning排除）')
const w = await c1.tools.find(t => t.name === 'memory_write').execute({ text: '记住这个测试点' })
ok(w.ok, 'memory_write 可用')
const s = await c1.tools.find(t => t.name === 'memory_search').execute({ query: '测试点' })
ok(s.items.length > 0, 'memory_search 命中')

// set_self：working_self 写入通道（修复「注入永远为空」的设计缺口）
const ss = await c1.tools.find(t => t.name === 'memory_review').execute({ action: 'set_self', goals: '第三次测试收尾' })
ok(/已更新工作自我/.test(ss.result), 'set_self 写入 working_self')
ok(/第三次测试收尾/.test(c1.sections[0].text()), 'working-self 注入段渲染出目标')

// person wrapper 键映射护栏：snake_case 参数必须正确映射到引擎 camelCase（真机三轮抓到的错配）
const p = await c1.tools.find(t => t.name === 'memory_review').execute({
  action: 'person', person_name: '测试粉丝', interactions: 9, reciprocity: 0.9,
  self_disclosure: 0.8, context_privacy: 0.7, supplier_inner: true,
  reliability_evidence: [{ kind: 'kept' }, { kind: 'kept' }, { kind: 'kept' }],
})
ok(p.result?.circle === '内圈' && p.result?.intimacy === 0.85 && p.result?.reliability === 0.8,
  `person wrapper 键映射正确（实际 circle=${p.result?.circle} intimacy=${p.result?.intimacy} reliability=${p.result?.reliability}）`)
const p2 = await c1.tools.find(t => t.name === 'memory_review').execute({
  action: 'influence', person_name: '测试粉丝', front_stage: 'private',
})
ok(p2.result?.tier?.startsWith('内化'), `influence wrapper 按名字路由（实际 ${p2.result?.tier}）`)

// reviews wrapper 护栏：解构漏 query/maxItems 曾致 ReferenceError（真机抓到）
const rv = await c1.tools.find(t => t.name === 'memory_review').execute({ action: 'reviews', query: '内化' })
ok(Array.isArray(rv.result), `reviews wrapper 解构完整（实际 ${JSON.stringify(rv.result).slice(0, 60)}）`)

// 情形2：systemPrompt 缺席——应降级不崩，工具仍可用
let threw = false
const c2 = makeCtx(false)
try { apply(c2, { dataDir: path.join(tmp, 'd2') }) } catch (e) { threw = true; console.log('threw:', e.message) }
ok(!threw, 'systemPrompt 缺席：apply 不抛异常')
ok(c2.tools.length === 4, 'systemPrompt 缺席：工具仍注册')
ok(c2.sections.length === 0, 'systemPrompt 缺席：注入段被安全跳过')

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
