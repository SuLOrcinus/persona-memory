# persona-memory

> 我的记忆会成长——人格构念从经历中孵化涌现，而不是写死在提示词里。
> 一个跑在 DeepSeek Harness 上的记忆插件：SQLite 唯一事实源、原文永不删、白天只标记夜晚才回顾归纳、人格锚在模式而非基质。

## 这是什么

给 DeepSeek Harness（dsh）的人格孵化器记忆系统。核心立场（Marcia 反早闭）：写死的人设是"早闭"——没有经历探索就固定了自我。本插件不写人格内容，只写结构与日志：人格从经历中经"假设→可预测检验→跨情境确认→临时承诺"涌现，证伪走顺应修订不删经历。

- **库为源、md 为影**：SQLite 唯一事实源；`projection/self.md` 是按需生成的只读投影，AI 改库不改文件。
- **诚实闸**：检索空结果明说"没翻到，别编"；locate 链断明说"未找到，别编"。
- **三周期**：微周期（每轮规则抽取，零模型成本）/ 中周期（compaction 接缝，规划中）/ 宏周期（夜间巩固，规则式已落地，LLM 重写为扩展点）。
- **ACT-R 遗忘**：原文永不删；遗忘=召回加权（按"被使用"衰减），不用固定半衰期。

## 快速开始（dsh 0.3.0-rc.5 实测）

1. 源码放任意目录，profile `package.json` 加依赖 + 软链（详见开发日志 §3.5）；
2. `cordis.patch.yml` 已含挂载配置（`consolidation.enabled` 默认开，规则式零 token）；
3. 数据在 `~/.dsh/persona-memory/memory.db`，投影在 `projection/self.md`，冷档在 `archive/`。

## 工具面

`memory_search`（要点+ref，联想扩散带 via 标注）/ `memory_locate`（逐字原文+激活加权）/ `memory_write`（写守卫：乱码/超长/注入结构拒收）/ `memory_review`（status/registry/propose/set_self/consolidate/project/narrative/person/influence/instincts/mark_behavior/reviews/archive/restore/metrics）。

## 验证

引擎单测 72 项 + 接线单测 14 项（含真 schema 校验 stub 护栏）；真机端到端多轮验证（五个阶段全部实测通过）。踩坑实录见开发日志 §4/§8——单测绿≠真机可用，那几条教训是本项目最贵的产出。

## 文档

- `persona-memory-设计文档.md`：概念与全 schema 设计（权威来源）；
- `开发日志.md`：踩坑实录 + 五阶段落地记录 + 调试工具箱。

## 诚实的边界

- 巩固目前规则式（零 token）；LLM 语义重写是管线内预留扩展点，未接；
- speaker_id 仍是 RPC id，稳定身份锚未做；
- 冷档外置加密硬盘未接（本地文件即冷层实现）；
- 亲疏权重/家族阈值/激活衰减均为工程提案，待验收指标校准（开发日志 §12）。

## 数据安全

memory.db 含对话原文（可能含他人隐私）——不出设备、不脱敏不上公有云；备份走本地 git 或加密外置硬盘。

## 许可

- **代码**：MIT License（见 [LICENSE](LICENSE)）——随便用、改、商用，唯请保留版权署名「溯 (SuLOrcinus)」；
- **文档与设计文字**：CC BY 4.0——转载、引用请署名「溯（SuLOrcinus）」并链接本仓库。

署名：溯 · https://github.com/SuLOrcinus
